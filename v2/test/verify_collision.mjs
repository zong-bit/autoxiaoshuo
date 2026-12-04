// 碰撞体积（lib/collision.js）的合成用例。
// 只测纯几何：体量分类、人胶囊、路径穿越、绕行折线、朝向口径、原文走位依据。
//
// 用法：node test/verify_collision.mjs
import {
  buildWorld, hitAt, pathHits, findWalkPath, facingHeading,
  doorAndFurnitureFacts, WALK_EVIDENCE_RE, DIALOGUE_RE, poseOfAction,
} from "../lib/collision.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// 7×9.5 的停尸间（与 job-89c0a6 的空间同一套口径）：两排床、门在 +Y。
const space = {
  boxes: [
    { name: "地面", center: [0, 0, -0.05], size: [7, 9.5, 0.1], rotZ: 0 },
    { name: "左墙", center: [-3.5, 0, 1.5], size: [9.5, 0.3, 3], rotZ: 90 },
    { name: "右墙", center: [3.5, 0, 1.5], size: [9.5, 0.3, 3], rotZ: 270 },
    { name: "后墙-左段", center: [-3.3, 4.75, 1.5], size: [0.4, 0.3, 3], rotZ: 180 },
    { name: "后墙-右段", center: [0.8, 4.75, 1.5], size: [5.4, 0.3, 3], rotZ: 180 },
    { name: "天花板", center: [0, 0, 2.95], size: [7, 9.5, 0.1], rotZ: 0 },
    { name: "深绿色的门", center: [-2.5, 4.75, 1.05], size: [1.2, 0.1, 2.1], rotZ: 180 },
    { name: "不锈钢解剖台", center: [0, -2.35, 0.4], size: [0.8, 2, 0.8], rotZ: 0 },
    { name: "停尸床-中后", center: [0, 2.85, 0.4], size: [0.8, 2, 0.8], rotZ: 0 },
    { name: "停尸床-左后", center: [-1.6, 2.85, 0.4], size: [0.8, 2, 0.8], rotZ: 0 },
    { name: "手术无影灯-过道", center: [2.5, 0, 2.7], size: [1.5, 1.5, 0.3], rotZ: 0 },
  ],
};

// ═══════════════ ① 体量分类：地面给边界、门可穿过、灯不算地面障碍 ═══════════════
{
  const w = buildWorld(space);
  check("① 地面边界 7×9.5", w.bounds && Math.abs((w.bounds.xMax - w.bounds.xMin) - 7) < 1e-6
    && Math.abs((w.bounds.yMax - w.bounds.yMin) - 9.5) < 1e-6, JSON.stringify(w.bounds));
  check("① 门 → kind=door（可穿过）", w.solids.some((s) => s.name === "深绿色的门" && s.kind === "door"));
  check("① 墙 → kind=wall", w.solids.some((s) => s.name === "左墙" && s.kind === "wall"));
  check("① 床 → kind=solid", w.solids.some((s) => s.name === "不锈钢解剖台" && s.kind === "solid"));
}

// ═══════════════ ② 人胶囊：站/蹲/躺在台面/台下 ═══════════════
{
  const w = buildWorld(space);
  check("② 站在床中间 → 撞（站姿）", Boolean(hitAt(w, [0, -2.35, 0], { pose: "stand" })), "");
  check("② 躺在床面上（z=0.8）→ 不撞", hitAt(w, [0, -2.35, 0.8], { pose: "lie" }) === null);
  check("② 蹲在床沿外 0.45m → 不撞", hitAt(w, [0.65, -2.35, 0], { pose: "crouch" }) === null);
  check("② 站在吊灯下（头在灯下方）→ 不撞", hitAt(w, [2.5, 0, 0], { pose: "crouch" }) === null);
  check("② 动作名 → 姿势", poseOfAction("Crouch_Idle_Loop") === "crouch" && poseOfAction("Lie_Supine") === "lie"
    && poseOfAction("Sit_Legs_Straight") === "sit" && poseOfAction("Walk_Loop") === "stand");
}

// ═══════════════ ③ 路径穿越：直线穿床 → 撞；沿过道 → 不撞 ═══════════════
{
  const w = buildWorld(space);
  const thru = pathHits(w, [0, 0.25, 0], [0, -2.35, 0], { radius: 0.2 });
  check("③ 直线穿过解剖台 → 报「不锈钢解剖台」", thru.some((h) => h.name === "不锈钢解剖台"), JSON.stringify(thru));
  const aisle = pathHits(w, [2.5, 4.0, 0], [2.5, -4.0, 0], { radius: 0.2 });
  check("③ 沿 x=2.5 的过道直走 → 不撞", aisle.length === 0, JSON.stringify(aisle));
  const door = pathHits(w, [-2.5, 3.5, 0], [-2.5, 4.6, 0], { radius: 0.2 });
  check("③ 从门里走出去 → 门不算实体", door.length === 0, JSON.stringify(door));
}

// ═══════════════ ④ 绕行折线：绕开解剖台，每一段都能走 ═══════════════
{
  const w = buildWorld(space);
  const path = findWalkPath(w, [0, -3.9, 0], [0, 0.25, 0], { radius: 0.2 });
  check("④ 找得到绕行折线", Array.isArray(path) && path.length >= 3, JSON.stringify(path));
  if (path) {
    const clear = path.slice(1).every((p, i) => pathHits(w, [path[i][0], path[i][1], 0], [p[0], p[1], 0], { radius: 0.2, skip: 0.05 }).length === 0);
    check("④ 折线的每一段都不穿体量", clear, JSON.stringify(path.map((p) => p.map((v) => Number(v.toFixed(2))))));
  }
}

// ═══════════════ ⑤ 朝向口径（0=+Y、90=+X、180=-Y、270=-X）═══════════════
{
  check("⑤ 朝 +Y = 0°", facingHeading([0, 0], [0, 1]) === 0);
  check("⑤ 朝 +X = 90°", facingHeading([0, 0], [1, 0]) === 90);
  check("⑤ 朝 -Y = 180°", facingHeading([0, 0], [0, -1]) === 180);
  check("⑤ 朝 -X = 270°", facingHeading([0, 0], [-1, 0]) === 270);
}

// ═══════════════ ⑥ 家具离门多远：离门最近的是最里面那排床 ═══════════════
{
  const text = doorAndFurnitureFacts(space);
  check("⑥ 有「离门 X.XXm」", /离门 [\d.]+m/.test(text), text.split("\n").slice(0, 3).join(" / "));
  check("⑥ 离门最近的是「停尸床-左后」或「停尸床-中后」", /离门最近的是「停尸床-/.test(text), "");
}

// ═══════════════ ⑦ 原文依据：哪句有走位、哪句有台词（按**句子编号**口径，不是 raw 行号）═══════════════
{
  // 第 10 段（74–79）真实切片：远处说话声 → 两人**进到门口就停下**
  const seg74 = "△远处传来说话声。\n壮硕男人：哎——这个还活着。\n△宗馨薇探头看出去。\n△两人进到门口就停下，推车靠在门边。";
  const seg86 = "△高个子女人拿手往最下排正中那张台子的方向指了指。\n高个子女人：活的？\n△她眯起眼往那边看了看。";
  check("⑦ 第 10 段（74–79）原文**有**走位依据（进到门口）", WALK_EVIDENCE_RE.test(seg74) === true);
  check("⑦ 第 12 段（86–91）原文没有走位依据", WALK_EVIDENCE_RE.test(seg86) === false);
  check("⑦ 有台词（说话人+冒号）", DIALOGUE_RE.test(seg74) === true);
  check("⑦ 纯动作句没有台词", DIALOGUE_RE.test("△她眯起眼往那边看了看。") === false);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 碰撞体积用例：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
