// 子 agent 的「系统工具」执行器（**唯一一份**）——
// 复用总控那一套工具实现（agentTools.js），只把**读写根**收窄到"自己的任务目录 data/<job>/"：
//   · 边界铁律：子 agent **只能动自己任务目录内**的文件；越界路径、旧仓库、仓库外一律拒绝。
//   · 写前自动备份到 v2/backups/<时间戳>/<原路径>，diff 进 log.ndjson（与总控同一套 write_file 实现）。
//   · 只暴露：read_file / list_dir / write_file / read_state / list_state。**不给** run_command / read_log / read_session
//     （子 agent 不需要跑命令、也不该读别人的会话）。
//   · **工具调用轮数有上限**（默认 16，可配 1~50）；超限**如实停**（不静默），由调用方如实回报。
import { jobDir } from "./paths.js";
import { readState, listState } from "./state.js";
import { logEvent } from "./log.js";
import { readFileTool, listDirTool, writeFileTool, readSkillTool } from "./agentTools.js";
// 轮数上限的唯一实现/解析在 agentContext.js（设置侧）；这里只 re-export，供调用处直接用。
import { AGENT_TOOL_ROUNDS_DEFAULT, resolveSubAgentToolRounds } from "./agentContext.js";
export { AGENT_TOOL_ROUNDS_DEFAULT, resolveSubAgentToolRounds };

export const SUBAGENT_TOOL_ROUNDS_DEFAULT = AGENT_TOOL_ROUNDS_DEFAULT;
// 工具集（**唯一一份**）。`read_skill` 是**渐进式加载的唯一入口**（只读技能/规范正文，见 agentTools.readSkillTool）：
// 开了工具循环的环节都拿得到它；没有工具循环的环节（roles/scenes/props/segment/transitions）连入口都没有。
export const SUBAGENT_TOOLS = ["read_file", "list_dir", "write_file", "read_state", "list_state", "read_skill"];
// 只读子集（**读，不写**）：给"需要原文/材料/技能、能自己去读，但产物由程序落盘"的角色。
export const SUBAGENT_READONLY_TOOLS = ["read_file", "list_dir", "read_state", "list_state", "read_skill"];

// **哪些子 agent 开"读写"工具循环**（唯一判据，写在这里）：
//   给"产物**不是**程序按 JSON 落盘、必须就地改文件"的环节——段内细化 enrich、各质检 qc:*。
//   它们的写权限另一份白名单在 writeScope.js（越权一律拒绝）。
export const TOOL_CAPABLE_AGENTS = new Set([
  "enrich", "qc:extract", "qc:segment", "qc:video", "qc:image", "qc:transitions",
]);

// **哪些子 agent 开"只读"工具循环**（v0.9.9 新增，P0 修法）：
//   script / style / dialogue 的产物由程序从它们返回的 JSON 落盘（**不给 write**）；
//   但它们的生成**依赖原文**——真实任务 job-50f94b 实证：script 既没拿到原文、又不能读文件 → 凭空编。
//   这里给它们 read_file / list_dir / read_state / list_state + read_skill（**只读**）：材料齐时它们是兜底，
//   材料缺时它们能自己去读原文，而不是编。
//   **渐进式加载（ARCHITECTURE §22，2026-10-06）把 `sound` 也纳进来**：sound 的技能（14-prompt-debugging）从"内联进 system"改为
//   "索引一行 + 按需 read_skill"，它必须有只读入口才能读到；只是读、不写（产物仍由程序落盘）。
//   （sound:patch 仍不开工具：它由 soundPatch.js 专职合并，且用不到 read_skill。）
export const READONLY_TOOL_AGENTS = new Set(["script", "style", "sound", "dialogue"]);

// **哪些环节有 `read_skill` 入口**（唯一判据）：开了工具循环的那些（＝上面两个集合的并集）。
// 其它环节程序**根本不注入工具循环**（见 tools.js callAgent），这里再兜一道：直接调用也拒绝。
export const READ_SKILL_AGENTS = new Set([...TOOL_CAPABLE_AGENTS, ...READONLY_TOOL_AGENTS]);

export function agentUsesTools(agentId) {
  const id = String(agentId || "").trim();
  return TOOL_CAPABLE_AGENTS.has(id) || READONLY_TOOL_AGENTS.has(id);
}
// 该 agent 是否有写权限（工具循环里能不能用 write_file）。唯一判据。
export function agentCanWrite(agentId) {
  return TOOL_CAPABLE_AGENTS.has(String(agentId || "").trim());
}

// 工具循环的**调用协议**（拼进子 agent 的 system，唯一一份）：怎么调工具、怎么给最终结果。
// 只在需要时输出 tool_calls；最终结果照各 agent 原有的 JSON 契约输出。
// agentId 决定"只读"还是"读写"（只读角色**不给** write_file，并明说产物由程序落盘）。
export function subAgentToolsDoc(agentId = "") {
  const readOnly = READONLY_TOOL_AGENTS.has(String(agentId || "").trim());
  const tools = readOnly ? SUBAGENT_READONLY_TOOLS : SUBAGENT_TOOLS;
  const head = readOnly
    ? "【系统工具（**只读**：你可以读本任务目录内的文件，但**不能写**——你的产物由程序落盘）】"
    : "【系统工具（你可以直接读写本任务目录内的文件）】";
  const lines = [
    head,
    `你有这些工具：${tools.join(" / ")}。`,
    "- read_file {path}：读本任务目录内的**文本**文件（path 相对任务根，如 story.txt / roles.json / segments/2/prompt.h3.txt）。**图片/视频等二进制文件读不了**（会被拒绝，返回乱码没有意义）。",
    "- list_dir {path}：列目录。",
    "- read_skill {name}：读一份**拍法技能/规范**的正文（只读、路径白名单：只允许 prompts/skills/ 下的技能与 h3_shooting_rules.txt / usage_instructions.txt / director_skill.txt；越界会被拒绝）。**该读哪份、什么时候读，看 system 里的【技能索引】**；读到的正文与【硬条款】冲突时以硬条款为准。",
  ];
  if (!readOnly) {
    lines.push("- write_file {path, content}：写文件（**写前自动备份、diff 进日志**；**只允许写你自己负责的产物**，越权写入会被拒绝并记日志）。");
  }
  lines.push("- read_state {path} / list_state（无参数）：读一份产物 / 列全部产物。");
  lines.push(
    "【怎么调用】要调工具时，**只输出**：{\"tool_calls\":[{\"tool\":\"read_file\",\"args\":{\"path\":\"...\"}}]}（可一次多个）。",
    "**无参数的工具也必须写 \"args\":{}**——例如 {\"tool_calls\":[{\"tool\":\"list_state\",\"args\":{}}]}；"
      + "**不许**把参数并进工具名（写成 {\"tool\":\"list_state\":{}} 是**非法 JSON**，程序会判「不是可用的工具调用」并让你重来一轮，白费一轮）。",
    "程序会执行并把【工具结果】作为新消息回给你；你据此继续，直到能给出**最终结果**。",
    "【怎么结束（硬要求）】能给出最终结果时，**必须**按本 agent 原有的输出契约**只输出那个结果 JSON**——**不得**再带 tool_calls、**不得**再调工具。"
      + "**工具调用轮数有上限**；用完工具后若仍不停调工具、一直不给最终 JSON，到上限会被**如实停下**（该次调用判失败、由总控处置），你这一轮的工作就白费了。**该收尾时必须收尾。**",
  );
  if (readOnly) {
    lines.push(
      "【纪律】① 只有在**当轮材料缺失**（例如没给你原文）时才去 read_file 自己读；材料已经给全就**直接按契约给最终结果**，不要为读而读。"
        + "② **不得虚构**：原文/三张表里没有的题材、人物、地点、道具一律不许写进结果。③ 读到的内容只用来自证事实，**不要**把原文整段抄进结果。"
        + "④ **程序在当轮事实里点名的技能必须先读**（那是对症，不算「为读而读」）；此外按【技能索引】再挑对症的 1–3 份，不要一次全读、不要反复读同一份。",
    );
  } else {
    lines.push(
      "【纪律】① **先读再改**：改任何文件前，先 read_file / read_state 看清现状；② **只改有问题的那部分**，别整篇重写、别顺手优化；③ **必须说明改了什么**（在最终结果的 notes/说明字段里写清）；④ **只动自己负责的文件**（不许改别人的产物）；⑤ 改完即止，**不要**反复改同一个文件。",
    );
  }
  return lines.join("\n");
}

// 生成一个**绑定到某次子 agent 调用**的工具执行器。ctx 为调用处的 { jobId, settings, ... }。
// 只读角色（READONLY_TOOL_AGENTS）用不了 write_file：调用即被拒（并如实记日志）。
export function subAgentToolRunner(ctx, agentId = "") {
  const id = String(agentId || "?").trim() || "?";
  const canWrite = agentCanWrite(id);
  const scoped = {
    ...ctx,
    fileRoot: jobDir(ctx.jobId),
    fileLabel: `本任务目录（data/${ctx.jobId}/）`,
    by: `subagent:${id}`,
    // 写权限判定的 **agent 身份**（唯一口径见 writeScope.js）：子 agent 只允许写它自己负责的产物。
    agentScope: id,
  };
  return async (call) => {
    const tool = String(call?.tool || "").trim();
    const args = call?.args && typeof call.args === "object" ? call.args : {};
    if (tool === "read_file") return readFileTool(args, scoped);
    if (tool === "list_dir") return listDirTool(args, scoped);
    if (tool === "write_file") {
      if (!canWrite) {
        await logEvent(ctx.jobId, { type: "agent-tool", tool: "write_file", ok: false, by: scoped.by, denied: true, error: "只读 agent 没有写权限" });
        return { ok: false, tool: "write_file", denied: true, error: `「${id}」是只读 agent：没有写权限（它的产物由程序落盘）。不要调 write_file。` };
      }
      return writeFileTool(args, scoped);
    }
    if (tool === "read_skill") {
      // 兜底：没有 read_skill 入口的环节（roles/scenes/props/segment/transitions）直接调用 → 拒绝（正常路径下它们连工具循环都没有）。
      if (!READ_SKILL_AGENTS.has(id)) {
        const error = `「${id}」没有 read_skill 工具（只有 enrich / qc:* / script / style / sound / dialogue 有）。`;
        await logEvent(ctx.jobId, { type: "agent-tool", event: "read-denied", tool: "read_skill", ok: false, by: scoped.by, denied: true, name: String(args.name || ""), error });
        return { ok: false, tool: "read_skill", denied: true, error };
      }
      return readSkillTool(args, scoped);
    }
    if (tool === "read_state") return readState(ctx.jobId, String(args.path ?? args.rel ?? ""));
    if (tool === "list_state") return listState(ctx.jobId);
    await logEvent(ctx.jobId, { type: "agent-tool", tool, ok: false, by: scoped.by, error: "子 agent 不可用的工具" });
    const avail = canWrite ? SUBAGENT_TOOLS : SUBAGENT_READONLY_TOOLS;
    return { ok: false, tool, error: `未知/不可用工具：${tool || "(空)"}（子 agent 可用：${avail.join("/")}）` };
  };
}
