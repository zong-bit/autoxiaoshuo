// 「agent 到底能不能看到用户给的图」+「新提示词规则链路是否走得通」——真跑验证（**零提交 ComfyUI**）。
//
// 验证目标：
//   ① **wire 级证据**：本地起一个 mock LLM（anthropic /v1/messages），**拦截真实请求体**，断言用户上传的
//      参考图确实作为 `image` 块进了请求（不是"代码里写了"）；逐个核 roles/scenes/props/enrich 四个 agent
//      各自请求里有几张图、是哪几张、wire 字节数 vs 磁盘字节数。
//   ② **新规则链路**：mock 模型返回"按新提示词规则"的答案（roles 给角色 image.file=uploads/... + source=user；
//      enrich 按名单引用），断言角色表/段 refs.json **据此正常落库**——这条链路**不依赖任何程序化配对/裁决**，
//      图片是 agent 自己声明的。
//
// 用法：node test/verify_user_refs_vision.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, REAL_DATA_DIR } from "../lib/paths.js";
import { callAgent } from "../lib/tools.js";
import { loadSettings } from "../lib/settings.js";
import { readState } from "../lib/state.js";

const HOST = "127.0.0.1";
const PORT = 8791;
const STAMP = Date.now();
const JOB = `__vision_verify_${STAMP}`;
// **真实**任务的上传图（3 张：半大小女孩 / 雾港街道 / 宗馨薇-骨架义体）——只读真实数据目录取真实素材，复制进临时任务，字节不变。
const SRC_UPLOADS = path.join(REAL_DATA_DIR, "job-93a68a", "uploads");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// —— mock LLM：只支持 anthropic /v1/messages；按调用方设定的 MODE 回不同 JSON ——
let MODE = "roles";
const captured = []; // { mode, body }
function mockContent() {
  if (MODE === "roles") {
    return JSON.stringify({
      characters: [{
        name: "宗馨薇", aliases: [], appearanceAnchor: "（mock）", wardrobe: "（mock）", age: "", height: "", build: "", voiceOnly: false,
        image: { id: "role-宗馨薇", kind: "角色参考图", usage: "全片引用，保证同一张脸", prompt: "", file: "uploads/宗馨薇-骨架义体.png", source: "user" },
      }],
      skipped: [],
    });
  }
  if (MODE === "scenes") {
    return JSON.stringify({
      scenes: [{
        name: "雾港街道", aliases: [], space: "（mock）", lighting: "（mock）", palette: "（mock）", materials: "（mock）", visualAnchor: "（mock）",
        image: { id: "scene-雾港街道", kind: "场景底图", usage: "作为该场景所有镜头的环境基准", prompt: "", file: "uploads/雾港街道.png", source: "user" },
      }],
    });
  }
  if (MODE === "props") return JSON.stringify({ props: [], skipped: [] });
  if (MODE === "enrich") {
    return JSON.stringify({
      segment: 1,
      refImages: [
        { name: "宗馨薇", type: "character", usage: "本段主角身份与装束参考（用户提供的图）" },
        { name: "雾港街道", type: "scene", usage: "作为本段环境基准" },
      ],
      sections: {
        subject_definitions: "（mock）宗馨薇作为主角身份与装束参考（角色，<Picture 1>）",
        summary: "（mock）雾港街道上的一段戏。",
        retention_analysis: "（mock）开始走动。",
        detailed_description: "（mock）固定机位，中景，宗馨薇走入画面。",
        overall_soundscape: "（mock）雨声。",
        non_diegetic_music: "无背景音乐",
      },
      missing: [],
      notes: "（mock）用户图已按新规则采用",
    });
  }
  return JSON.stringify({ say: "（mock）", calls: [], done: true });
}

function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages$/.test(req.url || "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      captured.push({ mode: MODE, body });
      const text = mockContent();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "mock", model: "mock-1",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(PORT, HOST, () => resolve(server)));
}

// 从请求体里抠出所有 anthropic image 块（base64 字节数 / 声明 media_type）。
function imageBlocksOf(body) {
  const out = [];
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    if (!Array.isArray(m?.content)) continue;
    for (const b of m.content) {
      if (b?.type === "image" && b?.source?.type === "base64") {
        const data = String(b.source.data || "");
        out.push({ mediaType: String(b.source.media_type || ""), b64Len: data.length, bytes: Buffer.from(data, "base64").length, head: data.slice(0, 24) });
      }
    }
  }
  return out;
}

// 读临时任务 log.ndjson 里某 agent **最近一条**带图的 session-turn（程序如实记录的 imageMeta：来源/原图字节/压缩后字节）。
async function lastImageTurn(agent) {
  const file = path.join(jobDir(JOB), "log.ndjson");
  let text = "";
  try { text = await fs.readFile(file, "utf8"); } catch { return null; }
  let found = null;
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    if (o?.type === "session-turn" && o.agent === agent && Array.isArray(o.images) && o.images.length) found = o;
  }
  return found;
}

async function freshJob() {
  const dir = jobDir(JOB);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, "uploads"), { recursive: true });
  // 真实 uploads/ 的 3 张图（含 _library-refs.json）原样复制，字节不变。
  for (const f of await fs.readdir(SRC_UPLOADS)) {
    await fs.copyFile(path.join(SRC_UPLOADS, f), path.join(dir, "uploads", f));
  }
  await fs.writeFile(path.join(dir, "story.txt"), "雨夜，宗馨薇走过雾港街道，右腿骨架义体在积水里踩出一串声响。\n", "utf8");
}

async function main() {
  const server = await startMock();
  const base = await loadSettings();
  // 只把 LLM 传输换成本地 mock（其余设置原样）；**绝不碰 ComfyUI**。
  const settings = {
    ...base,
    llm: { ...base.llm, baseUrl: `http://${HOST}:${PORT}/v1`, apiFormat: "anthropic", model: "mock-1", maxTokens: 4096, timeoutMs: 20000, maxConcurrency: 4, mainReasoning: false },
  };
  await freshJob();
  const ctx = { jobId: JOB, settings, round: 1 };

  hr("① 四个 agent 的请求里各挂了几张图（mock 拦截真实请求体）");
  const perAgent = {};
  const order = ["roles", "scenes", "props", "enrich"];

  // roles / scenes / props（提取类）：同一轮一起发；enrich 需先有表，故随后单发。
  for (const role of ["roles", "scenes", "props"]) {
    MODE = role;
    const before = captured.length;
    const res = await callAgent({ role, task: `（verify）按新规则提取 ${role}`, scope: "" }, ctx);
    const cap = captured[before];
    perAgent[role] = { res, blocks: imageBlocksOf(cap?.body), turn: await lastImageTurn(role) };
  }
  MODE = "enrich";
  {
    // 给 enrich 备好它要读的表（roles/scenes/props 已落盘）与 segments.json。
    const dir = jobDir(JOB);
    await fs.writeFile(path.join(dir, "segments.json"), JSON.stringify({ segments: [
      { index: 1, startUnit: 1, endUnit: 1, scene: "雾港街道", title: "雨夜过街", summary: "宗馨薇走过雨夜街道", estSeconds: 15 },
    ] }), "utf8");
    const before = captured.length;
    const res = await callAgent({ role: "enrich", segment: 1 }, ctx);
    const cap = captured[before];
    perAgent.enrich = { res, blocks: imageBlocksOf(cap?.body), turn: await lastImageTurn("enrich") };
  }

  // 磁盘字节（原图）
  const disk = {};
  for (const f of await fs.readdir(SRC_UPLOADS)) {
    if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(f)) continue;
    disk[f] = (await fs.stat(path.join(SRC_UPLOADS, f))).size;
  }
  console.log(`磁盘 uploads/（真实 job-93a68a）：${Object.entries(disk).map(([k, v]) => `${k}=${v}B`).join("，")}\n`);

  const EXPECT = 3;
  for (const role of order) {
    const { blocks, turn } = perAgent[role];
    const names = Array.isArray(turn?.images) ? turn.images.map((i) => path.basename(String(i.source || ""))) : [];
    console.log(`[${role}] 请求体 image 块 ${blocks.length} 个：`);
    blocks.forEach((b, i) => console.log(`    #${i + 1} media_type=${b.mediaType} base64长度=${b.b64Len} 解出字节=${b.bytes} 前缀=${b.head}…`));
    if (turn) {
      console.log(`    程序记录的 imageMeta（source → 原图字节 / 压缩后字节）：`);
      turn.images.forEach((im) => console.log(`      ${path.basename(String(im.source || ""))} → 原图 ${im.sourceBytes}B / 送入 ${im.bytes}B（${im.mediaType}）`));
    }
    // 断言：张数、wire 字节 == imageMeta 字节、imageMeta 原图字节 == 磁盘字节
    check(`${role} 请求里挂上 ${EXPECT} 张图`, blocks.length === EXPECT, `实际 ${blocks.length}`);
    const wireBytes = blocks.map((b) => b.bytes).sort((a, b) => a - b);
    const metaBytes = Array.isArray(turn?.images) ? turn.images.map((i) => Number(i.bytes)).sort((a, b) => a - b) : [];
    check(`${role} wire 字节与 imageMeta 逐张一致`, JSON.stringify(wireBytes) === JSON.stringify(metaBytes), `${JSON.stringify(wireBytes)} vs ${JSON.stringify(metaBytes)}`);
    const metaSrc = Array.isArray(turn?.images) ? turn.images.map((i) => Number(i.sourceBytes)).sort((a, b) => a - b) : [];
    const diskBytes = Object.values(disk).sort((a, b) => a - b);
    check(`${role} imageMeta 原图字节与磁盘 3 张逐一一致`, JSON.stringify(metaSrc) === JSON.stringify(diskBytes), `${JSON.stringify(metaSrc)} vs ${JSON.stringify(diskBytes)}`);
    check(`${role} 三张图与磁盘三张图对应`, names.length === EXPECT, `记录到 ${names.join("、")}`);
  }

  hr("② 新提示词规则链路：mock 返回「按新规则」的答案 → 断言据此落库（无程序化配对）");
  const rolesJson = await readState(JOB, "roles.json");
  const 宗馨薇 = (rolesJson.ok ? rolesJson.data.characters : []).find((c) => c.name === "宗馨薇");
  check("roles.json 里宗馨薇采用用户图（file=uploads/宗馨薇-骨架义体.png, source=user）",
    String(宗馨薇?.image?.file || "") === "uploads/宗馨薇-骨架义体.png" && String(宗馨薇?.image?.source || "") === "user",
    JSON.stringify(宗馨薇?.image || null));
  const scenesJson = await readState(JOB, "scenes.json");
  const 雾港 = (scenesJson.ok ? scenesJson.data.scenes : []).find((s) => s.name === "雾港街道");
  check("scenes.json 里雾港街道采用用户图（file=uploads/雾港街道.png, source=user）",
    String(雾港?.image?.file || "") === "uploads/雾港街道.png" && String(雾港?.image?.source || "") === "user",
    JSON.stringify(雾港?.image || null));
  const refs = await readState(JOB, "segments/1/refs.json");
  const files = (refs.ok ? refs.data.refs : []).map((r) => String(r.file || ""));
  check("segments/1/refs.json 解析到用户图（宗馨薇→uploads/宗馨薇-骨架义体.png）", files.includes("uploads/宗馨薇-骨架义体.png"), JSON.stringify(files));
  check("segments/1/refs.json 解析到用户图（雾港街道→uploads/雾港街道.png）", files.includes("uploads/雾港街道.png"), JSON.stringify(files));

  hr("③ 反例：确认已无「程序化配对/裁决」残留");
  const toolsSrc = await fs.readFile(new URL("../lib/tools.js", import.meta.url), "utf8");
  check("tools.js 已无 applyUserRefsToTable / unmatchedUserRefs", !/applyUserRefsToTable|unmatchedUserRefs/.test(toolsSrc));
  const exists = await fs.stat(new URL("../lib/userRefs.js", import.meta.url)).then(() => true).catch(() => false);
  check("lib/userRefs.js（登记/映射/裁决实现）已删除", !exists);

  server.close();
  await fs.rm(jobDir(JOB), { recursive: true, force: true }).catch(() => {});

  hr("汇总");
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) { failed.forEach((f) => console.log(`  FAIL ${f.name}`)); process.exitCode = 1; }
}

main().catch((error) => {
  console.error("verify 失败：", error);
  process.exitCode = 1;
});
