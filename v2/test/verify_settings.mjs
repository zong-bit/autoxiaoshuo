// 设置（v2 自己的 settings.json）**真跑**验证：迁移 / 读写 / 校验 / 真生效。
// 用法：node test/verify_settings.mjs
// 覆盖：
//   ① 迁移与读写：删掉 v2/settings.json → 自动从旧 data/settings.json 迁移初值（贴关键字段）；
//      PUT 改一项 → 文件真变且 GET 一致；非法值 → 400 并说清哪一项。
//   ② 模型设置真生效：改 model（+baseUrl 指到本地 mock）→ 跑一次最小 LLM 调用 → 贴实际请求的模型名与 endpoint。
//   ③ 出图尺寸真生效：设定尺寸 + 关放大 → **真出一张图** → 量 PNG 像素尺寸 = 设定值（用一次出图成本）。
//   ④ 时长/fps：贴出片时真正写进模板的 durationSeconds 与 fps 实际值（结构真值是模板节点里的值）。
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { V2_SETTINGS_FILE, V2_ROOT, OLD_SETTINGS_FILE, DATA_DIR, TEMPLATES_DIR, BACKUPS_DIR } from "../lib/paths.js";
import { loadSettings, settingsSources, settingsMeta } from "../lib/settings.js";
import { buildVideoWorkflow, buildImageWorkflow, resolveDurationSeconds, resolveFps, resolveSeed, runImage, FPS_NOTE } from "../lib/media.js";
import { askAgent } from "../lib/agentSession.js";

const PORT = 8793;
const HOST = "127.0.0.1";
// **默认干跑**：不向 ComfyUI 提交任何任务；只有加 --submit 才真出图（③）。
const SUBMIT = process.argv.slice(2).includes("--submit");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);

// ───────────────────────── HTTP 小工具 ─────────────────────────
function apiReq(method, rawPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {};
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on("error", reject);
    r.end(payload);
  });
}
async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await apiReq("GET", "/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

// ───────────────────────── PNG 尺寸（读 IHDR，不依赖外部工具）─────────────────────────
async function pngSize(file) {
  const buf = await fs.readFile(file);
  if (buf.length < 24 || buf.toString("hex", 0, 8) !== "89504e470d0a1a0a") throw new Error("不是 PNG 文件");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

// 本地 mock LLM：只记录"实际收到的请求"，返回最小合法 OpenAI 响应（证明设置真的驱动了请求目标）。
function startMockLlm() {
  return new Promise((resolve) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = null; }
        seen.push({ url: req.url, model: body?.model, systemChars: String(body?.system || "").length, messages: (body?.messages || []).length });
        const payload = { id: "mock", model: body?.model || "", choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
        const text = JSON.stringify(payload);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
        res.end(text);
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, seen }));
  });
}

// ───────────────────────── 读日志里某类事件 ─────────────────────────
async function readLogEvents(jobId, predicate) {
  const file = path.join(DATA_DIR, jobId, "log.ndjson");
  let text = "";
  try { text = await fs.readFile(file, "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean).filter(predicate);
}

// ───────────────────────── 主流程 ─────────────────────────
const oldBefore = await fs.readFile(OLD_SETTINGS_FILE).catch(() => null);

if (oldBefore === null) {
  console.error(`跳过：旧配置不存在 ${OLD_SETTINGS_FILE}`);
  process.exit(1);
}
console.log(`旧配置：${OLD_SETTINGS_FILE}   sha=${sha(oldBefore)}  bytes=${oldBefore.length}\n`);
// 【安全红线】本脚本会删 v2/settings.json 来验证"首次运行自动迁移"——
// 用户的真实设置必须**逐字节原样还原**（2026-10-05 事故：用户关掉的
// generation.final.useLatentUpscale/useSecondPass 被本脚本重建后变回 v2 默认 true → 正片 OOM）。
// 因此：①先把用户设置读进内存并另存一份备份；②收尾时逐字节写回并校验 sha。
const userSettingsBefore = await fs.readFile(V2_SETTINGS_FILE).catch(() => null);
if (userSettingsBefore) {
  const backupDir = path.join(BACKUPS_DIR, "settings");
  await fs.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await fs.writeFile(path.join(backupDir, `settings-before-verify-settings-${stamp}.json`), userSettingsBefore);
  console.log(`[安全] 已备份用户设置：${userSettingsBefore.length} 字节；收尾时会逐字节写回。`);
} else {
  console.log("[安全] 当前没有 v2/settings.json（无需还原，收尾仍会删掉本次生成的临时设置）。");
}
await fs.rm(V2_SETTINGS_FILE, { force: true });

const migrated = await loadSettings({ force: true });
const migSrc = settingsSources(migrated);
console.log("[①迁移] 自动生成 v2/settings.json，关键字段：");
console.log(`  llm.baseUrl=${migrated.llm.baseUrl}  llm.model=${migrated.llm.model}`);
console.log(`  llm.logicModel=${migrated.llm.logicModel}  llm.maxConcurrency=${migrated.llm.maxConcurrency}  llm.timeoutMs=${migrated.llm.timeoutMs}`);
console.log(`  imageComfyui.baseUrl=${migrated.imageComfyui.baseUrl}  comfyui.baseUrl=${migrated.comfyui.baseUrl}`);
console.log(`  generation.defaultDuration=${migrated.generation.defaultDuration}  generation.fps=${migrated.generation.fps}`);
console.log(`  来源标注：llm.baseUrl=${migSrc["llm.baseUrl"]}  generation.fps=${migSrc["generation.fps"]}  image.sizes.character.width=${migSrc["image.sizes.character.width"]}`);
check("①迁移出初值（旧文件的 baseUrl/model 被迁进来）",
  migrated.llm.baseUrl.includes("100.115.82.53") && migrated.llm.model.length > 0,
  `baseUrl=${migrated.llm.baseUrl} model=${migrated.llm.model}`);
check("①迁移项来源标为 migrated；v2 新增项标为 default",
  migSrc["llm.baseUrl"] === "migrated" && migSrc["generation.fps"] === "default",
  `llm.baseUrl=${migSrc["llm.baseUrl"]} generation.fps=${migSrc["generation.fps"]}`);
const oldAfter = await fs.readFile(OLD_SETTINGS_FILE).catch(() => null);
check("①旧文件绝未被改写", oldAfter && sha(oldAfter) === sha(oldBefore), `旧文件 sha=${oldAfter ? sha(oldAfter) : "丢失"}（改动前 ${sha(oldBefore)}）`);

const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
let mock = null;
// 收尾还原（**异常路径也必须还原**：本脚本会删 v2/settings.json 来验证首次迁移）。
let restored = null;
let restoreOk = true;
async function restoreUserSettings() {
  if (userSettingsBefore) {
    await fs.writeFile(V2_SETTINGS_FILE, userSettingsBefore);
    const after = await fs.readFile(V2_SETTINGS_FILE);
    restoreOk = sha(after) === sha(userSettingsBefore);
    console.log(`\n[收尾] 已逐字节写回用户设置：sha=${sha(after)}${restoreOk ? "（与运行前一致 ✔）" : "（与运行前不一致 ✘——请检查）"}`);
    restored = await loadSettings({ force: true });
  } else {
    await fs.rm(V2_SETTINGS_FILE, { force: true });
    restored = await loadSettings({ force: true });
    console.log(`\n[收尾] 运行前无用户设置 → 删除本次生成的临时设置；当前为干净迁移初值：llm.baseUrl=${restored.llm.baseUrl}`);
  }
}

try {
  const up = await waitUp();
  check("服务端启动", up, `http://${HOST}:${PORT}`);
  if (!up) throw new Error("服务端未起来");

  // ── ① GET / PUT / 非法值 ──
  const get0 = await apiReq("GET", "/api/settings");
  check("GET /api/settings 返回设置+来源", get0.status === 200 && get0.json?.ok === true && typeof get0.json?.sources === "object",
    `status=${get0.status} keys=${Object.keys(get0.json?.settings || {}).join(",")}`);

  const newDur = 12;
  const put1 = await apiReq("PUT", "/api/settings", { generation: { defaultDuration: newDur } });
  const onDisk = JSON.parse(await fs.readFile(V2_SETTINGS_FILE, "utf8"));
  const get1 = await apiReq("GET", "/api/settings");
  console.log(`[①PUT] status=${put1.status} changed=${JSON.stringify(put1.json?.changed)}`);
  check("①PUT 改一项：返回成功 + 记录改动项",
    put1.status === 200 && put1.json?.ok === true && (put1.json?.changed || []).includes("generation.defaultDuration"),
    `changed=${JSON.stringify(put1.json?.changed)}`);
  check("①文件真变了（磁盘上 generation.defaultDuration = 新值）", onDisk.generation.defaultDuration === newDur,
    `磁盘值=${onDisk.generation.defaultDuration}（期望 ${newDur}）`);
  check("①GET 与写入一致", get1.json?.settings?.generation?.defaultDuration === newDur,
    `GET 值=${get1.json?.settings?.generation?.defaultDuration}`);
  check("①改动项来源标为 edited", get1.json?.sources?.["generation.defaultDuration"] === "edited",
    `来源=${get1.json?.sources?.["generation.defaultDuration"]}`);

  const bad1 = await apiReq("PUT", "/api/settings", { generation: { fps: 999 } });
  const bad2 = await apiReq("PUT", "/api/settings", { llm: { model: "" }, foo: 1 });
  console.log(`[①非法1] status=${bad1.status} error=${bad1.json?.error}`);
  console.log(`[①非法2] status=${bad2.status} error=${bad2.json?.error}`);
  check("①非法 fps → 400 并说清 generation.fps", bad1.status === 400 && (bad1.json?.errors || []).some((e) => e.path === "generation.fps"),
    `errors=${JSON.stringify(bad1.json?.errors)}`);
  check("①空 model / 未知项 foo → 400 逐项说清",
    bad2.status === 400 && (bad2.json?.errors || []).some((e) => e.path === "llm.model") && (bad2.json?.errors || []).some((e) => e.path === "foo"),
    `errors=${JSON.stringify(bad2.json?.errors)}`);
  const afterBad = JSON.parse(await fs.readFile(V2_SETTINGS_FILE, "utf8"));
  check("①非法请求未写盘（磁盘值不变）", afterBad.generation.fps === migrated.generation.fps,
    `磁盘 fps=${afterBad.generation.fps}`);

  // ── ② 模型设置真生效 ──
  // 先做一次**真·LLM 调用**（用迁移来的真连接），贴日志里实际请求的模型/地址
  const realSettings = await loadSettings({ force: true });
  // 2026-12-03 统一口径：真正生效的是 llm.nodes 里的主节点（旧 llm.model/baseUrl 只作迁移来源）。
  const realNodes = Array.isArray(realSettings.llm.nodes) ? realSettings.llm.nodes : [];
  const realPrimary = realNodes.find((n) => n.primary) || realNodes[0] || {};
  const realOut = await askAgent("settings-verify", "ping", {
    system: "你是连通性测试；只输出一个 JSON。",
    newFacts: ['只回一个 JSON：{"ok":true}'],
    settings: realSettings,
    round: 1,
  });
  const realTurn = (await readLogEvents("settings-verify", (e) => e.type === "session-turn" && e.agent === "ping")).pop();
  console.log(`[②真LLM] ok=${realOut.ok} 实际请求：requestedModel=${realTurn?.requestedModel} endpoint=${realTurn?.endpoint}`);
  check("②真·LLM 调用使用设置里的模型/地址（日志可查）",
    realOut.ok === true && realTurn?.requestedModel === realPrimary.model && String(realTurn?.endpoint || "").includes("messages"),
    `requestedModel=${realTurn?.requestedModel} endpoint=${realTurn?.endpoint} err=${realOut.error || ""}`);

  // 改 model + baseUrl 指到 mock → 下一跳必须打 mock，且带去新模型名（改的是主节点的字段）
  mock = await startMockLlm();
  const mockNodes = realNodes.map((n) => (n.primary === true
    ? { ...n, baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiFormat: "openai", model: "MOCK-MODEL-XYZ", apiKey: "sk-mock" }
    : n));
  const putM = await apiReq("PUT", "/api/settings", { llm: { nodes: mockNodes } });
  check("②PUT 改模型成功", putM.status === 200 && putM.json?.ok === true, `changed=${JSON.stringify(putM.json?.changed)}`);
  const mockSettings = await loadSettings({ force: true });
  const mockOut = await askAgent("settings-verify", "ping2", {
    system: "你是连通性测试；只输出一个 JSON。",
    newFacts: ['只回一个 JSON：{"ok":true}'],
    settings: mockSettings,
    round: 1,
  });
  const mockTurn = (await readLogEvents("settings-verify", (e) => e.type === "session-turn" && e.agent === "ping2")).pop();
  // /metrics 是健康探测，会先到；只断言真正那次 chat 请求。
  const chatSeen = mock.seen.find((s) => String(s.url || "").endsWith("/chat/completions")) || mock.seen[0];
  console.log(`[②mock] 实际收到：${JSON.stringify(chatSeen)}`);
  console.log(`[②mock] 日志：requestedModel=${mockTurn?.requestedModel} endpoint=${mockTurn?.endpoint}`);
  check("②改 model 后，下一次调用真的用了新模型名", mockOut.ok === true && chatSeen?.model === "MOCK-MODEL-XYZ",
    `mock 收到 model=${chatSeen?.model}`);
  check("②改 baseUrl 后，请求真的打到新地址（endpoint 变了）",
    chatSeen?.url === "/v1/chat/completions" && String(mockTurn?.endpoint || "").includes(`:${mock.port}/v1/chat/completions`),
    `url=${chatSeen?.url} endpoint=${mockTurn?.endpoint}`);

  // ── ③ 出图尺寸真生效（真出一张图，用一次出图成本）──
  const IMG_JOB = "settings-verify";
  await fs.mkdir(path.join(DATA_DIR, IMG_JOB), { recursive: true });
  await fs.writeFile(path.join(DATA_DIR, IMG_JOB, "roles.json"), JSON.stringify({
    characters: [{
      name: "测试角色", aliases: [], appearanceAnchor: "一名年轻女子，正面站立", wardrobe: "灰色外套",
      age: "年轻", height: "", build: "偏瘦", voiceOnly: false,
      image: { id: "", kind: "角色参考图", usage: "验证尺寸用", prompt: "一名年轻女子正面全身立绘，T字站姿，纯浅灰背景，柔和棚拍，写实人像，8k高清" },
    }], skipped: [],
  }, null, 2), "utf8");
  const TARGET = { width: 768, height: 1024 };
  // 0.7.0：出图尺寸口径＝倍率(MP)。0.79MP × 比例锚(768×1024) → 换算回 768×1024（取 32 的倍数）。
  const putImg = await apiReq("PUT", "/api/settings", { image: { upscale: false, sizes: { character: { megapixels: 0.79, width: TARGET.width, height: TARGET.height } } } });
  check("③PUT 图片倍率+关放大成功", putImg.status === 200, `changed=${JSON.stringify(putImg.json?.changed)}`);
  const imgSettings = await loadSettings({ force: true });
  if (SUBMIT) {
    console.log(`[③] 开始真出图（image.sizes.character=${JSON.stringify(TARGET)}, upscale=false）……`);
    const imgOut = await runImage({ jobId: IMG_JOB, type: "character", name: "测试角色", settings: imgSettings });
    if (!imgOut.ok) {
      check("③真出图成功", false, `error=${imgOut.error}`);
    } else {
      const size = await pngSize(imgOut.path);
      console.log(`[③] 成图：${imgOut.file}  ${size.bytes} 字节  实测 ${size.width}×${size.height}  （设定 ${TARGET.width}×${TARGET.height}）`);
      console.log(`[③] 日志传入模板：width=${imgOut.width} height=${imgOut.height} upscale=${imgOut.upscale} outputNode=${imgOut.outputNode}`);
      console.log(`[③] ${imgOut.sizeNote}`);
      check("③真出图成功", true, `${size.bytes} 字节, 耗时 ${imgOut.elapsedMs}ms`);
      check("③成图实测像素尺寸 == 设置尺寸", size.width === TARGET.width && size.height === TARGET.height,
        `实测 ${size.width}×${size.height} vs 设定 ${TARGET.width}×${TARGET.height}`);
      check("③尺寸/放大开关真的传进模板（日志可查）",
        imgOut.width === TARGET.width && imgOut.height === TARGET.height && imgOut.upscale === false,
        `width=${imgOut.width} height=${imgOut.height} upscale=${imgOut.upscale}`);
    }
  } else {
    // **默认干跑（零提交）**：不真出图，改为构建计算图并读回真写进模板节点的值。
    const builtImg = buildImageWorkflow({ workflow: JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, "image_role_sheet.json"), "utf8")), type: "character", prompt: "（干跑占位提示词，不提交）", settings: imgSettings });
    console.log(`[③干跑] 构建读回：模板=${builtImg.spec.file} 尺寸节点 297/310=${builtImg.workflow["297"].inputs.value}×${builtImg.workflow["310"].inputs.value} 输出节点=${builtImg.outputNode} upscale=${builtImg.upscale}`);
    check("③尺寸/放大开关真的写进模板（构建读回，零提交）",
      builtImg.workflow["297"].inputs.value === TARGET.width && builtImg.workflow["310"].inputs.value === TARGET.height && builtImg.upscale === false,
      `297=${builtImg.workflow["297"].inputs.value} 310=${builtImg.workflow["310"].inputs.value} upscale=${builtImg.upscale}`);
    check("③默认干跑未提交 ComfyUI", true, "（加 --submit 才真出图）");
  }

  // ── ④ 时长 / fps：贴出片时真正写进模板的值 ──
  const videoSettings = await loadSettings({ force: true });
  const tpl = JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, "minimax_h3_hybrid.json"), "utf8"));
  const wfChain = buildVideoWorkflow({ workflow: JSON.parse(JSON.stringify(tpl)), prompt: "p", durationSeconds: 13, refUploads: [], prevVideo: "prev.mp4", jobId: IMG_JOB, segmentIndex: 2, settings: videoSettings });
  const wfFirst = buildVideoWorkflow({ workflow: JSON.parse(JSON.stringify(tpl)), prompt: "p", durationSeconds: null, refUploads: [], prevVideo: "", jobId: IMG_JOB, segmentIndex: 1, settings: videoSettings });
  const fps = resolveFps(videoSettings);
  console.log(`[④] 设置 generation.fps=${videoSettings.generation.fps}  generation.defaultDuration=${videoSettings.generation.defaultDuration}`);
  console.log(`[④] 有接续段(seg2,estSeconds=13)：模板 143(时长)=${wfChain["143"].inputs.value}  150(帧数公式)=${wfChain["150"].inputs.expression}`);
  console.log(`[④]                              72.fps=${wfChain["72"].inputs.fps}  970.force_rate=${wfChain["970"].inputs.force_rate}  48.frame_rate=${wfChain["48"].inputs.frame_rate}`);
  console.log(`[④] 首段(seg1,estSeconds=空)：模板 143(时长)=${wfFirst["143"].inputs.value}（回退到默认时长）  48.frame_rate=${wfFirst["48"].inputs.frame_rate}  72/970 已摘除=${!wfFirst["72"] && !wfFirst["970"]}`);
  console.log(`[④] fps 说明：${FPS_NOTE}`);
  check("④时长：分段给了 estSeconds 就用分段的", wfChain["143"].inputs.value === 13, `143=${wfChain["143"].inputs.value}`);
  check("④时长：分段没给才回退默认时长", wfFirst["143"].inputs.value === videoSettings.generation.defaultDuration,
    `143=${wfFirst["143"].inputs.value}（默认 ${videoSettings.generation.defaultDuration}）`);
  check("④时长优先级函数：有分段值优先、无则默认",
    resolveDurationSeconds(13, videoSettings) === 13 && resolveDurationSeconds(null, videoSettings) === videoSettings.generation.defaultDuration,
    `f(13)=${resolveDurationSeconds(13, videoSettings)} f(null)=${resolveDurationSeconds(null, videoSettings)}`);
  check("④fps 真写进模板（150/72/48/970 一致）",
    wfChain["150"].inputs.expression.includes(`* ${fps}`) && wfChain["72"].inputs.fps === fps && wfChain["970"].inputs.force_rate === fps && wfChain["48"].inputs.frame_rate === fps,
    `fps=${fps}`);

  // ── ④b 固定随机种子（可选）→ 真写进种子节点 ──
  const putSeed = await apiReq("PUT", "/api/settings", { other: { seed: 123456 } });
  const seedSettings = await loadSettings({ force: true });
  const wfSeed = buildVideoWorkflow({ workflow: JSON.parse(JSON.stringify(tpl)), prompt: "p", durationSeconds: 13, refUploads: [], prevVideo: "", jobId: IMG_JOB, segmentIndex: 1, settings: seedSettings });
  console.log(`[④b] 设置 other.seed=123456 → 出片种子节点 19.noise_seed=${wfSeed["19"].inputs.noise_seed}`);
  check("④b固定种子真写进模板种子节点", putSeed.status === 200 && resolveSeed(seedSettings) === 123456 && wfSeed["19"].inputs.noise_seed === 123456,
    `19.noise_seed=${wfSeed["19"].inputs.noise_seed}`);
  check("④b空种子＝随机", resolveSeed({ other: { seed: null } }) === null, `resolveSeed(null)=${resolveSeed({ other: { seed: null } })}`);
} finally {
  if (mock) mock.srv.close();
  child.kill();
  // 异常路径也还原用户设置（安全红线）。
  await restoreUserSettings().catch((error) => { restoreOk = false; console.error("[收尾] 还原用户设置失败：", error); });
}

check("⑨跑完本脚本后，用户设置逐字节不变（sha 一致）", restoreOk, `sha(before)=${userSettingsBefore ? sha(userSettingsBefore) : "(无)"} sha(after)=${restored ? sha(await fs.readFile(V2_SETTINGS_FILE)) : "?"}`);

const failed = results.filter((r) => !r.ok);
console.log(`\n=== 设置真跑验证：${results.length - failed.length}/${results.length} 通过 ===`);
console.log(`设置文件：${V2_SETTINGS_FILE}`);
console.log(`迁移来源：${settingsMeta(restored).migratedFrom}（迁移项 ${settingsMeta(restored).migratedKeyCount} 个）`);
console.log(`当前设置项（来源）：${JSON.stringify(settingsSources(restored))}`);
process.exit(failed.length ? 1 : 0);
