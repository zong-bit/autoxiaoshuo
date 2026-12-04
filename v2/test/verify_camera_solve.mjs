// 机位求解（lib/cameraSolve.js）的验证（用户 2026-11-16：先定内容、再解机位）。
//   用 _fixture.mjs 隔离（临时 data 目录；真实 v2/data 零残留），PASS/FAIL 逐条打印，失败非 0。
import { assertIsolated, cleanup } from "./_fixture.mjs";
import {
  distanceForShotSize, solveCamera, normalizeShotSize, SHOT_SIZES,
  verifyShotCamera, solveVerifiedCamera, resolveSubject, frameHeightPct, SIZE_HEIGHT_BANDS, sizeDowngradeChain,
} from "../lib/cameraSolve.js";
import { roomLimitsOf, solidAtPoint, subjectVisibility, pointInFrame } from "../lib/previsFrustum.js";
import { normalizeShots } from "../lib/previsShots.js";

assertIsolated();

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}${detail ? `｜${detail}` : ""}`); }
  else { fail += 1; console.error(`FAIL  ${name}${detail ? `｜${detail}` : ""}`); process.exitCode = 1; }
};
const near = (a, b, tol = 0.05) => Math.abs(Number(a) - Number(b)) <= tol;

// ── 合成空间：房间 6×8×2.9（x±3 / y±4 / z 0~2.9），外加可选的遮挡墙 ──
const ROOM_BOXES = [
  { name: "地面", center: [0, 0, -0.05], size: [6, 8, 0.1] },
  { name: "天花板", center: [0, 0, 2.95], size: [6, 8, 0.1] },
  { name: "墙面-左", center: [-3, 0, 1.45], size: [0.2, 8, 2.9] },
  { name: "墙面-右", center: [3, 0, 1.45], size: [0.2, 8, 2.9] },
  { name: "墙面-前", center: [0, -4, 1.45], size: [6, 0.2, 2.9] },
  { name: "墙面-后", center: [0, 4, 1.45], size: [6, 0.2, 2.9] },
];
const REF_CAM = { id: "cam-ref", pos: [0, -3.6, 1.6], lookAt: [0, 2, 1.3], lens: 24 };

const subjectAt = (x, y, z = 0, action = "Idle") => ([
  { occupant: "宗馨薇", keys: [{ t: 0, pos: [x, y, z], heading: 0, action }, { t: 10, pos: [x, y, z], heading: 0, action }] },
]);

const cameraChecks = (def, subj, boxes) => ({
  inRoom: (() => {
    const room = roomLimitsOf(boxes);
    const p = def.pos;
    return p[0] >= room.xMin && p[0] <= room.xMax && p[1] >= room.yMin && p[1] <= room.yMax
      && p[2] >= room.zMin && p[2] <= room.zMax;
  })(),
  solid: solidAtPoint(def.pos, boxes),
  vis: subjectVisibility(def, subj, boxes),
  headIn: pointInFrame(def, subj.head, { margin: 0.95 }).in,
});

// ① 景别 → 距离 / 焦距映射（特写最近、全景最远）
{
  const diag = Math.hypot(6, 8);
  const d = {
    特写: distanceForShotSize("特写", 1.7, diag),
    近景: distanceForShotSize("近景", 1.7, diag),
    中景: distanceForShotSize("中景", 1.7, diag),
    全景: distanceForShotSize("全景", 1.7, diag),
    远景: distanceForShotSize("远景", 1.7, diag),
  };
  ok("映射：特写最近、全景/远景最远（严格递增）",
    d.特写 < d.近景 && d.近景 < d.中景 && d.中景 < d.全景 && d.全景 < d.远景,
    `特写 ${d.特写.toFixed(2)} / 近景 ${d.近景.toFixed(2)} / 中景 ${d.中景.toFixed(2)} / 全景 ${d.全景.toFixed(2)} / 远景 ${d.远景.toFixed(2)}`);
  ok("映射：数值接近约定（特写≈1.2m、近景≈2m、中景≈4m、全景≈房间对角 70%）",
    near(d.特写, 1.2, 0.08) && near(d.近景, 2.0, 0.1) && near(d.中景, 4.0, 0.15) && near(d.全景, diag * 0.7, 0.3),
    `对角 ${diag.toFixed(1)}m`);
  ok("景别闭集：五个词 + 别名归一（中近景→近景、大远景→远景）",
    SHOT_SIZES.join("/") === "特写/近景/中景/全景/远景"
    && normalizeShotSize("中近景") === "近景" && normalizeShotSize("大远景") === "远景" && normalizeShotSize("中景（膝盖以上）") === "中景",
    `SHOT_SIZES=${SHOT_SIZES.join("/")}`);
}

// ② 求解出的机位：在房间内、不落体量盒、主体在视锥内
{
  const boxes = ROOM_BOXES;
  const blocking = subjectAt(0, 0);
  const res = solveCamera(
    { shotSize: "中景", subject: "宗馨薇", subjectAction: "站在台边", content: "她在台边，身后是墙", move: "none", why: "建立她在哪" },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("② 中景可解出 cameraDef", res.ok, res.ok ? "" : res.reason);
  if (res.ok) {
    const subjObj = { name: "宗馨薇", pos: [0, 0, 0], head: [0, 0, 1.64], height: 1.7 };
    const chk = cameraChecks(res.cameraDef, subjObj, boxes);
    ok("② 机位在房间内", chk.inRoom, `pos=[${res.cameraDef.pos.join(",")}]`);
    ok("② 机位不落体量盒", !chk.solid, chk.solid || "无");
    ok("② 主体不被遮挡（可见比例 ≥0.6）", chk.vis.ratio >= 0.6, `ratio=${chk.vis.ratio}`);
    ok("② 主体头部在视锥内", chk.headIn);
    ok("② 焦距在 10–300 且距离合理", res.lens >= 10 && res.lens <= 300 && res.distance > 1, `lens=${res.lens}mm / ${res.distance}m`);
    ok("② 默认与参考图同向（角度 ≤45°）", Math.abs(res.angleDeg) <= 45, `angle=${res.angleDeg}°`);
  }
}

// ③ 被遮挡时能放宽（左右偏 / 后退 / 抬高）并最终给出可行解
{
  const wall = { name: "隔断墙", center: [0, 0.5, 1.2], size: [2.0, 0.2, 2.4] };  // x -1..1
  const boxes = [...ROOM_BOXES, wall];
  const blocking = subjectAt(0, 2);
  const res = solveCamera(
    { shotSize: "中景", subject: "宗馨薇", subjectAction: "站着", content: "她在墙后", move: "none", why: "被挡测试" },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("③ 被遮挡时仍能给出可行解（放宽生效）", res.ok, res.ok ? `放宽=${res.relax}｜angle=${res.angleDeg}°｜lens=${res.lens}mm` : res.reason);
  if (res.ok) {
    ok("③ 放宽后不再是基准机位", res.relax !== "基准", `relax=${res.relax}`);
    const subjObj = { name: "宗馨薇", pos: [0, 2, 0], head: [0, 2, 1.64], height: 1.7 };
    const chk = cameraChecks(res.cameraDef, subjObj, boxes);
    ok("③ 放宽后的机位：房间内/不落体量/主体可见/头部在画面里",
      chk.inRoom && !chk.solid && chk.vis.ratio >= 0.6 && chk.headIn,
      `inRoom=${chk.inRoom} solid=${chk.solid || "无"} vis=${chk.vis.ratio} headIn=${chk.headIn}`);
  }
}

// ④ 完全无解：把主体整个罩在实心柜子里 → 任何机位都看不见她（**全向兜底**也救不了）
//    注：以前这里用"整面墙横穿房间"，但墙只挡一半——机位可以站到她的同一侧，那是能拍的；
//    加了全向兜底之后它会被正确解出来（不算无解）。真正无解要用**包住主体**的体量。
{
  const hut = { name: "封闭柜", center: [0, 2, 0.9], size: [1.2, 1.2, 1.8] };
  const boxes = [...ROOM_BOXES, hut];
  const blocking = subjectAt(0, 2);
  const res = solveCamera(
    { shotSize: "中景", subject: "宗馨薇", subjectAction: "站着", content: "她在柜子里", move: "none", why: "无解测试" },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("④ 无解时返回 ok:false", res.ok === false, res.ok ? "竟然解出来了" : "");
  ok("④ 失败原因指向具体约束（遮挡）", !res.ok && /遮挡/.test(String(res.reason)), res.reason || "");
}

// ④b 穿墙/剖面（cameraTechnique）：同一个"包住主体的柜子"，声明穿墙后能解出来，并给出隐藏名单
{
  const hut = { name: "封闭柜", center: [0, 2, 0.9], size: [1.2, 1.2, 1.8] };
  const boxes = [...ROOM_BOXES, hut];
  const blocking = subjectAt(0, 2);
  const res = solveCamera(
    {
      shotSize: "中景", subject: "宗馨薇", subjectAction: "站着", content: "她在柜子里",
      move: "none", why: "穿墙测试", cameraTechnique: "穿墙",
    },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("④b 声明「穿墙」后能解出机位（常规口径是无解）", res.ok === true, res.reason || "");
  ok("④b 返回按镜隐藏名单，含挡在中间的「封闭柜」",
    Boolean(res.ok && res.xray?.hide?.includes("封闭柜")), JSON.stringify(res.xray || null));
}

// ⑤ 向后兼容：旧镜头表（带 cameraDef）经 normalizeShots 不被判坏
{
  const legacy = {
    shots: [{
      camera: "s1-cam1", frames: 48, move: "none", why: "旧数据：机位是模型给的",
      cameraDef: { pos: [0, -2, 1.5], lookAt: [0, 0, 1.2], lens: 35 },
    }],
  };
  const r = normalizeShots(legacy, ["cam-ref"]);
  ok("⑤ 旧 cameraDef 镜头照旧收下（不判坏）",
    r.bad.length === 0 && r.shots.length === 1 && r.shots[0].cameraDef?.lens === 35 && !r.shots[0].shotSize,
    `bad=${r.bad.length} shots=${r.shots.length}`);

  const fresh = {
    shots: [{
      no: 1, frames: 48, shotSize: "中景", subject: "宗馨薇", subjectAction: "站着",
      content: "她在台边，身后是一排台子", move: "none", why: "原文第3句",
    }],
  };
  const r2 = normalizeShots(fresh, []);
  ok("⑤ 新内容层 schema 被接受（无坐标；camera 按镜号生成）",
    r2.bad.length === 0 && r2.shots.length === 1 && !r2.shots[0].cameraDef
    && r2.shots[0].camera === "shot1" && r2.shots[0].shotSize === "中景" && r2.shots[0].content,
    `camera=${r2.shots[0]?.camera}`);

  const missing = { shots: [{ frames: 48, move: "none", why: "缺内容层" }] };
  const r3 = normalizeShots(missing, []);
  ok("⑤ 既没坐标也没内容层 → 如实判坏", r3.bad.length === 1 && r3.shots.length === 0, JSON.stringify(r3.bad));
}

// ⑥ 视觉校验（用户 2026-11-16）：五个景别解出来的机位都能过"主体可见/头脚在画内/景别达成度"。
{
  const boxes = ROOM_BOXES;
  const blocking = subjectAt(0, 0);
  const subj = resolveSubject({ subject: "宗馨薇", blocking, boxes, t: 0 });
  const seen = {};
  for (const size of SHOT_SIZES) {
    const res = solveCamera(
      { shotSize: size, subject: "宗馨薇", subjectAction: "站着", content: "她在台边", move: "none", why: `景别 ${size}` },
      { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
    );
    if (!res.ok) { ok(`⑥ ${size} 可解出`, false, res.reason); continue; }
    const v = verifyShotCamera(res.cameraDef, { shotSize: size, subject: subj, boxes });
    seen[size] = frameHeightPct(res.cameraDef, subj);
    ok(`⑥ ${size}：视觉判定通过（可见/头脚/景别占比）`, v.ok, `heightPct=${v.facts.heightPct}｜band=${JSON.stringify(v.facts.band)}｜${v.reasons.join("；")}`);
  }
  // 近景/特写的身体都超出画幅（heightPct 被裁到画内，二者都接近 0.5），所以只比宽景别的递减；
  //   近景/特写的达成度由各自的宽容区间（SIZE_HEIGHT_BANDS）判，见上面的逐条 PASS。
  ok("⑥ 宽景别主体占画面依次变小（中景 > 全景 > 远景）",
    seen.中景 > seen.全景 && seen.全景 > seen.远景,
    JSON.stringify(seen));
  ok("⑥ 现成的机位把景别拍错 → 如实判「景别不对」",
    (() => {
      const wide = solveCamera(
        { shotSize: "全景", subject: "宗馨薇", content: "整间房", move: "none", why: "全景" },
        { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
      );
      if (!wide.ok) return false;
      const v = verifyShotCamera(wide.cameraDef, { shotSize: "中景", subject: subj, boxes });
      return v.ok === false && v.reasons.some((x) => /景别/.test(x));
    })(),
    "用全景机位冒充中景");
}

// ⑦ 被挡：机位和主体之间横着一堵墙 → 判"主体被挡"
{
  const wall = { name: "隔断墙", center: [0, 0.5, 1.2], size: [2.0, 0.2, 2.4] };
  const boxes = [...ROOM_BOXES, wall];
  const blocking = subjectAt(0, 2);
  const subj = resolveSubject({ subject: "宗馨薇", blocking, boxes, t: 0 });
  const def = { pos: [0, -3, 1.5], lookAt: [0, 2, 1.2], lens: 35 };
  const v = verifyShotCamera(def, { shotSize: "中景", subject: subj, boxes });
  ok("⑦ 主体被墙挡住 → 视觉判定不过且原因写「被挡」",
    v.ok === false && v.reasons.some((x) => /被挡/.test(x)),
    v.reasons.join("；"));
}

// ⑧ 视觉判定不过 → 按放宽顺序再解一档 → 仍不过就如实记冲突（纯函数，可注入判据）
{
  const boxes = ROOM_BOXES;
  const blocking = subjectAt(0, 0);
  const shot = { shotSize: "中景", subject: "宗馨薇", subjectAction: "站着", content: "她在台边", move: "none", why: "放宽测试" };
  const ctx = { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 };

  // ① 第一档判定不过、第二档通过 → 应该"放宽一次"后成功。
  let calls = 0;
  const fakeVerify = (def) => {
    calls += 1;
    return calls === 1
      ? { ok: false, reasons: ["注入：主体被挡"], facts: {} }
      : { ok: true, reasons: [], facts: { injected: true } };
  };
  const relaxed = solveVerifiedCamera(shot, ctx, { maxTries: 2, verify: fakeVerify });
  ok("⑧ 视觉判定不过 → 放宽一次后成功", relaxed.ok === true && relaxed.relaxed === true && relaxed.triesCount === 2,
    `ok=${relaxed.ok} relaxed=${relaxed.relaxed} tries=${relaxed.triesCount}`);
  ok("⑧ 放宽后的机位与基准不同（不再用第一档）",
    relaxed.ok && relaxed.tries.length === 2 && relaxed.tries[0].relax !== relaxed.tries[1].relax,
    relaxed.ok ? `${relaxed.tries[0].relax} → ${relaxed.tries[1].relax}` : "");

  // ② 两档都不过 → ok:false，原因带"视觉校验不过"与具体哪条。
  //   注意用**非景别**的原因：景别类失败现在会再自动降档（见 ⑩），这里只测"反复放宽仍不过"。
  const alwaysFail = () => ({ ok: false, reasons: ["注入：主体被挡"], facts: {} });
  const failed = solveVerifiedCamera(shot, ctx, { maxTries: 2, verify: alwaysFail });
  ok("⑧ 放宽一次仍不过 → 如实返回冲突（不静默通过）",
    failed.ok === false && /视觉校验不过/.test(String(failed.reason)) && /主体被挡/.test(String(failed.reason)),
    failed.reason || "");
  ok("⑧ 冲突里保留试过的两档（供人核对）", Array.isArray(failed.tries) && failed.tries.length === 2,
    `tries=${failed.tries?.length}`);
  ok("⑧ 判定区间是宽容闭集（五个景别都有）", SHOT_SIZES.every((k) => Array.isArray(SIZE_HEIGHT_BANDS[k])),
    JSON.stringify(SIZE_HEIGHT_BANDS));
}

// ⑨ 身体局部主体（`宗馨薇的手`）：特写手不能被判"找不到主体"而丢镜（用户 2026-11-17 实障）
{
  const boxes = ROOM_BOXES;
  const blocking = subjectAt(0, 0);
  const res = solveCamera(
    { shotSize: "特写", subject: "宗馨薇的手", subjectAction: "伸手抓推车", content: "她的手抓住车把", move: "none", why: "强调手" },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("⑨ 主体写「宗馨薇的手」也能解出机位（按人 + 部位高度）", res.ok === true, res.ok ? "" : res.reason);
  if (res.ok) {
    ok("⑨ 取景中心抬到手的高度（约 1.0m）", near(res.cameraDef.lookAt?.[2], 1.0, 0.45),
      `lookAt=${JSON.stringify(res.cameraDef.lookAt)}`);
  }
  const bad = solveCamera(
    { shotSize: "特写", subject: "路人甲的手", content: "无关的人", move: "none", why: "测试" },
    { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 },
  );
  ok("⑨ 人不在场时仍如实判「找不到主体」", bad.ok === false && /找不到主体/.test(String(bad.reason)), bad.reason || "");
}

// ⑩ 景别自动降档（用户 2026-11-19：「放不下的应该自动降档，不要针对某一段特化」）
//   全景在空间里装不下 → 自动按中景解，并把 from/to 记下来；被挡/出画这类不是"景别太大"，不许靠降档糊弄。
{
  const boxes = ROOM_BOXES;
  const blocking = subjectAt(0, 0);
  const shot = { frames: 48, shotSize: "全景", subject: "宗馨薇", content: "她冲进走廊", move: "none" };
  const ctx = { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 };
  const sizeOnly = (def, { shotSize }) => (shotSize === "全景"
    ? { ok: false, reasons: ["景别不对：主体占画面高度 62%，全景应在 8–55%"], facts: {} }
    : { ok: true, reasons: [], facts: {} });
  const r = solveVerifiedCamera({ ...shot }, ctx, { maxTries: 2, verify: sizeOnly });
  ok("⑩ 全景装不下 → 自动降一档解成中景", r.ok === true && r.shotSize === "中景",
    JSON.stringify({ ok: r.ok, size: r.shotSize, downgrade: r.sizeDowngrade }));
  ok("⑩ 降档记录 from/to（镜头表/确认包能看见）",
    r.sizeDowngrade?.from === "全景" && r.sizeDowngrade?.to === "中景", JSON.stringify(r.sizeDowngrade));
  ok("⑩ 链是 全景→中景→近景（最多两档）",
    JSON.stringify(sizeDowngradeChain("全景")) === JSON.stringify(["全景", "中景", "近景"])
    && JSON.stringify(sizeDowngradeChain("近景")) === JSON.stringify(["近景", "特写"]));
  const off = solveVerifiedCamera({ ...shot }, ctx, { maxTries: 2, verify: sizeOnly, allowDowngrade: false });
  ok("⑩ 关掉降档仍如实失败（可对照）", off.ok === false && /视觉校验不过/.test(String(off.reason)), off.reason || "");
  const blocked = solveVerifiedCamera({ ...shot }, ctx, {
    maxTries: 2, verify: () => ({ ok: false, reasons: ["主体被挡：可见 0%"], facts: {} }),
  });
  ok("⑩ 被挡/出画不靠降档糊弄（仍失败，且不报降档）",
    blocked.ok === false && !blocked.sizeDowngrade, String(blocked.reason).slice(0, 80));
}

// ⑪ 反向视角策略（用户 2026-11-29）：出片只有一张环境参考图 → 默认**不许**绕到参考图背面；
//   只有场景已有校验过的反向参考图（allowReverse=true）才允许全向兜底。
{
  const wall = { name: "隔断墙", center: [0, -1, 1.45], size: [6, 0.2, 2.9] };
  const boxes = [...ROOM_BOXES, wall];
  const blocking = subjectAt(0, 0);
  const shot = { shotSize: "中景", subject: "宗馨薇", content: "她站在墙后", move: "none", why: "反向策略" };
  const ctx = { spaceBoxes: boxes, refCam: REF_CAM, blocking, startSec: 0, aspect: 608 / 352 };
  const noRev = solveCamera(shot, ctx);
  ok("⑪ 参考侧被完全挡住 → 默认不绕到背面（如实失败）", noRev.ok === false, noRev.reason || "竟然解出来了");
  const rev = solveCamera(shot, ctx, { allowReverse: true });
  const ang = (() => {
    if (!rev.ok) return null;
    const a = [REF_CAM.lookAt[0] - REF_CAM.pos[0], REF_CAM.lookAt[1] - REF_CAM.pos[1]];
    const b = [rev.cameraDef.lookAt[0] - rev.cameraDef.pos[0], rev.cameraDef.lookAt[1] - rev.cameraDef.pos[1]];
    const na = Math.hypot(...a) || 1; const nb = Math.hypot(...b) || 1;
    return (Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / (na * nb)))) * 180) / Math.PI;
  })();
  ok("⑪ 有校验过的反向参考图时才允许（且确实绕出了参考方向 ±55°）",
    rev.ok === true && ang != null && ang > 55, rev.ok ? `angle=${Math.round(ang)}°` : rev.reason || "");
}

// ⑫ 躺姿的全景（用户 2026-11-29：第 1 段没有全景位置关系）：
//   躺着的身体是横着的，按"竖向高度占比"判全景会只剩 1% → 被降档成中景；宽景别对躺姿改用**最大跨度**。
{
  const lying = {
    name: "宗馨薇", pos: [0, -2.35, 0.9], head: [0, -1.5, 1.15], feet: [0, -3.2, 1.0],
    chest: [0, -2.35, 1.1], height: 0.5, lying: true,
  };
  const cam = { pos: [0, -4.45, 1.7], lookAt: [0, -2.35, 1.3], lens: 16 };
  const wide = verifyShotCamera(cam, { shotSize: "全景", subject: lying, boxes: [], width: 480, height: 278 });
  ok("⑫ 躺姿全景按最大跨度判 → 通过（不再被误判成 1% 降档）", wide.ok === true, JSON.stringify(wide.reasons));
  ok("⑫ 判据用的是跨度（约 26%，落在全景 8–55%）",
    wide.facts?.heightPct != null && wide.facts.heightPct >= 0.08 && wide.facts.heightPct <= 0.55,
    `extent=${wide.facts?.heightPct}`);
}

cleanup();
console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
