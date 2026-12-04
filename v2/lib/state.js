// state 读写（程序只做结构：原子写、JSON 形状、列目录；不解读内容）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { jobDir, stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { TABLES, refsListOf, tableImage } from "./tables.js";
import { resolveTier } from "./settings.js";
import { deriveSegmentPhase } from "./segmentStage.js";
import { parseTargetSeconds, EPISODE_TARGET_SECONDS } from "./duration.js";
import { splitSentences } from "./sentences.js";
import { sceneUnitRanges } from "./unitStructure.js";

// 原子写：先写临时文件再 rename，避免下游读到半截文件。
// **rename 重试（2026-10-13）**：Windows 上 rename 会撞**瞬时文件锁**（杀软扫描刚写完的文件 / 读端正持有它）——
//   实测**一次** `EPERM: operation not permitted, rename '…segments.json.tmp-…' -> '…segments.json'`
//   就把**整个任务判 crashed**（真事故 job-e6d0c1）。瞬时锁通常几十毫秒就释放，所以这里**短退避重试**；
//   仍失败才如实抛出（**不假装成功、不吞错**）。
// **临时名必须逐次唯一（2026-10-13 二次事故）**：原来临时名是 `…tmp-<pid>-<Date.now()>`——
//   同一毫秒内**两个写者写同一份文件**（实测 job-e6d0c1：`patch_segment_bounds` 与一个 `updateState`
//   在 13:03:31.87x 同毫秒各写一次 segments.json）就会**撞同名临时文件**：先 rename 的把临时文件“搬走”，
//   后 rename 的拿到 **ENOENT** → 整任务 crashed。改名加**进程内自增序号**，同名碰撞从根上不可能。
let TMP_SEQ = 0;
function uniqueTmp(file) {
  TMP_SEQ += 1;
  return `${file}.tmp-${process.pid}-${Date.now()}-${TMP_SEQ.toString(36)}`;
}
export async function writeState(jobId, rel, data) {
  const file = stateFile(jobId, rel);
  // **同一份文件的物理写串行化**：并发写同一份文件在 Windows 上会 contention（rename 反复 EPERM/ENOENT；
  //   实测 60 个并发 writeState 能把 6 次重试全耗尽 → 报错）。串行化后同一份文件的写**排队**，根除这一类。
  return withWriteLock(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = uniqueTmp(file);
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await renameWithRetry(tmp, file);
    return file;
  });
}

// rename 短退避重试（只对**瞬时锁**类错误码重试；其它错误立刻抛）。共 6 次：20/40/80/160/320ms。
async function renameWithRetry(from, to, attempts = 6) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try { await fs.rename(from, to); return; } catch (error) {
      lastErr = error;
      const code = String(error?.code || "");
      if (!["EPERM", "EBUSY", "EACCES", "EEXIST"].includes(code)) throw error;
      await new Promise((r) => setTimeout(r, 20 * (2 ** i)));
    }
  }
  throw lastErr;
}

// 同一份文件的读-改-写**串行化**（按绝对路径一把锁）。
// 为什么必须有：并发调用（例如同轮并发出 4 张参考图）各自在**开始时**读走一份快照、**结束时**把整份写回，
// 后写的会把先写的成果整个覆盖掉（T5 实测：并发出图把「年轻女人」的 image.file 冲没了）。
// 这个原语只做结构（串行 + 原子写），不解读内容。
// 造一把"按 key 串行"的锁（同一 key 排队；不同 key 互不影响）。**开两把**（见下）——
//   因为锁**不可重入**：读-改-写锁（FILE_LOCKS）里还会调 writeState，若 writeState 用同一把会自锁，
//   所以物理写用**另一把**（WRITE_LOCKS）。
function makeLockMap() {
  const locks = new Map();
  return async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    locks.set(key, prev.then(() => gate));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
const withFileLock = makeLockMap();  // 读-改-写（updateState / withStateLock）
const withWriteLock = makeLockMap(); // 物理写（writeState）——**必须另一把**，否则与上面自锁

// 读-改-写一份 JSON state（mutate 收到**最新**数据；返回 undefined 表示就地修改）。
export async function updateState(jobId, rel, mutate) {
  const key = stateFile(jobId, rel);
  return withFileLock(key, async () => {
    const res = await readState(jobId, rel);
    if (!res.ok) return { ok: false, error: `读不到 ${rel}：${res.error}` };
    const result = await mutate(res.data);
    const data = result === undefined ? res.data : result;
    await writeState(jobId, rel, data);
    return { ok: true, data };
  });
}

// 把"对某份 state 的读-改-写"整段串行化（**同一把锁**，与 updateState 互斥，键＝绝对路径）。
// 给"不走 updateState、自己读自己写"的执行器用（如 patch_segment_bounds / restructure_segments）——
// 否则它们与并发的 updateState 交错：各自拿一份旧快照写回 → **后写的把先写的成果覆盖掉**（丢改动）。
// 注意：锁**不可重入**——传给 fn 的代码里**不要再对同一份 rel 调 withStateLock/updateState**（会自锁）。
export async function withStateLock(jobId, rel, fn) {
  return withFileLock(stateFile(jobId, rel), fn);
}

// 读一份产物。缺文件＝{ ok:false, missing:true }（如实标"没有"，不假装成空）。
export async function readState(jobId, rel) {
  const file = stateFile(jobId, rel);
  try {
    const text = await fs.readFile(file, "utf8");
    try {
      return { ok: true, tool: "read_state", path: String(rel), data: JSON.parse(text) };
    } catch (error) {
      // 纯文本产物（prompt.h3.txt / story.txt / *.md）不是 JSON——明确告诉调用方换 read_file，别让它以为是坏文件。
      return {
        ok: false, tool: "read_state", path: String(rel), notJson: true,
        error: `不是合法 JSON（read_state 只读 JSON 产物）；纯文本请改用 read_file：${String(error?.message || error)}`,
      };
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, tool: "read_state", path: String(rel), missing: true, error: "文件不存在" };
    return { ok: false, tool: "read_state", path: String(rel), error: `读取失败：${String(error?.message || error)}` };
  }
}

// 读一份**纯文本**产物（如 story.txt）。缺文件＝{ ok:false, missing:true }（如实标"没有"）。
export async function readTextState(jobId, rel) {
  const file = stateFile(jobId, rel);
  try {
    return { ok: true, path: String(rel), text: await fs.readFile(file, "utf8") };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, path: String(rel), missing: true, error: "文件不存在" };
    return { ok: false, path: String(rel), error: `读取失败：${String(error?.message || error)}` };
  }
}

// 用户上传的参考图（本地绝对路径列表）——**多模态传图**的素材来源（内容类子 agent 能看到这些图）。
// 上限 limit 张（控制体积/成本）；目录不存在＝空列表（如实：没有上传就不发图）。唯一一份实现。
export async function listUploadedImages(jobId, limit = 4) {
  const dir = path.join(jobDir(jobId), "uploads");
  let items = [];
  try {
    items = await fs.readdir(dir);
  } catch {
    return [];
  }
  return items
    .filter((name) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(name))
    .sort()
    .slice(0, Math.max(0, Number(limit) || 0))
    .map((name) => path.join(dir, name));
}

// 列当前所有产物（递归文件名 + 字节数 + mtime）。目录不存在＝空列表（如实：这个任务还没有产物）。
export async function listState(jobId) {
  const root = jobDir(jobId);
  const files = [];
  async function walk(dir, prefix) {
    let items;
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      // **临时文件不是产物**：writeState 先写 `xxx.tmp-<pid>-<ms>-<n>` 再 rename。
      //   快照walk 正好撞上它时，readdir 看到、stat 时已被 rename 搬走 → ENOENT 把整个任务判 crashed
      //   （2026-11-08 实障 job-bbadf3：`ENOENT stat '...dialogue.json.tmp-...'`）。
      //   这里直接跳过所有原子写的临时文件（它们本来也不该出现在产物列表里）。
      if (/\.tmp-[^/\\]*$/i.test(item.name)) continue;
      if (item.isDirectory()) {
        await walk(path.join(dir, item.name), rel);
      } else {
        // 同一毫秒的并发写还可能把文件改名/换新：stat 落空就跳过这一项（下一次快照会看到最终文件），
        //   **不把"目录正在被人写"当成任务失败**。
        let stat;
        try { stat = await fs.stat(path.join(dir, item.name)); }
        catch (error) { if (error?.code === "ENOENT") continue; throw error; }
        files.push({ path: rel, bytes: stat.size, at: stat.mtime.toISOString() });
      }
    }
  }
  await walk(root, "");
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, tool: "list_state", jobId: String(jobId), dir: root, files };
}

// 当前已分出的段数（只读、纯结构：读 segments.json 的数组长度；还没分段＝0）。
// 供总控按段数放大轮数下限（见 agentContext.js:resolveConductorTurnLimit）。
export async function countSegments(jobId) {
  const res = await readState(jobId, "segments.json");
  return res.ok && Array.isArray(res.data?.segments) ? res.data.segments.length : 0;
}

// 第 n 段成片/预览的**存在性**（只读、纯结构）：正片档＝成片（video.final.mp4）、草稿档＝预览（video.draft.mp4）；
// 老任务只有 video.mp4（没有档位后缀）时作为成片回退（legacyFallback:true，如实标注，不假装是新口径产物）。
export async function resolveSegmentVideo(jobId, n) {
  const finalRel = segmentRel(n, SEG.video);
  const draftRel = segmentRel(n, SEG.videoDraft);
  const legacyRel = segmentRel(n, SEG.legacyVideo);
  const has = (rel) => fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);
  const final = await has(finalRel);
  const draft = await has(draftRel);
  const legacy = final ? false : await has(legacyRel);
  const video = final ? finalRel : (legacy ? legacyRel : "");
  return {
    final: { file: finalRel, exists: final },
    draft: { file: draftRel, exists: draft },
    legacy: { file: legacyRel, exists: legacy },
    video,
    hasVideo: Boolean(video),
    legacyFallback: Boolean(legacy),
  };
}

// 文件的**结构指纹**（mtime + 字节数）——**唯一实现**：判"读到的快照与落盘时是不是同一份"用。
//   为什么不用内容 hash：这里只做结构核对（同一份文件有没有被换过），mtime+size 足够且零成本；
//   为什么 mtime 要取整：不同文件系统毫秒精度不同，取整后比较不会因为浮点/截断误判。
export async function fileFingerprint(abs) {
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) return null;
  return { mtimeMs: Math.round(st.mtimeMs), size: st.size };
}

export function sameFingerprint(a, b) {
  if (!a || !b) return false;
  return Number(a.mtimeMs) === Number(b.mtimeMs) && Number(a.size) === Number(b.size);
}

// 文件**内容签名**（只读内容，与 mtime 无关）——判"材料有没有真的变"用。
//   为什么不用 mtime+size（用户 2026-11-11）：同一份材料被原样重写一次，mtime 就变新，
//   指纹随之失效 → 质检/建表/镜头规划被反复重跑（实测台词表被重建 1699 次，内容一个字没变）。
//   缺文件＝空串（调用方自己判"没有"）。
export async function fileContentSig(abs) {
  try {
    const buf = await fs.readFile(abs);
    return crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

// 每段"到哪一步了"（**只读**、纯结构：查文件在不在、引用的参考图有没有出图；不判内容好坏）。
// 步骤口径：已分段 → 已细化（有 prompt.h3.txt）→ 参考图就绪（引用的图都有 image.file）→ 已出片（有正片档成片）→ 尾帧就绪（有 tail.png）。
// tiers：两档各自的产物与分辨率/步数（草稿档 video.draft.mp4 / 正片档 video.final.mp4），供界面如实显示"哪档出了、哪档没有"。
export async function segmentStatus(jobId, settings = null) {
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, tool: "segment_status", jobId: String(jobId), segments: [], error: `读不到 segments.json：${segRes.error}` };
  const list = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const has = (rel) => fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);
  const statOf = (rel) => fs.stat(stateFile(jobId, rel)).catch(() => null);
  const tiers = {
    draft: { tier: "draft", ...resolveTier(settings, "draft"), resolutionNode: "26", stepsNode: "22" },
    final: { tier: "final", ...resolveTier(settings, "final"), resolutionNode: "27", stepsNode: "23" },
  };
  const segments = [];
  const sizeOf = async (rel) => {
    if (!rel) return 0;
    try { return (await fs.stat(stateFile(jobId, rel))).size; } catch { return 0; }
  };
  for (const seg of list) {
    const n = parseSegIndex(seg?.index);
    if (!isSegIndex(n)) continue;
    const prompt = await has(segmentRel(n, SEG.prompt));
    const promptStat = prompt ? await statOf(segmentRel(n, SEG.prompt)) : null;
    const actingStat = await statOf(`segments/${n}/acting.md`);
    const invalidStat = await statOf(`segments/${n}/_invalid.json`);
    let invalid = null;
    if (invalidStat) {
      try { invalid = JSON.parse(await fs.readFile(stateFile(jobId, `segments/${n}/_invalid.json`), "utf8")); }
      catch { invalid = null; }
    }
    const video = await resolveSegmentVideo(jobId, n);
    const tail = await has(segmentRel(n, SEG.tail));
    const refsRes = await readState(jobId, segmentRel(n, SEG.refs));
    const refs = refsListOf(refsRes.ok ? refsRes.data : null);
    // 引用的参考图是否都已出图：
    //   · 挂三张表的条目（character/scene/prop/transition）→ 按名字走表看 image.file；
    //   · **直接文件引用**（不挂表的，如该段开场锚 `segments/<n>/frame.png`——media.js 出完会往 refs.json
    //     追加 `{type:"file", file, name:"初始帧"}`）→ 就按 refs.json 里如实写的路径确认文件在不在。
    //     以前这里**只走表**：这类条目 table 为空 → file 永远空、ready 永远 false →
    //     界面显示"起始帧没出图"、refsReady 永远 false（用户 2026-10-07 报障：图其实出了，程序自己读不到）。
    const images = [];
    const refTimes = [];
    for (const ref of refs) {
      const table = TABLES[ref?.type];
      let ready = false; let file = ""; let imageId = ""; let source = String(ref?.source || "").trim();
      if (table) {
        const tableRes = await readState(jobId, table.file);
        const rawList = tableRes.ok && Array.isArray(tableRes.data?.[table.key]) ? tableRes.data[table.key] : [];
        const entry = rawList.find((item) => String(item?.name ?? "").trim() === String(ref?.name ?? "").trim());
        // 图从"这条目在该 type 下对应的那一格"取（**唯一口径** tableImage）：普通＝image；位置关系图＝layout。
        const img = tableImage(entry, table) || {};
        file = String(img.file || "").trim();
        imageId = String(img.id || "").trim();
        if (String(img.source || "").trim() === "user") source = "user";
        ready = Boolean(file) && await has(file);
      } else if (String(ref?.file || "").trim()) {
        file = String(ref.file).trim();
        ready = await has(file);
      }
      // bytes＝文件字节数：客户端拿它当**缓存钥匙**（图被覆盖重出后 URL 里的 `?v=<bytes>` 变，才会重新拉，
      //   否则 Flutter 按 URL 缓存 → 改了图界面还是旧的。真事故 job-097ea4「改图改不动」）。
      // mtime 用于 P5「上游改图 → 下游段待复核」：参考图比提示词新就标 review（不删产物、不自动重做）。
      let bytes = 0;
      let mtimeMs = 0;
      if (ready) {
        const st = await fs.stat(stateFile(jobId, file)).catch(() => null);
        if (st) { bytes = st.size; mtimeMs = st.mtimeMs; }
      }
      if (mtimeMs) refTimes.push(mtimeMs);
      images.push({ type: ref?.type, name: ref?.name, imageId, file, source, ready, bytes });
    }
    const refsNewestAt = refTimes.length ? Math.max(...refTimes) : 0;
    const imagesReady = refs.length ? images.every((item) => item.ready) : null;
    // 阶段（唯一推导口径见 segmentStage.js）：只按文件/标记/时间先后判，不判内容。
    // 旧字段 step 保留一个版本（客户端/旧脚本仍在读）；新界面用 phase/phaseLabel/reasons。
    const phaseInfo = deriveSegmentPhase({
      prompt,
      promptAt: promptStat?.mtimeMs || 0,
      acting: Boolean(actingStat),
      actingAt: actingStat?.mtimeMs || 0,
      invalidAt: invalidStat?.mtimeMs || 0,
      invalid,
      stale: seg?.stale === true,
      refsReady: imagesReady,
      refsNewestAt,
      hasVideo: video.hasVideo,
    });
    const step = video.hasVideo
      ? (tail ? "已出片·尾帧已就绪" : "已出片")
      : prompt
        ? (imagesReady === true ? "已细化·参考图就绪·待出片" : "已细化·待出片")
        : "已分段·待细化";
    segments.push({
      index: n, scene: String(seg?.scene || ""), estSeconds: seg?.estSeconds,
      step,
      phase: phaseInfo.phase,
      phaseLabel: phaseInfo.label,
      phaseReasons: phaseInfo.reasons, has: { prompt, refs: refs.length, refsReady: imagesReady, video: video.hasVideo, videoFinal: video.final.exists, videoDraft: video.draft.exists, legacyVideo: video.legacy.exists, tail },
      files: {
        prompt: prompt ? segmentRel(n, SEG.prompt) : "",
        refs: refs.length ? segmentRel(n, SEG.refs) : "",
        video: video.video, videoFinal: video.final.file, videoDraft: video.draft.file,
        tail: tail ? segmentRel(n, SEG.tail) : "",
      },
      // 两档各自状态（产物 + 该档倍率/步数设置 + 文件字节数）：哪档出了、哪档没有，界面直接如实显示。
      tiers: {
        draft: { ...tiers.draft, file: video.draft.file, exists: video.draft.exists, bytes: video.draft.exists ? await sizeOf(video.draft.file) : 0 },
        final: {
          ...tiers.final, file: video.final.file, exists: video.final.exists,
          bytes: video.final.exists ? await sizeOf(video.final.file) : 0,
          legacyFile: video.legacy.exists ? video.legacy.file : "",
          legacyBytes: video.legacy.exists ? await sizeOf(video.legacy.file) : 0,
        },
      },
      images,
    });
  }
  // 段表规模（**结构事实**，给总控一个一眼能核对的总数）：段数 / 总秒数 / 原文目标时长 / 会切成几集。
  //   用户 2026-11-06 实障：段表 67 段＝670 秒，而原文写着目标 180 秒，总控仍在往下准备。
  const totalSeconds = segments.reduce((a, s) => a + (Number(s?.estSeconds) || 0), 0);
  const storyRes = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const targetSeconds = storyRes.ok ? parseTargetSeconds(storyRes.text) : 0;
  const episodeCount = Array.isArray(segRes.data?.episodes?.items) ? segRes.data.episodes.items.length : 0;
  const over = targetSeconds > 0 && totalSeconds > 0 && Math.abs(totalSeconds - targetSeconds) / targetSeconds > 0.2;
  // **设定区段**（第一个场次头之前的行不是剧情）：命中就如实写进 summary，交给总控重切。
  //   实障 job-c4dd80：段 1＝「片头信息与场头人物」（1–12 句），占了 10 秒片长却拍不出画面。
  let frontMatter = [];
  try {
    const units = storyRes.ok ? splitSentences(storyRes.text) : [];
    const ranges = sceneUnitRanges(units);
    const firstStory = ranges.length ? Number(ranges[0].start) : 0;
    if (firstStory > 1) {
      frontMatter = list
        .filter((s) => Number(s?.endUnit) > 0 && Number(s.endUnit) < firstStory)
        .map((s) => Number(s.index));
    }
  } catch { frontMatter = []; }
  const summary = `共 ${segments.length} 段，合计 ${totalSeconds} 秒`
    + (targetSeconds ? `；原文目标时长 ${targetSeconds} 秒${over ? `——**偏离超过 20%（${totalSeconds > targetSeconds ? "+" : ""}${Math.round((totalSeconds - targetSeconds) / targetSeconds * 100)}%），段数/边界要按目标时长重切**` : "（在 ±20% 内）"}` : "")
    + (episodeCount > 1 ? `；按 ${EPISODE_TARGET_SECONDS} 秒/集会切成 ${episodeCount} 集` : "")
    + (frontMatter.length ? `；**第 ${frontMatter.join("、")} 段落在设定区（第一个场次头之前的作品信息/人物行，不是剧情、拍不出画面）——要删掉或并进下一段**` : "");
  return { ok: true, tool: "segment_status", jobId: String(jobId), count: segments.length, totalSeconds, targetSeconds, episodes: episodeCount, durationOver: over, summary, segments };
}
