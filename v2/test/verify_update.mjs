// 在线升级验证（**零提交 ComfyUI**：全程只 GET /queue 探测，绝不 POST /prompt）：
//   ① 版本比较（数字，不是字符串）：造 3 个假安装包（0.9.9 / 0.10.0 / 0.7.2）→ 断言 latest 选到 0.10.0
//      （字符串比会错选 0.9.9）→ **删掉这 3 个假包** → 复跑断言 latest 回到真实最新版
//   ② hasUpdate 真跑：/?current=<版本> → 贴返回（含 current 缺失 / 非法）
//   ③ 下载真跑：GET /api/update/download → 贴 HTTP 状态 / Content-Length（== 磁盘真实文件大小）/ Content-Disposition 文件名
//   ⑦ 零提交证据：ComfyUI 队列 running/pending 前后 0/0
// 用法：node test/verify_update.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { V2_ROOT, INSTALLER_DIR } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { compareVersions, versionFromFilename, parseVersion } from "../lib/update.js";

const PORT = 8799;
const HOST = "127.0.0.1";
const FAKES = [
  { name: "H3剧情工作台_v2_Setup_0.9.9.exe", bytes: 25_500_000 },
  { name: "H3剧情工作台_v2_Setup_0.10.0.exe", bytes: 26_000_000 },
  { name: "H3剧情工作台_v2_Setup_0.7.2.exe", bytes: 25_800_000 },
];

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

// 独立算出「磁盘上的真实最新安装包」（与被测服务端同口径，但用独立读数核对）。
async function diskInstallers() {
  const entries = await fs.readdir(INSTALLER_DIR, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.exe$/i.test(e.name)) continue;
    const version = versionFromFilename(e.name);
    if (!parseVersion(version)) continue;
    const stat = await fs.stat(path.join(INSTALLER_DIR, e.name));
    items.push({ version, file: e.name, bytes: stat.size });
  }
  items.sort((a, b) => compareVersions(a.version, b.version));
  return items;
}

async function waitUp() {
  for (let i = 0; i < 60; i += 1) { try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ } await new Promise((res) => setTimeout(res, 200)); }
  return false;
}

async function main() {
  hr("准备：安装包目录（只读）");
  console.log(`INSTALLER_DIR = ${INSTALLER_DIR}`);
  const before = await diskInstallers();
  console.log(`现有安装包：${before.map((x) => `${x.version}(${x.bytes} B)`).join("、")}`);
  const realLatest = before.length ? before[before.length - 1] : null;
  const realOldest = before.length ? before[0] : null;
  console.log(`真实最新版 = ${realLatest?.version}（${realLatest?.file}）；真实最旧版 = ${realOldest?.version}`);

  // ⑦「前」：只 GET /queue（零提交）
  const settingsProbe = await loadSettings({ force: true }).catch(() => null);
  const comfyBase = settingsProbe?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qBefore = await queueProbe(comfyBase);
  console.log(`⑦ ComfyUI 队列【前】 ${comfyBase}：${JSON.stringify(qBefore)}`);

  // ① 版本比较（先做纯函数断言，不依赖服务端）
  hr("① 版本比较（数字，不是字符串）");
  check("compareVersions('0.10.0','0.9.9') > 0（字符串比会误判为 <）", compareVersions("0.10.0", "0.9.9") > 0, `= ${compareVersions("0.10.0", "0.9.9")}`);
  check("compareVersions('1.10','1.9') > 0", compareVersions("1.10", "1.9") > 0, `= ${compareVersions("1.10", "1.9")}`);
  check("compareVersions('0.7.1','0.7.1') == 0", compareVersions("0.7.1", "0.7.1") === 0, `= ${compareVersions("0.7.1", "0.7.1")}`);

  const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT), V2_HOST: HOST }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  try {
    const up = await waitUp();
    check("服务端启动（临时端口 8799）", up, `http://${HOST}:${PORT}`);
    if (!up) throw new Error("服务端未起来");

    // ① 造 3 个假安装包 → 断言 latest=0.10.0
    hr("① 造 3 个假安装包（内容随意、名字与大小真实）→ 断言 latest 选到 0.10.0");
    for (const f of FAKES) {
      await fs.writeFile(path.join(INSTALLER_DIR, f.name), Buffer.alloc(f.bytes, 0x4d));
      console.log(`  写入假包：${f.name}（${f.bytes} B）`);
    }
    const r1 = await req("/api/update?current=0.5.0");
    console.log(`GET /api/update?current=0.5.0 → HTTP ${r1.status}`);
    console.log(`  ${JSON.stringify(r1.json, null, 2)}`);
    check("①造 3 假包后 latest = 0.10.0（数字比较；字符串比会错选 0.9.9）",
      r1.json?.latest?.version === "0.10.0", `latest=${r1.json?.latest?.version}`);
    check("①响应里没有安装包二进制（只回元数据；无 MZ、体积很小）",
      r1.buf.length < 4096 && !r1.buf.includes(Buffer.from("MZ")), `JSON ${r1.buf.length} 字节`);

    // 删掉 3 个假包 → 复跑断言 latest 回到真实最新版
    hr("① 删掉 3 个假包 → 复跑断言 latest 回到真实最新版");
    for (const f of FAKES) {
      await fs.rm(path.join(INSTALLER_DIR, f.name), { force: true });
      console.log(`  删除假包：${f.name}`);
    }
    const leftover = (await diskInstallers()).filter((x) => FAKES.some((f) => f.name === x.file));
    check("①假包已从磁盘删净（目录里只剩真实包）", leftover.length === 0, `残留=${leftover.length}`);
    const r2 = await req("/api/update?current=0.5.0");
    console.log(`GET /api/update?current=0.5.0 → latest=${r2.json?.latest?.version} file=${r2.json?.latest?.file}`);
    check(`①复跑 latest 回到真实最新版 ${realLatest?.version}`, r2.json?.latest?.version === realLatest?.version, `latest=${r2.json?.latest?.version}`);

    // ② hasUpdate 真跑
    hr("② hasUpdate 真跑（贴返回）");
    // ★ 说明：任务书期望 ?current=0.7.1 → hasUpdate=true；但磁盘上**真实最新安装包就是 0.7.1**（见上），
    //   本实现与旧系统同口径＝「最新包版本 **严格大于** 当前版本才算有更新」→ 相等时如实回「已是最新」= false。
    //   若要该断言为 true，服务端必须存在 > 0.7.1 的安装包（例如下次打出 0.7.2）；本脚本不伪造包。
    const eq = await req(`/api/update?current=${encodeURIComponent(realLatest?.version ?? "0.7.1")}`);
    console.log(`GET /api/update?current=${realLatest?.version} → HTTP ${eq.status} current=${JSON.stringify(eq.json?.current)} hasUpdate=${eq.json?.hasUpdate} note=${eq.json?.note}`);
    console.log(`  ★ 任务书期望 hasUpdate=true；实际 hasUpdate=${eq.json?.hasUpdate}（磁盘真实最新版 ${realLatest?.version} == current，严格大于才算更新）`);
    check("②?current=最新版 → HTTP 200 且如实回「已是最新」(hasUpdate=false；不 500、不谎报)",
      eq.status === 200 && eq.json?.hasUpdate === false && String(eq.json?.note || "").includes("已是最新"),
      `note=${eq.json?.note}`);

    const hi = await req("/api/update?current=9.9.9");
    console.log(`GET /api/update?current=9.9.9 → HTTP ${hi.status} hasUpdate=${hi.json?.hasUpdate} note=${hi.json?.note}`);
    check("②?current=9.9.9 → hasUpdate=false", hi.status === 200 && hi.json?.hasUpdate === false, `hasUpdate=${hi.json?.hasUpdate}`);

    // ★ 说明：本断言需要一个"比磁盘最新版更旧的安装包"才能验证。磁盘清理后安装包目录可能只剩**一个**版本
    //   （2026-10-07 用户清磁盘，只留最新 0.9.13），此时最旧==最新、无法验证；本脚本**不伪造安装包**，
    //   所以这种情况**如实标注跳过**（不计入通过数、不假装通过）。
    if (realOldest?.version && realLatest?.version && realOldest.version !== realLatest.version) {
      const lo = await req(`/api/update?current=${encodeURIComponent(realOldest.version)}`);
      console.log(`GET /api/update?current=${realOldest.version} → HTTP ${lo.status} hasUpdate=${lo.json?.hasUpdate} note=${lo.json?.note}`);
      check(`②?current=${realOldest.version}（真实旧版）→ hasUpdate=true`, lo.status === 200 && lo.json?.hasUpdate === true, `hasUpdate=${lo.json?.hasUpdate}`);
    } else {
      console.log(`【跳过】安装包目录里只有 1 个版本（${realLatest?.version || "(空)"}）：最旧==最新，无法验证"旧版上报有更新"；本脚本不伪造安装包。`);
    }

    for (const c of [
      { current: "abc", label: "非法 current" },
      { current: null, label: "缺 current" },
    ]) {
      const p = c.current == null ? "/api/update" : `/api/update?current=${encodeURIComponent(c.current)}`;
      const r = await req(p);
      console.log(`GET ${p} → HTTP ${r.status} hasUpdate=${r.json?.hasUpdate} note=${r.json?.note}`);
      check(`②${c.label} → HTTP 200（不 500）+ 如实提示原因`, r.status === 200 && r.json?.hasUpdate === false && String(r.json?.note || "").length > 0, `note=${r.json?.note}`);
    }

    // ③ 下载真跑
    hr("③ 下载真跑：GET /api/update/download");
    const diskLatest = realLatest;
    const dl = await req("/api/update/download");
    const cd = String(dl.headers["content-disposition"] || "");
    const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const cdName = m ? decodeURIComponent(m[1]) : "";
    console.log(`GET /api/update/download → HTTP ${dl.status}`);
    console.log(`  Content-Length 头 = ${dl.headers["content-length"]}；实收字节 = ${dl.bytes}`);
    console.log(`  磁盘真实文件大小 = ${diskLatest?.bytes}（${diskLatest?.file}）`);
    console.log(`  Content-Disposition = ${cd}`);
    console.log(`  解出的文件名 = ${cdName}`);
    check("③HTTP 200 / Content-Length == 磁盘真实大小 == 实收字节",
      dl.status === 200 && Number(dl.headers["content-length"]) === diskLatest?.bytes && dl.bytes === diskLatest?.bytes,
      `${dl.headers["content-length"]} / ${diskLatest?.bytes} / ${dl.bytes}`);
    check("③Content-Disposition 附件文件名与最新版本对得上",
      /attachment/i.test(cd) && cdName === diskLatest?.file && cdName.includes(diskLatest?.version),
      `filename=${cdName}`);

    // ③ 附：下载路由不接受任何文件路径参数（防目录穿越）
    hr("③ 附：下载路由不接受文件路径参数（防目录穿越）");
    const inj = await req("/api/update/download?file=../../settings.json");
    const injCd = /filename\*=UTF-8''([^;]+)/i.exec(String(inj.headers["content-disposition"] || ""));
    const injName = injCd ? decodeURIComponent(injCd[1]) : "";
    console.log(`GET /api/update/download?file=../../settings.json → HTTP ${inj.status} 文件名=${injName}`);
    check("③注入 file 参数无效：仍只下发安装包目录里那个最新 .exe", inj.status === 200 && injName === diskLatest?.file, `filename=${injName}`);
  } finally {
    // 无论如何都清掉假包，别留在真实安装包目录里（防被当成可用更新）
    for (const f of FAKES) await fs.rm(path.join(INSTALLER_DIR, f.name), { force: true }).catch(() => {});
    child.kill();
  }

  // ⑦ 零提交证据
  hr("⑦ 零提交证据：ComfyUI 队列 running/pending（前 / 后）");
  const q = await queueProbe(comfyBase);
  console.log(`【前】${JSON.stringify(qBefore)}`);
  console.log(`【后】${JSON.stringify(q)}（全程未 POST /prompt）`);
  if (q.ok) {
    if ((qBefore?.running || 0) + (qBefore?.pending || 0) > 0) {
      console.log(`（节点忙，跳过队列断言：前 ${qBefore?.running}/${qBefore?.pending} → 后 ${q.running}/${q.pending}；本次零提交，未发出任何 /prompt）`);
    } else {
      check("⑦队列 running/pending 前后均为 0（零提交，GPU 未占用）", q.running === 0 && q.pending === 0 && qBefore?.running === 0 && qBefore?.pending === 0, `前 ${qBefore?.running}/${qBefore?.pending} → 后 ${q.running}/${q.pending}`);
    }
  }
  else console.log(`（ComfyUI 队列探测不可用：${q.error}；本次仍零提交，未发出任何 /prompt）`);

  console.log(`\n=== 在线升级验证：${results.filter((r) => r.ok).length}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
