// 3D 预演 → **出片提示词**（H3 六段式）的写手环节（用户 2026-10-16 点名补的"预演链路里缺的那一环"）。
//
// 分工（沿用铁律，**用户 2026-10-16 / 2026-10-17 裁决**）：
//   · **提示词正文只能由 agent 写**——程序**不许**拼字符串代写、不许写死任何一句（"程序化产出 → 总控改不动"是不能接受的）。
//   · 用户 2026-10-17 把"一次写完六段"拆成**三个分工环节 + 一个组装环节**（都走 agent，程序只搬材料、不拼正文）：
//       ① previs:video.scene       空间与环境（可见空间/光线/天气/时间轴；机位以 <Video 1> 为准，不写）
//       ② previs:video.performance 表演（动作/情绪外化/视线/口型/走位；保持原文表演）
//       ③ previs:video.voice       声线与台词（声线块**每个说话人单独一行** + 台词落镜）
//       ④ previs:video.assemble    组装（唯一拿到三份产物的人，合成完整六段式）
//     为什么要拆：一份技能说明一次写完六段，实测"部分内容要提醒才做"，而且容易"改了不该改的（尤其表演）"。
//   · 程序只做：① 把材料**搬给**各环节；② 把三份产物**原样交给** assemble；③ 落盘 + 记录每个环节的产物。
//   · **除"文件落盘且非空"外不做强制校验**（用户 2026-10-17："除了技能提示词，不要有强行的程序验证"）：
//     时间戳、六段齐全、`<Picture N>` 之类只在日志里记 warning，**不阻断**、不自动改正文。
//
// 与既有家底的分工（**不另起一套**）：
//   · 输入「镜头表 + 走位表」＝ tools/previs-shots.mjs 拍板后落的 `scene3d/<场景>/shots-<段>.json`（同一份文件里既有 shots 又有 blocking）；
//   · 「本段原文/时长」＝ materials.segmentAnchorFacts（**唯一口径**，与 previsShots 同源）；
//   · 「六段格式要求」＝本路线自己的 `prompts/agents/previs.video.assemble.txt`（**不再内联 usage_instructions.txt**：
//     那份是首尾帧/FLF 路线的规范，混着"起始帧当 Subject、尾帧连续性、机位景别焦段"，用在本路线会串味）；
//   · 产物落盘位置＝ **工作台既有的** `segments/<段号>/prompt.h3.txt`（见 paths.segmentRel(n, SEG.prompt)）——只落调用方给的那个作业。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, safeName, stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, writeState, fileFingerprint, sameFingerprint } from "./state.js";
import { askAgent } from "./agentSession.js";
import { logEvent, nowIso } from "./log.js";
import { agentSkillNotes } from "./skills.js";
import { segmentAnchorFacts, unlistedStageCharacters } from "./materials.js";
import { getSceneRegistry } from "./positions.js";
import { loadJobSettings, audioRefsBindingFactText, resolveAudioRefs } from "./jobSettings.js";
// 角色外观锚点 / 用户已确认的「音频↔角色」：写进 subject 行，并在落盘前做结构自检
// （用户 2026-12-02 实障：宗馨薇面具消失、拆件工与她互换、观澜参考音没绑）。
import { readCharacters, audioBindingFactText, audioCharacterBindings } from "./characters.js";
import { checkCharacterAnchors, checkAudioBindings } from "./enrich.js";
import { countSpokenChars, DIALOGUE_HARD_RATE } from "./sentences.js";
import { promptSourceSig } from "./previsShots.js";
import { CLOSING_LINE, checkVoiceOnlyUtterances } from "./enrich.js";
import { FPS, timecodeOf, shotTableFact, shotTimecodeFact, cameraTableFact, blockingFact } from "./shotPlanFacts.js";
// 导演锁定（人工拍板的意见）：写提示词时既当硬事实喂进去，落盘前也**硬校验**（禁词不许出现、要求必须出现）。
import { listLocks, locksFactText, checkLockedTexts, checkRequiredTexts } from "./directorLocks.js";
// 台词归属护栏（唯一实现在 segmentIdentity.js）：本段提示词只能写本段台词。
import { assertDialogueScope } from "./segmentIdentity.js";
// 参考图↔提示词结构对账（唯一实现在 promptRefsCheck.js）：编号越界 / 视觉主体没图 → 不落盘。
import { checkPromptRefs } from "./promptRefsCheck.js";
import { bindProgramRefsInPrompt } from "./programRefs.js";

export { timecodeOf };

// agent id 与提示词文件（文件映射规则照 `previs:space → previs.space.txt`）：冒号落成点。
export const PREVIS_VIDEO_SCENE_AGENT = "previs:video.scene";
export const PREVIS_VIDEO_PERFORMANCE_AGENT = "previs:video.performance";
export const PREVIS_VIDEO_VOICE_AGENT = "previs:video.voice";
export const PREVIS_VIDEO_ASSEMBLE_AGENT = "previs:video.assemble";
// 兼容旧导出名（日志/调用方看"主环节"时用组装环节）。
export const PREVIS_VIDEO_AGENT = PREVIS_VIDEO_ASSEMBLE_AGENT;

const PROMPT_DIR = path.join(PROMPTS_DIR, "agents");
const STAGE_DEFS = {
  scene: { agent: PREVIS_VIDEO_SCENE_AGENT, prompt: path.join(PROMPT_DIR, "previs.video.scene.txt") },
  performance: { agent: PREVIS_VIDEO_PERFORMANCE_AGENT, prompt: path.join(PROMPT_DIR, "previs.video.performance.txt") },
  voice: { agent: PREVIS_VIDEO_VOICE_AGENT, prompt: path.join(PROMPT_DIR, "previs.video.voice.txt") },
  assemble: { agent: PREVIS_VIDEO_ASSEMBLE_AGENT, prompt: path.join(PROMPT_DIR, "previs.video.assemble.txt") },
};
const H3_SECTIONS = [
  "subject_definitions:",
  "summary:",
  "retention_analysis:",
  "detailed_description:",
  "overall_soundscape:",
  "non_diegetic_music:",
];

// 若模型把整段正文包在 ``` 代码块里，**结构去壳**（只去一层外壳，不改内容）；否则原样返回。
function stripFence(text) {
  const t = String(text || "").trim();
  const m = t.match(/^```[A-Za-z0-9_-]*\s*\n([\s\S]*?)\n```$/);
  return m ? m[1].trim() : t;
}

// ── 材料（程序只搬事实）─────────────────────────────────────────────
// 参考图清单：**第 1 张＝场景图、第 2..N＝各角色图**（顺序就是下游 <Picture N> 的编号）。
//   只列**文件真的在**的那些（不在的如实记 missing，不假装有）；只出声（voiceOnly）的角色不列。
//   **只取本段出场角色**（segments.json 的 characters，用户 2026-10-19 第三次强调）：
//   预演路线以前把整张角色表都塞进来（第 1 段 10 张图），和 enrich 的"按段名单取"口径不一致。
function normName(v) {
  return String(v ?? "").replace(/\s+/g, "").trim();
}

async function buildRefList(jobId, scene, camera = "", segmentCharacters = [], segment = 0) {
  const refs = [];
  const missing = [];
  // 本段出场角色（按名字/别名匹配；名单为空＝不限制，旧任务兼容）。
  const allowed = (Array.isArray(segmentCharacters) ? segmentCharacters : []).map(normName).filter(Boolean);
  // **角色全集要并上镜头表/走位表**（用户 2026-11-24 实障 job-c96975）：segments.json 的 characters 常常只登记主角，
  //   而镜头表 cast / 走位表 actors 里还有拆件工甲/乙 —— 只按 characters 取图，两个工人整片没有身份参考图，
  //   每段长相都不一样。这里以"原文登记 ∪ 镜头表 ∪ 走位表"为全集，谁在场就必须有谁的图。
  const castNames = new Set(allowed);
  if (segment) {
    const shotsRes = await readState(jobId, `scene3d/${safeName(scene, "scene")}/shots-${segment}.json`).catch(() => ({ ok: false }));
    const doc = shotsRes.ok ? shotsRes.data : null;
    for (const s of (Array.isArray(doc?.shots) ? doc.shots : [])) {
      for (const c of (Array.isArray(s?.cast) ? s.cast : [])) { const n = normName(c); if (n) castNames.add(n); }
    }
    for (const a of (Array.isArray(doc?.blocking?.actors) ? doc.blocking.actors : [])) {
      const n = normName(a?.occupant); if (n) castNames.add(n);
    }
  }
  const inSegment = (role) => {
    if (!castNames.size) return true;
    const names = [role?.name, ...(Array.isArray(role?.aliases) ? role.aliases : [])].map(normName).filter(Boolean);
    return names.some((n) => castNames.has(n));
  };
  const scenesRes = await readState(jobId, "scenes.json");
  const scenes = scenesRes.ok && Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [];
  const entry = scenes.find((s) => String(s?.name ?? "").trim() === String(scene).trim()) || null;
  // 场景图两版（用户 2026-10-17）：有该机位的「机位匹配版」就优先用它（给视频模型当环境参考）；
  //   没有才退回 scenes 表的 image.file（用户图/旧底图）。45° 建模图**不参与**出片参考。
  const camRel = camera ? String(entry?.image?.cameras?.[camera] || "").trim() : "";
  // 用户自己给的场景图就是出片用的环境参考（不需要再生成机位匹配版）；agent 生成的场景则必须先出机位匹配版，
  //   否则会退回到 45° 建模图（俯视会渗进成片）——这里如实记 missing，由上层拒绝写提示词。
  const isUserScene = String(entry?.image?.source || "") === "user";
  if (camera && !camRel && !isUserScene) {
    missing.push(`场景「${scene}」没有 ${camera} 机位的机位匹配版场景图（先跑 run_previs_scene_cam）`);
  }
  const sceneRelFile = isUserScene
    ? (String(entry?.image?.file || "").trim() || camRel)
    : (camRel || String(entry?.image?.file || "").trim());
  if (sceneRelFile) {
    const abs = stateFile(jobId, sceneRelFile);
    const ok = await fs.access(abs).then(() => true).catch(() => false);
    const tag = camRel && sceneRelFile === camRel ? `（${camera} 机位匹配版）` : (isUserScene ? "（用户图）" : "");
    if (ok) refs.push({ label: `场景「${scene}」${tag}`, rel: sceneRelFile, abs });
    else missing.push(`场景「${scene}」的参考图 ${sceneRelFile}`);
  } else missing.push(`场景「${scene}」没有记参考图（scenes.json 的 image.file 为空）`);

  // 同一场景的**辅助参考图**（2026-10-18；2026-10-21 定名）：主图是特写，辅助图是周围环境（全景/侧面）。
  //   出片时必须一起挂——只给特写的话，侧面/反打镜头没有环境依据，会穿帮。
  //   排在场景主图之后、角色之前；顺序就是 <Picture N> 的编号。文件不在就如实记 missing，不假装有。
  const sceneDetails = [];
  for (const extra of (Array.isArray(entry?.image?.extraFiles) ? entry.image.extraFiles : [])) {
    const rel = String(extra?.file || '').trim();
    if (!rel) continue;
    const abs = stateFile(jobId, rel);
    const ok = await fs.access(abs).then(() => true).catch(() => false);
    const usage = String(extra?.usage || '').trim() || '周围环境（全景/侧面）';
    if (ok) {
      refs.push({ label: `场景「${scene}」辅助参考（${usage}）`, rel, abs });
      sceneDetails.push({ rel, usage });
    } else missing.push(`场景「${scene}」的辅助参考图 ${rel}`);
  }

  const rolesRes = await readState(jobId, "roles.json");
  const allRoles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  const roles = allRoles.filter(inSegment);
  const presentRoles = new Set();
  for (const r of roles) {
    if (r?.voiceOnly === true) continue;   // 只出声、无实体 → 不出参考图
    const file = String(r?.image?.file || "").trim();
    const name = String(r?.name || "").trim();
    if (!file) { missing.push(`角色「${name}」没有记参考图`); continue; }
    const abs = stateFile(jobId, file);
    const ok = await fs.access(abs).then(() => true).catch(() => false);
    if (ok) { refs.push({ label: `角色「${name}」`, rel: file, abs }); presentRoles.add(normName(name)); }
    else missing.push(`角色「${name}」的参考图 ${file}`);
  }
  // **在场但没有图的角色 → 硬问题**（用户 2026-11-24：不许让模型凭文字临场画人）。
  //   只算 roles.json 里确实定义过的角色：剧本里的泛称（"追兵"）没定义，记 missing 即可，不阻断。
  const castMissing = [];
  for (const r of allRoles) {
    if (r?.voiceOnly === true) continue;
    const names = [r?.name, ...(Array.isArray(r?.aliases) ? r.aliases : [])].map(normName).filter(Boolean);
    if (!names.some((n) => castNames.has(n))) continue;
    if (names.some((n) => presentRoles.has(n))) continue;
    castMissing.push(String(r?.name || "(无名)"));
  }

  // 主体编号（用户 2026-10-17 口径；2026-10-22 收紧）：<Subject 1>＝场景（**同场景的补充参考图写在这一行里**，
  //   不各自占一个 Subject），<Subject N..>＝角色（含 voiceOnly），最后一个＝3D 预演。
  //   为什么不再给补充图独立 Subject：另起一个同名环境主体，视频模型会把它当成另一处地点/背景
  //   （实测 job-0d54a2：第 1 段把「院子内」补图写成 `<Subject 2>是十七号楼门口`，成片背景变成门后的院子）。
  const subjectDetails = [];   // 场景这一行的附加 <Picture N>
  let pic = 1;                 // 场景＝Picture 1
  for (const d of sceneDetails) {
    pic += 1;
    subjectDetails.push({ picture: pic, usage: d.usage });
  }
  const subjects = [{ n: 1, kind: "scene", name: scene, picture: 1, details: subjectDetails, voiceOnly: false }];
  for (const r of roles) {
    const name = String(r?.name || "").trim();
    if (!name) continue;
    const voiceOnly = r?.voiceOnly === true;
    const file = String(r?.image?.file || "").trim();
    const hasPic = !voiceOnly && !!file && await fs.access(stateFile(jobId, file)).then(() => true).catch(() => false);
    if (hasPic) pic += 1;
    subjects.push({
      n: subjects.length + 1, kind: "character", name, picture: hasPic ? pic : null, voiceOnly,
      // 作者写在角色表里的外观锚点（面具/义体/护目镜/服装…）：assemble 必须把它写进 subject 行的
      // 「关键识别特征」，否则模型只剩参考图一条线索，实测会丢面具、把两个相近角色互换。
      appearanceAnchor: String(r?.appearanceAnchor || "").trim(),
    });
  }
  subjects.push({ n: subjects.length + 1, kind: "previs", name: "本段 3D 运镜预演", picture: null, video: 1, voiceOnly: false });

  // **人物位置关系图**（用户 2026-10-26）：全景定"人物在空间哪儿、头朝哪"，排在所有角色图之后。
  //   为什么需要：特写里环境被遮住，H3 拿不到人物位置，实测第 2/3 段人物一会第二排一会第三排、头一会朝里一会朝外。
  //   这张图不描述首帧，只描述**人物与场景的位置关系**；出片时当普通参考图喂进去即可（不必解释用途）。
  const mapRel = `segments/${segment}/position-map.png`;
  if (segment && await fs.access(stateFile(jobId, mapRel)).then(() => true).catch(() => false)) {
    pic += 1;
    refs.push({ label: "人物位置关系图（全景：人物在场景中的位置/朝向）", rel: mapRel, abs: stateFile(jobId, mapRel) });
    subjectDetails.push({ picture: pic, usage: "人物位置关系（人物在场景中的位置与朝向；只取位置关系，不取画风）" });
  }
  return { refs, missing, subjects, castMissing };
}

// ── 台词 → 镜号 / 时间轴（程序只做**规则**，不改台词内容）──────────────
// 用户 2026-10-17：「台词太长只能是从中间逗号的部分切了，这个也是没有办法的事情」。
//   · 归属表每句都有 `shot`（第几镜，1 起）时，按该镜帧数算容量：容量 = 帧数 ÷ fps × 硬标准字/秒；
//   · 超过容量 → 在这句的**逗号/顿号**处切成两段，前半留原镜、后半移到**下一镜**（相邻两镜）；
//   · 没有逗号可切（或已经是最后一镜）→ **整句留在原镜**并记一条 warning（不硬切）。
// 为什么用 sentences.DIALOGUE_HARD_RATE（2.2 字/秒）：仓库里"台词容量"的唯一口径就是它。
const DIALOGUE_COMMA = /[，,、]/;

export function planDialogueSplit({ lines = [], shots = [], fps = FPS, rate = DIALOGUE_HARD_RATE } = {}) {
  const shotList = Array.isArray(shots) ? shots : [];
  const out = [];
  const warnings = [];
  for (const raw of Array.isArray(lines) ? lines : []) {
    if (raw?.drop === true) continue;                       // 归属表标了弃用 → 不参与
    const text = String(raw?.text ?? "").trim();
    if (!text) continue;
    const shotNo = Number(raw?.shot);
    const shot = Number.isInteger(shotNo) && shotNo >= 1 ? shotNo : null;
    const speaker = String(raw?.speaker ?? "").trim();
    // mode 必须原样往下带（speech/inner/off）：画外音/心声要写成三行标记，不能当画内开口
    //   （用户 2026-11-11 实障：段 8 观澜的 off 台词被真的念出来且没有任何画外音标记）。
    const modeRaw = String(raw?.mode ?? "").trim().toLowerCase();
    const mode = ["speech", "inner", "off"].includes(modeRaw) ? modeRaw : "";
    const chars = countSpokenChars(text);
    const entry = { text, speaker, shot, mode, chars, parts: [{ text, shot }], split: false, note: "" };
    if (shot == null) {
      // 归属表没给镜号：程序不替它落镜（那是内容判断）——原样交给写手按语义落。
      entry.note = "归属表没给 shot（镜号），未做容量切分";
      out.push(entry);
      continue;
    }
    const frames = Number(shotList[shot - 1]?.frames) || 0;
    const seconds = frames > 0 ? frames / fps : 0;
    const capacity = frames > 0 ? Math.max(1, Math.floor(seconds * rate)) : 0;
    entry.capacity = capacity;
    entry.frames = frames;
    if (!capacity || chars <= capacity) { out.push(entry); continue; }

    // 找逗号/顿号：左右都必须有字（句首/句尾的标点不算切点）。
    const cutPoints = [];
    for (let i = 0; i < text.length; i += 1) {
      if (!DIALOGUE_COMMA.test(text[i])) continue;
      if (countSpokenChars(text.slice(0, i)) === 0) continue;
      if (countSpokenChars(text.slice(i + 1)) === 0) continue;
      cutPoints.push(i);
    }
    if (!cutPoints.length) {
      entry.note = `因时长不足需要切分，但这句没有逗号可切 → 整句留在第 ${shot} 镜（不硬切）`;
      warnings.push(entry.note);
      out.push(entry);
      continue;
    }
    if (shot >= shotList.length) {
      entry.note = `因时长不足需要切分，但这是最后一镜（第 ${shot} 镜）、后面没有相邻镜可接 → 整句留在原镜（不硬切）`;
      warnings.push(entry.note);
      out.push(entry);
      continue;
    }
    // 选切点：优先"前半仍装得下"里最靠后的那个；都不装得下就取最靠前的逗号。
    let best = null;
    for (const i of cutPoints) {
      const leftChars = countSpokenChars(text.slice(0, i));
      const score = leftChars <= capacity ? capacity - leftChars : 1000 + (leftChars - capacity);
      if (!best || score < best.score) best = { i, leftChars, score };
    }
    // 前半包含这个逗号（left+right 拼回去与原文逐字相同，不丢标点）；后半移到下一镜。
    const left = text.slice(0, best.i + 1).trim();
    const right = text.slice(best.i + 1).trim();
    entry.parts = [
      { text: left, shot },
      { text: right, shot: shot + 1 },
    ];
    entry.split = true;
    entry.note = `因时长不足在逗号处切分：第 ${shot} 镜 ${frames} 帧≈${seconds.toFixed(2)}s、容量 ${capacity} 字`
      + `（硬标准 ${rate} 字/秒），本句 ${chars} 字 → 「${left}」留第 ${shot} 镜、「${right}」移第 ${shot + 1} 镜`;
    warnings.push(entry.note);
    out.push(entry);
  }
  return { lines: out, warnings, fps, rate };
}

// ── 各环节的材料（纯结构搬运，不替 agent 写词）────────────────────────
// （镜头表/时间码/机位表/走位表的格式化**唯一实现**已抽到 lib/shotPlanFacts.js——enrich 也要用同一份。）

// 台词 → 镜号（程序按各镜帧数×硬标准算过容量；切好的分段就是落镜方案）。
function dialoguePlacementFact(dialoguePlan) {
  const planLines = Array.isArray(dialoguePlan?.lines) ? dialoguePlan.lines : [];
  if (!planLines.length) return "【台词 → 镜号】本段没有可用的台词归属（dialogue.json 没读到或本段无台词）——不许自己编台词。";
  const modeLabel = (m) => (m === "off" ? "mode=off（画外音：声音要出、画面里的人嘴唇不动）"
    : m === "inner" ? "mode=inner（心声：声音要出、嘴唇不动）"
      : m === "speech" ? "mode=speech（画内开口）" : "mode=未标（按原文判断）");
  const body = planLines.map((l) => {
    const who = l.speaker ? `说话人 ${l.speaker}` : "说话人未写";
    const mode = modeLabel(l.mode);
    if (l.parts.length > 1) {
      return `- ${who}｜${mode}｜原句「${l.text}」（${l.chars} 字）\n`
        + l.parts.map((p) => `    · 第 ${p.shot} 镜：「${p.text}」`).join("\n")
        + `\n    （${l.note}）`;
    }
    const where = l.shot == null ? "镜号未给（按语义落镜）" : `第 ${l.shot} 镜`;
    const cap = l.capacity ? `；该镜容量 ${l.capacity} 字、本句 ${l.chars} 字` : "";
    return `- ${who}｜${mode}｜${where}：「${l.text}」${cap}${l.note ? `（${l.note}）` : ""}`;
  }).join("\n");
  return "【台词 → 镜号（程序按各镜帧数×硬标准算过容量；**下面列出的分段就是落镜方案**）】\n"
    + `口径：容量 = 该镜帧数 ÷ ${dialoguePlan.fps || FPS}fps × ${dialoguePlan.rate} 字/秒（硬标准，与分段/质检同一口径）。\n`
    + "**逐字照下面的分段写**：标了「移第 N 镜」的后半句必须落到第 N 镜；**不要**把切开的句子又合并回去，也不要自己再切。\n"
    + "**台词行格式按 mode 分开写**：mode=speech 写成 `画内说话` + `<Subject N> (SN) says:` + `<d>…</d>`；"
    + "mode=inner/off（心声/画外音）**必须写成三行**——先单独一行 `画外音`，再 `<Subject N> (SN) says:`，再 `<d>…</d>`，"
    + "并且画面里的人嘴唇不动、声音照常能听见。\n"
    + body;
}

// 说话人清单（**只列本段真的开口的人**；标出 voiceOnly）。
//   用户 2026-10-19：不开口的角色不要写声线，否则下游会把它的参考音频一起上传，音色会串到别的角色身上。
function speakersFact(roles, dialoguePlan) {
  const names = new Set();
  for (const l of (Array.isArray(dialoguePlan?.lines) ? dialoguePlan.lines : [])) {
    const n = String(l?.speaker || "").trim();
    if (n) names.add(n);
  }
  if (!names.size) return "【本段说话人（角色表）】材料里没有点名任何角色（roles.json 没读到或本段无人物）——按原文判断谁开口；不要编角色。";
  const byName = new Map((Array.isArray(roles) ? roles : []).map((r) => [String(r?.name || "").trim(), r]));
  const lines = [...names].map((n) => {
    const r = byName.get(n);
    if (!r) return `- ${n}（roles.json 里没有这个角色；按原文写，不要编设定）`;
    return `- ${n}｜voiceOnly=${r.voiceOnly === true ? "true（只出声、没有实体，只以意识音存在）" : "false（有实体）"}`;
  });
  return "【本段说话人（角色表）】\n" + lines.join("\n");
}

// 参考图清单（第 1 张＝场景图、第 2..N＝各角色图；顺序＝下游 <Picture N> 的编号）。
function refsFact(refs, refMissing) {
  const refLines = (refs || []).map((r, i) => `第 ${i + 1} 张（= <Picture ${i + 1}>）：${r.label}（${r.rel}）`);
  return "【参考图清单（喂给下游的顺序就是 <Picture N> 的编号；**顺序不可换**）】\n"
    + (refLines.length ? refLines.join("\n") : "（没有可用的参考图）")
    + "\n（顺序口径：场景主图 → 同一场景的局部补充图 → 各角色；补充图只补那一处细节，不改变场景整体布局。）"
    + "\n另有一段 3D 预演视频作为 **<Video 1>**（本段的机位顺序 / 运镜 / 人物走位的运动参考）。"
    + "\n（`<Picture N>` / `<Video 1>` 只出现在 subject_definitions 与 retention_analysis；summary、detailed_description 里一律用 `<Subject N>`。）"
    + (refMissing.length ? `\n（如实记：这些引用的参考图**文件不在**，没有喂进来：${refMissing.join("；")}）` : "");
}

// 主体编号（**唯一一份**）：Subject 1＝场景、Subject 2..＝角色（含 voiceOnly）、最后一个＝3D 预演。
//   为什么由程序给：编号必须与喂图顺序逐一对上；内容（谁是谁、声线）仍由 agent 写。
function subjectsFact(subjects) {
  const lines = (subjects || []).map((s) => {
    if (s.kind === "scene") {
      // 同一场景的补充参考图**写在这一行里**（不另起主体）：模型才不会把它当成另一处地点/背景。
      const extras = (Array.isArray(s.details) ? s.details : [])
        .map((d) => `与 <Picture ${d.picture}>（同一地点的${d.usage || "周围环境"}，只补这一侧/这一角，**不是另一处场景、不作为本段背景**）`)
        .join("");
      return `<Subject ${s.n}>＝场景「${s.name}」，参考 <Picture ${s.picture}>${extras}`;
    }
    if (s.kind === "scene-detail") return `<Subject ${s.n}>＝场景「${s.name}」的辅助参考（${s.usage || "周围环境"}），参考 <Picture ${s.picture}>（补这一侧/这一角的环境依据，不改变整体布局；侧面/反打镜头必须靠它，不然会穿帮）`;
    if (s.kind === "previs") return `<Subject ${s.n}>＝3D 运镜预演，参考 <Video ${s.video}>（不占 Picture；只取机位/运镜/走位，不取材质/颜色/灯光）`;
    const pic = s.picture ? `参考 <Picture ${s.picture}>` : "无参考图（voiceOnly，仅画外音）";
    const anchor = String(s.appearanceAnchor || "").trim();
    return `<Subject ${s.n}>＝角色「${s.name}」，${pic}（说话编号 S${s.n}）`
      + (anchor ? `｜关键识别特征（角色表原文，**必须逐字写进 subject 行**）：${anchor}` : "");
  });
  return "【主体编号（写 subject_definitions 与正文都用它；台词行的 S 编号＝Subject 编号）】\n" + lines.join("\n");
}

function durationFact(estSeconds, totalFrames, shots) {
  return `【时长 / fps / 总帧数】目标时长 ${estSeconds} 秒、${FPS}fps、**总帧数 ${totalFrames} 帧**`
    + `（＝各镜帧数之和；下游 H3 的 length 网格 17g+5 已对齐；共 ${(shots || []).length} 镜）。`;
}

// 各环节的"任务"最后一条（只告诉它写哪一块，不替它写）。
function taskFact(stage, scene, segment) {
  const head = `【任务】场景＝${scene}，段＝第 ${segment} 段。`;
  if (stage === "scene") return head + "只写【空间与环境】产物：逐镜「可见空间 / 光线与天气 / 依据」。**不写机位、景别、焦段、朝向、运镜**（那些按预演执行），不写表演、不写台词与声线；人物与场景一律用 `<Subject N>`，不写角色名、不写参考图约束。";
  if (stage === "performance") return head + "只写【表演】产物：逐镜人物动作/情绪外化/视线/口型/走位；**保持原文的表演，不要自行增删动作**；人物一律用 `<Subject N>`，一镜只写一个状态；不写机位与声线。";
  if (stage === "voice") return head + "只写【声线与台词】产物：①每个说话人**单独一行**的主体行（`<Subject N>是…，参考 <Picture N>，声线描述：…` 或 `声线参考：<Audio N>/…`）；②逐镜台词行（`<Subject N> (SN) says:` + `<d>`）。台词逐字来自原文，不编参考音频。";
  return head + "把三份产物组装成**六段式正文**（只输出这些正文）：`subject_definitions` 每行一个主体（`<Subject N>是…，参考 <Picture N>`；同一场景的补充图写进场景那一行，不另起主体）；`summary` / `detailed_description` 只用 `<Subject N>`；`retention_analysis` 用 `<Picture N>` / `<Video 1>`；"
    + "**不写机位**：`detailed_description` 不写相机在哪/朝哪/什么景别/多少毫米/推拉摇移——机位、景别、焦段、运镜一律以 `<Video 1>`（3D 预演）为准（用户 2026-12-02 定：文字写机位会和参考图/预演打架）；只写人物动作、可见空间、光线与台词；"
    + "不写首尾帧区块（那是另一条路线）。";
}

// 永久遮挡口鼻的角色（面具/面罩）：把"嘴唇…"这类套话换成面具表面的描写。
//   只在**本段只有一个实体角色、且正是遮挡角色**时替换（有别人在场时"嘴唇"可能指别人，不碰）。
//   返回 { text, replaced }。
export function maskSafePrompt(promptText, roles = []) {
  const text = String(promptText || "");
  const people = (Array.isArray(roles) ? roles : []).filter((r) => r && r.voiceOnly !== true);
  const masked = people.filter((r) => /面具|面罩/.test(String(r?.appearanceAnchor || "")));
  if (masked.length !== 1) return { text, replaced: 0 };
  // 段落标记**全角/半角冒号都认**（模型时常写 `subject_definitions：`，只认半角会整段判断失效）。
  const sec = (src, label, from = 0) => {
    const a = src.indexOf(`${label}:`, from);
    const b = src.indexOf(`${label}：`, from);
    if (a < 0) return b;
    if (b < 0) return a;
    return Math.min(a, b);
  };
  const si = sec(text, "subject_definitions");
  const ei = si >= 0 ? sec(text, "summary", si + 1) : -1;
  const defs = si >= 0 ? text.slice(si, ei > si ? ei : undefined) : text;
  const name = String(masked[0]?.name || "").trim();
  if (!name || !defs.includes(name)) return { text, replaced: 0 };
  const others = people.filter((r) => String(r?.name || "").trim() !== name && defs.includes(String(r?.name || "").trim()));
  if (others.length) return { text, replaced: 0 };
  // **只改 detailed_description 正文**（用户 2026-12-02 实障）：subject_definitions 里 voiceOnly 角色的
  //   「嘴唇不动」说的是"画外音时画面里没人开口"，替换成「面具下沿不动」会凭空给无实体角色安一张面具。
  const di = sec(text, "detailed_description");
  if (di < 0) return { text, replaced: 0 };
  const ends = ["overall_soundscape", "non_diegetic_music"]
    .map((k) => sec(text, k, di + 1)).filter((i) => i > di);
  const de = ends.length ? Math.min(...ends) : text.length;
  let body = text.slice(di, de);
  let replaced = 0;
  const pairs = [
    [/嘴唇开合/g, "面具下沿随下颌轻动、声音从面具后传出"],
    [/嘴唇闭合/g, "面具下沿不动"],
    [/嘴唇微动/g, "面具下沿微动"],
    [/口型为说话状态/g, "面具下沿随下颌轻动、声音从面具后传出"],
    [/口型无/g, "面具下沿不动"],
    [/口型/g, "面具下沿"],
    [/唇形放小/g, "面具下沿不动"],
    [/唇形/g, "面具下沿"],
    [/嘴唇/g, "面具下沿"],
  ];
  for (const [re, to] of pairs) {
    body = body.replace(re, (m) => { replaced += 1; return to; });
  }
  return { text: text.slice(0, di) + body + text.slice(de), replaced };
}

// ── 结构提示（**只记 warning、不阻断**，用户 2026-10-17 明确撤掉强行验证）────────
//   ① 时间戳个数/数值（降级为 warning，只在日志里提示）；
//   ② 六段是否齐全（warning）；
//   ③ 声线块是否把多个说话人写在同一行（warning）。
export function reconcileVideoPrompt(prompt, { shots = [], fps = FPS } = {}) {
  const text = String(prompt || "");
  const warnings = [];
  const shotCount = Array.isArray(shots) ? shots.length : 0;

  // 期望时间码：第 k（k≥2）镜起点＝前面各镜帧数之和 ÷ fps。
  const expected = [];
  let acc = 0;
  for (let i = 0; i < shotCount; i += 1) {
    if (i > 0) expected.push({ index: i + 1, frames: acc, seconds: acc / fps, timecode: timecodeOf(acc, fps) });
    acc += Number(shots[i]?.frames) || 0;
  }

  // ① 时间戳条数与数值 → warning（不阻断）。
  const stamps = [...text.matchAll(/At\s+(\d{1,2}):(\d{2})\.(\d{3})/g)]
    .map((m) => ({ raw: m[0].trim(), seconds: Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 1000 }));
  const wantCount = Math.max(0, shotCount - 1);
  if (stamps.length !== wantCount) {
    warnings.push(`时间戳个数与镜头数不一致：提示词 ${stamps.length} 个 / 按镜头表应为 ${wantCount} 个（镜头 ${shotCount} 个）——仅供参考，不阻断`);
  }
  for (let i = 0; i < expected.length; i += 1) {
    const got = stamps[i];
    if (!got) { warnings.push(`第 ${expected[i].index} 镜（起点应 At ${expected[i].timecode}）：提示词里找不到对应时间戳——仅供参考，不阻断`); continue; }
    if (Math.abs(got.seconds - expected[i].seconds) > 0.05) {
      warnings.push(`第 ${expected[i].index} 镜：提示词写「${got.raw}」（≈${got.seconds.toFixed(3)}s），按镜头表应为 At ${expected[i].timecode}（累计 ${expected[i].frames} 帧 ÷ ${fps}）——仅供参考，不阻断`);
    }
  }
  if (stamps.length > expected.length) {
    warnings.push(`时间戳多出 ${stamps.length - expected.length} 个（按镜头表应只有 ${expected.length} 个）——仅供参考，不阻断`);
  }

  // ② 六段结构（只核在不在，缺段记 warning）。
  const missingSections = H3_SECTIONS.filter((s) => !text.includes(s));
  if (missingSections.length) warnings.push(`六段格式缺段：${missingSections.join("、")}——仅供参考，不阻断`);

  // ③ subject_definitions：一行一个主体（声线写在角色行里）；只提示，不阻断。
  const subjectLines = text.split("\n").map((l) => l.trim()).filter((l) => /^<Subject\s*\d+>/.test(l));
  const mergedSubjectLines = subjectLines.filter((l) => (l.match(/<Subject\s*\d+>/g) || []).length > 1);
  if (mergedSubjectLines.length) {
    warnings.push(`subject_definitions 疑似把多个主体写在同一行（要求一行一个 <Subject N>）：${mergedSubjectLines.map((l) => l.slice(0, 60)).join(" / ")}——仅供参考，不阻断`);
  }

  // ④ detailed_description 只放正式提示词：出现 <Picture N>/<Video N>/"保持/参考/以…为准" → 提示改用 <Subject N>。
  const detailed = (text.split(/detailed_description\s*[:：]/)[1] || "").split(/\noverall_soundscape\s*[:：]/)[0];
  if (/<Picture\s*\d+>/i.test(detailed)) {
    warnings.push("detailed_description 里出现了 <Picture N>——按新口径正文只用 <Subject N>（参考约束只写在 subject_definitions）——仅供参考，不阻断");
  }
  if (/<Video\s*\d+>/i.test(detailed)) {
    warnings.push("detailed_description 里出现了 <Video N>——正文应改用 <Subject N> 指本段 3D 预演主体——仅供参考，不阻断");
  }
  if (/(?:保持|参考|以)\s*`?<Picture/i.test(detailed)) {
    warnings.push("detailed_description 里残留了「保持/参考 <Picture N>」这类参考约束——应删除，身份与服装已由 subject_definitions 绑定——仅供参考，不阻断");
  }
  // ⑤ 预演路线（2026-12-02 用户定）：正文**不写机位/景别/焦段/运镜**——全部以 <Video 1> 为准。
  //   这里只做结构提示：出现 cam id / 世界坐标 / 镜头语言 → 应该删掉（不是"翻译成另一套机位"）。
  if (/cam-[A-Za-z0-9_-]+/.test(detailed)) {
    warnings.push("detailed_description 里出现了 `cam-*` 机位 id——机位以 <Video 1> 为准，正文不写机位（删掉 id，不要翻译成机位句）——仅供参考，不阻断");
  }
  if (/\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\]/.test(detailed)) {
    warnings.push("detailed_description 里出现了世界坐标数组——正文不写坐标/机位（以 <Video 1> 为准）——仅供参考，不阻断");
  }
  if (/(相机|机位|景别|特写|近景|中景|全景|远景|焦段|毫米|\d+\s*mm|推拉摇移|固定机位|推镜|拉镜|摇镜|跟拍|俯拍|仰拍)/.test(detailed)) {
    warnings.push("detailed_description 里出现了机位/景别/焦段/运镜词——本路线正文不写镜头语言，机位一律以 <Video 1> 为准（写多会和预演/参考图打架）——仅供参考，不阻断");
  }

  return {
    warnings,
    counts: {
      stamps: stamps.length, wantCount, shotCount,
      subjectLines: subjectLines.length, mergedSubjectLines: mergedSubjectLines.length,
      voiceLines: 0, mergedVoiceLines: 0,
    },
    missingSections,
  };
}

// ── 跑一个环节（独立会话；每次运行随机尾串 ⇒ 不会照抄上一轮）──────────────
async function runStage({ stage, scene, segment, facts, promptTexts, ctx, runTag, startedAt }) {
  const def = STAGE_DEFS[stage];
  // system＝该环节内联技能 + **本路线自己的环节提示词**（不再内联旧的《H3 官方六段格式规范》——
  //   那份混着首尾帧/机位景别那套，预演路线用它会串味，用户 2026-10-22 明确）。
  const system = [agentSkillNotes(def.agent), promptTexts[stage]].filter(Boolean).join("\n\n");
  await logEvent(ctx.jobId, {
    type: "previs", agent: def.agent, scene, segment, phase: "stage-start", stage, factsChars: facts.join("\n").length,
  });
  const out = await askAgent(ctx.jobId, `${def.agent}:${runTag}`, {
    newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
  });
  if (!out.ok) {
    const error = out.error || `${stage} 环节调用失败`;
    await logEvent(ctx.jobId, { type: "previs", agent: def.agent, scene, segment, phase: "stage-fail", stage, ok: false, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, error: `${stage} 环节：${error}` };
  }
  const text = stripFence(out.data?.text);
  if (!text) {
    const error = `${stage} 环节返回空正文`;
    await logEvent(ctx.jobId, { type: "previs", agent: def.agent, scene, segment, phase: "stage-fail", stage, ok: false, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, error };
  }
  // 每个环节的产物**原样进日志**（便于人对账）。
  await logEvent(ctx.jobId, {
    type: "previs", agent: def.agent, scene, segment, phase: "stage-done", stage, ok: true,
    chars: text.length, text, elapsedMs: Date.now() - startedAt,
  });
  return { ok: true, text };
}

// 跑一次：读镜头表+走位表 → 三次分工（各自材料）→ 组装 agent → 落 prompt.h3.txt → 记 warning。
//   返回 { ok, stages: { scene, performance, voice, assemble }, warnings, ... } 或如实失败。
export async function runPrevisVideoPrompt(args = {}, ctx = {}) {
  const startedAt = Date.now();
  const scene = String(args.scene || "").trim();
  const segment = parseSegIndex(args.segment);
  const camera = String(args.camera || "").trim();
  if (!scene) return { ok: false, error: "缺 scene（要给哪个场景写提示词）" };
  if (!isSegIndex(segment)) return { ok: false, error: `段号必须存在（如 12 / 12-1；实际 ${args.segment}）` };

  const key = safeName(scene, "scene");
  const shotsRel = String(args.shots || "").trim() || `scene3d/${key}/shots-${segment}.json`;

  // ① 镜头表（拍板那版；同一份文件里既有 shots 也有 blocking）——没有就没法写。
  const shotsRes = await readState(ctx.jobId, shotsRel);
  if (!shotsRes.ok) return { ok: false, scene, segment, error: `读不到镜头表 ${shotsRel}：${shotsRes.error}——先跑 tools/previs-shots.mjs 拍板一版镜头表` };
  const shots = Array.isArray(shotsRes.data?.shots) ? shotsRes.data.shots : [];
  if (!shots.length) return { ok: false, scene, segment, error: `镜头表 ${shotsRel} 里没有 shots（可能还没拍板）` };
  // 读快照时记下指纹：写提示词要跑 4 个 agent（几分钟），期间镜头表可能被重排改掉。
  const shotsFpAtRead = await fileFingerprint(stateFile(ctx.jobId, shotsRel));
  const blocking = Array.isArray(shotsRes.data?.blocking?.actors) ? shotsRes.data.blocking.actors : [];

  // ⓪ 事实（用户 2026-10-21 二次定稿）：机位看向**未建模区域**时 **不挡、不要图**——只把事实写成 warning。
  //    补建那一侧 / 改机位 / 要不要挂辅助环境图，由总控按当轮事实决定（程序不判室内外、不替人做决定）。
  const earlyWarnings = [];
  {
    const previsRes = await readState(ctx.jobId, `scene3d/${key}/previs.json`);
    const unmodeled = (previsRes.ok && Array.isArray(previsRes.data?.cameraChecks) ? previsRes.data.cameraChecks : [])
      .filter((c) => c && c.unmodeled);
    if (unmodeled.length) {
      const ids = unmodeled.map((c) => String(c.id || "?")).join("、");
      earlyWarnings.push(`机位「${ids}」有视野打不到任何体量（看向未建模区域）——出片时画面边缘可能空白；补建那一侧 / 改机位 / 挂辅助环境图，按当轮事实定`);
    }
  }

  // 台词归属（dialogue.json，剧本为权威）：本段每句的 shot 决定它落在第几镜；
  //   程序在这里**按该镜时长核容量**，超了就在逗号处切成两段（前半留原镜、后半移下一镜）。
  const dialogueRes = await readState(ctx.jobId, "dialogue.json");
  const dialogueSeg = dialogueRes.ok && Array.isArray(dialogueRes.data?.segments)
    ? dialogueRes.data.segments.find((s) => Number(s?.index) === segment) : null;
  const dialogueLines = Array.isArray(dialogueSeg?.lines) ? dialogueSeg.lines : [];
  const dialoguePlan = planDialogueSplit({ lines: dialogueLines, shots, fps: FPS });

  // ② 机位表（该场景）——没有/对不上都**只记 warning**（不再阻断，用户 2026-10-17）。
  const warnings = [...earlyWarnings];
  let cameras = [];
  try {
    const reg = await getSceneRegistry(ctx.jobId, scene);
    cameras = (reg?.cameras || []).filter((c) => Array.isArray(c.pos) && c.pos.length === 3);
  } catch (error) {
    warnings.push(`读位置注册表失败（不影响出提示词）：${String(error?.message || error)}`);
  }
  if (!cameras.length) warnings.push(`位置注册表里「${scene}」没有带坐标的机位（cameras）——已照镜头表写，不阻断`);
  const camIds = cameras.map((c) => String(c.id));
  const badCams = shots.map((s) => String(s?.camera || "").trim()).filter((id) => !id || !camIds.includes(id));
  if (badCams.length) warnings.push(`镜头表里有对不上的机位：${[...new Set(badCams)].join("、")}（「${scene}」现有：${camIds.join("、") || "无"}）——已照镜头表写，不阻断`);

  // ③ 本段锚 + 原文切片（唯一口径）。
  const anchor = await segmentAnchorFacts(ctx.jobId, segment);
  if (!anchor.ok) return { ok: false, scene, segment, error: anchor.error };
  // 【出场角色缺人 → 硬拦】（与 enrich 同一条判据，唯一实现在 materials.unlistedStageCharacters）：
  //   原文舞台说明里点名、却没进 segments.json 的 characters 的人，**参考图清单里不会有她**。
  //   用户 2026-10-21：「第一段宗馨薇又没有了」——原文是「△老孙指着一旁的宗馨薇」。
  {
    const rolesDoc = await readState(ctx.jobId, "roles.json");
    const roleList = rolesDoc.ok && Array.isArray(rolesDoc.data?.characters) ? rolesDoc.data.characters : [];
    const listed = Array.isArray(anchor.seg?.characters) ? anchor.seg.characters.map((x) => String(x || "").trim()).filter(Boolean) : [];
    // 空名单＝历史"不限制"口径，不判（同 materials.unlistedStageCharacters）。
    const unlisted = unlistedStageCharacters(anchor.slicedText, listed, roleList);
    if (unlisted.length) {
      const next = [...listed, ...unlisted.filter((n) => !listed.includes(n))];
      return {
        ok: false, scene, segment, unlistedCharacters: unlisted,
        error: `第 ${segment} 段原文的舞台说明里点名了「${unlisted.join("、")}」，但 segments.json 的 characters 只有「${listed.join("、") || "（空）"}」——`
          + `出片参考图只按 characters 生成，他/她会**真的不在画面里**。先用 patch_segment_field 补齐：`
          + `{"index":${segment},"set":{"characters":${JSON.stringify(next)}},"reason":"原文舞台说明点名"}`
          + `（该段已有成片时带 "confirmCost":true），再重跑本步。`,
      };
    }
  }
  const estSeconds = Number(anchor.seg?.estSeconds) || 0;
  const totalFrames = shots.reduce((n, s) => n + (Number(s?.frames) || 0), 0);

  // ④ 参考图清单（场景图 + 各角色图）；缺图**只记 warning**、不阻断。
  const refList = await buildRefList(ctx.jobId, scene, camera, anchor.seg?.characters, segment);
  // 场景图是 <Picture 1>：它缺失会让整份主体编号错位（第一个角色变成 Picture 1）——**如实失败**，不生成错编号的提示词。
  const sceneMissing = refList.missing.find((m) => String(m).startsWith(`场景「${scene}」`));
  if (sceneMissing) {
    return { ok: false, scene, segment, error: `${sceneMissing}——先跑 run_previs_scene_cam 出本场景的机位匹配版场景图` };
  }
  if (refList.missing.length) warnings.push(...refList.missing.map((m) => `参考图未喂进来：${m}`));
  // **在场角色必须有参考图**（用户 2026-11-24）：缺图就停下补图，不允许让视频模型每段重画一张脸。
  if (Array.isArray(refList.castMissing) && refList.castMissing.length) {
    return {
      ok: false, scene, segment,
      error: `本段在场角色缺参考图：${refList.castMissing.join("、")}——先在 roles.json 里给这些角色配图（不许让模型凭文字画人）`,
    };
  }

  // **参考图清单先落盘、再写提示词**（用户 2026-11-28 实障 job-89c0a6 第 1 段）：
  //   checkPromptRefs（落盘前对账）只认 refs.json；以前 refs.json 是**提示词写完之后**才由
  //   runPrevisPromptTool 写的，于是"选图师还没跑过"的第 1 段在写提示词时读到 0 张可用图 →
  //   把 `<Picture N>` 全部降级成纯文字（角色参考图、面具/造型绑定全丢，出片只能让模型猜脸）。
  //   这里在生成四个环节之前，先按**盘上真实存在**的参考图把 refs.json 落盘（逐项相同就不写，不顶 mtime）。
  {
    const rel = segmentRel(segment, SEG.refs);
    const cur = await readState(ctx.jobId, rel).catch(() => ({ ok: false }));
    const curRefs = cur.ok && Array.isArray(cur.data?.refs) ? cur.data.refs : [];
    const nextRefs = (refList.refs || []).map((r, i) => ({
      type: "file",
      name: String(r.label || `参考图 ${i + 1}`),
      file: String(r.rel || ""),
      usage: `出片参考图 ${i + 1}（与提示词 <Picture ${i + 1}> 对应）`,
    })).filter((r) => r.file);
    if (nextRefs.length && JSON.stringify(curRefs) !== JSON.stringify(nextRefs)) {
      await writeState(ctx.jobId, rel, { refs: nextRefs });
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "refs-primed",
        count: nextRefs.length, refs: nextRefs.map((r) => r.file),
        note: "写提示词前先把参考图清单落盘（否则提示词里的 <Picture N> 会被当成 0 张图降级成纯文字）",
      }).catch(() => {});
    }
  }

  // ⑤ 角色表（给声线环节判断 voiceOnly）＋ 参考音频事实。
  const rolesRes = await readState(ctx.jobId, "roles.json");
  const roles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  const jobSet = await loadJobSettings(ctx.jobId);
  const audioFact = audioRefsBindingFactText(jobSet?.raw || jobSet?.settings || {});
  // 用户角色资产表里已经写明的「对应音频：X.mp3」→ 明确"本段该角色说话就必须绑"。
  const { characters: assetCharacters } = await readCharacters().catch(() => ({ characters: [] }));
  const audioFiles = resolveAudioRefs(jobSet?.raw || jobSet?.settings || {});
  const audioBindFact = audioBindingFactText(assetCharacters, audioFiles);
  const audioBinds = audioCharacterBindings(assetCharacters, audioFiles);

  // ⑥ 四份提示词（读不到＝结构依赖缺失，如实报错）。
  const promptTexts = {};
  try {
    for (const [stage, def] of Object.entries(STAGE_DEFS)) promptTexts[stage] = await fs.readFile(def.prompt, "utf8");
  } catch (error) {
    return { ok: false, scene, segment, error: `环节提示词读取失败：${String(error?.message || error)}` };
  }
  // **不再内联《H3 官方六段格式规范》给 assemble**（用户 2026-10-22 定）：
  //   那份规范里混着「首尾帧/尾帧连续性/起始帧当 Subject/机位景别焦段」等**另一条路线（FLF）**的写法，
  //   预演路线只该用**本路线自己的内容**（机位/运镜/走位全部以 <Video 1> 为准，正文不写镜头语言）。
  //   六段格式由 `previs.video.assemble.txt` 自己写全——**一份来源**，避免两套规范打架。

  // ⑦ 三份材料（各自只拿自己那一块需要的）。
  // **人工拍板的意见必须保持**（用户 2026-10-25）：导演锁定要当硬事实喂给每一段生成——
  //   否则"重写提示词"会把用户改过的东西冲掉（实测：水珠"不许拉长"改了几次又回到"拉长"）。
  const locks = await listLocks(ctx.jobId).catch(() => []);
  const locksFact = locksFactText(locks, segment);
  const shared = {
    anchorFacts: anchor.facts,
    shotTable: shotTableFact(shots, cameras),
    shotTimecodes: shotTimecodeFact(shots),
    cameraTable: cameraTableFact(cameras, badCams),
    refs: refsFact(refList.refs, refList.missing),
    subjects: subjectsFact(refList.subjects),
    duration: durationFact(estSeconds, totalFrames, shots),
  };
  // 声线环节也给逐镜镜头表：`why` 里常写清"这一镜谁说什么"——dialogue.json 缺的时候，
  //   这是程序能搬给它的**唯一落镜线索**（仍然由 agent 判断，程序不替它配对）。
  const factsByStage = {
    scene: [...anchor.facts, ...(locksFact ? [locksFact] : []), shared.subjects, shared.shotTable, shared.cameraTable, shared.refs, shared.duration, taskFact("scene", scene, segment)],
    performance: [...anchor.facts, ...(locksFact ? [locksFact] : []), shared.subjects, shared.shotTable, shared.shotTimecodes, blockingFact(blocking), dialoguePlacementFact(dialoguePlan), shared.duration, taskFact("performance", scene, segment)],
    voice: [...anchor.facts, ...(locksFact ? [locksFact] : []), shared.subjects, shared.shotTable, shared.shotTimecodes, speakersFact(roles, dialoguePlan), dialoguePlacementFact(dialoguePlan), audioFact, ...(audioBindFact ? [audioBindFact] : []), taskFact("voice", scene, segment)],
  };

  const runTag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "start",
    mode: "four-stage", shots: shots.length, totalFrames, cameras: camIds, refs: refList.refs.map((r) => r.rel), estSeconds,
    dialogue: { lines: dialoguePlan.lines.length, splits: dialoguePlan.lines.filter((l) => l.split).length, warnings: dialoguePlan.warnings },
    warnings,
  });

  const stages = {};
  for (const stage of ["scene", "performance", "voice"]) {
    const res = await runStage({
      stage, scene, segment, facts: factsByStage[stage], promptTexts, ctx, runTag, startedAt,
    });
    if (!res.ok) return { ok: false, scene, segment, error: res.error };
    stages[stage] = res.text;
  }

  // ⑧ 三份产物**原样**交给 assemble（程序不拼正文、不改写）。
  const assembleFacts = [
    ...anchor.facts,
    ...(locksFact ? [locksFact] : []),
    shared.subjects,
    shared.shotTable,
    shared.shotTimecodes,
    shared.refs,
    shared.duration,
    ...(audioBindFact ? [audioBindFact] : []),
    `【空间与镜头产物（原样）】\n${stages.scene}`,
    `【表演产物（原样）】\n${stages.performance}`,
    `【声线与台词产物（原样）】\n${stages.voice}`,
    taskFact("assemble", scene, segment),
  ];
  const assembled = await runStage({
    stage: "assemble", scene, segment, facts: assembleFacts, promptTexts, ctx, runTag, startedAt,
  });
  if (!assembled.ok) return { ok: false, scene, segment, error: assembled.error, stages };
  stages.assemble = assembled.text;

  // ⑧-b **首尾帧区块的兼容拆分**（规则已归档到 `prompts/archive/flf/first-last-frame-rules.md`）：
  //   预演路线**不再要求**产出 `=== 首尾帧 ===`（用户 2026-10-22：本路线只写六段），所以这里不告警；
  //   但保留拆分逻辑——将来 FLF 路线启用、或历史产物带这个区块时，仍然落成 `segments/<n>/keyframes.md`，
  //   **绝不进 prompt.h3.txt**。程序只做结构拆分与落盘，不改写正文。
  const KEYFRAMES_MARKER = /^={3,}\s*首尾帧\s*={3,}\s*$/m;
  const kfMatch = assembled.text.match(KEYFRAMES_MARKER);
  const promptBody = (kfMatch ? assembled.text.slice(0, kfMatch.index) : assembled.text).trim();
  const keyframesBody = (kfMatch ? assembled.text.slice(kfMatch.index + kfMatch[0].length) : "").trim();
  const keyframesRel = segmentRel(segment, SEG.keyframes);

  // ⑨ 落盘前**先校验快照**（用户 2026-10-25 实障）：这一份是按"读镜头表那一刻"的内容写的。
  //   期间镜头表被重排（replan / 改站位 / 换方案）→ 内容已经是旧的，但写下去 mtime 是**新的**，
  //   之后所有"过期"判断都会认为它最新（新预演配旧提示词、还再也不会自动重写）。所以宁可不落盘。
  const shotsFpNow = await fileFingerprint(stateFile(ctx.jobId, shotsRel));
  if (!sameFingerprint(shotsFpAtRead, shotsFpNow)) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-stale-snapshot", ok: false,
      shots: shotsRel, atRead: shotsFpAtRead, now: shotsFpNow,
      note: "写提示词期间镜头表变了：这份产物按旧快照生成，已作废、不落盘（避免旧内容配新 mtime）",
    });
    return {
      ok: false, scene, segment,
      error: `写提示词期间镜头表变了（${shotsRel}）——这份产物是基于旧镜头表生成的，已作废不落盘；请按新镜头表重跑`,
      stages,
    };
  }

  let promptText = `${promptBody}\n${CLOSING_LINE}`;
  // **永久遮挡口鼻的角色**：模型在组装时仍会写"嘴唇闭合/嘴唇开合"这类套话（即使表演产物里已经改掉）。
  //   只在"本段只有一个实体角色、且正是遮挡角色"时做窄替换，避免 H3 为了满足正文把面具去掉；
  //   有其他人的段落不替换（"嘴唇"可能是别人的）。替换如实记日志。
  {
    const masked = maskSafePrompt(promptText, roles);
    if (masked.replaced > 0) {
      promptText = masked.text;
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "mask-safe-rewrite",
        replaced: masked.replaced, note: `遮挡口鼻的角色段落：把 ${masked.replaced} 处「嘴唇…」改成面具表面描写（不改台词）`,
      }).catch(() => {});
    }
  }
  const promptRel = segmentRel(segment, SEG.prompt);
  const promptAbs = stateFile(ctx.jobId, promptRel);

  // **切点时间码按镜头表逐字校正**（结构，不是内容）：H3 按这些 `At MM:SS.mmm` 切镜，
  //   写错就是切早/切晚（实测 2026-10-25：镜头表 1.500，正文写成 1.250）。程序只替换时间码本身。
  let tcFixed = 0;
  {
    const expected = [];
    let accFrames = 0;
    for (let i = 0; i < shots.length; i += 1) {
      if (i > 0) expected.push(timecodeOf(accFrames));
      accFrames += Number(shots[i]?.frames) || 0;
    }
    let idx = 0;
    promptText = promptText.replace(/At\s+(\d{2}:\d{2}\.\d{3})/g, (whole, tc) => {
      const want = expected[idx];
      idx += 1;
      if (!want) return whole;
      if (String(tc) === String(want)) return whole;
      tcFixed += 1;
      return `At ${want}`;
    });
    if (expected.length && idx < expected.length) {
      warnings.push(`切点时间码只找到 ${idx} 个（镜头表需要 ${expected.length} 个）——按镜头表逐字照抄`);
    }
    if (tcFixed) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "timecode-fixed",
        fixed: tcFixed, expected, note: "正文里的切点时间码与镜头表不一致，已按镜头表校正（只改时间码本身）",
      });
    }
  }

  // **落盘前硬校验人工意见**（用户 2026-10-25：「来自人工的意见必须保持」）：
  //   ① 锁定禁止的旧写法一次都不许再出现；② 锁定要求保持的写法必须真的写进去。
  //   不满足就**不落盘**（旧提示词保持原样），如实回报——这比"改完又说改丢了"可查。
  const lockHits = await checkLockedTexts(ctx.jobId, segment, [{ where: `第 ${segment} 段提示词（新写的）`, text: promptText }]).catch(() => []);
  const lockMissing = await checkRequiredTexts(ctx.jobId, segment, [{ where: `第 ${segment} 段提示词（新写的）`, text: promptText }]).catch(() => []);
  if (lockHits.length || lockMissing.length) {
    const why = [
      ...lockHits.map((h) => `仍出现被锁定的旧写法「${h.term}」（${h.lockId}）`),
      ...lockMissing.map((m) => `缺少锁定要求必须保持的「${m.term}」（${m.lockId}）`),
    ].join("；");
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-director-lock", ok: false,
      hits: lockHits, missing: lockMissing, note: `违反导演锁定，提示词未落盘：${why}`,
    });
    return { ok: false, scene, segment, error: `违反导演锁定，提示词**未落盘**：${why}——按锁定重写后再落盘`, stages };
  }

  // 【台词归属·硬校验】（用户 2026-10-26 实障）：本段提示词只能写**本段**的台词（归属见 dialogue.json）。
  {
    const scope = await assertDialogueScope(ctx.jobId, segment, promptText);
    if (!scope.ok) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-dialogue-scope", ok: false,
        issues: scope.issues, note: scope.error,
      });
      return { ok: false, scene, segment, error: `${scope.error}（提示词**未落盘**）`, stages };
    }
  }

  // 【台词口型·结构自检】（用户 2026-11-11 实障：段 8 观澜 mode=off 的画外音台词没有独立「画外音」标记，
  //   出片被当成画内开口念出来）：与 enrich 落盘前同一套检查——voiceOnly 角色的 says 声明前必须有画外音标记；
  //   台词覆盖按**本段落镜方案的分段**比对（长句被程序切到两镜时，不能要求整句连续出现）。
  //   不通过就不落盘、交回重写（程序不代改内容）。
  {
    const subjectDefs = promptText.slice(promptText.indexOf("subject_definitions:"), promptText.indexOf("summary:"));
    const detailed = promptText.slice(promptText.indexOf("detailed_description:"), promptText.indexOf("overall_soundscape:"));
    const voiceOnlyNames = (Array.isArray(roles) ? roles : [])
      .filter((r) => r?.voiceOnly === true).map((r) => String(r?.name || "").trim()).filter(Boolean);
    const missingLines = (Array.isArray(dialoguePlan?.lines) ? dialoguePlan.lines : [])
      .flatMap((l) => (Array.isArray(l?.parts) ? l.parts : []).filter((p) => p?.text && !promptText.includes(String(p.text).trim())))
      .map((p) => `台词「${String(p.text).slice(0, 24)}…」没有出现在提示词里`);
    const issues = [
      ...checkVoiceOnlyUtterances(detailed, voiceOnlyNames, subjectDefs).issues,
      ...missingLines,
    ];
    if (issues.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-voice-format", ok: false,
        issues, note: "台词口型/台词覆盖结构自检未通过，提示词未落盘",
      });
      return { ok: false, scene, segment, error: `台词口型结构自检未通过（提示词**未落盘**）：${issues.join("；")}`, stages };
    }
  }

  // 【角色外观锚点 / 参考音频绑定·结构自检】（用户 2026-12-02 实障 job-fc7b90）：
  //   角色表给了 appearanceAnchor，subject 行却只写"参考 <Picture N>" → 宗馨薇面具消失、与拆件工互换；
  //   角色表 voice 写明「观澜.mp3」，本段她说话却没绑 <Audio N> → 整片用别人的音色。不通过不落盘。
  {
    const si = promptText.indexOf("subject_definitions:");
    const ei = promptText.indexOf("summary:");
    const di = promptText.indexOf("detailed_description:");
    const oi = promptText.indexOf("overall_soundscape:");
    const subjectDefs = si >= 0 ? promptText.slice(si, ei > si ? ei : undefined) : promptText;
    const detailed = di >= 0 ? promptText.slice(di, oi > di ? oi : undefined) : promptText;
    const speakers = new Set((Array.isArray(dialoguePlan?.lines) ? dialoguePlan.lines : [])
      .map((l) => String(l?.speaker || "").trim()).filter(Boolean));
    const anchorCheck = checkCharacterAnchors(subjectDefs, detailed, roles);
    const audioCheck = checkAudioBindings(subjectDefs, audioBinds, speakers, audioFiles);
    const issues = [...anchorCheck.issues, ...audioCheck.issues];
    if (issues.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-appearance-audio", ok: false,
        issues, note: "角色识别特征 / 参考音频绑定结构自检未通过，提示词未落盘",
      }).catch(() => {});
      return { ok: false, scene, segment, error: `角色外观/音频绑定结构自检未通过（提示词**未落盘**）：${issues.join("；")}`, stages };
    }
  }

  if (keyframesBody) {
    const kfAbs = stateFile(ctx.jobId, keyframesRel);
    await fs.mkdir(path.dirname(kfAbs), { recursive: true });
    await fs.writeFile(kfAbs, `# 第 ${segment} 段首尾帧\n\n（首尾帧 FLF 路径专用，不属于 prompt.h3.txt）\n\n${keyframesBody}\n`, "utf8");
  }

  // 【参考图↔提示词·结构对账】（用户 2026-11-12 实障）：编号越界、或视觉主体没绑定图 → **不落盘**。
  //   以前这一步只在出片前才拦（media.checkPictureNumbering），而 qc:segment 是模型判，可能连着几轮说"没问题"，
  //   于是坏提示词一直躺在盘上、每轮出片都被拒。现在在**写提示词这一刻**就拦住，交回重写/补图。
  {
    // **程序产物参考图必须被正文绑定**（2026-12-04）：refList 的顺序就是 <Picture N>；写手漏了哪张就补绑定行。
    const bound = bindProgramRefsInPrompt(promptText, refList.refs);
    if (bound.added.length) {
      promptText = bound.text;
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "program-refs-bound",
        files: bound.added.map((a) => a.file),
        note: "提示词缺少程序产物参考图（位置关系图/开场锚/分镜图）的 <Picture N> 绑定 → 已在 retention_analysis 末尾补行",
      }).catch(() => {});
    }
    const refCheck = await checkPromptRefs(ctx.jobId, segment, promptText, { logType: "previs" }).catch(() => null);
    // 0 张参考图 → 程序已把图号降级成纯文字（见 promptRefsCheck：不编图），这里用降级后的正文落盘。
    if (refCheck?.text && refCheck.text !== promptText) promptText = refCheck.text;
    if (refCheck && !refCheck.ok) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "abort-ref-binding", ok: false,
        count: refCheck.count, issues: refCheck.issues,
        note: "参考图清单与提示词对不上（编号越界 / 视觉主体没绑定图），提示词未落盘",
      }).catch(() => {});
      return { ok: false, scene, segment, error: `参考图结构自检未通过（提示词**未落盘**）：${refCheck.issues.join("；")}`, stages };
    }
  }

  await fs.mkdir(path.dirname(promptAbs), { recursive: true });
  await fs.writeFile(promptAbs, `${promptText}\n`, "utf8");
  // **记下"这份提示词是按哪一版镜头表写的"**（内容签名）——之后判"提示词是否过期"用它，不猜 mtime：
  //   白模重渲一次会把每段 `shots-<n>.json` 重写（多了 `visible` 视锥结果），mtime 全变新，
  //   但机位/帧数/走位没变 → 不该把整场提示词全判旧（实测 job-75a25b 12 段全被连带重写）。
  await writeState(ctx.jobId, `segments/${segment}/.prompt-src.json`, {
    sig: promptSourceSig({ shots, blocking: { actors: blocking } }),
    shots: shotsRel, at: new Date().toISOString(),
  }).catch(() => {});

  // ⑩ **只做"文件落盘且非空"这一项硬检查**；其余全是 warning（不阻断、不自动改正文）。
  let bytes = 0;
  try { bytes = (await fs.stat(promptAbs)).size; } catch { bytes = 0; }
  if (!bytes) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "fail", ok: false, error: `产物没落盘或为空：${promptRel}` });
    return { ok: false, scene, segment, error: `产物没落盘或为空：${promptRel}` };
  }

  const check = reconcileVideoPrompt(promptText, { shots, fps: FPS });
  warnings.push(...check.warnings, ...dialoguePlan.warnings);

  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "done", ok: true,
    file: promptRel, keyframes: keyframesBody ? keyframesRel : "", bytes, chars: promptText.length, shots: shots.length, totalFrames,
    refs: refList.refs.map((r) => r.rel), refMissing: refList.missing, subjects: refList.subjects,
    stageChars: Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, v.length])),
    checks: check.counts, missingSections: check.missingSections, warnings,
    dialogue: { lines: dialoguePlan.lines, warnings: dialoguePlan.warnings },
    elapsedMs: Date.now() - startedAt,
  });

  return {
    ok: true, scene, segment, camera, promptRel, prompt: promptText,
    keyframesRel: keyframesBody ? keyframesRel : "", keyframes: keyframesBody,
    stages, shots, camIds, refs: refList.refs, refMissing: refList.missing, subjects: refList.subjects,
    estSeconds, totalFrames, check, warnings, dialogue: dialoguePlan, elapsedMs: Date.now() - startedAt, at: nowIso(),
  };
}
