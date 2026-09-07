// 角色绑定封装：调用 Blender 无头模式自动绑定 + 动作库，输出带骨骼+动画的 GLB。
// 用法: node rig-character.mjs <input.glb> <output.glb> [身高m=1.75]
// 依赖: W:\Blender\blender.exe（便携版）、W:\data\pose_library\...\AnimationLibrary_Godot_Standard.gltf
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "..");
const BLENDER = path.join(ROOT, "Blender", "blender-4.2.10-windows-x64", "blender.exe");
const RIG_SCRIPT = path.join(import.meta.dirname, "auto-rig-character.py");
const ANIM_GLTF = path.join(ROOT, "data", "pose_library", "gltf-universal-animation-library-main", "glTF", "AnimationLibrary_Godot_Standard.gltf");

const [inputGlb, outputGlb, heightArg] = process.argv.slice(2);
if (!inputGlb || !outputGlb) {
  console.error("用法: node rig-character.mjs <input.glb> <output.glb> [身高m=1.75]");
  process.exit(1);
}
const height = Number(heightArg) || 1.75;

async function ensureBlender() {
  try {
    await fs.access(BLENDER);
  } catch {
    throw new Error(`Blender 未就绪: ${BLENDER}`);
  }
}

async function main() {
  await ensureBlender();
  await fs.access(inputGlb);
  await fs.access(ANIM_GLTF);
  await fs.mkdir(path.dirname(outputGlb), { recursive: true });
  console.log(`绑定: ${inputGlb} → ${outputGlb} (身高 ${height}m)`);
  const { stdout } = await execFileP(
    BLENDER,
    ["-b", "-P", RIG_SCRIPT, "--", inputGlb, outputGlb, ANIM_GLTF, String(height)],
    { timeout: 20 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }
  );
  await fs.access(outputGlb);
  const st = await fs.stat(outputGlb);
  console.log(`完成: ${outputGlb} (${(st.size / 1048576).toFixed(1)}MB)`);
  console.log(stdout.slice(-1500));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
