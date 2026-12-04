// v2 自己的设置（**唯一一份、可写**）：v2/settings.json。
//
// 口径（与铁律"同一个东西只有一份实现"一致）：
//   · 首次运行：v2/settings.json 不存在 → **只读一次** 旧仓库 e:\autoxiaoshuo\data\settings.json，
//     从中迁移出一份初值写进 v2/settings.json（**绝不改写旧文件**）。
//   · 之后一律读/写 v2/settings.json，旧的只在迁移时被读过那一次。
//   · 每项带**来源**：migrated（迁移初值）/ default（v2 新增项的默认值）/ edited（通过接口改过）。
//
// 分组（与客户端「设置」面板一致，UI 里用中文名）：
//   模型   = llm（含 logicModel / 思考开关 / 并发 / 超时）——**没有单独的视觉模型设置**：所有模型都支持视觉，传图机制见 llm.js
//   出图   = image（尺寸 / 步数 / 是否放大）+ 在「算力节点」里配置地址
//   出片   = generation（默认时长 / 画幅 / 草稿档·正片档的分辨率与步数 / 出片计划 / fps）+ 算力节点
//   其他   = other（固定随机种子 / 日志级别）
//   ui     = ui（客户端界面行为：对话窗轮询间隔等；在客户端「其他」组展示）
//   算力节点 = compute.nodes（多台 ComfyUI：出图 / 出片都从这里选节点）
//   内部   = agent（agent 运行参数，不在 UI 主分组里）
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { OLD_SETTINGS_FILE, V2_SETTINGS_FILE, V2_ROOT } from "./paths.js";
// 分辨率 / 画幅 / 出片档位 / 出片计划的唯一实现（v0.8.3 拆出）：下面 import 后原样 re-export，对外口径不变。
import {
  RESOLUTION_MULTIPLE, pixelsForMegapixels, ASPECT_PRESETS, aspectRatioWH, ASPECT_RATIOS,
  DEFAULT_QUEUE_TIMEOUT_MINUTES, TIER_DEFAULTS, resolveTier, resolveQueueTimeoutMs, resolveTransitions, RENDER_PLANS, resolveRenderPlan,
} from "./generation.js";
// 各 agent 上下文/压缩：唯一实现（默认值/解析/校验子树）在 agentContext.js；这里 import 后按需再导出（对外口径不变）。
import { AGENT_CONTEXT_DEFAULTS, AGENT_CONDUCTOR_DEFAULTS, AGENT_TOOL_ROUNDS_DEFAULT, AGENT_TRIM_FACTS_DEFAULT, CONDUCTOR_AGENT_ID, resolveAgentLimits, resolveConductorMaxTurns, resolveConductorStallTurns, resolveConductorTurnLimit, resolveSubAgentToolRounds, buildAgentSchema } from "./agentContext.js";

// 算力节点能承担的角色（**唯一一份**）：出片草稿档 / 出片正片档 / 出图。
export const COMPUTE_ROLES = ["draft", "final", "image"];

// —— 分辨率 / 画幅 / 出片档位 / 出片计划 的口径与默认值：**唯一实现在 lib/generation.js** ——
// （v0.8.3 从本文件拆出，只为守住单文件行数；下面 import 后原样 re-export，对外口径不变。）
// —— 旧仓库里不存在、v2 新增的默认值（迁移时若旧文件缺该键则用它） ——
// 出图三类图的倍率默认值（1.97 MP ≈ 1920×1024；width/height 保留为「比例锚/像素覆盖」）。
const IMAGE_SIZE_DEFAULT = { megapixels: 1.97, width: 1920, height: 1024 };

// 「分步确认」要人确认的工序（默认口径，唯一一份；闸门实现见 lib/gates.js）：
// 空间相关（站位/机位注册表、场景图、**角色定妆图**、**开场锚/起始帧**、分镜图）+ 成片。
// 「角色定妆图」2026-10-11 由用户定：**用户没给图的角色**由 agent 用 ComfyUI 生成 → 停下等用户确认。
// 文案类（剧本/表演/声线/台词/分段/风格）默认**不**拦，走"自动通过"；道具图默认也不拦（用户"道具一般用不到"，需要时自己加 "prop_image"）。
// 2026-10-18 补：3D 白模、3D 预演视频也默认停下给人看——它们是"人必须亲眼确认机位/站位"的产物；
//   不建卡时总控只能把路径写在对话里，人在界面上根本看不到图（用户报障："他说的问题我看不了啊"）。
export const DEFAULT_REQUIRE_STEPS = ["positions", "video", "scene_image", "previs_scenes", "character_image", "frame_image", "storyboard_image", "previs_model", "previs_video"];

// 各 agent 的上下文额度 / 压缩起点：唯一实现在 lib/agentContext.js（含【单位口径：字符近似，非精确 tokenizer】）。
// 这里只做两件事：① 用它的默认值物化成 NEW_DEFAULTS/migrate 初值；② 把它的解析处与校验子树接进设置面板。
const NEW_DEFAULTS = {
  image: { upscale: true, steps: 8, sizes: { character: { ...IMAGE_SIZE_DEFAULT }, scene: { ...IMAGE_SIZE_DEFAULT }, prop: { ...IMAGE_SIZE_DEFAULT } } },
  // 出片计划：只跑正片（final-only，默认，省一次草稿档 GPU）/ 先草稿后正片（draft-then-final，先出预览再出成片）。
  // transitions＝是否启用"转场环节"（转场设计 + 需要时出转场图）；关掉则总控不做转场设计/转场图。
  generation: {
    fps: 24,
    // 草稿默认**不接续**上一段成片：草稿是拿来独立验证提示词的，带上续接就会把上一段的运动带进来（用户 2026-12-04 定）。
    draft: { ...TIER_DEFAULTS.draft, useMotionContext: false },
    final: { ...TIER_DEFAULTS.final, useMotionContext: false },
    renderPlan: "final-only", transitions: true, queueTimeoutMinutes: DEFAULT_QUEUE_TIMEOUT_MINUTES,
    // 工作流模板（2026-12-03 开源化）：默认沿用项目自带模板；用户可换文件名，或把 templatesDir 指到自己的目录。
    //   draft＝草稿档 / final＝正片档 / combat＝武戏段；templatesDir 留空＝v2/templates。
    templatesDir: "",
    templates: { draft: "minimax_h3_hybrid.json", final: "minimax_h3_ultimate.json", combat: "minimax_h3_combat.json" },
  },
  // 首次设置向导（2026-12-03 开源化）：done=false 时客户端启动弹出快速设置；旧配置默认 true（不打扰老用户）。
  setup: { done: true, mode: "single" },
  // 本机 Strata 推理端（可选；路径全部可配，缺省由首次设置向导填写；旧的 F: 盘路径只在迁移时探测一次）。
  strata: {
    enabled: false,
    pythonPath: "", launcherPath: "", modelPath: "", dataDir: "",
    profilePath: "", engineLogPath: "", serviceLogPath: "",
    port: 8081, access: "local", apiKey: "",
    idleMinutes: 30, idleUnloadSeconds: 300, prefill: "auto", vramReserveMib: 1536, comfyUrl: "",
  },
  other: { seed: null, logLevel: "info" },
  // 客户端界面行为（v0.9.7 新增）：对话窗轮询基准间隔（秒）。客户端读它决定轮询节奏（无新内容会自动降频）。
  ui: { intervenePollSeconds: 4 },
  // 在线升级（客户端）：启动后 + 每 N 小时自动检查是否有新版本安装包（见 lib/update.js 与客户端 update.dart）。
  update: { autoCheck: true },
  // 「分步确认」闸门（用户 2026-10-10）：要做人确认的工序（默认 站位/成片/场景图/分镜图）。
  // 总控推进到这些工序产出后**停下等人**；实现见 lib/gates.js；裁决接口 GET/POST /api/jobs/<id>/gates。
  gates: { require: [...DEFAULT_REQUIRE_STEPS], autoApprove: false },
  // 3D 预演（用户 2026-10-10）：把"谁站哪/机位"从**人给**升级成**更强模型/3D 给**（独立管线、默认关）。
  // provider=external 调更强模型 HTTP 接口；blender-local ＝**本地 Blender 白模渲染**（已接入，见 lib/previs/blenderLocal.js）。
  // blenderPath：blender.exe 的路径；留空 = 自动探测项目根下 Blender/blender-*/blender.exe。
  // previs.renderConcurrency：逐镜渲预演时同时开几个 Blender（一镜一个进程；EEVEE 吃 GPU/CPU，默认 2）。
  // previs.requireCast（用户 2026-11-16）：镜头表必须带每镜 `cast`（这一镜该出现谁）才能渲；缺了就**报错**。
  //   false＝仅用于兼容旧任务：缺 cast 时回退旧口径（按走位首帧算隐藏名单）并写日志。
  previs: { enabled: false, provider: "off", blenderPath: "", requireVideoForVideo: true, renderConcurrency: 2, requireCast: true, blockingCheck: "fail", external: { baseUrl: "", model: "", apiKey: "" } },
  // 段循环（用户 2026-10-23）：**循环大小只是参数**——一次最多收几段（默认 1＝只取当前要用的那一段）。
  //   流程不变（分段 → 表演 → 细化 → 质检 → 机位/预演 → 准备包），调的只是"一轮切几段"。
  segment: { maxNewPerCall: 1 },
  // 各 agent 上下文/压缩（按角色，见 AGENT_CONTEXT_DEFAULTS 的【单位口径】）+ 总控运行参数（无进展熔断 / 可选轮数上限）。
  agent: {
    context: { ...AGENT_CONTEXT_DEFAULTS.context, byAgent: {} },
    compressAt: { ...AGENT_CONTEXT_DEFAULTS.compressAt, byAgent: {} },
    conductor: { ...AGENT_CONDUCTOR_DEFAULTS },
    toolRounds: AGENT_TOOL_ROUNDS_DEFAULT, // v0.9.0 新增：子 agent 工具调用轮数上限（默认 16，可配 1~50）
    trimFacts: AGENT_TRIM_FACTS_DEFAULT, // v0.9.2 新增：当轮输入超上限时允许把大块结构化产物降级为「摘要+路径」
  },
};

// 旧仓库只有一个出片地址 + 一个出图地址 → 迁移成 compute.nodes 里的默认节点（地址相同则合并成一个多角色节点）。
export function defaultComputeNodes(settings) {
  const videoUrl = String(settings?.comfyui?.baseUrl || "http://127.0.0.1:8188").trim();
  const imageUrl = String(settings?.imageComfyui?.baseUrl || videoUrl).trim();
  if (videoUrl && imageUrl && videoUrl === imageUrl) {
    return [{ id: "node-1", name: "默认算力节点", baseUrl: videoUrl, roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }];
  }
  return [
    { id: "video-1", name: "出片节点", baseUrl: videoUrl || "http://127.0.0.1:8188", roles: ["draft", "final"], enabled: true, maxConcurrency: 1 },
    { id: "image-1", name: "出图节点", baseUrl: imageUrl || videoUrl || "http://127.0.0.1:8188", roles: ["image"], enabled: true, maxConcurrency: 1 },
  ];
}

// 算力节点数组的**唯一结构校验**（形状、枚举、唯一性、范围；不判连通性——连通性由运行时探测）。
function validateComputeNodes(v) {
  if (!Array.isArray(v)) return `compute.nodes 必须是数组（实际 ${typeNamePlain(v)}）`;
  const seen = new Set();
  for (let i = 0; i < v.length; i += 1) {
    const n = v[i];
    const at = `compute.nodes[${i}]`;
    if (!n || typeof n !== "object" || Array.isArray(n)) return `${at} 必须是对象`;
    const id = String(n.id ?? "").trim();
    if (!id) return `${at}.id 不能为空`;
    if (seen.has(id)) return `${at}.id 与前面重复：${id}`;
    seen.add(id);
    if (typeof n.name !== "string") return `${at}.name 必须是字符串（实际 ${typeNamePlain(n.name)}）`;
    if (typeof n.baseUrl !== "string" || !/^https?:\/\//i.test(n.baseUrl.trim())) return `${at}.baseUrl 必须是以 http:// 或 https:// 开头的地址（实际「${n.baseUrl}」）`;
    if (!Array.isArray(n.roles) || !n.roles.length) return `${at}.roles 必须是非空数组（draft/final/image 的组合）`;
    const bad = n.roles.filter((r) => !COMPUTE_ROLES.includes(r));
    if (bad.length) return `${at}.roles 只能是 ${COMPUTE_ROLES.join("/")} 之一（发现 ${bad.join("/")}）`;
    if (typeof n.enabled !== "boolean") return `${at}.enabled 必须是 true/false（实际 ${typeNamePlain(n.enabled)}）`;
    if (!Number.isInteger(n.maxConcurrency) || n.maxConcurrency < 1 || n.maxConcurrency > 16) return `${at}.maxConcurrency 必须是 1~16 的整数（实际 ${JSON.stringify(n.maxConcurrency)}）`;
  }
  return null;
}
function typeNamePlain(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}

// ───────── LLM 推理节点（用户 2026-12-03：与「算力节点」同一套列表风格，可无限增删）─────────
// 唯一结构：settings.llm.nodes = [{ id,name,enabled,primary,baseUrl,apiKey,apiFormat,model,logicModel,
//   maxConcurrency,timeoutMs,maxTokens,supportsImages,dropImages,agents,priority }]
// 旧口径（llm.baseUrl/model + llm.secondary + llm.extra）只在缺少 nodes 时迁移一次；迁移后旧键保留但不参与路由。
const LLM_NODE_FIELDS = ["id", "name", "enabled", "primary", "baseUrl", "apiKey", "apiFormat", "model", "logicModel", "maxConcurrency", "timeoutMs", "maxTokens", "supportsImages", "dropImages", "agents", "priority", "unloadCommand"];

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// 单个推理节点：补默认值、按白名单收字段（未知字段丢弃，避免把旧配置里的怪键带进新结构）。
export function sanitizeLlmNode(raw, index = 0, fallback = {}) {
  const n = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const id = String(n.id ?? "").trim() || `llm-node-${index + 1}`;
  return {
    id,
    name: String(n.name ?? fallback.name ?? "").trim() || `推理端 ${index + 1}`,
    enabled: n.enabled !== false,
    primary: n.primary === true,
    baseUrl: String(n.baseUrl ?? fallback.baseUrl ?? "").trim(),
    apiKey: String(n.apiKey ?? fallback.apiKey ?? ""),
    apiFormat: ["openai", "anthropic", ""].includes(n.apiFormat) ? n.apiFormat : String(fallback.apiFormat || "openai"),
    model: String(n.model ?? fallback.model ?? "").trim(),
    logicModel: String(n.logicModel ?? fallback.logicModel ?? "").trim(),
    maxConcurrency: clampInt(n.maxConcurrency, 1, 64, clampInt(fallback.maxConcurrency, 1, 64, 1)),
    timeoutMs: clampInt(n.timeoutMs, 1000, 86400000, clampInt(fallback.timeoutMs, 1000, 86400000, 1800000)),
    maxTokens: clampInt(n.maxTokens, 1, 262144, clampInt(fallback.maxTokens, 1, 262144, 8192)),
    supportsImages: n.supportsImages !== false,
    dropImages: n.dropImages === true,
    agents: Array.isArray(n.agents) ? n.agents.map((x) => String(x || "").trim()).filter(Boolean) : [],
    priority: Number.isFinite(Number(n.priority)) ? Number(n.priority) : 0,
    // 本机推理端（Strata）第一阶段结束后的卸载命令（可选；只对本机节点有意义）。
    ...(Array.isArray(n.unloadCommand) && n.unloadCommand.length
      ? { unloadCommand: n.unloadCommand.map((x) => String(x || "").trim()).filter(Boolean) }
      : {}),
  };
}

// 旧口径 → 节点列表（迁移用）：主端点必为第一项且 primary；secondary/extra 追加。
export function legacyLlmNodes(llm = {}) {
  const nodes = [sanitizeLlmNode({
    id: "llm-main", name: "主推理端", enabled: true, primary: true,
    baseUrl: llm.baseUrl, apiKey: llm.apiKey, apiFormat: llm.apiFormat,
    model: llm.model, logicModel: llm.logicModel,
    maxConcurrency: llm.maxConcurrency, timeoutMs: llm.timeoutMs, maxTokens: llm.maxTokens,
    supportsImages: true, dropImages: false,
  }, 0, llm)];
  const sec = llm.secondary;
  if (sec && (sec.enabled === true || String(sec.baseUrl || "").trim())) {
    nodes.push(sanitizeLlmNode({
      id: "llm-secondary", name: "备用推理端",
      baseUrl: sec.baseUrl, apiKey: sec.apiKey, apiFormat: sec.apiFormat,
      model: sec.model, maxConcurrency: sec.maxConcurrency, timeoutMs: sec.timeoutMs, maxTokens: sec.maxTokens,
      supportsImages: sec.supportsImages, dropImages: sec.dropImages, agents: sec.agents,
      enabled: sec.enabled !== false,
    }, nodes.length, llm));
  }
  const extras = Array.isArray(llm.extra) ? llm.extra : [];
  for (const e of extras) {
    if (!e || typeof e !== "object") continue;
    nodes.push(sanitizeLlmNode(e, nodes.length, llm));
  }
  return nodes;
}

// 解析当前生效的推理节点列表（**唯一读入口**）：补默认值、保证至少一个节点、保证 primary 唯一。
export function resolveLlmNodes(settings) {
  const llm = settings?.llm || {};
  const raw = Array.isArray(llm.nodes) && llm.nodes.length ? llm.nodes : legacyLlmNodes(llm);
  let nodes = raw.map((n, i) => sanitizeLlmNode(n, i, llm));
  if (!nodes.length) nodes = legacyLlmNodes(llm);
  // primary：有 primary 用第一个；没有则第一个启用节点；都没有则第一个。
  let p = nodes.findIndex((n) => n.primary);
  if (p < 0) p = nodes.findIndex((n) => n.enabled);
  if (p < 0) p = 0;
  nodes = nodes.map((n, i) => ({ ...n, primary: i === p }));
  // id 去重（复制节点时用户可能没改 id）
  const seen = new Set();
  nodes = nodes.map((n) => {
    let id = n.id;
    let k = 2;
    while (seen.has(id)) id = `${n.id}-${k++}`;
    seen.add(id);
    return { ...n, id };
  });
  return nodes;
}

// 全任务可用的 LLM 并发上限＝所有启用节点的 maxConcurrency 之和（唯一口径，dispatch/prepQueue/cycle 共用）。
export function llmTotalConcurrency(settings) {
  return resolveLlmNodes(settings).filter((n) => n.enabled).reduce((sum, n) => sum + n.maxConcurrency, 0);
}

// **兼容视图**：把统一后的 llm.nodes 映射回旧路由认识的形状（主端点字段 + extra 列表）。
//   为什么需要：agentSession 的路由/单飞/探测/分流是一整套经过实测的旧逻辑；统一设置结构时不重写它，
//   只把「节点列表」翻译成它认识的形状（primary 节点→主端点字段，其余节点→extra）。
//   没有 llm.nodes（旧配置/单测）时原样返回，行为不变。
export function llmNodesCompatView(llm = {}) {
  if (!Array.isArray(llm.nodes) || !llm.nodes.length) return llm;
  const nodes = resolveLlmNodes({ llm });
  const primary = nodes.find((n) => n.primary) || nodes[0];
  const extras = nodes
    .filter((n) => n !== primary)
    .map((n) => ({
      name: n.name, enabled: n.enabled, baseUrl: n.baseUrl, apiKey: n.apiKey, apiFormat: n.apiFormat,
      model: n.model, timeoutMs: n.timeoutMs, maxTokens: n.maxTokens, maxConcurrency: n.maxConcurrency,
      supportsImages: n.supportsImages, dropImages: n.dropImages, agents: n.agents,
      ...(Array.isArray(n.unloadCommand) && n.unloadCommand.length ? { unloadCommand: n.unloadCommand } : {}),
    }));
  return {
    ...llm,
    baseUrl: primary.baseUrl, apiKey: primary.apiKey, apiFormat: primary.apiFormat,
    model: primary.model, logicModel: primary.logicModel || llm.logicModel,
    maxConcurrency: primary.maxConcurrency, timeoutMs: primary.timeoutMs, maxTokens: primary.maxTokens,
    // 统一列表后不再走旧 secondary（否则 same-host 判定会重复/冲突）；所有非主节点都走 extra 分流。
    secondary: null,
    extra: extras,
  };
}

// 推理节点数组的结构校验（连通性/可用性由运行时探测，不在这里判）。
function validateLlmNodes(v) {
  if (!Array.isArray(v)) return `llm.nodes 必须是数组（实际 ${typeNamePlain(v)}）`;
  if (!v.length) return "llm.nodes 不能为空（至少保留一个推理节点）";
  const seen = new Set();
  let primaries = 0;
  for (let i = 0; i < v.length; i += 1) {
    const n = v[i];
    const at = `llm.nodes[${i}]`;
    if (!n || typeof n !== "object" || Array.isArray(n)) return `${at} 必须是对象`;
    const id = String(n.id ?? "").trim();
    if (!id) return `${at}.id 不能为空`;
    if (seen.has(id)) return `${at}.id 与前面重复：${id}`;
    seen.add(id);
    if (typeof n.name !== "string") return `${at}.name 必须是字符串（实际 ${typeNamePlain(n.name)}）`;
    if (typeof n.enabled !== "boolean") return `${at}.enabled 必须是 true/false（实际 ${typeNamePlain(n.enabled)}）`;
    if (typeof n.primary !== "boolean") return `${at}.primary 必须是 true/false（实际 ${typeNamePlain(n.primary)}）`;
    if (n.primary) primaries += 1;
    if (typeof n.baseUrl !== "string" || (n.enabled && !/^https?:\/\//i.test(n.baseUrl.trim()))) {
      return `${at}.baseUrl 必须是以 http:// 或 https:// 开头的地址（实际「${n.baseUrl}」）`;
    }
    if (!["openai", "anthropic", ""].includes(n.apiFormat)) return `${at}.apiFormat 只能是 openai / anthropic（实际 ${JSON.stringify(n.apiFormat)}）`;
    if (n.enabled && !String(n.model || "").trim()) return `${at}.model 不能为空（启用的推理节点必须给模型名）`;
    if (!Number.isInteger(n.maxConcurrency) || n.maxConcurrency < 1 || n.maxConcurrency > 64) return `${at}.maxConcurrency 必须是 1~64 的整数（实际 ${JSON.stringify(n.maxConcurrency)}）`;
    if (!Number.isInteger(n.timeoutMs) || n.timeoutMs < 1000 || n.timeoutMs > 86400000) return `${at}.timeoutMs 必须是 1000~86400000 的整数（实际 ${JSON.stringify(n.timeoutMs)}）`;
    if (!Number.isInteger(n.maxTokens) || n.maxTokens < 1 || n.maxTokens > 262144) return `${at}.maxTokens 必须是 1~262144 的整数（实际 ${JSON.stringify(n.maxTokens)}）`;
    if (!Array.isArray(n.agents) || !n.agents.every((x) => typeof x === "string")) return `${at}.agents 必须是字符串数组（留空＝所有 agent，支持 \`前缀*\`）`;
    if (n.priority !== undefined && !Number.isFinite(Number(n.priority))) return `${at}.priority 必须是数字`;
    if (n.unloadCommand !== undefined && (!Array.isArray(n.unloadCommand) || !n.unloadCommand.every((x) => typeof x === "string" && x.trim()))) {
      return `${at}.unloadCommand 必须是非空字符串数组（可选；本机推理端第一阶段结束后执行）`;
    }
    const unknown = Object.keys(n).filter((k) => !LLM_NODE_FIELDS.includes(k));
    if (unknown.length) return `${at} 有不认识的字段：${unknown.join("、")}（允许：${LLM_NODE_FIELDS.join("、")}）`;
  }
  if (primaries > 1) return "llm.nodes 里 primary=true 最多只能有一个";
  return null;
}

// ───────────────────────── 工具 ─────────────────────────
function getPath(obj, dotted) {
  return dotted.split(".").reduce((acc, key) => (acc && typeof acc === "object" ? acc[key] : undefined), obj);
}
function flattenLeaves(obj, prefix = "") {
  const out = {};
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [key, value] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(out, flattenLeaves(value, p));
      else out[p] = value;
    }
  }
  return out;
}
const clone = (obj) => JSON.parse(JSON.stringify(obj));

// ───────────────────────── 迁移 ─────────────────────────
// 从旧 settings 里取一份**受控**初值（只取 v2 用得上的键；不动旧文件）。
// 返回 { settings, migratedKeys }：migratedKeys = 确实来自旧文件的叶子路径。
function migrateFromOld(old) {
  const migratedKeys = [];
  const take = (newPath, oldPath, fallback) => {
    const value = getPath(old, oldPath);
    if (value !== undefined && value !== null) {
      migratedKeys.push(newPath);
      return clone(value);
    }
    return clone(fallback);
  };
  const settings = {
    llm: {
      baseUrl: take("llm.baseUrl", "llm.baseUrl", "http://127.0.0.1:1234/v1"),
      apiKey: take("llm.apiKey", "llm.apiKey", ""),
      apiFormat: take("llm.apiFormat", "llm.apiFormat", "openai"),
      model: take("llm.model", "llm.model", ""),
      logicModel: take("llm.logicModel", "llm.logicModel", ""),
      temperature: take("llm.temperature", "llm.temperature", 0.7),
      maxTokens: take("llm.maxTokens", "llm.maxTokens", 32768),
      timeoutMs: take("llm.timeoutMs", "llm.timeoutMs", 1800000),
      maxConcurrency: take("llm.maxConcurrency", "llm.maxConcurrency", 4),
      disableThinking: take("llm.disableThinking", "llm.disableThinking", false),
      mainReasoning: take("llm.mainReasoning", "llm.mainReasoning", true),
      logicReasoning: take("llm.logicReasoning", "llm.logicReasoning", true),
      thinkingBudgetTokens: take("llm.thinkingBudgetTokens", "llm.thinkingBudgetTokens", 10000),
      // **备用 LLM 端点**（2026-11-08）：用户第二台本机推理端（3080Ti、单槽、和 ComfyUI 互斥）。
      //   · 只接 `agents` 名单里的 agent（支持 `前缀*`）；
      //   · 忙时不排队：探测到占用/请求失败，这一轮**直接改走主端点**（见 llm.js pickLlmRoute / probeLlmEndpoint）；
      //   · `disableThinking:true`：它是思考模型，思考量约是正文的 2 倍，建模这种产 JSON 的活关掉更快。
      secondary: take("llm.secondary", "llm.secondary", {
        enabled: false,
        baseUrl: "",
        apiKey: "",
        apiFormat: "openai",
        model: "",
        timeoutMs: 600000,
        maxConcurrency: 1,
        // 输出上限跟着**对端上下文**走（2026-11-08：这台从 32k 开到 128k，实际值写在 settings.json = 32768）；
        //   默认 8192 只是"任何小端点都不会超窗"的保守值。
        maxTokens: 8192,
        // **思考跟随主端点**（用户 2026-11-08：不要特意关）：主端点怎么判（mainReasoning / noThinkingAgents）它就怎么来。
        disableThinking: false,
        fallbackToMain: true,
        // 2026-11-08 用户已给它装上视觉（/health: images=true）→ 带图的建模/走位/质检可以发过来；
        //   上下文也已开到 128k（/health: max_context=131072），实测 prefill ≈ 800–1000 t/s、出字 ≈ 44 t/s。
        supportsImages: true,
        // 给"其实用不到那张图"的步骤（如走位 blocking）开的口子：去掉图再发给备用端点。
        dropImages: false,
        // **动态分流**（用户 2026-11-08：「comfyui 没在跑、llm 任务也比较重的时候，就把一些任务分过来」）：
        //   名单里的 agent 平时走主端点；只有当"主端点已经压满"且"备用端点空闲（/slots 无占用）"时才临时改道。
        //   备用端点**一次只跑一个**（不排队、不并发）——那台没有热缓存余量，用户要求只跑单一连续任务。
        dynamic: {
          enabled: true,
          minMainActive: 0,     // 0＝只要备用端点空闲就分流（不等主端点压满）
          agents: [],           // 支持 `*`＝所有 agent
          exclude: ["conductor", "summarize"],  // 这些永远留在主端点（串整条线的"脑子"）
        },
        agents: [],
      }),
      // 额外推理端（用户 2026-11-12）：默认空数组；元素形状见 SCHEMA 注释。
      extra: take("llm.extra", "llm.extra", []),
    },
    imageComfyui: {
      // 旧仓库里出图地址优先 imageComfyui，回退 comfyui
      baseUrl: take("imageComfyui.baseUrl", "imageComfyui.baseUrl", getPath(old, "comfyui.baseUrl") || "http://127.0.0.1:8188"),
    },
    image: clone(NEW_DEFAULTS.image),
    comfyui: { baseUrl: take("comfyui.baseUrl", "comfyui.baseUrl", "http://127.0.0.1:8188") },
    generation: {
      defaultDuration: take("generation.defaultDuration", "generation.defaultDuration", 15),
      aspectRatio: take("generation.aspectRatio", "generation.aspectRatio", "16:9 (Widescreen)"),
      // 旧仓库的 draftMegapixels/finalMegapixels（单值 MP）→ v2 用「倍率」表达（默认值同模板原值）
      draft: { megapixels: clone(NEW_DEFAULTS.generation.draft.megapixels), width: 832, height: 480, steps: clone(NEW_DEFAULTS.generation.draft.steps), timeoutMinutes: clone(NEW_DEFAULTS.generation.draft.timeoutMinutes), useMotionContext: false },
      final: { megapixels: clone(NEW_DEFAULTS.generation.final.megapixels), width: 1024, height: 576, steps: clone(NEW_DEFAULTS.generation.final.steps), useLatentUpscale: clone(NEW_DEFAULTS.generation.final.useLatentUpscale), useSecondPass: clone(NEW_DEFAULTS.generation.final.useSecondPass), latentUpscale: clone(NEW_DEFAULTS.generation.final.latentUpscale), denoise: clone(NEW_DEFAULTS.generation.final.denoise), timeoutMinutes: clone(NEW_DEFAULTS.generation.final.timeoutMinutes), useMotionContext: false },
      renderPlan: clone(NEW_DEFAULTS.generation.renderPlan), // v2 新增
      fps: clone(NEW_DEFAULTS.generation.fps), // v2 新增
      transitions: clone(NEW_DEFAULTS.generation.transitions), // v2 新增
      queueTimeoutMinutes: clone(NEW_DEFAULTS.generation.queueTimeoutMinutes), // v2 新增（排队等待独立上限）
    },
    // 出片调度开关（2026-11-16）：同一台机器 GPU 只有一块，**LLM 推理与出片只能二选一**——
    //   默认阻塞（allowRenderWhileLlmBusy=false）：同机 LLM 在推理时这台不接出片，等它跑完再交接；
    //   提示词落盘后也不设静默窗。要放开同机共存才显式设 true。
    // blenderSameHost（2026-12-03）：ComfyUI 与 Blender 是否同一台主机——true 才互斥（默认，保持原行为）。
    compute: { allowRenderWhileLlmBusy: false, draftSilentWindowMs: 0, blenderSameHost: true }, // 下面按地址生成默认节点
    // **对外访问安全**（开源版最小鉴权）：apiToken 留空＝不校验（默认，兼容本机/内网）；
    //   设置后，所有**写接口**都必须带 `Authorization: Bearer <apiToken>`（本机回环豁免）。
    //   host 留空＝沿用环境变量/0.0.0.0；可显式收窄成 127.0.0.1。
    security: take("security", "security", { apiToken: "", host: "" }),
    other: clone(NEW_DEFAULTS.other),
    // **外部通知**（2026-11-08 用户定：总控要人处理的事推到 QQ 机器人）：
    //   只推三种"真的要人动手"的事件；进度类 `say` 不推。发失败只记日志、不影响任务。
    notify: take("notify", "notify", {
      enabled: false,
      provider: "qqbot",                 // qqbot（QQ 开放平台官方机器人） / webhook（任意 JSON 地址）
      events: ["awaiting-answer", "gate", "crashed"],
      appId: "",
      clientSecret: "",
      targetType: "c2c",                 // c2c＝私聊（要 targetOpenid 是你的 openid） / group＝群
      targetOpenid: "",
      webhookUrl: "",
      apiBase: "",
      dedupeMs: 120000,
      minIntervalMs: 1500,
      // 让机器人在 QQ 里**常驻在线**（挂网关长连接）。关掉就是"只发消息、显示离线"。
      stayOnline: true,
      // 确认卡附带的图/片（2026-11-08）：最多几张、单个文件最大多少字节（超了只发文字）。
      maxAttachments: 3,
      maxAttachmentBytes: 12582912,
      // QQ 消息能推进任务到什么程度（开源版安全收口）：
      //   full＝落指令并立刻续跑/叫醒（作者原有行为）；confirm＝只落指令，等下一轮自然带上；
      //   readonly＝只回执，不落指令、不推进任务。
      qqPermission: "full",
    }),
    ui: clone(NEW_DEFAULTS.ui), // v2 新增：客户端界面行为（对话窗轮询间隔）
    update: clone(NEW_DEFAULTS.update), // v2 新增：在线升级（自动检查开关）
    // 各 agent 上下文/压缩（按角色）：v2 新增项 → 直接用新默认值。
    // （旧的单值 agent.compressAtChars 已被"按角色"口径取代；已存在的 v2 设置由 upgradeSettings 一次性转换。）
    agent: {
      context: { ...AGENT_CONTEXT_DEFAULTS.context, byAgent: {} },
      compressAt: { ...AGENT_CONTEXT_DEFAULTS.compressAt, byAgent: {} },
      conductor: { ...AGENT_CONDUCTOR_DEFAULTS }, // v2 新增：总控无进展熔断(stallTurns) + 可选轮数上限(maxTurns)
      toolRounds: AGENT_TOOL_ROUNDS_DEFAULT, // v0.9.0 新增：子 agent 工具调用轮数上限
      trimFacts: AGENT_TRIM_FACTS_DEFAULT, // v0.9.2 新增：当轮事实超上限时允许降级为「摘要+路径」
    },
  };
  settings.compute.nodes = defaultComputeNodes(settings);
  return { settings, migratedKeys };
}

// ───────────────────────── 校验（结构 + 范围）─────────────────────────
function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}
const str = (label, { allowEmpty = true } = {}) => (v) => {
  if (typeof v !== "string") return `${label}必须是字符串（实际 ${typeName(v)}）`;
  if (!allowEmpty && !v.trim()) return `${label}不能为空`;
  return null;
};
const urlStr = (label) => (v) => {
  if (typeof v !== "string") return `${label}必须是字符串（实际 ${typeName(v)}）`;
  if (!/^https?:\/\//i.test(v.trim())) return `${label}必须是以 http:// 或 https:// 开头的地址（实际「${v}」）`;
  return null;
};
const bool = (label) => (v) => (typeof v === "boolean" ? null : `${label}必须是 true/false（实际 ${typeName(v)}）`);
const numOf = (label, min, max) => (v) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return `${label}必须是数字（实际 ${typeName(v)}）`;
  if (v < min || v > max) return `${label}必须在 ${min}~${max} 之间（实际 ${v}）`;
  return null;
};
const intOf = (label, min, max, step) => (v) => {
  if (!Number.isInteger(v)) return `${label}必须是整数（实际 ${JSON.stringify(v)}）`;
  if (v < min || v > max) return `${label}必须在 ${min}~${max} 之间（实际 ${v}）`;
  if (step && v % step !== 0) return `${label}必须是 ${step} 的倍数（实际 ${v}）`;
  return null;
};
const nullableIntOf = (label, min, max) => (v) => {
  if (v === null) return null;
  if (!Number.isInteger(v)) return `${label}必须是 null（=随机）或整数（实际 ${JSON.stringify(v)}）`;
  if (v < min || v > max) return `${label}必须在 ${min}~${max}（实际 ${v}）`;
  return null;
};
const enumOf = (label, list) => (v) => (list.includes(v) ? null : `${label}只能是 ${list.join(" / ")} 之一（实际 ${JSON.stringify(v)}）`);

// 倍率校验（与模板 ResolutionSelector 的 megapixels 范围对齐：0.1~16）。
const megapixelsOf = (label) => numOf(`${label}倍率(MP)`, 0.1, 16);
const sizeSchema = (label) => ({ width: intOf(`${label}宽`, 64, 8192, 8), height: intOf(`${label}高`, 64, 8192, 8), megapixels: megapixelsOf(label) });
// 出片一档（草稿 / 正片）：倍率(MP) ＋ 采样步数；宽高保留为「比例锚/像素覆盖」（可选，旧键兼容）。
// withRefine=true（正片档）额外带两个启停开关（潜空间放大 / 精修二次采样）＋ 放大倍率＋二次采样 denoise。
const tierSchema = (label, { withRefine = false } = {}) => {
  const base = { width: intOf(`${label}宽`, 64, 8192, 8), height: intOf(`${label}高`, 64, 8192, 8), megapixels: megapixelsOf(label), steps: intOf(`${label}步数`, 1, 200), timeoutMinutes: intOf(`${label}生成超时(分钟)`, 1, 1440) };
  if (!withRefine) return base;
  return {
    ...base,
    useLatentUpscale: bool(`${label}潜空间放大开关`),
    useSecondPass: bool(`${label}精修二次采样开关`),
    latentUpscale: numOf(`${label}潜空间放大倍率`, 1, 4),
    denoise: numOf(`${label}二次采样 denoise`, 0.01, 1),
  };
};

// 允许写入的设置树（叶子 = 校验函数）。只列可写的键；未知键一律拒绝并说清。
const SCHEMA = {
  llm: {
    baseUrl: urlStr("llm.baseUrl"),
    apiKey: str("llm.apiKey"),
    apiFormat: enumOf("llm.apiFormat", ["openai", "anthropic", ""]),
    model: str("llm.model", { allowEmpty: false }),
    logicModel: str("llm.logicModel"),
    temperature: numOf("llm.temperature", 0, 2),
    maxTokens: intOf("llm.maxTokens", 1, 262144),
    timeoutMs: intOf("llm.timeoutMs", 1000, 86400000),
    maxConcurrency: intOf("llm.maxConcurrency", 1, 64),
    disableThinking: bool("llm.disableThinking"),
    // 思考黑名单（用户 2026-10-27）：只放"纯机械"的 agent（支持 `前缀*`）。其余默认**开思考**。
    //   默认只有会话压缩；不要拿它当提速开关（MoE 不开思考会明显变傻）。
    noThinkingAgents: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
      ? ""
      : "llm.noThinkingAgents 必须是字符串数组（不需要思考的 agent，支持 `前缀*`，如 summarize）"),
    // 思考白名单（可选，非空时才生效）：只有名单里的 agent 开思考，支持 `前缀*`。
    thinkingAgents: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
      ? ""
      : "llm.thinkingAgents 必须是字符串数组（要开思考的 agent 白名单，支持 `前缀*`，如 previs:shots*）"),
    mainReasoning: bool("llm.mainReasoning"),
    logicReasoning: bool("llm.logicReasoning"),
    thinkingBudgetTokens: intOf("llm.thinkingBudgetTokens", 256, 200000),
    // **推理节点列表**（2026-12-03 统一口径）：可无限增删，每项见 sanitizeLlmNode/LLM_NODE_FIELDS。
    // 旧口径 llm.baseUrl/model + secondary + extra 仍在下面兼容校验（迁移后不再参与路由）。
    nodes: validateLlmNodes,
    // 备用端点（2026-11-08）：单槽本地推理端，只接名单里的 agent；忙时不排队、直接走主端点。
    secondary: {
      enabled: bool("llm.secondary.enabled"),
      baseUrl: (v) => (typeof v === "string" && (!v.trim() || /^https?:\/\//i.test(v.trim()))
        ? ""
        : "llm.secondary.baseUrl 必须留空或以 http:// / https:// 开头"),
      apiKey: str("llm.secondary.apiKey"),
      apiFormat: enumOf("llm.secondary.apiFormat", ["openai", "anthropic", ""]),
      model: str("llm.secondary.model"),
      timeoutMs: intOf("llm.secondary.timeoutMs", 1000, 86400000),
      maxTokens: intOf("llm.secondary.maxTokens", 256, 262144),
      maxConcurrency: intOf("llm.secondary.maxConcurrency", 1, 8),
      disableThinking: bool("llm.secondary.disableThinking"),
      fallbackToMain: bool("llm.secondary.fallbackToMain"),
      supportsImages: bool("llm.secondary.supportsImages"),
      dropImages: bool("llm.secondary.dropImages"),
      dynamic: {
        enabled: bool("llm.secondary.dynamic.enabled"),
        minMainActive: intOf("llm.secondary.dynamic.minMainActive", 0, 64),
        agents: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
          ? ""
          : "llm.secondary.dynamic.agents 必须是字符串数组（允许按负载动态分流的 agent，支持 `前缀*` / `*`）"),
        exclude: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
          ? ""
          : "llm.secondary.dynamic.exclude 必须是字符串数组（永远不分流的 agent，支持 `前缀*`）"),
      },
      agents: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
        ? ""
        : "llm.secondary.agents 必须是字符串数组（交给备用端点的 agent，支持 `前缀*`，如 previs:space*）"),
    },
    // **额外推理端**（用户 2026-11-12：本机 Strata 和 3080 一起用；第 1 段草稿出来后全部停用）：
    //   数组元素形状 { name, enabled, baseUrl, apiKey, apiFormat, model, timeoutMs, maxTokens,
    //                maxConcurrency, supportsImages, dropImages, agents }。
    //   这里只校验"是数组"；单个端点的字段由路由处按缺省值兜底（坏配置不会让整份 settings 落不了盘）。
    extra: (v) => (Array.isArray(v) ? "" : "llm.extra 必须是数组（额外推理端列表）"),
  },
  imageComfyui: { baseUrl: urlStr("imageComfyui.baseUrl") },
  image: {
    upscale: bool("image.upscale"),
    steps: intOf("image.steps", 1, 200),
    sizes: { character: sizeSchema("角色定妆图"), scene: sizeSchema("场景底图"), prop: sizeSchema("道具单品图") },
  },
  comfyui: { baseUrl: urlStr("comfyui.baseUrl") },
  // 外部通知（2026-11-08）：只推"要人动手"的事件；发失败不影响任务。
  notify: {
    enabled: bool("notify.enabled"),
    provider: enumOf("notify.provider", ["qqbot", "webhook"]),
    events: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())
      ? ""
      : "notify.events 必须是字符串数组（awaiting-answer / gate / crashed / stopped）"),
    appId: str("notify.appId"),
    clientSecret: str("notify.clientSecret"),
    targetType: enumOf("notify.targetType", ["c2c", "group"]),
    targetOpenid: str("notify.targetOpenid"),
    webhookUrl: (v) => (typeof v === "string" && (!v.trim() || /^https?:\/\//i.test(v.trim()))
      ? ""
      : "notify.webhookUrl 必须留空或以 http:// / https:// 开头"),
    apiBase: (v) => (typeof v === "string" && (!v.trim() || /^https?:\/\//i.test(v.trim()))
      ? ""
      : "notify.apiBase 必须留空或以 http:// / https:// 开头"),
    dedupeMs: intOf("notify.dedupeMs", 0, 86400000),
    minIntervalMs: intOf("notify.minIntervalMs", 0, 60000),
    stayOnline: bool("notify.stayOnline"),
    maxAttachments: intOf("notify.maxAttachments", 0, 9),
    maxAttachmentBytes: intOf("notify.maxAttachmentBytes", 1048576, 20971520),
    // QQ 入站消息的权限：full＝落指令并推进；confirm＝只落指令；readonly＝只回执、不推进。
    qqPermission: enumOf("notify.qqPermission", ["full", "confirm", "readonly"]),
  },
  generation: {
    defaultDuration: numOf("generation.defaultDuration", 1, 60),
    aspectRatio: enumOf("generation.aspectRatio", ASPECT_RATIOS),
    draft: { ...tierSchema("草稿分辨率"), useMotionContext: bool("generation.draft.useMotionContext") },
    final: { ...tierSchema("正片分辨率", { withRefine: true }), useMotionContext: bool("generation.final.useMotionContext") },
    renderPlan: enumOf("generation.renderPlan", RENDER_PLANS),
    transitions: bool("generation.transitions"),
    fps: intOf("generation.fps", 1, 120),
    queueTimeoutMinutes: intOf("generation.queueTimeoutMinutes", 1, 1440),
    // 工作流模板名与模板目录（2026-12-03 开源化）：留空＝沿用项目自带；自定义时只换文件名/目录，不改构建器。
    templatesDir: str("generation.templatesDir"),
    templates: {
      draft: str("generation.templates.draft", { allowEmpty: false }),
      final: str("generation.templates.final", { allowEmpty: false }),
      combat: str("generation.templates.combat", { allowEmpty: false }),
    },
  },
  // 首次设置向导状态
  setup: {
    done: bool("setup.done"),
    mode: enumOf("setup.mode", ["single", "multi"]),
  },
  // 本机 Strata 推理端（可选）
  strata: {
    enabled: bool("strata.enabled"),
    pythonPath: str("strata.pythonPath"),
    launcherPath: str("strata.launcherPath"),
    modelPath: str("strata.modelPath"),
    dataDir: str("strata.dataDir"),
    profilePath: str("strata.profilePath"),
    engineLogPath: str("strata.engineLogPath"),
    serviceLogPath: str("strata.serviceLogPath"),
    port: intOf("strata.port", 1, 65535),
    access: enumOf("strata.access", ["local", "lan", "cloudflare", "tailscale"]),
    apiKey: str("strata.apiKey"),
    idleMinutes: intOf("strata.idleMinutes", 1, 1440),
    idleUnloadSeconds: intOf("strata.idleUnloadSeconds", 0, 86400),
    prefill: str("strata.prefill"),
    vramReserveMib: intOf("strata.vramReserveMib", 0, 262144),
    comfyUrl: (v) => (typeof v === "string" && (!v.trim() || /^https?:\/\//i.test(v.trim()))
      ? ""
      : "strata.comfyUrl 必须留空或以 http:// / https:// 开头"),
  },
  compute: {
    nodes: validateComputeNodes,
    // 同机 LLM 在推理时**是否仍允许派片**：默认 false ＝ 阻塞（等推理跑完再派，不打断推理）。
    allowRenderWhileLlmBusy: bool("compute.allowRenderWhileLlmBusy"),
    // 旧键（兼容读/旧客户端仍可写）：true＝阻塞、false＝允许同机共存；新键存在时以新键为准。
    blockNodeWhileLlmBusy: bool("compute.blockNodeWhileLlmBusy"),
    // 提示词落盘后的静默窗（毫秒；0＝不等待，默认）。
    draftSilentWindowMs: intOf("compute.draftSilentWindowMs", 0, 3600000),
    // ComfyUI 与 Blender 是否同一台主机：true＝互斥（等对方跑完）；false＝各跑各的（不同机器/多卡）。
    blenderSameHost: bool("compute.blenderSameHost"),
  },
  security: {
    apiToken: str("security.apiToken"),
    host: enumOf("security.host", ["", "0.0.0.0", "127.0.0.1"]),
  },
  other: {
    seed: nullableIntOf("other.seed", 0, Number.MAX_SAFE_INTEGER),
    logLevel: enumOf("other.logLevel", ["debug", "info", "warn", "error"]),
  },
  // 客户端界面行为（v0.9.7）：对话窗轮询基准间隔（秒）。1~600 之间。
  ui: { intervenePollSeconds: intOf("ui.intervenePollSeconds", 1, 600) },
  update: { autoCheck: bool("update.autoCheck") },
  // 「分步确认」闸门（用户 2026-10-10）：要人确认的工序名列表（非空字符串数组）。
  gates: {
    require: (v) => (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim())
      ? ""
      : "gates.require 必须是**非空字符串数组**（要人确认的工序名，如 positions / video / scene_image / storyboard_image / previs）"),
    // 夜间全自动测试：打开＝自检/质检已过的确认卡**当场自动通过**，不停人等（见 gates.js:autoApproveEnabled）。
    autoApprove: bool("gates.autoApprove"),
  },
  // 3D 预演（用户 2026-10-10）：开关 + provider + 强模型接口（独立一份配置）。
  previs: {
    enabled: bool("previs.enabled"),
    provider: enumOf("previs.provider", ["off", "external", "blender-local"]),
    blenderPath: str("previs.blenderPath"),
    requireVideoForVideo: bool("previs.requireVideoForVideo"),
    renderConcurrency: intOf("previs.renderConcurrency", 1, 8),
    // 2026-11-16：镜头表必须带每镜 cast（缺了报错）；false 只用于兼容旧任务（回退旧口径 + 写日志）。
    requireCast: bool("previs.requireCast"),
    // 2026-11-16：走位几何校验（藏身锚点/瞬移/跨场转移/终点出口）。“fail”＝有问题直接失败（默认）；“warn”＝只记录。
    blockingCheck: enumOf("previs.blockingCheck", ["fail", "warn"]),
    external: {
      baseUrl: urlStr("previs.external.baseUrl"),
      model: str("previs.external.model"),
      apiKey: str("previs.external.apiKey"),
    },
  },
  // 各 agent 上下文/压缩（按角色 + 可 byAgent 覆盖）；结构子树在 agentContext.js（唯一一份），单位＝字符近似。
  agent: buildAgentSchema(intOf, bool),
  // 段循环（用户 2026-10-23）：一次最多收几段（1＝只取当前用的那一段）。
  segment: { maxNewPerCall: intOf("segment.maxNewPerCall", 1, 10) },
};

// 校验一个 **部分** 设置对象（可只给要改的键）。返回 { ok, errors:[{path,message}] }。
export function validateSettings(patch) {
  const errors = [];
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: [{ path: "(根)", message: `请求体必须是 JSON 对象（实际 ${typeName(patch)}）` }] };
  }
  const walk = (schema, value, prefix) => {
    for (const [key, sub] of Object.entries(value ?? {})) {
      const here = prefix ? `${prefix}.${key}` : key;
      const node = schema[key];
      if (!node) { errors.push({ path: here, message: `不认识的设置项：${here}` }); continue; }
      const isLeaf = typeof node === "function";
      if (isLeaf) {
        const message = node(sub);
        if (message) errors.push({ path: here, message });
      } else if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
        errors.push({ path: here, message: `${here} 必须是一个分组对象（实际 ${typeName(sub)}）` });
      } else {
        walk(node, sub, here);
      }
    }
  };
  walk(SCHEMA, patch, "");
  return { ok: errors.length === 0, errors };
}

// 深合并：只覆盖 patch 里出现的键；不改动其它人。
function deepMerge(base, patch) {
  const out = clone(base);
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) out[key] = deepMerge(out[key] || {}, value);
    else out[key] = clone(value);
  }
  return out;
}

// ───────────────────────── 读 / 写 ─────────────────────────
let cached = null;

// 写入护栏：只许写**当前那个设置文件**（防手滑/防路径穿越），且（未显式覆盖时）必须落在 v2 目录内。
// 例外＝测试隔离：`V2_SETTINGS_FILE` 被显式指到临时工作区（见 test/_fixture.mjs 的复制副本做法）——
// 那种情况它本来就在 v2 之外，属**刻意**隔离，不拦；否则仍要求落在 v2 目录内。
function assertInsideV2(file) {
  const resolved = path.resolve(file);
  if (resolved !== path.resolve(V2_SETTINGS_FILE)) {
    throw new Error(`拒绝写入非当前设置文件的路径：${resolved}`);
  }
  const overridden = Boolean(process.env.V2_SETTINGS_FILE);
  if (!overridden && !resolved.startsWith(V2_ROOT + path.sep)) {
    throw new Error(`拒绝写入 v2 目录之外的路径：${resolved}`);
  }
  return resolved;
}

async function writeSettingsFile(data) {
  const file = assertInsideV2(V2_SETTINGS_FILE);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
  return file;
}

// 首次运行迁移：只读旧文件一次，写 v2 自己的初值（旧文件绝不改写）。
async function ensureSettingsFile() {
  try {
    await fs.access(V2_SETTINGS_FILE);
    return { created: false, migratedFrom: "" };
  } catch {
    // 不存在 → 迁移
  }
  let old = null;
  let migratedFrom = "";
  try {
    old = JSON.parse(await fs.readFile(OLD_SETTINGS_FILE, "utf8"));
    migratedFrom = OLD_SETTINGS_FILE;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // 旧文件存在但读不动：如实记录，仍用默认值建 v2 设置（不因为旧文件坏就起不来）
      migratedFrom = "";
    }
  }
  const { settings, migratedKeys } = migrateFromOld(old);
  // 全新安装（没有旧配置）→ setup.done=false，客户端首启弹快速设置；从旧文件迁移的视为已设置（不打扰）。
  settings.setup = { done: Boolean(migratedFrom), mode: "single" };
  const data = {
    ...settings,
    _meta: {
      migratedAt: new Date().toISOString(),
      migratedFrom,
      migratedKeys: migratedFrom ? migratedKeys : [],
      editedKeys: [],
    },
  };
  await writeSettingsFile(data);
  return { created: true, migratedFrom };
}

// —— 口径升级（幂等）：旧 settings 里的 width/height 迁移成「倍率」，实际像素保持不变 ——
// 规则：MP = 宽×高/1e6，四舍五入到 2 位；已有 megapixels 的条目不动。
// 旧键 width/height **保留**（作为「比例锚」：由倍率换算像素时按它定比例；同时兼作像素覆盖回退），
// 但界面默认**不再展示**这两个键（改展示倍率 + ≈像素）。
export function upgradeSettings(data) {
  const added = [];
  const addMp = (obj, path) => {
    if (!obj || typeof obj !== "object") return;
    if (obj.megapixels !== undefined && obj.megapixels !== null) return;
    const w = Number(obj.width);
    const h = Number(obj.height);
    if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return;
    obj.megapixels = Number(((w * h) / 1e6).toFixed(2));
    added.push(`${path}.megapixels`);
  };
  const sizes = data?.image?.sizes || {};
  for (const key of Object.keys(sizes)) addMp(sizes[key], `image.sizes.${key}`);
  addMp(data?.generation?.draft, "generation.draft");
  addMp(data?.generation?.final, "generation.final");
  // v0.8.1 新增：出片两档**生成**超时（draft 40 / final 240）+ **排队等待**超时（240）——缺键补默认，幂等。
  const gen = data?.generation;
  if (gen && typeof gen === "object") {
    if (gen.queueTimeoutMinutes === undefined) {
      gen.queueTimeoutMinutes = DEFAULT_QUEUE_TIMEOUT_MINUTES;
      added.push("generation.queueTimeoutMinutes");
    }
    for (const [key, def] of [["draft", TIER_DEFAULTS.draft.timeoutMinutes], ["final", TIER_DEFAULTS.final.timeoutMinutes]]) {
      const t = gen[key];
      if (t && typeof t === "object" && t.timeoutMinutes === undefined) {
        t.timeoutMinutes = def;
        added.push(`generation.${key}.timeoutMinutes`);
      }
    }
    // 2026-12-04：草稿/正片「潜空间接续」开关（缺键补 false，幂等）。
    //   草稿默认**关闭**：草稿要独立验证提示词，不能被上一段运动带偏。
    if (gen.draft && typeof gen.draft === "object" && gen.draft.useMotionContext === undefined) {
      gen.draft.useMotionContext = false;
      added.push("generation.draft.useMotionContext");
    }
    if (gen.final && typeof gen.final === "object" && gen.final.useMotionContext === undefined) {
      gen.final.useMotionContext = false;
      added.push("generation.final.useMotionContext");
    }
  }
  // v2 新增项：在线升级「自动检查」（旧 settings 缺该键 → 补默认 true，幂等）。
  if (!data.update || typeof data.update !== "object" || Array.isArray(data.update)) {
    data.update = { autoCheck: true };
    added.push("update.autoCheck");
  } else if (data.update.autoCheck === undefined) {
    data.update.autoCheck = true;
    added.push("update.autoCheck");
  }
  // 2026-10-23：段循环的**循环大小**（一次最多收几段；默认 1＝只取当前要用的那一段）。缺键补默认，幂等。
  if (!data.segment || typeof data.segment !== "object" || Array.isArray(data.segment)) {
    data.segment = { maxNewPerCall: 1 };
    added.push("segment.maxNewPerCall");
  } else if (data.segment.maxNewPerCall === undefined) {
    data.segment.maxNewPerCall = 1;
    added.push("segment.maxNewPerCall");
  }
  // v2 新增项：各 agent 上下文/压缩（按角色）。旧的单值 agent.compressAtChars 已废弃 → 转换后删掉（只留一份实现）。
  if (!data.agent || typeof data.agent !== "object" || Array.isArray(data.agent)) data.agent = {};
  const ag = data.agent;
  if (!ag.context || typeof ag.context !== "object" || Array.isArray(ag.context)) {
    ag.context = { ...AGENT_CONTEXT_DEFAULTS.context, byAgent: {} };
    added.push("agent.context");
  }
  if (!ag.compressAt || typeof ag.compressAt !== "object" || Array.isArray(ag.compressAt)) {
    ag.compressAt = { ...AGENT_CONTEXT_DEFAULTS.compressAt, byAgent: {} };
    added.push("agent.compressAt");
  }
  if (ag.compressAtChars !== undefined) {
    // 旧单值：口径已被"按角色"取代（子 agent 50000 / 导演 100000，见 AGENT_CONTEXT_DEFAULTS）——历史值不再保留，避免两份口径。
    delete ag.compressAtChars;
    added.push("agent.compressAtChars(已废弃，改为 agent.compressAt.default/conductor)");
  }
  // v0.8.3：无进展熔断(stallTurns 默认 6) + 可选轮数上限(maxTurns 默认 0＝不限制)。缺键补默认，幂等。
  // 2026-10-10：stallTurns 的**判据**改成"连续没有做成事"（不是"没写新文件"），并允许 **0＝关闭熔断**（见 lib/conductor.js）。
  // v0.8.1 写下的程序默认 40（未记进 _meta.editedKeys）一次性纠正为 0；用户真改过的（editedKeys 里有）保留不动。
  if (!ag.conductor || typeof ag.conductor !== "object" || Array.isArray(ag.conductor)) {
    ag.conductor = { ...AGENT_CONDUCTOR_DEFAULTS };
    added.push("agent.conductor");
  } else {
    const edited = new Set(Array.isArray(data?._meta?.editedKeys) ? data._meta.editedKeys : []);
    for (const [key, def] of [["stallTurns", AGENT_CONDUCTOR_DEFAULTS.stallTurns], ["maxTurns", AGENT_CONDUCTOR_DEFAULTS.maxTurns]]) {
      if (ag.conductor[key] === undefined) { ag.conductor[key] = def; added.push(`agent.conductor.${key}`); }
    }
    if (ag.conductor.maxTurns === 40 && !edited.has("agent.conductor.maxTurns")) {
      ag.conductor.maxTurns = 0;
      added.push("agent.conductor.maxTurns(40→0：v0.8.1 的 40 是程序默认，v0.8.3 纠正为不限制)");
    }
  }
  // v0.9.0：子 agent 工具调用轮数上限（缺键补默认 16，幂等）。子 agent 有权限读写自己任务目录内的文件，此上限必须有。
  if (ag.toolRounds === undefined) {
    ag.toolRounds = AGENT_TOOL_ROUNDS_DEFAULT;
    added.push("agent.toolRounds");
  }
  // v0.9.2：当轮事实预算降级开关（缺键补默认 true，幂等）。
  if (ag.trimFacts === undefined) {
    ag.trimFacts = AGENT_TRIM_FACTS_DEFAULT;
    added.push("agent.trimFacts");
  }
  // v0.9.7：客户端界面行为——对话窗轮询基准间隔（秒；缺键补默认 4，幂等）。
  if (!data.ui || typeof data.ui !== "object" || Array.isArray(data.ui)) {
    data.ui = { ...NEW_DEFAULTS.ui };
    added.push("ui");
  } else if (data.ui.intervenePollSeconds === undefined) {
    data.ui.intervenePollSeconds = NEW_DEFAULTS.ui.intervenePollSeconds;
    added.push("ui.intervenePollSeconds");
  }
  // 2026-11-16：出片调度开关（缺键补默认；幂等）——
  //   allowRenderWhileLlmBusy（默认 false）＝同机 LLM 在推理时**不**派片（等它跑完再交接，不打断推理）；
  //   draftSilentWindowMs（默认 0）＝提示词落盘后不等待。
  //   旧键 blockNodeWhileLlmBusy 迁移：只有"用户显式改过且写成 false"才保留为放开（allow=true），
  //   程序默认写的 false（上一轮误改）一律回到默认阻塞；迁移完删掉旧键，口径只剩新键。
  if (!data.compute || typeof data.compute !== "object" || Array.isArray(data.compute)) {
    data.compute = { allowRenderWhileLlmBusy: false, draftSilentWindowMs: 0 };
    added.push("compute");
  } else {
    if (data.compute.allowRenderWhileLlmBusy === undefined) {
      const edited = new Set(Array.isArray(data?._meta?.editedKeys) ? data._meta.editedKeys : []);
      data.compute.allowRenderWhileLlmBusy = edited.has("compute.blockNodeWhileLlmBusy") && data.compute.blockNodeWhileLlmBusy === false;
      added.push("compute.allowRenderWhileLlmBusy");
    }
    if (data.compute.blockNodeWhileLlmBusy !== undefined) {
      delete data.compute.blockNodeWhileLlmBusy;
      added.push("compute.blockNodeWhileLlmBusy(已废弃，改为 compute.allowRenderWhileLlmBusy)");
    }
    if (data.compute.draftSilentWindowMs === undefined) { data.compute.draftSilentWindowMs = 0; added.push("compute.draftSilentWindowMs"); }
    // 2026-12-03：ComfyUI ↔ Blender 同机互斥开关（缺键补 true，幂等）。
    if (data.compute.blenderSameHost === undefined) { data.compute.blenderSameHost = true; added.push("compute.blenderSameHost"); }
  }
  // 2026-12-03：对外访问安全（缺键补默认；幂等）。
  if (!data.security || typeof data.security !== "object" || Array.isArray(data.security)) {
    data.security = { apiToken: "", host: "" };
    added.push("security");
  } else {
    if (data.security.apiToken === undefined) { data.security.apiToken = ""; added.push("security.apiToken"); }
    if (data.security.host === undefined) { data.security.host = ""; added.push("security.host"); }
  }
  // 2026-12-03：工作流模板名/目录（缺键补默认；用户换模板只改文件名，不改代码）。
  if (data.generation && typeof data.generation === "object" && !Array.isArray(data.generation)) {
    const gen = data.generation;
    if (gen.templatesDir === undefined) { gen.templatesDir = ""; added.push("generation.templatesDir"); }
    if (!gen.templates || typeof gen.templates !== "object" || Array.isArray(gen.templates)) {
      gen.templates = { ...NEW_DEFAULTS.generation.templates };
      added.push("generation.templates");
    } else {
      for (const [key, def] of Object.entries(NEW_DEFAULTS.generation.templates)) {
        if (gen.templates[key] === undefined) { gen.templates[key] = def; added.push(`generation.templates.${key}`); }
      }
    }
  }
  // 2026-12-03：QQ 入站消息权限（缺键补 full，保持作者原行为；开源部署可改 confirm/readonly）。
  if (data.notify && typeof data.notify === "object" && !Array.isArray(data.notify) && data.notify.qqPermission === undefined) {
    data.notify.qqPermission = "full";
    added.push("notify.qqPermission");
  }
  // 2026-12-03：首次设置向导状态（老配置缺键 → done=true，不打扰；新建的 settings 由 ensureSettingsFile 写成 false）。
  if (!data.setup || typeof data.setup !== "object" || Array.isArray(data.setup)) {
    data.setup = { done: true, mode: "single" };
    added.push("setup");
  } else {
    if (data.setup.done === undefined) { data.setup.done = true; added.push("setup.done"); }
    if (data.setup.mode === undefined) { data.setup.mode = "single"; added.push("setup.mode"); }
  }
  // 2026-12-03：本机 Strata 路径全部可配（开源化）。
  //   旧版本把这些路径写死在代码里；这里只在**本机确实存在旧路径**时自动填一次（作者现有机器平滑升级），
  //   新机器保持空值/关闭，由首次设置向导填写。用户改过的值一律不动。
  if (!data.strata || typeof data.strata !== "object" || Array.isArray(data.strata)) {
    data.strata = { ...NEW_DEFAULTS.strata };
    added.push("strata");
  } else {
    for (const [key, def] of Object.entries(NEW_DEFAULTS.strata)) {
      if (data.strata[key] === undefined) { data.strata[key] = (def && typeof def === "object") ? { ...def } : def; added.push(`strata.${key}`); }
    }
  }
  {
    const edited = new Set(Array.isArray(data?._meta?.editedKeys) ? data._meta.editedKeys : []);
    const legacy = [
      ["pythonPath", "F:\\Python\\python.exe"],
      ["launcherPath", "F:\\strata\\Strata\\strata.py"],
      ["modelPath", "F:\\strata-data\\models\\swift15-abliterated-iq3_xxs"],
      ["dataDir", "F:\\strata-data"],
      ["profilePath", "C:\\Users\\selin\\AppData\\Local\\Strata\\launch\\iq3_xxs-128k.json"],
      ["engineLogPath", "C:\\Users\\selin\\AppData\\Local\\Strata\\launch\\iq3_xxs-128k.engine.log"],
      ["serviceLogPath", "F:\\t2m\\strata-service.log"],
    ];
    let detected = false;
    for (const [key, legacyPath] of legacy) {
      if (edited.has(`strata.${key}`)) continue; // 用户显式改过（哪怕清空）就不再自动探测
      if (String(data.strata[key] || "").trim()) continue;
      if (!existsSync(legacyPath)) continue;
      data.strata[key] = legacyPath;
      detected = true;
      added.push(`strata.${key}(自动探测旧路径)`);
    }
    if (detected) {
      if (!edited.has("strata.enabled")) data.strata.enabled = true;
      // 旧机器默认用 Tailscale 共享（作者原有行为）；新机器保持 local。
      if (!edited.has("strata.access") && data.strata.access === "local") data.strata.access = "tailscale";
    }
  }
  // 2026-12-03：LLM 推理节点统一成列表（llm.nodes）。
  //   缺键/空数组时从旧口径（llm.baseUrl/model + llm.secondary + llm.extra）迁移一次；旧键保留不删（便于回滚）。
  if (!data.llm || typeof data.llm !== "object" || Array.isArray(data.llm)) data.llm = {};
  if (!Array.isArray(data.llm.nodes) || !data.llm.nodes.length) {
    data.llm.nodes = legacyLlmNodes(data.llm);
    added.push("llm.nodes(由主端点/备用/extra 迁移)");
  }
  // v0.9.21：「分步确认」闸门要人确认的工序列表（缺键补默认；幂等）。
  if (!data.gates || typeof data.gates !== "object" || Array.isArray(data.gates)) {
    data.gates = { require: [...DEFAULT_REQUIRE_STEPS] };
    added.push("gates.require");
  } else if (!Array.isArray(data.gates.require) || !data.gates.require.length) {
    data.gates.require = [...DEFAULT_REQUIRE_STEPS];
    added.push("gates.require");
  } else {
    // 用户**没改过** gates.require 时：把它补到**当前默认**（幂等）——新增的工序（positions / frame_image）
    // 要能自动进名单，否则"工序产出却不问用户"（用户 2026-10-10 报障：开场锚出了图没人问）。
    // 用户**改过**（editedKeys 有 gates.require）就**一律尊重**，不擅自加回。
    const editedKeys = new Set(Array.isArray(data?._meta?.editedKeys) ? data._meta.editedKeys : []);
    if (!editedKeys.has("gates.require")) {
      const missing = DEFAULT_REQUIRE_STEPS.filter((s) => !data.gates.require.includes(s));
      if (missing.length) {
        data.gates.require = [...data.gates.require, ...missing];
        added.push(`gates.require(补新增工序 ${missing.join("/")})`);
      }
    }
  }
  // 2026-10-23：夜间全自动测试（确认卡自动通过）。缺键补默认 false，幂等。
  if (data.gates && typeof data.gates === "object" && !Array.isArray(data.gates) && data.gates.autoApprove === undefined) {
    data.gates.autoApprove = false;
    added.push("gates.autoApprove");
  }
  // v0.9.24：3D 预演 provider 配置（缺键补默认；幂等）。
  if (!data.previs || typeof data.previs !== "object" || Array.isArray(data.previs)) {
    data.previs = { enabled: false, provider: "off", blenderPath: "", renderConcurrency: 2, requireCast: true, blockingCheck: "fail", external: { baseUrl: "", model: "", apiKey: "" } };
    added.push("previs");
  } else {
    if (data.previs.enabled === undefined) { data.previs.enabled = false; added.push("previs.enabled"); }
    if (data.previs.provider === undefined) { data.previs.provider = "off"; added.push("previs.provider"); }
    if (data.previs.blenderPath === undefined) { data.previs.blenderPath = ""; added.push("previs.blenderPath"); }
    // 2026-10-26：逐镜渲的并发数（缺键补 2，幂等）。1＝完全串行（旧行为）。
    if (data.previs.renderConcurrency === undefined) { data.previs.renderConcurrency = 2; added.push("previs.renderConcurrency"); }
    // 2026-11-16：镜头表必须带每镜 cast（缺了报错）；缺键补 true，幂等。
    if (data.previs.requireCast === undefined) { data.previs.requireCast = true; added.push("previs.requireCast"); }
    // 2026-11-16：走位几何校验（fail＝有问题直接失败；warn＝只记录）；缺键补 fail，幂等。
    if (data.previs.blockingCheck === undefined) { data.previs.blockingCheck = "fail"; added.push("previs.blockingCheck"); }
    if (!data.previs.external || typeof data.previs.external !== "object" || Array.isArray(data.previs.external)) {
      data.previs.external = { baseUrl: "", model: "", apiKey: "" };
      added.push("previs.external");
    }
  }
  return { data, added };
}

export async function loadSettings({ force = false } = {}) {
  if (cached && !force) return cached;
  await ensureSettingsFile();
  const raw = await fs.readFile(V2_SETTINGS_FILE, "utf8");
  const data = JSON.parse(raw);
  // 每次加载做一次幂等升级：把旧口径（只有 width/height）补成倍率口径并落盘一次。
  const up = upgradeSettings(data);
  if (up.added.length) {
    data._meta = { ...(data._meta || {}), upgradedKeys: [...new Set([...(data._meta?.upgradedKeys || []), ...up.added])] };
    await writeSettingsFile(data);
  }
  cached = data;
  return cached;
}

export async function loadLlmSettings() {
  return (await loadSettings()).llm || {};
}

export async function loadAgentSettings() {
  return (await loadSettings()).agent || {};
}

// 把 _meta 拆出去，得到"纯设置"（客户端展示用）。
export function publicSettings(settings) {
  const { _meta, ...rest } = settings || {};
  return rest;
}

// 每一项的来源：edited > migrated > default（不在 migratedKeys 里的就是 v2 新增默认值）。
export function settingsSources(settings) {
  const meta = settings?._meta || {};
  const migrated = new Set(Array.isArray(meta.migratedKeys) ? meta.migratedKeys : []);
  const edited = new Set(Array.isArray(meta.editedKeys) ? meta.editedKeys : []);
  const leaves = flattenLeaves(publicSettings(settings));
  const sources = {};
  for (const p of Object.keys(leaves)) {
    sources[p] = edited.has(p) ? "edited" : (migrated.has(p) ? "migrated" : "default");
  }
  return sources;
}

export function settingsMeta(settings) {
  const meta = settings?._meta || {};
  return {
    file: V2_SETTINGS_FILE,
    migratedAt: String(meta.migratedAt || ""),
    migratedFrom: String(meta.migratedFrom || ""),
    migratedKeyCount: Array.isArray(meta.migratedKeys) ? meta.migratedKeys.length : 0,
    editedKeys: Array.isArray(meta.editedKeys) ? meta.editedKeys.slice() : [],
  };
}

// PUT 的唯一实现：校验 → 深合并 → 原子写 → 记录被改的叶子路径。返回 { ok, settings?, errors? }。
export async function saveSettings(patch) {
  const check = validateSettings(patch);
  if (!check.ok) return { ok: false, errors: check.errors };
  const current = await loadSettings();
  const merged = deepMerge(publicSettings(current), patch);
  const edited = new Set(Array.isArray(current?._meta?.editedKeys) ? current._meta.editedKeys : []);
  for (const p of Object.keys(flattenLeaves(patch))) edited.add(p);
  const next = {
    ...merged,
    _meta: {
      migratedAt: current?._meta?.migratedAt || new Date().toISOString(),
      migratedFrom: current?._meta?.migratedFrom || "",
      migratedKeys: Array.isArray(current?._meta?.migratedKeys) ? current._meta.migratedKeys : [],
      editedKeys: [...edited].sort(),
    },
  };
  await writeSettingsFile(next);
  cached = next;
  return { ok: true, settings: next, changed: Object.keys(flattenLeaves(patch)) };
}

// 对外口径不变：分辨率/画幅/档位/出片计划继续从 settings.js 可 import（实现已移到 generation.js）。
export { ASPECT_RATIOS, RESOLUTION_MULTIPLE, pixelsForMegapixels, ASPECT_PRESETS, aspectRatioWH, resolveTier, resolveQueueTimeoutMs, resolveTransitions, RENDER_PLANS, resolveRenderPlan, V2_SETTINGS_FILE };
// 对外口径不变：agent 上下文/压缩的默认值、角色常量、唯一解析处继续从 settings.js 可 import（实现已移到 agentContext.js）。
export { AGENT_CONTEXT_DEFAULTS, AGENT_CONDUCTOR_DEFAULTS, AGENT_TOOL_ROUNDS_DEFAULT, AGENT_TRIM_FACTS_DEFAULT, CONDUCTOR_AGENT_ID, resolveAgentLimits, resolveConductorMaxTurns, resolveConductorStallTurns, resolveConductorTurnLimit, resolveSubAgentToolRounds };
