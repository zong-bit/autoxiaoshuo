// 把开源人形底模（Mixamo Xbot.glb，来自 three.js 官方示例库）转成客户端能直接驱动的紧凑格式。
//
// 为什么这么转：我们的渲染管线是自绘的（不引 3D 引擎），现有动作库是**骨骼关节位置**，
// 所以不搬整套蒙皮矩阵体系，而是：
//   ① 记下每个顶点的**静止位置**（相对它所属骨骼的偏移）与所属骨骼
//   ② 运行时用动作库给出的关节位置，算出该骨骼"从静止到当前"的旋转+平移
//   ③ 顶点 = 骨骼当前位置 + 旋转 × 静止偏移
// 这样一套骨骼驱动全场（人形网格 + 动作库都不用改），CPU 也就几千顶点的量。
//
// 用法：node scripts/build-xbot.mjs
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(import.meta.dirname, "..", "assets", "models", "Xbot.glb");
const OUT = path.resolve(import.meta.dirname, "..", "assets", "models", "xbot_rig.json");

const buf = fs.readFileSync(SRC);
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("不是 glb 文件");
let offset = 12;
let json = null;
let bin = null;
while (offset < buf.length) {
  const chunkLength = buf.readUInt32LE(offset);
  const chunkType = buf.readUInt32LE(offset + 4);
  const data = buf.subarray(offset + 8, offset + 8 + chunkLength);
  if (chunkType === 0x4e4f534a) json = JSON.parse(data.toString("utf8"));
  if (chunkType === 0x004e4942) bin = data;
  offset += 8 + chunkLength;
}
if (!json || !bin) throw new Error("glb 缺 JSON 或 BIN 块");

const COMPONENTS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const SIZES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function readAccessor(index) {
  const accessor = json.accessors[index];
  const view = json.bufferViews[accessor.bufferView];
  const Ctor = COMPONENTS[accessor.componentType];
  const size = SIZES[accessor.type];
  const start = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const out = new Ctor(accessor.count * size);
  const stride = view.byteStride || 0;
  if (!stride || stride === size * Ctor.BYTES_PER_ELEMENT) {
    const raw = new Ctor(bin.buffer, bin.byteOffset + start, accessor.count * size);
    out.set(raw);
  } else {
    for (let i = 0; i < accessor.count; i += 1) {
      const base = bin.byteOffset + start + i * stride;
      const item = new Ctor(bin.buffer, base, size);
      out.set(item, i * size);
    }
  }
  return out;
}

// ---- 网格：位置 + 每顶点的主骨骼 ----
// 注意别拿 meshes[0]：Xbot.glb 里有两个网格 —— Beta_Joints（每根骨骼一个球的**关节标记**，
// 给调试看的）和 Beta_Surface（**真正的身体**）。取错的话人形会被画成一堆红球
// （实测踩过：远看像关节球串，近看全是球面，还以为是相机太近）。
const jointNode = json.nodes.find((n) => n.mesh !== undefined && /surface/i.test(n.name || ''));
const fallbackNode = json.nodes
  .filter((n) => n.mesh !== undefined)
  .sort((a, b) => (json.accessors[json.meshes[b.mesh].primitives[0].attributes.POSITION].count)
    - (json.accessors[json.meshes[a.mesh].primitives[0].attributes.POSITION].count))[0];
const meshNode = jointNode || fallbackNode;
const mesh = json.meshes[meshNode.mesh];
const primitive = mesh.primitives[0];
console.log(`取网格：${meshNode.name}（顶点 ${json.accessors[primitive.attributes.POSITION].count}）`);
const positions = readAccessor(primitive.attributes.POSITION);
const joints = readAccessor(primitive.attributes.JOINTS_0);
const weights = readAccessor(primitive.attributes.WEIGHTS_0);
const indices = readAccessor(primitive.indices);

// ---- 骨骼：静止世界位置（用节点链上的局部变换乘出来）----
const skin = json.skins[0];
const jointNodes = skin.joints;

function mul(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

function trsToMatrix(node) {
  const t = node.translation || [0, 0, 0];
  const r = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

function worldMatrixOf(nodeIndex) {
  const chain = [];
  let cursor = nodeIndex;
  while (cursor !== undefined) {
    chain.unshift(cursor);
    cursor = json.nodes[cursor].parent;
  }
  let matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const index of chain) {
    matrix = mul(matrix, trsToMatrix(json.nodes[index]));
  }
  return matrix;
}

// 补上父子关系（glTF 的 nodes 只有 children，没有 parent）
json.nodes.forEach((node, index) => {
  for (const child of node.children || []) json.nodes[child].parent = index;
});

const boneRest = jointNodes.map((nodeIndex) => {
  const m = worldMatrixOf(nodeIndex);
  return { name: json.nodes[nodeIndex].name || `bone_${nodeIndex}`, world: [m[12], m[13], m[14]] };
});

// 顶点 → 主骨骼（权重最大的那根）。
// **坑**：JOINTS_0 里存的是"关节序号"（skin.joints 数组的下标），不是节点序号 ——
// 拿它去查节点表的话每根顶点都会配到不相干的骨骼上（静止姿态照样正常，一摆动作整个人就散架，
// 实测踩过：一条手臂放下来，手掌手指却飞出去一米多）。
const jointCount = jointNodes.length;
const vertexCount = positions.length / 3;
const vertexBone = new Uint8Array(vertexCount);
const vertexOffset = new Float32Array(vertexCount * 3);
let skipped = 0;
let worstOffset = 0;
for (let v = 0; v < vertexCount; v += 1) {
  let bestWeight = -1;
  let bestBone = 0;
  for (let k = 0; k < 4; k += 1) {
    const w = weights[v * 4 + k];
    if (w > bestWeight) {
      bestWeight = w;
      bestBone = Math.min(Math.max(0, joints[v * 4 + k] | 0), jointCount - 1);
    }
  }
  if (bestWeight <= 0) skipped += 1;
  vertexBone[v] = bestBone;
  const rest = boneRest[bestBone].world;
  vertexOffset[v * 3] = positions[v * 3] - rest[0];
  vertexOffset[v * 3 + 1] = positions[v * 3 + 1] - rest[1];
  vertexOffset[v * 3 + 2] = positions[v * 3 + 2] - rest[2];
  const mag = Math.hypot(vertexOffset[v * 3], vertexOffset[v * 3 + 1], vertexOffset[v * 3 + 2]);
  if (mag > worstOffset) worstOffset = mag;
}

const payload = {
  name: "Xbot",
  source: "three.js examples/models/gltf/Xbot.glb (Mixamo 底模, CC0/示例用途)",
  vertexCount,
  triangleCount: indices.length / 3,
  bones: boneRest.map((bone) => bone.name),
  boneRest: boneRest.map((bone) => bone.world.map((value) => Math.round(value * 1e4) / 1e4)),
  // 骨骼父级：沿**节点**的父子关系上溯到最近的关节（这里查的是节点表，是对的）
  boneParent: jointNodes.map((nodeIndex) => {
    const byNode = new Map(jointNodes.map((joint, i) => [joint, i]));
    let cursor = json.nodes[nodeIndex].parent;
    while (cursor !== undefined && !byNode.has(cursor)) cursor = json.nodes[cursor].parent;
    return cursor === undefined ? -1 : byNode.get(cursor);
  }),
  vertexBone: Array.from(vertexBone),
  vertexOffset: Array.from(vertexOffset, (value) => Math.round(value * 1e4) / 1e4),
  indices: Array.from(indices),
};

fs.writeFileSync(OUT, JSON.stringify(payload));
console.log(`顶点 ${vertexCount}｜三角 ${payload.triangleCount}｜骨骼 ${boneRest.length}｜无权重顶点 ${skipped}`);
console.log(`最大顶点偏移 ${worstOffset.toFixed(2)}m（偏移超过 0.5m 基本就是骨骼配错了，一摆动作会飞出去）`);
console.log(`写出 ${OUT}（${(fs.statSync(OUT).size / 1024).toFixed(0)} KB）`);
console.log(`骨骼名示例：${boneRest.slice(0, 6).map((bone) => bone.name).join(", ")}`);
