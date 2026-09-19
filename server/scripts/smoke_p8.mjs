// 期8方案二冒烟：A9 图片提示词师 / A10 视频提示词师 / 总控注册表补丁（纯函数，不调模型）。
// applyRegistryPatches 会真实落盘到 data/jobs/<jobId>/registries/，用一次性测试 id 并在结束时删除。
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { collectMissingTargets, validateImagePrompts, mergeImagePromptsIntoSegments } from "../lib/agents/imagePrompts.js";
import { buildModeTail, videoPromptSystem } from "../lib/agents/videoPrompts.js";
import { normalizeRegistryPatches, applyRegistryPatches } from "../lib/agentRegistryPatch.js";
import { loadAgentSystem } from "../lib/agents/base.js";
import { JOBS_DIR } from "../lib/settings.js";

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

// —— A9：缺图条目收集 ——
const job = {
  registries: {
    characterRegistry: {
      characters: [
        { id: "CH001", name: "甲", appearanceAnchor: "齐肩黑发", wardrobe: "白衬衫", build: "" },
        { id: "CH002", name: "乙", appearanceAnchor: "寸头", wardrobe: "", build: "壮" },
        { id: "CH003", name: "丙", appearanceAnchor: "长发", wardrobe: "", build: "" },
      ],
    },
    propRegistry: {
      props: [
        { id: "PR001", name: "红酒杯", appearanceAnchor: "高脚透明", trajectory: "餐桌→手中", recurring: true, interactive: true },
        { id: "PR002", name: "纸巾", appearanceAnchor: "白色", trajectory: "", recurring: false, interactive: false },
        { id: "PR003", name: "液压剪", appearanceAnchor: "橙红", trajectory: "甲拿起", recurring: false, interactive: true },
      ],
    },
    narrativeSkeleton: { chapters: [{ location: "客厅", characters: ["甲", "乙"], props: ["红酒杯"], summary: "对饮" }] },
  },
  cast: [{ name: "甲" }, { name: "乙" }],
  images: [{ id: "img1", kind: "character", label: "甲" }],
  segments: [
    { title: "1", characters: ["甲", "乙"], storyText: "甲拿起红酒杯", summary: "", dialogueLines: [] },
    { title: "2", characters: ["甲", "乙"], storyText: "乙把红酒杯放回桌上，顺手收起液压剪", summary: "", dialogueLines: [] },
  ],
};

check("A9 收集缺图：有图的甲排除、出场的乙入列、未出场的丙排除", () => {
  const targets = collectMissingTargets(job);
  const names = targets.map((t) => `${t.type}:${t.name}`);
  assert.ok(names.includes("character:乙"), "缺图角色乙应入列");
  assert.ok(!names.includes("character:甲"), "已有图的甲不应入列");
  assert.ok(!names.includes("character:丙"), "未出场角色丙不应入列");
});
// 用户定稿（2026-09-15）：道具图只给"反复出现"（跨 ≥2 段）的道具，一次性道具交视频模型现场生成
check("A9 道具：跨 ≥2 段反复出现的道具入列，只出现 1 段的一次性道具不入列", () => {
  const names = collectMissingTargets(job).map((t) => `${t.type}:${t.name}`);
  assert.ok(names.includes("prop:红酒杯"), "两段都出现的道具应入列");
  assert.ok(!names.includes("prop:液压剪"), "只在第 2 段出现的一次性道具不出单品图");
  assert.ok(!names.includes("prop:纸巾"), "一次都没提到的道具同样不入列");
});
check("A9 锚点拼接进 target", () => {
  const t = collectMissingTargets(job).find((x) => x.name === "乙");
  assert.ok(t.anchor.includes("寸头") && t.anchor.includes("壮"));
});

// —— A9：输出校验 ——
check("A9 校验：name 不在清单的条目被过滤", () => {
  const targets = collectMissingTargets(job);
  const r = validateImagePrompts(
    { prompts: [
      { type: "character", name: "乙", prompt: "这是一条足够长的合法图片提示词内容用于冒烟测试" },
      { type: "character", name: "幻觉角色", prompt: "这也是一条足够长的合法图片提示词内容用于冒烟测试" },
      { type: "character", name: "甲", prompt: "短" },
    ] },
    targets,
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.usable.length, 1);
  assert.strictEqual(r.usable[0].name, "乙");
});
check("A9 校验：全部非法时 ok=false", () => {
  const r = validateImagePrompts({ prompts: [] }, collectMissingTargets(job));
  assert.strictEqual(r.ok, false);
});

// —— A9：合并写回 ——
check("A9 合并：命中段覆盖雏形、needsGeneration=false 不动、未命中段不加", () => {
  const j = {
    segments: [
      { title: "1", characters: ["乙"], storyText: "甲拿起红酒杯", dialogueLines: [], imagePrompts: [
        { type: "character", name: "乙", prompt: "旧雏形", needsGeneration: true },
        { type: "character", name: "甲", prompt: "已有图不覆盖", needsGeneration: false },
      ] },
      { title: "2", characters: [], storyText: "无关内容", dialogueLines: [], imagePrompts: [] },
    ],
  };
  const touched = mergeImagePromptsIntoSegments(j, [
    { type: "character", name: "乙", prompt: "按锚点写的新提示词", reason: "锚点改写" },
    { type: "character", name: "甲", prompt: "不应生效的新提示词" },
    { type: "prop", name: "红酒杯", prompt: "白底单品新提示词内容" },
  ]);
  const s1 = j.segments[0].imagePrompts;
  assert.strictEqual(s1.find((p) => p.name === "乙").prompt, "按锚点写的新提示词");
  assert.strictEqual(s1.find((p) => p.name === "甲").prompt, "已有图不覆盖", "needsGeneration=false 绝不覆盖");
  assert.ok(s1.some((p) => p.type === "prop" && p.name === "红酒杯"), "段文本提及的道具应追加");
  assert.strictEqual(j.segments[1].imagePrompts.length, 0, "未命中段不加");
  assert.ok(touched.length >= 1);
});

// —— A10：模式尾部 ——
check("A10 buildModeTail：起始帧模式的编号规则", () => {
  const tail = buildModeTail({ continuityMode: "start" });
  assert.ok(tail.includes("起始帧模式"));
  assert.ok(tail.includes("<Picture 2>"));
  assert.ok(tail.includes("【本段模式规则】"));
});
check("A10 buildModeTail：无音色时禁 voiceRefs、JSON 结构不含 voiceRefs", () => {
  const tail = buildModeTail({ hasAudioAssets: false });
  assert.ok(tail.includes("不要输出 voiceRefs"));
  assert.ok(!tail.includes('"voiceRefs"'));
});
check("A10 buildModeTail：有音色时 voiceRefs 规则+JSON 结构齐备", () => {
  const tail = buildModeTail({ hasAudioAssets: true });
  assert.ok(tail.includes("voiceRefs 只列本段有台词的角色"));
  assert.ok(tail.includes('"voiceRefs"'));
});
check("A10 buildModeTail：参考视频模式禁止跨段措辞", () => {
  const tail = buildModeTail({ hasRefVideo: true });
  assert.ok(tail.includes("3.7"));
  assert.ok(tail.includes("motion_from_context"));
});
check("A10 buildModeTail：自由运镜与固定机位规则互斥", () => {
  assert.ok(buildModeTail({ freeCamera: true }).includes("不要求默认一镜到底"));
  assert.ok(buildModeTail({ freeCamera: false }).includes("默认一镜到底"));
});

await checkAsync("A10 静态核心文件可加载且非空", async () => {
  const core = await loadAgentSystem("videoPrompts");
  assert.ok(core.length > 500, "videoPrompts.txt 应包含完整核心规则");
});
// 用户定稿（2026-09-15）：一次性道具没有单品图，A10 必须现场用自然语言写清外形，禁止编造参考图编号
await checkAsync("A10 静态核心：一次性道具不引用参考图、同段内描述逐字一致", async () => {
  const core = await loadAgentSystem("videoPrompts");
  assert.ok(core.includes("一次性道具"), "必须有一次性道具这一条规则");
  assert.ok(core.includes("禁止为它书写任何 <Picture N> 编号"), "必须明令禁止为一次性道具编造参考图编号");
  assert.ok(core.includes("外形描述必须逐字一致"), "同段多处出现时描述要逐字一致");
});
await checkAsync("A10 videoPromptSystem 拼装顺序：官方规则→静态核心→模式尾部", async () => {
  const sys = await videoPromptSystem({ continuityMode: "continuation", freeCamera: false, hasRefVideo: false, hasAudioAssets: true });
  const iHead = sys.indexOf("官方 H3 Prompt Writing 规则");
  const iTail = sys.indexOf("【本段模式规则】");
  assert.ok(iHead >= 0 && iHead < iTail, "尾部必须在最后");
  assert.ok(sys.includes("系统会把本段起始帧放在第 1 位"));
});
await checkAsync("A10 缓存铁律：两次调用静态前缀字节一致", async () => {
  const a = await videoPromptSystem({ continuityMode: "start", hasAudioAssets: false });
  const b = await videoPromptSystem({ continuityMode: "continuation", hasAudioAssets: true });
  const tailA = a.indexOf("【本段模式规则】");
  const tailB = b.indexOf("【本段模式规则】");
  assert.strictEqual(a.slice(0, tailA), b.slice(0, tailB), "尾部之前的前缀必须逐字节相同");
});

// —— 总控注册表补丁 ——
check("补丁解析：未知 kind / 受保护字段 / 白名单外字段被拒", () => {
  const { valid, rejected } = normalizeRegistryPatches([
    { kind: "nope", field: "x", value: "1" },
    { kind: "characterRegistry", entryId: "CH001", field: "humanConfirmed", value: true },
    { kind: "characterRegistry", entryId: "CH001", field: "unknownField", value: "1" },
    { kind: "sceneRegistry", entryId: "SC001", field: "lighting", value: "暖光" },
    { kind: "characterRegistry", entryId: "CH002", field: "appearanceAnchor", value: "  新锚点  " },
  ]);
  assert.strictEqual(rejected.length, 3);
  assert.strictEqual(valid.length, 2);
  assert.strictEqual(valid[1].value, "新锚点", "字符串 value 应 trim");
});
check("补丁解析：空 value / 超上限被拒", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: "sceneRegistry", entryId: "SC001", field: "lighting", value: `v${i}` }));
  const { valid, rejected } = normalizeRegistryPatches(many);
  assert.strictEqual(valid.length, 8);
  assert.ok(rejected.some((r) => r.error.includes("上限")));
  assert.strictEqual(normalizeRegistryPatches([{ kind: "sceneRegistry", entryId: "S", field: "lighting", value: "  " }]).rejected.length, 1);
});

const TEST_JOB_ID = "smoke_p8_tmp_job";
const testJob = {
  id: TEST_JOB_ID,
  registries: {
    sceneRegistry: { scenes: [{ id: "SC001", name: "客厅", lighting: "冷白光", humanConfirmed: false }] },
    characterRegistry: { characters: [{ id: "CH001", name: "甲", appearanceAnchor: "旧锚点", humanConfirmed: true }] },
  },
};
await checkAsync("补丁应用：合法条目双写生效、幻觉 id 被拒、写后 job.registries 同步", async () => {
  const r = await applyRegistryPatches({
    job: testJob,
    patches: [
      { kind: "sceneRegistry", entryId: "SC001", field: "lighting", value: "暖黄光" },
      { kind: "characterRegistry", entryId: "CH999", field: "appearanceAnchor", value: "编造" },
      { kind: "characterRegistry", entryId: "CH001", field: "appearanceAnchor", value: "新锚点" },
    ],
  });
  assert.strictEqual(r.applied.length, 2);
  assert.strictEqual(r.rejected.length, 1);
  assert.ok(r.rejected[0].error.includes("CH999"));
  assert.strictEqual(testJob.registries.sceneRegistry.scenes[0].lighting, "暖黄光");
  assert.strictEqual(testJob.registries.characterRegistry.characters[0].appearanceAnchor, "新锚点");
  const file = path.join(JOBS_DIR, TEST_JOB_ID, "registries", "sceneRegistry.json");
  assert.ok(fs.existsSync(file), "必须落盘文件（双写）");
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(onDisk.scenes[0].lighting, "暖黄光");
});
check("补丁应用：humanConfirmed 不受影响（保护字段）", () => {
  assert.strictEqual(testJob.registries.characterRegistry.characters[0].humanConfirmed, true);
});

fs.rmSync(path.join(JOBS_DIR, TEST_JOB_ID), { recursive: true, force: true });

console.log(`\n${fail ? "FAILED" : "ALL PASSED"} — ${pass} passed, ${fail} failed`);
