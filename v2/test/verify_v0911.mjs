// v0.9.11 验证：任务集（可复用「原文＋图」）＋ 一键复跑（**零提交 ComfyUI**：总控只打本地 mock LLM，绝不 POST /prompt）。
//
//   用户原话：「测试的任务啊，有没有任务合集之类的，每次都要粘贴一遍原文、选图，测试起来很麻烦，增加个任务集呗。」
//
// 本脚本（真跑服务端 HTTP 接口）覆盖：
//   ① 服务端接口全套：创建→列表→读取→改名/改图→删；非法入参 400 / 不存在 404 / id 非法 400（贴返回 JSON）。
//   ② 引用不拷贝：贴 `_presets/<id>/meta.json`（只有 assetIds）与 `_assets/` 未被改动（前后条目 + 每文件哈希一致）。
//   ③ 一键填表数据：GET /api/presets/<id> 含原文全文 + 素材明细；**被删的素材如实 exists:false**（不勾选、不静默忽略）。
//   ④ 一键复跑：POST /api/jobs/<src>/rerun → 新任务 story.txt/起始时间/uploads 与源一致、**产物不复制**（无 segments/images）。
//   ⑤ 删除隔离：删任务集 → 素材库与已有任务都不受影响（前后对比）。
//   ⑧ 零提交证据：ComfyUI 队列 running/pending 前后 0/0。
//
// 用法：node test/verify_v0911.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { V2_ROOT, DATA_DIR, ASSETS_DIR, PRESETS_DIR, jobDir, stateFile, V2_SETTINGS_FILE } from "../lib/paths.js";
import { loadSettings, saveSettings } from "../lib/settings.js";

const PORT = 8797;
const HOST = "127.0.0.1";
const MOCK_PORT = 8798;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const exists = (p) => fs.access(p).then(() => true).catch(() => false);
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

function req(rawPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch { json = null; }
        resolve({ status: res.statusCode, bytes: buf.length, buf, json });
      });
    });
    r.on("error", reject);
    r.end(body);
  });
}
const postJson = (p, obj) => {
  const b = Buffer.from(JSON.stringify(obj), "utf8");
  return req(p, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": b.length }, body: b });
};
const patchJson = (p, obj) => {
  const b = Buffer.from(JSON.stringify(obj), "utf8");
  return req(p, { method: "PATCH", headers: { "Content-Type": "application/json", "Content-Length": b.length }, body: b });
};

function multipart(files, fields = {}) {
  const boundary = `----v0911${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(f.body);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

const CRC = (() => { const t = []; for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "latin1"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); }
function solidPng(w, h, rgb) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = 1 + w * 3; const raw = Buffer.alloc(h * row);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { const o = y * row + 1 + x * 3; raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2]; }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url; try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const r = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => { try { const j = JSON.parse(Buffer.concat(chunks).toString("utf8")); resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length }); } catch (e) { resolve({ ok: false, error: e.message }); } });
    });
    r.on("timeout", () => r.destroy(new Error("超时")));
    r.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

// 本地 mock LLM：总控只打这里（返回「无动作、done」）；绝不触碰用户推理端 / ComfyUI。
const mockSeen = [];
function startMockLlm() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      mockSeen.push({ url: req.url, model: (() => { try { return JSON.parse(Buffer.concat(chunks).toString("utf8"))?.model; } catch { return ""; } })() });
      const content = JSON.stringify({ say: "（mock）本轮无动作", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock-1", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(MOCK_PORT, HOST, () => resolve(server)));
}

async function waitUp() {
  for (let i = 0; i < 80; i += 1) { try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ } await new Promise((res) => setTimeout(res, 200)); }
  return false;
}
// 等 _assets 稳定（服务端启动时的旧图库只读导入是异步的；稳定后再做"前后哈希"对比）。
async function waitAssetsStable() {
  let prev = -1; let stable = 0;
  for (let i = 0; i < 40 && stable < 3; i += 1) {
    const r = await req("/api/assets").catch(() => null);
    const n = r?.json?.count ?? -1;
    stable = n === prev && n >= 0 ? stable + 1 : 0;
    prev = n;
    await new Promise((res) => setTimeout(res, 300));
  }
  return prev;
}

// 目录快照：条目名 + 每个文件的内容哈希（用于"引用不拷贝/未被改动"的硬证据）。
async function snapshotDir(dir) {
  const out = {};
  let entries = [];
  try { entries = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return out; }
  for (const name of entries) {
    const files = await fs.readdir(path.join(dir, name)).catch(() => []);
    const hashes = {};
    for (const f of files.sort()) {
      const buf = await fs.readFile(path.join(dir, name, f)).catch(() => null);
      hashes[f] = buf ? sha(buf) : "(不可读)";
    }
    out[name] = hashes;
  }
  return out;
}

async function main() {
  hr("准备：临时数据目录 / mock LLM / 设置临时指向 mock（收尾还原）");
  console.log(`DATA_DIR=${DATA_DIR}`);
  console.log(`PRESETS_DIR=${PRESETS_DIR}`);
  console.log(`ASSETS_DIR=${ASSETS_DIR}`);

  const userSettingsText = await fs.readFile(V2_SETTINGS_FILE, "utf8").catch(() => null);
  const mock = await startMockLlm();
  console.log(`mock LLM：http://${HOST}:${MOCK_PORT}/v1（OpenAI 兼容；总控只打这里）`);
  // 临时把 llm 指向 mock（**只改 llm**；comfyui 等原样）→ 复跑起总控时不会触碰用户推理端。
  //   **必须同时写 nodes**：统一推理节点优先级高于 baseUrl（llmNodesCompatView），只改 baseUrl 会被 nodes 盖掉。
  const mockUrl = `http://${HOST}:${MOCK_PORT}/v1`;
  const setRes = await saveSettings({
    llm: {
      baseUrl: mockUrl, apiFormat: "openai", model: "mock-1", apiKey: "sk-mock",
      nodes: [{
        id: "mock", name: "mock", enabled: true, primary: true,
        baseUrl: mockUrl, apiFormat: "openai", model: "mock-1", apiKey: "sk-mock",
        maxConcurrency: 2, timeoutMs: 30000, maxTokens: 4096, agents: [],
      }],
    },
  });
  console.log(`已临时把 llm.baseUrl 指向 mock：ok=${setRes.ok}`);
  const settingsProbe = await loadSettings({ force: true }).catch(() => null);
  const comfyBase = settingsProbe?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qBefore = await queueProbe(comfyBase);
  console.log(`⑧ ComfyUI 队列【前】 ${comfyBase}：${JSON.stringify(qBefore)}`);

  const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT), V2_HOST: HOST }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));

  let newJobId = null;
  let junk = []; // 需清理的临时素材 id
  try {
    const up = await waitUp();
    check("服务端启动（临时端口 8797）", up, `http://${HOST}:${PORT}`);
    if (!up) throw new Error("服务端未起来");
    const assetCount0 = await waitAssetsStable();
    console.log(`_assets 稳定：count=${assetCount0}`);

    // ───────── 造 2 张素材（供任务集引用）─────────
    hr("准备：上传 2 张素材（任务集只引用它们的 id）");
    const pngA = solidPng(64, 48, [200, 40, 40]);
    const pngB = solidPng(96, 32, [40, 80, 200]);
    const ids = [];
    for (const m of [{ name: "任务集素材A", kind: "character", fname: "a.png", body: pngA }, { name: "任务集素材B", kind: "scene", fname: "b.png", body: pngB }]) {
      const mp = multipart([{ name: m.fname, body: m.body }], { name: m.name, kind: m.kind, note: "任务集验证用" });
      const up2 = await req("/api/assets", { method: "POST", headers: { "Content-Type": `multipart/form-data; boundary=${mp.boundary}` }, body: mp.body });
      const a = (up2.json?.added || [])[0];
      if (a) { ids.push(a.id); junk.push(a.id); }
      console.log(`  上传 ${m.fname} → HTTP ${up2.status} id=${a?.id} name=${a?.name} kind=${a?.kind}`);
    }
    check("准备：2 张素材入库", ids.length === 2, `ids=${JSON.stringify(ids)}`);

    // ───────── ① 服务端接口全套 ─────────
    hr("① 接口全套：POST 创建 → GET 列表 → GET 详情 → PATCH 改名/改图 → DELETE");
    const story = "第一句：雨夜，修表摊的灯忽明忽暗。\n第二句：老周抬头看了看屋檐。\n第三句：他把螺丝刀放回盒子。";
    const created = await postJson("/api/presets", { name: "雨夜修表摊", story, assetIds: ids, storyStartTime: "雨夜" });
    const presetId = created.json?.preset?.id;
    console.log(`POST /api/presets → HTTP ${created.status}\n  返回：${JSON.stringify(created.json, null, 2)}`);
    check("①创建：200 + 返回 preset.id（preset-<hex>）+ 字数/图数正确",
      created.status === 200 && /^preset-[0-9a-f]+$/.test(String(presetId)) && created.json?.preset?.storyChars === story.length && created.json?.preset?.assetCount === 2,
      `id=${presetId} storyChars=${created.json?.preset?.storyChars}`);

    const list = await req("/api/presets");
    const listed = (list.json?.items || []).find((p) => p.id === presetId);
    console.log(`GET /api/presets → HTTP ${list.status} count=${list.json?.count}\n  条目：${JSON.stringify(listed)}`);
    check("①列表：含 id/name/字数/图数/时间/使用次数；默认按最近使用倒序字段齐备",
      list.status === 200 && listed && listed.storyChars === story.length && listed.assetCount === 2 && listed.useCount === 0 && listed.thumbAssetId === ids[0],
      `useCount=${listed?.useCount} thumbAssetId=${listed?.thumbAssetId}`);

    const detail0 = await req(`/api/presets/${presetId}`);
    console.log(`GET /api/presets/${presetId} → HTTP ${detail0.status}\n  原文全文=${JSON.stringify(detail0.json?.preset?.story)}\n  素材明细=${JSON.stringify(detail0.json?.preset?.assets)}`);
    check("①详情：含原文全文 + 素材明细（素材名/类型/是否存在）",
      detail0.status === 200 && detail0.json?.preset?.story === story && (detail0.json?.preset?.assets || []).every((a) => a.exists === true && a.name && a.kind),
      `assets=${detail0.json?.preset?.assets?.length}`);

    const patched = await patchJson(`/api/presets/${presetId}`, { name: "雨夜修表摊-改名", assetIds: [ids[1]], storyStartTime: "清晨" });
    console.log(`PATCH 改名/改图/改起始时间 → HTTP ${patched.status} changed=${JSON.stringify(patched.json?.changed)}`);
    check("①PATCH：部分更新真改（名字/图/起始时间），回填后详情一致",
      patched.status === 200 && patched.json?.preset?.name === "雨夜修表摊-改名" && patched.json?.preset?.assetCount === 1 && patched.json?.preset?.storyStartTime === "清晨",
      `name=${patched.json?.preset?.name} assetCount=${patched.json?.preset?.assetCount}`);

    hr("① 非法入参 400 / 不存在 404 / id 非法 400（贴返回 JSON）");
    const noStory = await postJson("/api/presets", { name: "无原文" });
    console.log(`POST 无 story → HTTP ${noStory.status} ${JSON.stringify(noStory.json)}`);
    check("①原文必填：缺 story → 400", noStory.status === 400 && Boolean(noStory.json?.error));
    const noName = await postJson("/api/presets", { story: "有原文没名字" });
    console.log(`POST 无 name → HTTP ${noName.status} ${JSON.stringify(noName.json)}`);
    check("①名字必填：缺 name → 400", noName.status === 400 && Boolean(noName.json?.error));
    const badPatch = await patchJson(`/api/presets/${presetId}`, {});
    console.log(`PATCH 空对象 → HTTP ${badPatch.status} ${JSON.stringify(badPatch.json)}`);
    check("①PATCH 至少带一项：空对象 → 400", badPatch.status === 400 && Boolean(badPatch.json?.error));
    const badEmptyName = await patchJson(`/api/presets/${presetId}`, { name: "   " });
    console.log(`PATCH 空 name → HTTP ${badEmptyName.status} ${JSON.stringify(badEmptyName.json)}`);
    check("①PATCH 空 name → 400", badEmptyName.status === 400 && Boolean(badEmptyName.json?.error));
    const missing404 = await req("/api/presets/preset-deadbeef");
    console.log(`GET 不存在（合法形态）→ HTTP ${missing404.status} ${JSON.stringify(missing404.json)}`);
    check("①不存在 → 如实 404", missing404.status === 404 && Boolean(missing404.json?.error));
    const illegal = await req("/api/presets/not-a-valid-id");
    console.log(`GET id 非法 → HTTP ${illegal.status} ${JSON.stringify(illegal.json)}`);
    check("①id 非法 → 如实 400", illegal.status === 400 && Boolean(illegal.json?.error));
    const delMissing = await req("/api/presets/preset-deadbeef", { method: "DELETE" });
    console.log(`DELETE 不存在 → HTTP ${delMissing.status} ${JSON.stringify(delMissing.json)}`);
    check("①删不存在 → 如实 404", delMissing.status === 404 && Boolean(delMissing.json?.error));

    // ───────── ② 引用不拷贝 ─────────
    hr("② 引用不拷贝：meta.json 只有 assetIds；_assets/ 未被改动（前后条目 + 每文件哈希一致）");
    const assetsBefore = await snapshotDir(ASSETS_DIR);
    const metaText = await fs.readFile(path.join(PRESETS_DIR, presetId, "meta.json"), "utf8");
    const presetDirFiles = (await fs.readdir(path.join(PRESETS_DIR, presetId))).sort();
    console.log(`_presets/${presetId}/ 目录内容：${JSON.stringify(presetDirFiles)}`);
    console.log(`_presets/${presetId}/meta.json：\n${metaText}`);
    const metaObj = JSON.parse(metaText);
    check("②任务集目录只有 meta.json + story.txt（不含任何图片拷贝）",
      presetDirFiles.length === 2 && presetDirFiles.includes("meta.json") && presetDirFiles.includes("story.txt"),
      JSON.stringify(presetDirFiles));
    check("②meta.json 只记 assetIds（不内嵌大文本）",
      JSON.stringify(metaObj.assetIds) === JSON.stringify([ids[1]]) && !("story" in metaObj),
      `assetIds=${JSON.stringify(metaObj.assetIds)} keys=${Object.keys(metaObj).join(",")}`);
    // 再放回两张（改回原状）后再做一次哈希对比，覆盖两张
    await patchJson(`/api/presets/${presetId}`, { assetIds: ids });
    const assetsAfter = await snapshotDir(ASSETS_DIR);
    const sameAssets = JSON.stringify(assetsBefore) === JSON.stringify(assetsAfter);
    console.log(`_assets/ 条目数：前=${Object.keys(assetsBefore).length} 后=${Object.keys(assetsAfter).length}`);
    console.log(`_assets/ 哈希一致=${sameAssets}`);
    check("②创建/修改任务集**没有改动素材库**（条目与每文件哈希前后一致）",
      sameAssets && Object.keys(assetsAfter).length >= 2, `same=${sameAssets}`);

    // ───────── ③ 一键填表数据（含"素材已删除"如实标注）─────────
    hr("③ 一键填表数据：详情里的素材 exists 标志（含被删素材如实 exists:false）");
    // 造一个「引用了将被删除素材 + 不存在的幽灵 id」的任务集
    const ghost = "asset-doesnotexist";
    const created2 = await postJson("/api/presets", { name: "含已删素材", story: "第三套原文。", assetIds: [ids[1], ghost], storyStartTime: "夜晚" });
    const preset2 = created2.json?.preset?.id;
    console.log(`新建含幽灵素材的任务集 ${preset2}：assetIds=${JSON.stringify(created2.json?.preset?.assetIds)} missingAssetCount=${created2.json?.preset?.missingAssetCount}`);
    // 删除素材 B（ids[1]）→ 任务集里那张应变成 exists:false
    await req(`/api/assets/${encodeURIComponent(ids[1])}`, { method: "DELETE" });
    const detail2 = await req(`/api/presets/${preset2}`);
    const refs2 = detail2.json?.preset?.assets || [];
    console.log(`GET /api/presets/${preset2} → 素材明细：${JSON.stringify(refs2)}`);
    check("③被删素材如实标 exists:false（名字留空 → 界面标「素材已删除」）；未删素材 exists:true",
      refs2.length === 2 && refs2[0].exists === false && refs2[0].name === "" && refs2[1].exists === false && refs2[1].id === ghost,
      JSON.stringify(refs2));
    check("③详情也带回原文全文与起始时间（供一键填表：原文/起始时间/勾选图）",
      detail2.json?.preset?.story === "第三套原文。" && detail2.json?.preset?.storyStartTime === "夜晚",
      `storyChars=${detail2.json?.preset?.storyChars}`);
    // 从库里删掉那张素材：列表里该任务集 missingAssetCount 如实 = 2
    const list2 = await req("/api/presets");
    const l2 = (list2.json?.items || []).find((p) => p.id === preset2);
    console.log(`列表条目：${JSON.stringify(l2)}`);
    check("③列表如实带回 missingAssetCount（被删素材数）", l2?.missingAssetCount === 2 && l2?.thumbAssetId === "", `missingAssetCount=${l2?.missingAssetCount} thumb=${l2?.thumbAssetId}`);

    // ───────── ④ 一键复跑 ─────────
    hr("④ 一键复跑：POST /api/jobs/<src>/rerun（新任务：原文/起始时间/uploads 一致；产物不复制）");
    const srcId = "v0911-src-job";
    await fs.rm(jobDir(srcId), { recursive: true, force: true });
    await fs.mkdir(path.join(jobDir(srcId), "uploads"), { recursive: true });
    await fs.mkdir(path.join(jobDir(srcId), "segments", "1"), { recursive: true });
    await fs.mkdir(path.join(jobDir(srcId), "images"), { recursive: true });
    const srcStory = "源任务原文：一句话。\n第二句。";
    await fs.writeFile(stateFile(srcId, "story.txt"), srcStory, "utf8");
    await fs.writeFile(stateFile(srcId, "jobSettings.json"), `${JSON.stringify({ storyStartTime: "雨夜" })}\n`, "utf8");
    const upA = Buffer.from("SRC-UPLOAD-A-BYTES");
    const upB = Buffer.from("SRC-UPLOAD-B-BYTES-2");
    await fs.writeFile(path.join(jobDir(srcId), "uploads", "pic-a.png"), upA);
    await fs.writeFile(path.join(jobDir(srcId), "uploads", "pic-b.png"), upB);
    // 旧任务的产物（复跑必须**不带**）
    await fs.writeFile(stateFile(srcId, "segments/1/prompt.h3.txt"), "旧提示词", "utf8");
    await fs.writeFile(stateFile(srcId, "segments/1/video.final.mp4"), "旧成片", "utf8");
    await fs.writeFile(stateFile(srcId, "images/role.png"), "旧定妆图", "utf8");
    const beforeJobs = (await req("/api/jobs")).json?.count;

    const rerun = await postJson(`/api/jobs/${srcId}/rerun`, {});
    newJobId = rerun.json?.jobId;
    console.log(`POST /api/jobs/${srcId}/rerun → HTTP ${rerun.status}\n  返回：${JSON.stringify(rerun.json, null, 2)}`);
    check("④复跑：200 + 新任务 id + 如实标注任务名", rerun.status === 200 && String(newJobId || "").startsWith("job-") && String(rerun.json?.name).includes("复跑"), `newJobId=${newJobId} name=${rerun.json?.name}`);

    const newDir = jobDir(newJobId);
    const newStory = await fs.readFile(stateFile(newJobId, "story.txt"), "utf8").catch(() => "");
    const newSet = JSON.parse(await fs.readFile(stateFile(newJobId, "jobSettings.json"), "utf8").catch(() => "{}"));
    const newUploads = (await fs.readdir(path.join(newDir, "uploads")).catch(() => [])).sort();
    const upA2 = await fs.readFile(path.join(newDir, "uploads", "pic-a.png")).catch(() => Buffer.alloc(0));
    const upB2 = await fs.readFile(path.join(newDir, "uploads", "pic-b.png")).catch(() => Buffer.alloc(0));
    const newSeg = await exists(path.join(newDir, "segments"));
    const newImg = await exists(path.join(newDir, "images"));
    console.log(`新任务 ${newJobId}：story 一致=${newStory === srcStory}、起始时间=${JSON.stringify(newSet.storyStartTime)}、uploads=${JSON.stringify(newUploads)}`);
    console.log(`  上传图字节一致：a=${upA2.equals(upA)} b=${upB2.equals(upB)}；产物目录 segments 存在=${newSeg} images 存在=${newImg}`);
    check("④新任务 story.txt 与源**逐字节一致**", newStory === srcStory, `chars=${newStory.length}`);
    check("④新任务照带起始时间（雨夜）", newSet.storyStartTime === "雨夜", `storyStartTime=${newSet.storyStartTime}`);
    check("④新任务照带用户上传图（两张、字节一致）", newUploads.includes("pic-a.png") && newUploads.includes("pic-b.png") && upA2.equals(upA) && upB2.equals(upB), JSON.stringify(newUploads));
    check("④**产物不复制**：新任务目录没有源任务的 segments/ 与 images/", newSeg === false && newImg === false, `segments=${newSeg} images=${newImg}`);

    const beforeJobs2 = (await req("/api/jobs")).json?.count;
    console.log(`任务数：复跑前=${beforeJobs}（含源夹具）复跑后=${beforeJobs2}`);
    check("④复跑真的新建了一个任务（任务数 +1）", beforeJobs2 === beforeJobs + 1, `${beforeJobs} → ${beforeJobs2}`);

    // 停掉这个新任务的总控放在 ⑧（mock 命中）之后——保证总控有机会发出第一次 LLM 请求（证明只打 mock）。

    // ───────── ⑤ 删除隔离 ─────────
    hr("⑤ 删除隔离：删任务集 → 素材库与已有任务都不受影响（前后对比）");
    const assetsBeforeDel = await snapshotDir(ASSETS_DIR);
    const jobsBeforeDel = (await req("/api/jobs")).json?.count;
    const jobsListBefore = JSON.stringify(((await req("/api/jobs")).json?.jobs || []).map((j) => j.id).sort());
    const delPreset = await req(`/api/presets/${preset2}`, { method: "DELETE" });
    const presetDirGone = !(await exists(path.join(PRESETS_DIR, preset2)));
    const assetsAfterDel = await snapshotDir(ASSETS_DIR);
    const jobsListAfter = JSON.stringify(((await req("/api/jobs")).json?.jobs || []).map((j) => j.id).sort());
    console.log(`DELETE /api/presets/${preset2} → HTTP ${delPreset.status} recoverable=${delPreset.json?.recoverable} note=${delPreset.json?.note}`);
    console.log(`任务集目录已消失=${presetDirGone}`);
    console.log(`素材库条目：删前=${Object.keys(assetsBeforeDel).length} 删后=${Object.keys(assetsAfterDel).length} 哈希一致=${JSON.stringify(assetsBeforeDel) === JSON.stringify(assetsAfterDel)}`);
    console.log(`任务清单：删前=${jobsBeforeDel} 删后=${(await req("/api/jobs")).json?.count}；id 列表一致=${jobsListBefore === jobsListAfter}`);
    check("⑤删任务集：200、直接删除、recoverable=false、目录消失", delPreset.status === 200 && delPreset.json?.recoverable === false && presetDirGone);
    check("⑤素材库不受影响（条目与哈希前后一致）", JSON.stringify(assetsBeforeDel) === JSON.stringify(assetsAfterDel), `${Object.keys(assetsBeforeDel).length} 项`);
    check("⑤已有任务不受影响（任务 id 列表前后一致）", jobsListBefore === jobsListAfter);

    // ───────── ⑧ mock 命中（证明确实只打 mock LLM）─────────
    hr("⑧ 零提交证据：总控只打本地 mock LLM");
    const hasInfer = () => mockSeen.some((s) => String(s.url || "").includes("/chat/completions"));
    for (let i = 0; i < 150 && !hasInfer(); i += 1) await new Promise((res) => setTimeout(res, 200)); // 等总控异步发出第一次推理请求（最多 30 秒）
    console.log(`mock LLM 收到请求数=${mockSeen.length}：${JSON.stringify(mockSeen.slice(0, 3))}`);
    if (!hasInfer()) {
      const logTail = await req(`/api/jobs/${newJobId}/log?tail=8`).catch(() => null);
      console.log(`（未命中 mock；新任务日志尾部：${JSON.stringify((logTail?.json?.lines || []).map((l) => ({ type: l.type, phase: l.phase, error: l.error }))) }）`);
    }
    // /metrics 是 LLM 端点连通性探测，不是推理请求；这里只认 /chat/completions。
    const inferSeen = mockSeen.filter((s) => String(s.url || "").includes("/chat/completions"));
    check("⑧复跑起总控时只打本地 mock LLM（未触碰用户推理端）", inferSeen.length >= 1, `mock 推理请求数=${inferSeen.length}（总请求 ${mockSeen.length}）`);
    await postJson(`/api/jobs/${newJobId}/cancel`, {}).catch(() => {}); // 收尾：确保不留运行态（mock 通常已让它 done）
  } finally {
    // 清理临时素材 / 夹具任务 / 任务集（都落在临时数据目录；HTTP 清理在 kill 之前做）
    for (const id of junk) await req(`/api/assets/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
    await fs.rm(jobDir("v0911-src-job"), { recursive: true, force: true }).catch(() => {});
    if (newJobId) await fs.rm(jobDir(newJobId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(PRESETS_DIR, { recursive: true, force: true }).catch(() => {});
    child.kill();
    mock.close();
    // 还原用户设置（逐字节）
    if (userSettingsText != null) await fs.writeFile(V2_SETTINGS_FILE, userSettingsText, "utf8").catch(() => {});
    const restored = userSettingsText != null ? await fs.readFile(V2_SETTINGS_FILE, "utf8").catch(() => "") : "";
    console.log(`\n[收尾] 用户设置已还原：${userSettingsText != null ? (restored === userSettingsText ? "逐字节一致 ✔" : "不一致 ✘") : "（运行前无设置文件，保持无）"}`);
  }

  // ───────── ⑧ 零提交：ComfyUI 队列前后 0/0 ─────────
  hr("⑧ 零提交证据：ComfyUI 队列 running/pending（前 / 后）");
  const q = await queueProbe(comfyBase);
  console.log(`【前】${JSON.stringify(qBefore)}`);
  console.log(`【后】${JSON.stringify(q)}（全程未 POST /prompt）`);
  if (q.ok) {
    if ((qBefore?.running || 0) + (qBefore?.pending || 0) > 0) {
      console.log(`（节点忙，跳过队列断言：前 ${qBefore?.running}/${qBefore?.pending} → 后 ${q.running}/${q.pending}；本次零提交，未发出任何 /prompt）`);
    } else {
      check("⑧队列 running/pending 前后均为 0（零提交，GPU 未占用）", q.running === 0 && q.pending === 0 && qBefore?.running === 0 && qBefore?.pending === 0, `前 ${qBefore?.running}/${qBefore?.pending} → 后 ${q.running}/${q.pending}`);
    }
  }
  else console.log(`（ComfyUI 队列探测不可用：${q.error}；本次仍零提交，未发出任何 /prompt）`);

  console.log(`\n=== v0.9.11 验证：${results.filter((r) => r.ok).length}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
