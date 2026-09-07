import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, "..", "..", "data");
export const SETTINGS_PATH = path.join(DATA_DIR, "settings.json");
export const IMAGES_PATH = path.join(DATA_DIR, "images.json");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const JOBS_DIR = path.join(DATA_DIR, "jobs");

const DEFAULT_SETTINGS = {
  app: {
    demoMode: false,
  },
  // 访问鉴权：adminKey 非空时，写操作（POST/PUT/PATCH/DELETE）需 X-Admin-Key 头匹配。
  // 留空＝单机全开放（行为不变）。用于多机连接时区分「操作模式 / 浏览模式」。
  access: {
    adminKey: "",
  },
  llm: {
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4.1-mini",
    logicModel: "",
    logicBackupModel: "",
    temperature: 0.7,
    maxTokens: 8192,
    timeoutMs: 1800000,
    disableThinking: true,
    mainReasoning: true,
    logicReasoning: false,
    logicBackupReasoning: false,
    visionEnabled: false,
    vision: { baseUrl: "", apiKey: "", model: "", detail: "" },
    maxConcurrency: 6,
  },
  comfyui: {
    baseUrl: "http://127.0.0.1:8188",
    nodes: [],
    parallelScenes: true,
  },
  imageComfyui: {
    baseUrl: "http://127.0.0.1:8000",
    nodes: [],
  },
  // TRELLIS.2 白膜重建 ComfyUI 地址。跑在 4080 上的工作台填 3080Ti 的 Tailscale IP:8288
  //（ComfyUI 需 --listen 0.0.0.0）；产物经 ComfyUI /view API 下载，3080Ti 上无需跑工作台。
  trellis: {
    baseUrl: "http://127.0.0.1:8288",
  },
  generation: {
    defaultDuration: 10,
    maxDuration: 15,
    maxRefImages: 9,
    useLastFrame: true,
    autoGenerateMissingAssets: true,
    autoOpeningFrame: true,
    positionManualConfirm: true,
    hqCameraRef: true,
    autoRepairTailFrame: false,
    validateTailFrame: true,
    validateProcess: true,
    // 图片记忆：过程/尾帧校验时选出一张全景人物关系图（锚点）传给下一段稳定站位；
    // 与 TRELLIS 3D 白膜建模链二选一，开启后自动跳过白膜（二者只能二选其一）
    relationAnchor: false,
    // 极速验证：先用极速工作流（独立验证模板＋极速参数）渲染验证版，vLLM 校验通过后
    // 再按正式档位（quality/upscale 等）重新生成正片；校验失败只重试极速验证，不浪费正式渲染。
    // 与正式链互不干扰（验证链/正式链各自独立工作流与参数，可分别指派节点）。
    fastValidate: false,
    // 验证模板文件名（server/templates/ 下，需与正式模板同节点结构；为空＝用正式模板＋极速参数）
    validateTemplate: "",
    // 验证渲染参数（极速）：步数越低越快（但动作可能不完整）、分辨率越低越快（但校验识别变弱）
    validateSteps: 2,
    validateMegapixels: 0.25,
    // 验证节点：验证渲染固定提交到指定渲染节点（按节点名/主渲染节点），正片仍走场景链节点池；
    // 留空＝验证跟随当前链节点（与正片同一台机，串行）。
    validateWorker: "",
    technicalQc: true,
    pipeline: "minimal",
    useRefVideo: false,
    outputDir: "",
    voiceRefAudio: "",
    // 二采（精修采样）开关：fast＝关闭（草稿直出，默认）；final＝开启（草稿+精修双采样）
    quality: "fast",
    // 高清放大开关：潜空间 3D 放大 1.5x（独立于二采，默认关闭）
    upscale: false,
    aspectRatio: "16:9 (Widescreen)",
    draftMegapixels: 0.5,
    finalMegapixels: 0.9,
    // draftFrame＝H3 视频抽帧单轨（位置最可靠）；compare＝双轨并行评审；imageEdit＝图片编辑单轨（已弃用，位置偏差大）
    positionMode: "draftFrame",
  },
  // 总控 Agent（总导演）：任务级长上下文助手。默认惰性——只在用户主动对话或两个兜底
  // 卡壳点（位置图连做 N 版不过、极速验证反复不过）才激活，平时零 token 消耗。
  // 模型走独立云端入口（OpenAI 兼容），与本地 vLLM 完全隔离。
  agent: {
    enabled: false,
    baseUrl: "",
    apiKey: "",
    model: "",
    temperature: 0.7,
    maxTokens: 2048,
    timeoutMs: 120000,
    dialogueRetention: 6, // 对话原文保留轮数（1轮＝一问一答），更早的压进摘要
    summaryMaxChars: 4000, // 滚动摘要字数上限
    maxContextChars: 12000, // 最大上下文窗口（摘要+原文总字数），超限自动压缩
    directivesMaxChars: 1200, // 注入下游的指令块字数上限
    maxImages: 4, // 每次对话/求助最多带图数
    consultOnFallback: true, // 两个卡壳点是否自动求助总控
  },
  // 统一并发节点清单（视频/生图/未来类型通吃）：
  // 每条 {id,name,type,baseUrl,enabled,primary,kinds,modelReplacements}。
  // "设为主"的节点作为该类型的主 baseUrl，其余写入并发 nodes[]；
  // 未知 type 原样保留，仅供未来新环境接入（不展开成传统结构）。
  computeNodes: [],
};

// 节点类型白名单：video=出视频，image=出图(位置图/角色表/场景图/尾帧修复)。
const KNOWN_NODE_TYPES = ["video", "image"];

function normalizeNodeType(t) {
  const raw = String(t || "").toLowerCase();
  if (KNOWN_NODE_TYPES.includes(raw)) return raw;
  if (raw === "img" || raw === "photo" || raw === "imagegen") return "image";
  if (raw === "vid" || raw === "render" || raw === "gpu-video") return "video";
  return raw; // 未知类型原样保留，作为未来接入口
}

// 老配置(comfyui.*/imageComfyui.*) → 统一清单一次性迁移，避免丢现有主地址/并发节点。
function legacyToComputeNodes(comfyui, imageComfyui) {
  const list = [];
  const push = (type, baseUrl, raw, flags = {}) => {
    if (!baseUrl || !String(baseUrl).trim()) return;
    list.push({
      id: String(raw?.id || `${type}_${list.length + 1}`),
      name: String(raw?.name || "").trim() || (flags.primary ? `${type === "video" ? "视频" : "生图"}主节点` : ""),
      type,
      baseUrl: String(baseUrl).trim().replace(/\/+$/, ""),
      enabled: flags.primary ? true : raw?.enabled !== false,
      primary: !!flags.primary,
      ...(type === "image" ? { kinds: Array.isArray(raw?.kinds) ? raw.kinds.map(String) : [] } : {}),
    });
  };
  push("video", comfyui?.baseUrl, {}, { primary: true });
  for (const n of comfyui?.nodes || []) if (n?.baseUrl) push("video", n.baseUrl, n);
  push("image", imageComfyui?.baseUrl, {}, { primary: true });
  for (const n of imageComfyui?.nodes || []) if (n?.baseUrl) push("image", n.baseUrl, n);
  return list;
}

function normalizeComputeList(list) {
  return (Array.isArray(list) ? list : [])
    .filter((n) => n && String(n?.baseUrl || "").trim())
    .map((n, i) => {
      const type = normalizeNodeType(n.type || "video");
      const node = {
        id: String(n.id || `node_${i + 1}`),
        name: String(n.name || "").trim(),
        type,
        baseUrl: String(n.baseUrl).trim().replace(/\/+$/, ""),
        enabled: n.enabled !== false,
        primary: !!n.primary,
      };
      if (type === "image") {
        node.kinds = Array.isArray(n.kinds) ? n.kinds.map(String) : [];
        node.modelReplacements =
          n.modelReplacements && typeof n.modelReplacements === "object" && !Array.isArray(n.modelReplacements)
            ? Object.fromEntries(
                Object.entries(n.modelReplacements).filter(([from, to]) => typeof from === "string" && typeof to === "string" && from && to),
              )
            : {};
      }
      return node;
    });
}

// 统一清单 → 传统 comfyui.* / imageComfyui.* 结构（读侧 31 处零改动）。
function expandComputeList(list, current, patch) {
  const out = { comfyui: null, imageComfyui: null };
  for (const type of KNOWN_NODE_TYPES) {
    const on = list.filter((n) => n.type === type && n.enabled && n.baseUrl);
    const primary = on.find((n) => n.primary) || on[0];
    const extra = on.filter((n) => n !== primary); // 去掉主节点，其余作并发
    if (type === "video") {
      // parallelScenes 优先取本次提交值（patch），避免保存时被旧 cached 的 current 覆盖导致勾选自动取消。
      const parallelScenes =
        patch?.comfyui && typeof patch.comfyui.parallelScenes === "boolean"
          ? patch.comfyui.parallelScenes
          : current?.comfyui?.parallelScenes !== false;
      out.comfyui = {
        baseUrl: primary ? primary.baseUrl : current?.comfyui?.baseUrl || "",
        nodes: extra.map(({ id, name, baseUrl, enabled }) => ({ id, name: name || "", baseUrl, enabled })),
        parallelScenes,
      };
    } else {
      out.imageComfyui = {
        baseUrl: primary ? primary.baseUrl : current?.imageComfyui?.baseUrl || "",
        nodes: extra.map(({ id, name, baseUrl, enabled, kinds, modelReplacements }) => ({
          id,
          name: name || "",
          baseUrl,
          enabled,
          kinds: kinds || [],
          modelReplacements: modelReplacements || {},
        })),
      };
    }
  }
  return out;
}

let cached = null;

function applyEnv(settings) {
  if (process.env.LLM_BASE_URL) settings.llm.baseUrl = process.env.LLM_BASE_URL;
  if (process.env.LLM_API_KEY) settings.llm.apiKey = process.env.LLM_API_KEY;
  if (process.env.LLM_MODEL) settings.llm.model = process.env.LLM_MODEL;
  if (process.env.COMFYUI_BASE_URL) {
    settings.comfyui.baseUrl = process.env.COMFYUI_BASE_URL;
  }
  return settings;
}

export async function loadSettings() {
  if (cached) return cached;
  let saved = {};
  try {
    const text = await fs.readFile(SETTINGS_PATH, "utf8");
    saved = JSON.parse(text);
  } catch {
    // First run: defaults will be written lazily.
  }
  const settings = {
    app: { ...DEFAULT_SETTINGS.app, ...(saved.app || {}) },
    access: { ...DEFAULT_SETTINGS.access, ...(saved.access || {}) },
    llm: {
      ...DEFAULT_SETTINGS.llm,
      ...(saved.llm || {}),
      vision: { ...DEFAULT_SETTINGS.llm.vision, ...(saved.llm?.vision || {}) },
    },
    comfyui: { ...DEFAULT_SETTINGS.comfyui, ...(saved.comfyui || {}) },
    imageComfyui: { ...DEFAULT_SETTINGS.imageComfyui, ...(saved.imageComfyui || {}) },
    trellis: { ...DEFAULT_SETTINGS.trellis, ...(saved.trellis || {}) },
    generation: { ...DEFAULT_SETTINGS.generation, ...(saved.generation || {}) },
    agent: { ...DEFAULT_SETTINGS.agent, ...(saved.agent || {}) },
  };
  applyEnv(settings);
  // 极速模式已下线：剔除旧配置残留的 speedLora/speedSteps（对应模型文件已清理）。
  // 注意：quality 不再强制 final——二采/放大已改为独立开关，以保存值与默认值（fast/false）为准。
  delete settings.generation.speedLora;
  delete settings.generation.speedSteps;
  // 统一并发节点清单：老配置(无 computeNodes)从传统字段一次性迁移，避免丢现有主地址/并发节点。
  settings.computeNodes = Array.isArray(saved.computeNodes)
    ? normalizeComputeList(saved.computeNodes)
    : legacyToComputeNodes(settings.comfyui, settings.imageComfyui);
  cached = settings;
  return cached;
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = {
    app: { ...current.app, ...(patch.app || {}) },
    access: { ...current.access, ...(patch.access || {}) },
    llm: { ...current.llm, ...(patch.llm || {}) },
    comfyui: { ...current.comfyui, ...(patch.comfyui || {}) },
    imageComfyui: { ...current.imageComfyui, ...(patch.imageComfyui || {}) },
    trellis: { ...current.trellis, ...(patch.trellis || {}) },
    generation: { ...current.generation, ...(patch.generation || {}) },
    agent: { ...current.agent, ...(patch.agent || {}) },
  };
  if (patch.comfyui && Array.isArray(patch.comfyui.nodes)) {
    next.comfyui.nodes = patch.comfyui.nodes
      .filter((node) => node && String(node.baseUrl || "").trim())
      .map((node, index) => ({
        id: String(node.id || `node_${index + 1}`),
        name: String(node.name || "").trim(),
        baseUrl: String(node.baseUrl).trim().replace(/\/+$/, ""),
        enabled: node.enabled !== false,
      }));
  }
  if (patch.imageComfyui && Array.isArray(patch.imageComfyui.nodes)) {
    next.imageComfyui.nodes = patch.imageComfyui.nodes
      .filter((node) => node && String(node.baseUrl || "").trim())
      .map((node, index) => ({
        id: String(node.id || `imgnode_${index + 1}`),
        name: String(node.name || "").trim(),
        baseUrl: String(node.baseUrl).trim().replace(/\/+$/, ""),
        enabled: node.enabled !== false,
        // 可选：限定该节点能跑的模板（openingFrame/roleSheet/scene/tailFix），空数组=全部可跑。
        // 用于过渡期：某台机器还没拷齐 krea2 模型时，别把 roleSheet/scene 派给它
        kinds: Array.isArray(node.kinds) ? node.kinds.map(String) : [],
        // 可选：模型文件替换表（如 fp8 权重在无原生 fp8 的显卡上算出噪声，换成全精度版）
        modelReplacements:
          node.modelReplacements && typeof node.modelReplacements === "object" && !Array.isArray(node.modelReplacements)
            ? Object.fromEntries(
                Object.entries(node.modelReplacements)
                  .filter(([from, to]) => typeof from === "string" && typeof to === "string" && from && to)
                  .map(([from, to]) => [from, String(to)]),
              )
            : {},
      }));
  }
  // 统一节点清单提交：规范化 computeNodes，并按 type 展开写回 comfyui.*/imageComfyui.*，
  // 保证读侧（视频调度/生图选择/状态探测）继续按现有结构工作，零回归。
  if (Array.isArray(patch.computeNodes)) {
    const nextList = normalizeComputeList(patch.computeNodes);
    next.computeNodes = nextList;
    const expanded = expandComputeList(nextList, current, next);
    if (expanded.comfyui) next.comfyui = { ...next.comfyui, ...expanded.comfyui };
    if (expanded.imageComfyui) next.imageComfyui = { ...next.imageComfyui, ...expanded.imageComfyui };
  }
  if (patch.llm && patch.llm.apiKey && patch.llm.apiKey !== MASKED_KEY) {
    next.llm.apiKey = patch.llm.apiKey;
  }
  if (patch.llm && patch.llm.apiKey === MASKED_KEY) {
    next.llm.apiKey = current.llm.apiKey;
  }
  if (patch.llm && patch.llm.vision) {
    next.llm.vision = { ...(current.llm.vision || {}), ...(patch.llm.vision || {}) };
    if (patch.llm.vision.apiKey === MASKED_KEY) {
      next.llm.vision.apiKey = current.llm?.vision?.apiKey || "";
    }
  }
  if (patch.agent && patch.agent.apiKey === MASKED_KEY) {
    next.agent.apiKey = current.agent?.apiKey || "";
  }
  cached = applyEnv(next);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SETTINGS_PATH, JSON.stringify(cached, null, 2), "utf8");
  return cached;
}

export const MASKED_KEY = "••••••••";

export const SETTINGS_PROFILES_PATH = path.join(DATA_DIR, "settings-profiles.json");

export async function loadSettingsProfiles(profilesPath = SETTINGS_PROFILES_PATH) {
  try {
    const text = await fs.readFile(profilesPath, "utf8");
    const parsed = JSON.parse(text);
    const profiles = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
    return profiles.filter((item) => item && item.name && item.settings);
  } catch {
    return [];
  }
}

export async function saveSettingsProfile(name, profilesPath = SETTINGS_PROFILES_PATH) {
  const label = String(name || "").trim();
  if (!label) throw new Error("档位名称不能为空");
  const settings = await loadSettings();
  const profiles = await loadSettingsProfiles(profilesPath);
  const existing = profiles.find((item) => item.name === label);
  const entry = {
    name: label,
    savedAt: new Date().toISOString(),
    summary: `主模型 ${settings.llm?.model || "?"}/逻辑 ${settings.llm?.logicModel || "?"}/温度 ${settings.llm?.temperature ?? "?"}`,
    settings: JSON.parse(JSON.stringify(settings)),
  };
  if (existing) Object.assign(existing, entry);
  else profiles.push(entry);
  await fs.mkdir(path.dirname(profilesPath), { recursive: true });
  await fs.writeFile(profilesPath, JSON.stringify({ profiles }, null, 2), "utf8");
  return { profiles, saved: entry };
}

export async function applySettingsProfile(name, profilesPath = SETTINGS_PROFILES_PATH) {
  const label = String(name || "").trim();
  const profiles = await loadSettingsProfiles(profilesPath);
  const entry = profiles.find((item) => item.name === label);
  if (!entry) throw new Error(`档位「${label}」不存在`);
  const applied = await saveSettings(entry.settings);
  return { settings: applied, profile: { name: entry.name, savedAt: entry.savedAt, summary: entry.summary } };
}

export async function deleteSettingsProfile(name, profilesPath = SETTINGS_PROFILES_PATH) {
  const label = String(name || "").trim();
  const profiles = await loadSettingsProfiles(profilesPath);
  const next = profiles.filter((item) => item.name !== label);
  if (next.length === profiles.length) throw new Error(`档位「${label}」不存在`);
  await fs.mkdir(path.dirname(profilesPath), { recursive: true });
  await fs.writeFile(profilesPath, JSON.stringify({ profiles: next }, null, 2), "utf8");
  return next;
}

export function resolveOutputDir(settings) {
  const configured = String(settings.generation?.outputDir || "").trim();
  return configured ? path.resolve(configured) : path.join(DATA_DIR, "output");
}

function mediaUrlFor(filePath) {
  if (!filePath) return "";
  const resolved = path.resolve(String(filePath));
  const rel = path.relative(DATA_DIR, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return "/media/" + rel.split(path.sep).join("/");
}

export function publicSettings(settings) {
  return {
    app: { ...settings.app },
    access: { hasAdminKey: Boolean(settings.access?.adminKey) },
    llm: {
      ...settings.llm,
      apiKey: settings.llm.apiKey ? MASKED_KEY : "",
      vision: {
        ...(settings.llm.vision || {}),
        apiKey: settings.llm.vision?.apiKey ? MASKED_KEY : "",
      },
    },
    comfyui: { ...settings.comfyui },
    imageComfyui: { ...settings.imageComfyui },
    trellis: { ...settings.trellis },
    computeNodes: Array.isArray(settings.computeNodes) ? settings.computeNodes : [],
    generation: {
      ...settings.generation,
    },
    agent: {
      ...settings.agent,
      apiKey: settings.agent?.apiKey ? MASKED_KEY : "",
    },
  };
}
