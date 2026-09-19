import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { JobManager } from "../server/lib/jobs.js";
import { addImage, removeImage, listImages } from "../server/lib/store.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const manager = new JobManager();
manager.schedulePersist = () => {};
manager.persistJob = async () => {};
const makeJob = (id) => ({
  id,
  status: "running",
  createdAt: new Date().toISOString(),
  events: [],
  listeners: new Set(),
  images: [],
  cancelled: false,
  controller: new AbortController(),
  settings: { generation: { positionManualConfirm: true } },
  options: {},
});
const gateImage = (job, sceneName, extra = {}) =>
  manager.awaitPositionConfirm(job, {
    image: { id: extra.id || "img-x", url: "/media/x.png", label: extra.label || `位置关系·${sceneName}`, kind: "position", ...extra },
    passed: extra.passed !== false,
    verify: { issues: extra.issues || "" },
    sceneName,
    attempts: extra.attempts || 2,
    opening: extra.opening === true,
  });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// ── 1. 门挂起与快照字段 ────────────────────────────────
{
  const job = makeJob("gate-test-pending");
  manager.jobs.set(job.id, job);
  let resolved = null;
  const pending = gateImage(job, "测试场景甲").then((d) => (resolved = d));
  await tick();
  assert.equal((job.positionGates || []).length, 1, "门应处于挂起状态");
  assert.equal(job.awaitingPositionConfirms[0].sceneName, "测试场景甲");
  assert.equal(job.awaitingPositionConfirms[0].attempts, 2);
  // 位置图确认门只保留 确认/跳过/驳回重做：坐标布局编辑器入口已随坐标体系一起停用
  assert.equal(job.awaitingPositionConfirms[0].canEditLayout, undefined, "确认门不再暴露坐标布局编辑入口");
  const snap = manager.publicJob(job);
  assert.equal(snap.awaitingPositionConfirms.length, 1, "publicJob 应暴露待确认数组");
  assert.equal(snap.awaitingPositionConfirm.sceneName, "测试场景甲", "旧字段取第一个保持兼容");
  assert.equal(resolved, null, "未确认前 Promise 不得完成");
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  const decision = await pending;
  assert.equal(decision.action, "skip");
  assert.equal((job.positionGates || []).length, 0, "决定后门应清除");
  assert.equal(job.awaitingPositionConfirms.length, 0);
  console.log("✓ 门挂起/skip/快照暴露/门清除");
}

// ── 2. 多门并发：两个场景同时挂门，确认其一不影响另一门 ────────────────────────────────
{
  const job = makeJob("gate-test-multi");
  manager.jobs.set(job.id, job);
  const pendingA = gateImage(job, "场景A", { id: "img-a", label: "位置关系·场景A" });
  const pendingB = gateImage(job, "场景B", { id: "img-b", label: "位置关系·场景B" });
  await tick();
  assert.equal(job.positionGates.length, 2, "两个门应同时挂起");
  assert.equal(job.awaitingPositionConfirms.length, 2, "两个待确认卡并存");
  const snap = manager.publicJob(job);
  assert.equal(snap.awaitingPositionConfirms.length, 2, "快照应同时暴露两张待确认卡");

  // 按场景名只确认场景 A 的门
  manager.resolvePositionConfirm(job.id, { action: "skip", sceneName: "场景A" });
  assert.equal((await pendingA).action, "skip", "场景 A 的门应被 skip 释放");
  assert.equal(job.positionGates.length, 1, "场景 B 的门仍在挂起");
  assert.equal(job.awaitingPositionConfirms.length, 1);
  assert.equal(job.awaitingPositionConfirms[0].sceneName, "场景B");

  // 按 imageId 确认场景 B 的门
  const result = await manager.resolvePositionConfirm(job.id, { action: "skip", imageId: "img-b" });
  assert.equal(result.action, "skip");
  assert.equal((await pendingB).action, "skip");
  assert.equal(job.positionGates.length, 0);
  console.log("✓ 多门并发：按 sceneName/imageId 定位释放，互不阻塞");
}

// ── 3. 取消任务释放所有门 ────────────────────────────────
{
  const job = makeJob("gate-test-cancel");
  manager.jobs.set(job.id, job);
  const pendingA = gateImage(job, "场景甲");
  const pendingB = gateImage(job, "场景乙");
  await tick();
  assert.equal(job.positionGates.length, 2);
  manager.cancel(job.id);
  assert.equal((await pendingA).action, "cancelled", "取消应把门按 cancelled 释放");
  assert.equal((await pendingB).action, "cancelled");
  assert.equal(job.positionGates.length, 0);
  assert.deepEqual(job.positionGatePromises, {});
  console.log("✓ 取消任务释放全部门");
}

// ── 4. 确认链路（真实图片库，测试图隔离） ────────────────
{
  const tmp = path.join(os.tmpdir(), `posgate_${Date.now()}.png`);
  await fs.writeFile(tmp, TINY_PNG);
  let testImage = null;
  const job = makeJob("gate-test-confirm");
  manager.jobs.set(job.id, job);
  try {
    testImage = await addImage({
      filePath: tmp,
      originalName: "posgate_test.png",
      label: "位置关系·测试场景丙",
      kind: "position",
      extra: { positionLayout: { characters: [{ name: "甲", placement: "站在画面中央", pose: "standing" }] } },
    });
    let decision = null;
    const pending = gateImage(job, "测试场景丙", { id: testImage.id, label: "位置关系·测试场景丙" }).then((d) => (decision = d));
    await tick();
    const result = await manager.resolvePositionConfirm(job.id, { action: "confirm" });
    assert.equal(result.action, "confirm");
    decision = await pending;
    assert.equal(decision.action, "confirm");
    assert.ok(decision.image, "确认决定应携带图片");
    assert.ok(decision.image.humanConfirmed, "确认应给图片打上 humanConfirmed 标记");
    const inLibrary = (await listImages()).find((item) => item.id === testImage.id);
    assert.ok(inLibrary?.humanConfirmed, "标记应写回图片库");
    assert.ok(job.images.some((item) => item.id === testImage.id), "确认图应并入 job.images");
    console.log("✓ 确认链路：找图/标记/并入 job.images");
  } finally {
    if (testImage) await removeImage(testImage.id).catch(() => {});
    await fs.unlink(tmp).catch(() => {});
  }
}

// ── 5. 确认时图已被删除 → 明确报错（可跳过） ────────────────
{
  const job = makeJob("gate-test-missing");
  manager.jobs.set(job.id, job);
  let decision = null;
  const pending = gateImage(job, "测试场景丁", { id: `ghost-${crypto.randomUUID()}` }).then((d) => (decision = d));
  await tick();
  await assert.rejects(
    manager.resolvePositionConfirm(job.id, { action: "confirm" }),
    /找不到待确认的位置图/,
    "图被删后确认应报明确错误",
  );
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  decision = await pending;
  assert.equal(decision.action, "skip");
  console.log("✓ 图被删后确认报错且仍可跳过");
}

// ── 6. 没有门时调用确认 → 报错 ─────────────────────────
{
  const job = makeJob("gate-test-nogate");
  manager.jobs.set(job.id, job);
  await assert.rejects(
    manager.resolvePositionConfirm(job.id, { action: "confirm" }),
    /没有等待确认的位置图/,
  );
  console.log("✓ 无门时确认调用报错");
}

// ── 7. findPositionConfirmJob 多门查找 ─────────────────────────
{
  const job = makeJob("gate-test-find");
  manager.jobs.set(job.id, job);
  gateImage(job, "磨刀间");
  await tick();
  const found = manager.findPositionConfirmJob("位置关系·磨刀间");
  assert.equal(found?.id, "gate-test-find", "应按场景标签找到挂门任务");
  assert.equal(manager.findPositionConfirmJob("位置关系·不存在"), null);
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  console.log("✓ findPositionConfirmJob 多门查找");
}

// ── 8. refreshPositionConfirmContext 重新合成换图刷新 ─────────────────────────
{
  const job = makeJob("gate-test-refresh");
  manager.jobs.set(job.id, job);
  gateImage(job, "场景R", { id: "img-r-old" });
  await tick();
  manager.refreshPositionConfirmContext(job, {
    // 按门定位条目（不再靠"从新图 label 反推场景名"——标签落到「位置关系·开场」这类兜底名时会静默不刷新）
    gate: job.positionGates[0],
    image: { id: "img-r-new", url: "/media/new.png", label: "位置关系·场景R", positionLayout: { characters: [] } },
    passed: false,
    issues: "站位偏差",
    attempts: 1,
  });
  const entry = job.awaitingPositionConfirms[0];
  assert.equal(entry.imageId, "img-r-new", "待确认卡应切到新图");
  assert.equal(entry.passed, false);
  assert.equal(entry.redoing, false, "新图就位后必须收尾「重做中」，否则卡片永远停在重做中");
  assert.equal(job.positionGates[0].imageId, "img-r-new", "门的 imageId 也要跟上，否则按图定位失效");
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  console.log("✓ refreshPositionConfirmContext 换图刷新");
}

// ── 8b. 驳回重做的进行状态必须写回门条目（客户端浮层唯一的渲染来源） ────────────────
// 用户实测：「我驳回重新生成位置关系图，那个弹窗居然不消失」——门在重做期间不 resolve（链还要等这张图），
// 卡片只能靠这两个字段切成"重做中"/显示失败原因，否则界面就停在被驳回的那张图上，像点了没反应。
{
  const job = makeJob("gate-test-redo-state");
  manager.jobs.set(job.id, job);
  gateImage(job, "场景B", { id: "img-b2" });
  await tick();
  manager.setPositionGateRedoState(job, job.positionGates[0], { redoing: true, error: "" });
  assert.equal(job.awaitingPositionConfirms[0].redoing, true, "重做中要能传到前端");
  assert.equal(job.awaitingPositionConfirms[0].imageId, "img-b2", "重做期间门仍指着上一版图，等新图就位");
  manager.setPositionGateRedoState(job, job.positionGates[0], { redoing: false, error: "重做失败：合成超时" });
  assert.equal(job.awaitingPositionConfirms[0].redoing, false, "失败必须回到可操作状态，不能卡在重做中");
  assert.match(job.awaitingPositionConfirms[0].redoError, /重做失败/, "失败原因要留在卡片上给用户看");
  // 重做完成（换图刷新）后失败信息必须清掉：它已经不是当前状态
  manager.refreshPositionConfirmContext(job, {
    gate: job.positionGates[0],
    image: { id: "img-b3", url: "/media/b3.png", label: "位置关系·场景B" },
    passed: true,
    issues: "",
    attempts: 2,
  });
  assert.equal(job.awaitingPositionConfirms[0].redoing, false);
  assert.equal(job.awaitingPositionConfirms[0].redoError, "", "新图就位后旧的失败信息要清干净");
  assert.equal(job.awaitingPositionConfirms[0].imageId, "img-b3", "卡片必须换成重做后的新图");
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  console.log("✓ 驳回重做状态写回门条目（redoing / 失败原因 / 新图收尾）");
}

// ── 9. 开场门登记 __opening 键（链头等待用） ─────────────────────────
{
  const job = makeJob("gate-test-opening");
  manager.jobs.set(job.id, job);
  const pending = gateImage(job, "开场场景", { opening: true, id: "img-open" });
  await tick();
  assert.ok(job.positionGatePromises["开场场景"], "门应按场景名登记");
  assert.ok(job.positionGatePromises.__opening, "开场门应额外登记 __opening 键");
  manager.resolvePositionConfirm(job.id, { action: "skip", sceneName: "开场场景" });
  assert.equal((await pending).action, "skip");
  assert.equal(job.positionGatePromises.__opening, undefined, "门了结后键应清除");
  console.log("✓ 开场门 __opening 键登记/清除");
}

// ── 8c. 人工驳回＝等你拍板：门继续挂着、图重抽，不硬停也不降级；确认后新图替换旧 id 挂进段清单 ──
// 用户原话在问「这个首帧失败是指 ComfyUI 合成失败，还是我反复驳回一直不通过」——这两条路必须走成两种结果：
// 程序/环境侧（ComfyUI 报错超时/缺素材/功能关闭）→ 硬停报警等人（断言在 smoke_opening_state）；
// 人工驳回（确认门里点「驳回，重新合成」）→ 门继续挂着等人、图重新合成，一分质量都不降、任务也不停。
// 用户定稿「首段的位置图生成之后要"添加上"」：人工确认通过后新图必须挂进段清单，且旧 id（已被删）不能残留。
{
  const tmp = path.join(os.tmpdir(), `posredo_${Date.now()}.png`);
  await fs.writeFile(tmp, TINY_PNG);
  const job = makeJob("gate-test-redo-attach");
  manager.jobs.set(job.id, job);
  let sceneImg = null;
  let oldPos = null;
  let newPosImage = null;
  try {
    sceneImg = await addImage({ filePath: tmp, originalName: "posredo_scene.png", label: "驳回场景底图", kind: "scene" });
    oldPos = await addImage({
      filePath: tmp,
      originalName: "posredo_old.png",
      label: "位置关系·驳回场景",
      kind: "position",
      extra: {
        positionLayout: { characters: [{ name: "甲", placement: "站在画面中央", pose: "standing" }] },
        positionSceneImageId: sceneImg.id,
        positionRefLabels: "",
      },
    });
    job.segments = [
      {
        id: "s1",
        title: "第1段",
        scene: "驳回场景",
        characters: ["甲"],
        imageIds: [sceneImg.id, oldPos.id],
        imageUsage: { [sceneImg.id]: "场景参考：驳回场景", [oldPos.id]: "本段开场位置关系参考：被驳回的那一版" },
      },
    ];
    job.images = [sceneImg, oldPos];
    // 重做用的合成结果直接给现成 png：测试不碰真机、更不会真出一张图（与转场冒烟同一口径）
    manager.runPositionPipeline = async () => ({
      imagePath: tmp,
      passed: true,
      verify: { issues: "" },
      attempts: 1,
      mode: "draftFrame",
    });
    const pending = gateImage(job, "驳回场景", { id: oldPos.id, label: oldPos.label, opening: true });
    manager.attachOpeningGateDecision(job, pending);

    const redo = await manager.resolvePositionConfirm(job.id, { action: "redo" });
    assert.equal(redo.action, "redo", "驳回返回 redo");
    assert.equal(job.status, "running", "驳回不硬停任务");
    assert.equal(job.positionGates.length, 1, "驳回不释放门：门继续挂着等你拍板");
    assert.equal(job.awaitingPositionConfirms.length, 1, "待确认卡仍在（弹窗继续等下一版）");
    assert.equal(job.awaitingPositionConfirms[0].redoing, true, "重做中状态同步写回门条目");
    assert.ok(!job.positionAnchorImage, "驳回期间不提前采用任何一版（不降级）");
    await tick(80);
    const newId = job.awaitingPositionConfirms[0].imageId;
    assert.equal(job.awaitingPositionConfirms[0].redoing, false, "重做完成后回到可操作态");
    assert.notEqual(newId, oldPos.id, "门切到重做后的新图");
    assert.equal(job.segments[0].imageIds.includes(oldPos.id), false, "已删的旧位置图 id 不得留在段清单里");
    assert.equal(job.segments[0].imageIds.includes(newId), false, "门还没确认：新图此刻不挂进段清单");
    // 人工确认通过 → 新图挂进段清单（替换掉已被删的旧 id，不并存）
    const result = await manager.resolvePositionConfirm(job.id, { action: "confirm" });
    assert.equal(result.action, "confirm");
    assert.equal((await pending).action, "confirm");
    assert.equal(job.positionAnchorImage?.id, newId, "确认后登记为该段锚定");
    assert.ok(job.segments[0].imageIds.includes(newId), "确认后位置图必须挂进本段参考图清单");
    assert.ok(job.segments[0].imageIds.includes(sceneImg.id), "原有参考图不受影响");
    assert.equal(job.segments[0].imageIds.includes(oldPos.id), false, "旧位置图 id 已被换掉（不是两张并存）");
    assert.match(job.segments[0].imageUsage[newId] || "", /本段开场位置关系参考/, "用途要能查到，客户端才显示得出");
    newPosImage = newId;
    console.log("✓ 驳回＝等你拍板：门仍挂着/不硬停/不降级，确认后新图替换旧 id 挂进段清单");
  } finally {
    if (newPosImage) await removeImage(newPosImage).catch(() => {});
    if (oldPos) await removeImage(oldPos.id).catch(() => {});
    if (sceneImg) await removeImage(sceneImg.id).catch(() => {});
    await fs.unlink(tmp).catch(() => {});
  }
}

console.log("位置图人工确认门（多门并发）回归测试全部通过");
