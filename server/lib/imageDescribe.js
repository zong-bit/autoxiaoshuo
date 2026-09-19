// 图片说明扫描：把图库里的图"看"一遍，为每张图写一份结构化内容说明，落库到**图片记录本身**。
//
// 为什么要有这一步（用户 2026-09-19 定稿）：「开始之前是不是应该先扫一遍图片，给每个图片增加一些说明，
// 也方便后面选用，就不用只靠名字猜了……其实也是需要和剧情中的穿着描述一样吧，至少知道角色穿着是什么样子吧，
// 身上少不少道具」。此前"这张图里有什么"完全靠图名猜——图名只说"这是谁/哪儿"，说不出穿着、发型、义体位置、
// 携带道具、状态（血迹/湿透/破损）与视角；于是下游（参考图归属判定、视频提示词）只能拿名字对齐，
// 穿错衣服、少带道具只能等人从成片里发现。
//
// 四条纪律：
// ① **一次只识别一张图**：绝不在一次调用里塞多张图——多图同问时模型会串图（把 A 的穿着写到 B 的说明里），
//    而单张出参更长更实。并发由 DESCRIBE_CONCURRENCY 个 worker 提供，不靠单次塞图。
// ② 幂等：以图片**文件内容 hash** 为准——图没变且已有说明就不重扫；换了文件（hash 变）自动重扫。
// ③ 人工确认（confirmed === true）的图**不得被自动覆盖**：只有显式重扫（force）才允许重写。
// ④ 不静默：扫描失败只告警、**绝不阻断上传或任务**；失败项逐条记下来（客户端可见、可重试）。
//
// 两条触发路径（都在）：
//   · 图片入库时：POST /api/images 上传成功后立即后台扫（不阻塞上传响应）——见 index.js。
//   · 流水线靠前阶段：A1 骨架之后、P0 参考图归属之前（见 job/segmentationMethods.js）——为什么必须在这里，
//     见那里的挂载注释（说明是"图里有什么"的事实，P0 判定与 A10 提示词都要以它对齐）。
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { runAgent } from "./agents/base.js";
import { UPLOADS_DIR } from "./settings.js";
import { listImages, setImageDescribe } from "./store.js";

// 扫描并发数（用户 2026-09-19 定稿：3 并发，且每次调用只喂一张图）。写成常量便于以后调。
export const DESCRIBE_CONCURRENCY = 3;
// 单张图的输出上限：字段都是短句，给太多额度只会让模型写废话（还会拖慢 3 并发）
export const DESCRIBE_MAX_TOKENS = 1200;
// 各字段字数上限（说明是给下游拼提示词/挑图用的客观事实，不是作文）
const FIELD_LIMIT = 120;
// 下游拼接用的分隔标记：加它才能"已经带过事实就不重复拼"（幂等），也是 scenePrompt 里从用途文案里
// 反取角色名时的切点（那里按这个标记截断）。
export const DESCRIBE_FACT_MARK = "｜画面事实：";

const cap = (text, n) => String(text ?? "").trim().slice(0, n);

// 分类归一：入库 kind（scene/character/prop/other…）→ 说明字段组。位置图/地图/站位标注都不是
// "给人挑的参考图"，没有分类语义，一律按 other 处理（只给 summary + tags）。
export function describeKindOf(kind) {
  const raw = String(kind || "").trim();
  return raw === "character" || raw === "scene" || raw === "prop" ? raw : "other";
}

// 各分类的专属字段（与用户 2026-09-19 定的字段表一一对应）
const KIND_FIELDS = {
  character: ["wardrobe", "hair", "body", "carried", "condition", "view", "background"],
  scene: ["space", "lighting", "palette", "materials", "scale"],
  prop: ["appearance", "material", "state"],
  other: [],
};

const KIND_LABELS = {
  scene: "场景图",
  character: "角色参考图",
  prop: "道具参考图",
  other: "其他",
};

const SOURCE_LABELS = { upload: "用户上传", generated: "AI 生成" };

function labelOf(image) {
  return String(image?.label || image?.originalName || image?.id || "未命名").trim() || "未命名";
}

export function imageFilePath(image) {
  const filename = String(image?.filename || "").trim();
  if (!filename) return "";
  return path.join(UPLOADS_DIR, filename);
}

// 图片内容 hash：以**文件内容**为准（换文件、改图必变），而不是名字/时间。
// 读不出内容（文件被挪走/正在写入）时退回 size+mtime——仍能判断"这张图有没有变"，只是不如内容 hash 精确。
export async function imageContentHash(filePath) {
  try {
    const buffer = await fs.readFile(filePath);
    return crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 16);
  } catch (error) {
    const stat = await fs.stat(filePath);
    return `sm${stat.size}-${Math.round(stat.mtimeMs)}`;
  }
}

// ── 模型输出的归一化（纯函数，可单测/可喂手写 JSON）────────────────────────
// 铁律：summary 与 tags 全空＝这份说明没有任何价值 → 返回 null（宁缺勿错，绝不留一条空说明占位）。
export function normalizeDescribe({ kind, raw, model = "" } = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const group = describeKindOf(kind);
  const summary = cap(source.summary, FIELD_LIMIT);
  const tags = (Array.isArray(source.tags) ? source.tags : [])
    .map((tag) => cap(tag, 24))
    .filter(Boolean)
    .slice(0, 8);
  if (!summary && !tags.length) return null;
  const describe = { kind: group, summary, tags };
  for (const field of KIND_FIELDS[group]) {
    const value = cap(source[field], FIELD_LIMIT);
    if (value) describe[field] = value;
  }
  describe.at = new Date().toISOString();
  describe.model = String(model || "");
  return describe;
}

function visionModelOf(settings) {
  return String(settings?.llm?.vision?.model || settings?.llm?.model || "").trim();
}

// 给模型的 user：本张图的登记信息 + 一张图（图片由 chatJson 按数组顺序追加在文本之后）。
// 为什么把图名也给它：图名是"用户自己起的名字"，能帮它判断这是谁/哪儿；但**说明只能写画面里看到的**，
// 写不出来就留空——绝不允许照抄图名（那样等于把"靠名字猜"换了个地方继续）。
export function buildDescribeUser(image) {
  const kind = describeKindOf(image?.kind);
  const promptSnapshot = cap(image?.promptUsed, 300);
  return [
    "【本张图的登记信息（仅供参考，不得替代你看到的画面）】",
    `- 图名：${labelOf(image)}`,
    `- 入库分类：${String(image?.kind || "other")}（${KIND_LABELS[kind]}）`,
    `- 来源：${SOURCE_LABELS[String(image?.source || "")] || String(image?.source || "未知")}`,
    promptSnapshot ? `- 生成提示词快照（可能为空或不准，只作参考）：${promptSnapshot}` : "",
    "",
    `【任务】看下面附上的这一张图，按「${kind}」分类输出内容说明（JSON）。`,
    "只写你在画面里真的看到的东西；看不清或不存在的字段写空字符串，不要猜、不要编、不要照抄图名。",
  ]
    .filter(Boolean)
    .join("\n");
}

// ── 单张图：看图 → 归一化说明（**不写库**：只读复跑与冒烟测试都靠这一点）──────
export async function describeOneImage({ image, settings = null, force = false, agent = runAgent, log = null } = {}) {
  const filePath = imageFilePath(image);
  if (!filePath) return { ok: false, error: "图片记录里没有文件名，读不到图" };
  let hash = "";
  try {
    hash = await imageContentHash(filePath);
  } catch (error) {
    return { ok: false, error: `读不到图片文件（${path.basename(filePath)}）：${cap(error?.message || error, 120)}` };
  }
  const existing = image?.describe && typeof image.describe === "object" ? image.describe : null;
  // 幂等：图没变（内容 hash 相同）且已有说明 → 不重扫（重扫只会得出同一份东西，白烧一次视觉调用）
  if (!force && existing && String(image?.describeHash || "") === hash) {
    return { ok: true, skipped: true, reused: true, hash, describe: existing };
  }
  // 人工确认铁律：confirmed 的图不被自动扫描覆盖；只有显式重扫（force）才允许重写
  if (image?.confirmed === true && !force) {
    return { ok: true, skipped: true, confirmed: true, hash, describe: existing };
  }
  const result = await agent({
    name: "imageDescribe",
    user: buildDescribeUser(image),
    settings,
    // **只喂这一张图**（铁律①）：绝不在一次调用里塞多张
    images: [filePath],
    registryKind: null,
    maxTokens: DESCRIBE_MAX_TOKENS,
    log: typeof log === "function" ? log : undefined,
    // summary 是"通用"字段里唯一必须有的（用户要的"给每张图增加一些说明"就落在这句上）：
    // 空了就走 runAgent 的打回重做（只改这处、其余逐字保留），比留一条没有一句话的说明强。
    validate: (data) =>
      data && typeof data === "object" && String(data.summary || "").trim()
        ? { ok: true }
        : { ok: false, error: "缺少 summary：必须给出一句 40 字以内、说明这张图是什么的摘要" },
  });
  // demo 模式（chatJson 直接返回 {demo:true}）没有真实说明可写：如实说"没扫"，不当成失败刷警告
  if (result?.demo) return { ok: true, skipped: true, demo: true, hash, describe: existing };
  if (!result?.ok) return { ok: false, error: cap(result?.error || "看图失败", 200), hash };
  const describe = normalizeDescribe({ kind: image?.kind, raw: result.data, model: visionModelOf(settings) });
  if (!describe) return { ok: false, error: "模型没有给出可用的说明（summary 与 tags 都是空的）", hash };
  return { ok: true, hash, describe };
}

// 说明就地写回内存里的这条记录：同一趟任务的下游（P0 归属 / A10 参考图清单）立刻能用上，
// 不必等下一次从磁盘重读图库。
function applyDescribeInPlace(image, outcome) {
  image.describe = outcome.describe;
  image.describeAt = new Date().toISOString();
  image.describeHash = String(outcome.hash || "");
}

// ── 批量扫描（3 并发，每张图单独一次调用）──────────────────────────────────
// images：要扫的图（流水线传 job.images；"扫一遍"传整个图库）。
// force：显式重扫（跳过幂等与 confirmed 保护）。persist：是否落库（只读复跑传 false）。
export async function scanImagesForDescribe({
  images = [],
  settings = null,
  addEvent = null,
  force = false,
  persist = true,
  agent = runAgent,
  concurrency = DESCRIBE_CONCURRENCY,
  onProgress = null,
} = {}) {
  const report = (type, message) => {
    if (typeof addEvent === "function") addEvent(type, message);
  };
  // 同一张图只扫一次：job.images 里会有重复（老图复用的并入逻辑会把图库并进来），按 id 去重
  const seen = new Set();
  const list = (Array.isArray(images) ? images : []).filter((image) => {
    const id = String(image?.id || "");
    if (!id || !String(image?.filename || "").trim() || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const empty = { ok: true, total: 0, described: 0, skipped: 0, failed: 0, failures: [] };
  if (!list.length) return empty;
  // 没启用视觉模型＝模型压根看不到图，写出来的"说明"只能是编的：如实说、不硬跑（也不阻断任务）。
  // 只有走真实 runAgent 时才拦（测试/复跑注入 stub 模型时照跑）。
  if (settings?.llm?.visionEnabled !== true && agent === runAgent) {
    report(
      "warning",
      "图片说明扫描：未启用视觉模型，模型看不到图（写出来只能是编的），本环节跳过——不阻断任务；"
        + "要拿到说明请在设置里启用视觉模型后重扫",
    );
    return { ok: false, skippedVision: true, total: list.length, described: 0, skipped: 0, failed: 0, failures: [] };
  }
  const pending = list.slice();
  const failures = [];
  let described = 0;
  let skipped = 0;
  let done = 0;
  const worker = async () => {
    while (pending.length) {
      // shift 是同步的：多个 worker 绝不可能拿到同一张图——"并发期间不重复扫同一张"就靠这一行
      const image = pending.shift();
      if (!image) return;
      const label = labelOf(image);
      let outcome = await describeOneImage({ image, settings, force, agent });
      // 失败的那张**单独重试一次**（重试也只喂这一张，不牵连并发里的其它图）
      if (outcome.ok !== true && outcome.skipped !== true) {
        outcome = await describeOneImage({ image, settings, force, agent });
      }
      done += 1;
      if (outcome.skipped) {
        skipped += 1;
        if (outcome.confirmed) {
          report("status", `图片「${label}」已人工确认（锁定）：自动扫描不覆盖它的说明，要重写请点卡片上的「重新扫描」`);
        }
      } else if (outcome.ok) {
        described += 1;
        applyDescribeInPlace(image, outcome);
        if (persist) {
          try {
            await setImageDescribe(String(image.id), outcome.describe, { hash: outcome.hash, force });
          } catch (error) {
            report("warning", `图片「${label}」的说明没能落库（不影响其它图）：${cap(error?.message || error, 160)}`);
          }
        }
        report("status", `已为「${label}」生成图片说明：${cap(outcome.describe?.summary, 60)}`);
      } else {
        failures.push({ id: String(image.id || ""), label, error: outcome.error });
        report("warning", `图片「${label}」说明扫描失败（不影响其它图与任务，可重试）：${outcome.error}`);
      }
      if (typeof onProgress === "function") {
        onProgress({ done, total: list.length, described, skipped, failed: failures.length, current: label });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, pending.length)) }, () => worker()),
  );
  return { ok: true, total: list.length, described, skipped, failed: failures.length, failures };
}

// ── 图库面板的「扫一遍」：进程内只允许一个批量扫描在跑，进度写内存供客户端轮询 ──
// 为什么用轮询而不是 SSE：图库不属于任何任务，没有可挂的事件流；一次扫描的进度是短生命周期的，
// 客户端轮询一个状态接口足够，也不必为它新增一条常驻连接。
let scanState = freshScanState();
// 最近动态（上传自动扫 + 批量扫都往里写）：客户端一次轮询就能看到"已为「X」生成图片说明"与失败原因
const recentNotices = [];

function freshScanState() {
  return {
    scanning: false,
    total: 0,
    done: 0,
    described: 0,
    skipped: 0,
    failed: 0,
    current: "",
    startedAt: "",
    finishedAt: "",
  };
}

function note(message) {
  recentNotices.push(`${new Date().toISOString()}｜${message}`);
  if (recentNotices.length > 40) recentNotices.shift();
}

export function describeScanStatus() {
  return { ...scanState, notices: recentNotices.slice(-15) };
}

// 上传后立即后台扫（触发路径①）：**不阻塞上传响应**，进度与结果并进同一份动态供客户端轮询。
// 进度状态：只在没有批量扫描在跑时才占用它（否则会把"扫一遍"的进度覆盖掉）；
// 顺手把 described/failed 记成 1——面板要靠它显示"这次扫成没成"。
export function describeImageInBackground(image, { settings } = {}) {
  const label = labelOf(image);
  const ownsState = !scanState.scanning;
  if (ownsState) {
    scanState = { ...freshScanState(), scanning: true, total: 1, startedAt: new Date().toISOString() };
  }
  const finish = (patch) => {
    if (!ownsState) return;
    scanState = { ...scanState, ...patch, scanning: false, done: 1, current: "", finishedAt: new Date().toISOString() };
  };
  (async () => {
    try {
      if (settings?.llm?.visionEnabled !== true) {
        note(`图片「${label}」已入库；未启用视觉模型，暂不能为它生成图片说明（启用后可点图库的「扫一遍」）`);
        finish({});
        return;
      }
      const outcome = await describeOneImage({ image, settings, force: false });
      if (outcome.skipped) {
        if (outcome.confirmed) note(`图片「${label}」已人工确认（锁定），不自动覆盖它的说明`);
        finish({ skipped: 1 });
        return;
      }
      if (!outcome.ok) {
        note(`图片「${label}」说明扫描失败（不影响上传与任务，可重试）：${outcome.error}`);
        finish({ failed: 1 });
        return;
      }
      applyDescribeInPlace(image, outcome);
      try {
        await setImageDescribe(String(image.id), outcome.describe, { hash: outcome.hash });
      } catch (error) {
        note(`图片「${label}」的说明没能落库：${cap(error?.message || error, 160)}`);
        finish({ failed: 1 });
        return;
      }
      note(`已为「${label}」生成图片说明：${cap(outcome.describe?.summary, 60)}`);
      finish({ described: 1 });
    } catch (error) {
      note(`图片「${label}」说明扫描异常（不影响上传与任务）：${cap(error?.message || error, 160)}`);
      finish({ failed: 1 });
    }
  })();
}

// 「扫一遍」按钮的服务端入口：立即返回，后台按 DESCRIBE_CONCURRENCY 并发跑。
export async function startLibraryDescribeScan({ force = false, settings = null, ids = null } = {}) {
  if (scanState.scanning) return { ok: false, error: "已有扫描在进行中，等它跑完再点" };
  const all = await listImages();
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  const targets = wanted ? all.filter((image) => wanted.has(String(image?.id || ""))) : all;
  scanState = {
    ...freshScanState(),
    scanning: true,
    total: targets.length,
    startedAt: new Date().toISOString(),
  };
  (async () => {
    try {
      await scanImagesForDescribe({
        images: targets,
        settings,
        force,
        addEvent: (type, message) => note(message),
        onProgress: (progress) => {
          scanState.done = progress.done;
          scanState.described = progress.described;
          scanState.skipped = progress.skipped;
          scanState.failed = progress.failed;
          scanState.current = progress.current;
        },
      });
    } catch (error) {
      note(`图片说明扫描中断：${cap(error?.message || error, 200)}`);
    } finally {
      scanState.scanning = false;
      scanState.current = "";
      scanState.finishedAt = new Date().toISOString();
    }
  })();
  return { ok: true, scanning: true, total: targets.length };
}

// ── 下游取用（唯一一份实现：三处注入点共用，避免各写一套拼接口径）────────────

export function describeOf(image) {
  return image?.describe && typeof image.describe === "object" ? image.describe : null;
}

// 客观事实（下游提示词/清单用）：把说明压成一句"图里到底有什么"。maxChars 收紧时就只剩 summary＋前几个字段
// ——留这个口子是给"只放得下一行"的场合用的（一行摘要＝summary 在最前面，截断先丢后面的细节）。
// 为什么要带字段名：下游要的是具体事实（穿什么、带什么道具、什么状态），光给一句话摘要不足以对齐。
export function describeFacts(image, { maxChars = 200 } = {}) {
  const describe = describeOf(image);
  if (!describe) return "";
  const group = describeKindOf(image?.kind);
  const fields = [];
  const push = (label, value) => {
    const text = cap(value, FIELD_LIMIT);
    if (text) fields.push(`${label}：${text}`);
  };
  if (group === "character") {
    push("穿着", describe.wardrobe);
    push("发型", describe.hair);
    push("身体/义体", describe.body);
    push("身上携带", describe.carried);
    push("状态", describe.condition);
    push("视角", describe.view);
  } else if (group === "scene") {
    push("空间", describe.space);
    push("光线", describe.lighting);
    push("色调", describe.palette);
    push("材质", describe.materials);
    push("尺度", describe.scale);
  } else if (group === "prop") {
    push("外观", describe.appearance);
    push("材质", describe.material);
    push("状态", describe.state);
  }
  return cap([cap(describe.summary, FIELD_LIMIT), fields.join("，")].filter(Boolean).join("｜"), maxChars);
}

// 把说明拼进一段已有的用途文案（参考图清单 / 参考图用途说明用）。
// 幂等：已经带过事实就不再拼一次（同一张图的用途文案可能在两处拼接链上先后经过）。
export function withDescribeFacts(image, usage) {
  const base = String(usage ?? "").trim();
  const facts = describeFacts(image);
  if (!facts || base.includes(DESCRIBE_FACT_MARK)) return base;
  return `${base}${DESCRIBE_FACT_MARK}${facts}`;
}
