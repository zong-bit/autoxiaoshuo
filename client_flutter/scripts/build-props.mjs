// 把开源 CC0 道具底模（Quaternius 素材包，来自 github.com/trebeljahr/quaternius-showcase）
// 提取成客户端能直接读的一份 JSON。
//
// 为什么自己提取：我们的渲染管线是自绘的（不引 3D 引擎），只需要"三角形 + 基色"。
// 直接从 glb 里把顶点/索引/材质基色取出来、应用节点变换、量化成整数，体积小、解析快。
// 每个模型同时记下**原始包围盒** —— 客户端据此把它缩放到场景卡给的真实尺寸。
//
// 用法：node scripts/build-props.mjs
import fs from "node:fs";
import path from "node:path";

const PROPS_DIR = path.resolve(import.meta.dirname, "..", "assets", "models", "props");
const OUT = path.resolve(import.meta.dirname, "..", "assets", "models", "props.json");

const COMPONENTS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const SIZES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** 线性光 → sRGB 传输函数（glTF 的 baseColorFactor 是线性值） */
function _linearToSrgb(value) {
  const v = Math.min(1, Math.max(0, value));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function readGlb(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("不是 glb");
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset < buf.length) {
    const length = buf.readUInt32LE(offset);
    const type = buf.readUInt32LE(offset + 4);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(data.toString("utf8"));
    if (type === 0x004e4942) bin = data;
    offset += 8 + length;
  }
  if (!json || !bin) throw new Error("glb 缺块");
  return { json, bin };
}

function accessorOf(json, bin, index) {
  const accessor = json.accessors[index];
  const view = json.bufferViews[accessor.bufferView];
  const Ctor = COMPONENTS[accessor.componentType];
  const size = SIZES[accessor.type];
  const start = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const stride = view.byteStride || 0;
  const out = new Ctor(accessor.count * size);
  if (!stride || stride === size * Ctor.BYTES_PER_ELEMENT) {
    out.set(new Ctor(bin.buffer, bin.byteOffset + start, accessor.count * size));
  } else {
    for (let i = 0; i < accessor.count; i += 1) {
      out.set(new Ctor(bin.buffer, bin.byteOffset + start + i * stride, size), i * size);
    }
  }
  return out;
}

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

function nodeMatrix(node) {
  if (node.matrix) return node.matrix;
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

function transformPoint(m, x, y, z) {
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}

function extract(file) {
  const { json, bin } = readGlb(file);
  const parts = [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let triangles = 0;

  const walk = (nodeIndex, parent) => {
    const node = json.nodes[nodeIndex];
    const matrix = mul(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      for (const primitive of json.meshes[node.mesh].primitives) {
        const mode = primitive.mode ?? 4;
        if (mode !== 4) continue; // 只要三角形
        const positions = accessorOf(json, bin, primitive.attributes.POSITION);
        const indices = primitive.indices !== undefined
          ? Array.from(accessorOf(json, bin, primitive.indices))
          : Array.from({ length: positions.length / 3 }, (_, i) => i);
        const material = primitive.material !== undefined ? json.materials?.[primitive.material] : null;
        const base = material?.pbrMetallicRoughness?.baseColorFactor;
        // baseColorFactor 是**线性空间**的颜色，而我们渲染时直接把颜色当屏幕色用。
        // 不转换的话木头（线性 0.09）会渲染成近黑（用户看到的就是"一片黑疙瘩"），
        // 所以这里做一次线性 → sRGB 的传输函数转换。
        const color = base
          ? [0, 1, 2].map((i) => Math.round(_linearToSrgb(base[i]) * 255))
          : [176, 176, 176];
        const verts = [];
        for (let i = 0; i < positions.length; i += 3) {
          const [x, y, z] = transformPoint(matrix, positions[i], positions[i + 1], positions[i + 2]);
          verts.push(x, y, z);
          for (let k = 0; k < 3; k += 1) {
            const value = [x, y, z][k];
            if (value < min[k]) min[k] = value;
            if (value > max[k]) max[k] = value;
          }
        }
        triangles += indices.length / 3;
        // 量化到毫米，减小体积
        parts.push({
          color,
          positions: verts.map((value) => Math.round(value * 1000)),
          indices,
        });
      }
    }
    for (const child of node.children || []) walk(child, matrix);
  };

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const nodeIndex of json.scenes[json.scene ?? 0].nodes) walk(nodeIndex, identity);

  if (!parts.length) return null;

  // 绕序体检：我们的渲染器靠三角形绕序（右手系 (v1-v0)×(v2-v0) 朝外）同时做背面剔除与光照，
  // 绕序反了表现就是"转到某个角度模型缺一块"（踩过一次）。用散度定理算有符号体积：
  // 闭合网格若整体朝外，体积为正；为负说明整份模型绕序是反的 → 统一翻转索引。
  let volume = 0;
  for (const part of parts) {
    const p = part.positions;
    for (let i = 0; i + 2 < part.indices.length; i += 3) {
      const a = part.indices[i] * 3, b = part.indices[i + 1] * 3, c = part.indices[i + 2] * 3;
      volume += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
        + p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2])
        + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
    }
  }
  if (volume < 0) {
    for (const part of parts) {
      const indices = part.indices;
      for (let i = 0; i + 2 < indices.length; i += 3) {
        const swap = indices[i + 1];
        indices[i + 1] = indices[i + 2];
        indices[i + 2] = swap;
      }
    }
  }

  // 让模型底面落在 y=0、水平居中（客户端只要按尺寸缩放再放位置就行）
  const centerX = (min[0] + max[0]) / 2;
  const centerZ = (min[2] + max[2]) / 2;
  for (const part of parts) {
    for (let i = 0; i < part.positions.length; i += 3) {
      part.positions[i] = Math.round((part.positions[i] - Math.round(centerX * 1000)));
      part.positions[i + 1] = Math.round(part.positions[i + 1] - Math.round(min[1] * 1000));
      part.positions[i + 2] = Math.round((part.positions[i + 2] - Math.round(centerZ * 1000)));
    }
  }
  return {
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    triangles,
    parts,
  };
}

const out = {};
for (const file of fs.readdirSync(PROPS_DIR).filter((name) => name.endsWith(".glb"))) {
  const name = file.replace(/\.glb$/, "");
  try {
    const model = extract(path.join(PROPS_DIR, file));
    if (!model) {
      console.log(`跳过 ${name}（没有三角形）`);
      continue;
    }
    out[name] = model;
    console.log(
      `${name.padEnd(22)} 三角 ${String(model.triangles).padStart(5)}  原始尺寸 ${model.size.map((v) => v.toFixed(2)).join(" × ")} m`,
    );
  } catch (error) {
    console.log(`失败 ${name}：${error.message}`);
  }
}

fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`\n写出 ${OUT}（${(fs.statSync(OUT).size / 1024).toFixed(0)} KB，${Object.keys(out).length} 个模型）`);
