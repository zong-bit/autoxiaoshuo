// 成片帧级校验（qc:video）的结构实现（**唯一一份**）——
// 提示词自旧仓库 server/prompts/agents/check.txt 只读复制（v2/prompts/qc/video.txt）。
// 流程：出片后从成片**抽过程帧**（ffmpeg，每秒一帧）→ 连同参考图/上段尾帧作为视觉输入交给 check agent →
//   按它的结论**如实**处置：模型能力限制不算失败；能就地改的（改提示词）由它用工具改并在最终结果里说明；
//   改不动 / 需重出（有 GPU 成本）→ **如实升级给总控裁决**，程序**绝不自动重出**。
// 抽帧来源：正片档优先，**无正片时回退草稿档**（草稿档＝便宜早筛：先校草稿档抓结构性问题、修提示词，再出正片）。
//   tier 随来源如实回传并写进日志/结论；草稿档判出问题＝处置**提示词**（正片按新提示词出），不是"重出成片"。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, stateFile, segmentDir, segmentRel, SEG, safeName, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, readTextState, writeState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent, nowIso } from "./log.js";
import { extractProcessFrames, buildContinuityFacts } from "./continuity.js";
import { splitSentences } from "./sentences.js";
import { segmentSlice } from "./unitStructure.js";
import { TABLES, refsListOf } from "./tables.js";
import { subAgentToolRunner, subAgentToolsDoc, resolveSubAgentToolRounds } from "./subAgentTools.js";
import { agentSkillNotes } from "./skills.js";
import { recordQc, targetLabel } from "./handlingChain.js";
import { guardSegmentWrite } from "./segmentIdentity.js";
import { verifyDialogue, dialogueAsrFactText } from "./dialogueAsr.js";
import { visibleLine } from "./previsFrustum.js";
import { listLocks, locksFactText, lockCoversSegment } from "./directorLocks.js";

export const QC_VIDEO_ID = "qc:video";
const VIDEO_PROMPT = path.join(PROMPTS_DIR, "qc", "video.txt");
// 仅用于**格式重发**：模型上一条不是合法 JSON 时，只让它把同一个结论用合法 JSON 再说一遍。
const VIDEO_REFORMAT =
  "【格式】你上一条回复不是合法 JSON，或缺少必填的布尔判定字段，无法被程序采用。请**只输出那个 JSON 对象本身**：不要任何分析/思考/解释、不要代码围栏；"
  + "每个字符串值内部不要换行（要换行就写成 \\n）；**必须显式给 `\"ok\": true|false` 与 `\"confident\": true|false` 两个布尔字段**（不能省略、不能写成字符串），"
  + "结论内容与上一条保持一致即可。";
// **抽帧与参考图张数**（用户 2026-11-27：面具整段丢失都没被 QC 发现，不能再用"抽少了"当理由）：
//   过程帧 12 张（10 秒段≈1.2 张/秒，幻影/面具这类整段问题必须能看见）；
//   参考图不再只取前 6 张——**角色图优先**（见 buildVideoFacts 的排序），最多 12 张。
const FRAME_MAX = 12;
const REF_IMAGE_MAX = 12;

// 把参考图清单解析成"可送给模型的图片路径"（按 name 回表；有图才送）。
async function resolveRefImagePaths(jobId, refs) {
  const out = [];
  for (const ref of refs) {
    const table = TABLES[ref?.type];
    if (!table) continue;
    const res = await readState(jobId, table.file);
    const list = res.ok && Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
    const entry = list.find((item) => String(item?.name ?? "").trim() === String(ref?.name ?? "").trim());
    const rel = String(entry?.image?.file || "").trim();
    if (!rel) continue;
    const abs = stateFile(jobId, rel);
    try { await fs.access(abs); out.push({ name: ref.name, type: ref.type, file: rel, abs }); } catch { /* 图不在 → 不送 */ }
  }
  return out;
}

// 把模型挑的**关键帧**从"这一轮的过程帧"里复制出来（用户 2026-10-25）：
//   关键瞬间由模型按画面内容挑，**不是**按时间取中间那张、也不是固定第几张；程序只做结构校验与复制。
//   产物：segments/<n>/keys/k_<序号>.png + keys.json（记来源帧、为什么、哪一档），给"对照 / 记忆"用。
async function saveKeyFrames(jobId, n, frames, raw) {
  const paths = Array.isArray(frames?.paths) ? frames.paths : [];
  const files = Array.isArray(frames?.files) ? frames.files : [];
  const picked = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const idx = Number(typeof item === "object" && item !== null ? (item.frame ?? item.index) : item);
    if (!Number.isInteger(idx) || idx < 1 || idx > paths.length) continue;
    if (picked.some((p) => p.idx === idx)) continue;
    picked.push({ idx, why: String(item?.why || "").trim().slice(0, 200) });
    if (picked.length >= 3) break;
  }
  if (!picked.length) {
    return { ok: true, saved: 0, frames: [], note: "模型没挑出关键帧（如实为空，不按固定位置凑）" };
  }
  const dirRel = `segments/${n}/keys`;
  await fs.mkdir(stateFile(jobId, dirRel), { recursive: true });
  const out = [];
  for (const p of picked) {
    const rel = `${dirRel}/k_${String(p.idx).padStart(3, "0")}.png`;
    await fs.copyFile(paths[p.idx - 1], stateFile(jobId, rel)).catch(() => null);
    out.push({ file: rel, fromFrame: String(files[p.idx - 1] || ""), why: p.why, tier: String(frames?.tier || "") });
  }
  await writeState(jobId, `${dirRel}/keys.json`, { segment: n, tier: String(frames?.tier || ""), at: nowIso(), frames: out });
  return { ok: true, saved: out.length, frames: out };
}

async function buildVideoFacts(ctx, segmentIndex, wantTier = "") {
  const segRes = await readState(ctx.jobId, "segments.json");
  if (!segRes.ok) return { ok: false, error: `读不到 segments.json：${segRes.error}` };
  const segments = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const seg = segments.find((item) => Number(item?.index) === segmentIndex);
  if (!seg) return { ok: false, error: `segments.json 里没有第 ${segmentIndex} 段` };

  const facts = [];
  facts.push(`【本段信息】第 ${seg.index} 段；句子区间 ${seg.startUnit}–${seg.endUnit}；场景=${seg.scene}；模式=${seg.mode || "（分段未标）"}；标题=${seg.title}；摘要=${seg.summary}；目标时长=${seg.estSeconds} 秒`);
  // 导演锁定（用户 2026-10-25）：成片质检此前拿不到锁定，于是把"用户已拍板改掉的做法"当成缺陷反复上报
  //   → 总控按它的 promptFeedback 改提示词 → 又把人的意见改回去。这里与 qc:segment 同口径注入。
  const lockFact = locksFactText(await listLocks(ctx.jobId).catch(() => []), segmentIndex);
  if (lockFact) facts.push(lockFact);

  const promptRes = await readTextState(ctx.jobId, segmentRel(segmentIndex, SEG.prompt));
  facts.push(promptRes.ok && String(promptRes.text).trim()
    ? `【本段 H3 提示词 prompt.h3.txt（理解意图的参考材料，不是硬标准）】\n${String(promptRes.text).trim()}`
    : `【本段 H3 提示词】读不到 ${segmentRel(segmentIndex, SEG.prompt)}（${promptRes.error}）`);

  const story = await readTextState(ctx.jobId, "story.txt");
  if (story.ok && story.text.trim()) {
    const units = splitSentences(story.text);
    // 结构行（场次分隔/场次头/人物行）不进"本段剧本"（唯一口径见 lib/unitStructure.js）——
    //   否则成片校验会拿下一场的人物行当"本段进度"依据（job-0d54a2）。
    const slice = segmentSlice(units, seg.startUnit, seg.endUnit);
    facts.push(`【本段剧本（编号句子；用于判"本段进度不得越过剧本"）】\n${slice.text}`);
    if (slice.dropped.length) {
      facts.push(`【已剔除的结构行（不是本段剧情，不得当作本段进度）】\n`
        + slice.dropped.map((d) => `第 ${d.n} 句（${d.kind}）：${String(d.text).slice(0, 60)}`).join("\n"));
    }
  } else {
    facts.push("【本段剧本】state 里没有可用的 story.txt（用户剧本）；无法提供本段剧本——如实说缺，不要凭空编。");
  }

  const refsRes = await readState(ctx.jobId, segmentRel(segmentIndex, SEG.refs));
  const refs = refsListOf(refsRes.ok ? refsRes.data : null);
  const refImagesRaw = await resolveRefImagePaths(ctx.jobId, refs);
  // **角色参考图优先**（用户 2026-11-27）：面具/身份核对必须拿到该角色的图；以前按 refs 顺序取前 6 张，
  //   角色图排在后面时直接被切掉 → QC 没有身份标准却判了通过。现在角色→场景→其它，且上限 12。
  const refRank = (t) => (String(t) === "character" ? 0 : (String(t) === "scene" ? 1 : 2));
  const refImages = [...refImagesRaw].sort((a, b) => refRank(a.type) - refRank(b.type));
  facts.push(refImages.length
    ? `【本段参考图（随本轮作为视觉输入发给你；身份标准用它们核对）】\n${refImages.map((r) => `${r.type}:${r.name}（${r.file}）`).join("\n")}`
    : "【本段参考图】没有可用的参考图文件（如实说缺，不要凭空编）。");

  // 跨段衔接基准：上一段尾帧（第 2 段起）。
  if (segmentIndex > 1) {
    const cont = await buildContinuityFacts(ctx.jobId, segmentIndex);
    facts.push(...cont.facts);
  }

  // 抽过程帧（唯一实现见 continuity.js）。抽不到（两档都没成片）→ 如实失败，不假装检查过。
  //   **点名要校哪一档**（用户 2026-10-25 实障）：不点名时旧实现会自动挑"存在的正片"，
  //   于是刚重出的草稿被判的其实是几小时前的正片 → 新草稿一次没被看、卡片还盖了"自检通过"。
  const frames = await extractProcessFrames(ctx.jobId, segmentIndex, { count: FRAME_MAX, tier: wantTier });
  if (!frames.ok) return { ok: false, error: frames.error };
  const fromDraft = frames.tier === "draft";
  const tierLabel = fromDraft ? "草稿档（低分辨率预览）" : "正片档";
  facts.push(`【本段成片过程帧（来源：${tierLabel}；按时间顺序均匀抽帧，随本轮作为视觉输入发给你；共 ${frames.count} 张，时间戳是近似值）】\n${frames.files.join("\n")}`);
  if (frames.tierFallback) {
    facts.push(`【注意：这次要校的是「${wantTier === "draft" ? "草稿档" : "正片档"}」，但那一档还没有成片，实际校的是「${tierLabel}」——`
      + "结论只对实际校的这一档有效，不能当作另一档通过。】");
  }
  if (fromDraft) {
    // 草稿档早筛口径：草稿＝便宜预览，只用来早抓结构性问题，别拿画质当正片质量。
    facts.push("【本次校验对象＝草稿档】草稿档是低分辨率快速预览：**画质/细节类问题不代表正片质量，不判失败**；"
      + "但**肢体数量、人物在场、跨段跳变、本段进度是否越过原文、关键外貌特征**这类结构性问题照常判——这正是草稿档「便宜早筛」的价值。"
      + "判出提示词缺陷时，promptFeedback 写成对本段提示词的修正要求；总控会据此先改 prompt.h3.txt，再按新提示词出正片。");
  }
  // **每镜几何上应有几个背景体量**（用户 2026-10-25：「正片草稿都会随机少一排，应该是里面那排太暗、太远」）：
  //   只列 ×N（N≥2）的类别，连距离一起摆出来；质检照着数，少了就是缺陷，不靠"感觉少了一排"。
  try {
    const sceneKey = safeName(String(seg.scene || ""), "scene");
    const shotsRes = await readState(ctx.jobId, `scene3d/${sceneKey}/shots-${segmentIndex}.json`);
    const shotList = shotsRes.ok && Array.isArray(shotsRes.data?.shots) ? shotsRes.data.shots : [];
    const lines = [];
    let acc = 0;
    for (let i = 0; i < shotList.length; i += 1) {
      const s = shotList[i];
      const start = acc / 24;
      acc += Number(s?.frames) || 0;
      const end = acc / 24;
      const vis = (Array.isArray(s?.visible) ? s.visible : []).filter((x) => Number(x?.count) > 1);
      if (!vis.length) continue;
      lines.push(`- 第 ${i + 1} 镜（约 ${start.toFixed(1)}–${end.toFixed(1)} 秒，${s?.cameraDef?.lens || "?"}mm）：${visibleLine(vis)}`);
    }
    if (lines.length) {
      facts.push("【本段各镜几何上应有的背景体量（程序按机位算的；用来数「有没有少」）】\n" + lines.join("\n")
        + "\n核对方法：按镜看对应时间段内的过程帧，**数一下这一类到底有几个**。明显少于应有的（少一整排/少一整类）——"
        + "例如应有停尸床×8、画面上只数出 6 张——就是缺陷。远处太暗/太小/被遮挡到数不清时，如实写「最远那一排看不清」"
        + "并按规则 12 填 confident=false，**不要猜数**。");
    }
  } catch { /* 没有镜头表就不给这段事实 */ }
  facts.push("【本轮任务】按你的判定规则给出结论 JSON（ok/confident/issues/description/promptFeedback/anchors/keepMemory）。模型能力限制不算失败。");

  // 台词验证（ASR，用户 2026-10-21）：从**同一档成片**抽音轨 → ComfyUI 语音识别 → 与 dialogue.json 逐句比。
  //   不可用（缺 ASR 模型/节点被占/超时）只如实写一条，**不阻断**这次质检。
  let asrResult = null;
  try {
    asrResult = await verifyDialogue(ctx.jobId, segmentIndex, { settings: ctx.settings, tier: frames.tier });
    const line = dialogueAsrFactText(asrResult);
    if (line) facts.push(line);
  } catch (error) {
    facts.push(`【台词验证（ASR，程序实测）】不可用：${String(error?.message || error)}`);
  }

  // 视觉输入：过程帧在前（主体），参考图在后。
  const images = [...frames.paths, ...refImages.slice(0, REF_IMAGE_MAX).map((r) => r.abs)];
  return { ok: true, facts, seg, frames, refImages, images, asr: asrResult };
}

// qc:video 唯一入口（由 qc.js 的 runQc 分派）。
export async function runQcVideo(args = {}, ctx) {
  const startedAt = Date.now();
  const segmentIndex = parseSegIndex(args.segment ?? args.index);
  if (!isSegIndex(segmentIndex)) {
    const error = `成片帧级校验需要 segment（段号，如 12 / 12-1）；实际 ${args.segment ?? args.index}`;
    await logEvent(ctx.jobId, { type: "qc", agent: QC_VIDEO_ID, ok: false, error });
    return { ok: false, tool: "call_agent", role: QC_VIDEO_ID, error, note: "程序不代跑、不造结果" };
  }
  await logEvent(ctx.jobId, { type: "qc", agent: QC_VIDEO_ID, phase: "start", round: ctx.round || 0, segment: segmentIndex, startedAt });

  const built = await buildVideoFacts(ctx, segmentIndex, String(args.tier || ""));
  if (!built.ok) {
    await logEvent(ctx.jobId, { type: "qc", agent: QC_VIDEO_ID, phase: "fail", segment: segmentIndex, error: built.error });
    return { ok: false, tool: "call_agent", role: QC_VIDEO_ID, segment: segmentIndex, error: built.error, note: "拿不到成片过程帧 → 如实失败，不假装检查过" };
  }

  const system = [await fs.readFile(VIDEO_PROMPT, "utf8"), agentSkillNotes(QC_VIDEO_ID), subAgentToolsDoc()].filter(Boolean).join("\n\n");
  const out = await askAgent(ctx.jobId, QC_VIDEO_ID, {
    newFacts: built.facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
    toolRunner: subAgentToolRunner(ctx, QC_VIDEO_ID),
    toolRoundsMax: resolveSubAgentToolRounds(ctx.settings?.agent),
  });
  if (!out.ok) {
    const error = `成片帧级校验调用失败：${out.error}`;
    await logEvent(ctx.jobId, { type: "qc", agent: QC_VIDEO_ID, phase: "fail", segment: segmentIndex, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: QC_VIDEO_ID, segment: segmentIndex, error, note: "质检未产出结论；程序不代跑、不造结果" };
  }
  let parsed = null;
  let parseError = null;
  try {
    parsed = extractJson(out.data.text);
  } catch (error) {
    parseError = error;
  }
  // **判定字段必须显式给出**（用户 2026-11-27 实障：面具整段丢失，QC 却"通过"——根因是程序把
  //   「缺 ok 字段」当成未失败、把 confident=false 也放过去了）。缺字段 → 先要求按格式重出一次；仍缺 → 如实失败，绝不默认通过。
  const verdictIncomplete = (v) => !v || typeof v?.ok !== "boolean" || typeof v?.confident !== "boolean";
  if (!parsed || verdictIncomplete(parsed)) {
    // 非法 JSON / 缺必填判定 → **先按"只重出 JSON"重发一次**（附错误与输出尾部 200 字），仍不合法才升级。
    await logEvent(ctx.jobId, {
      type: "qc", agent: QC_VIDEO_ID, phase: "reformat", segment: segmentIndex,
      error: String(parseError?.message || (verdictIncomplete(parsed) ? "缺少 ok/confident 布尔字段" : "无法解析为 JSON")).slice(0, 300),
    });
    const retry = await askAgent(ctx.jobId, QC_VIDEO_ID, {
      newFacts: [
        VIDEO_REFORMAT,
        `【上次解析错误】${String(parseError?.message || (verdictIncomplete(parsed) ? "缺少 ok/confident 布尔字段" : "无法解析为 JSON")).slice(0, 300)}`,
        `【上一条输出尾部 200 字】\n${String(out.data?.text || "").slice(-200) || "（空）"}`,
      ],
      system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
      toolRunner: subAgentToolRunner(ctx, QC_VIDEO_ID),
      toolRoundsMax: resolveSubAgentToolRounds(ctx.settings?.agent),
    });
    if (retry.ok) {
      try {
        parsed = extractJson(retry.data.text);
        parseError = null;
      } catch (error) {
        parseError = error;
      }
    }
    if (!parsed || verdictIncomplete(parsed)) {
      const message = `成片帧级校验结论不合法（缺 ok/confident 布尔字段或不是 JSON）：${parseError?.message || retry.error || "按格式重出后仍失败"}`;
      await logEvent(ctx.jobId, { type: "qc", agent: QC_VIDEO_ID, phase: "fail", segment: segmentIndex, error: message });
      return { ok: false, tool: "call_agent", role: QC_VIDEO_ID, segment: segmentIndex, error: message, note: "程序不代跑、不造结果；**缺判定字段绝不默认通过**" };
    }
  }

  // **严格判定**：只有显式 `ok:true` 才算通过；`confident:false`（看不清/不确定）**一律不判通过**，
  //   按质检提示词规则 12 交总控/更强模型复核（用户 2026-11-27 定）。
  const videoOk = parsed?.ok === true;
  const confident = parsed?.confident === true;
  // 【导演锁定·结论过滤】（用户 2026-10-25）：锁定项已由用户拍板，质检**不许再把它当问题报上来**。
  //   按"分句里是否含锁定禁词"做结构过滤（不是重判内容），被滤掉的条数如实记进日志/结论。
  const locks = await listLocks(ctx.jobId).catch(() => []);
  const lockedTerms = [...new Set(locks.filter((l) => lockCoversSegment(l, segmentIndex)).flatMap((l) => l.forbid))];
  const dropLockedClauses = (text) => {
    const body = String(text || "");
    if (!lockedTerms.length || !body) return { text: body.trim(), dropped: 0 };
    const clauses = body.split(/(?<=[。；;！!？?\n])/);
    const kept = clauses.filter((c) => !lockedTerms.some((t) => t && c.includes(t)));
    return { text: kept.join("").trim(), dropped: clauses.length - kept.length };
  };
  const issuesF = dropLockedClauses(parsed?.issues);
  const feedbackF = dropLockedClauses(parsed?.promptFeedback);
  const lockedDropped = issuesF.dropped + feedbackF.dropped;
  const issues = issuesF.text;
  const promptFeedback = feedbackF.text;
  const description = String(parsed?.description || "").trim();
  const anchors = Array.isArray(parsed?.anchors) ? parsed.anchors : [];
  const keepMemory = parsed?.keepMemory === undefined ? null : parsed.keepMemory;
  // 关键帧：模型在这一轮的过程帧里挑（不按固定位置取中值）；复制到 segments/<n>/keys/ 供对照与记忆。
  const keyFrames = await saveKeyFrames(ctx.jobId, segmentIndex, built.frames, parsed?.keyFrames).catch((error) => ({
    ok: false, saved: 0, frames: [], note: `关键帧落盘失败：${String(error?.message || error)}`,
  }));

  // 判"是否需处置"（**内容判断来自模型**：ok=false 或它明确给了提示词修补意见）——程序只做结构记账。
  // tier 随抽帧来源走：草稿档＝早筛，处置对象是**本段提示词**（正片按新提示词出）；正片档＝重出本段成片。
  const tier = built.frames?.tier || "final";
  const fromDraft = tier === "draft";
  const tierLabel = fromDraft ? "草稿档" : "正片档";
  // 【草稿档分级】（用户 2026-10-26 报障：同一段草稿反复重出 3 次，太慢）：
  //   草稿只是早筛。**只有结构性硬伤**（剧情事件没发生/人物数量或身份错/跨段跳变/出场越界）才值得停下改提示词重出；
  //   措辞、细节、建议类意见一律 `blocking=false`，记下来留到出正片前一次性改，不再为此重出草稿、再烧一次 GPU。
  const blocking = parsed?.blocking === true; // 缺字段＝按"不阻断"处理（草稿档）
  const adviceOnly = videoOk && confident && Boolean(promptFeedback) && !blocking;
  // **重出只看结构字段**（用户 2026-11-22 纠正）：草稿档＝ok=false 或 blocking=true；正片档＝ok=false。
  //   **confident=false 一律算"未通过"**（用户 2026-11-27）：看不清/不确定不能当通过，交复核。
  //   绝不能用 `Boolean(promptFeedback)` 判——模型写"无"/"无需修改"/"无硬性修正…"都是非空字符串，
  //   会被当成"有意见"，于是段落反复进准备链、重跑预演、重出片（job-c96975 第 20 段实障）。
  //   口径与 prompts/qc/video.txt 一致：正片档 `blocking` 不改变"ok=false 才重出"这条。
  const needsRerender = !videoOk || !confident || (fromDraft && blocking);
  if (adviceOnly) {
    await logEvent(ctx.jobId, {
      type: "qc", agent: QC_VIDEO_ID, round: ctx.round || 0, segment: segmentIndex, tier,
      phase: "draft-advice", promptFeedback,
      note: "草稿档通过；这条提示词意见 blocking=false（措辞/细节类）→ **不重出草稿**，留到出正片前一次性改",
    });
  }
  const escalations = [];
  if (needsRerender) {
    const reasonParts = [];
    if (!videoOk) reasonParts.push(`帧级校验判本段${tierLabel}不合格：${issues || "（模型未给 issues）"}`);
    if (!confident) reasonParts.push(`质检置信度不足（confident=false：看不清/不能确定）——按规则交复核，不判通过`);
    if (promptFeedback) reasonParts.push(`提示词需修正：${promptFeedback}`);
    const reason = reasonParts.join("；");
    // 【落盘护栏】写 segments/<n>/rerender.json 前核对"目标段 == 产物来源段"（段身份/区间，见 segmentIdentity.js）：
    // 质检期间若该段被重组/删除，"这一段需重出"的标记会落到错的段上 → 如实拒绝落盘（不静默、不假装成功）。
    const guard = await guardSegmentWrite({ jobId: ctx.jobId, index: segmentIndex, expected: built.seg, logType: "qc-video" });
    if (!guard.ok) {
      await logEvent(ctx.jobId, {
        type: "qc", agent: QC_VIDEO_ID, phase: "fail", round: ctx.round || 0, segment: segmentIndex,
        error: `落盘护栏：${guard.error}`, guard: { from: guard.from, to: guard.to },
      });
      return { ok: false, tool: "call_agent", role: QC_VIDEO_ID, segment: segmentIndex, error: guard.error, note: "段对不上 → rerender.json 不落盘（如实拒绝）" };
    }
    await writeState(ctx.jobId, segmentRel(segmentIndex, "rerender.json"), {
      needed: true, at: nowIso(), segment: segmentIndex, tier, videoOk, confident, issues, promptFeedback,
      note: fromDraft
        ? "草稿档帧级校验（早筛）判定需修正**本段提示词**；修正须落到 segments/<n>/prompt.h3.txt，正片必须按修正后的提示词出片（重出有 GPU 成本，交总控裁决，程序不自动重出）"
        : "帧级校验判定本段正片档需重出（或提示词已按意见修正、成片与提示词不再一致）；重出有 GPU 成本，交总控裁决，程序不自动重出",
    });
    escalations.push({
      problem: `第 ${segmentIndex} 段${tierLabel}帧级校验未过（videoOk=${videoOk}${confident ? "" : "，confident=false"}）`,
      needs: "conductor",
      reason: `${reason}；${fromDraft ? "这是草稿档早筛：修正须落到本段提示词，正片按新提示词出" : "重出有 GPU 成本"}，如实升级给总控裁决（程序不自动重出）`,
      source: "qc-video",
    });
  }
  const status = escalations.length ? "escalated" : "pass";
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "qc", agent: QC_VIDEO_ID, phase: "done", round: ctx.round || 0, segment: segmentIndex, tier,
    videoOk, confident, status, needsRerender, issues, promptFeedback, description,
    anchors, keepMemory, frames: built.frames.count, refImages: built.refImages.length,
    lockedDropped, lockedTerms, blocking, adviceOnly,
    keyFrames: keyFrames.frames?.map((k) => ({ file: k.file, fromFrame: k.fromFrame, why: k.why })) || [],
    toolRounds: out.session?.toolRounds ?? 0, startedAt, elapsedMs,
  });
  if (escalations.length) {
    await logEvent(ctx.jobId, {
      type: "qc-escalation", agent: QC_VIDEO_ID, round: ctx.round || 0, segment: segmentIndex, tier,
      escalations, note: fromDraft
        ? "草稿档帧级校验（早筛）判出问题：修正须落到本段提示词、正片按新提示词出，如实升级给总控裁决（不判 failed、不自动重出）"
        : "帧级校验改不动/需重出，如实升级给总控裁决（不判 failed、不自动重出）",
    });
  }
  const summary = `第 ${segmentIndex} 段${tierLabel}帧级校验：${status}（videoOk=${videoOk}${confident ? "" : "，confident=false"}，过程帧 ${built.frames.count} 张）`
    + (lockedDropped ? `；已按导演锁定滤掉 ${lockedDropped} 条锁定项相关结论（不再上报）` : "")
    + (adviceOnly ? "；提示词意见已记录（不阻断）→ **不重出草稿**，留到出正片前一次性改" : "")
    + (needsRerender ? (fromDraft ? "；已标「需修正提示词、正片按新提示词出」（交总控裁决）" : "；已标「需重出」（交总控裁决，程序不自动重出）") : "");
  // 处理链（唯一实现见 handlingChain.js）：这次成片校验判了什么、针对哪一段哪一档，如实记一条；
  // 之后 buildChain 比对"这之后有没有对应的重出（call_media 同段同档）"。
  // **必须带 tier**：草稿档与正片档的质检结论本来是同一形状，混在一起会互相"当成已重出"（2026-10-07 修）。
  const target = { kind: "video", segment: segmentIndex, tier };
  await recordQc(ctx.jobId, {
    at: nowIso(), agent: QC_VIDEO_ID, segment: segmentIndex, target,
    targetLabel: targetLabel(target, segmentIndex),
    status, summary, escalations,
  }).catch(() => {});
  return {
    ok: true, tool: "call_agent", role: QC_VIDEO_ID, segment: segmentIndex, tier,
    status, videoOk, confident, needsRerender, issues, promptFeedback, description, anchors, keepMemory,
    lockedDropped, lockedTerms, blocking, adviceOnly,
    keyFrames: keyFrames.frames || [], keyFramesNote: keyFrames.note || "",
    frames: built.frames.files, refImages: built.refImages.map((r) => ({ type: r.type, name: r.name, file: r.file })),
    escalations, summary, startedAt, elapsedMs,
  };
}
