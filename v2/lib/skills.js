// 技能装配（v2 **唯一一份**实现）——**渐进式加载**：
//   · system 里只常驻两样：①【技能索引】（prompts/skills/index.md）②【硬条款】（本文件的 HARD_CLAUSES）。
//   · 技能/规范的**正文**只存一份＝磁盘上的文件（prompts/skills/*.md 与 prompts/ 下的
//     usage_instructions.txt / h3_shooting_rules.txt / director_skill.txt）；需要时才由 agent 用
//     **只读工具 `read_skill(name)`** 自己读（唯一实现在 lib/agentTools.js 的 readSkillTool）。
//
// 为什么这么改（口径，勿回退）：
//   · 以前把技能正文**全量拼进 system**（enrich 一处就上百 KB）——弱模型淹没在规则里；且按段变化的技能
//     进 system 会被"第一段"写死、污染其余段（system 只在会话首条写一次，见 agentSession.askAgent）。
//   · 现在：索引常驻（告诉 agent"有什么、什么时候该读哪个"）+ 少量硬条款常驻（**每次都必须生效**的铁律）
//     + 全文按需读。程序**只按 `mode` 点名**"这一段该读哪个技能"（内容判断仍归 agent，见 enrichModeSkillNotes）。
//
// 谁按需读（＝谁开了工具循环，**能力判据在 lib/subAgentTools.js 的 TOOL_CAPABLE_AGENTS / READONLY_TOOL_AGENTS**）：
//   enrich、qc:*、script/style/sound/dialogue（子 agent，走子 agent 工具循环）＋ conductor（总控自己的工具循环）。
//   下面的 SKILL_INDEX_AGENTS 就是这批（＋conductor）——它管的是"**system 给索引还是内联**"；
//   "子 agent 能不能执行 read_skill"由 subAgentTools.js 的 READ_SKILL_AGENTS 管（两者差一个 conductor：它不是子 agent、
//   不经 subAgentToolRunner）。两处都刻意分开写（skills 不能反向 import subAgentTools，会成环）。
//   **不开工具的环节**（roles/scenes/props/segment/transitions）**没有 read_skill 入口**——它们的能力最弱、
//   又不需要"读现状再改"，为免它们反复调工具，仍由本模块把 AGENT_SKILLS 里映射的技能正文拼进它们的 system
//   （这是既有取舍，见 ARCHITECTURE §10/§22；它们是唯一还走"内联"的一类）。
//
// 读不到文件就**如实留空**（不猜、不兜底造规则）。
import fs from "node:fs";
import path from "node:path";
import { PROMPTS_DIR } from "./paths.js";
// 段模式闭集只有一份（结构校验里的唯一一份），这里只引用、不另写。
export { SEGMENT_MODES } from "./validate.js";

// 技能目录（v2 侧；旧仓库只读、不引用）
export const SKILLS_DIR = path.join(PROMPTS_DIR, "skills");
// 三份**顶层规范**（也在按需体系内；read_skill 允许读它们）
export const REGULATION_FILES = ["usage_instructions.txt", "h3_shooting_rules.txt", "director_skill.txt"];

// 技能文件清单（**从目录扫描得出**，不由手写清单硬编码——避免"清单与磁盘漂移"）。
// 供索引一致性核对 / ARCHITECTURE / 测试使用。index.md 是索引本身，不算"技能"。
export const SKILL_FILES = (() => {
  try {
    return fs.readdirSync(SKILLS_DIR).filter((n) => n.endsWith(".md") && n !== "index.md").sort();
  } catch {
    return [];
  }
})();

// read_skill 能读到的全部名字（如实列给"读不到"时的调用方；= skills/ 下全部 .md + 三份规范）。
export function availableSkillNames() {
  try {
    const md = fs.readdirSync(SKILLS_DIR).filter((n) => n.endsWith(".md")).sort();
    return [...md, ...REGULATION_FILES];
  } catch {
    return [...REGULATION_FILES];
  }
}

// 环节（子 agent 名）→ 该环节**每次**都要用的技能（结构化标识 → 技能文件名；不解析自然语言、不判断内容）。
//   只给**没有 read_skill 入口**的环节用（roles/scenes/props/segment/transitions）：把正文内联进 system。
//   其余环节（enrich / qc:* / script / style / sound / dialogue）**不再内联**——它们拿【技能索引】+【硬条款】，
//   正文由它们按需 read_skill（本表对它们仅作"本环节与哪几份相关"的登记，供 ARCHITECTURE/测试核对）。
export const AGENT_SKILLS = {
  // 写图提示词的四个环节都绑 16（出图提示词写法：英文/骨架句/术语/干净背景/不注入风格圣经）——
  // 用户 2026-10-11 定：**不搞程序级组装**，把"规则"喂进写提示词的 agent 上下文即可。
  roles: ["06-consistency-lock.md", "13-character-consistency.md", "16-image-prompt-writing.md"],
  scenes: ["05-script-polish.md", "06-consistency-lock.md", "12-art-design.md", "16-image-prompt-writing.md"],
  props: ["06-consistency-lock.md", "16-image-prompt-writing.md"],
  segment: ["04-scene-budget.md", "08-shot-design.md", "10-camera-terms.md"],
  // 分段拆两步（用户 2026-10-24 定）：切段只看"容量/动作节拍"（04 场景预算）；标注只做字段映射，不另给创作技能。
  "segment:cut": ["04-scene-budget.md"],
  "segment:annotate": [],
  // v0.9.0/v0.9.7 新环节（按需读，见上）
  // 2026-10-11 用户定：剧本这一步**不再改写**——用户直接给剧本，script 只做**结构映射**（不改内容）。
  //   所以不再绑定任何创作技能（原来绑的 05/11/director_skill 是"写剧本"用的，映射步用不上）。
  script: [],
  style: ["12-art-design.md"],
  dialogue: ["11-script-craft.md", "13-character-consistency.md"],
  sound: ["14-prompt-debugging.md"],
  transitions: ["06-consistency-lock.md", "09-continuity.md", "16-image-prompt-writing.md"],
  // enrich（段内细化）是**开 read_skill** 的环节，但它不是 call_agent 走的（runEnrich 专属入口），
  //   所以进不了 tools.js 的 agentSkillDirectives 调用点——由 enrich.js 自己按本表点名（见 runEnrich）。
  //   为什么这份：`15-image-edit.md`＝写 frame/镜头参考图/改图提示词（enrich 的三类图产物全靠它）。
  //   按段条件的那两份（武戏→08h、环境→08f）仍由 enrichModeSkillNotes 按 seg.mode 另行点名（两处不重叠）。
  //   **表演（07-acting.md）已拆出去**（用户 2026-10-12 定："每轮只读一个技能、只做一方面"）——见下 `enrich:acting`。
  enrich: ["15-image-edit.md"],
  // 选图（用户 2026-10-24 拆出）：只挑参考图/定编号 → 角色一致性 + 一致性锁（谁能用哪张图、装束变化怎么处理）。
  "enrich:refs": ["13-character-consistency.md", "06-consistency-lock.md"],
  // 表演细化（acting）：**只读 07-acting.md**、只做"这一段每镜的人物表演 / 情绪外化 / 视线落点"，
  //   落 `segments/<n>/acting.md`；enrich 再照它写 `detailed_description`。无 read_skill 入口 → 正文内联进 system。
  "enrich:acting": ["07-acting.md"],
  // 段内镜头设计（design_shots）三个环节：**没有工具循环** → 技能正文内联进 system（见上"唯一还走内联的一类"）。
  //   候选（段内运镜设计师）＝镜头设计 + 镜头语言 + 术语；互评＝镜头设计；导演定稿＝镜头设计 + 镜头语言。
  "shots:cand": ["08-shot-design.md", "00-lens-language.md", "10-camera-terms.md"],
  "shots:review": ["08-shot-design.md"],
  "shots:director": ["08-shot-design.md", "00-lens-language.md"],
  // 3D 预演（previs:space）：把场景拆成白模规格 + 机位/站位 —— 没有 read_skill 入口 → 正文内联进 system。
  //   机位/镜头术语（10，定机位与景别）+ 场景美术（12，空间/材质/色调）这两份是它写规格要用的。
  "previs:space": ["12-art-design.md", "10-camera-terms.md"],
  // 布局师（用户 2026-10-25 拆出）：只决定"东西在哪、朝哪"——用场景美术里的空间/尺度口径。
  //   2026-10-30 加 10（机位/景别术语）：布局阶段就要知道"机位会从哪看、看多大范围"，
  //   否则摆出来的空间在机位里全是墙/空地（实障：8mm 超广角拍出"白屏"）。
  "previs:space.layout": ["12-art-design.md", "10-camera-terms.md"],
  // 机位/站位合成一步（2026-10-27）、走位仍是独立 agent（均无 read_skill 入口 → 正文内联）：
  //   · 布景师（机位+站位）：镜头语言 + 机位术语 + 表演（承载面/朝向）；
  //   · 走位师：表演 + 连续性（接上一块末状态、不穿模）。
  "previs:placement": ["00-lens-language.md", "10-camera-terms.md", "07-acting.md"],
  "previs:blocking": ["07-acting.md", "09-continuity.md"],
  // 本轮看图自检（三个方向合成一次复核）：判据与"排"那一步一致，只多一条"对照渲染图找错"。
  "previs:review": ["12-art-design.md", "00-lens-language.md", "07-acting.md"],
  // 3D 预演机位+运镜（previs:shots）：用现成机位排一段戏的镜头表 —— 同样**没有 read_skill 入口** → 正文内联。
  //   候选（分镜师）＝段内镜头设计（08）+ 镜头语言（00）+ 机位术语（10）；评审＝段内镜头设计（08）+ 镜头语言（00）。
  "previs:shots": ["08-shot-design.md", "00-lens-language.md", "10-camera-terms.md"],
  "previs:shots.review": ["08-shot-design.md", "00-lens-language.md"],
  // 镜头设计（previs:shotlist，用户 2026-11-16 定：白模之前先定"每段每镜拍什么"）：
  //   **只写内容层、不写坐标** → 只内联"镜头设计 + 镜头语言"，不内联机位术语（避免它去写机位）。
  "previs:shotlist": ["08-shot-design.md", "00-lens-language.md"],
  // 3D 预演**出片提示词**（用户 2026-10-17 定：拆成三个分工环节 + 一个组装环节，**都由 agent 写、程序不拼正文**）。
  //   四个环节同样**没有 read_skill 入口** → 技能正文按各自机能内联进 system（见 lib/previsVideo.js）。
  //   · 空间与镜头：机位/景别/运镜（08 镜头设计 + 10 机位术语 + 00 镜头语言）；
  //   · 表演：只写动作/情绪外化/视线/口型/走位（07 表演）；
  //   · 声线与台词：声线块 + 台词落镜（13 一致性 + 14 提示词排障 + 11 剧本台词口径）；
  //   · 组装：唯一拿到三份产物的人，合成六段式（09 连续性做衔接 + 10 机位术语复核 + 14 排障）；
  //     六段格式由 prompts/usage_instructions.txt 另行内联。
  "previs:video.scene": ["08-shot-design.md", "10-camera-terms.md", "00-lens-language.md"],
  "previs:video.performance": ["07-acting.md"],
  "previs:video.voice": ["13-character-consistency.md", "14-prompt-debugging.md", "11-script-craft.md"],
  "previs:video.assemble": ["09-continuity.md", "10-camera-terms.md", "14-prompt-debugging.md"],
  // 质检（按需读）：段产物/成片帧级校验都要用"故障诊断/约束词"（14）；参考图质检用一致性锁与美术法则。
  "qc:segment": ["14-prompt-debugging.md", "10-camera-terms.md"],
  "qc:video": ["14-prompt-debugging.md", "13-character-consistency.md"],
  "qc:image": ["06-consistency-lock.md", "13-character-consistency.md", "12-art-design.md"],
  "qc:transitions": ["09-continuity.md", "06-consistency-lock.md"],
};

// system 走"索引常驻"（＝有 read_skill 入口，见 subAgentTools.js）的环节：它们的 system 拿【索引 + 硬条款】、不内联正文。
export const SKILL_INDEX_AGENTS = new Set([
  "enrich",
  "qc:extract", "qc:segment", "qc:video", "qc:image", "qc:transitions",
  "script", "style", "sound", "dialogue",
  // 总控（conductor）自己的工具循环（见 lib/conductor.js + lib/tools.js executeCall）
  "conductor",
]);

// 段模式（结构化枚举 seg.mode）→ 该段**该读**的技能（按段条件点名，走 enrich 本轮 facts）。
// （mode 闭集定义在 validate.js 的 SEGMENT_MODES，上面已 re-export。）
export const MODE_SKILLS = {
  武戏: "08h-combat.md",
  环境: "08f-still-motion.md",
};
const MODE_LABEL = {
  武戏: "武戏（打斗/动作链）",
  环境: "纯环境/空镜（画面没有人物表演）",
};

// ───────── 【硬条款】：必须每次都在、不许靠读文件才生效的铁律 ─────────
// 选入标准（**为什么是这几条**）：它们是**跨环节、跨技能**都要无条件成立的红线——只要有一条没读到就必然出错、
// 且错误不可逆（台词被改 / 加戏 / 出现比喻→扩散模型按字面生成 / 引用格式错）。其余细则（怎么选景别、怎么拆镜、
// 怎么接尾帧…）都属"具体手法"，读不对症的文件也只是少一手，不构成硬伤，故一律走按需读。
export const HARD_CLAUSES = [
  "【硬条款（每次都在；铁律，无条件遵守；与任何技能/规范正文冲突时以本块为准）】",
  "1. 台词铁律：对白只能来自原文，逐字保留、不改写、不增删、不翻译、不缩写；原文没有对白就不许编台词。",
  "2. 事实铁律：不得添加原文没有的动作/道具操作/动机/目标/事件（不加戏）；不得让角色知道他尚未获得的信息。",
  "3. 外化铁律：不写裸情绪名词与心理/内心活动（想/感到/心里一沉…），一律外化成可见的身体信号。",
  "4. 字面化铁律：禁止比喻、夸张、抽象形容词与\"像/如同/仿佛\"句式（扩散模型会按字面生成）；一切写成摄像机可直接拍到的物理事实。",
  "5. 引用与格式：`<Picture N>` / `<Video N>` 只在 subject_definitions 与 retention_analysis 里定义主体；summary / detailed_description 一律用 `<Subject N>`，不写 @图片N、不写角色名；不写设备参数，焦段只用毫米。",
  "6. 机位与朝向（要点；细则见 h3_shooting_rules.txt）：同一镜头机位描述两式二选一（具体地点式 / 人物入镜程度式）；"
    + "不写\"人物看向镜头\"（仅拍照 / 第一人称 POV / 两人对视例外）；连续剧情里不重复描述原有人物的位置（只写\"新人物从哪走到哪\"）。",
].join("\n");

const cache = new Map();
function typedCache(key, build) {
  if (cache.has(key)) return cache.get(key);
  const value = build();
  cache.set(key, value);
  return value;
}

// 读若干技能文件 → 拼接正文块；读不到/空的**如实跳过**（返回空串，不猜、不兜底）。
function readSkillBlock(names) {
  const blocks = [];
  for (const name of names) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(SKILLS_DIR, name), "utf8");
    } catch {
      text = "";
    }
    const body = String(text || "").trim();
    if (body) blocks.push(`【技能：skills/${name}】\n${body}`);
  }
  return blocks.join("\n\n");
}

// 技能索引正文（prompts/skills/index.md）；读不到如实返回空串。
export function skillIndexNotes() {
  return typedCache("index", () => {
    try {
      return fs.readFileSync(path.join(SKILLS_DIR, "index.md"), "utf8").trim();
    } catch {
      return "";
    }
  });
}

// 硬条款正文（常量；单独一个函数便于调用处统一拼装与测试核对）。
export function hardClauseNotes() {
  return HARD_CLAUSES;
}

// 环节 → 该环节 system 里的"技能块"（**唯一入口**）：
//   · 有 read_skill 入口的环节（SKILL_INDEX_AGENTS）→【技能索引】+【硬条款】，正文不内联；
//   · 其余有映射的环节（roles/scenes/props/segment/transitions）→ 内联它映射的技能正文（它们不能读）；
//   · 无映射、也无 read_skill 的环节 → 空串（不硬凑）。
export function agentSkillNotes(agentName = "") {
  const key = String(agentName || "").trim();
  if (!key) return "";
  if (SKILL_INDEX_AGENTS.has(key)) {
    return typedCache(`readit:${key}`, () => [skillIndexNotes(), hardClauseNotes()].filter(Boolean).join("\n\n"));
  }
  if (!AGENT_SKILLS[key]) return "";
  return typedCache(`agent:${key}`, () => readSkillBlock(AGENT_SKILLS[key]));
}

// ───────── 【技能点名】：登记了技能且开了 read_skill 的环节，程序点名"开工先读" ─────────
// 为什么要有它（用户 2026-10-09 报障）：AGENT_SKILLS 里登记 ≠ 实际加载——正文按需读的设计下，
//   读不读全凭模型自觉；实测 job-9480bb：script 有提示词点名（"开工前先 read_skill"）就读了，
//   sound 登记了 14-prompt-debugging.md 却一次没读（工具纪律里"不要为读而读"把点名读也压掉了）。
//   这里把"该读哪几份"从 system 索引的弱提示升级成**当轮事实点名**（唯一一份，与 AGENT_SKILLS 同源）：
//   · 只对**开了 read_skill**（SKILL_INDEX_AGENTS）且**有登记**（AGENT_SKILLS[key]）的环节出文本；
//   · 内联类（roles/scenes/props/segment/transitions）正文已进 system，不需要点名；
//   · 注意：本函数**只服务 call_agent 路径**。enrich 有登记但走 runEnrich 专属入口（不经 callAgent），
//     由 enrich.js 自己调用本函数把点名塞进当轮事实（否则 enrich 的点名永远不生效）。
export function agentSkillDirectives(agentName = "") {
  const key = String(agentName || "").trim();
  if (!SKILL_INDEX_AGENTS.has(key)) return "";
  const list = AGENT_SKILLS[key];
  if (!Array.isArray(list) || !list.length) return "";
  return "【技能点名（程序按本环节登记表点名；开工先读、读完再动手）】本环节登记的技能："
    + list.map((n) => `read_skill("${n}")`).join("、")
    + " —— 开工前先逐份读完正文再产出（程序点名的不算「为读而读」，不要跳过；正文与【硬条款】冲突时以硬条款为准）。";
}

// 段内细化**按段条件**技能：程序**只按结构化枚举 seg.mode 点名**"这一段该读哪个技能"，
// **内容的判断仍由 agent 做**（它自己决定本段缺不缺这一手、怎么用）。mode 为空/文戏 → 不点名。
export function enrichModeSkillNotes(segmentMode = "") {
  const mode = String(segmentMode || "").trim();
  const file = MODE_SKILLS[mode];
  if (!file) return "";
  return `【本段模式＝${MODE_LABEL[mode]}：开始前请先 read_skill("${file}") 读该技能正文再动手写本段产物（本段到底缺不缺这一手、内容怎么判，由你按本段原文自行判断）。】`;
}
