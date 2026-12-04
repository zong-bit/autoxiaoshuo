// 资产集（全局素材库）验证（**零提交 ComfyUI**：全程只 GET /queue 探测，绝不 POST /prompt）：
//   ① 上传真跑：临时生成 2 张纯色 PNG → POST /api/assets → 贴 assetId + GET /api/assets 列表（name/kind/note/尺寸）
//   ② 改名/改类型/改用途：PATCH /api/assets/<id> → 贴前后 meta
//   ③ 删除真跑：DELETE /api/assets/<id> → 贴 200（直接删、不归档、不可恢复）+ 目录已消失 + deleted-assets 无新增
//   ④ 新建任务选图：只调「挂载/拷贝接口」（attachLibraryAssetsToJob）把①的一张挂到测试任务（**不启动总控**）→ 贴 uploads/ 列表 + 来源 assetId
//   ⑤ 不隶属验证：删掉测试任务 → 断言素材库里的素材还在（贴前后条数）
//   ⑥ 与任务参考图区分：贴两个接口各自的返回片段（一个遍历 _assets/、一个来自任务目录）
//   ⑧ 零提交证据：ComfyUI 队列 running/pending 前后 0/0
// 用法：node test/verify_v071_assets.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { V2_ROOT, DATA_DIR, jobDir, stateFile, BACKUPS_DIR, ASSETS_DIR, OLD_DATA_DIR } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { attachLibraryAssetsToJob } from "../lib/assets.js";

const PORT = 8796;
const HOST = "127.0.0.1";
const TEST_JOB = "assets-attach-test"; // 只在 ④/⑤ 用的测试任务（不启动总控）

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const exists = (p) => fs.access(p).then(() => true).catch(() => false);

function req(rawPath, { method = "GET", headers = {}, body = null, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, bytes: buf.length, buf, json });
      });
    });
    r.on("error", reject);
    r.end(body);
  });
}

// 手搓 multipart（零依赖）：files:[{name,body}] + fields:{k:v}
function multipart(files, fields = {}) {
  const boundary = `----v071${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(f.body);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

// —— 临时生成纯色 PNG（真图片字节，可被解析出宽高）——
const CRC = (() => { const t = []; for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "latin1"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); }
function solidPng(w, h, rgb) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = 1 + w * 3;
  const raw = Buffer.alloc(h * row);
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

async function waitUp() {
  for (let i = 0; i < 60; i += 1) { try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ } await new Promise((res) => setTimeout(res, 200)); }
  return false;
}

async function main() {
  hr("准备：素材库目录 / 旧图库源（只读）");
  console.log(`ASSETS_DIR = ${ASSETS_DIR}（= v2/data/_assets，与任务目录平级）`);
  console.log(`旧图库源（只读） = ${path.join(OLD_DATA_DIR, "images.json")}  存在=${await exists(path.join(OLD_DATA_DIR, "images.json"))}`);
  try { console.log(`现有 _assets/：${JSON.stringify((await fs.readdir(ASSETS_DIR)).slice(0, 8))}（前 8 项）`); }
  catch { console.log("现有 _assets/：（目录还不存在）"); }

  // ⑧「前」：先探一次 ComfyUI 队列（零提交；全程只 GET /queue，绝不 POST /prompt）
  const settingsProbe = await loadSettings({ force: true }).catch(() => null);
  const comfyBase = settingsProbe?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qBefore = await queueProbe(comfyBase);
  console.log(`⑧ ComfyUI 队列【前】 ${comfyBase}：${JSON.stringify(qBefore)}`);

  const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT), V2_HOST: HOST }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  try {
    const up = await waitUp();
    check("服务端启动（临时端口 8796）", up, `http://${HOST}:${PORT}`);
    if (!up) throw new Error("服务端未起来");

    // ───────── ② 与任务解耦（建任何任务前，库就能读）─────────
    hr("② 与任务解耦：GET /api/assets 在任何任务参与之前");
    const lib0 = await req("/api/assets");
    console.log(`GET /api/assets → HTTP ${lib0.status} count=${lib0.json?.count} total=${lib0.json?.total} dir=${lib0.json?.dir}`);
    console.log(`  note: ${lib0.json?.note}`);
    check("②库接口独立于任务（dir=v2/data/_assets，内容由库自己决定、不依赖任何任务）",
      lib0.status === 200 && String(lib0.json?.dir || "").replace(/\\/g, "/").endsWith("data/_assets") && (lib0.json?.count ?? -1) >= 0,
      `count=${lib0.json?.count}`);

    // ───────── ① 上传 2 张 ─────────
    hr("① 上传真跑：生成 2 张纯色 PNG → POST /api/assets");
    const pngA = solidPng(64, 48, [200, 40, 40]);
    const pngB = solidPng(96, 32, [40, 80, 200]);
    const ids = [];
    const metas = [
      { name: "测试素材A", kind: "character", note: "素材库验证用：角色", body: pngA, fname: "solid-a.png" },
      { name: "测试素材B", kind: "scene", note: "素材库验证用：场景", body: pngB, fname: "solid-b.png" },
    ];
    for (const m of metas) {
      const mp = multipart([{ name: m.fname, body: m.body }], { name: m.name, kind: m.kind, note: m.note });
      const up = await req("/api/assets", { method: "POST", headers: { "Content-Type": `multipart/form-data; boundary=${mp.boundary}` }, body: mp.body });
      const a = (up.json?.added || [])[0];
      if (a) ids.push(a.id);
      console.log(`  ${m.fname}（${m.body.length} 字节，PNG ${m.body.readUInt32BE(16)}×${m.body.readUInt32BE(20)}）→ HTTP ${up.status} added=${JSON.stringify(a ? { id: a.id, name: a.name, kind: a.kind, kindLabel: a.kindLabel, note: a.note, width: a.width, height: a.height, bytes: a.bytes, ready: a.ready } : null)}`);
    }
    check("①上传 2 张：入库 2 条（宽高真读出、bytes 真大小）", ids.length === 2, `ids=${JSON.stringify(ids)}`);

    if (ids[0]) {
      const metaText = await fs.readFile(path.join(ASSETS_DIR, ids[0], "meta.json"), "utf8");
      console.log(`落盘 meta.json（${ids[0]}/meta.json）：\n${metaText}`);
      check("①真落盘：每张一个目录（原图 + meta.json）", await exists(path.join(ASSETS_DIR, ids[0], "meta.json")) && await exists(path.join(ASSETS_DIR, ids[0], "solid-a.png")), ids[0]);
    }

    const lib1 = await req("/api/assets");
    console.log(`GET /api/assets → count=${lib1.json?.count} total=${lib1.json?.total}`);
    for (const a of lib1.json?.items || []) {
      console.log(`  · ${a.id}  name=${a.name}  kind=${a.kind}(${a.kindLabel})  note=${a.note}  ${a.width}×${a.height}  bytes=${a.bytes}  ready=${a.ready}  createdAt=${a.createdAt}  usedBy=${JSON.stringify(a.usedBy)}`);
    }
    check("①GET /api/assets 返回全部条目（含 name/kind/note/尺寸/大小/时间）",
      (lib1.json?.items || []).some((a) => a.id === ids[0] && a.width === 64 && a.height === 48 && a.bytes === pngA.length),
      `count=${lib1.json?.count}`);

    const f0 = await req(`/api/assets/${encodeURIComponent(ids[0])}/file`, { binary: true });
    console.log(`GET /api/assets/${ids[0]}/file → HTTP ${f0.status} Content-Type=${f0.headers["content-type"]} Content-Length=${f0.headers["content-length"]} 实收=${f0.bytes}`);
    check("①原图流可读（HTTP 200 + image/png + 字节一致）",
      f0.status === 200 && String(f0.headers["content-type"]).startsWith("image/") && f0.bytes === Number(f0.headers["content-length"]),
      `bytes=${f0.bytes}`);

    // ───────── ② 改名 / 改类型 / 改用途 ─────────
    hr("② 改名/改类型/改用途：PATCH /api/assets/<id>");
    const before = (lib1.json?.items || []).find((a) => a.id === ids[1]);
    console.log(`PATCH 前： name=${before?.name} kind=${before?.kind}(${before?.kindLabel}) note=${before?.note}`);
    const patchBody = Buffer.from(JSON.stringify({ name: "测试素材B-改名", kind: "transition", note: "改后的用途备注：转场用" }), "utf8");
    const patched = await req(`/api/assets/${encodeURIComponent(ids[1])}`, { method: "PATCH", headers: { "Content-Type": "application/json", "Content-Length": patchBody.length }, body: patchBody });
    const after = patched.json?.asset;
    console.log(`PATCH → HTTP ${patched.status} changed=${JSON.stringify(patched.json?.changed)}`);
    console.log(`PATCH 后： name=${after?.name} kind=${after?.kind}(${after?.kindLabel}) note=${after?.note} updatedAt=${after?.updatedAt}`);
    check("②PATCH 三字段真改（回传 changed 且返回体是新值）",
      patched.status === 200 && after?.name === "测试素材B-改名" && after?.kind === "transition" && after?.note === "改后的用途备注：转场用" && Boolean(after?.updatedAt),
      `name=${after?.name} kind=${after?.kind}`);
    const badPatch = Buffer.from(JSON.stringify({ kind: "not-a-kind" }), "utf8");
    const bad = await req(`/api/assets/${encodeURIComponent(ids[1])}`, { method: "PATCH", headers: { "Content-Type": "application/json", "Content-Length": badPatch.length }, body: badPatch });
    console.log(`PATCH 非法 kind → HTTP ${bad.status} error=${bad.json?.error}`);
    check("②PATCH 非法 kind 如实 400（不静默改成 other）", bad.status === 400 && Boolean(bad.json?.error), `status=${bad.status}`);

    // ───────── ③ 删除 ─────────
    hr("③ 删除真跑：DELETE /api/assets/<id> → 直接删、不归档、目录消失");
    const dirBefore = await exists(path.join(ASSETS_DIR, ids[1]));
    const archiveAbs = path.join(BACKUPS_DIR, "deleted-assets");
    const archiveBefore = (await fs.readdir(archiveAbs).catch(() => [])).length;
    const delOne = await req(`/api/assets/${encodeURIComponent(ids[1])}`, { method: "DELETE" });
    const dirAfter = await exists(path.join(ASSETS_DIR, ids[1]));
    console.log(`DELETE /api/assets/${ids[1]} → HTTP ${delOne.status} recoverable=${delOne.json?.recoverable} note=${delOne.json?.note}`);
    console.log(`素材目录 删除前=${dirBefore} 删除后=${dirAfter}`);
    const archiveAfter = (await fs.readdir(archiveAbs).catch(() => [])).length;
    check("③DELETE 200：直接删除、recoverable=false、素材目录消失、deleted-assets 无新增",
      delOne.status === 200 && dirBefore === true && dirAfter === false
        && delOne.json?.recoverable === false && String(delOne.json?.note || "").includes("不可恢复")
        && archiveAfter === archiveBefore,
      `recoverable=${delOne.json?.recoverable} before=${dirBefore} after=${dirAfter} archBefore=${archiveBefore} archAfter=${archiveAfter}`);
    const delMissing = await req("/api/assets/asset-nope-xyz", { method: "DELETE" });
    console.log(`DELETE /api/assets/asset-nope-xyz → HTTP ${delMissing.status} error=${delMissing.json?.error}`);
    check("③删不存在的素材 → 如实 404", delMissing.status === 404 && Boolean(delMissing.json?.error), `status=${delMissing.status}`);

    // ───────── ④ 新建任务选图（只调挂载/拷贝接口，不启动总控）─────────
    hr("④ 新建任务选图：只调 attachLibraryAssetsToJob（**不启动总控 / 不 POST /api/jobs**）");
    await fs.rm(jobDir(TEST_JOB), { recursive: true, force: true });
    await fs.mkdir(jobDir(TEST_JOB), { recursive: true });
    await fs.writeFile(stateFile(TEST_JOB, "story.txt"), "素材挂载测试任务（不跑总控）\n", "utf8");
    const attached = await attachLibraryAssetsToJob(TEST_JOB, [ids[0], "asset-does-not-exist"]);
    console.log(`attachLibraryAssetsToJob("${TEST_JOB}", ["${ids[0]}","asset-does-not-exist"]) → refs=${JSON.stringify(attached.refs)} missing=${JSON.stringify(attached.missing)}`);
    const uploadsDir = path.join(jobDir(TEST_JOB), "uploads");
    const upNames = await fs.readdir(uploadsDir).catch(() => []);
    console.log(`任务 uploads/ 内容：${JSON.stringify(upNames)}`);
    const refsText = await fs.readFile(path.join(uploadsDir, "_library-refs.json"), "utf8").catch(() => "");
    console.log(`uploads/_library-refs.json：\n${refsText}`);
    check("④挂载真跑：uploads/ 出现该文件 + 引用记录记下来源 assetId",
      upNames.some((n) => /\.png$/i.test(n)) && (attached.refs[0]?.assetId === ids[0]) && (attached.missing || []).includes("asset-does-not-exist"),
      `refs=${attached.refs.length} files=${upNames.join(",")}`);

    // ───────── ⑥ 与任务参考图区分（贴两接口片段）─────────
    hr("⑥ 与「任务参考图」区分：两个接口各自的返回片段");
    const jobAssets = await req(`/api/jobs/${TEST_JOB}/assets`);
    const jaItems = jobAssets.json?.items || [];
    console.log(`GET /api/jobs/${TEST_JOB}/assets → HTTP ${jobAssets.status} count=${jobAssets.json?.count} kind=${jobAssets.json?.kind} isAssetLibrary=${jobAssets.json?.isAssetLibrary}`);
    console.log(`  条目片段：${JSON.stringify(jaItems.map((i) => ({ type: i.type, name: i.name, file: i.file, jobId: i.jobId, usage: i.usage })), null, 2)}`);
    console.log(`  conceptNote: ${jobAssets.json?.conceptNote}`);
    const libNow = await req("/api/assets");
    const oneItem = (libNow.json?.items || []).find((a) => a.id === ids[0]);
    console.log(`GET /api/assets → count=${libNow.json?.count} dir=${libNow.json?.dir}`);
    console.log(`  素材条目片段：${JSON.stringify(oneItem ? { id: oneItem.id, name: oneItem.name, kind: oneItem.kind, note: oneItem.note, width: oneItem.width, height: oneItem.height, usedBy: oneItem.usedBy } : null, null, 2)}`);
    check("⑥两者语义分明：任务参考图条目都带 jobId；素材库条目不带 jobId、来自 _assets/",
      jaItems.length > 0 && jaItems.every((i) => i.jobId === TEST_JOB) && oneItem && !("jobId" in oneItem),
      `任务参考图 ${jaItems.length} 条 / 素材库 ${libNow.json?.count} 条`);

    // ───────── ⑤ 不隶属验证：删任务，素材还在 ─────────
    hr("⑤ 不隶属验证：删掉测试任务 → 素材库里的素材还在");
    const libBeforeDel = await req("/api/assets");
    const delJob = await req(`/api/jobs/${TEST_JOB}`, { method: "DELETE" });
    const jobGone = !(await exists(jobDir(TEST_JOB)));
    const libAfterDel = await req("/api/assets");
    console.log(`DELETE /api/jobs/${TEST_JOB} → HTTP ${delJob.status} note=${delJob.json?.note}`);
    console.log(`任务目录已消失=${jobGone}`);
    console.log(`素材库条数：删任务前=${libBeforeDel.json?.count} 删任务后=${libAfterDel.json?.count}`);
    console.log(`素材 ${ids[0]} 仍在=${(libAfterDel.json?.items || []).some((a) => a.id === ids[0])}  usedBy=${JSON.stringify((libAfterDel.json?.items || []).find((a) => a.id === ids[0])?.usedBy)}`);
    check("⑤删任务不影响素材库（前后条数一致、素材仍在、可复现）",
      libBeforeDel.json?.count === libAfterDel.json?.count && (libAfterDel.json?.items || []).some((a) => a.id === ids[0]),
      `${libBeforeDel.json?.count} → ${libAfterDel.json?.count}`);

    // 清理本次上传的素材 A（直接删除，不残留）
    hr("清理：删掉本次上传的素材 A");
    const delA = await req(`/api/assets/${encodeURIComponent(ids[0])}`, { method: "DELETE" });
    const libFinal = await req("/api/assets");
    console.log(`DELETE /api/assets/${ids[0]} → HTTP ${delA.status} note=${delA.json?.note}`);
    console.log(`清理后 GET /api/assets count=${libFinal.json?.count}（全部为旧图库导入的初值）`);
  } finally {
    child.kill();
  }

  // ───────── ⑧ 零提交证据 ─────────
  hr("⑧ 零提交证据：ComfyUI 队列 running/pending（前 / 后）");
  const settings = await loadSettings({ force: true }).catch(() => null);
  const baseUrl = settings?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const q = await queueProbe(baseUrl);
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

  console.log(`\n=== 资产集验证：${results.filter((r) => r.ok).length}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
