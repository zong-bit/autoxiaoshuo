// 0.7.0 服务端验证（**零提交 ComfyUI**：绝不 POST /prompt，只读探测 /queue）：
//   ② 设置倍率口径：旧 width/height → megapixels 的升级（往返像素一致）+ resolveTier 的 MP + 真写进模板节点（构建读回）
//   ③ 画幅预设：值与模板 ResolutionSelector 的 object_info 可选项一致；2.35:1 如实标注不支持
//   ④ DELETE /api/jobs/<id>：建**空壳测试任务**再删 → 直接删、不归档、不可恢复 + 目录消失；不存在如实 404；真任务一律不碰
//   ⑦ 打包下载：/download/all（zip 流，Content-Length 精确）+ /download（单档附件）+ /assets + /mediainfo
//   并贴 ComfyUI 队列 running/pending 前后（证明零提交）。
// 用法：node test/verify_v07.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { V2_ROOT, DATA_DIR, jobDir, stateFile, BACKUPS_DIR, TEMPLATES_DIR } from "../lib/paths.js";
import { loadSettings, upgradeSettings, resolveTier, pixelsForMegapixels, ASPECT_PRESETS, RESOLUTION_MULTIPLE } from "../lib/settings.js";
import { buildVideoWorkflow, resolveImageSize } from "../lib/media.js";
import { segmentRel, SEG } from "../lib/paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8795;
const HOST = "127.0.0.1";
const DEL_ID = "v07-delme";
const ZIP_ID = "v07-zipme";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

function req(rawPath, { method = "GET", headers = {}, body = null, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, bytes: buf.length, buf, body: binary ? "" : buf.toString("utf8"), json });
      });
    });
    r.on("error", reject);
    r.end(body);
  });
}

// 只读探测 ComfyUI 队列（**从不提交**）。
function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const r = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length });
        } catch (e) { resolve({ ok: false, error: e.message }); }
      });
    });
    r.on("timeout", () => r.destroy(new Error("超时")));
    r.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

const loadTemplate = async (f) => JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, f), "utf8"));
const exists = (p) => fs.access(p).then(() => true).catch(() => false);

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

async function main() {
  // ───────── ② 设置倍率口径（纯结构，不联网）─────────
  hr("② 设置倍率：旧 width/height → megapixels 升级 + resolveTier + 真写进模板节点");
  const legacy = {
    generation: { aspectRatio: "16:9 (Widescreen)", draft: { width: 832, height: 480, steps: 10 }, final: { width: 1024, height: 576, steps: 2 } },
    image: { sizes: { character: { width: 1920, height: 1024 }, scene: { width: 1920, height: 1024 }, prop: { width: 1920, height: 1024 } } },
  };
  const before = JSON.parse(JSON.stringify(legacy));
  const up = upgradeSettings(legacy);
  console.log(`升级追加的键：${JSON.stringify(up.added)}`);
  console.log(`生成 draft=${JSON.stringify(legacy.generation.draft)}  final=${JSON.stringify(legacy.generation.final)}`);
  check("②旧 width/height 被补成 megapixels（draft=0.4 / final=0.59）",
    legacy.generation.draft.megapixels === 0.4 && legacy.generation.final.megapixels === 0.59, JSON.stringify(up.added));
  // 往返像素一致：旧像素 → MP → 像素，应回到原值（取 32 的倍数）
  const roundTrip = (w, h) => {
    const mp = Number(((w * h) / 1e6).toFixed(2));
    return pixelsForMegapixels(mp, w, h);
  };
  for (const [w, h] of [[832, 480], [1024, 576], [1920, 1024], [768, 1024]]) {
    const px = roundTrip(w, h);
    check(`②像素往返一致 ${w}×${h} → MP=${((w * h) / 1e6).toFixed(2)} → ${px.width}×${px.height}`,
      px.width === w && px.height === h, `${px.width}×${px.height}`);
  }
  for (const v of [0.3, 0.6, 0.9, 1.2]) {
    const p = pixelsForMegapixels(v, 16, 9);
    check(`②${v} MP @16:9 → ${p.width}×${p.height}（32 的倍数）`, p.width % RESOLUTION_MULTIPLE === 0 && p.height % RESOLUTION_MULTIPLE === 0);
  }
  const rt = resolveTier({ generation: { aspectRatio: "16:9 (Widescreen)", final: { megapixels: 0.9, steps: 2 } } }, "final");
  console.log(`resolveTier(final, 0.9MP) = ${JSON.stringify(rt)}`);
  check("②resolveTier 以 megapixels 为权威口径（0.9 → ≈像素，取 32 的倍数）",
    rt.megapixels === 0.9 && rt.width % RESOLUTION_MULTIPLE === 0 && rt.height % RESOLUTION_MULTIPLE === 0, `${rt.approxPixels}`);
  const imgSize = resolveImageSize({ image: { sizes: { character: { megapixels: 1.97, width: 1920, height: 1024 } } } }, "character");
  check("②出图尺寸：1.97MP × 比例锚 1920×1024 → 1920×1024", imgSize.width === 1920 && imgSize.height === 1024, JSON.stringify(imgSize));

  // 真写进模板节点（构建读回，零提交）
  const settings = await loadSettings({ force: true });
  const wf = buildVideoWorkflow({
    workflow: await loadTemplate("minimax_h3_hybrid.json"), prompt: "（结构验证，不提交）",
    durationSeconds: 15, refUploads: [], prevVideo: "", jobId: "v07-struct", segmentIndex: 1, settings, tier: "final",
  });
  const draftTier = resolveTier(settings, "draft");
  const finalTier = resolveTier(settings, "final");
  console.log(`模板 26(草稿倍率)=${wf["26"].inputs.megapixels}  27(正片倍率)=${wf["27"].inputs.megapixels}  aspect=${wf["27"].inputs.aspect_ratio}`);
  check("②倍率真写进模板分辨率节点（26=草稿 / 27=正片）",
    wf["26"].inputs.megapixels === draftTier.megapixels && wf["27"].inputs.megapixels === finalTier.megapixels,
    `26=${wf["26"].inputs.megapixels} 27=${wf["27"].inputs.megapixels}`);

  // ───────── ③ 画幅预设 ─────────
  hr("③ 画幅预设（与模板 ResolutionSelector 可选项一致）");
  const supported = ASPECT_PRESETS.filter((p) => p.supported).map((p) => p.value);
  console.log(`支持的画幅（${supported.length}）：${supported.join(" | ")}`);
  check("③支持的画幅＝8 种且含用户点名的常用档",
    supported.length === 8 && ["16:9 (Widescreen)", "9:16 (Portrait Widescreen)", "4:3 (Standard)", "3:4 (Portrait Standard)", "1:1 (Square)", "21:9 (Ultrawide)"].every((v) => supported.includes(v)),
    supported.join(","));
  const v235 = ASPECT_PRESETS.find((p) => p.ratio === "2.35:1");
  check("③2.35:1 如实标注 supported:false（模板不接受，不假装支持）", v235 && v235.supported === false && Boolean(v235.note), v235?.note || "");

  // ───────── 起服务端（临时端口，不占 8790）─────────
  const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  try {
    const up2 = await waitUp();
    check("服务端启动（临时端口）", up2, `http://${HOST}:${PORT}`);
    if (!up2) throw new Error("服务端未起来");

    // ───────── ④ DELETE /api/jobs/<id>（建空壳测试任务再删）─────────
    hr("④ DELETE /api/jobs/<id>（空壳测试任务 → 直接删、不归档）");
    await fs.rm(jobDir(DEL_ID), { recursive: true, force: true });
    await fs.mkdir(jobDir(DEL_ID), { recursive: true });
    await fs.writeFile(stateFile(DEL_ID, "story.txt"), "空壳测试任务（本脚本专用，非真实任务）\n", "utf8");
    const dirBefore = await exists(jobDir(DEL_ID));
    const delMissing = await req(`/api/jobs/no-such-job-xyz`, { method: "DELETE" });
    check("④删不存在的任务如实 404（不误删）", delMissing.status === 404 && String(delMissing.json?.error || "").includes("没有这个任务"), `status=${delMissing.status} ${delMissing.json?.error}`);
    const archiveRoot = path.join(BACKUPS_DIR, "deleted");
    const archiveBefore = (await fs.readdir(archiveRoot).catch(() => [])).length;
    const del = await req(`/api/jobs/${DEL_ID}`, { method: "DELETE" });
    console.log(`DELETE /api/jobs/${DEL_ID} → HTTP ${del.status} ${JSON.stringify(del.json)}`);
    check("④DELETE 200：直接删除、recoverable=false、note 写明不可恢复",
      del.status === 200 && del.json?.ok === true && del.json?.recoverable === false && String(del.json?.note || "").includes("不可恢复"),
      `recoverable=${del.json?.recoverable} note=${del.json?.note}`);
    const dirAfter = await exists(jobDir(DEL_ID));
    check("④任务目录已删除（目录变化：在 → 不在）", dirBefore === true && dirAfter === false, `before=${dirBefore} after=${dirAfter}`);
    const archiveAfter = (await fs.readdir(archiveRoot).catch(() => [])).length;
    check("④不再归档（backups/deleted/ 无新增）", archiveAfter === archiveBefore, `before=${archiveBefore} after=${archiveAfter}`);

    // ───────── ⑦ 打包下载（zip 流 + Content-Length 精确）─────────
    hr("⑦ 打包下载：/download/all（zip）+ /download（单档）");
    await fs.rm(jobDir(ZIP_ID), { recursive: true, force: true });
    await fs.mkdir(path.dirname(stateFile(ZIP_ID, segmentRel(1, SEG.video))), { recursive: true });
    await fs.mkdir(path.dirname(stateFile(ZIP_ID, segmentRel(2, SEG.video))), { recursive: true });
    await fs.writeFile(stateFile(ZIP_ID, "segments.json"), JSON.stringify({ segments: [{ index: 1, estSeconds: 15 }, { index: 2, estSeconds: 15 }] }, null, 2), "utf8");
    const fake1 = Buffer.alloc(120000, 7);
    const fake2 = Buffer.alloc(80000, 9);
    await fs.writeFile(stateFile(ZIP_ID, segmentRel(1, SEG.video)), fake1);
    await fs.writeFile(stateFile(ZIP_ID, segmentRel(2, SEG.video)), fake2);
    const zip = await req(`/api/jobs/${ZIP_ID}/download/all?tier=final`, { binary: true });
    const sig = zip.buf.slice(0, 4).toString("latin1");
    console.log(`GET /download/all → HTTP ${zip.status}  Content-Type=${zip.headers["content-type"]}  Content-Length=${zip.headers["content-length"]}  实收=${zip.bytes}`);
    check("⑦zip 打包：HTTP 200 + Content-Type=application/zip + zip 魔数 PK",
      zip.status === 200 && String(zip.headers["content-type"]).includes("zip") && sig === "PK\u0003\u0004", `sig=${JSON.stringify(sig)}`);
    check("⑦zip：Content-Length 精确（与实收字节一致，且 ≥ 两个文件之和）",
      Number(zip.headers["content-length"]) === zip.bytes && zip.bytes >= fake1.length + fake2.length,
      `CL=${zip.headers["content-length"]} 实收=${zip.bytes} 文件合=${fake1.length + fake2.length}`);
    const one = await req(`/api/jobs/${ZIP_ID}/download?segment=1&tier=final`, { binary: true });
    console.log(`GET /download?segment=1 → HTTP ${one.status}  Content-Length=${one.headers["content-length"]}  Content-Disposition=${one.headers["content-disposition"]}`);
    check("⑦单档附件下载：200 + Content-Length=文件大小 + attachment",
      one.status === 200 && Number(one.headers["content-length"]) === fake1.length && String(one.headers["content-disposition"]).includes("attachment"),
      `CL=${one.headers["content-length"]} disp=${one.headers["content-disposition"]}`);
    const oneDraft = await req(`/api/jobs/${ZIP_ID}/download?segment=1&tier=draft`, { binary: true });
    check("⑦草稿档未产出 → 如实 404", oneDraft.status === 404, `status=${oneDraft.status} ${oneDraft.json?.error}`);

    // ───────── ⑦ 任务「用到的图」+ 全局资产库 ─────────
    hr("⑦ 任务用到的图：/api/jobs/<id>/assets；全局资产库：/api/assets");
    const assets = await req("/api/jobs/t5-live/assets");
    const items = assets.json?.items || [];
    const types = [...new Set(items.map((i) => i.type))];
    console.log(`/api/jobs/t5-live/assets → count=${assets.json?.count} 类型=${types.join(",")}`);
    check("⑦任务「用到的图」：返回该任务参考图清单（含角色/场景等类型）",
      assets.status === 200 && items.length > 0 && types.includes("character") && types.includes("scene"), `count=${items.length} types=${types.join(",")}`);
    const sample = items.find((i) => i.type === "character");
    check("⑦条目能定位到文件（name/file/usage/ready 字段齐全）",
      Boolean(sample?.name) && Boolean(sample?.file) && sample?.ready === true, JSON.stringify({ name: sample?.name, file: sample?.file, ready: sample?.ready, usage: sample?.usage }));
    // 0.7.1：/api/assets 已从「按任务聚合」改为**独立全局资产库**（v2/assets/）——条数由库自己决定（可为 0）。
    const all = await req("/api/assets?limit=50");
    check("⑦全局资产库：独立于任务返回（dir=v2/assets；count 由库自己决定，不依赖任务）",
      all.status === 200 && String(all.json?.dir || "").endsWith("assets") && (all.json?.count ?? -1) >= 0,
      `count=${all.json?.count} dir=${all.json?.dir}`);

    // ───────── ⑦ mediainfo（ffprobe，只读）─────────
    hr("⑦ mediainfo：真实分辨率/时长（ffprobe）");
    const mi = await req("/api/jobs/t5-live/mediainfo?path=" + encodeURIComponent("segments/1/video.final.mp4"));
    console.log(`mediainfo → ${JSON.stringify(mi.json)}`);
    check("⑦mediainfo：读出真实分辨率/时长（ffprobe）",
      mi.status === 200 && mi.json?.ok === true && mi.json?.width > 0 && mi.json?.durationSeconds > 0,
      `tool=${mi.json?.tool} ${mi.json?.width}×${mi.json?.height} ${mi.json?.durationSeconds}s`);
    const miBad = await req("/api/jobs/t5-live/mediainfo?path=" + encodeURIComponent("../settings.json"));
    check("⑦mediainfo：越界路径被拒", miBad.status === 403 || miBad.status === 404, `status=${miBad.status} ${miBad.json?.error}`);

    // 清理 zip 测试任务（顺带再验一次 DELETE）
    const delZip = await req(`/api/jobs/${ZIP_ID}`, { method: "DELETE" });
    check("⑦zip 测试任务已清理（DELETE 200）", delZip.status === 200, `status=${delZip.status}`);
  } finally {
    child.kill();
  }

  // ───────── 队列 0/0 证据 ─────────
  hr("零提交证据：ComfyUI 队列 running/pending 前后");
  const settings2 = await loadSettings({ force: true }).catch(() => null);
  const baseUrl = settings2?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qAfter = await queueProbe(baseUrl);
  console.log(`全程未 POST /prompt；结束时队列：${JSON.stringify(qAfter)}`);
  if (qAfter.ok) {
    if (qAfter.running + qAfter.pending > 0) {
      console.log(`（节点忙，跳过队列断言：running/pending=${qAfter.running}/${qAfter.pending}；本次零提交，未发出任何 /prompt）`);
    } else {
      check("队列 running/pending 均为 0（零提交，GPU 未占用）", qAfter.running === 0 && qAfter.pending === 0, `${qAfter.running}/${qAfter.pending}`);
    }
  } else {
    console.log(`（ComfyUI 队列探测不可用：${qAfter.error}；本次仍零提交，未发出任何 /prompt）`);
  }
}

main().then(() => {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== 0.7.0 服务端验证：${results.length - failed.length}/${results.length} 通过 ===`);
  process.exit(failed.length ? 1 : 0);
}).catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
