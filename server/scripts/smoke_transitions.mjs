// 期4转场Agent冒烟测试：换场点提取（纯逻辑），不碰 LLM/落盘。
// 运行：node scripts/smoke_transitions.mjs
import { collectTransitionPoints, alignTransitions, sceneNameKey, pickReusableTransitions } from "../lib/agents/transitions.js";
import { transitionBridgeMethods } from "../lib/job/transitionBridge.js";
import { normalizeRegistry } from "../lib/registries/schema.js";
import { JobManager } from "../lib/jobs.js";
import { transitionBridgeAlreadySettled } from "../lib/job/chains.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const seg = (scene, extra = {}) => ({ scene, ...extra });
const job = (segments) => ({ segments });
// 段的场景边界四字段（A13 产物，用户 2026-09-17 定稿）：换地点但人物接着演 → prevSceneVisible=true、
// spacesInSegment=本段场景 → 换场点因此是"换地点"这类（不是"新场景·重新定场"）
const segAt = (scene, extra = {}) => ({
  scene,
  openingSpace: scene,
  closingSpace: scene,
  spacesInSegment: scene ? [scene] : [],
  prevSceneVisible: true,
  continueFrom: "previous",
  ...extra,
});

// 场景名变化且人物接着演 → 换场点
let pts = collectTransitionPoints(job([segAt("客厅"), segAt("客厅"), segAt("街道"), segAt("街道"), segAt("天台")]));
check("两处换场", pts.length === 2);
check("客厅→街道", pts[0].segmentIndex === 2 && pts[0].fromScene === "客厅" && pts[0].toScene === "街道");
check("街道→天台", pts[1].segmentIndex === 4);

// 同场景 timeSkip → 也算换场（空镜转场）
pts = collectTransitionPoints(job([segAt("客厅"), segAt("客厅", { timeSkip: { kind: "fade" } })]));
check("timeSkip 同名换场", pts.length === 1 && pts[0].fromScene === "客厅" && pts[0].toScene === "客厅" && pts[0].timeSkip === true);

// 首段/空 scene 不产生换场
pts = collectTransitionPoints(job([segAt("客厅")]));
check("单段无换场", pts.length === 0);
pts = collectTransitionPoints(job([segAt(""), segAt("客厅"), segAt("街道")]));
check("空 scene 段跳过", pts.length === 1 && pts[0].segmentIndex === 2);

// —— 段内换场（回忆/想象闪回、出去又回来，用户 2026-09-17 定稿）——
// 它按"起点场景 → 本段切进去的场景 → 切回来的场景"三张展示（中间那张就是回忆场景图本身，
// 回忆是瞬回、硬切，不需要过场环境图）；而**紧接着它的下一段（第 4 段那类）不再是新场景、
// 不该再有转场卡**（用户：「第四段还是标记的转场？？？」「过场图实际上就应该是回忆出租屋那张图」）。
const memoryJob = () => ({
  segments: [
    segAt("义体铺"), // 0
    segAt("义体铺"), // 1
    // 2 ← 段内往返：开场在义体铺、闪回出租屋、又回义体铺
    {
      scene: "回忆·出租屋",
      openingSpace: "义体铺",
      closingSpace: "义体铺",
      spacesInSegment: ["义体铺", "回忆·出租屋", "义体铺"],
      prevSceneVisible: true,
      continueFrom: "previous",
    },
    segAt("义体铺"), // 3 ← 回程之后的延续：接第 3 段尾帧，不再有转场
  ],
});
pts = collectTransitionPoints(memoryJob());
check("段内闪回：只有那一段有换场卡，且带上往返（起点→回忆→切回来）",
  pts.length === 1
  && pts[0].segmentIndex === 2
  && pts[0].kind === "inSegmentChange"
  && pts[0].fromScene === "义体铺"
  && pts[0].toScene === "回忆·出租屋"
  && pts[0].returnScene === "义体铺"
  && pts[0].spaces.join("→") === "义体铺→回忆·出租屋→义体铺");
check("段内闪回之后的下一段：不再有转场卡（它是延续，不是新场景）",
  pts.every((p) => p.segmentIndex !== 3));

// 转场对必须与 A6 同源（曾经按"相邻段场景名不同"现场推，于是一段回忆的"切回来"被当成一次换场，
// 报「场次「回忆·出租屋 → 拆解铺台面」在转场表里没有条目」→ 白打回 A6 一轮）
check("转场对与 A6 同源：段内往返只产生一条换场对（没有「切回来」那条幻影转场）",
  transitionBridgeMethods.transitionPairs(memoryJob()).map((pair) => pair.key).join(",")
  === "义体铺→回忆·出租屋");

// —— 硬启动新场景（与上一段毫无关系，用户 2026-09-17）：也算一处换场（硬切），
// 起点取上一段结束场景，它会重新摆一张位置关系图 ——
pts = collectTransitionPoints({
  segments: [
    segAt("拆解铺台面"),
    {
      scene: "下水道深处",
      openingSpace: "下水道深处",
      closingSpace: "下水道深处",
      spacesInSegment: ["下水道深处"],
      prevSceneVisible: false,
      continueFrom: "hardCut",
    },
  ],
});
check("硬启动新场景：一处换场、kind=hardCut、起点是上一段结束场景",
  pts.length === 1 && pts[0].kind === "hardCut"
  && pts[0].fromScene === "拆解铺台面" && pts[0].toScene === "下水道深处");

// 老数据（没有场景边界四字段）：按"场景名变了"造换场点，但种类一律是 **sceneChange（换场·延续）**，
// 不是"新场景·重新定场"——首帧照旧接上一段尾帧、不重新摆位置关系图（行为与改动前一致）。
pts = collectTransitionPoints(job([seg("客厅"), seg("街道")]));
check("老数据没字段时：换场卡照旧产生，但种类是换场·延续（不会误判成要重新定场）",
  pts.length === 1 && pts[0].kind === "sceneChange"
  && pts[0].fromScene === "客厅" && pts[0].toScene === "街道");

// 归一化：segmentIndex 保留、非法手法回退硬切
const reg = normalizeRegistry("transitionRegistry", {
  transitions: [
    { segmentIndex: 2, fromScene: "客厅", toScene: "街道", technique: "声音先行", description: "雨声带入", reason: "手法依据：两场同雨" },
    { segmentIndex: 4, fromScene: "街道", toScene: "天台", technique: "任意发挥", description: "x", reason: "" },
  ],
});
check("segmentIndex 归一化保留", reg.transitions[0].segmentIndex === 2);
check("非法手法回退硬切", reg.transitions[1].technique === "硬切");

// —— 输出形状容错 + 对齐全（锁死实测事故：三次重试里两次报"缺少全部换场"、任务停拍）——
check("形状容错：裸数组也能收", normalizeRegistry("transitionRegistry", [{ fromScene: "客厅", toScene: "街道", technique: "硬切", description: "x", reason: "r" }]).transitions.length === 1);
check("形状容错：数组塞在别的键下也能收（items/list/entries…）", (() => {
  const one = [{ fromScene: "客厅", toScene: "街道", technique: "硬切", description: "x", reason: "r" }];
  return ["items", "list", "entries", "records", "transitionList"].every(
    (key) => normalizeRegistry("transitionRegistry", { [key]: one }).transitions.length === 1,
  );
})());

const points = [
  { segmentIndex: 2, fromScene: "客厅", toScene: "街道", timeSkip: false },
  { segmentIndex: 4, fromScene: "街道", toScene: "天台", timeSkip: false },
];
check("对齐：逐字同名直接对上", (() => {
  const pairs = alignTransitions(
    [
      { fromScene: "客厅", toScene: "街道", technique: "硬切", description: "x" },
      { fromScene: "街道", toScene: "天台", technique: "硬切", description: "y" },
    ],
    points,
  );
  return pairs.every((x) => x.entry) && !pairs.some((x) => x.alignedByOrder);
})());
check("对齐：名字完全不同、但条数相等时按顺序兜底配对（不再判成'全缺'）", (() => {
  const pairs = alignTransitions(
    [
      { fromScene: "屋内", toScene: "马路", technique: "硬切", description: "x" },
      { fromScene: "马路", toScene: "楼顶", technique: "硬切", description: "y" },
    ],
    points,
  );
  return pairs.every((x) => x.entry) && pairs.filter((x) => x.alignedByOrder).length === 2;
})());
check("对齐：条数不等时不乱配（少了就是少了，宁可报缺也不硬塞）", (() => {
  const pairs = alignTransitions([{ fromScene: "屋内", toScene: "马路", technique: "硬切", description: "x" }], points);
  return pairs[0].entry === null;
})());
check("对齐：模型把显示格式抄进场景名（「街道（第2段起）」）也能对上", (() => {
  const pairs = alignTransitions(
    [
      { fromScene: "客厅", toScene: "街道（第3段起）", technique: "硬切", description: "x" },
      { fromScene: "街道", toScene: "天台（第5段起）", technique: "硬切", description: "y" },
    ],
    points,
  );
  return pairs.every((x) => x.entry) && !pairs.some((x) => x.alignedByOrder);
})());
check("名字归一：去括号补充与空白，不碰场景名本身", () => {
  return (
    sceneNameKey("回忆·出租屋（第3段起）") === "回忆·出租屋" &&
    sceneNameKey("雾港窄巷 (第14段起)") === "雾港窄巷" &&
    sceneNameKey(" 黑市拆解铺 ") === "黑市拆解铺"
  );
});

// —— 复用打标（锁死实测事故：每次恢复任务都把未人工确认的换场重设计一遍）——
const fullEntries = [
  { segmentIndex: 2, fromScene: "客厅", toScene: "街道", technique: "硬切", description: "推门接街景", reason: "节奏需要" },
  { segmentIndex: 4, fromScene: "街道", toScene: "天台", technique: "视线引导", description: "抬头摇上" },
];
check("复用：对得上且内容完整的条目直接复用（不再每次恢复重设计）", () => {
  const kept = pickReusableTransitions(points, fullEntries);
  return kept.size === 2;
});
check("复用：条目场景名带显示装饰也能对上（去装饰归一）", () => {
  const decorated = [
    { segmentIndex: 2, fromScene: "客厅", toScene: "街道（第3段起）", technique: "硬切", description: "推门接街景", reason: "节奏需要" },
  ];
  return pickReusableTransitions(points, decorated).size === 1;
});
check("复用：换场点变了（场景名对不上）必须重设计", () => {
  const stale = [{ segmentIndex: 2, fromScene: "客厅", toScene: "海边", technique: "硬切", description: "x", reason: "y" }];
  return pickReusableTransitions(points, stale).size === 0;
});
check("复用：打回重做/门未过时一律不复用", () => {
  return points.every((p) => pickReusableTransitions(points, fullEntries, { mustRedesign: true }).size === 0);
});
check("复用：内容不完整（缺描述/手法非法/硬切缺理由）不复用", () => {
  const bad = [
    { segmentIndex: 2, fromScene: "客厅", toScene: "街道", technique: "硬切", description: "x" },
    { segmentIndex: 2, fromScene: "客厅", toScene: "街道", technique: "乱写", description: "x", reason: "y" },
    { segmentIndex: 2, fromScene: "客厅", toScene: "街道", technique: "硬切", description: "", reason: "y" },
  ];
  return bad.every((entry) => pickReusableTransitions(points, [entry]).size === 0);
});

// —— 转场确认门的「驳回重画」状态必须写回门条目（与位置图门同口径）——
// 用户实测：「我驳回重新生成位置关系图，那个弹窗居然不消失」——根因是驳回后只设了内存里的 gate.redoing，
// 门条目（awaitingTransitionConfirms，客户端唯一的渲染来源，且与位置图门共用同一张浮层）一个字段都没动，
// 卡片就停在被驳回的那张图上。这里把「开始 / 成功 / 失败」三段回写逐条钉住。
{
  const manager = new JobManager();
  manager.schedulePersist = () => {};
  const jobId = `smoke_transitions_gate_${Date.now().toString(36)}`;
  const job = {
    id: jobId,
    status: "running",
    createdAt: new Date().toISOString(),
    events: [],
    listeners: new Set(),
    images: [],
    cancelled: false,
    controller: new AbortController(),
    // 故意指向一个不可能有服务的端口：驳回重画必须快速失败——测试不碰真机、更不会真出一张图
    settings: { imageComfyui: { baseUrl: "http://127.0.0.1:1" } },
    options: {},
  };
  manager.jobs.set(jobId, job);
  const label = "过渡·冒烟甲→冒烟乙";
  const pending = manager
    .awaitTransitionConfirm(job, {
      pair: { from: "冒烟甲", to: "冒烟乙" },
      label,
      image: { id: "bridge-img-1", url: "/media/bridge1.png", label },
      bridgeName: "冒烟通道",
    })
    .then(() => null);
  await tick();
  check("转场门：挂门后条目带重做态字段（客户端浮层据此切卡片/禁用按钮）",
    job.awaitingTransitionConfirms.length === 1
    && job.awaitingTransitionConfirms[0].redoing === false
    && job.awaitingTransitionConfirms[0].redoError === "");
  manager.setTransitionGateRedoState(job, job.transitionGates[0], { redoing: true, error: "" });
  check("转场门：驳回重画期间门条目 redoing=true（卡片才不会停在被驳回的那张图上）",
    job.awaitingTransitionConfirms[0].redoing === true
    && job.awaitingTransitionConfirms[0].imageId === "bridge-img-1");
  manager.setTransitionGateRedoState(job, job.transitionGates[0], { redoing: false, error: "重画失败：节点不可达" });
  check("转场门：重画失败把原因写回门条目并回到可操作态（不卡在重画中）",
    job.awaitingTransitionConfirms[0].redoing === false
    && /重画失败/.test(job.awaitingTransitionConfirms[0].redoError));
  manager.refreshTransitionConfirmContext(job, {
    gate: job.transitionGates[0],
    image: { id: "bridge-img-2", url: "/media/bridge2.png", label },
  });
  check("转场门：换图刷新按 gateId 定位，卡片切到新图、次数+1、清掉重做态与失败原因",
    job.awaitingTransitionConfirms[0].imageId === "bridge-img-2"
    && job.awaitingTransitionConfirms[0].attempts === 2
    && job.awaitingTransitionConfirms[0].redoing === false
    && job.awaitingTransitionConfirms[0].redoError === ""
    && job.transitionGates[0].imageId === "bridge-img-2");
  // 真走一遍 resolveTransitionConfirm 的驳回分支：开始态必须**同步**写回门条目（不等重画结果）
  await manager.resolveTransitionConfirm(jobId, { action: "redo" });
  check("转场门：点驳回后门条目立刻变 redoing（服务端开始态回写，不靠后台自觉）",
    job.awaitingTransitionConfirms[0].redoing === true
    && job.awaitingTransitionConfirms[0].imageId === "bridge-img-2");
  let failedRedo = false;
  for (let i = 0; i < 100 && !failedRedo; i += 1) {
    await tick(100);
    failedRedo = /重画失败/.test(job.awaitingTransitionConfirms[0].redoError || "");
  }
  check("转场门：重画链路失败（图片节点不可达）后原因写回门条目，不卡在重画中",
    failedRedo && job.awaitingTransitionConfirms[0].redoing === false);
  manager.resolveTransitionConfirm(jobId, { action: "skip" });
  await pending;
}

// —— 人工驳回重画出来的那版过渡图**不得**被"同一产物"快路径当成已落实放行 ——
// 转场复核重跑（会签打回 A6 之后）是按 label（过渡·A→B）找已有过渡图的，而重画版的 label 与上一版
// 一模一样、没人拍板过：直接当"过渡空间已落实"放行，用户看到的就是自己刚驳回的那张图
// （位置图门是同一个毛病，判据见 chains.js positionProductAlreadyVerified / transitionBridgeAlreadySettled）。
check("转场快路径：人工驳回后重抽的那一版（redoAt）必须重新挂门，不得当已落实产物放行",
  transitionBridgeAlreadySettled({ humanConfirmed: false, redoAt: "2026-09-15T00:00:00.000Z" }) === false);
check("转场快路径：人拍板确认过的过渡图直接复用（不再重复确认）",
  transitionBridgeAlreadySettled({ humanConfirmed: true, redoAt: "2026-09-15T00:00:00.000Z" }) === true);
check("转场快路径：普通首次生成的过渡图不重复挂门（回归护栏，行为与改动前一致）",
  transitionBridgeAlreadySettled({}) === true
  && transitionBridgeAlreadySettled({ humanConfirmed: false, redoAt: "" }) === true);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
