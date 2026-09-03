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
    image: { id: extra.id || "img-x", url: "/media/x.png", label: extra.label || `位置关系·${sceneName}`, kind: "position", blockingLayout: extra.blockingLayout || { characters: [] }, ...extra },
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
  assert.ok(job.awaitingPositionConfirms[0].canEditLayout, "有布局数据应可编辑");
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
      extra: { blockingLayout: { characters: [{ name: "甲", x: 30, y: 50, rotation: 90, pose: "standing" }] } },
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

// ── 8. refreshPositionConfirmContext 布局编辑换图刷新 ─────────────────────────
{
  const job = makeJob("gate-test-refresh");
  manager.jobs.set(job.id, job);
  gateImage(job, "场景R", { id: "img-r-old" });
  await tick();
  manager.refreshPositionConfirmContext(job, {
    image: { id: "img-r-new", url: "/media/new.png", label: "位置关系·场景R", blockingLayout: { characters: [] } },
    passed: false,
    issues: "站位偏差",
    attempts: 1,
  });
  const entry = job.awaitingPositionConfirms[0];
  assert.equal(entry.imageId, "img-r-new", "待确认卡应切到新图");
  assert.equal(entry.passed, false);
  assert.equal(job.positionGates[0].imageId, "img-r-new", "门的 imageId 也要跟上，否则按图定位失效");
  manager.resolvePositionConfirm(job.id, { action: "skip" });
  console.log("✓ refreshPositionConfirmContext 换图刷新");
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

console.log("位置图人工确认门（多门并发）回归测试全部通过");
