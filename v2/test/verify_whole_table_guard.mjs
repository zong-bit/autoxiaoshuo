// 验证：「整表产出」agent（roles/scenes/props）**不许静默缩表**的结构护栏。
//
// 现场（一次真实任务）：总控发「只补一条角色 X…其余已有条目保持不变，只补这一条」→
//   roles agent 照做、只输出 1 条 → 程序**整表覆盖** → 原有 N 条（含主角）全被冲掉 →
//   之后某段细化拿到的角色表只剩那一条 → 那段 refs.json 里引用不到主角。
//   （本测试用**通用夹具名**，证明护栏与具体角色/任务无关。）
//
// 修法（纯结构，不判内容）：本次新表的 name 集合丢了现表已有的具名条目 → **拒绝覆盖、如实回总控**；
//   确要整表替换/删除条目时，调用方显式带 replaceTable:true 才放行。
// 全程只打本地 mock LLM：**零提交 ComfyUI**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_whole_table_guard.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";

const HOST = "127.0.0.1";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const STORY = "雨夜的雾港，主角甲贴着墙往巷子里挪；脑内音在她脑内说别抬头。";
const STAMP = Date.now().toString(36);
const ctxOf = (jobId) => ({ jobId, settings: MOCK_SETTINGS, signal: null, round: 1 });

async function seed(jobId, { roles = null } = {}) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await fs.writeFile(stateFile(jobId, "story.txt"), STORY, "utf8");
  if (roles) await writeState(jobId, "roles.json", roles);
  return jobId;
}

// 合法的 `@@角色` 内容块（结构步产物）
function roleBlock(name) {
  return [
    "@@角色",
    `名字: ${name}`,
    "别名: ",
    "外观: 由原文自证的角色外貌锚点",
    "着装: ",
    "年龄: ",
    "身高: ",
    "体型: ",
    "仅声音: 否",
    "参考图-用途: 定妆图",
    "参考图-文件: ",
    "参考图-提示词: 生图提示词",
  ].join("\n");
}

const requests = [];
let structReply = () => roleBlock("新来者甲");
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages（anthropic 口径）" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      requests.push({ bodyObj: body });
      const system = String(body.system || "");
      // 结构步 system = roles.struct.txt（标题「结构整理员」）；内容步 = roles.content.txt（标题含「选角指导」）。
      const content = system.includes("结构整理员") ? String(structReply()) : "（mock）角色内容：主角甲、脑内音、新来者甲。";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}
let MOCK_SETTINGS = null;

async function main() {
  const mock = await startMock();
  MOCK_SETTINGS = {
    llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 8000, maxConcurrency: 2, mainReasoning: false },
    generation: { defaultDuration: 15 },
    agent: { toolRounds: 2 },
  };
  console.log(`mock LLM：http://${HOST}:${mock.port}/v1（anthropic 兼容；全程不触碰 ComfyUI / 用户推理端）`);

  const TWO = { characters: [
    { name: "主角甲", aliases: [], appearanceAnchor: "x", wardrobe: "", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "uploads/主角甲-骨架义体.png", source: "user" } },
    { name: "脑内音", aliases: [], appearanceAnchor: "无实体形象，仅声音出场", wardrobe: "", age: "40岁", height: "", build: "", voiceOnly: true, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "", source: "" } },
  ] };

  try {
    hr("① 缩水命中：现表 2 条（含女主），本次只回 1 条 → 拒绝覆盖、如实回总控、磁盘不动");
    const jobA = await seed(`wt-guard-${STAMP}`, { roles: JSON.parse(JSON.stringify(TWO)) });
    structReply = () => roleBlock("新来者甲");
    const resA = await callAgent({ role: "roles", task: "从原文提取角色" }, ctxOf(jobA));
    console.log(`  返回：ok=${resA.ok} needsConductor=${resA.needsConductor} dropped=${JSON.stringify(resA.dropped)}`);
    console.log(`  错误文案：${String(resA.error).slice(0, 120)}…`);
    check("① 缩水 → ok:false（不落盘）", resA.ok === false);
    check("① 如实标记 needsConductor 且点名丢了哪些条目", resA.needsConductor === true && JSON.stringify((resA.dropped || []).sort()) === JSON.stringify(["主角甲", "脑内音"]));
    check("① 错误文案点明「整表产出 / 只补某一条会整表冲掉」", /整表产出/.test(String(resA.error)) && /只补某一条/.test(String(resA.error)));
    const diskA = (await readState(jobA, "roles.json")).data;
    check("① 磁盘上 roles.json **仍是原来的 2 条**（女主没被冲掉）", diskA.characters.length === 2 && diskA.characters[0].name === "主角甲");

    hr("② 正常整表：本次回完整 3 条（既有 2 + 新增 1）→ 放行、落盘 3 条");
    structReply = () => [roleBlock("主角甲"), roleBlock("脑内音"), roleBlock("新来者甲")].join("\n");
    const resB = await callAgent({ role: "roles", task: "从原文提取角色" }, ctxOf(jobA));
    console.log(`  返回：ok=${resB.ok} count=${resB.count}`);
    check("② 完整表 → ok:true", resB.ok === true, String(resB.error || ""));
    const diskB = (await readState(jobA, "roles.json")).data;
    check("② 落盘 3 条且顺序/名字正确", diskB.characters.length === 3 && diskB.characters.map((c) => c.name).join(",") === "主角甲,脑内音,新来者甲");

    hr("③ 显式整表替换（replaceTable:true）：本次只回 1 条 → 放行、落盘 1 条");
    structReply = () => roleBlock("新来者甲");
    const resC = await callAgent({ role: "roles", task: "重写角色表，只保留新来者甲", replaceTable: true }, ctxOf(jobA));
    console.log(`  返回：ok=${resC.ok} count=${resC.count}`);
    check("③ replaceTable:true → 放行", resC.ok === true, String(resC.error || ""));
    const diskC = (await readState(jobA, "roles.json")).data;
    check("③ 落盘 1 条（显式替换生效）", diskC.characters.length === 1 && diskC.characters[0].name === "新来者甲");

    hr("④ 首次产出（现表为空）不受影响：roles.json 不存在 → 直接落盘");
    const jobB = await seed(`wt-fresh-${STAMP}`, {});
    structReply = () => roleBlock("新来者甲");
    const resD = await callAgent({ role: "roles", task: "从原文提取角色" }, ctxOf(jobB));
    check("④ 首次产出 ok:true、落盘 1 条（护栏不误伤首跑）", resD.ok === true && (await readState(jobB, "roles.json")).data.characters.length === 1, String(resD.error || ""));

    hr("⑤ 幂等/同集合重发不算缩水：现表 3 条、回同样的 3 条 → 放行");
    const jobC = await seed(`wt-same-${STAMP}`, {});
    await writeState(jobC, "roles.json", { characters: [
      ...JSON.parse(JSON.stringify(TWO.characters)),
      { name: "新来者甲", aliases: [], appearanceAnchor: "x", wardrobe: "", age: "", height: "", build: "", voiceOnly: false, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "", source: "" } },
    ] });
    structReply = () => [roleBlock("主角甲"), roleBlock("脑内音"), roleBlock("新来者甲")].join("\n");
    const resE = await callAgent({ role: "roles", task: "从原文提取角色" }, ctxOf(jobC));
    check("⑤ 同集合（无删除）→ 放行", resE.ok === true, String(resE.error || ""));
  } finally {
    await new Promise((r) => mock.server.close(r));
    for (const p of [`wt-guard-${STAMP}`, `wt-fresh-${STAMP}`, `wt-same-${STAMP}`]) {
      await fs.rm(jobDir(p), { recursive: true, force: true }).catch(() => {});
    }
  }

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 整表护栏验证：${pass}/${results.length} 通过 ===`);
  console.log("（全程零提交 ComfyUI：本脚本只起本地 mock LLM）");
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
