// 动作库导出：Quaternius Universal Animation Library（Godot 标准骨架）glTF → 客户端可读的精简 JSON。
//
// 为什么要转：客户端要在 Flutter 里自己画 3D 胶囊人形（不引 3D 引擎、不跑 WebGL），
// 只需要"每根骨头的局部旋转 + 关键帧"，不需要蒙皮网格、材质、手指骨。
// 于是这里把 51 根骨头裁到 23 根（躯干/四肢/头，去掉全部手指），重采样到固定 30fps，
// 输出扁平数组供 Dart 侧按帧取用。
//
// 用法：node scripts/export-pose-library.mjs [输出路径]
import fs from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve(import.meta.dirname, "..", "data", "pose_library", "gltf-universal-animation-library-main", "glTF");
const SRC_GLTF = path.join(SRC_DIR, "AnimationLibrary_Godot_Standard.gltf");
const OUT = process.argv[2] || path.resolve(import.meta.dirname, "..", "client_flutter", "assets", "pose_library.json");

const FPS = 30;
const QUANT = 32767; // 四元数分量量化到 int16，体积减半

// 保留的骨头（按父子顺序写，父必须排在子前面）：躯干 → 头颈 → 双臂 → 双腿
const KEEP = [
  "root",
  "DEF-hips",
  "DEF-spine.001",
  "DEF-spine.002",
  "DEF-spine.003",
  "DEF-neck",
  "DEF-head",
  "DEF-shoulder.L",
  "DEF-upper_arm.L",
  "DEF-forearm.L",
  "DEF-hand.L",
  "DEF-shoulder.R",
  "DEF-upper_arm.R",
  "DEF-forearm.R",
  "DEF-hand.R",
  "DEF-thigh.L",
  "DEF-shin.L",
  "DEF-foot.L",
  "DEF-toe.L",
  "DEF-thigh.R",
  "DEF-shin.R",
  "DEF-foot.R",
  "DEF-toe.R",
];

const COMPONENTS = {
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
};
const NUM_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function readBufferViews(gltf) {
  const buffers = (gltf.buffers || []).map((buffer) => {
    const uri = String(buffer.uri || "");
    if (!uri) throw new Error("只支持带外部 .bin 的 glTF");
    return new Uint8Array(fs.readFileSync(path.join(SRC_DIR, decodeURIComponent(uri))));
  });
  return { buffers };
}

// 单个标量读取：走 DataView（不要求内存对齐，glTF 里的 byteStride 交错也能读）
function readScalar(view, offset, componentType) {
  switch (componentType) {
    case 5120: return view.getInt8(offset);
    case 5121: return view.getUint8(offset);
    case 5122: return view.getInt16(offset, true);
    case 5123: return view.getUint16(offset, true);
    case 5125: return view.getUint32(offset, true);
    case 5126: return view.getFloat32(offset, true);
    default: throw new Error(`不支持的 componentType：${componentType}`);
  }
}

// 读一条 accessor → 普通数组（处理 byteOffset / byteStride / 交错）
function readAccessor(gltf, buffers, index) {
  const accessor = gltf.accessors[index];
  const view = gltf.bufferViews[accessor.bufferView];
  const size = COMPONENTS[accessor.componentType].BYTES_PER_ELEMENT;
  const comps = NUM_COMPONENTS[accessor.type];
  const buffer = buffers[view.buffer];
  const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const base = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const stride = view.byteStride || comps * size;
  const out = new Array(accessor.count * comps);
  for (let i = 0; i < accessor.count; i += 1) {
    const offset = base + i * stride;
    for (let c = 0; c < comps; c += 1) {
      out[i * comps + c] = readScalar(dv, offset + c * size, accessor.componentType);
    }
  }
  return { values: out, count: accessor.count, comps };
}

function quatSlerp(a, b, t) {
  let [ax, ay, az, aw] = a;
  let [bx, by, bz, bw] = b;
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw; dot = -dot;
  }
  if (dot > 0.9995) {
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t, z = az + (bz - az) * t, w = aw + (bw - aw) * t;
    const len = Math.hypot(x, y, z, w) || 1;
    return [x / len, y / len, z / len, w / len];
  }
  const theta = Math.acos(Math.max(-1, Math.min(1, dot)));
  const sin = Math.sin(theta);
  const sa = Math.sin((1 - t) * theta) / sin;
  const sb = Math.sin(t * theta) / sin;
  return [ax * sa + bx * sb, ay * sa + by * sb, az * sa + bz * sb, aw * sa + bw * sb];
}

// 采样一个 channel：times 升序，values 逐帧（CUBICSPLINE 时取中间那一段）
function sampleChannel({ times, values, comps, interpolation }, t) {
  const n = times.length;
  if (n === 1) return values.slice(0, comps);
  let i = 0;
  while (i < n - 1 && times[i + 1] <= t) i += 1;
  if (i >= n - 1) {
    const last = (n - 1) * (interpolation === "CUBICSPLINE" ? comps * 3 : comps);
    const stride = interpolation === "CUBICSPLINE" ? comps * 3 : comps;
    return values.slice(last + (interpolation === "CUBICSPLINE" ? comps : 0), last + (interpolation === "CUBICSPLINE" ? comps * 2 : comps));
  }
  const t0 = times[i];
  const t1 = times[i + 1];
  const span = t1 - t0 || 1;
  const alpha = Math.max(0, Math.min(1, (t - t0) / span));
  const stride = interpolation === "CUBICSPLINE" ? comps * 3 : comps;
  const offset0 = i * stride + (interpolation === "CUBICSPLINE" ? comps : 0);
  const offset1 = (i + 1) * stride + (interpolation === "CUBICSPLINE" ? comps : 0);
  const a = values.slice(offset0, offset0 + comps);
  const b = values.slice(offset1, offset1 + comps);
  if (interpolation === "STEP") return a;
  if (comps === 4) return quatSlerp(a, b, alpha);
  return a.map((v, idx) => v + (b[idx] - v) * alpha);
}

function main() {
  const gltf = JSON.parse(fs.readFileSync(SRC_GLTF, "utf8"));
  const { buffers } = readBufferViews(gltf);

  // 节点索引 ↔ 名字
  const nameOf = gltf.nodes.map((n) => n.name);
  const indexOf = new Map(nameOf.map((name, i) => [name, i]));
  const missing = KEEP.filter((name) => !indexOf.has(name));
  if (missing.length) throw new Error(`骨架里找不到这些骨头：${missing.join("、")}`);
  const boneNodes = KEEP.map((name) => indexOf.get(name));

  // 父子：父取"最近的保留祖先"（手指等中间骨头被裁掉后要跨过去）
  const parentNode = new Array(gltf.nodes.length).fill(-1);
  gltf.nodes.forEach((node, i) => {
    for (const child of node.children || []) parentNode[child] = i;
  });
  const bones = KEEP.map((name, i) => {
    const nodeIndex = boneNodes[i];
    let p = parentNode[nodeIndex];
    let parent = -1;
    while (p >= 0) {
      const found = boneNodes.indexOf(p);
      if (found >= 0) { parent = found; break; }
      p = parentNode[p];
    }
    const node = gltf.nodes[nodeIndex];
    const restT = node.translation ? node.translation.map(Number) : [0, 0, 0];
    const restR = node.rotation ? node.rotation.map(Number) : [0, 0, 0, 1];
    return { name, parent, restT, restR };
  });

  const animations = {};
  let skipped = 0;
  for (const anim of gltf.animations) {
    if (anim.name === "A_TPose") { skipped += 1; continue; }
    // 收集目标骨头上的 rotation / translation 通道
    const channels = new Map(); // boneIndex → { rotation?, translation? }
    let maxTime = 0;
    for (const channel of anim.channels) {
      const boneIndex = boneNodes.indexOf(channel.target.node);
      if (boneIndex < 0) continue;
      if (channel.target.path !== "rotation" && channel.target.path !== "translation") continue;
      const sampler = anim.samplers[channel.sampler];
      const times = readAccessor(gltf, buffers, sampler.input);
      const values = readAccessor(gltf, buffers, sampler.output);
      const entry = {
        times: times.values,
        values: values.values,
        comps: values.comps,
        interpolation: sampler.interpolation || "LINEAR",
      };
      maxTime = Math.max(maxTime, entry.times[entry.times.length - 1] || 0);
      const slot = channels.get(boneIndex) || {};
      slot[channel.target.path] = entry;
      channels.set(boneIndex, slot);
    }
    if (!channels.size) continue;

    const frameCount = Math.max(2, Math.round(maxTime * FPS) + 1);
    const rot = new Int16Array(frameCount * bones.length * 4);
    const trans = new Float32Array(frameCount * bones.length * 3);
    const hasTrans = new Uint8Array(bones.length);
    for (const [boneIndex, slot] of channels.entries()) {
      if (slot.translation) hasTrans[boneIndex] = 1;
    }
    for (let f = 0; f < frameCount; f += 1) {
      const t = Math.min(maxTime, f / FPS);
      for (let b = 0; b < bones.length; b += 1) {
        const slot = channels.get(b) || {};
        const q = slot.rotation ? sampleChannel(slot.rotation, t) : bones[b].restR;
        const base = (f * bones.length + b) * 4;
        for (let c = 0; c < 4; c += 1) {
          rot[base + c] = Math.max(-QUANT, Math.min(QUANT, Math.round((q[c] || 0) * QUANT)));
        }
        const p = slot.translation ? sampleChannel(slot.translation, t) : bones[b].restT;
        const tbase = (f * bones.length + b) * 3;
        trans[tbase] = p[0] || 0;
        trans[tbase + 1] = p[1] || 0;
        trans[tbase + 2] = p[2] || 0;
      }
    }
    animations[anim.name] = {
      fps: FPS,
      frames: frameCount,
      duration: Number(maxTime.toFixed(3)),
      moved: Array.from(hasTrans).some((v) => v === 1),
      rot: Array.from(rot),
      trans: Array.from(trans.map((v) => Number(v.toFixed(4)))),
    };
  }

  const payload = {
    source: "Quaternius Universal Animation Library (Godot Standard rig)",
    fps: FPS,
    quant: QUANT,
    bones: bones.map((b) => ({
      name: b.name,
      parent: b.parent,
      t: b.restT.map((v) => Number(v.toFixed(4))),
      r: b.restR.map((v) => Number(v.toFixed(4))),
    })),
    actions: animations,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload));
  const size = fs.statSync(OUT).size;
  const names = Object.keys(animations);
  console.log(`骨架骨头：${bones.length} 根（含位移的骨头会按帧写 translation）`);
  console.log(`动作：${names.length} 个（跳过 A_TPose）${skipped ? "" : ""}`);
  console.log(`关键帧：${names.reduce((sum, n) => sum + animations[n].frames, 0)} 帧（${FPS}fps）`);
  console.log(`输出：${OUT}（${(size / 1048576).toFixed(2)} MB）`);
  console.log(`动作清单：${names.join(", ")}`);
}

main();
