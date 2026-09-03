// 一次性修复：把历史缓存的 TRELLIS GLB（原生坐标）烘焙成归一化坐标。
// 场景→地板10m跨度；人物→身高1.75m。与 runner 里的变换同一算法（glb-transform.mjs）。
import fs from "node:fs";
import path from "node:path";
import { transformGlbFile, analyzeSceneTransform, analyzeCharacterTransform, glbVertices } from "./glb-transform.mjs";

const dirs = [
  { dir: "W:/data/generated/trellis_scene", kind: "scene" },
  { dir: "W:/data/generated/trellis_character", kind: "character" },
];

for (const { dir, kind } of dirs) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith("_tex.glb"));
  } catch {
    console.log(`[skip] ${dir} 不存在`);
    continue;
  }
  for (const f of entries) {
    const file = path.join(dir, f);
    const verts = glbVertices(fs.readFileSync(file));
    if (!verts.length) {
      console.log(`[skip] ${f} 无顶点`);
      continue;
    }
    const ys = verts.map((v) => v[1]);
    const span = Math.max(...ys) - Math.min(...ys);
    if (span > 2) {
      console.log(`[skip] ${f} 已归一化（y 跨度 ${span.toFixed(1)}）`);
      continue;
    }
    const t = kind === "scene" ? analyzeSceneTransform(verts, 10) : analyzeCharacterTransform(verts, 1.75);
    await transformGlbFile(file, t.center, t.scale);
    console.log(
      `[fixed] ${f} → ${kind === "scene" ? `span=${t.spanMeters ?? "?"}m height=${t.heightMeters ?? "?"}m` : "height=1.75m"}`,
    );
  }
}
console.log("done");
