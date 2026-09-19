import crypto from "node:crypto";
import { CHARACTER_ACTION_NAMES, actionLabel } from "../../shared/characterActions.js";

// 位置就位布局（P4「开场帧·位置图」）的全部数据形态＝「每个人一句自然语言就位描述」，
// 不含任何坐标与朝向角度。为什么把坐标/角度整套拿掉（2026-09-15 定稿）：
//  1) 事故实证：布局数据里写 pose=lying + lyingFace=up（仰卧脸朝上），同一版提示词正文却写
//     「宗馨薇俯卧在铁台中央空区上，后脑贴着台面」——图说仰卧、字说俯卧，模型折中成侧躺，
//     视频首帧姿势全错。同一件事存在两套表述（数值 + 文字）时，冲突不可避免，这是混乱的根源。
//  2) 坐标的下游（2D 标注底图、3D 白膜人偶、相机拟合、门洞几何校验）已整体摘除，见
//     docs/开发调研报告_2026-09-08.md：「白膜链整体搁置，正式生产走图片记忆模式」「3D 白膜/运镜系列
//     （Block3DEditor、WhiteMembraneConfirmModal…）｜❌ 未迁移——建议不迁」。没有消费者之后，
//     x/y/rotation 只剩给合成模型添乱的作用。
// 留下的是"人说话能说清、且真有人消费"的部分：人物数量硬约束、逐人就位描述、人物↔参考图绑定、
// 纵深层级用文字、姿势只写大类、离地高度只作自然语言。
const POSE_OPTIONS = ["standing", "lying", "sitting"];

// 动作归一化：只认动作目录里的合法名；躺姿不套动画（躺姿只由就位描述控制），坐姿缺省坐待机。
function normalizeAction(value, pose) {
  const raw = String(value || "").trim();
  if (pose === "lying") return null;
  if (CHARACTER_ACTION_NAMES.includes(raw)) return raw;
  if (pose === "sitting") return "Sitting_Idle_Loop";
  return "Idle_Loop";
}

function normalizePose(value) {
  const raw = String(value || "").toLowerCase();
  if (POSE_OPTIONS.includes(raw)) return raw;
  if (/躺|卧/.test(String(value || ""))) return "lying";
  if (/坐/.test(String(value || ""))) return "sitting";
  return "standing";
}

function poseLabel(pose) {
  if (pose === "lying") return "躺";
  if (pose === "sitting") return "坐";
  return "站";
}

// 结构化就位数据归一化。不再要求 x/y（坐标已从链路移除，要求坐标会让新布局被判无效），
// 只保留：人物名、就位描述、姿势、参考图标签、是否门内、动作。anchors 只留 {name,type} 名称清单。
export function normalizePositionLayout(raw, knownCharacters = []) {
  if (!raw || typeof raw !== "object") return null;
  const rawCharacters = Array.isArray(raw.characters) ? raw.characters : [];
  if (!rawCharacters.length) return null;
  const seen = new Set();
  const characters = [];
  for (const item of rawCharacters.slice(0, 6)) {
    const name = String(item?.name || item?.character || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const pose = normalizePose(item?.pose);
    const action = normalizeAction(item?.action, pose);
    const insideDoorRaw = item?.insideDoor;
    const insideDoor = insideDoorRaw === true || insideDoorRaw === "true" || insideDoorRaw === 1;
    characters.push({
      name,
      // 就位描述是这一步的产物本体（"贴在右墙操作台前站着，面向画面深处的门洞"）。
      // 旧数据的 x/y/rotation/lyingFace 等字段在这里一律丢弃——它们只会在下游提示词里跟文字描述打架。
      placement: String(item?.placement || item?.position || "").trim(),
      pose,
      refLabel: String(item?.refLabel || "").trim(),
      ...(action ? { action } : {}),
      ...(insideDoor ? { insideDoor: true } : {}),
    });
  }
  if (!characters.length) return null;
  // 一条就位描述都没有＝这份布局对下游没有任何信息量（位置图这一步的内容就是描述本身）：
  // 直接返回 null，让调用方退回纯文字布局，而不是把空布局当权威落库。
  if (!characters.some((item) => item.placement)) return null;
  const missing = knownCharacters.filter((name) => !seen.has(name));
  const anchors = (Array.isArray(raw.anchors) ? raw.anchors : [])
    .map((item) => {
      const name = String(item?.name || "").trim();
      if (!name) return null;
      const type = String(item?.type || "").trim();
      return type ? { name, type } : { name };
    })
    .filter(Boolean)
    .slice(0, 32);
  const brief = String(raw.layoutBrief || raw.brief || "").trim();
  return { characters, anchors, missing, ...(brief ? { brief } : {}) };
}

// 位置图幂等指纹：只由「逐人就位描述 + 绑定的场景底图」决定。
// 为什么不再掺坐标：坐标已从链路移除；且实测坐标数值每轮都抖（同一个人 46%→52%），
// 拿它当指纹会把同一份布局判成"变了"→删掉人工确认过的位置图重烧一遍。
// 现在只要就位描述与场景底图没变，人工确认过的位置图就直接复用。
export function positionFingerprint(layout, sceneImageId) {
  if (!layout || !Array.isArray(layout.characters)) return null;
  const parts = [
    String(sceneImageId || ""),
    ...layout.characters.map((item) =>
      [item.name, item.placement || "", item.pose || "", item.refLabel || ""].join("|"),
    ),
  ];
  return crypto.createHash("md5").update(parts.join(";;")).digest("hex").slice(0, 12);
}

// 布局 → 给合成/校验模型看的自然语言就位描述（提示词与视觉校验共用同一段文字，
// 避免出现"图按一套说、字按另一套说"的双表述——那正是姿势事故的根因）。
// 优先用逐人 placement；一条都没有时退回 layoutBrief。
export function layoutToText(layout) {
  if (!layout) return "";
  const lines = (Array.isArray(layout.characters) ? layout.characters : []).map((item) => {
    const placement = String(item.placement || "").trim();
    const actionText = item.action ? `，动作：${actionLabel(item.action)}` : "";
    const refText = item.refLabel ? `，对应参考图「${item.refLabel}」` : "";
    return placement
      ? `${item.name}：${placement}${actionText}${refText}`
      : `${item.name}：${poseLabel(item.pose)}姿（就位描述缺失，按布局描述摆放）${actionText}${refText}`;
  });
  if (!lines.length) return String(layout.brief || "").trim();
  const anchorNames = (layout.anchors || []).map((item) => item.name).filter(Boolean);
  return [
    lines.join("；"),
    anchorNames.length ? `场景参照物：${anchorNames.join("、")}` : "",
    layout.brief ? `布局概述：${layout.brief}` : "",
  ]
    .filter(Boolean)
    .join("；");
}
