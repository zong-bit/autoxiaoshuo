// 走位嵌墙的**确定性几何修复**单测（lib/previsShots.js 的 clampBlockingToBoxes）。
// 背景（用户 2026-11-18 实障 job-a67671 第 7 段）：走位师把人中心写到墙里/贴墙，
//   hardBlockingIssues ④ 报「贴着/嵌进墙里」，这一段连续 9 次被判物理上做不到。
// 覆盖：
//   ① 落进墙里的 key 被沿最近面法线推到安全一侧后，不在任何实体内、身体表面离墙 ≥ 余量；
//   ② 只改 pos：时间/朝向/动作原样；
//   ③ 原本合法的 key 一个都不动；
//   ④ 推不出去（房间太窄）或整条路径穿墙 → 保持原样、仍返回失败（不硬造）。
//
// 全程只跑纯函数 + 临时夹具任务（test/_fixture.mjs 把 V2_DATA_DIR 指到临时区），真实 data/ 一个字节不碰。
// 用法：node test/verify_positions_clamp.mjs
import { assertIsolated, cleanup } from "./_fixture.mjs";
import { clampBlockingToBoxes, hardBlockingIssues, validateBlockingGeometry } from "../lib/previsShots.js";

assertIsolated();
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

const BODY_HALF = 0.25;   // 米：与 hardBlockingIssues ④ 同一口径
const WALL_GAP = 0.2;     // 米：身体表面离墙内表面的甩手余量
const NEED = BODY_HALF + WALL_GAP;

// 8×8 的房间：地面 + 后墙（厚 0.2，内表面 y=3.8）
const room = {
  boxes: [
    { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
    { name: "后墙", center: [0, 3.9, 1.5], size: [8, 0.2, 3], rotZ: 0 },
  ],
};
// 人中心到后墙**内表面**的距离（≥ NEED 才算身体表面留出了余量）
const distToWallInner = (p) => Math.abs(Number(p[1]) - 3.9) - 0.1;
const insideWall = (p) => Math.abs(Number(p[0]) - 0) <= 4 && Math.abs(Number(p[1]) - 3.9) <= 0.1
  && Number(p[2]) >= 0 && Number(p[2]) <= 3;

// ═══════════════ ① 嵌墙的 key 被推到安全一侧；② 时间/朝向不变；③ 合法点不动 ═══════════════
{
  const actors = [{
    occupant: "壮硕男人",
    keys: [
      { t: 0, pos: [0, 3.85, 0], heading: 90, action: "Idle_Loop" },     // 嵌在后墙里
      { t: 2, pos: [1, 0, 0], heading: 45, action: "Walk_Loop" },         // 合法，不能动
    ],
  }];
  const before = hardBlockingIssues(actors, room.boxes);
  check("① 修复前：硬判据报嵌墙", before.some((s) => s.includes("嵌进墙里")), JSON.stringify(before));

  const fix = clampBlockingToBoxes(actors, room.boxes);
  check("① 只修嵌墙的那一帧（t=0）", fix.clamped.length === 1 && fix.clamped[0].t === 0, JSON.stringify(fix.clamped));

  const p = fix.actors[0].keys[0].pos;
  check("① 修复后不在后墙体内", !insideWall(p), JSON.stringify(p));
  check(`① 修复后离墙内表面 ≥ ${NEED}m（身体表面留 ${WALL_GAP}m）`,
    distToWallInner(p) >= NEED - 1e-9, `d=${distToWallInner(p).toFixed(2)}`);
  const after = hardBlockingIssues(fix.actors, room.boxes);
  check("① 修复后硬判据不再报嵌墙", !after.some((s) => s.includes("嵌进墙里")), JSON.stringify(after));

  const k0 = fix.actors[0].keys[0];
  check("② 时间/朝向/动作原样",
    k0.t === 0 && k0.heading === 90 && k0.action === "Idle_Loop", JSON.stringify(k0));
  const k1 = fix.actors[0].keys[1];
  check("③ 原本合法的点一个都不动",
    k1.pos.every((v, i) => v === actors[0].keys[1].pos[i]) && k1.heading === 45
    && !fix.clamped.some((c) => c.t === 2), JSON.stringify(k1));
  check("记账字段齐全（角色/时间/原始点→新点/被哪面墙挡）",
    fix.clamped[0].actor === "壮硕男人" && fix.clamped[0].box === "后墙"
    && Array.isArray(fix.clamped[0].from) && fix.clamped[0].from[1] === 3.85
    && Array.isArray(fix.clamped[0].to));
  check("不改入参（原对象仍是旧坐标）", actors[0].keys[0].pos[1] === 3.85);
}

// ═══════════════ ④-a 房间太窄：推不出去 → 原样，仍如实报 ═══════════════
{
  const narrow = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [10, 10, 0.1], rotZ: 0 },
      { name: "整墙", center: [0, 0, 1.5], size: [10, 10, 3], rotZ: 0 },
    ],
  };
  const actors = [{ occupant: "甲", keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }] }];
  const fix = clampBlockingToBoxes(actors, narrow.boxes);
  check("④-a 推不出去时不伪造（0 条记账、坐标原样）",
    fix.clamped.length === 0 && fix.actors[0].keys[0].pos.every((v, i) => v === actors[0].keys[0].pos[i]),
    JSON.stringify(fix.clamped));
  check("④-a 推不出去 → 硬判据照旧报嵌墙",
    hardBlockingIssues(fix.actors, narrow.boxes).some((s) => s.includes("嵌进墙里")));
}

// ═══════════════ ④-b 整条路径穿过墙：两端合法也不硬造坐标，仍返回失败 ═══════════════
{
  const crossed = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [8, 8, 0.1], rotZ: 0 },
      { name: "隔墙", center: [0, 0, 1.5], size: [0.4, 8, 3], rotZ: 0 },
    ],
  };
  const actors = [{
    occupant: "乙",
    keys: [
      { t: 0, pos: [-1.5, 0, 0], heading: 90, action: "Walk_Loop" },
      { t: 1, pos: [1.5, 0, 0], heading: 90, action: "Walk_Loop" },
    ],
  }];
  const fix = clampBlockingToBoxes(actors, crossed.boxes);
  check("④-b 路径穿墙不是「推个点」能修的：一个 key 都不改",
    fix.clamped.length === 0 && fix.actors[0].keys.every((k, i) => k.pos.every((v, j) => v === actors[0].keys[i].pos[j])),
    JSON.stringify(fix.clamped));
  // 与 previs:shots 物理闸门同一口径：硬判据 + 穿模/超速（「路径穿过」来自 validateBlockingGeometry）
  const gate = [
    ...hardBlockingIssues(fix.actors, crossed.boxes),
    ...validateBlockingGeometry(fix.actors, crossed.boxes).filter((s) => /穿|m\/s|瞬移|超速/.test(String(s))),
  ];
  check("④-b 整条路径穿过「隔墙」→ 仍返回失败（如实报，不硬造）",
    gate.some((s) => s.includes("路径穿过「隔墙」")), JSON.stringify(gate));
}

// ═══════════════ ⑤ 路径穿模改成精确求交 + 确定性绕行（2026-11-19 实障 job-5e46fb 第 11 段）═══
//   以前用起止两帧的 AABB 扫掠矩形：x 的重叠与 y 的重叠不是同一时刻也会判"穿过"，连封 3 次。
//   这里锁三件事：斜着从货架旁走过不报；真穿床要报、且能自动绕开；矮道具（桶）不算路径障碍。
{
  const { detourBlockingPaths } = await import("../lib/previsShots.js");
  const morgue = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [7, 11.5, 0.1], rotZ: 0 },
      { name: "后墙", center: [0, 5.75, 1.5], size: [7, 0.2, 3], rotZ: 0 },
      { name: "后墙货架-左", center: [-0.4, 5.25, 1], size: [1.4, 0.5, 2], rotZ: 180 },
      { name: "停尸床-左后", center: [-2.2, 3.75, 0.375], size: [0.9, 2, 0.75], rotZ: 0 },
      { name: "蓝色塑料桶-左后", center: [-1.1, 3.75, 0.225], size: [0.35, 0.35, 0.45], rotZ: 0 },
    ],
  };
  const path = (keys) => [{ occupant: "壮硕男人", keys }];
  const pathIssues = (actors) => validateBlockingGeometry(actors, morgue.boxes)
    .filter((s) => s.includes("路径穿过"));

  // ⑤-a 斜着从货架旁边走过（全程离货架越来越远）→ 不报
  {
    const actors = path([
      { t: 0, pos: [-2.55, 4.95, 0], heading: 180, action: "Idle_Loop" },
      { t: 3, pos: [-0.68, 3.8, 0], heading: 180, action: "Walk_Loop" },
    ]);
    check("⑤-a 斜着擦过货架旁边不算穿模（AABB 扫掠误报回归）",
      !pathIssues(actors).some((s) => s.includes("后墙货架-左")), JSON.stringify(pathIssues(actors)));
  }
  // ⑤-b 真穿停尸床 → 报；绕行后不再报，且起止点/时间不变
  {
    const actors = path([
      { t: 0, pos: [-2.55, 4.95, 0], heading: 180, action: "Idle_Loop" },
      { t: 3, pos: [-0.68, 3.8, 0], heading: 180, action: "Walk_Loop" },
    ]);
    check("⑤-b 真穿过停尸床 → 报路径穿过", pathIssues(actors).some((s) => s.includes("停尸床-左后")),
      JSON.stringify(pathIssues(actors)));
    const d = detourBlockingPaths(actors, morgue.boxes);
    check("⑤-b 自动绕行：插了路点、修完不再报",
      d.detours.some((x) => x.ok) && pathIssues(d.actors).length === 0,
      JSON.stringify({ detours: d.detours, left: pathIssues(d.actors) }));
    const ks = d.actors[0].keys;
    check("⑤-b 起止点与起止时间不变（只插路点）",
      ks[0].t === 0 && ks[ks.length - 1].t === 3
      && ks[0].pos[0] === -2.55 && ks[ks.length - 1].pos[0] === -0.68,
      JSON.stringify(ks.map((k) => [k.t, k.pos[0], k.pos[1]])));
  }
  // ⑤-c 矮道具（0.45m 的桶）不算路径障碍：从它投影上走过去只算"蹭一下"
  {
    const actors = path([
      { t: 0, pos: [-1.1, 4.9, 0], heading: 180, action: "Walk_Loop" },
      { t: 2, pos: [-1.1, 2.9, 0], heading: 180, action: "Walk_Loop" },
    ]);
    check("⑤-c 从矮桶（0.45m）投影上走过不判穿模", !pathIssues(actors).some((s) => s.includes("塑料桶")),
      JSON.stringify(pathIssues(actors)));
  }
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 走位嵌墙·几何修复：${pass}/${results.length} 通过 ===`);
cleanup();
process.exit(results.some((r) => !r.ok) ? 1 : 0);
