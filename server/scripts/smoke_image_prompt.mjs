// 冒烟测试：生图提示词拼装（我们自己写，不让外部 LLM 改）
// 锁死两件实测事故：①「雾港街道」被扩写成 19 世纪码头＋木头船 ②负面词从来没进过生图
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildNegativePrompt,
  composeSceneImagePrompt,
  composeCharacterImagePrompt,
  composePropImagePrompt,
  genrePositiveFor,
  genreNegativeFor,
  isMemoryScene,
  CHARACTER_SHEET_HEADER,
} from "../lib/imagePromptWriter.js";
import { stripPromptExpandBranches } from "../lib/imageWorkflows.js";

let pass = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

const bible = {
  genre: "赛博朋克",
  tone: "冷青灰主调＋霓虹品红点缀",
  palette: "湿雾青灰 #33414B；霓虹品红 #E8357E",
  lighting: "夜与室内暗光为主",
  materials: "湿沥青、锈蚀金属",
  atmosphereSuffix: "电影级颗粒质感，35mm胶片色彩科学，暗部偏青",
  negativeStyle: "禁止日系小清新、禁止过度HDR",
};

check("风格总类给正向锚点", () => {
  assert.ok(genrePositiveFor("赛博朋克").includes("cyberpunk"));
  assert.ok(genrePositiveFor("赛博朋克").includes("neon"));
});
check("风格总类给反向词（拦住历史港口这类跑偏）", () => {
  const neg = genreNegativeFor("赛博朋克");
  assert.ok(neg.includes("wooden sailing ships"), "必须排除木帆船");
  assert.ok(neg.includes("historical costumes"));
});
check("没给总类时不硬塞（空字符串）", () => {
  assert.strictEqual(genrePositiveFor(""), "");
  assert.strictEqual(genreNegativeFor("未知题材"), "");
});

check("负面提示词：合规红线（血肉残肢）+ 总类反向 + 风格禁区 + 通用限制词全都在", () => {
  const neg = buildNegativePrompt(bible);
  assert.ok(neg.includes("人体残肢"), "合规红线：血肉被拆解");
  assert.ok(neg.includes("wooden sailing ships"), "总类反向词");
  assert.ok(neg.includes("禁止日系小清新"), "风格禁区原文照带");
  assert.ok(neg.includes("watermark"), "通用限制词");
});
check("负面提示词：纯机械义体不算违规（不能把义体本身列进负面）", () => {
  const neg = buildNegativePrompt(bible);
  assert.ok(!neg.includes("cybernetic"), "义体不该被禁");
  assert.ok(!neg.includes("机械臂"), "机械构件不该被禁");
});
check("负面提示词：没有风格圣经也不崩", () => {
  assert.ok(buildNegativePrompt(null).includes("gore"));
});

check("场景提示词：Krea2 句式开头 + 内容 + 风格块（含总类）+ 纯环境硬约束", () => {
  const p = composeSceneImagePrompt({
    basePrompt: "雾雨不透光，层层叠叠紫红广告牌，湿沥青积水",
    bible,
    sceneName: "雾港街道",
    demandExtra: "中央废铁架",
  });
  assert.ok(p.startsWith("Create a photorealistic cinematic environment still"), "Krea2 句式骨架");
  assert.ok(p.includes("雾港街道"));
  assert.ok(p.includes("雾雨不透光"), "场景卡内容逐字带上");
  assert.ok(p.includes("【风格总类】赛博朋克"), "总类必须传下去");
  assert.ok(p.includes("cyberpunk"), "总类锚点关键词");
  assert.ok(p.includes("冷青灰主调＋霓虹品红点缀"), "色调");
  assert.ok(p.includes("电影级颗粒质感"), "氛围后缀");
  assert.ok(p.includes("本图必须明确包含】中央废铁架"), "返工要求要带上");
  assert.ok(p.includes("人群是环境的一部分"), "环境图硬约束（人群按环境的一部分处理，不再是'禁人'）");
});

check("角色提示词：四视图固定开头句逐字在（抄自工作流模板，不得改动）", () => {
  const p = composeCharacterImagePrompt({ basePrompt: "左腿金属义体，湿纱布覆左脸", bible, characterName: "宗馨薇" });
  assert.ok(p.startsWith(CHARACTER_SHEET_HEADER), "必须以固定开头句逐字开头");
  assert.ok(p.includes("four independent panels"));
  assert.ok(p.includes("same outfit, same hairstyle"), "四视图一致性要求");
  assert.ok(p.includes("宗馨薇"));
  assert.ok(p.includes("【风格总类】赛博朋克"));
});

check("道具提示词：白底单品 + 多角度，且**不注入风格圣经**（风格由下游视频提示词在真实场景里套）", () => {
  const p = composePropImagePrompt({ basePrompt: "半截热熔棒，金属外壳有灼痕", bible, propName: "热熔棒" });
  assert.ok(p.startsWith("Create a clean product design sheet"));
  assert.ok(p.includes("multiple angles"), "多角度设定图（英文句式里）");
  assert.ok(p.includes("不得出现人物"), "白底单品硬约束");
  assert.ok(p.includes("中性均匀棚拍布光"), "要求中性棚拍白底");
  // 实测事故（2026-09-15）：这里曾注入完整风格圣经（赛博朋克总类锚点/霓虹/雨夜湿沥青），
  // 与"纯白背景、只有道具本体"直接打架 → 白底图上糊满霓虹光晕与湿地面残影（用户报"杂音太多"）。
  assert.ok(!p.includes("【风格总类】"), "道具图不得注入风格总类");
  assert.ok(!p.includes("【总类锚点"), "道具图不得注入总类锚点");
  assert.ok(!p.includes("【色彩板】"), "道具图不得注入色彩板");
});

check("不给风格圣经时，提示词仍可用（不崩、不出现 undefined）", () => {
  const p = composeSceneImagePrompt({ basePrompt: "空房间", bible: null, sceneName: "房间" });
  assert.ok(!p.includes("undefined"));
  assert.ok(!p.includes("【风格总类】"));
});

check("回忆/闪回场景：不套用当下题材的霓虹风格，改记忆质感", () => {
  const p = composeSceneImagePrompt({ basePrompt: "出租屋，一柜子旧书，手机屏幕的光", bible, sceneName: "回忆·出租屋" });
  assert.ok(isMemoryScene("回忆·出租屋"));
  assert.ok(isMemoryScene("闪回·桥洞"));
  assert.ok(!isMemoryScene("桥洞"));
  assert.ok(p.includes("本场是回忆/闪回"), "要有记忆质感说明");
  assert.ok(p.includes("低饱和"), "记忆质感：低饱和褪色");
  assert.ok(!p.includes("【风格总类】"), "不得注入当下总类");
  assert.ok(!p.includes("cyberpunk"), "不得注入赛博朋克锚点");
  assert.ok(!p.includes("neon reflections"), "不得注入霓虹反光锚点");
  // 但世界观的材质语言可以沿用
  assert.ok(p.includes("湿沥青、锈蚀金属"), "材质语言沿用世界观");
});
check("回忆场景的负面词：排除当下题材元素，不再套用总类反向词", () => {
  const neg = buildNegativePrompt(bible, { sceneName: "回忆·出租屋" });
  assert.ok(neg.includes("霓虹招牌"), "排除霓虹招牌");
  assert.ok(neg.includes("雨夜湿沥青街道"), "排除雨夜湿沥青");
  assert.ok(!neg.includes("wooden sailing ships"), "不再套用当下题材的反向词");
  assert.ok(neg.includes("人体残肢"), "合规红线照旧");
});
check("非回忆场景行为不变（总类锚点与反向词都还在）", () => {
  const p = composeSceneImagePrompt({ basePrompt: "雾港街道", bible, sceneName: "雾港街道" });
  const neg = buildNegativePrompt(bible, { sceneName: "雾港街道" });
  assert.ok(p.includes("【风格总类】赛博朋克"));
  assert.ok(neg.includes("wooden sailing ships"));
});

// —— 生图工作流里的「✨提示词优化」支路必须**真摘掉** ——
// 用户 2026-09-15 实测质疑：「生图不是跳过那个提示词节点了吗，为什么我看还在引用」。
// 2026-09-13 改成"提示词自己拼"时只是**不用它的输出**：PromptExpand 节点还留在工作流里，
// 而 ComfyUI 是从输出节点（ShowText/PreviewAny 都是 OUTPUT_NODE）反向收集依赖执行的 ——
// 每次生图都会白调一次外部大模型（DeepSeek）把我们的提示词扩写成 500 词英文，用户回头看工作流
// 也仍然"引用着我们的提示词"。两道护栏：①模板文件里已删干净（回滚模板会在这里红）
// ②加载工作流后再剥离一遍（模板被换新版本/覆盖时兜住）。
const TEMPLATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");

for (const file of ["image_scene.json", "image_role_sheet.json", "image_tail_fix.json", "image_opening_frame.json"]) {
  const workflow = JSON.parse(await fs.readFile(path.join(TEMPLATE_DIR, file), "utf8"));
  check(`${file}：模板里没有「提示词优化」（PromptExpand）节点`, () => {
    assert.ok(!Object.values(workflow).some((node) => String(node?.class_type || "") === "PromptExpand"));
  });
  check(`${file}：提示词展示节点（ShowText/PreviewAny）一并摘掉，不留悬空引用`, () => {
    const leftover = Object.entries(workflow)
      .filter(([, node]) => /^(ShowText|PreviewAny|PreviewText)/.test(String(node?.class_type || "")))
      .map(([id]) => id);
    assert.deepStrictEqual(leftover, []);
  });
}

check("剥离闸门：PromptExpand 与它的展示下游一起摘掉（模板被回滚时兜住）", () => {
  const workflow = {
    "1": { class_type: "CR Prompt Text", inputs: { prompt: "我们自己拼的提示词" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: ["1", 0], clip: ["9", 0] } },
    "3": { class_type: "PromptExpand", inputs: { user_prompt: ["1", 0], llm_service: "DeepSeek/deepseek-flash" } },
    "4": { class_type: "ShowText|pysssss", inputs: { text: ["3", 0] } },
  };
  const removed = stripPromptExpandBranches(workflow);
  assert.deepStrictEqual(removed.sort(), ["3", "4"]);
  assert.strictEqual(workflow["3"], undefined);
  assert.strictEqual(workflow["4"], undefined);
  assert.ok(workflow["1"] && workflow["2"], "写提示词的节点与真正进画面的 CLIPTextEncode 一个字都不许动");
});

check("剥离闸门：还从别的节点取内容的展示节点保留（不误伤别人的支路）", () => {
  const workflow = {
    "1": { class_type: "CR Prompt Text", inputs: { prompt: "x" } },
    "3": { class_type: "PromptExpand", inputs: { user_prompt: ["1", 0] } },
    "5": { class_type: "ShowText|pysssss", inputs: { text: ["7", 0] } },
    "7": { class_type: "SomeOtherNode", inputs: {} },
  };
  assert.deepStrictEqual(stripPromptExpandBranches(workflow), ["3"]);
  assert.ok(workflow["5"], "它的内容来自别的上游 → 保留");
});

check("剥离闸门：没有这条支路时原样返回（不瞎删节点）", () => {
  const workflow = { "1": { class_type: "CLIPTextEncode", inputs: { text: ["2", 0] } } };
  assert.deepStrictEqual(stripPromptExpandBranches(workflow), []);
  assert.strictEqual(Object.keys(workflow).length, 1);
});

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
