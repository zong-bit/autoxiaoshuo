// 冒烟测试：图片说明扫描（P-1「看图写说明」环节，用户 2026-09-19 定稿）。
// 锁死四条纪律：一次调用只识别一张图（并发 3）、按内容 hash 幂等（图没变不重扫、变了自动重扫）、
// 人工确认（confirmed）的图不被自动覆盖（只有显式重扫才允许）、模型失败只告警不阻断。
// 为什么用 stub 模型而不是真调模型：验收要的是"落库/幂等/保护/告警"这些**程序行为**的确定性结论，
// 真调模型每次输出都不一样，锁不住行为。
// 为什么不会碰用户真实图库：子进程/本进程用 AUTOXS_DATA_DIR 指向临时目录（settings.js 在导入时读它），
// 跑完连目录一起删。所以本脚本必须在 import 之前设好环境变量 —— 这也是下面用动态 import 的原因。
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "autoxs-describe-smoke-"));
const dataDir = path.join(tmpRoot, "data");
const uploadsDir = path.join(dataDir, "uploads");
await fs.mkdir(uploadsDir, { recursive: true });
process.env.AUTOXS_DATA_DIR = dataDir;

// 三张不同内容的假图（说明扫描只看"文件有没有变"，内容是什么不影响断言的确定性）
const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_B = Buffer.concat([PNG_A, Buffer.from("changed")]);
const sha1 = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 16);

const records = [
  { id: "img-char", label: "磨刀人", kind: "character", filename: "char.png", source: "upload", url: "/media/uploads/char.png" },
  { id: "img-scene", label: "雾港", kind: "scene", filename: "scene.png", source: "upload", url: "/media/uploads/scene.png" },
  { id: "img-prop", label: "液压剪", kind: "prop", filename: "prop.png", source: "upload", url: "/media/uploads/prop.png" },
  { id: "img-lock", label: "已确认的角色图", kind: "character", filename: "lock.png", source: "upload", confirmed: true, url: "/media/uploads/lock.png" },
  { id: "img-e1", label: "备用1", kind: "other", filename: "e1.png", source: "upload", url: "/media/uploads/e1.png" },
  { id: "img-e2", label: "备用2", kind: "other", filename: "e2.png", source: "upload", url: "/media/uploads/e2.png" },
];
for (const record of records) {
  await fs.writeFile(path.join(uploadsDir, record.filename), PNG_A);
}
await fs.writeFile(path.join(dataDir, "images.json"), JSON.stringify(records, null, 2), "utf8");

// —— 环境就绪后再导入被测模块（它们导入 settings.js 时会读上面的环境变量）——
const { scanImagesForDescribe, describeOneImage, imageContentHash } = await import("../lib/imageDescribe.js");

// stub 模型：按"图名"回一份结构完整的说明；记录每次调用的入参以便断言"一次只喂一张图"。
function makeStubAgent({ fail = false } = {}) {
  const calls = [];
  const state = { inflight: 0, peak: 0 };
  const agent = async ({ images, user } = {}) => {
    calls.push({ images, user });
    state.inflight += 1;
    state.peak = Math.max(state.peak, state.inflight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    state.inflight -= 1;
    if (fail) return { ok: false, error: "stub 模型报错：服务不可用" };
    const name = (String(images?.[0] || "").split(/[\\/]/).pop() || "").replace(/\.[^.]+$/, "");
    // 按文件名回"该分类该有的字段"（与真实模型的输出形状一致：只填本分类的字段）
    const payload = { summary: `stub-说明-${name}`, tags: ["测试", name] };
    if (name.startsWith("scene")) {
      Object.assign(payload, { kind: "scene", space: "狭长巷道，两侧锈蚀卷帘门", lighting: "霓虹逆光，地面积水反光", palette: "青紫冷调", materials: "锈铁、湿水泥", scale: "街面中景" });
    } else if (name.startsWith("prop")) {
      Object.assign(payload, { kind: "prop", appearance: "深红色液压剪，刃口有豁口", material: "钢制，握把缠胶带", state: "陈旧带油污" });
    } else {
      Object.assign(payload, {
        kind: "character",
        wardrobe: "深色旧夹克，右肘破损",
        hair: "短乱发",
        body: "左臂机械义体",
        carried: "腰间挂着半截链条",
        condition: "手背有血迹",
        view: "四分之三侧身，全身",
        background: "纯色背景",
      });
    }
    return { ok: true, data: payload };
  };
  return { agent, calls, state };
}

const readImages = async () => JSON.parse(await fs.readFile(path.join(dataDir, "images.json"), "utf8"));
const readOne = async (id) => (await readImages()).find((image) => image.id === id);
const settings = { llm: { visionEnabled: true, model: "stub-main", vision: { model: "stub-vision" } } };

try {
  // ① 落库到图片记录本身、字段完整、且每次调用只喂一张图（并发 3）
  const stub1 = makeStubAgent();
  const events1 = [];
  const report1 = await scanImagesForDescribe({
    images: records.map((record) => ({ ...record })),
    settings,
    agent: stub1.agent,
    addEvent: (type, message) => events1.push({ type, message }),
  });
  await check("① 看图写说明后落库到图片记录本身（describe/describeAt/describeHash），字段完整", async () => {
    assert.strictEqual(report1.ok, true, "扫描没跑成");
    const char = await readOne("img-char");
    assert.ok(char.describe, "img-char 没有落 describe");
    assert.strictEqual(char.describe.summary, "stub-说明-char", "summary 不对");
    assert.deepStrictEqual(char.describe.tags, ["测试", "char"], "tags 不对");
    // 角色图专属字段必须齐全（用户口径：至少知道角色穿着是什么样子、身上少不少道具）
    for (const field of ["wardrobe", "hair", "body", "carried", "condition", "view", "background"]) {
      assert.ok(String(char.describe[field] || "").trim(), `角色字段 ${field} 缺失`);
    }
    assert.strictEqual(char.describe.model, "stub-vision", "describe.model 应是视觉模型名");
    assert.ok(char.describe.at && char.describeAt, "at/describeAt 缺失");
    assert.strictEqual(char.describeHash, await imageContentHash(path.join(uploadsDir, "char.png")), "describeHash 不等于文件内容 hash");
    // 场景/道具图按各自分类落库（字段组不串：说明的字段组由**入库类别**定，模型串组也进不来）
    const scene = await readOne("img-scene");
    assert.ok(scene.describe, "img-scene 没有落 describe");
    assert.strictEqual(scene.describe.kind, "scene", "场景图说明的分类不对");
    assert.strictEqual(scene.describe.space, "狭长巷道，两侧锈蚀卷帘门", "场景字段 space 缺失");
    assert.ok(!scene.describe.wardrobe, "说明不该把角色字段带进场景图");
    const prop = await readOne("img-prop");
    assert.strictEqual(prop.describe.state, "陈旧带油污", "道具字段 state 缺失");
  });

  await check("① 一次调用只识别一张图：5 张待扫图＝5 次调用，每次都只带 1 张图", async () => {
    // 6 条记录里 img-lock 是 confirmed 且没有说明：它不参与自动扫描（见 ④），所以是 5 张待扫
    assert.strictEqual(stub1.calls.length, 5, `期望 5 次调用，实际 ${stub1.calls.length}`);
    for (const call of stub1.calls) {
      assert.ok(Array.isArray(call.images) && call.images.length === 1, "有一次调用喂了不止一张图");
      assert.ok(call.user.includes("【本张图的登记信息"), "user 里没有本张图的登记信息块");
    }
  });

  await check("① 并发数＝3（DESCRIBE_CONCURRENCY）：同时在跑的识别不超过 3 个，且确实并行", async () => {
    assert.ok(stub1.state.peak <= 3, `并发峰值 ${stub1.state.peak} 超过 3`);
    assert.ok(stub1.state.peak >= 2, `并发峰值只有 ${stub1.state.peak}，没有真正并行`);
  });

  await check("① 扫完逐张写事件（不静默），confirmed 图跳过也有提示", async () => {
    const done = events1.filter((event) => event.message.includes("已为「"));
    assert.strictEqual(done.length, 5, `完成事件条数不对：${done.length}`);
    assert.ok(done.some((event) => event.message.includes("已为「磨刀人」生成图片说明")), "没有为「磨刀人」写完成事件");
    assert.strictEqual(report1.skipped, 1, `confirmed 图应记为跳过，实际 ${report1.skipped}`);
    assert.ok(events1.some((event) => event.message.includes("已人工确认")), "confirmed 图跳过时没有提示");
  });

  // ② 幂等：图没变且已有说明 → 不重扫（输入取磁盘上的图库＝"扫一遍"按钮与任务重跑看到的同一份数据）
  const stub2 = makeStubAgent();
  const report2 = await scanImagesForDescribe({
    images: await readImages(),
    settings,
    agent: stub2.agent,
  });
  await check("② 图没变且已有说明 → 不重扫（幂等）", async () => {
    assert.strictEqual(stub2.calls.length, 0, `不该再调模型，实际调了 ${stub2.calls.length} 次`);
    assert.strictEqual(report2.described, 0, "不该有新描述");
    assert.strictEqual(report2.failed, 0, "不该有失败");
    // 5 张已有说明的图被幂等跳过 + 1 张 confirmed 图被保护性跳过
    assert.strictEqual(report2.skipped, 6, `跳过数不对：${report2.skipped}`);
  });

  // ③ 图变化（文件内容变了）→ 自动重扫
  await fs.writeFile(path.join(uploadsDir, "char.png"), PNG_B);
  const stub3 = makeStubAgent();
  const report3 = await scanImagesForDescribe({
    images: await readImages(),
    settings,
    agent: stub3.agent,
  });
  await check("③ 图变了（内容 hash 变）→ 自动重扫且 hash 更新", async () => {
    assert.strictEqual(report3.described, 1, `只该重扫那 1 张，实际 ${report3.described}`);
    assert.strictEqual(stub3.calls.length, 1, "只该调一次模型");
    assert.ok(String(stub3.calls[0].images[0]).endsWith("char.png"), "重扫的不是变化的那张图");
    const char = await readOne("img-char");
    assert.strictEqual(char.describeHash, sha1(PNG_B), "describeHash 没有更新为新内容");
  });

  // ④ confirmed 的图不被自动覆盖；只有显式重扫才允许
  const lockedBefore = await readOne("img-lock");
  await check("④-a confirmed 图没有被 ① 自动写过（扫描时跳过并写事件）", async () => {
    assert.ok(!lockedBefore.describe, "已人工确认的图被自动扫描写入了说明");
  });
  // 先给它一份人工认可的说明，并把 hash 标成"已过期"（模拟人工改过说明、或图后来换过）：
  // 这样幂等那条路不会命中，才轮到 confirmed 保护生效——这才是"不许被自动覆盖"真正要拦的场景。
  const images = await readImages();
  const at = images.findIndex((image) => image.id === "img-lock");
  images[at] = {
    ...images[at],
    describe: { kind: "character", summary: "人工认可的说明", tags: ["人工"], at: "2026-01-01T00:00:00.000Z", model: "human" },
    describeAt: "2026-01-01T00:00:00.000Z",
    describeHash: "stale-hash-manual",
  };
  await fs.writeFile(path.join(dataDir, "images.json"), JSON.stringify(images, null, 2), "utf8");
  const stub4 = makeStubAgent();
  const events4 = [];
  const report4 = await scanImagesForDescribe({
    images: images.filter((image) => image.id === "img-lock"),
    settings,
    agent: stub4.agent,
    addEvent: (type, message) => events4.push({ type, message }),
  });
  await check("④-b confirmed 图：自动扫描不覆盖它的说明，只告警/提示", async () => {
    assert.strictEqual(stub4.calls.length, 0, "不该对已确认图调模型");
    assert.strictEqual(report4.skipped, 1, "应记为跳过");
    const locked = await readOne("img-lock");
    assert.strictEqual(locked.describe.summary, "人工认可的说明", "已确认图的说明被覆盖了");
    assert.ok(events4.some((event) => event.message.includes("已人工确认")), "没有写出「已人工确认」的提示");
  });
  const stub5 = makeStubAgent();
  await check("④-c 显式重扫（force）才允许重写 confirmed 图的说明", async () => {
    const outcome = await describeOneImage({
      image: await readOne("img-lock"),
      settings,
      force: true,
      agent: stub5.agent,
    });
    assert.strictEqual(outcome.ok, true, `重扫失败：${outcome.error}`);
    assert.strictEqual(stub5.calls.length, 1, "重扫应调一次模型");
    const { setImageDescribe } = await import("../lib/store.js");
    const saved = await setImageDescribe("img-lock", outcome.describe, { hash: outcome.hash, force: true });
    assert.strictEqual(saved.describe.summary, "stub-说明-lock", "显式重扫没有写进去");
  });

  // ⑤ 模型失败：只告警、不阻断、可重试
  await fs.writeFile(path.join(dataDir, "images.json"), JSON.stringify([
    { id: "img-fail", label: "会失败的图", kind: "character", filename: "fail.png", source: "upload", url: "/media/uploads/fail.png" },
  ], null, 2), "utf8");
  await fs.writeFile(path.join(uploadsDir, "fail.png"), PNG_A);
  const stub6 = makeStubAgent({ fail: true });
  const events6 = [];
  await check("⑤ 模型失败：只告警不阻断（scanImagesForDescribe 不抛错、返回 failures 清单）", async () => {
    const report = await scanImagesForDescribe({
      images: [{ id: "img-fail", label: "会失败的图", kind: "character", filename: "fail.png", source: "upload" }],
      settings,
      agent: stub6.agent,
      addEvent: (type, message) => events6.push({ type, message }),
    });
    assert.strictEqual(report.ok, true, "失败不该让整批扫描判失败");
    assert.strictEqual(report.failed, 1, "失败数不对");
    assert.ok(report.failures[0].label === "会失败的图" && /stub 模型报错/.test(report.failures[0].error), "failures 里没有失败原因");
    assert.ok(stub6.calls.length >= 2, "失败的那张应单独重试一次");
    assert.ok(events6.some((event) => event.type === "warning" && event.message.includes("说明扫描失败")), "没有写失败告警");
    const stored = await readOne("img-fail");
    assert.ok(!stored.describe, "失败的图不该写入半成品说明");
  });
} catch (error) {
  process.exitCode = 1;
  console.error(`冒烟运行失败：${error.message}`);
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
