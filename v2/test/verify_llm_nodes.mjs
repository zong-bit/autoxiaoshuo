// LLM 推理节点：结构（settings.resolveLlmNodes/sanitize）与选择器（llmRouting.selectLlmNode）的合成用例。
// 只测**纯函数**：不读真实任务、不发请求、不碰 data/。
// 用法：node test/verify_llm_nodes.mjs
import { resolveLlmNodes, llmTotalConcurrency, llmNodesCompatView } from "../lib/settings.js";
import { selectLlmNode, resetLlmNodeRoundRobin, isSameMachine } from "../lib/llmRouting.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const node = (patch = {}) => ({
  id: "n1", name: "节点1", enabled: true, primary: false,
  baseUrl: "http://10.0.0.1:8090/v1", model: "m", apiFormat: "openai",
  maxConcurrency: 1, timeoutMs: 600000, maxTokens: 8192,
  supportsImages: true, dropImages: false, agents: [], priority: 0,
  ...patch,
});
const settingsOf = (nodes) => ({ llm: { nodes, model: "legacy", baseUrl: "http://10.0.0.9/v1", maxConcurrency: 4 } });

// ── 结构：resolveLlmNodes ──
{
  const s = settingsOf([
    node({ id: "a", name: "A", primary: true, maxConcurrency: 4 }),
    node({ id: "b", name: "B", maxConcurrency: 1 }),
    node({ id: "c", name: "C", enabled: false, maxConcurrency: 2 }),
  ]);
  const nodes = resolveLlmNodes(s);
  check("解析出全部节点", nodes.length === 3, JSON.stringify(nodes.map((n) => n.id)));
  check("primary 唯一且是 A", nodes.filter((n) => n.primary).length === 1 && nodes.find((n) => n.primary).id === "a");
  check("并发总数＝启用节点之和 4+1", llmTotalConcurrency(s) === 5, String(llmTotalConcurrency(s)));
}
{
  // 没有 primary → 第一个启用节点顶上
  const nodes = resolveLlmNodes(settingsOf([node({ id: "a", enabled: false }), node({ id: "b" }), node({ id: "c" })]));
  check("无 primary → 第一个启用节点成为 primary", nodes.find((n) => n.primary)?.id === "b", nodes.map((n) => `${n.id}:${n.primary}`).join(","));
}
{
  // 旧配置（无 nodes）→ 从主端点 + secondary + extra 迁移
  const legacy = {
    llm: {
      baseUrl: "http://10.0.0.1/v1", model: "main", maxConcurrency: 4, timeoutMs: 1000 * 60 * 30, maxTokens: 32768,
      secondary: { enabled: true, baseUrl: "http://10.0.0.2/v1", model: "sec", maxConcurrency: 1 },
      extra: [{ name: "本机", enabled: true, baseUrl: "http://127.0.0.1:8081/v1", model: "local", maxConcurrency: 1, unloadCommand: ["x"] }],
    },
  };
  const nodes = resolveLlmNodes(legacy);
  check("旧配置迁移出 3 个节点", nodes.length === 3, nodes.map((n) => n.name).join("、"));
  check("迁移后 primary 是主端点", nodes[0].primary === true && nodes[0].model === "main");
  check("迁移保留 unloadCommand", nodes[2].unloadCommand?.[0] === "x", JSON.stringify(nodes[2].unloadCommand));
  // 兼容视图只对「已经有 llm.nodes」的设置生效（迁移后）；旧对象原样返回。
  const view = llmNodesCompatView({ ...legacy.llm, nodes: resolveLlmNodes(legacy) });
  check("兼容视图：主字段来自 primary", view.model === "main" && view.baseUrl === "http://10.0.0.1/v1");
  check("兼容视图：其余节点进 extra", Array.isArray(view.extra) && view.extra.length === 2, JSON.stringify(view.extra?.map((e) => e.name)));
}

// ── 选择器 ──
const baseNodes = () => [
  node({ id: "main", name: "主", primary: true, baseUrl: "http://10.0.0.1/v1", maxConcurrency: 4 }),
  node({ id: "b", name: "B", baseUrl: "http://10.0.0.2/v1" }),
  node({ id: "c", name: "C", baseUrl: "http://127.0.0.1:8081/v1" }),
];
{
  const r = selectLlmNode({ nodes: baseNodes(), agentId: "conductor", activeOf: () => 0 });
  check("conductor 永远留主节点", r.node?.id === "main", r.reason);
}
{
  const r = selectLlmNode({ nodes: baseNodes(), agentId: "enrich", activeOf: () => 0 });
  check("其它 agent 可被分到非主节点", r.ok === true && r.node, r.reason);
}
{
  // agents 过滤（只放两个节点，避免其它同分节点干扰断言）
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "b", agents: ["previs:space*"], priority: 5 })];
  const r = selectLlmNode({ nodes, agentId: "enrich", activeOf: () => 0 });
  check("agents 名单不含该 agent → 不选它", r.node?.id === "main", r.reason);
  const r2 = selectLlmNode({ nodes, agentId: "previs:space-1", activeOf: () => 0 });
  check("agents 名单匹配（前缀*）→ 可选", r2.node?.id === "b", r2.reason);
}
{
  // 容量
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "b", maxConcurrency: 1 })];
  const r = selectLlmNode({ nodes, agentId: "x", activeOf: (n) => (n.id === "b" ? 1 : 0) });
  check("节点并发已满 → 不选它", r.node?.id === "main", r.reason);
}
{
  // 同机互斥：B 那台在出片
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "b", baseUrl: "http://10.0.0.2:8188" })];
  const r = selectLlmNode({
    nodes, agentId: "x", activeOf: () => 0,
    renderTargets: [{ baseUrl: "http://10.0.0.2:8188", nodeName: "B机", segment: 3, tier: "draft" }],
  });
  check("同机在出片 → 跳过该节点", r.node?.id !== "b", r.reason);
}
{
  // 本机节点 + 本机 GPU 忙
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "local", baseUrl: "http://127.0.0.1:8081/v1" })];
  const r = selectLlmNode({ nodes, agentId: "x", activeOf: () => 0, localBusy: true });
  check("本机 GPU 忙 → 跳过本机节点", r.node?.id === "main", r.reason);
}
{
  // 优先级
  const nodes = [
    node({ id: "main", primary: true, maxConcurrency: 4 }),
    node({ id: "b", priority: 5 }),
    node({ id: "c", priority: 10 }),
  ];
  const r = selectLlmNode({ nodes, agentId: "x", activeOf: () => 0 });
  check("priority 大的先选", r.node?.id === "c", r.reason);
}
{
  // 粘性
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "b" }), node({ id: "c" })];
  const r = selectLlmNode({ nodes, agentId: "x", activeOf: () => 0, stickyId: "b" });
  check("粘性节点可用 → 沿用", r.node?.id === "b", r.reason);
}
{
  // 全部不可用 → 回落主节点
  const nodes = [node({ id: "main", primary: true, maxConcurrency: 4 }), node({ id: "b", enabled: false })];
  const r = selectLlmNode({ nodes, agentId: "x", activeOf: () => 99 });
  check("全部满 → 回落主节点（不排队）", r.node?.id === "main" && r.fallback === true, r.reason);
}
{
  // 轮询：同分时不会永远压同一台
  resetLlmNodeRoundRobin();
  const nodes = [node({ id: "main", primary: true }), node({ id: "b" }), node({ id: "c" })];
  const picks = [];
  for (let i = 0; i < 6; i += 1) picks.push(selectLlmNode({ nodes, agentId: "x", activeOf: () => 0 }).node.id);
  check("同分轮询会轮到不同节点", new Set(picks).size >= 2, picks.join(","));
}
{
  check("同机判定：端口不同仍算同一台", isSameMachine("http://10.0.0.2:8090/v1", "http://10.0.0.2:8188") === true);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== 推理节点验证：${results.length - failed.length}/${results.length} 通过 ===`);
if (failed.length) process.exitCode = 1;
