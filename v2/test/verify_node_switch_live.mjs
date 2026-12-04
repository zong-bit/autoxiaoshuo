// 「算力节点开关在**任务运行中**要立刻生效」验证（**无网络、零提交、隔离临时目录**）。
//
// 用户报障（2026-10-07）：「现在是任务运行中，我把那个节点关掉了，但是还是调用了已经关掉的节点」。
// 根因：任务跑起来时拿的是**启动那一刻的 settings 快照**，而设置保存走 settings.js 的 saveSettings——
//   它把进程缓存换成**一个新对象**（`cached = next`），跑着的任务仍攥着旧引用 → 永远看不到开关变化；
//   偏偏节点路由（nodes.js 的 listComputeNodes / selectNode）读的就是那份快照。
// 修法（**唯一实现**）：节点清单一律**热读磁盘当前设置**（nodes.js 的 liveComputeNodes → listComputeNodes），
//   其余设置（模型/分辨率/时长）仍按任务快照走，避免中途改动扰动正在跑的任务。
//
// 断言：① 快照两台都启用 → 列表两台启用；② 关掉甲机（走 saveSettings）；③ **拿同一份旧快照**再查，
//       必须如实看到「甲机已停用」（证明读的是磁盘、不是快照）；④ 选节点不选已停用的那台；
//       ⑤ 两台都停用 → 如实报错、不瞎切（不许拿停用节点当没事）；
//       ⑥ **同轮占位**：同一轮并发的多个调用不再都抢同一台（2026-10-07 实测：段1 草稿档与段2 开场锚
//          同轮发出、都落到「备用」，开场锚排在 7 分钟的草稿后面，另一台空着）。
import "./_fixture.mjs";
import { listComputeNodes, selectNode } from "../lib/nodes.js";
import { reserveNode, reservedCount } from "../lib/comfy.js";
import { saveSettings } from "../lib/settings.js";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// 两台都声明「出图」角色（结构合法：id/name/baseUrl/roles/enabled/maxConcurrency 齐备，见 settings.js validateComputeNodes）
const A = { id: "node-a", name: "甲机", baseUrl: "http://127.0.0.1:8188", roles: ["image", "draft"], enabled: true, maxConcurrency: 1 };
const B = { id: "node-b", name: "乙机", baseUrl: "http://127.0.0.1:8288", roles: ["image"], enabled: true, maxConcurrency: 1 };
const nodeOf = (list, id) => (list || []).find((n) => n.id === id) || null;
// 把列表当作"都在线且空闲"，只为让 selectNode 走到"选谁"那一步（本用例不联网、不真探测）
const asOnline = (list) => list.map((n) => ({ ...n, online: true, idle: true, queueLength: 0, queueRunning: 0, queuePending: 0, error: "" }));

async function main() {
  console.log("[隔离] 设置文件（本用例只写这一份副本）：", process.env.V2_SETTINGS_FILE);

  const saved = await saveSettings({ compute: { nodes: [A, B] } });
  check("准备：把两台节点写进设置（写在隔离的临时设置副本上，不碰真实设置）", saved.ok === true, JSON.stringify(saved.errors || ""));

  // 任务启动那一刻拿到的**快照**——运行中的任务攥着的就是这份
  const snapshot = { compute: { nodes: [{ ...A }, { ...B }] } };
  const before = await listComputeNodes(snapshot, { probe: false });
  check("① 快照里两台都启用 → 列表两台都 enabled",
    nodeOf(before, "node-a")?.enabled === true && nodeOf(before, "node-b")?.enabled === true,
    JSON.stringify(before.map((n) => [n.id, n.enabled])));

  // 运行中：客户端把「甲机」关掉（走的就是 saveSettings；上面的快照**不动**）
  const off = await saveSettings({ compute: { nodes: [{ ...A, enabled: false }, B] } });
  check("② 关掉甲机（保存设置）成功", off.ok === true, JSON.stringify(off.errors || ""));

  // 关键：拿**同一份旧快照**再查一次 → 必须看到「甲机已停用」
  const after = await listComputeNodes(snapshot, { probe: false });
  check("③ 旧快照 + 关掉节点后再查 → 甲机如实 enabled:false（**热读磁盘生效**，不是读快照）",
    nodeOf(after, "node-a")?.enabled === false && nodeOf(after, "node-b")?.enabled === true,
    JSON.stringify(after.map((n) => [n.id, n.enabled])));

  const pick = await selectNode({ role: "image", settings: snapshot, status: asOnline(after) });
  check("④ 出图选节点 → 不选已停用的甲机（选到乙机）",
    pick.ok === true && pick.node?.id === "node-b",
    `选了「${pick.node?.name}」ok=${pick.ok} error=「${pick.error || ""}」`);

  await saveSettings({ compute: { nodes: [{ ...A, enabled: false }, { ...B, enabled: false }] } });
  const allOff = await listComputeNodes(snapshot, { probe: false });
  const none = await selectNode({ role: "image", settings: snapshot, status: asOnline(allOff) });
  check("⑤ 两台都停用 → 如实报错「没有任何可用算力节点」（不瞎切、不假装）",
    none.ok === false && String(none.error).includes("没有任何可用算力节点"),
    `ok=${none.ok} error=「${none.error}」`);

  // 收尾：恢复两台启用（同批次后续脚本共享同一份设置副本，别把状态留脏）
  await saveSettings({ compute: { nodes: [A, B] } });

  // ───────── ⑥ 同轮占位：同一轮并发的调用不再都抢同一台 ─────────
  const both = asOnline([{ ...A }, { ...B }]);
  const idlePick = await selectNode({ role: "image", settings: snapshot, status: both });
  const holdA = reserveNode(A.baseUrl);
  const afterHoldA = await selectNode({ role: "image", settings: snapshot, status: both });
  const holdB = reserveNode(B.baseUrl);
  const bothHeld = await selectNode({ role: "image", settings: snapshot, status: both });
  holdA();
  const afterReleaseA = await selectNode({ role: "image", settings: snapshot, status: both });
  holdB();
  const freed = await selectNode({ role: "image", settings: snapshot, status: both });
  check("⑥-1 两台都空闲 → 选列表里第一台（甲机）",
    idlePick.ok === true && idlePick.node?.id === "node-a", `选了「${idlePick.node?.name}」`);
  check("⑥-2 甲机已被同轮占位 → 第二个调用改选乙机（**不再都抢同一台**）",
    afterHoldA.ok === true && afterHoldA.node?.id === "node-b" && afterHoldA.idle === true,
    `选了「${afterHoldA.node?.name}」note=「${afterHoldA.note}」`);
  check("⑥-3 两台都被占位 → 仍能选（队列最短），但**如实标「排队中／在途」**（不假装空闲）",
    bothHeld.ok === true && bothHeld.idle === false && String(bothHeld.note).includes("在途"),
    `选了「${bothHeld.node?.name}」idle=${bothHeld.idle} note=「${bothHeld.note}」`);
  check("⑥-4 释放甲机的占位 → 它立刻回到候选（选回甲机）",
    afterReleaseA.ok === true && afterReleaseA.node?.id === "node-a" && afterReleaseA.idle === true,
    `选了「${afterReleaseA.node?.name}」`);
  check("⑥-5 全部释放 → 占位计数归零（不残留）",
    freed.ok === true && reservedCount(A.baseUrl) === 0 && reservedCount(B.baseUrl) === 0,
    `甲=${reservedCount(A.baseUrl)} 乙=${reservedCount(B.baseUrl)}`);

  // ───────── ⑦ 被 Blender / 同机推理占着 GPU 的节点不再被"排队余量"选中（用户 2026-11-29）─────────
  //   以前只挡 llmBlocked：本机 Blender 在渲时仍被当成"还能再排 2" → 本机排 3 个、另一台空着。
  //   现在任何 blocked（Blender 在渲 / 同机推理中）都不选；两台都不可派时如实 blocked（由 pickNode 等/退避）。
  const blenderBlocked = asOnline([{ ...A }, { ...B }]).map((n) => (n.id === "node-a"
    ? { ...n, idle: false, blocked: true, blockedReason: "本机 Blender 正在渲白模（本机 GPU 互斥）：出片/出图先不派给本机节点" }
    : n));
  const pickB = await selectNode({ role: "image", settings: snapshot, status: blenderBlocked });
  check("⑦-1 甲机被 Blender 占着 → 改选乙机（不再往本机堆）",
    pickB.ok === true && pickB.node?.id === "node-b",
    `选了「${pickB.node?.name}」note=「${pickB.note || ""}」`);
  const bothBlocked = blenderBlocked.map((n) => (n.id === "node-b"
    ? { ...n, idle: false, blocked: true, llmBlocked: true, blockedReason: "同机推理中（等它跑完才派片）" }
    : n));
  const nonePick = await selectNode({ role: "image", settings: snapshot, status: bothBlocked });
  check("⑦-2 两台都不可派 → 如实 blocked（不硬塞进本机队列）",
    nonePick.ok === false && nonePick.blocked === true,
    `ok=${nonePick.ok} blocked=${nonePick.blocked} error=「${nonePick.error || ""}」`);

  console.log(`\n=== 「节点开关运行中生效」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
