import assert from "node:assert/strict";
import {
  doorBounds,
  insideDoorZone,
  classifyDoorPosition,
  nearestDoor,
  constrainDoorLayout,
  normalizeBlockingLayout,
} from "../server/lib/blocking.js";
import { numericPositionCheck } from "../server/lib/positionImage.js";

// 场景：卷帘门 x=65 y=38 w=22 hTop=18 → 门洞矩形 x[54,76] y[18,38]
const door = { name: "卷帘门", x: 65, y: 38, w: 22, hTop: 18, type: "door" };
const layout = {
  characters: [
    { name: "磨刀人", x: 68, y: 24, floorX: 70, floorY: 85, insideDoor: true, pose: "standing", rotation: 0 },
    { name: "女一", x: 35, y: 62, floorX: 30, floorY: 45, pose: "lying", rotation: 270 },
  ],
  anchors: [door, { name: "拆解台", x: 46, y: 70, type: "table" }],
};

// ── 1. doorBounds ────────────────────────────────
{
  const b = doorBounds(door);
  assert.deepEqual(b, { x0: 54, x1: 76, y0: 18, y1: 38 }, "门洞矩形计算");
  assert.equal(doorBounds({ name: "拆解台", x: 46, y: 70, type: "table" }), null, "非门锚点无矩形");
  assert.equal(doorBounds({ name: "旧门", x: 60, y: 40, type: "door" }), null, "缺 w/hTop 的旧门锚点降级为 null");
  assert.equal(doorBounds({ name: "门", x: 60, y: 40, w: 200, hTop: 10 }), null, "w 超范围判无效");
  console.log("✓ doorBounds 矩形/降级/无效值");
}

// ── 2. insideDoorZone 与 classifyDoorPosition ─────────────────
{
  const b = doorBounds(door);
  const zone = insideDoorZone(b);
  // 洞高 20：y ∈ [18+2, 38-6] = [20,32]；x ∈ [54+1.76, 76-1.76] ≈ [55.8,74.2]
  assert.ok(zone.y0 >= b.y0 && zone.y1 <= b.y1, "合法区在门洞内");
  assert.equal(classifyDoorPosition({ x: 65, y: 26 }, b), "inside", "门洞中部偏上＝门内");
  assert.equal(classifyDoorPosition({ x: 65, y: 36 }, b), "at-doorway", "洞口下沿＝门口");
  assert.equal(classifyDoorPosition({ x: 90, y: 26 }, b), "outside", "矩形外＝门外");
  assert.equal(classifyDoorPosition({ x: 55, y: 19 }, b), "at-doorway", "洞内但贴上沿（门楣带）＝门口级");
  console.log("✓ classifyDoorPosition 三态判定（inside/at-doorway/outside）");
}

// ── 3. nearestDoor ────────────────────────────────
{
  const twoDoors = {
    characters: [],
    anchors: [door, { name: "后门", x: 20, y: 30, w: 16, hTop: 12, type: "door" }],
  };
  assert.equal(nearestDoor(twoDoors, { x: 68, y: 24 })?.x0, 54, "近门=卷帘门");
  assert.equal(nearestDoor(twoDoors, { x: 18, y: 28 })?.x0, 12, "近门=后门");
  assert.equal(nearestDoor({ characters: [], anchors: [] }, { x: 50, y: 50 }), null, "无门返回 null");
  console.log("✓ nearestDoor 多门就近");
}

// ── 4. constrainDoorLayout：门外/门口坐标钳进门内合法区 ─────────────────
{
  const bad = {
    characters: [
      { name: "磨刀人", x: 88, y: 22, floorX: 90, floorY: 80, insideDoor: true, pose: "standing", h: 0 },
      { name: "门口君", x: 65, y: 37, floorX: 65, floorY: 70, insideDoor: true, pose: "standing", h: 0 },
      { name: "女一", x: 35, y: 62, floorX: 30, floorY: 45, pose: "lying" },
    ],
    anchors: [door],
  };
  const fixed = constrainDoorLayout(bad);
  const grinder = fixed.characters[0];
  const doorwayMan = fixed.characters[1];
  assert.ok(grinder.x >= 55 && grinder.x <= 75, `门外坐标钳进门洞（x=${grinder.x}）`);
  assert.ok(grinder.y >= 20 && grinder.y <= 32, `钳到深处侧（y=${grinder.y}）`);
  assert.ok(doorwayMan.y < 37, `门口坐标被推离洞口（y=${doorwayMan.y}）`);
  assert.equal(fixed.characters[2].x, 35, "非门内人物不动");
  assert.ok(fixed.doorConstrained?.length >= 2, "记录钳制明细");
  const ok = constrainDoorLayout(layout);
  assert.equal(ok.characters[0].x, 68, "已在合法区不动");
  assert.equal(ok.doorConstrained, undefined, "无钳制不留字段");
  const noDoor = constrainDoorLayout({ characters: bad.characters, anchors: [{ name: "台", x: 40, y: 60, type: "table" }] });
  assert.equal(noDoor.characters[0].x, 88, "无门洞几何时不动（降级语义判定）");
  console.log("✓ constrainDoorLayout 钳制/豁免/降级");
}

// ── 5. numericPositionCheck 门几何判定 ─────────────────
{
  // 估计站在门口（y=36 洞口近端）→ 报"站在门口挡门洞"，非坐标偏差
  const atDoor = numericPositionCheck(layout, [
    { name: "磨刀人", x: 65, y: 36 },
    { name: "女一", x: 35, y: 62 },
  ]);
  assert.equal(atDoor.ok, false, "站门口应不通过");
  assert.match(atDoor.issues, /站在门口挡门洞/);
  assert.match(atDoor.feedback, /门洞开口里靠深处/);
  assert.ok(!/站位坐标偏差/.test(atDoor.issues), "门内人物不做 ±12 坐标偏差判定（几何判定替代）");

  // 估计在门外 → 报"在门外"
  const outside = numericPositionCheck(layout, [
    { name: "磨刀人", x: 90, y: 24 },
    { name: "女一", x: 35, y: 62 },
  ]);
  assert.equal(outside.ok, false);
  assert.match(outside.issues, /判定在门外/);

  // 估计在门洞深处合法区 → 通过
  const inside = numericPositionCheck(layout, [
    { name: "磨刀人", x: 66, y: 26 },
    { name: "女一", x: 35, y: 62 },
  ]);
  assert.equal(inside.ok, true, "门内合法区应通过");

  // 没勾 insideDoor 的人物照旧走 ±12 容差
  const plain = numericPositionCheck(layout, [{ name: "女一", x: 60, y: 62 }]);
  assert.equal(plain.ok, false);
  assert.match(plain.issues, /站位坐标偏差/);

  // 视觉模型漏报 positions → 跳过（不误杀）
  assert.equal(numericPositionCheck(layout, []).ok, true);
  console.log("✓ numericPositionCheck 门几何判定替代语义猜测");
}

// ── 6. normalizeBlockingLayout 保留字段 ─────────────────
{
  const normalized = normalizeBlockingLayout(
    {
      characters: [
        { name: "磨刀人", x: 68, y: 24, rotation: 0, pose: "standing", insideDoor: true },
        { name: "女一", x: 35, y: 62, rotation: 270, pose: "lying" },
      ],
      anchors: [
        { name: "卷帘门", x: 65, y: 38, w: 22, hTop: 18, type: "door", size: [1.6, 0.2, 2.05] },
        { name: "木门", x: 20, y: 30, type: "door" },
        { name: "拆解台", x: 46, y: 70, w: 30, hTop: 50, type: "table" },
      ],
    },
    ["磨刀人", "女一"],
    { screenFirst: true },
  );
  assert.equal(normalized.characters[0].insideDoor, true, "insideDoor 保留");
  assert.equal(normalized.characters[1].insideDoor, undefined, "未标记不出现");
  const doorAnchor = normalized.anchors.find((item) => item.name === "卷帘门");
  assert.equal(doorAnchor.w, 22, "门锚点 w 保留");
  assert.equal(doorAnchor.hTop, 18, "门锚点 hTop 保留");
  assert.equal(doorAnchor.type, "door");
  const woodDoor = normalized.anchors.find((item) => item.name === "木门");
  assert.equal(woodDoor.w, undefined, "缺 w/hTop 的门锚点不造假数据");
  const table = normalized.anchors.find((item) => item.name === "拆解台");
  assert.equal(table.w, undefined, "非门锚点不收 w/hTop（即使误填）");
  console.log("✓ normalizeBlockingLayout 字段保留与过滤");
}

// ── 7. normalize + constrain 组合（生成路径真实形态）────────────
{
  const combined = constrainDoorLayout(
    normalizeBlockingLayout(
      {
        characters: [
          { name: "磨刀人", x: 80, y: 20, rotation: 0, pose: "standing", insideDoor: true },
        ],
        anchors: [{ name: "卷帘门", x: 65, y: 38, w: 22, hTop: 18, type: "door" }],
      },
      ["磨刀人"],
      { screenFirst: true },
    ),
  );
  const char = combined.characters[0];
  assert.ok(char.x <= 75, `组合钳制生效（x=${char.x}）`);
  assert.ok(Number.isFinite(char.floorX), "floor 坐标同步反解");
  console.log("✓ normalize+constrain 生成路径组合");
}

// ── 8. w/hTop 兜底推导：视觉模型没输出门洞参数但有 3D 尺寸 ─────────────────
{
  const normalized = normalizeBlockingLayout(
    {
      characters: [
        { name: "磨刀人", floorX: 50, floorY: 74, floorRotation: 0, pose: "standing", insideDoor: true },
        { name: "门外客", floorX: 20, floorY: 40, floorRotation: 90, pose: "standing" },
      ],
      anchors: [
        // 1.2m 宽 2.05m 高的门在 floor(50,62)：经名义相机投影 → 画面矩形 x[47,53] y[19,37]
        { name: "内门", floorX: 50, floorY: 62, type: "door", size: [1.2, 0.2, 2.05] },
      ],
    },
    ["磨刀人", "门外客"],
  );
  const derived = normalized.anchors[0];
  assert.equal(derived.w, 6, `3D 尺寸应推导出门洞宽 w=6（实际 ${derived.w}）`);
  assert.equal(derived.hTop, 19, `门楣投影应得 hTop=19（实际 ${derived.hTop}）`);
  assert.deepEqual(doorBounds(derived), { x0: 47, x1: 53, y0: 19, y1: 37 }, "推导矩形与名义相机一致");
  const combined = constrainDoorLayout(normalized);
  assert.equal(combined.characters[0].x, 50, "门内人物已在合法区不动");
  assert.equal(combined.characters[0].y, 30, "floor(50,74) 应落在门内合法区 y=30");
  assert.equal(combined.characters[1].x, normalized.characters[1].x, "非门内人物不受推导影响");
  assert.equal(combined.characters[1].floorX, 20, "非门内人物 floor 坐标不变");

  // 无 3D 尺寸且无 w/hTop → 仍降级（不造假数据）
  const bare = normalizeBlockingLayout(
    { characters: [{ name: "路人", floorX: 30, floorY: 40, pose: "standing" }], anchors: [{ name: "木门", floorX: 50, floorY: 60, type: "door" }] },
    ["路人"],
  );
  assert.equal(bare.anchors[0].w, undefined, "无尺寸无参数不推导");

  // 已有 w/hTop 时 3D 尺寸不覆盖显式值
  const explicit = normalizeBlockingLayout(
    { characters: [{ name: "路人", floorX: 30, floorY: 40, pose: "standing" }], anchors: [{ name: "内门", floorX: 50, floorY: 62, type: "door", size: [1.2, 0.2, 2.05], w: 20, hTop: 15 }] },
    ["路人"],
  );
  assert.equal(explicit.anchors[0].w, 20, "显式 w 优先于推导");
  console.log("✓ w/hTop 兜底推导（3D 尺寸→名义相机投影矩形，显式值优先）");
}

console.log("门洞几何（门里门外确定性判定）回归测试全部通过");
