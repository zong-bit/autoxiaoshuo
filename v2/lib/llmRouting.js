// 备用 LLM 端点（3080Ti）的分流决策 —— **纯函数**，不读文件、不发请求（单测见 test/verify_llm_routing.mjs）。
//
// 口径来源（用户既定规则，别改）：
//   ① 备用端点只当"第 5 个槽位"用：主端点 **0 路在飞**时留在主端点（2026-11-11）；
//      否则唯一一路会被塞进单槽备用端，主端点 4 路全闲、整体只有一路在跑。
//   ② 备用端点单槽：它自己已有请求在飞就不再分（不排队）。
//   ③ **互斥是同机的**（用户 2026-11-16 纠正）：4080 在渲片不影响 3080 的 LLM；
//      只有"备用端点那台机器"自己在出片时才让路。判断同机复用 localGpu.js 的 isLocalHost/isLocalUrl 口径。
//   ④ 拿不到节点信息的渲染任务（旧任务 / 别的进程提交 / 还没选到节点）→ **按不同机处理（不阻止）**：
//      宁可让 3080 用它自己的 probe 拒掉，也不要把整台机封死。
//   ⑤ **两端都空闲时轮询**（用户 2026-11-16：「一次只有一路」的阶段不要再让 3080 闲着）：
//      主端点 0 路在飞、备用端点也空闲、且备用端那台机器没在出片 → 按进程级计数器**交替**：
//      第 1 次留主、第 2 次给备用、第 3 次主、第 4 次备用…… 纯机械规则，**不按 agent 特化**；
//      conductor / summarize 永远留主端点，不参与轮询。
import { isLocalHost, isLocalUrl } from "./localGpu.js";

// 永远留主端点的 agent（串起整条线的脑子，还要吃前缀缓存）——不参与备用端轮询。
export const KEEP_MAIN_AGENTS = ["conductor", "summarize"];

// ───────── 推理节点选择（2026-12-03 统一口径，纯函数）─────────
// 输入是 settings.llm.nodes 解析后的列表（见 settings.resolveLlmNodes），返回 { ok, node, reason, fallback }。
// 规则（全部是结构事实，不猜内容）：
//   ① conductor / summarize 永远留 primary（前缀缓存 + 串线）；
//   ② 候选＝启用 + 地址/模型已填 + agents 允许该 agent + **同机互斥**（该节点那台机器正在出片则跳过；
//      本机节点再加本机 GPU 忙/已预约）+ 容量未满（active < maxConcurrency）；
//   ③ 有粘性节点（同一 job+agent 上次用过）且仍可用 → 优先沿用（保前缀缓存）；
//   ④ 否则 priority 降序 → 负载比 active/maxConcurrency 升序 → 同分轮询；
//   ⑤ 全部不可用 → 回落 primary（不排队），并如实给出原因。
let NODE_RR = 0;
export function resetLlmNodeRoundRobin() { NODE_RR = 0; }

function patternMatch(patterns, id) {
  const list = Array.isArray(patterns) ? patterns : [];
  if (!list.length) return true; // 空＝所有 agent
  const s = String(id || "");
  return list.some((p) => {
    const pat = String(p || "").trim();
    if (!pat) return false;
    if (pat === "*") return true;
    if (pat.endsWith("*")) return s.startsWith(pat.slice(0, -1));
    return s === pat;
  });
}

function nodeLabel(n) { return String(n?.name || n?.id || "推理端"); }

export function selectLlmNode({
  nodes = [], agentId = "", renderTargets = [], activeOf = () => 0,
  stickyId = "", localBusy = false, gpuReserved = false,
} = {}) {
  const list = (Array.isArray(nodes) ? nodes : []).filter((n) => n && typeof n === "object");
  const primary = list.find((n) => n.primary) || list[0];
  const id = String(agentId || "");
  if (!primary) return { ok: false, node: null, fallback: false, reason: "没有配置任何推理节点（llm.nodes 为空）" };
  if (KEEP_MAIN_AGENTS.includes(id)) {
    return { ok: true, node: primary, fallback: false, reason: `「${id}」永远留主推理端「${nodeLabel(primary)}」（前缀缓存）` };
  }
  const renders = (Array.isArray(renderTargets) ? renderTargets : []).filter((t) => t && typeof t === "object");
  const skip = [];
  const candidates = [];
  for (const n of list) {
    if (n.enabled !== true) { skip.push(`${nodeLabel(n)}：已停用`); continue; }
    if (!String(n.baseUrl || "").trim() || !String(n.model || "").trim()) { skip.push(`${nodeLabel(n)}：地址或模型未填`); continue; }
    if (!patternMatch(n.agents, id)) { skip.push(`${nodeLabel(n)}：分流名单不含「${id}」`); continue; }
    if (isLocalUrl(n.baseUrl) && (localBusy === true || gpuReserved === true)) {
      skip.push(`${nodeLabel(n)}：本机 GPU 忙/已预约`);
      continue;
    }
    const same = renders.find((t) => String(t.baseUrl || "").trim() && isSameMachine(t.baseUrl, n.baseUrl));
    if (same) {
      skip.push(`${nodeLabel(n)}：同机的出片任务 ${renderLabel(same)} 正在跑`);
      continue;
    }
    const cap = Math.max(1, Number(n.maxConcurrency) || 1);
    const active = Math.max(0, Number(activeOf(n)) || 0);
    if (active >= cap) { skip.push(`${nodeLabel(n)}：并发已满（${active}/${cap}）`); continue; }
    candidates.push(n);
  }
  if (!candidates.length) {
    return {
      ok: true, node: primary, fallback: true,
      reason: `所有推理节点此刻都不可派（${skip.join("；") || "没有可用节点"}）→ 回落主推理端「${nodeLabel(primary)}」`,
    };
  }
  const sticky = candidates.find((n) => String(n.id || "") === String(stickyId || ""));
  if (sticky && sticky !== primary) {
    return { ok: true, node: sticky, fallback: false, reason: `沿用粘性节点「${nodeLabel(sticky)}」（同一 job+agent 保持前缀缓存）` };
  }
  const ratio = (n) => (Math.max(0, Number(activeOf(n)) || 0) / Math.max(1, Number(n.maxConcurrency) || 1));
  const pri = (n) => Number(n.priority) || 0;
  const ordered = [...candidates].sort((a, b) => {
    if (pri(b) !== pri(a)) return pri(b) - pri(a);
    return ratio(a) - ratio(b);
  });
  const head = ordered[0];
  const rank = (n) => `${pri(n)}|${ratio(n).toFixed(3)}`;
  const tie = ordered.filter((n) => rank(n) === rank(head));
  let chosen = head;
  if (tie.length > 1) {
    NODE_RR += 1;
    chosen = tie[NODE_RR % tie.length];
  }
  const primaryIdle = String(chosen.id) === String(primary.id);
  return {
    ok: true, node: chosen, fallback: false,
    reason: primaryIdle
      ? `这次留主推理端「${nodeLabel(chosen)}」（优先/负载判定）`
      : `分给推理节点「${nodeLabel(chosen)}」（优先级 ${pri(chosen)}，负载 ${ratio(chosen).toFixed(2)}）`,
  };
}

// **本机 GPU 忙不忙**（用户 2026-11-16）——本机推理端（Strata）与 Blender / ComfyUI 共用一台机器，
//   只要本机有任一类活占着 GPU / 显存，本机推理就让路；远端节点在渲与本机无关。
// 三个来源**任一成立即忙**：
//   ① renderTargets：正在跑的出片任务里，有落点在本机的（baseUrl 空＝不知道节点 → 不算本机，与备用端口径一致）；
//   ② modelTasks：`previs:model`（Blender 白模建模，可能由子进程执行，但任务记录在）正在跑；
//   ③ holder：本机 GPU 闸门（ComfyUI / Blender）当前被谁占着（lib/localGpu.js 的 localGpuState().holder）。
export function localGpuBusy({ renderTargets = [], modelTasks = [], holder = "" } = {}) {
  const renders = Array.isArray(renderTargets) ? renderTargets : [];
  if (renders.some((t) => t && String(t.baseUrl || "").trim() && isLocalUrl(t.baseUrl))) return true;
  const models = Array.isArray(modelTasks) ? modelTasks : [];
  if (models.some(Boolean)) return true;
  return Boolean(String(holder || "").trim());
}

// 额外推理端（本机 Strata）能不能用：启用 + 本机 GPU 空闲 + 自己那一槽还空着。
//   **不再看第一阶段闸门**（用户 2026-11-16：只要本机 GPU 没在跑，本机推理就该用上）。
//   单槽（maxConcurrency）与探测 / 冷却仍由调用方沿用原有流程。
export function shouldUseExtra({ extraEnabled = false, localBusy = false, active = 0, maxConcurrency = 1 } = {}) {
  if (extraEnabled !== true) return false;
  if (localBusy === true) return false;
  const cap = Math.max(1, Number(maxConcurrency) || 1);
  return Math.max(0, Number(active) || 0) < cap;
}

// **两端都空闲时的轮询计数器**（进程级、只增不减）：
//   只有"两端都空闲、真的做了一次交替判定"才 +1；跳过分支（备用端忙 / 备用端那台在出片 /
//   未启用 / 总控与压缩）**不消耗交替位**。
//   Node 单线程 + 本函数同步执行 → 同一毫秒的并发调用也按调用顺序确定性交替。
let RR_COUNT = 0;
// 仅供单测重置（生产代码不需要）。
export function resetRouteRoundRobin() { RR_COUNT = 0; }

// URL → hostname；也接受"只给了 host"（端口与 LLM 8090 / ComfyUI 8188 无关，只比机器）。
function hostOf(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  try { return new URL(s).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { /* 不是完整 URL，按 host 处理 */ }
  return s.toLowerCase().replace(/^\[|\]$/g, "").split("/")[0].split(":")[0];
}

// 两个地址是不是**同一台机器**：本机地址彼此都算同一台（127.0.0.1 / 192.168.x / ::1 混写也成立），
//   其它情况比 hostname（端口不算）。
export function isSameMachine(urlA, urlB) {
  const a = hostOf(urlA);
  const b = hostOf(urlB);
  if (!a || !b) return false;
  if (isLocalHost(a) && isLocalHost(b)) return true;
  // 兜底也认 URL 口径（hostOf 已取到 hostname，这里只是把 isLocalUrl 的"本机"口径一并复用上）
  if (isLocalUrl(urlA) && isLocalUrl(urlB)) return true;
  return a === b;
}

function tierText(tier) {
  const t = String(tier || "");
  if (t === "draft") return "草稿档";
  if (t === "final") return "正片档";
  return "（未记档位）";
}

function renderLabel(t) {
  const who = String(t?.nodeName || t?.nodeId || t?.baseUrl || "未知节点");
  const seg = Number(t?.segment) > 0 ? `第 ${Number(t.segment)} 段` : "（段号未记）";
  const task = String(t?.taskId || "").trim();
  return `「${who}」${seg}·${tierText(t?.tier)}${task ? `（${task}）` : ""}`;
}

// 分流决策：返回 { route, reason, rr }（reason 一律是给日志看的一句实话；rr 是轮询状态，供日志/单测看）。
//   secondaryEnabled：备用端点当前是否可用（配置启用 **且** 第一阶段还没结束，见 agentSession 的 firstPhaseClosed）
//   secondaryHost   ：备用端点地址（baseUrl，也接受纯 host）
//   renderTargets   ：正在跑的出片任务实际用的节点 [{taskId, segment, tier, nodeId, nodeName, baseUrl}]
//                     —— baseUrl 为空＝这个任务没带节点信息（不阻止）
//   mainActive / minMainActive / secActive：各自端点上正在飞的请求数 / 主端点的分流门槛
//   agent           ：发起调用的 agent id（conductor / summarize 永远留主端点，不参与轮询）
//   rr              ：{ flipped: 这次轮询是否给了备用端, count: 判定时的轮询序号（0＝没参与轮询） }
export function shouldRouteSecondary({
  secondaryEnabled = false,
  secondaryHost = "",
  renderTargets = [],
  mainActive = 0,
  minMainActive = 1,
  secActive = 0,
  agent = "",
} = {}) {
  const idle = { flipped: false, count: RR_COUNT };
  if (secondaryEnabled !== true) {
    return { route: false, rr: idle, reason: "备用端点未启用（或第一阶段结束后已停用）→ 这次走主端点" };
  }
  // 总控与上下文压缩永远留主端点，**不参与轮询**（也不消耗交替位）。
  const id = String(agent || "").trim();
  if (KEEP_MAIN_AGENTS.includes(id)) {
    return { route: false, rr: idle, reason: `「${id}」永远留主端点（不参与备用端轮询）` };
  }
  const sec = Math.max(0, Number(secActive) || 0);
  const main = Math.max(0, Number(mainActive) || 0);
  const minMain = Math.max(1, Number(minMainActive) || 1);
  if (sec > 0) {
    return { route: false, rr: idle, reason: `备用端点自己已有 ${sec} 路在飞（单槽）→ 不排队，这次走主端点` };
  }
  const list = Array.isArray(renderTargets) ? renderTargets.filter((t) => t && typeof t === "object") : [];
  const known = list.filter((t) => String(t.baseUrl || "").trim());
  const unknownCount = list.length - known.length;
  // **同机互斥**：只有备用端点那台机器自己在出片时才不让 LLM 抢它的 GPU。
  const same = known.find((t) => isSameMachine(t.baseUrl, secondaryHost));
  if (same) {
    return { route: false, rr: idle, reason: `出片任务 ${renderLabel(same)} 就落在备用端点那台机器上 → 不让 LLM 抢它的 GPU，这次走主端点` };
  }
  // **两端都空闲 → 轮询**（用户 2026-11-16）：主端点 0 路、备用端也空闲 → 主/备交替，别让备用端一直闲着。
  if (main === 0) {
    const n = ++RR_COUNT;
    const toSecondary = n % 2 === 0;
    return {
      route: toSecondary,
      rr: { flipped: toSecondary, count: n },
      reason: toSecondary
        ? `两端都空闲 → 轮询给备用端（第 ${n} 次；主/备交替，第 1 次留主）`
        : `两端都空闲 → 这一次留主端点（轮询第 ${n} 次，下一次给备用端）`,
    };
  }
  if (main < minMain) {
    return { route: false, rr: idle, reason: `主端点只有 ${main} 路在飞（< ${minMain}）→ 留在主端点（不把唯一一路塞进单槽备用端）` };
  }
  const tail = unknownCount > 0
    ? `（另有 ${unknownCount} 个渲染任务没带节点信息，按不同机处理、不阻止备用端）`
    : "";
  return { route: true, rr: idle, reason: `主端点已有 ${main} 路在跑、备用端点空闲 → 按负载把这一路分过去${tail}` };
}
