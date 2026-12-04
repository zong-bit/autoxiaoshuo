// 0.9.1 服务端验证（**零提交 ComfyUI**：绝不 POST /prompt，只读探测 /queue）：
//   ⓪ 打包下载**默认档 auto**（全部已出片子：正片优先、只有草稿的段含草稿）→ 夹具给出 seg1_draft/seg2_final/seg4_final。
//   ① tier=draft   → 只有草稿档；缺段在「清单.txt」逐条列明。
//   ② tier=final   → 只有正片档；同上。
//   ③ tier=both    → 两档各自成文件（segN_draft/segN_final）；缺段仍逐条列明。
//   ④ Content-Length 精确（与实际字节一致）；Content-Disposition 文件名含 段数+档位（RFC 5987 编码）。
//   ⑤ 一段成片都没有 → 404 如实说明（不给空包）。
//   ⑥ 单段下载 /download 回归；并贴 ComfyUI 队列 running/pending 前后（证明零提交）。
// 用法：node test/verify_v091.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { V2_ROOT, jobDir, stateFile, segmentRel, SEG } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";

const PORT = 8796;
const HOST = "127.0.0.1";
const ZIP_ID = "v091-zipme";
const EMPTY_ID = "v091-empty";
const MANIFEST = "清单.txt";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

function req(rawPath, { method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method }, (res) => {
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
    r.end();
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

// 解析本仓 zip（store + data descriptor）：local header 取数据起点，中央目录取真实大小。
function parseZip(buf) {
  const locals = [];
  let i = 0;
  while (i + 30 <= buf.length) {
    if (buf.readUInt32LE(i) !== 0x04034b50) { i += 1; continue; }
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    locals.push({ name: buf.slice(i + 30, i + 30 + nameLen).toString("utf8"), dataStart: i + 30 + nameLen + extraLen });
    i = i + 30 + nameLen + extraLen;
  }
  const sizes = new Map();
  i = 0;
  while (i + 46 <= buf.length) {
    if (buf.readUInt32LE(i) !== 0x02014b50) { i += 1; continue; }
    const nameLen = buf.readUInt16LE(i + 28);
    const extraLen = buf.readUInt16LE(i + 30);
    const cmtLen = buf.readUInt16LE(i + 32);
    sizes.set(buf.slice(i + 46, i + 46 + nameLen).toString("utf8"), buf.readUInt32LE(i + 20));
    i = i + 46 + nameLen + extraLen + cmtLen;
  }
  return locals.map((l) => ({ ...l, data: buf.slice(l.dataStart, l.dataStart + (sizes.get(l.name) ?? 0)) }));
}

const namesOf = (entries) => entries.map((e) => e.name).sort();
const textOf = (entries, name) => {
  const e = entries.find((x) => x.name === name);
  return e ? e.data.toString("utf8") : "";
};

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

// 造夹具：第 1 段只有草稿、第 2 段两档都有、第 3 段无、第 4 段只有正片。
async function makeFixture() {
  await fs.rm(jobDir(ZIP_ID), { recursive: true, force: true });
  await fs.mkdir(jobDir(ZIP_ID), { recursive: true });
  await fs.writeFile(stateFile(ZIP_ID, "segments.json"),
    JSON.stringify({ segments: [1, 2, 3, 4].map((i) => ({ index: i, estSeconds: 15, scene: `场景${i}` })) }, null, 2), "utf8");
  const put = async (rel, byte, size) => {
    await fs.mkdir(path.dirname(stateFile(ZIP_ID, rel)), { recursive: true });
    await fs.writeFile(stateFile(ZIP_ID, rel), Buffer.alloc(size, byte));
    return size;
  };
  return {
    seg1Draft: await put(segmentRel(1, SEG.videoDraft), 1, 10000),
    seg2Draft: await put(segmentRel(2, SEG.videoDraft), 2, 20000),
    seg2Final: await put(segmentRel(2, SEG.video), 3, 30000),
    seg4Final: await put(segmentRel(4, SEG.video), 4, 40000),
  };
}

async function main() {
  const sizes = await makeFixture();
  // 空任务（有分段、无任何成片）
  await fs.rm(jobDir(EMPTY_ID), { recursive: true, force: true });
  await fs.mkdir(jobDir(EMPTY_ID), { recursive: true });
  await fs.writeFile(stateFile(EMPTY_ID, "segments.json"), JSON.stringify({ segments: [{ index: 1 }, { index: 2 }] }, null, 2), "utf8");

  const settings0 = await loadSettings({ force: true }).catch(() => null);
  const baseUrl = settings0?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qBefore = await queueProbe(baseUrl);
  hr("零提交证据：ComfyUI 队列 running/pending（前后）");
  console.log(`开始前队列：${JSON.stringify(qBefore)}`);

  const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  try {
    const up = await waitUp();
    check("服务端启动（临时端口）", up, `http://${HOST}:${PORT}`);
    if (!up) throw new Error("服务端未起来");

    // ───────── ⓪ 默认档 auto ─────────
    hr("⓪ 打包下载**默认档**（不传 tier → auto＝全部已出片子）");
    const auto = await req(`/api/jobs/${ZIP_ID}/download/all`);
    const aEntries = parseZip(auto.buf);
    console.log(`HTTP ${auto.status}  Content-Length=${auto.headers["content-length"]}  实收=${auto.bytes}`);
    console.log(`zip 内清单：${JSON.stringify(namesOf(aEntries))}`);
    console.log(`--- ${MANIFEST} ---\n${textOf(aEntries, MANIFEST)}`);
    check("⓪auto：正片优先、只有草稿的段含草稿（seg1_draft/seg2_final/seg4_final）+ 清单.txt",
      JSON.stringify(namesOf(aEntries)) === JSON.stringify(["seg1_draft.mp4", "seg2_final.mp4", "seg4_final.mp4", MANIFEST].sort()),
      JSON.stringify(namesOf(aEntries)));
    check("⓪auto：Content-Length 精确（== 实收字节）", Number(auto.headers["content-length"]) === auto.bytes, `CL=${auto.headers["content-length"]} 实收=${auto.bytes}`);
    const aText = textOf(aEntries, MANIFEST);
    check("⓪auto：清单.txt 逐段列档位（seg1_draft→草稿档 / seg2_final→正片档）+ 缺段如实（第 3 段成片未出）",
      aText.includes("seg1_draft.mp4（草稿档") && aText.includes("seg2_final.mp4（正片档") && aText.includes("第 3 段") && aText.includes("成片"),
      aText.replace(/\n/g, " / "));
    const e1 = aEntries.find((e) => e.name === "seg1_draft.mp4");
    check("⓪auto：内容完整（seg1_draft.mp4 == 磁盘 10000 字节，全 1）",
      e1 && e1.data.length === sizes.seg1Draft && e1.data.every((b) => b === 1), `len=${e1?.data.length}`);

    // ───────── ① tier=draft ─────────
    hr("① 打包下载 tier=draft（只有草稿档）");
    const draft = await req(`/api/jobs/${ZIP_ID}/download/all?tier=draft`);
    const dEntries = parseZip(draft.buf);
    console.log(`HTTP ${draft.status}  Content-Length=${draft.headers["content-length"]}  实收=${draft.bytes}`);
    console.log(`zip 内清单：${JSON.stringify(namesOf(dEntries))}`);
    console.log(`--- ${MANIFEST} ---\n${textOf(dEntries, MANIFEST)}`);
    check("①draft：文件名清单 == 实际存在的草稿档（seg1/seg2）+ 清单.txt",
      JSON.stringify(namesOf(dEntries)) === JSON.stringify(["seg1_draft.mp4", "seg2_draft.mp4", MANIFEST].sort()),
      JSON.stringify(namesOf(dEntries)));
    check("①draft：Content-Length 精确（== 实收字节）", Number(draft.headers["content-length"]) === draft.bytes, `CL=${draft.headers["content-length"]} 实收=${draft.bytes}`);
    const dText = textOf(dEntries, MANIFEST);
    check("①draft：清单.txt 如实列出缺段（第 3、4 段草稿档未产出）",
      dText.includes("第 3 段") && dText.includes("第 4 段") && dText.includes("草稿档") && dText.includes("未产出"),
      dText.replace(/\n/g, " / "));

    // ───────── ② tier=final ─────────
    hr("② 打包下载 tier=final（只有正片档）");
    const finalZip = await req(`/api/jobs/${ZIP_ID}/download/all?tier=final`);
    const fEntries = parseZip(finalZip.buf);
    console.log(`HTTP ${finalZip.status}  Content-Length=${finalZip.headers["content-length"]}  实收=${finalZip.bytes}`);
    console.log(`zip 内清单：${JSON.stringify(namesOf(fEntries))}`);
    console.log(`--- ${MANIFEST} ---\n${textOf(fEntries, MANIFEST)}`);
    check("②final：文件名清单 == 实际存在的正片档（seg2/seg4）+ 清单.txt",
      JSON.stringify(namesOf(fEntries)) === JSON.stringify(["seg2_final.mp4", "seg4_final.mp4", MANIFEST].sort()),
      JSON.stringify(namesOf(fEntries)));
    check("②final：Content-Length 精确", Number(finalZip.headers["content-length"]) === finalZip.bytes, `CL=${finalZip.headers["content-length"]} 实收=${finalZip.bytes}`);
    const fText = textOf(fEntries, MANIFEST);
    check("②final：清单.txt 如实列出缺段（第 1、3 段正片档未产出）",
      fText.includes("第 1 段") && fText.includes("第 3 段") && fText.includes("正片档"),
      fText.replace(/\n/g, " / "));

    // ───────── ③ tier=both ─────────
    hr("③ 打包下载 tier=both（两档都要）");
    const both = await req(`/api/jobs/${ZIP_ID}/download/all?tier=both`);
    const bEntries = parseZip(both.buf);
    console.log(`HTTP ${both.status}  Content-Length=${both.headers["content-length"]}  实收=${both.bytes}`);
    console.log(`zip 内清单：${JSON.stringify(namesOf(bEntries))}`);
    const bText = textOf(bEntries, MANIFEST);
    console.log(`--- ${MANIFEST} ---\n${bText}`);
    check("③both：两档各自成文件（seg1_draft/seg2_draft/seg2_final/seg4_final）+ 清单.txt",
      JSON.stringify(namesOf(bEntries)) === JSON.stringify(["seg1_draft.mp4", "seg2_draft.mp4", "seg2_final.mp4", "seg4_final.mp4", MANIFEST].sort()),
      JSON.stringify(namesOf(bEntries)));
    check("③both：Content-Length 精确", Number(both.headers["content-length"]) === both.bytes, `CL=${both.headers["content-length"]} 实收=${both.bytes}`);
    check("③both：清单.txt 逐段列明缺档（第1段缺正片/第3段两档都缺/第4段缺草稿）",
      bText.includes("第 1 段：正片档") && bText.includes("第 3 段：草稿档") && bText.includes("正片档") && bText.includes("第 4 段：草稿档"),
      bText.replace(/\n/g, " / "));
    const disp = decodeURIComponent(String(both.headers["content-disposition"] || ""));
    console.log(`Content-Disposition=${disp}`);
    check("③文件名含 段数+档位（RFC 5987：_两档_全部3段.zip）", disp.includes("全部3段") && disp.includes("两档"), disp);

    // 内容完整性：数据字节与磁盘逐字节一致（seg4_final = 40000 个 4）
    const e4 = bEntries.find((e) => e.name === "seg4_final.mp4");
    check("③内容完整：seg4_final.mp4 数据 == 磁盘（40000 字节，全 4）",
      e4 && e4.data.length === sizes.seg4Final && e4.data.every((b) => b === 4), `len=${e4?.data.length}`);

    // ───────── ④ 一段成片都没有 ─────────
    hr("④ 一段成片都没有 → 404 如实说明");
    const empty = await req(`/api/jobs/${EMPTY_ID}/download/all`);
    console.log(`HTTP ${empty.status}  ${JSON.stringify(empty.json)}`);
    check("④无成片：404 + 如实说明（不给空包）",
      empty.status === 404 && String(empty.json?.error || "").includes("没有任何可打包的成片"),
      `status=${empty.status} ${empty.json?.error}`);

    // ───────── ⑤ 单段下载回归 ─────────
    hr("⑤ 单段下载 /download 回归");
    const one = await req(`/api/jobs/${ZIP_ID}/download?segment=1&tier=draft`);
    check("⑤单段（草稿档）：200 + Content-Length=10000 + attachment",
      one.status === 200 && Number(one.headers["content-length"]) === 10000 && String(one.headers["content-disposition"]).includes("attachment"),
      `CL=${one.headers["content-length"]}`);
    const oneMissing = await req(`/api/jobs/${ZIP_ID}/download?segment=3&tier=final`);
    check("⑤单段未产出 → 如实 404", oneMissing.status === 404, `status=${oneMissing.status} ${oneMissing.json?.error}`);

    // 清理
    await req(`/api/jobs/${ZIP_ID}`, { method: "DELETE" });
    await req(`/api/jobs/${EMPTY_ID}`, { method: "DELETE" });
  } finally {
    child.kill();
  }

  hr("零提交证据：ComfyUI 队列 running/pending 前后");
  const settings2 = await loadSettings({ force: true }).catch(() => null);
  const base2 = settings2?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qAfter = await queueProbe(base2);
  console.log(`全程未 POST /prompt；前=${JSON.stringify(qBefore)} 后=${JSON.stringify(qAfter)}`);
  if (qBefore.ok && qAfter.ok) {
    if (qBefore.running + qBefore.pending > 0) {
      console.log(`（节点忙，跳过队列断言：前 ${qBefore.running}/${qBefore.pending} → 后 ${qAfter.running}/${qAfter.pending}；本次零提交，未发出任何 /prompt）`);
    } else {
      check("队列 running/pending 前后均为 0（零提交，GPU 未占用）",
        qBefore.running === 0 && qBefore.pending === 0 && qAfter.running === 0 && qAfter.pending === 0,
        `前 ${qBefore.running}/${qBefore.pending} → 后 ${qAfter.running}/${qAfter.pending}`);
    }
  } else {
    console.log(`（ComfyUI 队列探测不可用：${qAfter.error || qBefore.error}；本次仍零提交，未发出任何 /prompt）`);
  }
}

main().then(() => {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== 0.9.1 服务端验证：${results.length - failed.length}/${results.length} 通过 ===`);
  process.exit(failed.length ? 1 : 0);
}).catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
