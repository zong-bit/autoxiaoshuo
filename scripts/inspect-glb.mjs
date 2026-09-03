// GLB 结构体检：解析 JSON chunk，输出节点变换、网格包围盒、NaN/异常值。
// 用法: node inspect-glb.mjs <file.glb> [file2.glb ...]
import fs from "node:fs";

const fmt = (v) => (Array.isArray(v) ? `[${v.map((x) => Number(x.toFixed(3))).join(",")}]` : String(v));
const hasNaN = (v) => Array.isArray(v) && v.some((x) => !Number.isFinite(x));

for (const file of process.argv.slice(2)) {
  const buf = fs.readFileSync(file);
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546c67) {
    console.log(`${file}: 不是 GLB（magic=${magic.toString(16)}），大小 ${buf.length}`);
    continue;
  }
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  const json = JSON.parse(buf.slice(20, 20 + jsonLen).toString("utf8"));
  console.log(`\n=== ${file} (${(buf.length / 1048576).toFixed(1)}MB, chunkType=${jsonType.toString(16)}) ===`);
  console.log(`generator: ${json.asset?.generator || "?"} | scenes:${json.scenes?.length} nodes:${json.nodes?.length} meshes:${json.meshes?.length} materials:${json.materials?.length} textures:${json.textures?.length} images:${json.images?.length}`);

  // 根场景节点链上的变换
  const sceneNodes = json.scenes?.[0]?.nodes || [];
  const walk = (idx, depth, parentT) => {
    const n = json.nodes[idx] || {};
    const t = n.translation || [0, 0, 0];
    const s = n.scale || [1, 1, 1];
    const warn = [];
    if (hasNaN(t) || hasNaN(s) || hasNaN(n.rotation)) warn.push("NaN!!");
    if (Math.abs(t[0]) > 1000 || Math.abs(t[1]) > 1000 || Math.abs(t[2]) > 1000) warn.push("位移过大");
    if (s[0] <= 0 || s[1] <= 0 || s[2] <= 0) warn.push(`非正缩放 ${fmt(s)}`);
    if (n.matrix) warn.push(`自带matrix ${fmt(n.matrix)}`);
    const mesh = n.mesh != null ? json.meshes?.[n.mesh] : null;
    let meshInfo = "";
    if (mesh) {
      const posAcc = mesh.primitives?.map((p) => json.accessors?.[p.attributes?.POSITION]).filter(Boolean) || [];
      const mins = posAcc.map((a) => a.min);
      const maxs = posAcc.map((a) => a.max);
      meshInfo = ` | mesh#${n.mesh} prims:${mesh.primitives?.length} pos范围 min:${mins.map(fmt).join("/")} max:${maxs.map(fmt).join("/")}`;
      for (const a of posAcc) if (!a.min || !a.max || hasNaN(a.min) || hasNaN(a.max)) warn.push("pos包围盒无效");
    }
    console.log(`${"  ".repeat(depth)}node#${idx} name:${n.name || "-"} t:${fmt(t)} r:${n.rotation ? fmt(n.rotation) : "0"} s:${fmt(s)}${meshInfo}${warn.length ? " ⚠ " + warn.join("; ") : ""}`);
    for (const c of n.children || []) walk(c, depth + 1, t);
  };
  sceneNodes.forEach((idx) => walk(idx, 0, [0, 0, 0]));

  // 全局 pos accessor 最值（判断整体尺度）
  const poss = (json.accessors || []).filter((a) => a.min && a.max && a.min.length === 3);
  if (poss.length) {
    const gmin = [0, 1, 2].map((i) => Math.min(...poss.map((a) => a.min[i])));
    const gmax = [0, 1, 2].map((i) => Math.max(...poss.map((a) => a.max[i])));
    console.log(`全部POSITION accessor 全局范围 min:${fmt(gmin)} max:${fmt(gmax)} 尺寸:${fmt(gmax.map((v, i) => v - gmin[i]))}`);
  }
  // 材质与贴图
  const mats = json.materials || [];
  if (mats.length) {
    const m0 = mats[0];
    console.log(`材质[0]: ${JSON.stringify({ name: m0.name, pbr: !!m0.pbrMetallicRoughness?.baseColorTexture, doubleSided: m0.doubleSided, alphaMode: m0.alphaMode })}`);
  }
}
