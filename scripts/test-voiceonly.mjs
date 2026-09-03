import assert from "node:assert/strict";
import { checkReferenceImages } from "../server/lib/expansion.js";

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log("画外音角色不生成形象图");

const segBase = {
  scene: "义体铺",
  characters: ["宗馨薇", "观澜", "磨刀人A"],
  storyText: "宗馨薇在拆解台上醒来，磨刀人A在门口磨刀。",
  characterPositions: [
    { name: "宗馨薇", position: "躺在拆解台上", state: "昏迷初醒" },
    { name: "磨刀人A", position: "门口", state: "磨刀" },
  ],
  dialogueDetails: [
    { text: "别动。", speaker: "观澜", mode: "off", voiceover: true, note: "画外音V.O.，脑内" },
    { text: "醒了？", speaker: "磨刀人A", mode: "speech" },
  ],
  imagePrompts: [],
};

ok("画外音角色（观澜）不再进入 imagePrompts 生成队列", () => {
  const result = checkReferenceImages(segBase, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("观澜"), `观澜不应出现，实际：${names.join("、")}`);
  assert.ok(names.includes("磨刀人A"), "实体角色仍应生成");
});

ok("画外音角色的残留 imagePrompt 条目被剔除（脏数据清洗）", () => {
  const segment = {
    ...segBase,
    imagePrompts: [
      { type: "character", name: "观澜", needsGeneration: true, reason: "旧脏数据", prompt: "观澜设定图" },
    ],
  };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("观澜"), `残留条目应被剔除，实际：${names.join("、")}`);
});

ok("角色只有画外音台词但有站位记录时，仍生成形象图", () => {
  const segment = {
    ...segBase,
    characterPositions: [
      { name: "宗馨薇", position: "拆解台", state: "" },
      { name: "磨刀人A", position: "门口", state: "" },
      { name: "观澜", position: "内间门口阴影处", state: "声音来源" },
    ],
  };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(names.includes("观澜"), "有实体站位的角色应生成形象图");
});

ok("角色台词一画外音一实声（混合）时不剔除", () => {
  const segment = {
    ...segBase,
    dialogueDetails: [
      { text: "别动。", speaker: "观澜", mode: "off", voiceover: true },
      { text: "快跑。", speaker: "观澜", mode: "speech" },
    ],
  };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(names.includes("观澜"), "混合模式角色应保留");
});

ok("无台词角色（纯出场）不受影响", () => {
  const segment = {
    ...segBase,
    characters: ["宗馨薇", "磨刀人A", "女孩"],
    dialogueDetails: [
      { text: "别动。", speaker: "观澜", mode: "off", voiceover: true },
    ],
  };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("观澜"));
  assert.ok(names.includes("女孩"), "无台词实体角色正常生成");
});

ok("已有参考图的角色沿用现有图（voiceOnly 判定不干扰匹配）", () => {
  const images = [
    { id: "img1", kind: "character", label: "宗馨薇" },
    { id: "img2", kind: "scene", label: "义体铺" },
  ];
  const result = checkReferenceImages(segBase, images);
  assert.ok(result.imageIds.includes("img1"));
  assert.ok(result.imageIds.includes("img2"));
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("宗馨薇"), "有图角色不进生成队列");
});

console.log(`\n全部通过：${passed} 项`);
