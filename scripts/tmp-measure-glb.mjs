// 临时测量脚本：解析 GLB JSON chunk 的 POSITION accessor min/max
import fs from "node:fs";

function glbBBox(file) {
  const buf = fs.readFileSync(file);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let count = 0;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      const acc = json.accessors[prim.attributes.POSITION];
      if (acc?.min) {
        count += 1;
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], acc.min[i]);
          max[i] = Math.max(max[i], acc.max[i]);
        }
      }
    }
  }
  return { positionAccessors: count, min, max, size: max.map((v, i) => v - min[i]) };
}

for (const f of process.argv.slice(2)) {
  const r = glbBBox(f);
  console.log(f.split("\\").pop());
  console.log("  min:", r.min.map((v) => v.toFixed(3)).join(", "), " max:", r.max.map((v) => v.toFixed(3)).join(", "));
  console.log("  size:", r.size.map((v) => v.toFixed(3)).join(", "), " (x,y,z) accessors:", r.positionAccessors);
}
