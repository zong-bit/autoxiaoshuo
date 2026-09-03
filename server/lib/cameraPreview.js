import { chatJson } from "./llm.js";
import { layoutToFloorText } from "./blocking.js";

export const CAMERA_REF_FILE_PREFIX = "camera_seg";

export function parseTimeToSeconds(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const match = text.match(/^(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (match) {
    return Number(match[1]) * 60 + Number(match[2]) + (match[3] ? Number(`0.${match[3]}`) : 0);
  }
  return fallback;
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 100) / 100));
}

const MOVE_OPTIONS = ["固定", "推近", "拉远", "左移", "右移", "上摇", "下摇", "环绕", "跟拍"];

function normalizeCamState(raw, validTargets, fallbackTarget) {
  const source = raw && typeof raw === "object" ? raw : {};
  const target = validTargets.includes(String(source.target || "").trim())
    ? String(source.target).trim()
    : fallbackTarget;
  return {
    target,
    azimuth: clampNumber(source.azimuth, 0, 360, 0),
    height: clampNumber(source.height, 0.5, 8, 1.5),
    distance: clampNumber(source.distance, 1.2, 14, 3),
    fov: clampNumber(source.fov, 18, 85, 42),
  };
}

export function normalizeCameraPlan(raw, { duration, layout }) {
  const fallbackDuration = Math.min(60, Math.max(3, Number(duration) || 10));
  const charNames = (layout?.characters || []).map((item) => item.name);
  const anchorNames = (layout?.anchors || []).map((item) => item.name);
  const validTargets = [...charNames, ...anchorNames, "场景中心"];
  const fallbackTarget = charNames[0] || anchorNames[0] || "场景中心";

  const rawShots = (Array.isArray(raw?.shots) ? raw.shots : []).filter(
    (item) => item && typeof item === "object",
  );
  const timeline = rawShots.map((item) => ({
    item,
    startSec: clampNumber(item.startSec, 0, fallbackDuration, null),
    endSec: clampNumber(item.endSec, 0, fallbackDuration, null),
  }));
  // 严格校验：时长过短/缺时间/相邻重叠都视为时间轴不可信，改为按各镜意图时长等比重排，
  // 绝不丢弃镜头——丢弃会让整段只剩一个镜头从头持续到尾。
  let trusted = true;
  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i];
    if (entry.startSec == null || entry.endSec == null || entry.endSec - entry.startSec < 0.4) {
      trusted = false;
      break;
    }
    if (i > 0 && entry.startSec < timeline[i - 1].endSec - 0.15) {
      trusted = false;
      break;
    }
  }
  if (timeline.length && !trusted) {
    const weights = timeline.map((entry) =>
      entry.startSec != null && entry.endSec != null && entry.endSec - entry.startSec > 0
        ? entry.endSec - entry.startSec
        : 1,
    );
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || 1;
    let cursor = 0;
    for (let i = 0; i < timeline.length; i += 1) {
      const span = (weights[i] / totalWeight) * fallbackDuration;
      const startSec = cursor;
      const endSec =
        i === timeline.length - 1 ? fallbackDuration : Math.min(fallbackDuration, cursor + span);
      timeline[i].startSec = startSec;
      timeline[i].endSec = Math.max(startSec + 0.1, endSec);
      cursor = timeline[i].endSec;
    }
  }
  const shots = [];
  for (const entry of timeline) {
    const item = entry.item;
    if (entry.startSec == null || entry.endSec == null || entry.endSec - entry.startSec < 0.1) continue;
    const from = normalizeCamState(item.from, validTargets, fallbackTarget);
    const to = item.to ? normalizeCamState(item.to, validTargets, from.target) : { ...from };
    const move = MOVE_OPTIONS.includes(String(item.move || "").trim())
      ? String(item.move).trim()
      : "固定";
    shots.push({
      camera: String(item.camera || `镜头${shots.length + 1}`).slice(0, 24),
      startSec: entry.startSec,
      endSec: entry.endSec,
      move,
      from,
      to,
      note: String(item.note || "").slice(0, 80),
    });
  }
  if (!shots.length) {
    shots.push({
      camera: "镜头1",
      startSec: 0,
      endSec: fallbackDuration,
      move: "固定",
      from: { target: fallbackTarget, azimuth: 0, height: 1.5, distance: 3, fov: 42 },
      to: { target: fallbackTarget, azimuth: 0, height: 1.5, distance: 3, fov: 42 },
      note: "未生成机位方案，默认全景固定镜头",
    });
  }
  // 首镜对齐 0、末镜对齐总时长，中间缺口由相邻镜自然衔接（播放时按最近镜兜底）。
  shots[0].startSec = 0;
  shots[shots.length - 1].endSec = fallbackDuration;
  return { duration: fallbackDuration, targets: validTargets, shots };
}

export function cameraPlanSummary(plan) {
  if (!plan?.shots?.length) return "";
  return plan.shots
    .map(
      (shot, index) =>
        `${index + 1}. ${shot.camera} ${shot.startSec.toFixed(1)}-${shot.endSec.toFixed(1)}s ${shot.move}·对准${shot.from.target}·${shot.from.distance}m→${shot.to.distance}m${shot.note ? `（${shot.note}）` : ""}`,
    )
    .join("\n");
}

export function buildCameraMessages({ segment, layout, duration }) {
  const rawShots = Array.isArray(segment?.shots) ? segment.shots : [];
  const shotsText = rawShots.length
    ? rawShots
        .map(
          (shot, index) =>
            `- 第${index + 1}镜 ${shot.camera || "主视角"} ${parseTimeToSeconds(shot.startTime, (duration / (rawShots.length + 1)) * index).toFixed(1)}s-${parseTimeToSeconds(shot.endTime, (duration / (rawShots.length + 1)) * (index + 1)).toFixed(1)}s：${shot.cameraDesc || "机位未说明"}`,
        )
        .join("\n")
    : `- 第1镜 主视角 0.0s-${duration.toFixed(1)}s：${segment?.cameraDesc || "未提供机位描述，按剧情自行设计"}`;
  const charNames = (layout?.characters || []).map((item) => item.name);
  const anchorNames = (layout?.anchors || []).map((item) => item.name);
  const targets = [...charNames, ...anchorNames, "场景中心"];

  const system = `你是3D白膜预演的相机编排师。任务：把分段镜头的自然语言机位描述转换为结构化相机关键帧，供 three.js 白膜场景实时预演与录制导出。
场景约定：白膜场景为10×10米平面，观众视角固定——方位角 azimuth 0=相机在观众侧（画面下方）正对场景深处，90=画面右侧，180=画面深处反向看观众，270=画面左侧。
每个镜头输出一组起止相机状态（from/to），相机始终看向 target（人物优先看头部高度）：
- target：镜头对准的对象，必须从名单选择（人物名/参照物名/场景中心）
- azimuth：相机绕目标的水平方位角（0-360 度）
- height：相机离地高度（米）——平视1.4-1.6；低角度0.3-0.9；俯拍2.5-5；顶视5-7
- distance：相机到目标的距离（米），由景别决定——特写0.8-1.3、近景1.4-2、中景2.2-3.4、全景3.6-5.5、远景6-10
- fov：视场角（度）35-55，默认42，景别越近取越小
运动方式 move 从 固定/推近/拉远/左移/右移/上摇/下摇/环绕/跟拍 中选择，运动体现在 from→to 的差值：
- 固定镜头 to=from（完全相同）
- 推近 to.distance 比 from 小 0.5-2 米；拉远反之
- 左移/右移 azimuth 变化 15-45 度（distance/height 保持）
- 环绕 azimuth 变化 60-180 度（distance/height 保持）
- 上摇/下摇 height 变化 0.5-2 米（distance/azimuth 保持）
硬规则：
1. 镜头数量、顺序、起止时间必须与输入镜头列表一一对应：输入有 N 个镜头就必须输出 N 个镜头，禁止把多个镜头合并成一个长镜头；首镜 startSec=0，末镜 endSec=总时长，相邻镜首尾相接不重叠
2. 机位必须忠实 cameraDesc 原文：原文写明的角度、景别、运动方向是铁律；原文没写运动就是固定镜头，禁止发明原文没有的运镜
3. 结合人物站位选择 azimuth，让目标人物的面部可见：人物俯视朝向 0=朝深处（背对观众）、180=朝观众侧（正对镜头）——人物朝观众侧时相机 azimuth 取 0±60 能拍到脸；人物朝深处时相机 azimuth 需取 180 附近才是正面，禁止把相机放在人物俯视朝向的同侧拍后脑勺（除非原文明确要求背面镜头）
4. 相机不得穿墙：场景约10×10米，target 距场景边缘 + distance 不得超过 6 米
5. 躺姿人物用中近距离（1.2-2.5米）且 height 1.2-2.5，俯拍能同时看清躺姿轮廓
6. 相机离地高度不得低于 0.5 米，distance 不得小于 1.2 米（白膜地面会挡住贴地镜头）
只输出 JSON：
{
  "shots": [
    {"camera": "A机", "startSec": 0, "endSec": 3.5, "target": "宗馨薇", "move": "推近",
     "from": {"azimuth": 15, "height": 1.5, "distance": 3.2, "fov": 42},
     "to": {"azimuth": 15, "height": 1.5, "distance": 2.2, "fov": 40},
     "note": "平视缓推至中景"}
  ]
}`;
  const user = [
    `本段总时长：${duration} 秒`,
    layout ? `人物站位与参照物（3D 白膜按此俯视平面图摆放，机位方位以此为准）：\n${layoutToFloorText(layout)}` : "人物站位：未提供（按默认中心站位处理）",
    `target 名单（只能从中选择）：${targets.join("、")}`,
    `镜头列表（起止秒已换算）：`,
    shotsText,
    `分段剧情概要（辅助理解镜头意图）：${String(segment?.summary || segment?.title || "").slice(0, 200)}`,
  ]
    .filter(Boolean)
    .join("\n");
  return { system, user };
}

export async function describeCameraPlan({ settings, signal, segment, layout }) {
  const duration = Math.min(60, Math.max(3, Number(segment?.durationSeconds) || 10));
  const { system, user } = buildCameraMessages({ segment, layout, duration });
  const inputShotCount = (Array.isArray(segment?.shots) ? segment.shots : []).filter(Boolean).length;
  let parsed = await chatJson({ system, user, settings, signal });
  let plan = normalizeCameraPlan(parsed, { duration, layout });
  for (let attempt = 1; attempt <= 2 && inputShotCount >= 2 && plan.shots.length < inputShotCount; attempt += 1) {
    if (signal?.aborted) break;
    const feedback = `上一次输出只有 ${plan.shots.length} 个镜头，但输入镜头列表有 ${inputShotCount} 个镜头。必须逐一对应输出 ${inputShotCount} 个镜头（shots 数组长度 = ${inputShotCount}），禁止合并成一个从头到尾的长镜头。重新输出完整 JSON。`;
    parsed = await chatJson({ system, user: `${user}\n\n【修正要求】\n${feedback}`, settings, signal });
    const nextPlan = normalizeCameraPlan(parsed, { duration, layout });
    if (nextPlan.shots.length > plan.shots.length) plan = nextPlan;
    if (plan.shots.length >= inputShotCount) break;
  }
  return plan;
}
