// 走位几何校验（lib/blockingCheck.js）的合成用例。
// 只测**纯函数** `checkBlocking()` / `repairBlockingPositions()`：不读真实任务、不跑 Blender、不碰 settings/data。
//
// 覆盖（用户 2026-11-16 定的四条规则）：
//   A 藏身/蹲伏点：正确贴台脚 → 通过；台子中段（不在靠相机一侧、且缺 anchor）→ 报错；站进家具投影 → 报错；
//   B 瞬移：相邻 key 速度超过上限 → 报错；
//   C/D 跨场景：没有 transition 且终点不在门口 → 分别报 C、D。
// 以及与修复有关的用例（用户 2026-11-18：A1–A4 是确定性几何，先修再判）：
//   ⑦ anchor 与 pos 不一致 → 改到 anchor 点；⑧ 藏身点在背面 → 挪到靠相机一侧；⑨ 嵌墙点 → 推出墙外；
//   ⑩ 修不动的保持原样、原判据照旧失败；⑪ 动作/朝向/时间不动；开关 repair:false 可关。
//
// 用法：node test/verify_blocking_check.mjs
import { checkBlocking, repairBlockingPositions } from "../lib/blockingCheck.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const codes = (r) => r.issues.map((x) => x.code);

// —— 合成空间：8×8 的房间，一张 0.85×2.0 的台子（中心 [0,-2.3]），左侧一排货架 ——
const space = {
  scene: "测试间",
  boxes: [
    { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
    { name: "左墙", center: [-4, 0, 1.5], size: [8, 0.3, 3], rotZ: 90, longAxis: "y" },
    { name: "台子", center: [0, -2.3, 0.425], size: [0.85, 2, 0.85], rotZ: 0, longAxis: "y" },
    { name: "货架", center: [-2.6, -2.3, 1.1], size: [1.8, 0.5, 2.2], rotZ: 90, longAxis: "y" },
  ],
};
// 相机在家具的 -Y 侧（靠镜头那一侧就是 -Y 一端）。
const cameras = [{ id: "cam-ref", pos: [0, -4.3, 1.7], lookAt: [0, -2.3, 1.05] }];

const plan = (keys, extra = {}) => ({
  scene: "测试间",
  picked: 1,
  segments: [{ index: 1, scene: "测试间", title: "藏身" }],
  proposals: [{ index: 1, blocks: [{ index: 1, blocking: [{ occupant: "甲", keys }] }] }],
  ...extra,
});

// ═══════════════ ① 正确贴台脚（靠相机一侧、距边缘 0.44m、anchor 与 pos 一致）→ 通过 ═══════════════
{
  const r = checkBlocking({
    scene: "测试间",
    space,
    cameras,
    plan: plan([{
      t: 0,
      pos: [-0.75, -3.6, 0],
      heading: 0,
      action: "Crouch_Idle_Loop",
      anchor: { box: "台子", side: "near-camera", offset: 0.3, along: -0.75 },
      why: "缩到靠镜头这一侧的台脚旁",
    }]),
  });
  check("① 正确贴台脚 → 通过", r.ok === true, JSON.stringify(r.issues.map((x) => x.message)));
  check("① 通过项数＝1、失败项数＝0", r.stats.checked === 1 && r.stats.passed === 1 && r.stats.failed === 0, JSON.stringify(r.stats));
}

// ═══════════════ ② 站在台子中段 + 没写 anchor → 报"不在靠相机一侧"与"缺 anchor" ═══════════════
{
  const r = checkBlocking({
    scene: "测试间",
    space,
    cameras,
    plan: plan([{
      t: 0,
      pos: [0.3, -1.2, 0],
      heading: 0,
      action: "Crouch_Idle_Loop",
      why: "躲到台子背面（相机看不到的那一侧）",
    }]),
  }, { repair: false });
  const c = codes(r);
  check("② 躲到家具背面 → 失败", r.ok === false);
  check("② 报「不在靠相机一侧」", c.includes("A2"), c.join(","));
  check("② 报「缺少 anchor」", c.includes("A4"), c.join(","));
}

// ═══════════════ ③ 站进家具水平投影内部 → 报 A3 ═══════════════
{
  const r = checkBlocking({
    scene: "测试间",
    space,
    cameras,
    plan: plan([{
      t: 0,
      pos: [0, -2.3, 0],
      heading: 0,
      action: "Crouch_Idle_Loop",
    }]),
  }, { repair: false });
  check("③ 落在台子投影内部 → 报 A3", codes(r).includes("A3"), codes(r).join(","));
}

// ═══════════════ ④ 瞬移：1 秒横穿 6m → 报 B ═══════════════
{
  const r = checkBlocking({
    scene: "测试间",
    space,
    cameras,
    plan: plan([
      { t: 0, pos: [-3, 2, 0], heading: 0, action: "Idle_Loop" },
      { t: 1, pos: [3, 2, 0], heading: 0, action: "Walk_Loop" },
    ]),
  });
  check("④ 1 秒 6m → 报瞬移 B", codes(r).includes("B"), codes(r).join(","));
}

// ═══════════════ ⑤ 跨场景：终点在死路尽头、下一段换场、没有 transition → 报 C 与 D ═══════════════
{
  const deadEnd = {
    scene: "死路",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "左墙", center: [-4, 0, 1.3], size: [8, 0.3, 2.6], rotZ: 90, longAxis: "y" },
      {
        name: "左墙前端的门", center: [-3.85, -1.9, 1], size: [1.2, 0.15, 2], rotZ: 90, longAxis: "y",
      },
      { name: "旧义体堆", center: [0, 1.4, 1.1], size: [2.8, 1.8, 2.2], rotZ: 0, longAxis: "x" },
    ],
  };
  const warehouse = {
    scene: "仓库",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "后墙", center: [0, 4, 1.3], size: [8, 0.3, 2.6], rotZ: 180, longAxis: "x" },
    ],
  };
  const r = checkBlocking({
    scenes: [
      {
        scene: "死路", space: deadEnd, cameras,
        plan: {
          scene: "死路", picked: 1,
          segments: [{ index: 1, scene: "死路", title: "跑到尽头" }],
          proposals: [{ index: 1, blocks: [{ index: 1, blocking: [{
            occupant: "甲",
            keys: [
              { t: 0, pos: [-1.9, -1.2, 0], heading: 0, action: "Sprint_Loop" },
              { t: 1, pos: [-1.9, 1.5, 0], heading: 0, action: "Idle_Loop" },
            ],
          }] }] }],
        },
      },
      {
        scene: "仓库", space: warehouse, cameras,
        plan: {
          scene: "仓库", picked: 1,
          segments: [{ index: 2, scene: "仓库", title: "进门" }],
          proposals: [{ index: 1, blocks: [{ index: 2, blocking: [{
            occupant: "甲",
            keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }],
          }] }] }],
        },
      },
    ],
  });
  const c = codes(r);
  check("⑤ 跨场缺 transition → 报 C", c.includes("C"), c.join(","));
  check("⑤ 死路尽头不在门口 → 报 D", c.includes("D"), c.join(","));
}

// ═══════════════ ⑥ 只校验本段：别的段写错不许把这一段一起卡死（用户 2026-11-17 实障）═══════════════
{
  const goodKeys = [{
    t: 0,
    pos: [-0.75, -3.6, 0],
    heading: 0,
    action: "Crouch_Idle_Loop",
    anchor: { box: "台子", side: "near-camera", offset: 0.3, along: -0.75 },
    why: "缩到靠镜头这一侧的台脚旁",
  }];
  // 第 2 段的蹲伏点故意写错（台子中段、没有 anchor）
  const badKeys = [{ t: 0, pos: [0, -1.4, 0], heading: 0, action: "Crouch_Idle_Loop", why: "蹲在台子中段" }];
  const multi = {
    scene: "测试间",
    picked: 1,
    segments: [
      { index: 1, scene: "测试间", title: "第一段" },
      { index: 2, scene: "测试间", title: "第二段" },
    ],
    proposals: [{
      index: 1,
      blocks: [
        { index: 1, blocking: [{ occupant: "甲", keys: goodKeys }] },
        { index: 2, blocking: [{ occupant: "乙", keys: badKeys }] },
      ],
    }],
  };
  const all = checkBlocking({ scene: "测试间", space, cameras, plan: multi }, { repair: false });
  check("⑥ 不传 onlySegment：第 2 段的问题会被看到", all.ok === false, JSON.stringify(codes(all)));
  const only1 = checkBlocking({ scene: "测试间", space, cameras, plan: multi }, { onlySegment: 1 });
  check("⑥ onlySegment=1：只看第 1 段 → 通过", only1.ok === true, JSON.stringify(only1.issues.map((x) => x.message)));
  check("⑥ onlySegment=1：只统计 1 项", only1.stats.checked === 1, JSON.stringify(only1.stats));
}

// ═══════════════ ⑦ anchor 与 pos 不一致 → 以 anchor 点为准；修复后判据通过 ═══════════════
{
  const anchorKey = () => ({
    t: 0,
    pos: [-0.75, -2.9, 0],
    heading: 12,
    action: "Crouch_Idle_Loop",
    anchor: { box: "台子", side: "near-camera", offset: 0.3, along: -0.75 },
    why: "缩到靠镜头这一侧的台脚旁",
  });
  const key = anchorKey();
  const block = { index: 1, blocking: [{ occupant: "甲", keys: [key] }] };
  const fix = repairBlockingPositions(block, { boxes: space.boxes, cameras, people: ["甲"] });
  const to = fix.repaired[0]?.to || [];
  check("⑦ anchor 不一致 → 记一条 A1-anchor",
    fix.repaired.length === 1 && fix.repaired[0].rule === "A1-anchor" && fix.repaired[0].actor === "甲" && fix.repaired[0].t === 0,
    JSON.stringify(fix.repaired));
  check("⑦ 被改到 anchor 解析出的点 (-0.75, -3.6)",
    Math.abs(to[0] - (-0.75)) < 1e-9 && Math.abs(to[1] - (-3.6)) < 1e-9 && to[2] === 0,
    JSON.stringify(to));
  check("⑦ 不改入参（原对象仍是旧坐标）", block.blocking[0].keys[0].pos[1] === -2.9);

  const r = checkBlocking({ scene: "测试间", space, cameras, plan: plan([anchorKey()]) });
  check("⑦ 先修复再判 → 通过", r.ok === true, JSON.stringify(r.issues.map((x) => x.message)));
  check("⑦ repairs 带场景与段号",
    r.repairs.length === 1 && r.repairs[0].scene === "测试间" && r.repairs[0].segment === 1 && r.repairs[0].rule === "A1-anchor",
    JSON.stringify(r.repairs));
  const off = checkBlocking({ scene: "测试间", space, cameras, plan: plan([anchorKey()]) }, { repair: false });
  check("⑦ repair:false → 原判据仍报 A4", off.ok === false && codes(off).includes("A4"), codes(off).join(","));
}

// ═══════════════ ⑧ 藏身点在家具背面 → 挪到靠相机一侧、且不在实体内 ═══════════════
{
  const key = { t: 0, pos: [0.3, -1.2, 0], heading: 0, action: "Crouch_Idle_Loop", why: "躲在台子背面" };
  const block = { index: 1, blocking: [{ occupant: "甲", keys: [key] }] };
  const fix = repairBlockingPositions(block, { boxes: space.boxes, cameras, people: ["甲"] });
  const to = fix.repaired[0]?.to || [];
  const inSolid = Math.abs(to[0] - 0) < 0.425 && Math.abs(to[1] - (-2.3)) < 1.0;
  check("⑧ 背面 → 挪到相机那一侧（-Y）",
    fix.repaired.length === 1 && fix.repaired[0].rule === "A2-camera-side" && to[1] < -3.3,
    JSON.stringify(fix.repaired));
  check("⑧ 新点不在台子水平投影内部", !inSolid, JSON.stringify(to));
  const gap = Math.hypot(Math.max(0, Math.abs(to[0]) - 0.425), Math.max(0, Math.abs(to[1] + 2.3) - 1.0));
  check("⑧ 新点距台子边缘落在 hideGap 区间（0.25–0.6m）", gap >= 0.25 - 1e-9 && gap <= 0.6 + 1e-9, `gap=${gap.toFixed(2)}`);

  const r = checkBlocking({ scene: "测试间", space, cameras, plan: plan([key]) });
  // 几何已修好（A2/A3 不再报）；但这条 key 本身没写 anchor——那是走位内容缺失，程序不伪造字段，
  //   原判据照旧如实报 A4，交给走位师补。
  const c = codes(r);
  check("⑧ 修复后几何判据 A2/A3 不再报", !c.includes("A2") && !c.includes("A3"), JSON.stringify(r.issues.map((x) => x.message)));
  check("⑧ 缺 anchor 仍如实报 A4（不伪造字段）", c.includes("A4"), c.join(","));
}

// ═══════════════ ⑨ 嵌墙点（复用 verify_positions_clamp 的用例）→ 推到墙外 ═══════════════
{
  const room = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "后墙", center: [0, 3.9, 1.5], size: [8, 0.2, 3], rotZ: 0 },
    ],
  };
  const block = {
    blocking: [{
      occupant: "壮硕男人",
      keys: [
        { t: 0, pos: [0, 3.85, 0], heading: 90, action: "Idle_Loop" },  // 嵌在后墙里
        { t: 2, pos: [1, 0, 0], heading: 45, action: "Walk_Loop" },      // 合法，不能动
      ],
    }],
  };
  const fix = repairBlockingPositions(block, { boxes: room.boxes, cameras: [], people: [] });
  const rec = fix.repaired[0] || {};
  const p = fix.block.blocking[0].keys[0].pos;
  check("⑨ 只修嵌墙的那一帧", fix.repaired.length === 1 && rec.t === 0 && rec.rule === "A3-wall-push", JSON.stringify(fix.repaired));
  const insideWall = Math.abs(p[0]) <= 4 && Math.abs(p[1] - 3.9) <= 0.1 && p[2] >= 0 && p[2] <= 3;
  check("⑨ 修复后不在后墙体内", !insideWall, JSON.stringify(p));
  check("⑨ 修复后离墙内表面 ≥ 0.45m",
    Math.abs(p[1] - 3.9) - 0.1 >= 0.45 - 1e-9, `d=${(Math.abs(p[1] - 3.9) - 0.1).toFixed(2)}`);
  const k1 = fix.block.blocking[0].keys[1];
  check("⑨ 原本合法的点一个都不动",
    k1.pos.every((v, i) => v === block.blocking[0].keys[1].pos[i]) && k1.heading === 45);
}

// ═══════════════ ⑩ 修不动的保持原样，原判据照旧失败（不伪造"已修好"）═══════════════
{
  // 没有相机定义 → 判不出"靠相机一侧"，修不动；原判据报"找不到相机定义"与"投影内部"。
  const key = { t: 0, pos: [0, -2.3, 0], heading: 0, action: "Crouch_Idle_Loop", why: "蹲在台子中段" };
  const block = { blocking: [{ occupant: "甲", keys: [key] }] };
  const fix = repairBlockingPositions(block, { boxes: space.boxes, cameras: [], people: ["甲"] });
  check("⑩ 没有相机方向 → 一条都不改",
    fix.repaired.length === 0 && fix.block.blocking[0].keys[0].pos.every((v, i) => v === key.pos[i]),
    JSON.stringify(fix.repaired));
  const r = checkBlocking({ scene: "测试间", space, cameras: [], plan: plan([key]) });
  const msgs = r.issues.map((x) => x.message).join("\n");
  check("⑩ 仍失败，且原因写清（相机/A2 与投影/A3）",
    r.ok === false && msgs.includes("找不到相机定义") && msgs.includes("水平投影内部"), msgs);

  // 整条路径穿墙不是"推个点"能修的：两端都不在墙里 → 一个坐标都不动。
  const crossed = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "隔墙", center: [0, 0, 1.5], size: [0.4, 8, 3], rotZ: 0 },
    ],
  };
  const path = {
    blocking: [{
      occupant: "乙",
      keys: [
        { t: 0, pos: [-1.5, 0, 0], heading: 90, action: "Walk_Loop" },
        { t: 1, pos: [1.5, 0, 0], heading: 90, action: "Walk_Loop" },
      ],
    }],
  };
  const pfix = repairBlockingPositions(path, { boxes: crossed.boxes, cameras: [], people: [] });
  check("⑩ 整条路径穿墙：不硬造坐标（0 条记账）",
    pfix.repaired.length === 0
    && pfix.block.blocking[0].keys.every((k, i) => k.pos.every((v, j) => v === path.blocking[0].keys[i].pos[j])),
    JSON.stringify(pfix.repaired));

  // 房间太窄（一整块实心墙占满地面）→ 推不出去，保持原样。
  const narrow = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [10, 10, 0.1], rotZ: 0 },
      { name: "整墙", center: [0, 0, 1.5], size: [10, 10, 3], rotZ: 0 },
    ],
  };
  const stuck = { blocking: [{ occupant: "丙", keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }] }] };
  const sfix = repairBlockingPositions(stuck, { boxes: narrow.boxes, cameras: [], people: [] });
  check("⑩ 房间太窄推不出去 → 不伪造（0 条记账）", sfix.repaired.length === 0, JSON.stringify(sfix.repaired));
}

// ═══════════════ ⑪ 只改 pos：动作/朝向/时间/其它字段原样 ═══════════════
{
  const key = {
    t: 1.5,
    pos: [0.3, -1.2, 0],
    heading: 33,
    action: "Crouch_Idle_Loop",
    why: "躲在台子背面",
    jump: true,
  };
  const fix = repairBlockingPositions({ index: 3, blocking: [{ occupant: "甲", keys: [key] }] },
    { boxes: space.boxes, cameras, people: ["甲"] });
  const k = fix.block.blocking[0].keys[0];
  check("⑪ 时间/朝向/动作/其它字段不变",
    k.t === 1.5 && k.heading === 33 && k.action === "Crouch_Idle_Loop" && k.why === "躲在台子背面" && k.jump === true,
    JSON.stringify(k));
  check("⑪ 只改了 xy（z 保持 0）", k.pos[2] === 0 && (k.pos[0] !== 0.3 || k.pos[1] !== -1.2), JSON.stringify(k.pos));
}

// ═══════════════ ⑫ 硬切边界（transitions.json）：不要求上一段末走到门口；转移标记写在前一段也算 ═══════════════
{
  // 上一段末停在死路尽头（离门 6m），边界是硬切 → 只认可"有转场设计"，不再报 C/D。
  const deadEnd = {
    scene: "死路",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "左墙前端的门", center: [-3.85, -1.9, 1], size: [1.2, 0.15, 2], rotZ: 90, longAxis: "y" },
      // 终点旁边的一堆体量：让 (-1.9,1.5) 落在"已经走到头"的范围内（与 ⑤ 同口径）
      { name: "旧义体堆", center: [0, 1.4, 1.1], size: [2.8, 1.8, 2.2], rotZ: 0, longAxis: "x" },
    ],
  };
  const warehouse = { scene: "仓库", boxes: [{ name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 }] };
  const warehouse2 = { scene: "仓库", boxes: [{ name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 }] };
  const scenes = [
    {
      scene: "死路", space: deadEnd, cameras,
      plan: {
        scene: "死路", picked: 1,
        segments: [{ index: 1, scene: "死路", title: "跑到尽头" }],
        proposals: [{ index: 1, blocks: [{
          index: 1,
          transition: { type: "door", via: "左墙前端的门", to: "仓库", at: 1 },
          blocking: [{ occupant: "甲", keys: [
            { t: 0, pos: [-1.9, -1.2, 0], heading: 0, action: "Sprint_Loop" },
            { t: 1, pos: [-1.9, 1.5, 0], heading: 0, action: "Idle_Loop" },
          ] }],
        }] }],
      },
    },
    {
      scene: "仓库", space: warehouse, cameras,
      plan: {
        scene: "仓库", picked: 1,
        segments: [{ index: 2, scene: "仓库", title: "进门" }],
        proposals: [{ index: 1, blocks: [{ index: 2, blocking: [{ occupant: "甲", keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }] }] }] }],
      },
    },
    {
      scene: "仓库", space: warehouse2, cameras,
      plan: {
        scene: "仓库", picked: 1,
        segments: [{ index: 3, scene: "仓库", title: "继续" }],
        proposals: [{ index: 1, blocks: [{ index: 3, blocking: [{ occupant: "甲", keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }] }] }] }],
      },
    },
  ];
  const cut = checkBlocking({ scenes }, { boundaries: [{ fromSegment: 1, toSegment: 2, fromScene: "死路", toScene: "仓库", technique: "硬切" }] });
  check("⑫ 硬切边界：停在死路尽头也不报 D、有转场设计不报 C", cut.ok === true, JSON.stringify(cut.issues.map((x) => x.message)));
  const cont = checkBlocking({ scenes }, { boundaries: [{ fromSegment: 1, toSegment: 2, fromScene: "死路", toScene: "仓库", technique: "动作承接" }] });
  check("⑫ 非硬切边界：仍要求终点在门口（报 D）", codes(cont).includes("D"), codes(cont).join(","));
  const other = checkBlocking({ scenes }, { onlySegment: 3 });
  check("⑫ onlySegment=3：不把第 1→2 段的问题算到别的段", other.ok === true, JSON.stringify(other.issues.map((x) => x.message)));
}

// ═══════════════ ⑬ 速度正好等于上限：不判瞬移（浮点容差）═══════════════
{
  const r = checkBlocking({
    scene: "测试间", space, cameras,
    plan: plan([
      { t: 0, pos: [-2.4, -2.3, 0], heading: 0, action: "Sprint_Loop" },
      { t: 1.2, pos: [1.8, -2.3, 0], heading: 0, action: "Idle_Loop" },   // 4.2m / 1.2s = 3.5
    ]),
  });
  check("⑬ 速度正好 3.5 m/s（上限）→ 不报瞬移", !codes(r).includes("B"), JSON.stringify(r.issues.map((x) => x.message)));
}

// ═══════════════ ⑭ 门板不是墙：藏在门后不被推走 ═══════════════
{
  const doorRoom = {
    scene: "门口",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [4, 4, 0.1], rotZ: 0 },
      // 门板：6cm 厚、1.5m 长，竖着立在 x=-0.5（与真实「后墙左侧的木门」同一口径）
      { name: "后墙左侧的木门", center: [-0.5, 0.75, 1], size: [0.06, 1.5, 2], rotZ: 0, longAxis: "y" },
    ],
  };
  const key = { t: 0, pos: [-0.25, 0.75, 0], heading: 0, action: "Crouch_Idle_Loop" };
  const fix = repairBlockingPositions({ blocking: [{ occupant: "甲", keys: [key] }] }, { boxes: doorRoom.boxes, cameras: [], people: [] });
  const k = fix.block.blocking[0].keys[0];
  check("⑭ 贴着门板站 → 不被当成墙推开", Math.abs(k.pos[0] + 0.25) < 1e-6, JSON.stringify(k.pos));
}

// ═══════════════ ⑮ anchor 这一侧站不下（两件家具只隔 0.4m）→ 自动换到能站的一侧 ═══════════════
{
  const tight = {
    scene: "仓库",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 10, 0.1], rotZ: 0 },
      { name: "左侧墙体", center: [-1.92, 0, 1.25], size: [0.26, 10, 2.5], rotZ: 90, longAxis: "y" },
      { name: "义体堆-10", center: [-1.2, 3.4, 0.5], size: [1, 0.4, 1], rotZ: 0 },
      { name: "义体堆-9", center: [-1.2, 2.6, 0.5], size: [1, 0.4, 1], rotZ: 0 },
    ],
  };
  const cams = [{ id: "cam", pos: [0, 1.2, 1.7], lookAt: [-1.2, 3.4, 1] }];
  const key = { t: 0, pos: [-0.3, 3.4, 0], heading: 0, action: "Crouch_Idle_Loop", anchor: { box: "义体堆-10", side: "near-camera", offset: 0.45, along: 0 } };
  const fix = repairBlockingPositions({ blocking: [{ occupant: "甲", keys: [key] }] }, { boxes: tight.boxes, cameras: cams, people: [] });
  const k = fix.block.blocking[0].keys[0];
  check("⑮ near-camera 一侧被相邻体量占住 → 换到 +x 侧（不搬进体量里）",
    k.pos[0] === -0.25 && k.pos[1] === 3.4 && k.anchor.side === "+x", JSON.stringify({ pos: k.pos, anchor: k.anchor }));
}

// ═══════════════ ⑯ anchor 只写整排名字 + along 写成绝对坐标（第 21 段实测写法）→ 补成具体那件、along 换算成相对值 ═══════════════
{
  const room = {
    scene: "仓库",
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 10, 0.1], rotZ: 0 },
      { name: "左侧义体堆-1", center: [-1.2, -3.8, 0.5], size: [1, 0.4, 1], rotZ: 0 },
      { name: "左侧义体堆-9", center: [-1.2, 2.6, 0.5], size: [1, 0.4, 1], rotZ: 0 },
      { name: "左侧义体堆-10", center: [-1.2, 3.4, 0.5], size: [1, 0.4, 1], rotZ: 0 },
      { name: "后墙左侧的木门", center: [-0.45, 3.9, 1], size: [0.06, 1.5, 2], rotZ: 0 },
    ],
  };
  const cams = [{ id: "cam", pos: [0, 1.2, 1.7], lookAt: [-0.45, 3.9, 1] }];
  const key = {
    t: 9, pos: [-0.64, 3.35, 0], heading: 270, action: "Crouch_Idle_Loop",
    anchor: { box: "左侧义体堆", side: "+x", offset: 0.5, along: 3.35 },
  };
  const fix = repairBlockingPositions({ blocking: [{ occupant: "甲", keys: [key] }] }, { boxes: room.boxes, cameras: cams, people: [] });
  const k = fix.block.blocking[0].keys[0];
  check("⑯ 整排名字 → 补成离站位最近的那一件（-10）", k.anchor.box === "左侧义体堆-10", JSON.stringify(k.anchor));
  check("⑯ along 绝对坐标 → 换算成相对偏移（-0.05）", Math.abs(k.anchor.along + 0.05) < 1e-6, JSON.stringify(k.anchor));
  check("⑯ 落点回到门内侧可站的位置", Math.abs(k.pos[0] + 0.2) < 1e-6 && Math.abs(k.pos[1] - 3.35) < 1e-6, JSON.stringify(k.pos));
  const r = checkBlocking({ scene: "仓库", space: room, cameras: cams, plan: plan([k]) });
  check("⑯ 修复后藏身判据通过", r.ok === true, JSON.stringify(r.issues.map((x) => x.message)));
}

// ═══════════════ ⑰ 两个走路的角色写到同一个坐标、且埋在家具里（用户 2026-11-29 第 10 段）═══════════════
//   要求：① 站/走的人不能被留在家具占地里；② 两人不能重叠；③ 优先一前一后（沿行进方向错开）。
{
  const room = { boxes: [
    { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1] },
    { name: "台子", center: [0, 0, 0.4], size: [1.0, 2.0, 0.8] },
  ] };
  const keys = () => [
    { t: 0, pos: [0, 0.8, 0], heading: 180, action: "Walk_Loop", why: "从门口往里走" },
    { t: 3, pos: [0, -0.8, 0], heading: 180, action: "Walk_Loop", why: "继续往里走" },
  ];
  const fx = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "甲", keys: keys() }, { occupant: "乙", keys: keys() }] },
    { boxes: room.boxes, cameras: [], people: [] },
  );
  const a = fx.block.blocking[0].keys;
  const b = fx.block.blocking[1].keys;
  const insideTable = (p) => Math.abs(p[0]) < 0.5 && Math.abs(p[1]) < 1.0;
  check("⑰ 站/走的人不再埋在家具占地里", [...a, ...b].every((k) => !insideTable(k.pos)),
    JSON.stringify([a[0].pos, b[0].pos]));
  const gaps = a.map((k, i) => Math.hypot(k.pos[0] - b[i].pos[0], k.pos[1] - b[i].pos[1]));
  check("⑰ 两人不再重叠（净距 ≥ 0.55m）", gaps.every((g) => g >= 0.55 - 1e-6), JSON.stringify(gaps.map((g) => Number(g.toFixed(2)))));
  check("⑰ 一前一后：沿行进方向错开约 0.75m", Math.abs(Math.abs(b[0].pos[1] - a[0].pos[1]) - 0.75) < 1e-6,
    `dy=${(b[0].pos[1] - a[0].pos[1]).toFixed(2)}`);
}

// ═══════════════ ⑱ A8：原文没有走位依据 → 不许凭空位移 ═══════════════
//   用户 2026-11-29 第 10 段：原文 74–79 句是两个人在台边对话，没有任何"走过来"；
//   走位表却从门口走到台前（白模里多走了一段）。没有走位动词时必须拉平，并把 Walking 动作改成待机。
{
  const block = {
    index: 1,
    blocking: [{
      occupant: "壮硕男人",
      keys: [
        { t: 0, pos: [-2.5, 4.25, 0], heading: 180, action: "Walk_Loop" },
        { t: 2.5, pos: [-2.5, 3.5, 0], heading: 180, action: "Walk_Loop" },
        { t: 5, pos: [-2.5, 2.85, 0], heading: 270, action: "Idle_Talking_Loop" },
      ],
    }],
  };
  const noWalk = repairBlockingPositions(
    block,
    { boxes: space.boxes, cameras: [], people: [] },
    { segment: 1, walkBySegment: { 1: false } },
  );
  const ks = noWalk.block.blocking[0].keys;
  check("⑱ 没有原文依据 → 三帧拉平到同一位置", ks.every((k) => Math.abs(k.pos[0] + 2.5) < 1e-6 && Math.abs(k.pos[1] - 2.85) < 1e-6),
    JSON.stringify(ks.map((k) => k.pos)));
  check("⑱ 位移动作改成待机（不在原地踏步）", ks.every((k) => !/walk/i.test(String(k.action))), JSON.stringify(ks.map((k) => k.action)));
  check("⑱ 修复记账写清规则", noWalk.repaired.some((r) => r.rule === "A8-walk-not-in-script"), JSON.stringify(noWalk.repaired.map((r) => r.rule)));

  // 原文有走位动词（"两人先走到最里面那排…"）→ 一段都不改
  const withWalk = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "壮硕男人", keys: block.blocking[0].keys.map((k) => ({ ...k })) }] },
    { boxes: space.boxes, cameras: [], people: [] },
    { segment: 2, walkBySegment: { 2: true } },
  );
  check("⑱ 原文有走位依据 → 位移保留", withWalk.repaired.every((r) => r.rule !== "A8-walk-not-in-script"));
}

// ═══════════════ ⑲ A10：同一条直走被拆成多个关键帧 → 合成一个（白模不再"移动两次"）═══════════════
{
  const fx = repairBlockingPositions(
    { index: 1, blocking: [{
      occupant: "壮硕男人",
      keys: [
        { t: 0, pos: [0, -4, 0], heading: 0, action: "Walk_Loop" },
        { t: 2, pos: [0, -2, 0], heading: 0, action: "Walk_Loop" },
        { t: 4, pos: [0, 0, 0], heading: 0, action: "Walk_Loop" },
      ],
    }] },
    { boxes: [], cameras: [], people: [] },
  );
  const ks = fx.block.blocking[0].keys;
  check("⑲ 中间同向同速关键帧被合并（3 → 2）", ks.length === 2, JSON.stringify(ks.map((k) => [k.t, k.pos])));
  check("⑲ 起点/终点和时长都不变", ks[0].t === 0 && ks[1].t === 4 && ks[1].pos[1] === 0, JSON.stringify(ks));
  check("⑲ 记账规则 A10", fx.repaired.some((r) => r.rule === "A10-merge-walk-keys"));

  // 中途停一下（同位置重复一帧）→ 不合并
  const stop = repairBlockingPositions(
    { index: 1, blocking: [{
      occupant: "甲",
      keys: [
        { t: 0, pos: [0, -4, 0], heading: 0, action: "Walk_Loop" },
        { t: 2, pos: [0, -2, 0], heading: 0, action: "Walk_Loop" },
        { t: 2.6, pos: [0, -2, 0], heading: 0, action: "Idle_Loop" },
        { t: 5, pos: [0, 0, 0], heading: 0, action: "Walk_Loop" },
      ],
    }] },
    { boxes: [], cameras: [], people: [] },
  );
  check("⑲ 中间有停顿时不合并", stop.block.blocking[0].keys.length === 4, JSON.stringify(stop.block.blocking[0].keys.map((k) => k.action)));

  // 真实形态：走 → 走 → 停下（最后一帧是 Idle）——中间那帧也必须合并，预演才只播一条走路动作
  const stopAtEnd = repairBlockingPositions(
    { index: 1, blocking: [{
      occupant: "壮硕男人",
      keys: [
        { t: 0, pos: [-2.5, 4.25, 0], heading: 180, action: "Walk_Loop" },
        { t: 2.5, pos: [-2.5, 3.5, 0], heading: 180, action: "Walk_Loop" },
        { t: 5, pos: [-2.5, 2.85, 0], heading: 270, action: "Idle_Talking_Loop" },
      ],
    }] },
    { boxes: [], cameras: [], people: [] },
  );
  const ks2 = stopAtEnd.block.blocking[0].keys;
  check("⑲ 走→走→停：中间帧被合并（3 → 2），只剩一段位移", ks2.length === 2, JSON.stringify(ks2.map((k) => [k.t, k.action])));
  check("⑲ 合并后仍停在最后一帧的位置", Math.abs(ks2[1].pos[1] - 2.85) < 1e-6, JSON.stringify(ks2.map((k) => k.pos)));
}

// ═══════════════ ⑳ A9：对话时两人朝向对上（不是"一个看远一个看近"）═══════════════
{
  const fx = repairBlockingPositions(
    { index: 1, blocking: [
      { occupant: "壮硕男人", keys: [
        { t: 0, pos: [0, 0, 0], heading: 270, action: "Idle_Talking_Loop" },
        { t: 3, pos: [0, 0, 0], heading: 270, action: "Idle_Talking_Loop" },
      ] },
      { occupant: "高个子女人", keys: [
        { t: 0, pos: [1.1, 0, 0], heading: 180, action: "Idle_Loop" },
        { t: 3, pos: [1.1, 0, 0], heading: 180, action: "Idle_Loop" },
      ] },
    ] },
    { boxes: [], cameras: [], people: [] },
    { segment: 1, dialogueBySegment: { 1: true }, faceEachOther: true },
  );
  const a = fx.block.blocking[0].keys[0];
  const b = fx.block.blocking[1].keys[0];
  // 男在 (-0) 看 +X → 90°；女在 +X 看 -X → 270°（口径：0=+Y、90=+X）
  check("⑳ 甲朝向对方（90°）", Math.abs(a.heading - 90) < 1e-6, `heading=${a.heading}`);
  check("⑳ 乙朝向对方（270°）", Math.abs(b.heading - 270) < 1e-6, `heading=${b.heading}`);
  check("⑳ 记账规则 A9", fx.repaired.filter((r) => r.rule === "A9-face-each-other").length >= 2,
    JSON.stringify(fx.repaired.map((r) => r.rule)));

  // **默认不改朝向**（用户 2026-12-03：背对说话/边干活边对身后说话都合法，程序不猜）
  const byDefault = repairBlockingPositions(
    { index: 1, blocking: [
      { occupant: "壮硕男人", keys: [{ t: 0, pos: [0, 0, 0], heading: 270, action: "Idle_Talking_Loop" }] },
      { occupant: "高个子女人", keys: [{ t: 0, pos: [1.1, 0, 0], heading: 180, action: "Idle_Loop" }] },
    ] },
    { boxes: [], cameras: [], people: [] },
    { segment: 1, dialogueBySegment: { 1: true } },
  );
  check("⑳ 默认不替内容改朝向（A9 关闭）",
    byDefault.repaired.every((r) => r.rule !== "A9-face-each-other")
    && byDefault.block.blocking[0].keys[0].heading === 270
    && byDefault.block.blocking[1].keys[0].heading === 180);

  // 没有台词依据 → 不动朝向
  const noDlg = repairBlockingPositions(
    { index: 1, blocking: [
      { occupant: "甲", keys: [{ t: 0, pos: [0, 0, 0], heading: 270, action: "Idle_Loop" }] },
      { occupant: "乙", keys: [{ t: 0, pos: [1.1, 0, 0], heading: 180, action: "Idle_Loop" }] },
    ] },
    { boxes: [], cameras: [], people: [] },
    { segment: 1, dialogueBySegment: { 1: false } },
  );
  check("⑳ 本段没有台词 → 不改朝向", noDlg.repaired.every((r) => r.rule !== "A9-face-each-other"));
}

// ═══════════════ ㉑ A11：换姿势的过渡窗口按动作本身给足（纯白模不再"一秒从台面跳到地面"）═══════════════
{
  const fx = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "宗馨薇", keys: [
      { t: 2, pos: [0, -2.35, 0.8], heading: 0, action: "Sit_Legs_Straight" },
      { t: 3.5, pos: [0.75, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" },
    ] }] },
    { boxes: space.boxes, cameras: [], people: [] },
  );
  const ks = fx.block.blocking[0].keys;
  check("㉑ 坐→蹲 1.5s 不够 → 起点提前到 0.7s（窗口 2.8s）", Math.abs(ks[0].t - 0.7) < 1e-6, JSON.stringify(ks.map((k) => k.t)));
  check("㉑ 终点时间不动（与台词/切点同步）", Math.abs(ks[1].t - 3.5) < 1e-6, JSON.stringify(ks.map((k) => k.t)));
  check("㉑ 记账规则 A11", fx.repaired.some((r) => r.rule === "A11-pose-duration" && /Sit|sit/i.test(String(r.note))));
  check("㉑ 时长写回走位表（fromPose/toPose/seconds/motion）",
    ks[0].fromPose === "sit" && ks[0].toPose === "crouch" && Math.abs(ks[0].seconds - 2.8) < 1e-6 && ks[0].motion === "pose",
    JSON.stringify({ from: ks[0].fromPose, to: ks[0].toPose, s: ks[0].seconds, m: ks[0].motion }));

  // 窗口本来就够 → 不动
  const ok = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "甲", keys: [
      { t: 0, pos: [0, -2.35, 0.8], heading: 0, action: "Sit_Legs_Straight" },
      { t: 3, pos: [0.75, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" },
    ] }] },
    { boxes: space.boxes, cameras: [], people: [] },
  );
  check("㉑ 3s 窗口足够 → 不改时间", ok.block.blocking[0].keys[0].t === 0);

  // 三段保持帧（同姿势同位置）→ 合并，过渡窗口回到 3.5s
  const hold = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "宗馨薇", keys: [
      { t: 0, pos: [0, -2.35, 0.8], heading: 0, action: "Sit_Legs_Straight" },
      { t: 1.2, pos: [0, -2.35, 0.8], heading: 0, action: "Sit_Legs_Straight" },
      { t: 2.2, pos: [0, -2.35, 0.8], heading: 90, action: "Sit_Legs_Straight" },
      { t: 3.5, pos: [0.75, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" },
    ] }] },
    { boxes: space.boxes, cameras: [], people: [] },
  );
  const hk = hold.block.blocking[0].keys;
  check("㉑ 同姿势同位置的保持帧合并、转身那帧保留（4 → 3）", hk.length === 3, JSON.stringify(hk.map((k) => [k.t, k.heading])));
  check("㉑ 合并后过渡窗口拉回 2.8s（sit 帧提前，crouch 仍在 3.5）", Math.abs(hk[2].t - 3.5) < 1e-6 && hk[1].t <= 0.8, JSON.stringify(hk.map((k) => k.t)));
  check("㉑ 记账规则 A14", hold.repaired.some((r) => r.rule === "A14-hold-merge"));
}

// ═══════════════ ㉒ A12：相邻两段接不上 → 接回上一段终点（8/9/10 躲避位置不再跳）═══════════════
{
  const prev = { pos: [0.45, -2.35, 0], anchor: { box: "台子", side: "+x", offset: 0.45, along: 0 } };
  const fx = repairBlockingPositions(
    { index: 10, blocking: [{ occupant: "宗馨薇", keys: [
      { t: 0, pos: [0, -1, 0], heading: 90, action: "Crouch_Idle_Loop" },
      { t: 3, pos: [0, -1, 0], heading: 90, action: "Crouch_Idle_Loop" },
    ] }] },
    { boxes: space.boxes, cameras: [], people: [] },
    { segment: 10, walkBySegment: { 10: false }, prevEnd: { 宗馨薇: prev } },
  );
  const ks = fx.block.blocking[0].keys;
  check("㉒ 本段没有走位依据 → 整段回到上一段终点",
    ks.every((k) => Math.abs(k.pos[0] - 0.45) < 1e-6 && Math.abs(k.pos[1] + 2.35) < 1e-6), JSON.stringify(ks.map((k) => k.pos)));
  check("㉒ anchor 按新落点反推（能精确解析回同一个点）",
    ks.every((k) => k.anchor && String(k.anchor.box).includes("台子") && Math.abs(k.anchor.offset - 0.025) < 0.01 && k.continuity === true),
    JSON.stringify(ks.map((k) => k.anchor)));
  check("㉒ 记账规则 A12", fx.repaired.some((r) => r.rule === "A12-continuity"));

  // 原文里有"逃出去"这种词，但这个人整块全是蹲/待机（没有走路动作）→ 仍然整块接回上一段终点
  const noLoco = repairBlockingPositions(
    { index: 9, blocking: [{ occupant: "宗馨薇", keys: [
      { t: 0, pos: [0.45, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" },
      { t: 5, pos: [0.45, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" },
    ] }] },
    { boxes: space.boxes, cameras: [], people: [] },
    { segment: 9, walkBySegment: { 9: true }, prevEnd: { 宗馨薇: prev } },
  );
  check("㉒ 没有走路动作 → 即使原文有「逃」字也整块接回",
    noLoco.block.blocking[0].keys.every((k) => Math.abs(k.pos[0] - 0.45) < 1e-6 && Math.abs(k.pos[1] + 2.35) < 1e-6),
    JSON.stringify(noLoco.block.blocking[0].keys.map((k) => k.pos)));

  // 已经接得上（同一位置）→ 不动
  const same = repairBlockingPositions(
    { index: 10, blocking: [{ occupant: "宗馨薇", keys: [{ t: 0, pos: [0.45, -2.35, 0], heading: 90, action: "Crouch_Idle_Loop" }] }] },
    { boxes: space.boxes, cameras: [], people: [] },
    { segment: 10, walkBySegment: { 10: false }, prevEnd: { 宗馨薇: prev } },
  );
  check("㉒ 接得上 → 一条修复都不记", same.repaired.length === 0, JSON.stringify(same.repaired));
}

// ═══════════════ ㉓ A13：原地走路 → 待机（白模不再原地踏步）═══════════════
{
  const fx = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "壮硕男人", keys: [
      { t: 0, pos: [-2.5, 4.25, 0], heading: 180, action: "Walk_Loop" },
      { t: 2, pos: [-2.5, 4.25, 0], heading: 97.8, action: "Idle_Talking_Loop" },
    ] }] },
    { boxes: [], cameras: [], people: [] },
  );
  const ks = fx.block.blocking[0].keys;
  check("㉓ 两帧同一位置 + Walk_Loop → 改成待机", ks[0].action === "Idle_Loop", ks[0].action);
  check("㉓ 记账规则 A13", fx.repaired.some((r) => r.rule === "A13-walk-in-place"));

  const moving = repairBlockingPositions(
    { index: 1, blocking: [{ occupant: "甲", keys: [
      { t: 0, pos: [0, 0, 0], heading: 0, action: "Walk_Loop" },
      { t: 2, pos: [0, 2, 0], heading: 0, action: "Idle_Loop" },
    ] }] },
    { boxes: [], cameras: [], people: [] },
  );
  check("㉓ 真的在走 → 保留 Walk_Loop", moving.block.blocking[0].keys[0].action === "Walk_Loop");
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 走位几何校验合成用例：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
