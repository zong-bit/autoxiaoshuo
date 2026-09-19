// 期3场景设计Agent冒烟测试：只测纯逻辑（合并策略），不碰 LLM/落盘。
// 运行：node scripts/smoke_scenes.mjs
import { mergeSceneEntries } from "../lib/agents/scenes.js";
import { normalizeRegistry } from "../lib/registries/schema.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}

const existingByName = new Map([
  ["义体铺", { name: "义体铺", space: "旧", baseImagePrompt: "旧提示词", baseImageId: "img_old", humanConfirmed: true }],
  ["街道", { name: "街道", space: "", baseImagePrompt: "雏形提示词", baseImageId: "", humanConfirmed: false }],
]);
const designed = [
  { name: "街道", space: "新空间", baseImagePrompt: "新提示词", visualAnchor: "锚点", humanConfirmed: false },
  { name: "天台", space: "新", baseImagePrompt: "新2", visualAnchor: "锚2", humanConfirmed: false },
];
const merged = mergeSceneEntries(["义体铺", "街道", "天台"], existingByName, designed);

check("三条全保留且顺序一致", merged.length === 3 && merged[0].name === "义体铺" && merged[2].name === "天台");
check("人工确认条目不被新设计覆盖", merged[0].space === "旧" && merged[0].humanConfirmed === true);
check("已生成基准图 id 保留", merged[0].baseImageId === "img_old");
check("未确认条目采用新设计", merged[1].space === "新空间" && merged[1].baseImagePrompt === "新提示词");
check("全新场景直接入表", merged[2].baseImagePrompt === "新2");
check("街道无旧图 id 不凭空多出", merged[1].baseImageId === "");

// 旧图 id 优先于新设计里的 id（重设计不丢已生成图）
const merged2 = mergeSceneEntries(
  ["街道"],
  new Map([["街道", { name: "街道", baseImageId: "img_x", humanConfirmed: false }]]),
  [{ name: "街道", baseImageId: "img_new", humanConfirmed: false }],
);
check("prev.baseImageId 优先", merged2[0].baseImageId === "img_x");

// visualBible 归一化保留 humanConfirmed（期3修复）
const bible = normalizeRegistry("visualBible", { tone: "青灰", atmosphereSuffix: "胶片感", humanConfirmed: true });
check("visualBible 保留 humanConfirmed", bible.humanConfirmed === true);
const bible2 = normalizeRegistry("visualBible", { tone: "青灰" });
check("visualBible 默认未确认", bible2.humanConfirmed === false);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
