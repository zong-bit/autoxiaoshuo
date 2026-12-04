// 「生图提示词占位语」+「质检到底看没看图」回归（用户 2026-10-13 定，真事故 job-e6d0c1）。
//
// 事故：`roles` 结构步把内容里的**状态语**「需新出参考图」照抄进了 image.prompt → 程序拿它当提示词**原样**出图
//   → 出一张**毫不相干**的图（赏金猎人出成奔驰车）。且这张废图**过了自检**：qc:image 判 pass，summary 全是
//   复述 roles.json 的锚点文字，从没描述过画面（实测同端点直接发那张图，模型答"一辆白色的梅赛德斯-奔驰轿车"——
//   链路能看图，是质检**没去看**）。两条修法各锁一项：
//   ① media.js **不再判"提示词够不够"**（2026-10-14 拆掉"过短就拒出图"：提示词要尽可能完善、不是凑字数，
//      拿字数当门槛只会逼模型瞎编）；只保留结构性的"**一个字的提示词都没有** → 如实跳过"。
//   ② agentSession **每轮重挂图** + session-turn **如实记首轮实际发出的图** → 图不再被工具轮次埋掉，日志可核。
// 全程 mock LLM；Part A 在护栏处就返回（**不触达 ComfyUI**）。
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { runImage } from "../lib/media.js";
import { askAgent } from "../lib/agentSession.js";

const execFileP = promisify(execFile);

const HOST = "127.0.0.1";
let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const STAMP = Date.now().toString(36);
const job = `img-guard-${STAMP}`;

async function partA() {
  hr("① 生图提示词是占位语/过短 → 不出图、如实跳过（不烧 GPU 出废图）");
  const characters = [
    { name: "高个赏金猎人", aliases: [], appearanceAnchor: "壮实偏宽", wardrobe: "旧马甲", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "需新出参考图", prompt: "需新出参考图", file: "", source: "" } },
    { name: "没提示词的角色", aliases: [], appearanceAnchor: "x", wardrobe: "", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "", source: "" } },
  ];
  await fs.mkdir(jobDir(job), { recursive: true });
  await writeState(job, "roles.json", { characters });

  // 只配一台**死端口**节点（127.0.0.1:9，必拒）：证明它"过了提示词这一步、走到了选点/连接"，
  // 同时**绝不触达真实 ComfyUI**（测试必须零提交）。
  const DEAD = { compute: { nodes: [{ id: "dead", name: "dead", baseUrl: "http://127.0.0.1:9", roles: ["image"], enabled: true, maxConcurrency: 1 }] }, llm: {} };
  const r1 = await runImage({ jobId: job, type: "character", name: "高个赏金猎人", settings: DEAD });
  console.log(`  返回：ok=${r1.ok} skipped=${r1.skipped} error=${String(r1.error || "").slice(0, 80)}`);
  // 2026-10-14：**拆掉"提示词过短就拒出图"**（用户：提示词要尽可能完善、不是凑字数；拿字数当门槛会逼模型瞎编）。
  // 现在程序**不因长度拦**：它会继续走到选点/连接（本夹具节点是死端口 → 在这一步如实失败），**不再 skipped**。
  check("① 短提示词**不再被程序拦**（没走 skipped）", r1.skipped !== true && !/没有出图提示词/.test(String(r1.error || "")));
  check("① 失败发生在选点/连接这一步（证明它过了提示词这一步）", r1.ok === false);

  const r2 = await runImage({ jobId: job, type: "character", name: "没提示词的角色", settings: DEAD });
  check("① 空提示词（一个字的输入都没有）→ 仍如实跳过、不造占位图", r2.ok === false && r2.skipped === true && /没有出图提示词/.test(String(r2.reason)));
}

// 记录每次请求体，供断"每轮都带了图"。
const requests = [];
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      requests.push(body);
      // 第 1 轮要求调一次工具（逼出工具循环的第 2 轮），第 2 轮给最终结果。
      const content = requests.length % 2 === 1
        ? "{\"tool_calls\":[{\"tool\":\"read_state\",\"args\":{\"path\":\"style.json\"}}]}"
        : "{\"verdict\":\"pass\",\"summary\":\"（mock）看过了\"}";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}

// 取"本轮最后一条消息"里挂的图片块数量（anthropic 口径）。
function imagesInRequest(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const last = msgs[msgs.length - 1];
  const content = last?.content;
  if (!Array.isArray(content)) return 0;
  return content.filter((b) => b?.type === "image").length;
}

async function partB() {
  const mock = await startMock();
  const settings = {
    llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 8000, maxConcurrency: 2, mainReasoning: false },
    generation: { defaultDuration: 15 },
    agent: { toolRounds: 3 },
  };
  const imgPath = path.join(jobDir(job), "probe.png");
  await execFileP("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=gray:s=32x32", "-frames:v", "1", imgPath], { windowsHide: true });
  await fs.access(imgPath);
  try {
    hr("② 工具循环里**每一轮**都把图挂在最近一条消息上（图不再被工具轮次埋掉）");
    const out = await askAgent(job, "qc:image", {
      newFacts: [{ text: "【待质检的参考图】probe.png", path: "probe.png" }],
      system: "你是图片质检（mock）",
      settings,
      round: 1,
      images: [imgPath],
      toolRoundsMax: 3,
      toolRunner: async () => ({ ok: true, tool: "read_state", data: {} }),
    });
    check("② 走完了工具循环（至少 2 次请求）", requests.length >= 2, `requests=${requests.length}`);
    const perRequest = requests.map(imagesInRequest);
    console.log(`  每次请求带图数：${perRequest.join(", ")}`);
    check("② **每一次**请求都带了图（不是只有第一轮）", perRequest.length >= 2 && perRequest.every((n) => n >= 1), perRequest.join(","));
    check("② askAgent 正常返回", out.ok === true, String(out.error || ""));

    hr("③ session-turn 如实记录**首轮实际发出的图**（日志可核「这次质检带没带图」）");
    const logText = await fs.readFile(stateFile(job, "log.ndjson"), "utf8");
    const turns = logText.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((j) => j && j.type === "session-turn" && j.agent === "qc:image");
    const lastTurn = turns[turns.length - 1];
    console.log(`  末条 session-turn 的 images=${JSON.stringify((lastTurn?.images || []).map((i) => i.sourceBytes))}`);
    check("③ 末条 session-turn 的 images **非空**（不再是 []）", Array.isArray(lastTurn?.images) && lastTurn.images.length >= 1, JSON.stringify(lastTurn?.images));
    check("③ 记的是首轮那份图（含原图字节）", Number(lastTurn?.images?.[0]?.sourceBytes) > 0);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
}

try {
  await partA();
  await partB();
} finally {
  await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
}

hr("结果");
console.log(`=== 生图提示词护栏 + 质检看图：${pass}/${pass + fail} 通过 ===`);
console.log("（全程 mock LLM；Part A 在护栏处返回，**未触达 ComfyUI**）");
process.exit(fail ? 1 : 0);
