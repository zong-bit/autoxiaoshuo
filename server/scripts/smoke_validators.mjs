// 期6 冒烟测试：全链路注册表自洽性校验（validateRegistries 纯函数）。
// 用法：node scripts/smoke_validators.mjs（不依赖 LLM/网络）
import { validateRegistries } from "../lib/agents/validators.js";

let passed = 0;
let failed = 0;
function check(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`  ok  ${label}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${label}`);
  }
}

const audioList = [{ id: "aud1", label: "林澈" }];
function baseJob() {
  return {
    id: "smoke",
    story: "某夜，林澈走进义体铺。",
    options: { inputMode: "novel" },
    cast: [{ name: "林澈", gender: "男" }],
    images: [],
    segments: [
      { scene: "义体铺", storyText: "林澈进店。" },
      { scene: "街道", storyText: "他走到街上。" },
    ],
  };
}

console.log("== 自洽任务：零问题 ==");
{
  const job = baseJob();
  job.registries = {
    narrativeSkeleton: { chapters: [{ id: "BK001", title: "进店", location: "义体铺", characters: ["林澈"], props: [], summary: "进店" }] },
    characterRegistry: { characters: [{ id: "CH001", name: "林澈", appearanceAnchor: "短发青年" }] },
    sceneRegistry: { scenes: [
      { id: "SC001", name: "义体铺", visualAnchor: "霓虹摊位", baseImagePrompt: "p1" },
      { id: "SC002", name: "街道", visualAnchor: "雨夜街面", baseImagePrompt: "p2" },
    ]},
  };
  const issues = validateRegistries(job, { audioList });
  check(issues.length === 0, `自洽任务零问题（实际 ${JSON.stringify(issues)}）`);
}

console.log("== 角色注册表为空：error ==");
{
  const job = baseJob();
  job.registries = { narrativeSkeleton: { chapters: [{ id: "BK001", location: "义体铺", summary: "s" }] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "characters" && i.level === "error"), "角色注册表空 → error");
}

console.log("== 场景缺条目（多数缺失）：error ==");
{
  const job = baseJob();
  job.registries = { sceneRegistry: { scenes: [{ id: "SC001", name: "义体铺", visualAnchor: "a", baseImagePrompt: "b" }] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "scenes" && i.level === "error"), "场景注册表缺多数条目 → error");
}

console.log("== 声线资产悬空：warning ==");
{
  const job = baseJob();
  job.registries = { characterRegistry: { characters: [{ id: "CH001", name: "林澈", appearanceAnchor: "x", voiceAssetId: "gone" }] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "characters" && /声线资产/.test(i.message)), "voiceAssetId 悬空 → warning");
}

console.log("== 转场引用不存在的场景：warning ==");
{
  const job = baseJob();
  job.registries = {
    sceneRegistry: { scenes: [{ id: "SC001", name: "义体铺", visualAnchor: "a" }] },
    transitionRegistry: { transitions: [{ id: "TR001", segmentIndex: 1, fromScene: "义体铺", toScene: "不存在的地方" }] },
  };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "transitions" && /转场引用/.test(i.message)), "悬空场景引用 → warning");
}

console.log("== 硬切无理由：warning ==");
{
  const job = baseJob();
  job.registries = { transitionRegistry: { transitions: [{ id: "TR001", segmentIndex: 1, fromScene: "A", toScene: "B", technique: "硬切" }] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "transitions" && /硬切无理由/.test(i.message)), "硬切无 reason → warning");
}

console.log("== 剧本说话人未注册：warning ==");
{
  const job = baseJob();
  job.registries = { scriptRegistry: { scenes: [{ id: "SP001", location: "义体铺", beats: [
    { kind: "dialogue", speaker: "林澈", text: "你好" },
    { kind: "dialogue", speaker: "神秘人甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥", text: "嗯" },
  ]}] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "script" && /说话人/.test(i.message)), "未知说话人多 → warning");
}

console.log("== 剧本直入模式：不要求骨架 ==");
{
  const job = baseJob();
  job.options.inputMode = "screenplay";
  job.registries = {};
  const issues = validateRegistries(job, { audioList });
  check(!issues.some((i) => i.stageId === "skeleton"), "screenplay 模式不报骨架 warning");
}

console.log("== soundRegistry 引用悬空：warning ==");
{
  const job = baseJob();
  job.registries = { soundRegistry: { bindings: [{ segmentIndex: 0, speaker: "林澈", voiceAssetId: "gone2" }] } };
  const issues = validateRegistries(job, { audioList });
  check(issues.some((i) => i.stageId === "sound" && /已删除的音色/.test(i.message)), "绑定悬空 → warning");
}

console.log(`\n${failed ? `FAILED: ${failed}` : "ALL PASSED"} — ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
