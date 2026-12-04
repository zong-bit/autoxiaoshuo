// 「定点修订单条」回归（用户 2026-10-13 定）——跨 roles/scenes/props/transitions 的"只许定点"通道。
//
// 背景（与分段漂移同一种病）：四张表都是**整表产出**，"改一条"只能整表重跑 → 其余条目被顺手改动/漂移。
// 本锁保证两条硬路：
//   ① `patch_entry`（工具形状即定点）：只改**点名那条**的指定字段，其余条目**逐字不动**；缺 reason / 未知字段 / name/image 手改 / 条目不存在 → 如实拒绝。
//   ② `call_agent` 的 `onlyEntry` 定点护栏：整表重跑时**逐条比对**，除点名条目外**被动过就整批拒收**。
// 全程 mock LLM（Part B），零提交 ComfyUI；数据只落临时工作区（见 _fixture.mjs）。
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import { jobDir } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { patchTableEntry } from "../lib/tablePatch.js";
import { callAgent } from "../lib/tools.js";

const HOST = "127.0.0.1";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const STAMP = Date.now().toString(36);

// ───────── Part A：patch_entry（无需 LLM）─────────
async function partA() {
  const job = `patchentry-${STAMP}`;
  const before = {
    characters: [
      { name: "主角甲", aliases: ["甲"], appearanceAnchor: "骨架义体", wardrobe: "黑色工装", build: "", age: "", height: "", voiceOnly: false, image: { id: "char-1", kind: "角色参考图", usage: "定妆", prompt: "p", file: "images/char-1.png" } },
      { name: "脑内音", aliases: [], appearanceAnchor: "无实体形象，仅声音出场", wardrobe: "", build: "", age: "40岁", height: "", voiceOnly: true, image: { id: "", kind: "角色参考图", usage: "", prompt: "", file: "" } },
    ],
  };
  await writeState(job, "roles.json", JSON.parse(JSON.stringify(before)));
  await writeState(job, "transitions.json", { count: 1, transitions: [
    { index: 1, name: "巷口→市场口", fromScene: "巷口", toScene: "市场口", fromSegment: 1, toSegment: 2, technique: "硬切", bridgeNeed: "不需要", bridgeNeedReason: "", imagePrompt: "" },
  ] });

  hr("① roles：只改「脑内音」的着装 → 只动这一条、其余逐字不动");
  const r1 = await patchTableEntry(job, { table: "roles", name: "脑内音", set: { wardrobe: "灰布长衫" }, reason: "原文写明她穿灰布长衫" }, {});
  const disk1 = (await readState(job, "roles.json")).data.characters;
  check("① 生效：applied:true + changes 命中 wardrobe", r1.ok === true && r1.applied === true && r1.changes.length === 1 && r1.changes[0].field === "wardrobe", JSON.stringify(r1.changes));
  check("① 目标条目已改（脑内音.wardrobe=灰布长衫）", disk1.find((c) => c.name === "脑内音").wardrobe === "灰布长衫");
  check("① 其余条目**逐字不动**（主角甲整条 JSON 相等）", JSON.stringify(disk1.find((c) => c.name === "主角甲")) === JSON.stringify(before.characters[0]));
  check("① 条数不变（没整表重来）", disk1.length === 2);

  hr("② 视觉字段 + 已有参考图 → imageStale:true（不静默删图）");
  const r2 = await patchTableEntry(job, { table: "roles", name: "主角甲", set: { appearanceAnchor: "骨架义体（露出左臂机械骨骼）" }, reason: "外观锚点更精确" }, {});
  const disk2 = (await readState(job, "roles.json")).data.characters.find((c) => c.name === "主角甲");
  check("② imageStale:true 且点名视觉字段", r2.ok === true && r2.imageStale === true && r2.touchedVisual.includes("appearanceAnchor"), JSON.stringify({ imageStale: r2.imageStale, touchedVisual: r2.touchedVisual }));
  check("② 原有 image 登记**原样保留**（不删图）", stringifyEq(disk2.image, before.characters[0].image));

  hr("③ 拒绝：未知字段 / 手改 name / 手改 image / 缺 reason / 条目不存在 / 未知表 / 值没变");
  check("③ 未知字段 → 拒绝", (await patchTableEntry(job, { table: "roles", name: "脑内音", set: { 随便编的字段: "x" }, reason: "x" }, {})).ok === false);
  check("③ 手改 name → 拒绝", (await patchTableEntry(job, { table: "roles", name: "脑内音", set: { name: "改个名" }, reason: "x" }, {})).ok === false);
  check("③ 手改 image → 拒绝", (await patchTableEntry(job, { table: "roles", name: "脑内音", set: { image: { id: "hack" } }, reason: "x" }, {})).ok === false);
  check("③ 缺 reason → 拒绝", (await patchTableEntry(job, { table: "roles", name: "脑内音", set: { wardrobe: "x" } }, {})).ok === false);
  const rMiss = await patchTableEntry(job, { table: "roles", name: "查无此人", set: { wardrobe: "x" }, reason: "x" }, {});
  check("③ 条目不存在 → 拒绝且列出相似项提示", rMiss.ok === false && /没有名为/.test(String(rMiss.error)), String(rMiss.error).slice(0, 80));
  check("③ 未知表 → 拒绝", (await patchTableEntry(job, { table: "music", name: "脑内音", set: { x: 1 }, reason: "x" }, {})).ok === false);
  const rNoop = await patchTableEntry(job, { table: "roles", name: "脑内音", set: { wardrobe: "灰布长衫" }, reason: "x" }, {});
  check("③ 值本来就没变 → applied:false（不白写一版）", rNoop.ok === true && rNoop.applied === false);

  hr("④ transitions：定点改 bridgeNeed → 生效，其余换场不动");
  const r4 = await patchTableEntry(job, { table: "transitions", name: "巷口→市场口", set: { bridgeNeed: "需要", imagePrompt: "巷口向市场口的过肩过渡帧" }, reason: "两侧时空差需要桥接画面" }, {});
  const tx = (await readState(job, "transitions.json")).data.transitions;
  check("④ applied + changes 两条", r4.ok === true && r4.applied === true && r4.changes.length === 2, JSON.stringify(r4.changes));
  check("④ 换场的身份字段（name/index/段号）未被工具改动", tx[0].index === 1 && tx[0].name === "巷口→市场口" && tx[0].fromSegment === 1);

  await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
}

// ───────── Part B：onlyEntry 定点护栏（mock LLM）─────────
function roleBlock(name, { appearance = "由原文自证的角色外貌锚点" } = {}) {
  return [
    "@@角色",
    `名字: ${name}`,
    "别名: ",
    `外观: ${appearance}`,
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

function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages（anthropic 口径）" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      const system = String(body.system || "");
      const content = system.includes("结构整理员") ? String(STRUCT_REPLY()) : "（mock）角色内容：主角甲、脑内音。";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}
let STRUCT_REPLY = () => [roleBlock("主角甲"), roleBlock("脑内音")].join("\n");
let MOCK_SETTINGS = null;

async function partB() {
  const mock = await startMock();
  MOCK_SETTINGS = {
    llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 8000, maxConcurrency: 2, mainReasoning: false },
    generation: { defaultDuration: 15 },
    agent: { toolRounds: 2 },
  };
  const ctxOf = (jobId) => ({ jobId, settings: MOCK_SETTINGS, signal: null, round: 1 });
  const job = `onlyentry-${STAMP}`;
  try {
    await fs.rm(jobDir(job), { recursive: true, force: true });
    await fs.mkdir(jobDir(job), { recursive: true });
    await fs.writeFile(`${jobDir(job)}/story.txt`, "雨夜的雾港，主角甲贴着墙挪。", "utf8");

    hr("⑤ 先正常整表落盘（无 onlyEntry）→ 2 条");
    STRUCT_REPLY = () => [roleBlock("主角甲"), roleBlock("脑内音")].join("\n");
    const r0 = await callAgent({ role: "roles", task: "从原文提取角色" }, ctxOf(job));
    check("⑤ 首次整表 ok", r0.ok === true && (await readState(job, "roles.json")).data.characters.length === 2, String(r0.error || ""));

    hr("⑥ onlyEntry：只改「主角甲」、其余逐字原样 → 放行落盘");
    STRUCT_REPLY = () => [roleBlock("主角甲", { appearance: "改后的精确外貌" }), roleBlock("脑内音")].join("\n");
    const r1 = await callAgent({ role: "roles", task: "只改主角甲的外观，其余条目逐字原样交回", onlyEntry: "主角甲" }, ctxOf(job));
    const d1 = (await readState(job, "roles.json")).data.characters.find((c) => c.name === "主角甲");
    check("⑥ 放行：ok:true 且主角甲已改", r1.ok === true && String(d1.appearanceAnchor).includes("改后的精确外貌"), String(r1.error || ""));

    hr("⑦ onlyEntry：除「主角甲」外「脑内音」也被改 → 整批拒收、磁盘不动");
    const before = (await readState(job, "roles.json")).data.characters;
    STRUCT_REPLY = () => [roleBlock("主角甲", { appearance: "再改一次" }), roleBlock("脑内音", { appearance: "顺手也被改了" })].join("\n");
    const r2 = await callAgent({ role: "roles", task: "只改主角甲的外观，其余条目逐字原样交回", onlyEntry: "主角甲" }, ctxOf(job));
    const after = (await readState(job, "roles.json")).data.characters;
    console.log(`  返回：ok=${r2.ok} needsConductor=${r2.needsConductor} dirty=${JSON.stringify(r2.dirtyEntries)}`);
    check("⑦ 拒收：ok:false + needsConductor", r2.ok === false && r2.needsConductor === true);
    check("⑦ 点名被动过的条目（脑内音）", Array.isArray(r2.dirtyEntries) && r2.dirtyEntries.length === 1 && r2.dirtyEntries[0].name === "脑内音");
    check("⑦ 验收口径：被动过就拒收——磁盘**整批不动**", JSON.stringify(after) === JSON.stringify(before));
  } finally {
    await new Promise((r) => mock.server.close(r));
    await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
  }
}

// 键序无关的深比较（比较用；不参与落盘）。
function stringifyEq(a, b) {
  const norm = (v) => (Array.isArray(v) ? v.map(norm) : (v && typeof v === "object" ? Object.keys(v).sort().reduce((o, k) => { o[k] = norm(v[k]); return o; }, {}) : v));
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

async function main() {
  await partA();
  await partB();
  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 定点修订单条：${pass}/${results.length} 通过 ===`);
  console.log("（Part B 全程 mock LLM：零提交 ComfyUI）");
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
