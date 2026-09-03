import assert from "node:assert/strict";
import { normalizeBlockingLayout, blockingFingerprint, layoutToText, layoutToFloorText } from "../server/lib/blocking.js";
import { worldFromPercent, percentFromWorld, charFloor, anchorFloor, anchorTopHeightAt, inferAnchorSpec } from "../src/three/sceneBuilder.js";
import { floorToScreen, screenToFloor, projectRotation, depthFromFloorY, migrateLayoutProjection } from "../shared/layoutProjection.js";

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log("blocking 双坐标数据模型");

ok("旧数据（无 floor 字段）自动兜底：floorX=x、floorY=100-y（画面上=深处，俯视下=近处，方向反转）、floorRotation=rotation", () => {
  const layout = normalizeBlockingLayout({
    characters: [{ name: "张三", x: 30, y: 60, rotation: 90, pose: "standing", depth: "midground" }],
    anchors: [{ name: "床", x: 50, y: 40, type: "bed" }],
  });
  assert.equal(layout.characters[0].floorX, 30);
  assert.equal(layout.characters[0].floorY, 40);
  assert.equal(layout.characters[0].floorRotation, 90);
  assert.equal(layout.anchors[0].floorX, 50);
  assert.equal(layout.anchors[0].floorY, 60);
});

ok("躺姿旧数据兜底：floorHeadDirection=headDirection", () => {
  const layout = normalizeBlockingLayout({
    characters: [{ name: "李四", x: 46, y: 62, rotation: 0, pose: "lying", headDirection: 270, lyingFace: "up" }],
  });
  assert.equal(layout.characters[0].floorHeadDirection, 270);
});

ok("新数据 floor 权威：画面坐标由名义相机透视投影重算（x/y 输入被忽略），两视图同源", () => {
  const layout = normalizeBlockingLayout({
    characters: [{ name: "王五", x: 30, y: 60, floorX: 55, floorY: 20, rotation: 90, floorRotation: 170, pose: "standing" }],
  });
  const projected = floorToScreen(55, 20);
  assert.equal(layout.characters[0].floorX, 55);
  assert.equal(layout.characters[0].floorY, 20);
  assert.equal(layout.characters[0].floorRotation, 170);
  assert.equal(layout.characters[0].rotation, 170);
  assert.equal(layout.characters[0].x, projected.x);
  assert.equal(layout.characters[0].y, projected.y);
  assert.equal(layout.characters[0].depth, "foreground");
});

ok("旧数据（无 floor）画面坐标保持原值不被投影污染", () => {
  const layout = normalizeBlockingLayout({
    characters: [{ name: "甲", x: 30, y: 60, rotation: 90, pose: "standing" }],
  });
  assert.equal(layout.characters[0].x, 30);
  assert.equal(layout.characters[0].y, 60);
  assert.equal(layout.characters[0].rotation, 90);
});

ok("投影几何：近处(floorY小)在画面下半、深处(floorY大)在画面上半、左小右大；近处拉伸深处压缩（斜视角照片特征）", () => {
  const near = floorToScreen(50, 10);
  const far = floorToScreen(50, 90);
  const left = floorToScreen(10, 50);
  const right = floorToScreen(90, 50);
  assert.ok(near.y > 50, `近处应在画面下半（实际 y=${near.y}）`);
  assert.ok(far.y < 50, `深处应在画面上半（实际 y=${far.y}）`);
  assert.ok(left.x < 50, `左侧应在画面左半（实际 x=${left.x}）`);
  assert.ok(right.x > 50, `右侧应在画面右半（实际 x=${right.x}）`);
  assert.ok(right.x > left.x);
  // 透视非均匀：近处段（floorY 0-50）占画面纵向比深处段（50-100）更大
  const nearSpan = floorToScreen(50, 0).y - floorToScreen(50, 50).y;
  const farSpan = floorToScreen(50, 50).y - floorToScreen(50, 100).y;
  assert.ok(nearSpan > farSpan, `近处段(${nearSpan})应大于深处段(${farSpan})——照片透视特征`);
  // 深处横向向中心收敛：同 floorX 偏移，深处的画面横向偏移小于近处
  const nearHalfSpan = floorToScreen(80, 20).x - floorToScreen(20, 20).x;
  const farHalfSpan = floorToScreen(80, 80).x - floorToScreen(20, 80).x;
  assert.ok(nearHalfSpan > farHalfSpan, `深处横向应收敛（近${nearHalfSpan} vs 深${farHalfSpan}）`);
});

ok("全域在画：地板 0-100 任意点位投影都在画面 0-100 内（2D 标注永不出画）", () => {
  for (let fy = 0; fy <= 100; fy += 5) {
    for (let fx = 0; fx <= 100; fx += 5) {
      const s = floorToScreen(fx, fy, 0);
      assert.ok(
        s.x >= 0 && s.x <= 100 && s.y >= 0 && s.y <= 100,
        `floor(${fx},${fy}) 投影出画：screen(${s.x},${s.y})`,
      );
    }
  }
  // 近处人物（旧机位出画的场景）：floorY=10 必须落在画面内
  const nearChar = floorToScreen(59, 10, 0);
  assert.ok(nearChar.y <= 100, `floorY=10 的人物不应出画（实际 y=${nearChar.y}）`);
  assert.ok(nearChar.y > 75, `floorY=10 的人物应在画面下部（实际 y=${nearChar.y}）`);
});

ok("投影往返一致：screenToFloor(floorToScreen(f)) ≈ f（地面点）", () => {
  for (const [fx, fy] of [[50, 50], [20, 80], [75, 30], [90, 15], [12, 65]]) {
    const screen = floorToScreen(fx, fy);
    const back = screenToFloor(screen.x, screen.y);
    assert.ok(back, `${fx},${fy} 反解不应为空`);
    assert.ok(Math.abs(back.x - fx) <= 2, `x 往返偏差 ${Math.abs(back.x - fx)}`);
    assert.ok(Math.abs(back.y - fy) <= 2, `y 往返偏差 ${Math.abs(back.y - fy)}`);
  }
});

ok("projectRotation 恒等（线性映射无偏航）；depthFromFloorY 按俯视纵深派生", () => {
  assert.equal(projectRotation(170), 170);
  assert.equal(depthFromFloorY(10), "foreground");
  assert.equal(depthFromFloorY(50), "midground");
  assert.equal(depthFromFloorY(90), "background");
});

ok("参照物上限提升到 8 个", () => {
  const anchors = Array.from({ length: 10 }, (_, i) => ({ name: `家具${i}`, x: 10 * i, y: 50 }));
  const layout = normalizeBlockingLayout({ characters: [{ name: "甲", x: 50, y: 50 }], anchors });
  assert.equal(layout.anchors.length, 8);
});

ok("指纹包含 floor 坐标：仅改 floor 也会变", () => {
  const base = { characters: [{ name: "甲", x: 50, y: 50, rotation: 0 }], anchors: [] };
  const f1 = blockingFingerprint(normalizeBlockingLayout(base), "scene1");
  const moved = { characters: [{ name: "甲", x: 50, y: 50, rotation: 0, floorX: 20, floorY: 80 }], anchors: [] };
  const f2 = blockingFingerprint(normalizeBlockingLayout(moved), "scene1");
  assert.notEqual(f1, f2);
});

ok("layoutToText 仍为画面语义（不混入平面字样）", () => {
  const text = layoutToText(normalizeBlockingLayout({
    characters: [{ name: "甲", x: 30, y: 60, rotation: 90, pose: "standing" }],
    anchors: [{ name: "床", x: 50, y: 40 }],
  }));
  assert.match(text, /画面约 30% 60%/);
  assert.doesNotMatch(text, /平面/);
});

ok("layoutToFloorText 输出俯视平面图与朝向标签", () => {
  const text = layoutToFloorText(normalizeBlockingLayout({
    characters: [
      { name: "甲", x: 30, y: 60, floorX: 25, floorY: 70, rotation: 90, floorRotation: 0, pose: "standing" },
      { name: "乙", x: 60, y: 30, floorX: 60, floorY: 30, rotation: 0, floorRotation: 180, pose: "lying", headDirection: 0, floorHeadDirection: 180, lyingFace: "up" },
    ],
    anchors: [{ name: "拆解台", x: 50, y: 40, floorX: 45, floorY: 40, type: "table", size: [1.8, 1, 0.85], rotation: 0 }],
  }));
  assert.match(text, /俯视平面图/);
  assert.match(text, /甲：平面 x25% y70%/);
  assert.match(text, /朝画面深处/);
  assert.match(text, /头朝画面近处/);
  assert.match(text, /拆解台（table）位于平面 x45% y40%/);
  assert.match(text, /正面朝画面深处/);
});

console.log("旧投影存量数据迁移（画面坐标为锚，名义相机反投影）");

ok("migrateLayoutProjection：旧数据 floor 由画面坐标透视反投影重推（图面标记不动，只有 3D 摆位归一）", () => {
  const legacy = {
    characters: [{ name: "磨刀人", x: 46, y: 30, floorX: 55, floorY: 82, rotation: 180, pose: "standing" }],
    anchors: [{ name: "内门", x: 48, y: 40, floorX: 47, floorY: 70, type: "door" }],
  };
  const migrated = migrateLayoutProjection(legacy);
  assert.equal(migrated.proj, "nominal");
  const char = migrated.characters[0];
  // 画面(46,30)透视反投影→floor(42,74)：透视下深处纵深被压缩，floor 深度比线性反推(46,70)更深
  assert.equal(char.x, 46);
  assert.equal(char.y, 30);
  assert.equal(char.floorX, 42);
  assert.equal(char.floorY, 74);
  const anchor = migrated.anchors[0];
  assert.equal(anchor.x, 48);
  assert.equal(anchor.y, 40);
  assert.equal(anchor.floorX, 46);
  assert.equal(anchor.floorY, 57);
});

ok("migrateLayoutProjection：幂等——带 proj=nominal 标记的数据原样返回", () => {
  const fresh = { proj: "nominal", characters: [{ name: "甲", x: 50, y: 40, floorX: 50, floorY: 60 }] };
  assert.equal(migrateLayoutProjection(fresh), fresh);
  assert.equal(migrateLayoutProjection(null), null);
});

ok("migrateLayoutProjection：迁移后 floorToScreen(floor)＝原画面位置（2D 标注不漂移）", () => {
  const migrated = migrateLayoutProjection({
    characters: [{ name: "乙", x: 20, y: 85, floorX: 33, floorY: 12 }],
    anchors: [{ name: "床", x: 70, y: 25, floorX: 66, floorY: 75 }],
  });
  const char = migrated.characters[0];
  const back = floorToScreen(char.floorX, char.floorY);
  assert.equal(back.x, 20);
  assert.equal(back.y, 85);
  const anchorBack = floorToScreen(migrated.anchors[0].floorX, migrated.anchors[0].floorY);
  assert.equal(anchorBack.x, 70);
  assert.equal(anchorBack.y, 25);
});

ok("migrateLayoutProjection：躺台上人物（h>0）用台面高度反投影，往返（含高度）不漂移", () => {
  const migrated = migrateLayoutProjection({
    characters: [{ name: "丙", x: 52, y: 58, floorX: 40, floorY: 20, h: 0.85, pose: "lying" }],
  });
  const char = migrated.characters[0];
  const back = floorToScreen(char.floorX, char.floorY, 0.85);
  assert.equal(back.x, 52);
  assert.equal(back.y, 58);
});

ok("normalizeBlockingLayout 输出带 proj=nominal 标记（新数据不再被重复迁移）", () => {
  const layout = normalizeBlockingLayout({ characters: [{ name: "甲", x: 50, y: 50 }] });
  assert.equal(layout.proj, "nominal");
});

ok("layoutToFloorText 入口自动迁移旧数据：坐标按画面锚反投影后的 floor 输出", () => {
  const text = layoutToFloorText({
    characters: [{ name: "磨刀人", x: 46, y: 30, floorX: 55, floorY: 82, rotation: 180, pose: "standing" }],
  });
  assert.match(text, /平面 x42% y74%/);
});

console.log("screenFirst 视觉反读布局（画面坐标权威，俯视由名义相机反投影推导）");

ok("反读布局：floor 由画面坐标反投影推导，往返投影回到原画面位置（±2%）", () => {
  const layout = normalizeBlockingLayout(
    {
      characters: [{ name: "磨刀人", x: 48, y: 38, rotation: 180, pose: "standing" }],
      anchors: [{ name: "内门", x: 46, y: 46, type: "door", size: [1.6, 0.2, 2.05], rotation: 0 }],
    },
    [],
    { screenFirst: true },
  );
  const char = layout.characters[0];
  const rt = floorToScreen(char.floorX, char.floorY, 0);
  assert.ok(Math.abs(rt.x - 48) <= 2 && Math.abs(rt.y - 38) <= 2, `人物往返偏差 (${rt.x},${rt.y}) vs (48,38)`);
  const door = layout.anchors[0];
  const rtDoor = floorToScreen(door.floorX, door.floorY, 0);
  assert.ok(Math.abs(rtDoor.x - 46) <= 2 && Math.abs(rtDoor.y - 46) <= 2, `门往返偏差 (${rtDoor.x},${rtDoor.y}) vs (46,46)`);
  assert.equal(char.rotation, 180);
  assert.equal(char.floorRotation, 180);
});

ok("反读布局纵深保序：画面 y 更小（更靠深处）的人物 floorY 更大——门里(y38)的人在门(y46)的深处一侧", () => {
  const layout = normalizeBlockingLayout(
    {
      characters: [{ name: "磨刀人", x: 46, y: 38, rotation: 180, pose: "standing" }],
      anchors: [{ name: "内门", x: 46, y: 46, type: "door", size: [1.6, 0.2, 2.05], rotation: 0 }],
    },
    [],
    { screenFirst: true },
  );
  assert.ok(
    layout.characters[0].floorY > layout.anchors[0].floorY,
    `门里人物 floorY=${layout.characters[0].floorY} 应大于门 floorY=${layout.anchors[0].floorY}`,
  );
  // 透视反投影：y38→floorY≈60（中景）；拖到画面最顶端 y10→floorY=100（深处）——2D 编辑器可以把人放到最里面
  assert.equal(layout.characters[0].depth, "midground");
  const deepest = normalizeBlockingLayout(
    { characters: [{ name: "磨刀人", x: 46, y: 10, rotation: 180, pose: "standing" }] },
    [],
    { screenFirst: true },
  );
  assert.equal(deepest.characters[0].floorY, 100);
  assert.equal(deepest.characters[0].depth, "background");
});

ok("反读布局躺姿：台面高度 h 参与反投影，往返（含高度）一致", () => {
  const layout = normalizeBlockingLayout(
    { characters: [{ name: "患者", x: 52, y: 56, h: 0.85, rotation: 90, pose: "lying", headDirection: 270, lyingFace: "up" }] },
    [],
    { screenFirst: true },
  );
  const char = layout.characters[0];
  const rt = floorToScreen(char.floorX, char.floorY, 0.85);
  assert.ok(Math.abs(rt.x - 52) <= 2 && Math.abs(rt.y - 56) <= 2, `躺姿往返偏差 (${rt.x},${rt.y}) vs (52,56)`);
  assert.equal(char.h, 0.85);
  assert.equal(char.headDirection, 270);
});

ok("反读布局左右保序：画面 x 更大的人物 floorX 更大（2D/3D 左右不镜像）", () => {
  const layout = normalizeBlockingLayout(
    {
      characters: [
        { name: "左侧人", x: 30, y: 60, rotation: 0, pose: "standing" },
        { name: "右侧人", x: 70, y: 60, rotation: 0, pose: "standing" },
      ],
    },
    [],
    { screenFirst: true },
  );
  assert.ok(layout.characters[1].floorX > layout.characters[0].floorX, "画面右侧的人俯视也应更靠右");
});

console.log("sceneBuilder 世界轴（+Z=观众侧，-Z=画面深处）");

ok("worldFromPercent：floorY=0 近处→+Z 观众侧；floorY=100 深处→-Z", () => {
  assert.equal(worldFromPercent(50, 0).z, 5);
  assert.equal(worldFromPercent(50, 100).z, -5);
  assert.equal(worldFromPercent(0, 50).x, -5);
  assert.equal(worldFromPercent(100, 50).x, 5);
});

ok("percentFromWorld 与 worldFromPercent 互逆", () => {
  const p = percentFromWorld(3, -4);
  assert.equal(p.x, 80);
  assert.equal(p.y, 90);
});

ok("charFloor/anchorFloor 兜底读取", () => {
  assert.deepEqual(charFloor({ x: 10, y: 20, rotation: 30 }), { x: 10, y: 20, rotation: 30 });
  assert.deepEqual(charFloor({ x: 10, y: 20, floorX: 80, floorY: 70, rotation: 30, floorRotation: 200 }), { x: 80, y: 70, rotation: 200 });
  assert.deepEqual(anchorFloor({ x: 5, y: 6 }), { x: 5, y: 6, rotation: 0 });
});

ok("anchorTopHeightAt 按俯视坐标吸附台面高度", () => {
  const anchors = [{ name: "拆解台", x: 50, y: 50, floorX: 50, floorY: 50, type: "table", size: [1.8, 1.0, 0.85], rotation: 0 }];
  const center = worldFromPercent(50, 50);
  const { top, hitName } = anchorTopHeightAt(anchors, center.x, center.z);
  assert.equal(top, 0.85);
  assert.equal(hitName, "拆解台");
  const far = worldFromPercent(5, 5);
  assert.equal(anchorTopHeightAt(anchors, far.x, far.z).top, 0);
});

ok("inferAnchorSpec：无 type 时按名称推断", () => {
  assert.equal(inferAnchorSpec({ name: "单人床" }).type, "bed");
  assert.equal(inferAnchorSpec({ name: "卷帘门" }).type, "door");
  assert.deepEqual(inferAnchorSpec({ name: "拆解台", type: "table", size: [1.8, 1.0, 0.85] }).size, [1.8, 1.0, 0.85]);
});

console.log(`\n全部通过：${passed} 项`);
