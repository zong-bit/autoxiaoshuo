// 动作库（pose_library.json）冒烟：验证骨架比例与动作数据在数学上站得住。
//
// 客户端要拿这份数据在 Flutter 里自己画胶囊人形，所以先在 Node 侧把同一套算法跑一遍：
// 局部(静态 TRS) → 世界矩阵 → 骨骼世界坐标。人形比例不对、坐姿不比站姿矮、走路没有起伏，
// 都说明导出有问题，必须在这里拦住（否则客户端画出来的是一坨）。
//
// 用法：node server/scripts/smoke_pose_library.mjs
import fs from "node:fs";
import path from "node:path";

const FILE = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "client_flutter",
  "assets",
  "pose_library.json",
);

const lib = JSON.parse(fs.readFileSync(FILE, "utf8"));
const bones = lib.bones;
const boneIndex = new Map(bones.map((b, i) => [b.name, i]));

let failed = 0;
function check(label, ok, detail = "") {
  if (ok) {
    console.log(`  ok   ${label}${detail ? `（${detail}）` : ""}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail ? `（${detail}）` : ""}`);
  }
}

// ---- 四元数 / 向量小工具（与客户端 Dart 侧保持同一套约定：列主序 3x3 + 平移）----
function quatToMatrix([x, y, z, w]) {
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ];
}

function compose(parent, local) {
  // parent/local 均为 { m: 3x3 行主序, t: [x,y,z] }
  const m = new Array(9);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      m[r * 3 + c] =
        parent.m[r * 3] * local.m[c] +
        parent.m[r * 3 + 1] * local.m[3 + c] +
        parent.m[r * 3 + 2] * local.m[6 + c];
    }
  }
  const t = [0, 0, 0];
  for (let r = 0; r < 3; r += 1) {
    t[r] = parent.m[r * 3] * local.t[0] + parent.m[r * 3 + 1] * local.t[1] + parent.m[r * 3 + 2] * local.t[2] + parent.t[r];
  }
  return { m, t };
}

// 取某动作某帧的骨骼局部姿态（四元数反量化）
function poseAt(anim, frame, bone) {
  const scale = lib.quant;
  const base = (frame * bones.length + bone) * 4;
  const q = anim.rot.slice(base, base + 4).map((v) => v / scale);
  const tBase = (frame * bones.length + bone) * 3;
  const t = anim.trans.slice(tBase, tBase + 3);
  return { q, t };
}

function worldPositions(actionName, frame) {
  const anim = actionName ? lib.actions[actionName] : null;
  const out = new Array(bones.length);
  for (let i = 0; i < bones.length; i += 1) {
    const bone = bones[i];
    const local = anim
      ? (() => { const p = poseAt(anim, Math.min(frame, anim.frames - 1), i); return { m: quatToMatrix(p.q), t: p.t }; })()
      : { m: quatToMatrix(bone.r), t: bone.t };
    out[i] = bone.parent >= 0 ? compose(out[bone.parent], local) : local;
  }
  return out;
}

function yOf(list, name) {
  const i = boneIndex.get(name);
  return i == null ? NaN : list[i].t[1];
}

console.log(`动作库：${Object.keys(lib.actions).length} 个动作 / ${bones.length} 根骨头 / ${lib.fps}fps`);

console.log("\n[1] 骨架比例（静置姿态）");
const rest = worldPositions(null, 0);
const restHead = yOf(rest, "DEF-head");
const restHips = yOf(rest, "DEF-hips");
const restFoot = Math.min(yOf(rest, "DEF-foot.L"), yOf(rest, "DEF-foot.R"));
const restToe = Math.min(yOf(rest, "DEF-toe.L"), yOf(rest, "DEF-toe.R"));
console.log(`  头 ${restHead.toFixed(3)} / 髋 ${restHips.toFixed(3)} / 脚 ${restFoot.toFixed(3)} / 趾 ${restToe.toFixed(3)}`);
check("骨架有合理身高（头顶高于髋部 0.4m 以上）", restHead - restHips > 0.4, `差 ${(restHead - restHips).toFixed(3)}m`);
check("髋高于脚", restHips > restFoot, `${restHips.toFixed(3)} > ${restFoot.toFixed(3)}`);
check("脚在最低处附近", Math.abs(restFoot - restToe) < 0.3, `脚趾差 ${Math.abs(restFoot - restToe).toFixed(3)}`);

console.log("\n[2] 动作数据可用性");
const names = Object.keys(lib.actions);
check("动作个数与动作目录一致（45 个，排除 T-Pose）", names.length === 45, `${names.length} 个`);
check("每个动作都有正帧数", names.every((n) => lib.actions[n].frames >= 2 && lib.actions[n].duration > 0));
check(
  "每个动作的旋转数据长度 = 帧数 × 骨头数 × 4",
  names.every((n) => lib.actions[n].rot.length === lib.actions[n].frames * bones.length * 4),
);

console.log("\n[3] 站姿 vs 坐姿：髋部高度必须有明显差异");
const idleHips = yOf(worldPositions("Idle_Loop", 0), "DEF-hips");
const sitHips = yOf(worldPositions("Sitting_Idle_Loop", 0), "DEF-hips");
console.log(`  站立待机髋 ${idleHips.toFixed(3)} / 坐着待机髋 ${sitHips.toFixed(3)}`);
check("坐姿髋部明显低于站姿", sitHips < idleHips - 0.1, `低 ${(idleHips - sitHips).toFixed(3)}m`);

console.log("\n[4] 走路循环：髋部在一段时间里要有上下起伏");
const walk = lib.actions.Walk_Loop;
const samples = [];
for (let f = 0; f < Math.min(walk.frames, 40); f += 1) samples.push(yOf(worldPositions("Walk_Loop", f), "DEF-hips"));
const range = Math.max(...samples) - Math.min(...samples);
console.log(`  髋部起伏 ${range.toFixed(4)}m（采样 ${samples.length} 帧）`);
check("走路时髋部有起伏（循环在动，不是静态）", range > 0.002, `${range.toFixed(4)}m`);

console.log("\n[5] 蹲姿：髋部应低于站姿");
const crouchHips = yOf(worldPositions("Crouch_Idle_Loop", 0), "DEF-hips");
console.log(`  蹲着待机髋 ${crouchHips.toFixed(3)}`);
check("蹲姿髋部低于站姿", crouchHips < idleHips, `${crouchHips.toFixed(3)} < ${idleHips.toFixed(3)}`);

// 朝向基准：脚趾指向 ＝ 人体正面。客户端用它把"走路方向"换算成人物的 yaw，
// 算错就变成横着走/倒着走（实测踩过：朝向不随移动方向变）。
console.log("\n[6] 朝向基准：脚趾指向（人体正面）");
function facingOf(action, frame) {
  const w = worldPositions(action, frame);
  const foot = w[boneIndex.get("DEF-foot.L")].t;
  const toe = w[boneIndex.get("DEF-toe.L")].t;
  const dx = toe[0] - foot[0];
  const dz = toe[2] - foot[2];
  return { dx, dz, angleDeg: (Math.atan2(dx, dz) * 180) / Math.PI };
}
const restFacing = facingOf(null, 0);
console.log(`  静置：foot→toe = (${restFacing.dx.toFixed(3)}, ${restFacing.dz.toFixed(3)})，偏 +Z 轴 ${restFacing.angleDeg.toFixed(1)}°`);
check(
  "静置时脚趾朝 +Z（骨架正面）",
  Math.abs(restFacing.angleDeg) < 25,
  `偏 ${restFacing.angleDeg.toFixed(1)}°`,
);
const walkFacing = facingOf("Walk_Loop", 6);
console.log(`  走路第 6 帧：偏 +Z 轴 ${walkFacing.angleDeg.toFixed(1)}°`);
check("走路时脚仍大致朝前（不是横着）", Math.abs(walkFacing.angleDeg) < 45, `偏 ${walkFacing.angleDeg.toFixed(1)}°`);

console.log(`\n${failed ? `${failed} 项未通过` : "全部通过"}`);
process.exit(failed ? 1 : 0);
