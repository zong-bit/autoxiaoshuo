// 冒烟测试：上传参考图的「类别必填 + 合法值」闸门（用户 2026-09-19 定稿）。
// 锁死实测事故：入库 kind 默认落 "other"，而全项目多处按 kind === "scene" 判"这张图是不是场景图"，
// 于是用户明明上传了场景图（「天空城」），程序到处判成"没有场景图"——反复重画、转场缺图、参考图挂不上。
// 为什么用真实 HTTP 跑而不是只测函数：验收要的就是"缺失/非法 → 400、合法 → 201 且落库正确"，
// 状态码与落库效果只有走完整路由才算数。
// 为什么不会碰用户真实图库：子进程用 AUTOXS_DATA_DIR 指向临时目录，跑完连目录一起删。
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(__dirname, "..", "index.js");
const PORT = Number(process.env.SMOKE_UPLOAD_PORT || 8799);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass += 1;
      console.log(`  ok  ${name}`);
    })
    .catch((e) => {
      console.error(`  FAIL ${name}: ${e.message}`);
      process.exitCode = 1;
    });
}

// 1×1 PNG：上传闸门只看类别，图片内容用最小的合法文件即可（不落进真实图库，无所谓好不好看）
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

// 端口可能被别的服务占着：健康检查里的 pid 必须等于我们起的子进程，否则一律停手
// （认错服务继续跑，后面的"删图"就会打到真实图库上）。
async function waitHealth(pid) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) {
        const payload = await res.json();
        if (Number(payload.pid) === Number(pid)) return payload;
      }
    } catch {
      // 服务还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`临时服务未在预期时间内就绪（端口 ${PORT}，pid ${pid}）`);
}

async function postImage({ kind, label = "冒烟上传" }, imgPath) {
  const form = new FormData();
  form.append("label", label);
  // kind === undefined 就是"压根没传这个字段"，与"传空串"是两条不同的用例
  if (kind !== undefined) form.append("kind", kind);
  form.append("file", new Blob([await fs.readFile(imgPath)], { type: "image/png" }), "smoke.png");
  const res = await fetch(`${BASE}/api/images`, { method: "POST", body: form });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  return { status: res.status, payload };
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "autoxs-upload-smoke-"));
const dataDir = path.join(tmpRoot, "data");
const imgPath = path.join(tmpRoot, "smoke.png");
await fs.writeFile(imgPath, PNG);

const child = spawn(process.execPath, [SERVER_ENTRY], {
  env: { ...process.env, PORT: String(PORT), AUTOXS_DATA_DIR: dataDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (chunk) => {
  serverLog += chunk.toString();
});
child.stderr.on("data", (chunk) => {
  serverLog += chunk.toString();
});

try {
  await waitHealth(child.pid);

  await check("① 不传 kind → 400，且错误文案含「必须指定类别」", async () => {
    const { status, payload } = await postImage({ kind: undefined }, imgPath);
    assert.strictEqual(status, 400, `期望 400，实际 ${status}`);
    const text = String(payload?.error || "");
    assert.ok(text.includes("必须指定类别"), `错误文案不含「必须指定类别」：${text}`);
  });

  await check("① kind 传空白串 → 400（不能拿空格绕过必填）", async () => {
    const { status, payload } = await postImage({ kind: "   " }, imgPath);
    assert.strictEqual(status, 400, `期望 400，实际 ${status}`);
    assert.ok(String(payload?.error || "").includes("必须指定类别"), `错误文案不对：${payload?.error}`);
  });

  await check("② 非法 kind（sceneMap 只由程序产出）→ 400，文案含「不合法」", async () => {
    const { status, payload } = await postImage({ kind: "sceneMap" }, imgPath);
    assert.strictEqual(status, 400, `期望 400，实际 ${status}`);
    assert.ok(String(payload?.error || "").includes("不合法"), `错误文案不对：${payload?.error}`);
  });

  await check("② 非法 kind（position 属程序产物）→ 400", async () => {
    const { status } = await postImage({ kind: "position" }, imgPath);
    assert.strictEqual(status, 400, `期望 400，实际 ${status}`);
  });

  for (const kind of ["scene", "character", "prop", "other"]) {
    await check(`③ 合法 kind=${kind} → 201 且落库 kind 正确`, async () => {
      const { status, payload } = await postImage({ kind, label: `冒烟-${kind}` }, imgPath);
      assert.strictEqual(status, 201, `期望 201，实际 ${status}：${payload?.error || ""}`);
      assert.strictEqual(payload?.kind, kind, "响应体里的 kind 不对");
      // 双保险：直接读临时数据目录的 images.json，确认真的按这个类别入库了
      const images = JSON.parse(await fs.readFile(path.join(dataDir, "images.json"), "utf8"));
      const stored = images.find((image) => image.id === payload.id);
      assert.ok(stored, "新图没写进 images.json");
      assert.strictEqual(stored.kind, kind, "落库 kind 不对");
    });
  }
} catch (error) {
  process.exitCode = 1;
  console.error(`冒烟启动失败：${error.message}`);
  if (serverLog) console.error(serverLog.slice(-2000));
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
