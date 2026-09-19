// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { UPLOADS_DIR, resolveOutputDir } from "../settings.js";

export function sanitizeFileName(value) {
  return String(value || "")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "片段";
}

export function buildSegmentBaseName(segment, segmentIndex, mode, duration) {
  const title = sanitizeFileName(segment.title);
  const safeMode = sanitizeFileName(mode || segment.mode || "片段");
  return `第${String(segmentIndex).padStart(2, "0")}段_${title}_${safeMode}_${Number(duration) || 10}s`;
}

export async function exportFile(settings, jobId, fileName, sourcePath) {
  const outputRoot = resolveOutputDir(settings);
  const outputDir = path.join(outputRoot, jobId);
  await fs.mkdir(outputDir, { recursive: true });
  const destination = path.join(outputDir, fileName);
  await fs.copyFile(sourcePath, destination);
  return destination;
}

export function localUrl(jobDir, relativePath) {
  const parts = relativePath.split(path.sep).map((part) => encodeURIComponent(part));
  return `/media/jobs/${path.basename(jobDir)}/${parts.join("/")}`;
}

// 图片记忆：把选中的记忆帧（全景关系帧或单人物位置帧）持久化到 UPLOADS_DIR，
// 返回可加入 job.images 的图片记录。只在任务内引用（kind=relationAnchor），
// 不写入全局 images.json，避免污染参考图库。
export async function persistRelationAnchor(sourcePath, label, extra = {}) {
  const id = crypto.randomUUID();
  const ext = path.extname(sourcePath).toLowerCase() || ".jpg";
  const filename = `relation_anchor_${id}${ext}`;
  const destination = path.join(UPLOADS_DIR, filename);
  await fs.copyFile(sourcePath, destination);
  return {
    id,
    originalName: filename,
    label: String(label || "人物关系记忆"),
    kind: "relationAnchor",
    filename,
    url: `/media/uploads/${encodeURIComponent(filename)}`,
    createdAt: new Date().toISOString(),
    source: "relationAnchor",
    memoryKind: extra.kind === "person" ? "person" : "panorama",
    subjects: Array.isArray(extra.subjects) ? extra.subjects : [],
    segmentIndex: extra.segmentIndex ?? null,
  };
}

export function assetAliases(name) {
  const value = String(name || "").trim();
  if (/女主|女主角/.test(value)) return ["女主", "女一", "女一裸体"];
  if (/男主|男主角/.test(value)) return ["男主", "男一", "裸体男一", "男一只漏阴茎"];
  if (/女配/.test(value)) return ["女配", "女二", "女二裸体"];
  if (/男配/.test(value)) return ["男配", "男二", "男二裸体"];
  return [value];
}

// 「这张图是不是这个角色的参考图」：**唯一判据**（用户 2026-09-16 定稿）。
// 两处必须共用这一份实现：
//   ①缺图判据 assetAlreadyExists（"他已经有图了，别再给他出一张"）；
//   ②注册表绑定 characters.attachProgrammaticFields（"把这张图绑到他名下"，参考图清单只认注册表）。
// 实测事故：①认的是**包含关系**（`宗馨薇（绷带装）` 命中 `宗馨薇`，判定"已有图、不再生成"），
// ②认的却是**逐字相等**（`宗馨薇（绷带装）` ≠ `宗馨薇`，绑不上）→ 用户上传的宗馨薇参考图
// 从此既不会被重新生成、又永远绑不进注册表，全片 23 段没有一段的参考图清单里有她
// （用户："参考图选择可不太对吧……参考图一张都没有"）。判据分叉的坑必须从实现上封死。
export function characterImageMatchesLabel(label, name) {
  const target = String(label || "").trim();
  const clean = String(name || "").trim();
  if (!target || !clean) return false;
  return assetAliases(clean).some(
    (alias) => alias && (target === alias || (alias.length >= 2 && target.includes(alias))),
  );
}

export function assetAlreadyExists(item, images) {
  const type = String(item.type || "");
  const name = String(item.name || "").trim();
  const list = images || [];
  if (type === "scene") {
    if (name === "场景" && list.some((image) => image.kind === "scene")) return true;
    return list.some((image) => {
      const label = String(image.label || "").trim();
      return (
        label === name ||
        (name.length >= 2 && label.includes(name)) ||
        (label.length >= 2 && name.includes(label))
      );
    });
  }
  if (type === "character") {
    if (/主要人物/.test(name) && list.some((image) => image.kind === "character")) return true;
    return list.some((image) => {
      const label = String(image.label || "").trim();
      if (!label) return false;
      if (image.kind === "startFrame" || image.kind === "lastFrame") return label === name;
      return characterImageMatchesLabel(label, name);
    });
  }
  return list.some((image) => String(image.label || "").trim() === name);
}

// 「人工提供的图」判据（用户 2026-09-15 定稿）：source=upload 的图是人自己拍/自己合成/自己挑的，
// 与 AI 现场生成的图（source=generated）在**处置权**上完全不同：
//   · 程序不得修改它——不自动删除、不重新合成替换、不在任何"旧图作废"的清理里被扫掉；
//   · 程序不得判定它合格与否——人工上传的位置图/起始帧本身就是权威，跳过视觉校验与"校验未过"标注。
// 用户原话：「我合成了开场帧，手动上传的那种需要打标记吧？这种图肯定是不允许修改的，也不用判定是不是合格」。
// 判据只看 source：addImage 的默认值是 upload（正是给上传接口用的），AI 生成路径一律显式传 generated。
export function isHumanSuppliedImage(image) {
  return String(image?.source || "").trim() === "upload";
}

// 环境结构类（门/窗/洞口/铁栅/通道/井盖/台阶/墙体/隔断/管道…）**不是道具**（用户 2026-09-15 定稿）：
// 它们是场景图或转场环境图里必须出现的环境要素，"铁丝洞""卷帘门"这类单独出一张白底单品图没有意义，
// 反而会作为参考图把白底物件贴进真实画面。它们该去的地方是 A4 场景卡的 baseImagePrompt，
// 或者转场环境图（bridgePrompt）的必含要素。
// 用后缀匹配而不是包含匹配：只杀"以结构词结尾"的名字，「门把手」「门窗配件」这类真道具不会误伤。
const ENVIRONMENT_FEATURE_RE =
  /(?:卷帘门|铁门|木门|玻璃门|门洞|洞口|洞|铁栅|栅栏|栏杆|通道|井盖|台阶|楼梯|墙体|隔断|顶棚|天花板|地面|地板|管道|下水道|桥体|桥墩|高架|通风口|门|窗)$/;

export function isEnvironmentFeature(name) {
  return ENVIRONMENT_FEATURE_RE.test(String(name || "").trim());
}

// 场景固定陈设（价目牌/废铁架/货架/桌柜/招牌海报…）**不是道具**（用户 2026-09-15 实测定稿）：
// 「我看到还在合成场景里面的东西，价目牌？这他妈是应该合成的吗，而且就出现了一次，也还在合成？废铁架也是」
// —— 这类东西固定在场景里、不被人手持、不参与动作，就是场景的一部分：它们该被合成进场景图
// （A4 场景卡的 baseImagePrompt），单独出一张白底单品图既没有跨段锚定价值，还会让白底物件
// 被当成参考图贴进真实画面。
// 与 isEnvironmentFeature 分成两条判据（用户要求"扩 isEnvironmentFeature 之外另加一条，不要用同一函数硬凑"）：
// 结构类看"建筑构件词尾"（门窗/洞口/墙体/管道），陈设类看"室内陈设词尾"（牌/架/柜/桌/椅/帘/箱…），
// 两者名单与误伤面完全不同，混成一个正则改一边就会动到另一边。
// 用后缀匹配而非包含匹配：「玉牌」「车牌」这类可随身携带的牌子不在名单里（不当陈设拦），
// 「工具架」「置物架」这类真陈设会被拦下。
const SCENE_DRESSING_RE =
  /(?:价目牌|价格牌|菜单牌|菜牌|门牌|招牌|告示牌|指示牌|广告牌|公示牌|横幅|海报|布告|货架|铁架|钢架|木架|衣架|置物架|酒柜|柜台|台面|长桌|方桌|圆桌|桌子|椅子|凳子|板凳|床铺|帘子|幕布|吊灯|灯箱|垃圾桶|纸箱|木箱|水桶|水缸|花盆|盆栽)$/;

export function isSceneDressing(name) {
  return SCENE_DRESSING_RE.test(String(name || "").trim());
}

// 道具分类枚举（用户定稿 2026-09-15：「道具可以按照分类来进行，一次性道具和多次需要锚定的道具，
// 在注册表里面」）：A3 设计道具时按跨段频次判定并落盘，P2 缺图清单与 A9 图片提示词优先读它。
export const PROP_ANCHOR_RECURRING = "recurring";
export const PROP_ANCHOR_ONE_OFF = "oneOff";

// 道具图该不该出（A9 缺图清单与 P2 缺失资产清单共用同一判据，避免像角色判据那样两端漂移）。
// 用户 2026-09-15 定稿：只有「反复出现（需锚定）」的道具才单独出白底单品设定图。判据是**跨段出现次数**：
//   ≥2 个分段 = recurring → 出单品图，作为跨段出图/视频的一致性锚点；
//   只出现在 1 个分段（哪怕该段有 3—5 个镜头）= oneOff → 不出单品图，改由视频模型现场生成。
// 为什么：同段内的一致性由这一次视频生成天然保证，单独出图能锚定的只有跨段——为一次性道具
// 出一张白底单品图没有任何锚定价值，只是白烧一次生图。
// 取值顺序：注册表里的分类字段（A3 判定时落盘，判据与 propSegmentCounts 同一份认名规则）优先；
// 字段缺失（老任务数据、手工写入的条目）才退回运行时统计 —— 老任务不能因为没这个字段就少出图或多出图。
// 也因此不看 interactive：旧闸门写成 recurring===true 时，recurring 由 A3 读 job.props 算、
// job.props 要等 A9 之后才推得出来 —— 实测 21 个道具全 false，一张道具图都没出。
export function needsPropImage(prop, segmentCount = 0) {
  if (!prop) return false;
  // 环境结构类一律不出单品图（它们属于场景卡/转场环境图，见上面注释）
  if (isEnvironmentFeature(prop.name)) return false;
  // 场景固定陈设同样一律不出单品图：它归场景卡（A3 会把它写进场景图的底图提示词），
  // 单独出图＝白底价目牌/废铁架被当参考图贴进画面（用户 2026-09-15 实测）
  if (isSceneDressing(prop.name)) return false;
  if (prop.anchor === PROP_ANCHOR_RECURRING) return true;
  if (prop.anchor === PROP_ANCHOR_ONE_OFF) return false;
  return Number(segmentCount) >= 2;
}

// 道具外观锚点：注册表字段叫 appearanceAnchor；旧的 job.props 口径叫 description。
// 消费端曾统一写成 prop.description —— 注册表里根本没有这个字段，取到的是空串，
// 于是就算生成了，提示词里的外观也是空的。
export function propAppearance(prop) {
  return String(prop?.appearanceAnchor || prop?.description || "").trim();
}

// 外貌规范化：去空白/标点后小写比较，用于判断角色外貌是否变化（不做语义 diff）。
export function normalizeAppearance(value) {
  return String(value || "")
    .replace(/[\s，,。.、；;：:！!？?（）()【】\[\]{}""''「」\-—_/\\|]/g, "")
    .toLowerCase();
}

// 角色图是否"外貌已过时"：图入库时存过 appearanceSnapshot，且与当前 cast 的外貌规范化后不等。
// 无快照（旧图）或当前无外貌信息时一律判"未过时"，保持向后兼容、绝不误伤。
export function characterImageStale(image, castByName) {
  if (!image || image.kind !== "character") return false;
  const snapshot = String(image.appearanceSnapshot || "");
  if (!snapshot) return false;
  const label = String(image.label || "").trim();
  if (!label) return false;
  let castInfo = castByName.get(label);
  if (!castInfo) {
    for (const alias of assetAliases(label)) {
      if (castByName.has(alias)) {
        castInfo = castByName.get(alias);
        break;
      }
    }
  }
  const current = String(castInfo?.appearance || "");
  if (!current) return false;
  return normalizeAppearance(snapshot) !== normalizeAppearance(current);
}
