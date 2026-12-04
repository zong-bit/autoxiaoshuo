// 「技能/提示词有没有真正接到 agent 上」的**回归锁**（2026-10-11 用户点名要的审计，全程只读文件、零 LLM、零 ComfyUI）。
//
// 背景（用户原话）：「你继续给我挖，他妈到底还有多少技能没有实际接到各个agent里面，麻痹的每次都能发现做了一半的半成品」。
// 本次审计实测到的两类半成品：
//   ① **死提示词文件**：`prompts/agents/characters.txt`（旧单步角色提示词）——roles 环节早已改两步式，
//      真用的是 `roles.content.txt` + `roles.struct.txt`；那份旧文件**读进来又被丢掉**（twoStep 分支用不到 spec.prompt），
//      里面「服装/装备锚定世界」「不许写带文字物件」两条硬规则**从未生效**（props/scenes 都搬了，只有 roles 漏）。
//   ② **孤儿技能**：`15-image-edit.md`（enrich 写 frame/镜头参考图/改图提示词全靠它）**没有任何环节点名加载**；
//      `07-acting.md`（表演/动作外化）两头落空（enrich.txt 正文已删 + 旧的 ENRICH_STATIC_SKILLS 也已删）。
//
// 本锁把「死文件 / 孤儿技能 / 指向不存在文件的登记」变成**结构性红线**（不判内容好坏，只判接没接上）：
//   ① prompts/agents/*.txt 每一个都必须被 lib/*.js 真正引用（不许有死提示词文件）；
//   ② prompts/skills/*.md（除 index.md）每一份都必须绑到某个环节（AGENT_SKILLS）或某个段模式（MODE_SKILLS）——不许有孤儿技能；
//   ③ 凡被登记/引用的文件都必须真实存在（不许登记指向一个已删/写错名字的文件）；
//   ④ enrich（走 runEnrich 专属入口、不经 callAgent）必须在 AGENT_SKILLS 里有登记，否则它的点名永远不生效。
import "./_fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { V2_ROOT } from "../lib/paths.js";
import { SKILL_FILES, AGENT_SKILLS, MODE_SKILLS, SKILL_INDEX_AGENTS, HARD_CLAUSES } from "../lib/skills.js";
import { SUB_AGENTS } from "../lib/tools.js";

const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

const AGENTS_DIR = path.join(V2_ROOT, "prompts", "agents");
const LIB_DIR = path.join(V2_ROOT, "lib");
const fileExists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const listTxt = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith(".txt")).sort();

// lib/*.js 全文（"引用"的判据：文件名出现在任何 lib 源码里——唯一入口基本都是 tools.js / enrich.js 等）。
const libText = fs.readdirSync(LIB_DIR).filter((n) => n.endsWith(".js"))
  .map((n) => fs.readFileSync(path.join(LIB_DIR, n), "utf8")).join("\n");

try {
  // ① 死提示词文件：每个 prompts/agents/*.txt 都必须被 lib/*.js 引用
  HR("① prompts/agents/*.txt 不许有死文件（每一个都必须被 lib/*.js 引用）");
  const agentFiles = listTxt(AGENTS_DIR);
  console.log(`磁盘上 prompts/agents/*.txt（${agentFiles.length} 份）：${agentFiles.join("、")}`);
  const dead = agentFiles.filter((n) => !libText.includes(n));
  for (const n of agentFiles) {
    check(`① ${n} 被真正引用（不是读了又丢的死文件）`, !dead.includes(n),
      dead.includes(n) ? "在 lib/ 源码里找不到任何引用 → 死文件" : "");
  }

  // ② 孤儿技能：每份 prompts/skills/*.md（除 index.md）都要绑到某环节（AGENT_SKILLS）或某段模式（MODE_SKILLS）
  HR("② prompts/skills/*.md 不许有孤儿技能（都要绑到某环节 AGENT_SKILLS 或某段模式 MODE_SKILLS）");
  const bound = new Set();
  for (const list of Object.values(AGENT_SKILLS)) for (const s of (list || [])) bound.add(s);
  for (const s of Object.values(MODE_SKILLS)) bound.add(s);
  console.log(`已绑定技能（${bound.size} 份）：${[...bound].sort().join("、")}`);
  for (const s of SKILL_FILES) {
    check(`② ${s} 有归属（绑到某 agent 或某段模式）`, bound.has(s),
      bound.has(s) ? "" : "既不在 AGENT_SKILLS、也不在 MODE_SKILLS → 孤儿技能，没人会加载它");
  }

  // ③ 登记/引用必须指向真实存在的文件（抓"指向已删文件"与名字写错）
  HR("③ 凡登记/引用的文件都必须真实存在（不许指向已删/写错名字的文件）");
  for (const [agent, list] of Object.entries(AGENT_SKILLS)) {
    for (const s of (list || [])) {
      check(`③ AGENT_SKILLS.${agent} → skills/${s} 存在`, fileExists(path.join(V2_ROOT, "prompts", "skills", s)));
    }
  }
  for (const s of Object.values(MODE_SKILLS)) {
    check(`③ MODE_SKILLS → skills/${s} 存在`, fileExists(path.join(V2_ROOT, "prompts", "skills", s)));
  }
  for (const [role, spec] of Object.entries(SUB_AGENTS)) {
    const refs = [spec.prompt, spec.twoStep?.contentPrompt, spec.twoStep?.structPrompt].filter(Boolean);
    for (const rel of refs) {
      check(`③ SUB_AGENTS.${role} → ${rel} 存在`, fileExists(path.join(V2_ROOT, "prompts", rel)));
    }
  }
  // read_skill 能读的顶层规范也必须真实存在
  for (const reg of ["usage_instructions.txt", "h3_shooting_rules.txt", "director_skill.txt"]) {
    check(`③ 顶层规范 ${reg} 存在`, fileExists(path.join(V2_ROOT, "prompts", reg)));
  }

  // ④ enrich 是"开 read_skill 但走专属入口"的环节：必须在 AGENT_SKILLS 有登记，并由 enrich.js 自己点名
  HR("④ enrich 必须在 AGENT_SKILLS 有登记（否则点名永不生效）");
  check("④ enrich 在 SKILL_INDEX_AGENTS（system 给索引+硬条款、有 read_skill 入口）", SKILL_INDEX_AGENTS.has("enrich"));
  check("④ AGENT_SKILLS.enrich 非空", Array.isArray(AGENT_SKILLS.enrich) && AGENT_SKILLS.enrich.length > 0,
    JSON.stringify(AGENT_SKILLS.enrich || null));
  check("④ AGENT_SKILLS.enrich 含 15-image-edit.md（写图提示词）",
    (AGENT_SKILLS.enrich || []).includes("15-image-edit.md"));
  check("④ 表演 07-acting.md 绑到 `enrich:acting`（2026-10-12 从 enrich 拆出：每轮只读一个技能）",
    (AGENT_SKILLS["enrich:acting"] || []).includes("07-acting.md"));
  const enrichSrc = fs.readFileSync(path.join(LIB_DIR, "enrich.js"), "utf8");
  check("④ enrich.js 自己调用 agentSkillDirectives（把点名注入当轮事实，而不是只登记不用）",
    enrichSrc.includes("agentSkillDirectives") && enrichSrc.includes("skills.js"));

  // ⑤ 硬条款非空（防"铁律"被清空）
  HR("⑤ 硬条款非空");
  check("⑤ HARD_CLAUSES 含台词/事实/外化/字面化四铁律", ["台词铁律", "事实铁律", "外化铁律", "字面化铁律"].every((k) => HARD_CLAUSES.includes(k)));

  console.log(`\n=== 「技能接线」回归锁：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
} finally {
  // 本脚本只读文件、不写任何 state；隔离模块会在进程退出时做零残留自检。
}
process.exitCode = failures === 0 ? 0 : 1;
