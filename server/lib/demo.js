import fs from "node:fs/promises";
import path from "node:path";
import { splitUnits, extractUnits } from "./text.js";
import { fallbackImagePrompts } from "./imagePrompts.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectMode(text) {
  const value = text || "";
  if (/九宫格|分镜|关键画面/.test(value)) return "九宫格";
  const actionWords = ["打", "斗", "战", "攻击", "闪避", "格挡", "刀", "剑", "拳", "枪", "追", "撞", "踢", "击中", "反击"];
  const hits = actionWords.filter((word) => value.includes(word)).length;
  if (hits >= 2) return "武戏";
  return "文戏";
}

function shortLabel(text, max = 12) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const PALETTE = [
  ["#0f766e", "#0b3b38"],
  ["#b45309", "#4b2205"],
  ["#334155", "#111827"],
  ["#9d174d", "#3f071f"],
  ["#1d4ed8", "#0b1d4d"],
];

const KIND_LABELS = {
  character: "角色",
  scene: "场景",
  prop: "道具",
  grid: "九宫格",
  startFrame: "起始帧",
  lastFrame: "尾帧/连续性",
  other: "其他",
};

export async function demoSegmentStory(story, duration = 8) {
  const units = splitUnits(story);
  if (!units.length) throw new Error("故事内容为空，无法分段");
  const groupSize = duration <= 5 ? 3 : duration <= 8 ? 4 : 6;
  const segments = [];
  for (let i = 0; i < units.length; i += groupSize) {
    const startUnit = i + 1;
    const endUnit = Math.min(i + groupSize, units.length);
    const storyText = extractUnits(units, startUnit, endUnit);
    const mode = detectMode(storyText);
    segments.push({
      id: `seg_${segments.length + 1}`,
      title: shortLabel(storyText, 10),
      summary: shortLabel(storyText, 54),
      mode,
      imagePrompts: fallbackImagePrompts({ storyText, summary: shortLabel(storyText, 54) }, mode),
      durationSeconds: duration,
      startUnit,
      endUnit,
      characters: [],
      scene: "",
      sceneDurationSeconds: null,
      primaryCamera: "主视角",
      camera: "主视角",
      contentType: "动作",
      tailFramePrediction: "环绕镜头收束，人物姿态延续、机位推进到近景",
      startTime: "00:00",
      endTime: `00:0${duration}`,
      shots: [
        {
          index: 1,
          camera: "主视角",
          cameraDesc: "",
          startTime: "00:00",
          endTime: `00:0${duration}`,
          action: storyText,
        },
      ],
      characterPositions: [],
      endingPositions: [],
      stateChanges: [],
      nextStateSummary: "",
      imageIds: [],
      imageUsage: {},
      needsLastFrame: segments.length > 0,
      storyText,
    });
  }
  return segments;
}

export async function demoSegmentStoryWithDelay(story, duration) {
  await sleep(700);
  return demoSegmentStory(story, duration);
}

export function demoScenePrompt({ segment, imageList, continuityMode = null, useRef = false }) {
  const imageOrder = imageList
    .filter((image) => image.kind !== "startFrame" && image.kind !== "lastFrame")
    .slice(0, 4)
    .map((image, index) => ({
      id: image.id,
      usage: `${image.label || `参考图${index + 1}`}${image.kind === "grid" ? "作为九宫格时序、构图与画面状态参考" : "作为人物、场景与视觉参考"}（${KIND_LABELS[image.kind] || image.kind || "其他"}）`,
    }));
  const mode = segment.mode || "文戏";
  const duration = segment.durationSeconds || 10;
  const continuityUsage =
    continuityMode === "start"
      ? "the user-provided first-frame image. It is fully referenced at 0.00 seconds and must be the actual opening frame."
      : continuityMode === "continuation"
        ? "the previous segment's last frame. It is a continuity reference only; character positions and action trajectories continue from it, but it must never be the final frame."
        : null;
  const referenceDefinitions = imageOrder
    .map(
      (item, index) =>
        `<Picture ${index + (useRef ? 2 : 1)}> is ${item.usage}.`,
    )
    .join("\n");
  const continuityDefinition = continuityUsage
    ? `<Picture 1> is ${continuityUsage}`
    : "";
  const summaryType = continuityMode === "start" ? "[reference generation + keyframe completion]" : "[reference generation]";
  const promptBody = [
    "subject_definitions:",
    continuityDefinition,
    referenceDefinitions,
    "",
    "summary:",
    `${summaryType} The target video is a ${duration}-second ${mode} clip. ${continuityUsage || "Reference images lock character, scene, costume, and prop identity."}`,
    "",
    "retention_analysis:",
    continuityMode === "start"
      ? "<Picture 1> ([Shot 1] first frame): fully_preserved - the opening composition, subject position, clothing, and environment are preserved."
      : continuityMode === "continuation"
        ? "<Picture 1> (continuity reference): partially_preserved - character position and action trajectory carry over, while the camera, framing, and final state are newly designed."
        : "",
    imageOrder.map((item, index) => `<Picture ${index + (useRef ? 2 : 1)}>: fully_preserved - ${item.usage}`).join("\n"),
    "",
    "detailed_description:",
    `The target video is in a restrained cinematic style. [Shot 1] A ${mode === "武戏" ? "medium-wide action shot" : "medium shot"} establishes ${imageOrder.map((item) => `the subject of <Picture ${imageOrder.indexOf(item) + (useRef ? 2 : 1)}>`).join(" and ") || "the scene"} with natural pacing and one clear change. ${continuityMode === "continuation" ? "The characters continue from the previous tail frame, but the final 0.5 seconds settle into a new pose and composition." : ""} ${continuityMode === "start" ? "The opening fully matches <Picture 1> at 0.00 seconds, then develops forward." : ""} The shot leaves room to breathe and ends in a state that can continue into the next segment.`,
    "",
    "overall_soundscape:",
    "Quiet room tone with natural movement sounds matching the visible actions.",
    "",
    "non_diegetic_music:",
    "N/A",
  ]
    .filter((line) => line !== "")
    .join("\n");
  return {
    mode,
    imageOrder,
    startFrameRequired: continuityMode === "start" && useRef,
    continuityFrameUsed: Boolean(useRef),
    promptBody,
    notes: "演示模式生成的简化 Ref2VA 提示词，接入真实 LLM 后会按官方六段格式生成完整版本。",
  };
}

export async function writeDemoArtifacts(jobDir, segmentIndex, segment, scenePrompt) {
  const demoDir = path.join(jobDir, "demo");
  await fs.mkdir(demoDir, { recursive: true });
  const index = String(segmentIndex).padStart(2, "0");
  const color = PALETTE[(segmentIndex - 1) % PALETTE.length];
  const mode = scenePrompt.mode || segment.mode || "文戏";
  const title = xmlEscape(segment.title || `片段 ${index}`);
  const summary = xmlEscape(segment.summary || "");

  const videoSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <rect width="1280" height="720" fill="${color[1]}"/>
  <rect x="96" y="96" width="1088" height="528" rx="10" fill="${color[0]}"/>
  <circle cx="160" cy="168" r="26" fill="#f8fafc" opacity="0.92"/>
  <polygon points="150,154 184,168 150,182" fill="${color[1]}"/>
  <text x="160" y="250" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="30" font-weight="700">DEMO 片段 ${index}</text>
  <text x="160" y="306" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="42" font-weight="700">${title}</text>
  <text x="640" y="420" text-anchor="middle" fill="#d1fae5" font-family="sans-serif" font-size="22">${summary}</text>
  <text x="640" y="486" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="20">${mode} · ${segment.durationSeconds || 8} 秒 · 16:9 · 2K · 原生立体声</text>
  <rect x="360" y="548" width="560" height="10" rx="5" fill="#f8fafc" opacity="0.25"/>
  <rect x="360" y="548" width="196" height="10" rx="5" fill="#f59e0b"/>
  <text x="640" y="612" text-anchor="middle" fill="#e2e8f0" font-family="sans-serif" font-size="16">MiniMax H3 连续剧情 · 演示输出</text>
</svg>`;

  const lastFrameSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <rect width="1280" height="720" fill="${color[1]}"/>
  <rect x="96" y="96" width="1088" height="528" rx="10" fill="${color[0]}"/>
  <text x="640" y="220" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="44" font-weight="700">片段 ${index} 尾帧</text>
  <text x="640" y="306" text-anchor="middle" fill="#d1fae5" font-family="sans-serif" font-size="22">${summary}</text>
  <text x="640" y="386" text-anchor="middle" fill="#f59e0b" font-family="sans-serif" font-size="20">将作为下一片段连续性参考</text>
  <text x="640" y="472" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="18">${mode} · ${segment.durationSeconds || 8} 秒</text>
</svg>`;

  const videoName = `video_seg_${index}.svg`;
  const frameName = `last_frame_seg_${index}.svg`;
  await fs.writeFile(path.join(demoDir, videoName), videoSvg, "utf8");
  await fs.writeFile(path.join(demoDir, frameName), lastFrameSvg, "utf8");
  return {
    videoPath: path.join(demoDir, videoName),
    lastFramePath: path.join(demoDir, frameName),
    videoUrl: `/media/jobs/${path.basename(jobDir)}/demo/${videoName}`,
    lastFrameUrl: `/media/jobs/${path.basename(jobDir)}/demo/${frameName}`,
  };
}
