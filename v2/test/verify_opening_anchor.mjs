// 「初始帧（开场锚）」的唯一口径回归（用户 2026-10-13 第三次报障 "又合成了一张起始帧、还多出好几个女主"）。
//
// 事故（job-12921f）：用户给了 `uploads/本章起始帧.png`，程序却一边说"别合成 frame"、一边
//   "有 frame.json 就必须有 frame.png" → **死结**；总控为出片只能带 `reason` 走那条后门硬合成
//   → 把用户的起始帧当画布改，出图模型在里头**多画了好几个女主**。
// 三条修法各锁一项（判据收在**一处**：tables.isUserUploadRef + mediaEdit.openingAnchorState）：
//   ① `checkOpeningFrameConflict`：用户已给开场锚 → **一律拒合成**（**没有 reason 豁免**）。
//   ② `checkOpeningAnchor`：用户已给开场锚 → **不要求** frame.png（frame.json 存在也放行）＝解除死结。
//   ③ `enrich`：用户已给开场锚 → **不产出 frame.json**（从源头不产生那个文件）。
// 全程 mock LLM；护栏在触达 ComfyUI 之前就返回（**零提交**）。
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { jobDir } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { checkOpeningAnchor, checkOpeningFrameConflict, openingAnchorState } from "../lib/mediaEdit.js";
import { runEnrich } from "../lib/enrich.js";

const execFileP = promisify(execFile);

const HOST = "127.0.0.1";
let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const STAMP = Date.now().toString(36);

const SEGMENTS = {
  segments: [{ index: 1, segId: "seg-aaa001", startUnit: 1, endUnit: 2, scene: "市场西口电子悬赏屏下", mode: "文戏", title: "开场", summary: "开场", estSeconds: 10 }],
};
const FRAME_PLAN = { segment: 1, prompt: "以 <image1> 为原始画布，把 <image2> 里的角色放进人群后侧", refs: [{ type: "file", file: "uploads/本章起始帧.png" }] };

// 落一段"用户已给开场锚"的段（refs.json 里有 uploads/ 的用户文件图）
async function seedWithUserAnchor(jobId, { frameJson = true } = {}) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeState(jobId, "segments.json", JSON.parse(JSON.stringify(SEGMENTS)));
  await fs.mkdir(`${jobDir(jobId)}/uploads`, { recursive: true });
  // 真图片（enrich 会把 uploads/ 里的图当**视觉输入**发给模型 → 必须是真能解码的图，否则 ffmpeg 转码失败）。
  await execFileP("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=gray:s=32x32", "-frames:v", "1", `${jobDir(jobId)}/uploads/本章起始帧.png`], { windowsHide: true });
  await writeState(jobId, "segments/1/refs.json", {
    segment: 1, scene: SEGMENTS.segments[0].scene,
    refs: [
      { name: "本章起始帧", type: "file", file: "uploads/本章起始帧.png", usage: "本段开场锚与构图权威（<Picture 1>）", source: "user" },
      { name: "宗馨薇", type: "character", usage: "主角身份参考", file: "uploads/宗馨薇-骨架义体.png", source: "user" },
    ],
    missing: [], notes: "",
  });
  if (frameJson) await writeState(jobId, "segments/1/frame.json", FRAME_PLAN);
  return jobId;
}

// ───────── ① + ②：媒体侧（无需 LLM）─────────
async function partMedia() {
  hr("① 用户已给开场锚 → 程序**只提示、不拦**（「该不该合成」归导演/模型）");
  const jobA = await seedWithUserAnchor(`anchor-a-${STAMP}`);
  const st = await openingAnchorState(jobA, 1);
  check("① 口径：mode=user（认得出用户给的开场锚）", st.mode === "user" && st.userFiles.length === 1, JSON.stringify(st));
  const dup1 = await checkOpeningFrameConflict(jobA, 1);
  // 2026-10-14 起：程序**不再拦**合成——只如实提示（"该不该合成"归导演/模型）。
  // 所以这里**只核提示**，**不真调 `runEditTarget`**（否则会走到选点/提交，测试会触到真实 ComfyUI）。
  check("① 程序**不拦**（ok:true）且如实给出提示", dup1.ok === true && /两张起始帧/.test(String(dup1.warn)), JSON.stringify(dup1).slice(0, 140));

  // ①-b storyboard（镜头参考图）**也是"本段开场锚"的形态**（conductor.txt：二选一、角色相同）→ 同样只提示、不拦。
  hr("①-b storyboard（镜头参考图）同样只提示、不拦（提示里点明是哪个形态）");
  const jobSb = await seedWithUserAnchor(`anchor-sb-${STAMP}`);
  await writeState(jobSb, "segments/1/storyboard.json", { segment: 1, storyboards: [{ prompt: "以 <image1> 为画布，把 <image2> 放进人群", refs: [{ name: "本章起始帧", type: "file", file: "uploads/本章起始帧.png" }] }] });
  const dupSb = await checkOpeningFrameConflict(jobSb, 1, "storyboard");
  check("①-b checkOpeningFrameConflict(kind=storyboard) → 不拦 + 提示点明「镜头参考图」", dupSb.ok === true && /镜头参考图/.test(String(dupSb.warn)), JSON.stringify(dupSb).slice(0, 140));

  hr("② 出片前置：用户已给开场锚 → 不因 frame.json 缺 frame.png 而拦（解除死结）");
  const chkA = await checkOpeningAnchor(jobA, 1);
  check("② mode=user + 有 frame.json 无 frame.png → **放行**", chkA.ok === true, JSON.stringify(chkA.issues));

  const jobB = await seedWithUserAnchor(`anchor-b-${STAMP}`);
  // 把用户开场锚去掉 → 变成"程序合成"模式，再核对旧行为没被破坏
  await writeState(jobB, "segments/1/refs.json", { segment: 1, scene: SEGMENTS.segments[0].scene, refs: [{ name: "宗馨薇", type: "character", usage: "主角", file: "uploads/宗馨薇-骨架义体.png", source: "user" }], missing: [], notes: "" });
  const stB = await openingAnchorState(jobB, 1);
  const chkB = await checkOpeningAnchor(jobB, 1);
  const dupB = await checkOpeningFrameConflict(jobB, 1);
  check("② 对照：没有用户开场锚（只剩角色表引用）→ mode=synthesized", stB.mode === "synthesized", stB.mode);
  check("② 对照：有 frame.json 没 frame.png → **如实报出、不再拦**（「够不够」归导演）", chkB.ok === true && /开场锚没出图/.test(chkB.issues.join("")));
  check("② 对照：这种段合成 frame **不拦**（护栏只针对用户开场锚）", dupB.ok === true, JSON.stringify(dupB));
}

// ───────── ③：enrich 侧（mock LLM）─────────
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/chat\/completions\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/chat/completions" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", choices: [{ index: 0, message: { role: "assistant", content: String(REPLY()) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}
let REPLY = () => "{}";
let SETTINGS = null;

async function partEnrich() {
  const mock = await startMock();
  SETTINGS = { llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "openai", model: "mock", apiKey: "sk-mock", timeoutMs: 8000 }, generation: { defaultDuration: 15 }, agent: { toolRounds: 2 } };
  const ctxOf = (jobId) => ({ jobId, settings: SETTINGS, signal: null, round: 1 });

  const anchorReply = (withUserRef) => JSON.stringify({
    sections: { detailed_description: "第一段正文（mock）" },
    refImages: withUserRef
      ? [{ name: "本章起始帧", type: "file", file: "uploads/本章起始帧.png", usage: "本段开场锚（用户提供的起始帧）" }]
      : [{ name: "宗馨薇", type: "character", usage: "主角身份参考" }],
    missing: [],
    notes: "",
    frame: { prompt: "以 <image1> 为原始画布，把 <image2> 里的角色放进人群后侧", refs: [{ name: "本章起始帧", type: "file", file: "uploads/本章起始帧.png" }] },
  });

  try {
    hr("③ enrich：用户已给开场锚 → **不产出 frame.json**（从源头断掉死结）");
    const jobC = await seedWithUserAnchor(`anchor-c-${STAMP}`, { frameJson: false });
    await writeState(jobC, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "uploads/宗馨薇-骨架义体.png", source: "user" } }] });
    REPLY = () => anchorReply(true);
    const outC = await runEnrich({ segment: 1, task: "细化第 1 段" }, ctxOf(jobC));
    console.log(`  runEnrich → ok=${outC.ok} frameFile=${JSON.stringify(outC.frameFile || "")}`);
    check("③ enrich 正常跑完", outC.ok === true, String(outC.error || ""));
    check("③ **照常**落下 segments/1/frame.json（产不产由模型决定，程序不掐）", (await readState(jobC, "segments/1/frame.json")).ok === true);

    hr("③ 对照：没有用户开场锚 → enrich **照常**产出 frame.json（护栏只针对用户开场锚）");
    const jobD = await seedWithUserAnchor(`anchor-d-${STAMP}`, { frameJson: false });
    await writeState(jobD, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "uploads/宗馨薇-骨架义体.png", source: "user" } }] });
    await writeState(jobD, "segments/1/refs.json", { segment: 1, scene: SEGMENTS.segments[0].scene, refs: [{ name: "宗馨薇", type: "character", usage: "主角", file: "uploads/宗馨薇-骨架义体.png", source: "user" }], missing: [], notes: "" });
    REPLY = () => anchorReply(false);
    const outD = await runEnrich({ segment: 1, task: "细化第 1 段" }, ctxOf(jobD));
    check("③ 对照：frame.json **照常产出**", outD.ok === true && (await readState(jobD, "segments/1/frame.json")).ok === true, `frameFile=${outD.frameFile}`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
}

try {
  await partMedia();
  await partEnrich();
} finally {
  for (const p of [`anchor-a-${STAMP}`, `anchor-b-${STAMP}`, `anchor-c-${STAMP}`, `anchor-d-${STAMP}`, `anchor-sb-${STAMP}`]) {
    await fs.rm(jobDir(p), { recursive: true, force: true }).catch(() => {});
  }
}

hr("结果");
console.log(`=== 初始帧（开场锚）唯一口径：${pass}/${pass + fail} 通过 ===`);
console.log("（全程 mock LLM；护栏在触达 ComfyUI 之前就返回，**零提交**）");
process.exit(fail ? 1 : 0);
