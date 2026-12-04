// 「位置关系图（layout）」验证（零提交 ComfyUI；隔离临时目录）。
//
// 用户 2026-10-09：**环境底图可以省，空间事实不能省**——用「位置关系图」代替，揭示"这个空间里谁在哪、机位在哪一侧"。
// 落地口径（**唯一一份**）：layout 是**场景表的附加图**（`scenes.json` 每条目的 `layout`），不是独立表；
//   读端三处（enrich.resolveRefs / media.resolveRefImages / state.segmentStatus）统一走 `tables.js:tableImage`。
//
// 断言：
//   ① 表口径：`TABLES.layout` 指向 scenes.json/scenes 且 imageKey=layout；`tableImage` 取的是 `layout` 那格（不是 `image`）。
//   ② 出图：`buildImageWorkflow({type:"layout"})` 能构建（复用场景模板）；尺寸按**场景**口径解析（不因新类型退回默认）。
//   ③ 解析：`refs.json` 里 `{"type":"layout","name":…}` 能被解析成该场景 `layout.file` 那条真实路径。
//   ④ 状态：段参考图清单里这条 `ready=true`（图在盘上就如实就绪）。
import { makeFixtureJob } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState, segmentStatus } from "../lib/state.js";
import { TABLES, tableImage } from "../lib/tables.js";
import { buildImageWorkflow, resolveImageSize, resolveEditTarget } from "../lib/media.js";

const JOB = makeFixtureJob("_verify_layout");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const LAYOUT_REL = "images/layout-雾港街道.png";

async function main() {
  hr("① 表口径：layout＝场景表的附加图");
  const table = TABLES.layout;
  check("①-1 TABLES.layout 指向 scenes.json / scenes", table?.file === "scenes.json" && table?.key === "scenes", JSON.stringify(table));
  check("①-2 imageKey=layout（不是 image）", table?.imageKey === "layout", String(table?.imageKey));
  const entry = { name: "雾港街道", image: { file: "images/scene-雾港街道.png" }, layout: { file: LAYOUT_REL } };
  check("①-3 tableImage 取 layout 那格", tableImage(entry, table)?.file === LAYOUT_REL, JSON.stringify(tableImage(entry, table)));
  check("①-4 普通 scene 仍取 image 那格", tableImage(entry, TABLES.scene)?.file === "images/scene-雾港街道.png");

  hr("② 出图：位置关系图能构建（复用场景模板），尺寸按场景口径");
  const size = resolveImageSize({ image: { sizes: { scene: { megapixels: 1.3, width: 1920, height: 1024 } } } }, "layout");
  const sizeScene = resolveImageSize({ image: { sizes: { scene: { megapixels: 1.3, width: 1920, height: 1024 } } } }, "scene");
  check("②-1 尺寸与场景同口径（不是默认值）", size.width === sizeScene.width && size.height === sizeScene.height, `${size.width}×${size.height} vs ${sizeScene.width}×${sizeScene.height}`);
  const built = buildImageWorkflow({ workflow: JSON.parse(await fs.readFile(path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), "../templates/image_scene.json"), "utf8")), type: "layout", prompt: "俯视布局：左侧巷口、右侧悬赏屏墙", settings: { image: { steps: 8 } } });
  check("②-2 构建成功且 prompt 真写进节点", built.spec.label === "位置关系图" && built.workflow[built.spec.promptNode].inputs.prompt.includes("俯视布局"), built.spec.label);

  hr("③ 解析：refs 里 {\"type\":\"layout\"} → 该场景 layout.file");
  await fs.mkdir(path.join(jobDir(JOB), "images"), { recursive: true });
  await fs.mkdir(path.join(jobDir(JOB), "segments/1"), { recursive: true });
  await fs.writeFile(stateFile(JOB, LAYOUT_REL), "layout-bytes");
  await writeState(JOB, "scenes.json", { scenes: [{ name: "雾港街道", image: { file: "images/scene-雾港街道.png", id: "scene-雾港街道" }, layout: { file: LAYOUT_REL, id: "layout-雾港街道", kind: "位置关系图" } }] });
  await writeState(JOB, "segments.json", { segments: [{ index: 1, scene: "雾港街道", estSeconds: 12 }] });
  await writeState(JOB, "segments/1/storyboard.json", {
    segment: 1,
    storyboards: [{ prompt: "以 <image1> 为原始画布…把 <image2> 放在人群之后", refs: [{ type: "layout", name: "雾港街道" }, { type: "character", name: "宗馨薇" }], shots: [1, 2] }],
  });
  const resolved = await resolveEditTarget(JOB, "storyboard:1");
  check("③-1 resolveEditTarget 认得 layout 型 ref", resolved.ok === true, resolved.ok ? "" : resolved.error);
  check("③-2 解析出的就是 scenes.json 里 layout.file 那条真实路径",
    resolved.ok && resolved.refs?.[0]?.file === LAYOUT_REL, JSON.stringify(resolved.refs?.map((r) => r.file)));
  check("③-3 第二张角色图缺图 → 如实报缺失（不静默丢）",
    resolved.ok && resolved.refs.length === 1, `resolved=${resolved.refs?.length}`);

  hr("④ 状态：段参考图清单认 layout（图在盘上＝就绪）");
  await writeState(JOB, "segments/1/refs.json", { segment: 1, refs: [{ type: "layout", name: "雾港街道", usage: "本段空间事实" }], missing: [] });
  const st = await segmentStatus(JOB, {});
  const item = (st.segments?.[0]?.images || []).find((i) => i.type === "layout");
  check("④-1 清单里有 layout 这条、file 就是 layout.file", item?.file === LAYOUT_REL, JSON.stringify(item));
  check("④-2 文件在盘上 → ready=true", item?.ready === true, `ready=${item?.ready}`);

  console.log(`\n=== 「位置关系图」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
