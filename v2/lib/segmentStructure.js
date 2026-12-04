// 段结构的**唯一落盘口 + 下游失效传播**（用户 2026-10-26：「这是要去解决根本问题」）。
//
// 根本问题（job-071402 实障）：`segments.json` 是整条流水线的主键，但
//   · 写它的通道有 5 处（分段 agent 落盘 / restructure_segments / patch_segment_bounds / patch_segment_field / ensureSegmentIds），
//     每一处都只写文件，**没有任何一处告诉下游"这段的边界变了"**；
//   · 于是 01:01 把 2 段重切成 3 段之后，dialogue 归属、提示词、镜头、预演、草稿/正片、确认卡全都还是旧的；
//   · 下游只有零散 mtime 判断，且 dialogue 有"文件里已有本段就跳过"的短路 → 归属永远停在旧分段上。
// 这里只做三件结构事（不判内容）：
//   ① `commitSegments`：统一写 segments.json；只给**结构真的变了**的段落 `_bounds.json`，并作废该段产物签名；
//   ② `segmentBounds`：下游判旧统一读它（比 mtime 精确：内容没变的段不会被牵连）；
//   ③ `guardSegmentsRewrite`：已经有产物的段，**不许被整表重写改掉区间**（要改走 patch/restructure）。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile, segmentRel, segmentsDir, SEG } from "./paths.js";
import { readState, writeState, readTextState } from "./state.js";
import { logEvent, nowIso } from "./log.js";
import { splitSentences } from "./sentences.js";
// 时长/集数：按原文事件量算（用户 2026-10-26：不要先问用户时长与集数）。
import { estimateSegmentSeconds, episodePlan, EPISODE_TARGET_SECONDS, parseTargetSeconds } from "./duration.js";
import { loadSettings } from "./settings.js";

const round = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const rangeOf = (s) => ({ startUnit: round(s?.startUnit), endUnit: round(s?.endUnit) });
const sameRange = (a, b) => Number(a?.startUnit) === Number(b?.startUnit) && Number(a?.endUnit) === Number(b?.endUnit);

export async function listSegments(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  return res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
}

// 该段的边界标记（没有＝这段从未发生过结构变更，或还是老数据）。
//   为什么用文件 mtime：下游本来就在比 mtime（镜头表/预演/提示词/草稿/正片），沿用同一套判据，
//   不需要每个环节再加一列"我依赖哪个版本"。
export async function segmentBounds(jobId, index) {
  const n = Number(index);
  const res = await readState(jobId, `segments/${n}/_bounds.json`).catch(() => ({ ok: false }));
  const st = await fs.stat(stateFile(jobId, `segments/${n}/_bounds.json`)).catch(() => null);
  return {
    exists: Boolean(res.ok),
    data: res.ok ? res.data : null,
    atMs: st ? st.mtimeMs : 0,
  };
}

// 写出结构变更的段号（给"只重做受影响的下游"用）。
export async function changedSegmentIndexes(jobId) {
  const segs = await listSegments(jobId);
  const out = [];
  for (const s of segs) {
    const b = await segmentBounds(jobId, s.index);
    if (b.exists) out.push(Number(s.index));
  }
  return out.sort((a, b) => a - b);
}

// 段目录与段表对不上时**如实收进 `segments/_stale/`**（用户 2026-11-06 实障 job-c4dd80）：
//   整表重切（67→18）后，被删段的目录留在原地、也没有任何台账记录 → `restructure_segments` 的台账自检
//   判"旧段凭空消失 / 不自洽"，把之后所有结构改动全拦死（总控想合并第 1 段都被拒）。
//   这里只做结构搬运：segments.json 里已经没有的段号，目录原样移进 `_stale/<旧段号>`（不删、可回溯）。
export async function stashOrphanDirs(jobId, liveIndexes = []) {
  const live = new Set((Array.isArray(liveIndexes) ? liveIndexes : []).map((n) => Number(n)).filter(Number.isFinite));
  let dirs = [];
  try {
    dirs = (await fs.readdir(segmentsDir(jobId), { withFileTypes: true }))
      .filter((d) => d.isDirectory() && /^\d+(?:\.\d+)?$/.test(d.name)).map((d) => Number(d.name));
  } catch { return []; }
  const orphans = dirs.filter((n) => !live.has(n));
  const moved = [];
  for (const n of orphans) {
    const from = stateFile(jobId, `segments/${n}`);
    let to = stateFile(jobId, `segments/_stale/${n}`);
    if (await fs.stat(to).then(() => true, () => false)) to = `${to}-${Date.now().toString(36)}`;
    try {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
      moved.push(`${n}→_stale/${path.basename(to)}`);
    } catch { /* 移不动就留原样：调用方会照实报错，不假装成功 */ }
  }
  if (moved.length) {
    await logEvent(jobId, {
      type: "segment-structure", phase: "orphan-dirs-stashed", count: moved.length, moved: moved.slice(0, 20),
      note: `段表里已经没有的 ${moved.length} 个段目录，已原样移进 segments/_stale/（不删、可回溯）`,
    }).catch(() => {});
  }
  return moved;
}

// 统一落盘：比对旧新结构，只标记**结构真的变了**的段（新增 / 区间变 / 被删）。
//   segId 变化本身不触发下游作废（补 segId 是兼容旧数据的结构动作，内容没变）。
export async function commitSegments(jobId, nextSegments, { by = "", reason = "" } = {}) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const prev = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
  const next = Array.isArray(nextSegments) ? nextSegments : [];
  const changed = [];
  for (const s of next) {
    const old = prev.find((p) => Number(p?.index) === Number(s?.index));
    if (!old) { changed.push({ index: Number(s.index), kind: "new", from: null, to: rangeOf(s) }); continue; }
    if (!sameRange(old, s)) changed.push({ index: Number(s.index), kind: "range", from: rangeOf(old), to: rangeOf(s) });
  }
  const removed = prev
    .filter((p) => !next.some((s) => Number(s?.index) === Number(p?.index)))
    .map((p) => Number(p.index));
  // 被删掉的段：目录先如实收进 `_stale/`（整表重切后残留的空壳目录会让台账自检把所有结构改动拦死）。
  await stashOrphanDirs(jobId, next.map((s) => Number(s?.index))).catch(() => []);

  // **段场景名归一（唯一口径）**（用户 2026-11-04：「同一场景内的戏份起了好几个名字，那是戏份的名字，不是场景的名字」）：
  //   段表写出去的 `scene` 必须是**场景表的正式名**。模型/上游若写成场景表收录的**戏份名/别名**
  //   （"停尸台身体检查场""过道争执发现场"…），在这里一次性落成正式名——否则下游（参考图/白模/预演/出片）
  //   全都会因为"名字没逐字对上"报错或各走各的。改不动的（表里也没有）保持原样，由标注步的白名单去拦。
  {
    const scRes = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
    const sceneTable = scRes.ok && Array.isArray(scRes.data?.scenes) ? scRes.data.scenes : [];
    if (sceneTable.length) {
      const official = new Set(sceneTable.map((s) => String(s?.name ?? "").trim()).filter(Boolean));
      const aliasTo = new Map();
      for (const s of sceneTable) {
        const n = String(s?.name ?? "").trim();
        for (const a of (Array.isArray(s?.aliases) ? s.aliases : [])) {
          const al = String(a ?? "").trim();
          if (al && n && !aliasTo.has(al)) aliasTo.set(al, n);
        }
      }
      const mapped = [];
      for (const s of next) {
        const raw = String(s?.scene ?? "").trim();
        if (!raw || official.has(raw)) continue;
        const to = aliasTo.get(raw);
        if (to) { s.scene = to; mapped.push(`${raw}→${to}`); }
      }
      if (mapped.length) {
        await logEvent(jobId, {
          type: "structure", phase: "scene-alias-normalized", by,
          mapped: mapped.slice(0, 12), count: mapped.length,
          note: "段场景名写的是戏份名/别名，已按场景表归一成正式场景名",
        }).catch(() => {});
      }
    }
  }

  // **时长按事件量算**（用户 2026-10-26）：段表落盘前统一重算 estSeconds，
  //   除非该段显式标了 `estSecondsManual:true`（用户明确指定，程序尊重）。
  //   只数台词字数 / 动作句数 / 是否本场第一段——结构统计，不判断剧情。
  let durationPlan = null;
  // **每段统一时长**（用户 2026-11-04 定）：短视频按统一节拍来，**10 秒最理想**（ComfyUI 15 秒有时会卡住）。
  //   `settings.segment.fixedSeconds` 可改；给了就是一个**结构规则**：所有段同长，不再逐段估。
  const fixedCfg = Number((await loadSettings().catch(() => ({})))?.segment?.fixedSeconds);
  const fixedEnabled = fixedCfg !== 0;      // 0 ＝ 关掉统一（回到按内容估）
  const fixedSec = Number.isInteger(fixedCfg) && fixedCfg >= 1 && fixedCfg <= 15 ? fixedCfg : 10;
  const story = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const units = story.ok ? splitSentences(story.text) : [];
  if (units.length) {
    // **只重算"这次结构真的变了"的段**（新增/区间变）：老段沿用原来的 estSeconds。
    //   否则会给已排过镜头的段改时长 → 镜头表与段时长不一致，出片会被程序拒绝（实测 20:20 连报 3 条）。
    const recompute = new Set(changed.map((c) => Number(c.index)));
    let prevScene = "";
    for (const s of next) {
      const scene = String(s?.scene || "");
      if (s?.estSecondsManual === true || !recompute.has(Number(s?.index))) { prevScene = scene; continue; }
      // **统一时长**：每个段同长（默认 10 秒）。这是结构规则，不是逐段估——
      //   节奏靠"一段里放几个信息点/几个镜头"来控制（3–5 镜、一个信息点 1–3 秒），不靠拉长单段。
      //   想关掉统一（回到"按内容估"）：settings.segment.fixedSeconds = 0。
      if (fixedEnabled) {
        s.estSeconds = fixedSec;
        s.durationSource = "fixed";
        s.durationBasis = `每段统一 ${fixedSec} 秒（settings.segment.fixedSeconds，默认 10 秒）`;
        prevScene = scene;
        continue;
      }
      // **时长以分段师给的为准**（用户 2026-11-04："节奏还是偏慢了"）：
      //   以前这里**无条件**用公式覆盖模型的 estSeconds（台词字数/2.2 + 动作句×1.5 + 建立 2s）——
      //   它把每一句叙述性描写都当成一个 1.5 秒的动作节拍，于是"她在台上醒来"这种 47 句描写被算成 80 多秒。
      //   节奏是内容判断，分段师按"信息点"估（一个信息点 1–3 秒；两三句描写同一件事＝一个信息点）；
      //   程序这里**只夹范围（1–60 秒）、不改值**；模型没给（老数据/解析失败）才退回公式。
      const modelSec = Number(s?.estSeconds);
      if (Number.isInteger(modelSec) && modelSec >= 1 && modelSec <= 60) {
        s.estSeconds = modelSec;
        s.durationSource = "cut";
        s.durationBasis = s.durationBasis || "分段师按信息点给的值（程序只夹到 1–60 秒）";
        prevScene = scene;
        continue;
      }
      const start = Math.max(1, Number(s?.startUnit) || 1);
      const end = Math.max(start, Number(s?.endUnit) || start);
      const est = estimateSegmentSeconds({
        texts: units.slice(start - 1, end),
        isSceneFirst: !prevScene || scene !== prevScene,
      });
      s.estSeconds = est.seconds;
      s.durationSource = "auto-events";
      s.durationBasis = est.basis;
      prevScene = scene;
    }
    durationPlan = episodePlan(next, EPISODE_TARGET_SECONDS);
  }
  // **总时长 vs 原文目标时长**（用户 2026-11-06 实障）：原文写着「目标时长：180 秒」，段表却切出 670 秒（≈4 集），
  //   总控看不出"这表根本不对"还往下准备。这里把两边的数字摆出来——只报结构事实，怎么重切仍归分段师/总控。
  let durationDrift = null;
  if (story.ok) {
    const targetSeconds = parseTargetSeconds(story.text);
    const totalSeconds = next.reduce((a, s) => a + (Number(s?.estSeconds) || 0), 0);
    if (targetSeconds > 0 && totalSeconds > 0 && Math.abs(totalSeconds - targetSeconds) / targetSeconds > 0.2) {
      const drift = Math.round(((totalSeconds - targetSeconds) / targetSeconds) * 100) / 100;
      durationDrift = { targetSeconds, totalSeconds, segments: next.length, drift };
      await logEvent(jobId, {
        type: "segment-structure", phase: "duration-drift", ok: false,
        ...durationDrift,
        note: `段表总共 ${totalSeconds} 秒（${next.length} 段），原文目标时长 ${targetSeconds} 秒（偏离 ${drift > 0 ? "+" : ""}${Math.round(drift * 100)}%）——`
          + `段数/边界要按目标时长重切，别拿这份表往下准备`,
      }).catch(() => {});
    }
  }

  const doc = { ...(res.ok ? res.data : {}), segments: next };
  if (durationPlan) doc.episodes = durationPlan;
  await writeState(jobId, "segments.json", doc);

  const at = nowIso();
  for (const c of changed) {
    const seg = next.find((s) => Number(s?.index) === c.index);
    await writeState(jobId, `segments/${c.index}/_bounds.json`, {
      at, index: c.index, segId: String(seg?.segId || ""), ...rangeOf(seg),
      kind: c.kind, from: c.from, reason: String(reason || ""), by: String(by || ""),
      note: "段结构变了：本段表演/台词归属/镜头/提示词/草稿/正片都算旧，按新边界重做",
    });
  }
  if (changed.length || removed.length) {
    await logEvent(jobId, {
      type: "segment-structure", phase: "commit", ok: true, by: String(by || ""), reason: String(reason || ""),
      changed, removed,
      note: "段结构已落盘：只给结构变了的段写 _bounds.json 并作废其产物签名（下游据此只重做受影响的段）",
    });
  }
  return { ok: true, changed, removed, durationDrift };
}

// 有下游产物时，**不许整表重写把已有段的区间改掉**（用户 2026-10-26：分段不能随便重洗）。
//   允许：新增段（懒分段）、只改标题/场景等非结构字段、segId 补齐。
//   拒绝：已有产物的段 区间变了 / 被删。要改必须走 patch_segment_bounds 或 restructure_segments（会带成本确认）。
export async function guardSegmentsRewrite(jobId, nextSegments) {
  const prev = await listSegments(jobId);
  if (!prev.length) return { ok: true, checked: false };
  const next = Array.isArray(nextSegments) ? nextSegments : [];
  const hasProduct = async (n) => {
    const prompt = await fs.stat(stateFile(jobId, segmentRel(n, SEG.prompt))).catch(() => null);
    if (prompt) return true;
    const draft = await fs.stat(stateFile(jobId, segmentRel(n, SEG.videoDraft))).catch(() => null);
    if (draft) return true;
    const final = await fs.stat(stateFile(jobId, segmentRel(n, SEG.video))).catch(() => null);
    return Boolean(final);
  };
  const problems = [];
  for (const p of prev) {
    const n = Number(p.index);
    const s = next.find((x) => Number(x?.index) === n);
    const produced = await hasProduct(n);
    if (!produced) continue;
    if (!s) { problems.push(`第 ${n} 段已产出，但新段表把它删掉了`); continue; }
    if (!sameRange(p, s)) {
      problems.push(`第 ${n} 段已产出，句区间却从 ${p.startUnit}–${p.endUnit} 被改成了 ${s.startUnit}–${s.endUnit}`);
    }
  }
  if (!problems.length) return { ok: true, checked: true };
  return {
    ok: false, checked: true, problems,
    error: `整表重切被拒绝：${problems.join("；")}。已有产物的段不许被整表重写改边界——`
      + `要改分段请走定点通道（patch_segment_bounds 改某段边界 / restructure_segments 重切并确认成本），`
      + `否则提示词/台词归属/镜头/成片会全部挂到错的段上。`,
  };
}
