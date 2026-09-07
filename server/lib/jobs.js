import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { serverInfoLine } from "./serverInfo.js";
import { loadSettings, UPLOADS_DIR, DATA_DIR, JOBS_DIR, resolveOutputDir } from "./settings.js";
import { listImages } from "./store.js";
import {
  splitUnits,
  extractUnits,
  chunkUnits,
  extractDialogueLines,
  extractDialogueDetails,
  extractDialogueDelivery,
  isDialogueCandidate,
  pickCharacterImage,
  formatDialogueLine,
  dialogueModeOf,
} from "./text.js";
import { chatJson, chatJsonLogic, cancelActiveLlmRequests } from "./llm.js";
import * as agent from "./agent.js";
import {
  segmentationSystem,
  segmentationUser,
  basicSegmentationSystem,
  basicSegmentationUser,
  enrichSystem,
  enrichUser,
  promptSystem,
  promptUser,
} from "./prompts.js";
import { demoSegmentStoryWithDelay, demoScenePrompt, writeDemoArtifacts } from "./demo.js";
import { ComfyClient } from "./comfy.js";
import { buildWorkflow, requiredVideoModels, bypassModelAttentionBackend } from "./workflow.js";
import { gpuGroupForUrl, withGpuQueue } from "./gpuQueue.js";
import { extractProcessFrames, cleanupProcessFrames } from "./frames.js";
import { listAudioAssets, AUDIO_UPLOADS_DIR } from "./audioStore.js";
import { normalizeImagePrompts } from "./imagePrompts.js";
import { expandSegments } from "./expansion.js";
import { parseScreenplay, detectScreenplay } from "./screenplay.js";
import { runImageWorkflow, repairTailFrameFile, imageNodeCountFor } from "./imageWorkflows.js";
import { addImage, removeImage, updateImage } from "./store.js";
import { extractGlobalNotes, isFreeCameraMode } from "./notes.js";
import {
  normalizeBlockingLayout,
  blockingFingerprint,
  renderAnnotatedBase,
  ensureTempDir,
  tempAnnotatedPath,
  layoutToText,
  constrainDoorLayout,
} from "./blocking.js";
import { renderBlockOverlayFile, overlayColorLegend } from "./blockingRender.js";
import {
  describeOpeningLayout,
  describeLayoutFromPositionImage,
  describeCharacterGeometry,
  verifyPositionImage,
  verifyWithRetry,
  buildPositionPrompt,
  buildPositionFramePrompt,
  runPositionSynthesis,
  judgePositionCandidates,
} from "./positionImage.js";
import { ensureTrellisScene, ensureTrellisCharacter, ensureCharacterRig } from "./trellis.js";
import { runTechnicalQc, extractVideoFrame, splitVideoSegment, extractAudioFromVideo, probeVideo } from "./qc.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForComfyReady(settings, signal, timeoutMs = 180000, baseUrl = null) {
  const client = new ComfyClient(baseUrl || settings.comfyui.baseUrl);
  const deadline = Date.now() + timeoutMs;
  while (!signal?.aborted) {
    const status = await client.status();
    if (status.ok) return true;
    if (Date.now() >= deadline) return false;
    await sleep(3000);
  }
  return false;
}

// 场景链：连续用“上一段尾帧 + 运动上下文”串起来的分段是一条链；
// 链首（newScene 段或断点起点）不依赖上一段，可独立分配到任意渲染节点并发执行。
function sceneKeyOf(segment) {
  const raw = String(segment?.scene || "").trim();
  const marker = raw.match(/^(场景[一二三四五六七八九十百\d]+)\s*[：:]/);
  return marker ? marker[1] : raw;
}

function sceneReallyChanges(previous, segment) {
  if (segment?.newScene !== true) return false;
  if (segment?.timeSkip) return true;
  return sceneKeyOf(segment) !== sceneKeyOf(previous);
}

// 场景名 → 场景图匹配。必须精确优先、其余按长度差最小排序：
// 双向裸包含会因前缀关系串场景（如第一段「黑市义体铺」被第二段「黑市义体铺内室」的图
// 抢先匹配——label.includes("黑市义体铺") 为 true），导致开场白膜建在错的图上。
function matchSceneImage(images, sceneName) {
  const key = String(sceneName || "").toLowerCase().trim();
  if (!key) return null;
  const candidates = [];
  for (const image of images || []) {
    if (image?.kind !== "scene") continue;
    const label = String(image.label || "").toLowerCase().trim();
    if (!label) continue;
    if (label === key) return image;
    if (label.includes(key) || key.includes(label)) candidates.push({ image, label });
  }
  if (!candidates.length) return null;
  candidates.sort(
    (a, b) => Math.abs(a.label.length - key.length) - Math.abs(b.label.length - key.length),
  );
  return candidates[0].image;
}

function buildSceneChains(segments, startIndex, singleSegment, useLastFrame) {
  const chains = [];
  const start = Math.max(0, Number(startIndex) || 0);
  const endExclusive = singleSegment ? start + 1 : segments.length;
  let current = null;
  for (let i = start; i < endExclusive && i < segments.length; i += 1) {
    const segment = segments[i];
    const isChainStart =
      !current ||
      i === start ||
      sceneReallyChanges(i > 0 ? segments[i - 1] : null, segment) ||
      !useLastFrame;
    if (isChainStart) {
      current = { start: i, indices: [i] };
      chains.push(current);
    } else {
      current.indices.push(i);
    }
  }
  return chains;
}

// 正片段实测：3080ti 上 10 秒段约 60 分钟（dual 两段式），旧估算 47 分钟会误杀；
// 极速约 0.4 分钟/秒。超时后会先取消 ComfyUI 僵尸任务再重试。
// refVideoSeconds：动作迁移注入的参考视频秒数——240 帧（秒×24）参考视频要做全帧
// VAE 编码 + 采样期参考注意力，3080Ti 实测 10 秒段裸生成 ~14 分钟会撞 fast 档超时
// 被误杀（GPU 仍 100% 计算中），按 2 分钟/参考秒加预算。
function estimateSegmentTimeoutMs(settings, durationSeconds, refVideoSeconds = 0) {
  const duration = Math.max(2, Number(durationSeconds) || 10);
  const quality = settings?.generation?.quality === "fast" ? "fast" : "final";
  const refExtra = Math.max(0, Number(refVideoSeconds) || 0) * 2;
  const minutes = quality === "fast"
    ? duration * 0.8 + 6 + refExtra
    : duration * 7 + 20 + refExtra;
  return Math.round(minutes * 60 * 1000);
}

const PERSIST_FIELDS = [
  "id", "createdAt", "updatedAt", "status", "story", "notes", "images",
  "settings", "options", "segments", "currentSegmentIndex", "currentPrompt",
  "currentPromptConstraintsLength",
  "currentRefs", "results", "initialStartFramePath", "initialStartFrameUrl", "positionAnchorImage",
  "scenePositionAnchors",
  "awaitingWhiteMembraneConfirms",
  "lastFramePath", "lastFrameFileUrl", "lastVideoPath", "lastVideoFileUrl",
  "progress", "error", "cancelled", "voiceRefComfyNames", "comfyProgress",
  "agentState", "agentStopped",
];

// 视觉模型单次调用最多携带的图片张数：抽帧校验预留 4 张给上下文/参考图，
// 剩余额度按每秒 1 帧给到本段过程帧（15s 段最多 15 帧）。
const MAX_VISION_IMAGES = 24;

const CAMERA_REF_EXTENSIONS = [".mp4", ".mov", ".webm", ".avi", ".mkv"];

const CAMERA_REF_HEADER =
  "Camera reference instruction: <Video 1> is the approved fast-draft render of this exact segment. Use it ONLY as a camera and shot-progression reference: closely follow its camera positions, angles, movement trajectories, shot timing and composition progression. It was rendered at low quality (few sampling steps, low resolution): do NOT reproduce its blur, noise, color shift, compression artifacts or missing details. Character identity, clothing, scene layout and lighting quality come from the <Picture N> references and the prompt text below, rendered at full quality.\n\n运镜参考指令：<Video 1> 是本段已验证通过的极速草稿。仅作为运镜与镜头推进参考：紧密跟随它的机位位置、角度、运动轨迹、切镜时机与构图推进。它是低步数低分辨率草稿，不要复现它的模糊、噪点、色偏、压缩痕迹或缺损细节；人物身份、服装、场景布局与光线质感以 <Picture N> 参考图和下方提示词为准，按全画质渲染。\n\n";

const PREVIEW_REF_HEADER =
  "Camera preview reference instruction: <Video 1> is a 3D grey-block animatic (white-model previz) of this exact segment. Use it ONLY as a camera and shot-progression reference: closely follow its camera positions, angles, movement trajectories, cut timing and composition progression. It is rendered with untextured grey models — do NOT reproduce its monochrome grey look, simplified mannequin figures, box furniture or missing lighting/material detail. Character identity, clothing, scene layout and lighting come from the <Picture N> references and the prompt text below, rendered at full quality.\n\n运镜预演参考指令：<Video 1> 是本段的3D白膜预演视频（灰色未着色模型动画）。仅作为运镜与镜头推进参考：紧密跟随它的机位位置、角度、运动轨迹、切镜时机与构图推进。它是灰色白膜——不要复现灰色单色外观、简化人偶、方块家具或缺失的光影材质细节；人物身份、服装、场景布局与光线质感以 <Picture N> 参考图和下方提示词为准，按全画质渲染。\n\n";

function isCameraRefSource(source) {
  return String(source || "").startsWith("camera");
}

function extractSpatialBrief(text) {
  const source = String(text || "").trim();
  if (!source) return "";
  const keywordMatch = source.match(/(?:空间总览|空间布局|场景布局|空间关系铁律|布局[:：])/);
  if (keywordMatch && keywordMatch.index !== undefined) {
    let block = source.slice(keywordMatch.index);
    const nextHeading = block.slice(1).search(/\n#{1,4}\s/);
    if (nextHeading > 0) block = block.slice(0, nextHeading + 1);
    return block.replace(/\s+/g, " ").trim().slice(0, 420);
  }
  return source.replace(/\s+/g, " ").trim().slice(0, 220);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sanitizeFileName(value) {
  return String(value || "")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "片段";
}

function cleanDialogueText(value) {
  const cleaned = String(value || "")
    .replace(/<d>|<\/d>/gi, "")
    .replace(/^\s*(?:zh|中|Z|H|]|[ABCD]机)[：:，,\s]*/i, "")
    .trim();
  return isDialogueCandidate(cleaned) ? cleaned : "";
}

function contentFitIssue(segment, rawShots) {
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const dialogueLines = Array.isArray(segment.dialogueLines) ? segment.dialogueLines : [];
  const shotDialogues = shots
    .map((shot) => stripVoiceoverMark(cleanDialogueText(shot.dialogue)).replace(/\s+/g, ""))
    .filter(Boolean);
  const dialogueCount = new Set([
    ...dialogueLines.map((line) => stripVoiceoverMark(line).replace(/\s+/g, "")),
    ...shotDialogues,
  ]).size;
  const actionCount = Array.isArray(segment.stateChanges)
    ? segment.stateChanges.filter((item) => item.character && (item.from || item.to || item.action)).length
    : 0;
  const contentType = segment.contentType || "动作";
  const durationLabel = `${Number(segment.durationSeconds) || 10} 秒`;
  if (contentType === "台词" && dialogueCount > 2) {
    return `本段为台词段，包含 ${dialogueCount} 句台词，超过 ${durationLabel}合理容量`;
  }
  if (contentType === "动作" && actionCount > 2) {
    return `本段为动作段，包含 ${actionCount} 个位移/姿势变化，超过 ${durationLabel}合理容量`;
  }
  if (contentType === "台词+动作" && (dialogueCount > 2 || actionCount > 2)) {
    return `本段为台词+动作，包含 ${dialogueCount} 句台词、${actionCount} 个位移/姿势变化，超过 ${durationLabel}合理容量`;
  }
  return null;
}

function countEffectiveDialogueChars(line, characterNames = []) {
  let value = String(line || "")
    .replace(/<d>|<\/d>/gi, "")
    .replace(/^\s*[（(]\s*(?:画外音|OS)\s*[)）]\s*/i, "")
    .replace(/^\s*(?:\[[a-z]{2}\]|zh|chinese|中文)\s*[：:，,\s]*/i, "")
    .trim();
  for (const name of characterNames) {
    const prefix = String(name || "").trim();
    if (prefix && value.startsWith(prefix)) {
      const rest = value.slice(prefix.length);
      const separator = rest.match(/^[：:、，\s]+/);
      if (separator) {
        value = rest.slice(separator[0].length);
        break;
      }
    }
  }
  const matched = value.match(/[\u4e00-\u9fffA-Za-z0-9]/g);
  return matched ? matched.length : 0;
}

function dialogueBudgetLimit(durationSeconds) {
  const duration = Math.min(15, Math.max(4, Number(durationSeconds) || 10));
  return Math.min(40, Math.ceil(duration * 2.4));
}

function dialogueBudgetIssue(segment, rawShots) {
  const duration = Math.min(15, Math.max(4, Number(segment.durationSeconds) || 10));
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const dialogueLines = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines
    : extractDialogueLines(segment.storyText || "");
  const seen = new Set();
  const lines = [];
  for (const line of [
    ...dialogueLines,
    ...shots.map((shot) => cleanDialogueText(shot.dialogue)),
  ]) {
    const normalized = stripVoiceoverMark(line).replace(/\s+/g, "");
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      lines.push(String(line));
    }
  }
  if (!lines.length) return null;
  const names = (Array.isArray(segment.characters) ? segment.characters : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  const total = lines.reduce((sum, line) => sum + countEffectiveDialogueChars(line, names), 0);
  if (!total) return null;
  const limit = dialogueBudgetLimit(duration);
  if (total > limit) {
    return `本段有效台词 ${total} 字，超过 ${duration} 秒预算上限 ${limit} 字，需要拆分`;
  }
  return null;
}

export function dialogueDeliveryIssue(segment, rawShots) {
  const deliveryMap = extractDialogueDelivery(segment.storyText || "");
  if (!deliveryMap.size) return null;
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const shoutRe = /张大|大幅|放声|高声|大声|嘶吼|吼出|喊出最大|使出全身力气/;
  const issues = [];
  for (const [quote, terms] of deliveryMap) {
    const isSoft = terms.some((term) => !/放开音量/.test(term));
    if (!isSoft) continue;
    const core = quote.replace(/[——!！。.\s]/g, "");
    for (const shot of shots) {
      const dialogue = String(shot?.dialogue || "");
      const description = String(shot?.description || shot?.text || "");
      const combined = `${dialogue} ${description}`;
      const mentions = dialogue.includes(quote) || combined.includes(core);
      if (mentions && shoutRe.test(combined)) {
        issues.push(
          `台词「${quote.slice(0, 20)}」原文标注为${terms.join("、")}，但镜头描述用了喊/吼/张大嘴等强音量写法，请按原文音色改写（小口型、气声、喉咙紧绷等）`,
        );
        break;
      }
    }
  }
  if (!issues.length) return null;
  return issues.join("；");
}

const VOICE_LABEL_NAME_RE = /画外音|未具名|声音|男声|女声|童声|旁白|电话|广播|口信/;

function isVoiceLabelName(name) {
  const value = String(name || "").trim();
  if (!value) return true;
  if (value === "旁白" || value === "画外音" || value === "旁人" || value === "路人") return true;
  return VOICE_LABEL_NAME_RE.test(value);
}

function collectCastNames(segments) {
  const names = new Set();
  for (const segment of segments || []) {
    for (const name of Array.isArray(segment?.characters) ? segment.characters : []) {
      const value = String(name || "").trim();
      if (value && !isVoiceLabelName(value)) names.add(value);
    }
  }
  return [...names];
}

function resolveSegmentCharacters(segment, castNames) {
  const declared = (Array.isArray(segment?.characters) ? segment.characters : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  const shots = Array.isArray(segment?.shots) ? segment.shots : [];
  const text = [
    segment?.storyText || "",
    ...shots.map((shot) => `${shot.action || ""} ${shot.performance || ""} ${shot.dialogue || ""}`),
  ].join("\n");
  const positionedNames = new Set(
    (Array.isArray(segment?.characterPositions) ? segment.characterPositions : [])
      .map((item) => String(item?.name || "").trim())
      .filter(Boolean),
  );
  const dialogueDetails = Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [];
  const notVoiceOnly = (name) => {
    const clean = String(name || "").trim();
    if (!clean || positionedNames.has(clean)) return true;
    const lines = dialogueDetails.filter((line) => line && String(line.speaker || "").trim() === clean);
    return !(lines.length > 0 && lines.every((line) => line.voiceover === true || line.mode === "off"));
  };
  const textMentions = castNames
    .filter((name) => name && text.includes(name) && notVoiceOnly(name))
    .sort((a, b) => text.indexOf(a) - text.indexOf(b));
  if (!declared.length) return textMentions;
  const kept = declared.filter((name) => textMentions.includes(name));
  const merged = [...kept, ...textMentions.filter((name) => !kept.includes(name))];
  return merged.length ? merged : declared.filter(notVoiceOnly);
}

function foreignCharacterName(image, castNames, segmentCharacters) {
  if (!image || image.kind !== "character") return null;
  const label = String(image.label || "").trim();
  if (!label) return null;
  const matched = castNames.filter((name) => name && label.includes(name));
  if (!matched.length) return null;
  return matched.some((name) => segmentCharacters.includes(name)) ? null : matched[0];
}

function normalizeCharacterPositions(rawPositions) {
  if (!Array.isArray(rawPositions)) return [];
  return rawPositions
    .map((item) => ({
      name: String(item.name || "人物"),
      position: String(item.position || ""),
      state: String(item.state || item.pose || ""),
    }))
    .filter((item) => item.name || item.position || item.state);
}

function normalizeStateChanges(rawChanges) {
  if (!Array.isArray(rawChanges)) return [];
  return rawChanges
    .map((item) => ({
      character: String(item.character || item.name || "人物"),
      from: String(item.from || item.startState || ""),
      to: String(item.to || item.endState || ""),
      action: String(item.action || ""),
    }))
    .filter((item) => item.character && (item.from || item.to || item.action));
}

function stripVoiceoverMark(text) {
  return String(text || "").replace(/^（画外音）/, "").trim();
}

function dialogueFieldsFor(storyText, castNames) {
  const details = extractDialogueDetails(storyText, castNames);
  return {
    dialogueDetails: details,
    dialogueLines: details.map((item) => formatDialogueLine(item)),
  };
}

function syncDialogueFields(segment, castNames) {
  if (!segment || typeof segment !== "object") return segment;
  if (segment.dialogueManual === true && Array.isArray(segment.dialogueDetails)) {
    return {
      ...segment,
      dialogueLines: segment.dialogueDetails
        .map((item) => formatDialogueLine(item))
        .filter(Boolean),
    };
  }
  return {
    ...segment,
    ...dialogueFieldsFor(segment.storyText || "", castNames),
  };
}

function segmentUnitCount(segment) {
  if (!segment) return 0;
  const start = Number(segment.startUnit);
  const end = Number(segment.endUnit);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start + 1;
  return splitUnits(segment.storyText || "").length;
}

function shortLabelText(text, max = 16) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// 过碎片段合并：相邻同场景、无硬边界、内容都远低于容量的两个片段合并成一个，减少总段数。
// 仅在 repairSegmentCoverage 之后调用（保证单元区间连续无缺口）。
function mergeTinySegments(segments, story) {
  const list = [...(segments || [])];
  if (list.length < 2) return { segments: list, merged: 0, messages: [] };
  const units = splitUnits(story || "");
  const castNames = collectCastNames(list);
  const messages = [];
  const mergedResult = [];
  let merged = 0;
  let i = 0;
  while (i < list.length) {
    const a = list[i];
    const b = list[i + 1];
    if (b) {
      const sameScene =
        String(a.scene || "").trim() === String(b.scene || "").trim() ||
        (!String(a.scene || "").trim() && !String(b.scene || "").trim());
      const noHardBoundary =
        b.newScene !== true && !b.timeSkip && !a.timeSkip && a.dialogueManual !== true && b.dialogueManual !== true;
      const unitsA = segmentUnitCount(a);
      const unitsB = segmentUnitCount(b);
      const textA = (a.storyText || "").length;
      const textB = (b.storyText || "").length;
      const tinyA = unitsA > 0 && unitsA <= 3 || textA <= 90;
      const tinyB = unitsB > 0 && unitsB <= 3 || textB <= 90;
      const combinedUnits = unitsA + unitsB;
      const combinedText = textA + textB;
      if (
        sameScene &&
        noHardBoundary &&
        (tinyA || tinyB) &&
        combinedUnits > 0 &&
        combinedUnits <= 6 &&
        combinedText <= 260
      ) {
        const startUnit = units.length ? Math.max(1, Number(a.startUnit) || 1) : undefined;
        const endUnit = units.length ? Number(b.endUnit) || startUnit : undefined;
        const mergedStory = units.length && startUnit != null && endUnit != null
          ? extractUnits(units, startUnit, endUnit)
          : `${a.storyText || ""}${b.storyText || ""}`;
        const mergedSegment = {
          ...a,
          startUnit: units.length ? startUnit : a.startUnit,
          endUnit: units.length ? endUnit : b.endUnit,
          title: `${a.title || "片段"}＋${b.title || "片段"}`,
          summary: shortLabelText(mergedStory, 54),
          storyText: mergedStory,
          scene: a.scene || b.scene,
          newScene: Boolean(a.newScene),
          characters: [...new Set([...(a.characters || []), ...(b.characters || [])])],
          durationSeconds: a.durationSeconds || b.durationSeconds,
          startTime: a.startTime || "00:00",
          endTime: b.endTime || a.endTime,
          needsReenrich: true,
          fitCheck: null,
          shots: [],
          characterPositions: [],
          endingPositions: [],
          stateChanges: [],
          nextStateSummary: "",
          tailFramePrediction: "",
          imageIds: [...new Set([...(a.imageIds || []), ...(b.imageIds || [])])],
          imageUsage: { ...(a.imageUsage || {}), ...(b.imageUsage || {}) },
          dialogueManual: false,
          dialogueLLMAttributed: false,
          ...dialogueFieldsFor(mergedStory, castNames),
        };
        messages.push(
          `合并过碎片段：「${a.title || "片段"}」＋「${b.title || "片段"}」→「${mergedSegment.title}」（${unitsA + unitsB} 句 / ${combinedText} 字，仍处 ${a.durationSeconds || "默认"} 秒容量内）`,
        );
        mergedResult.push(mergedSegment);
        merged += 1;
        i += 2;
        continue;
      }
    }
    mergedResult.push(a);
    i += 1;
  }
  return { segments: mergedResult, merged, messages };
}

function ensureVoiceoverMarks(storyText, shots, dialogueLines, dialogueDetails) {
  const sourceLines = extractDialogueLines(String(storyText || ""));
  const voPlainTexts = sourceLines
    .filter((line) => line.startsWith("（画外音）"))
    .map((line) => stripVoiceoverMark(line));
  const innerPlainTexts = sourceLines
    .filter((line) => line.startsWith("（心声）"))
    .map((line) => stripVoiceoverMark(line));
  if (!voPlainTexts.length && !innerPlainTexts.length)
    return { shots, dialogueLines, dialogueDetails };
  const matchVo = (text, list) => {
    const plain = stripVoiceoverMark(text);
    if (!plain || text.startsWith("（画外音）")) return false;
    return list.some((vo) => normalizeDialogueText(vo) === normalizeDialogueText(plain));
  };
  const patchedShots = Array.isArray(shots)
    ? shots.map((shot) => {
        if (matchVo(shot.dialogue, voPlainTexts))
          return { ...shot, dialogue: `（画外音）${stripVoiceoverMark(shot.dialogue)}` };
        if (matchVo(shot.dialogue, innerPlainTexts))
          return { ...shot, dialogue: `（心声）${stripVoiceoverMark(shot.dialogue)}` };
        return shot;
      })
    : shots;
  const patchedLines = Array.isArray(dialogueLines)
    ? dialogueLines.map((line) => {
        if (matchVo(line, voPlainTexts)) return `（画外音）${stripVoiceoverMark(line)}`;
        if (matchVo(line, innerPlainTexts)) return `（心声）${stripVoiceoverMark(line)}`;
        return line;
      })
    : dialogueLines;
  const patchedDetails = Array.isArray(dialogueDetails)
    ? dialogueDetails.map((item) => {
        if (!item) return item;
        if (item.mode === "inner" || item.mode === "off") return item;
        if (matchVo(item.text, innerPlainTexts))
          return { ...item, mode: "inner", voiceover: true };
        if (matchVo(item.text, voPlainTexts))
          return { ...item, mode: "off", voiceover: true };
        return item;
      })
    : dialogueDetails;
  return { shots: patchedShots, dialogueLines: patchedLines, dialogueDetails: patchedDetails };
}

function normalizeShots(rawShots, primaryCamera, startTime, endTime, duration) {
  if (Array.isArray(rawShots) && rawShots.length) {
    return rawShots.map((shot, index) => ({
      index: index + 1,
      camera: String(shot.camera || primaryCamera || "主视角"),
      cameraDesc: String(shot.cameraDesc || shot.camera_description || ""),
      startTime: String(shot.startTime || (index === 0 ? startTime : "")),
      endTime: String(shot.endTime || (index === rawShots.length - 1 ? endTime : "")),
      action: String(shot.action || shot.storyText || ""),
      dialogue: cleanDialogueText(shot.dialogue),
      performance: String(shot.performance || ""),
    }));
  }
  return [
    {
      index: 1,
      camera: primaryCamera || "主视角",
      cameraDesc: "",
      startTime,
      endTime: endTime || `00:0${Number(duration) || 8}`,
      action: "",
    },
  ];
}

function promptLengthInfo(text) {
  const value = String(text || "");
  return {
    chars: value.replace(/\s/g, "").length,
    cjk: (value.match(/[\u4e00-\u9fff]/g) || []).length,
    words: (value.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length,
  };
}

function meetsPromptMinimum(text) {
  const info = promptLengthInfo(text);
  return info.chars >= 500 || info.words >= 300;
}

const STATIC_APPEARANCE_WORDS = [
  "牛仔夹克",
  "牛仔裤",
  "白袜",
  "黑丝",
  "长裙",
  "短裙",
  "连衣裙",
  "衬衫",
  "上衣",
  "外套",
  "旗袍",
  "汉服",
  "黑发",
  "马尾",
  "长发",
  "短发",
  "发型",
  "头发",
  "裸体",
  "赤裸",
  "只穿",
  "身穿",
  "脚穿",
  "穿着",
  "身材",
  "胸围",
  "胸部",
  "乳房",
];

function findStaticAppearanceIssues(promptBody, allowClothingChange = false) {
  const value = String(promptBody || "");
  if (allowClothingChange) return [];
  const cleaned = value
    .replace(/保持\s*<Picture\s*\d+>\s*中的服装与造型\/裸露状态/gi, "")
    .replace(/保持\s*<Picture\s*\d+>\s*中的服装与造型/gi, "")
    .replace(/保持\s*<Picture\s*\d+>\s*中的裸露状态\/半裸状态/gi, "");
  const dynamicContext =
    /风吹|吹乱|飘动|飞扬|凌乱|晃动|抖动|起伏|呼吸|奔跑|跑步|绷紧|汗水|湿润|颤抖/;
  return STATIC_APPEARANCE_WORDS.filter((word) => {
    if (!cleaned.includes(word)) return false;
    const index = cleaned.indexOf(word);
    const around = cleaned.slice(Math.max(0, index - 30), index + word.length + 30);
    return !dynamicContext.test(around);
  });
}

function normalizeDialogueText(value) {
  return String(value || "")
    .replace(/[\s“”"「『」』<d>/]/g, "")
    .replace(/[，。！？…；]/g, "");
}

function findMissingDialogue(promptBody, segment) {
  const lines = Array.isArray(segment.dialogueLines) ? segment.dialogueLines : [];
  const normalizedPrompt = normalizeDialogueText(promptBody);
  return lines.filter((line) => {
    const plain = stripVoiceoverMark(line);
    return plain && !normalizedPrompt.includes(normalizeDialogueText(plain));
  });
}

function findPoseContradictions(promptBody, segment) {
  const source = [
    segment.globalNotes || "",
    segment.storyText || "",
    JSON.stringify(segment.characterPositions || []),
  ].join(" ");
  const body = String(promptBody || "")
    .replace(/逆骑乘位|逆騎乗位|Reverse Cowgirl/gi, "")
    .replace(/[“”"「『」』]/g, "");
  const issues = [];
  const hasExplicitDirection = /逆骑|正面骑乘|骑乘位|背对|面向|面对|背朝|朝向镜头|面向镜头|背对镜头/.test(body);
  if (/骑坐|骑跨|骑在/.test(body) && !hasExplicitDirection) {
    issues.push("提示词只写骑坐/骑跨，缺少人物相对朝向，模型会默认面对面；必须写清逆骑乘位或正面骑乘位以及谁面向谁/背对谁");
  }
  if (/逆骑乘位|逆騎乗位/.test(source) && /骑乘位|骑乘姿势|正面骑乘|正面跨坐|正面骑坐|两人面对面|女一正对男一|女一面向男一/.test(body)) {
    issues.push("原文/起始帧为逆骑乘位，提示词却写成骑乘位/正面跨坐/正面骑坐/面对面，缺少翻身或换位动作");
  }
  if (/背对男一|背对镜头/.test(source) && /女一面向男一|两人面对面/.test(body)) {
    issues.push("起始状态为背对男一/镜头，提示词却写成面向男一或面对面，缺少转身动作");
  }
  return issues;
}

function sanitizeReverseCowgirlTerms(promptBody, segment) {
  const source = [
    segment.globalNotes || "",
    segment.storyText || "",
    JSON.stringify(segment.characterPositions || []),
  ].join(" ");
  if (!/逆骑乘位|逆騎乗位|女一背对男一|背对男一|女一背对镜头|背对镜头/.test(source)) {
    return String(promptBody || "");
  }
  return String(promptBody || "")
    .replace(/正面跨坐姿态/g, "逆骑乘位（女一背对男一、面向镜头）")
    .replace(/正面跨坐/g, "逆骑乘位")
    .replace(/正面骑坐/g, "逆骑乘位")
    .replace(/正面骑乘/g, "逆骑乘位");
}

function sanitizeStaticAppearance(promptBody) {
  const lines = String(promptBody || "").split("\n");
  let section = "";
  const output = [];
  for (const line of lines) {
    const header = line.match(
      /^(subject_definitions|retention_analysis|summary|detailed_description|overall_soundscape|non_diegetic_music)\s*:/,
    );
    if (header) section = header[1];
    if (
      (section === "subject_definitions" || section === "retention_analysis") &&
      line.includes("<Picture") &&
      STATIC_APPEARANCE_WORDS.some((word) => line.includes(word))
    ) {
      const picture = line.match(/<Picture\s*\d+>/);
      const prefix = line.split(/[：:]/)[0];
      output.push(
        `${prefix}：保持 ${picture ? picture[0] : "<Picture N>"} 中的服装与造型/裸露状态，仅描述动作、表情、位置与空间关系。`,
      );
      continue;
    }
    output.push(line);
  }
  return output.join("\n");
}

async function checkPromptLogic({
  job = null,
  segment,
  promptBody,
  settings,
  visionImages,
  continuityMode,
  previousStateSummary,
  freeCamera = false,
  signal,
}) {
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const continuityText =
    continuityMode === "start"
      ? "起始帧是 0 秒首帧，人物位置和姿态必须从起始帧开始。"
      : continuityMode === "continuation"
        ? "上一段尾帧是连续性参考，人物位置和动作趋势必须延续。"
        : "无起始帧或尾帧。";
  const endingPositions = Array.isArray(segment.endingPositions) && segment.endingPositions.length
    ? segment.endingPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
        .join("\n")
    : "- 无";
  const system = `你是 H3 提示词逻辑检查员。检查提示词中的人物相对位置、身体朝向、接触关系、姿态是否与人物站位和起始帧状态一致，并检查是否重新定义了已有参考图角色的静态服装、发型或身材外观。必须检查人物相对当前机位/画面的朝向（面向镜头/背对镜头/侧对镜头），不能只写“骑乘位”“背后抱”等术语。站位姿势要么不写，要么直接引用当前可用的参考图；如果姿势不在参考图中，必须写全人物相对位置、身体朝向、接触部位和动作路径，禁止只写“骑坐在某某腿上”这类默认面对面的简写，必须写清“逆骑乘位，背对男一”或“正面骑乘位，面向男一”等明确方向。第一段以“第一段起始帧”作为 <Picture 1>，后续段落以“上一段尾帧”作为 <Picture 1>，不得把第一段起始帧当作后续段落的图片输入或姿态依据。${freeCamera ? "本段启用了自由运镜模式：不要求固定机位或 shots 时间线，机位和运镜由提示词按剧情自然表达，但每个镜头仍要写清机位位置、镜头看向哪里、景别、运动方式（固定/推近/跟拍等，没有运动写“固定镜头”）和人物相对画面的朝向。" : "每个 shot 都必须写清机位相对场景和人物的位置、镜头看向哪里、景别和运动方式（固定/推近/跟拍等，没有运动写“固定镜头”），不能只写“B机位特写”。"}朝向以当前机位为准：同一个姿势在 A 机可以面向镜头，在 C 机可以是背对镜头，切机位后朝向可以改变。同一个镜头内同一个人不能同时面向镜头又背对镜头。每个角色都要有明确视线目标，多人同框时互相看或看向主体，不无故看镜头。对白只能来自片段原文，原文没有对白时不得编造台词。已有参考图的角色在六个字段中禁止逐项列举服装颜色、材质、款式、发型、身材、裸露细节，只能写“保持 <Picture N> 中的服装与造型/裸露状态”。剧情明确发生服装状态变化且有对应参考图时不算问题；动作带来的自然身体动态（如跑步时胸部晃动）不算身材描写。只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或列出发现的问题"
}
不要输出修正后的提示词，不要输出其他字段。`;
  const user = `人物站位：
${positions}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

${continuityText}
${previousStateSummary ? `上一段结束状态（本段起始必须承接）：${previousStateSummary}` : ""}

本段结束状态：
${endingPositions}

本段位移 / 姿势变化：
${stateChanges}

待检查的 H3 提示词：
${promptBody}

请检查是否存在例如“背靠怀里却写成面对面”“躺姿写成站姿”“身体朝向与人物关系矛盾”“同一人物同时面向镜头又背对镜头”“同一姿势既‘面对面’又‘注视对方背影’”“侧身对着镜头说话但说话对象在身后”“结尾姿势与开头不同但没有过渡动作”“尾帧预描写缺少人物相对朝向和接触关系”“骑乘位/背后抱等术语与人物相对朝向矛盾”“只写骑坐/骑跨而没有写清逆骑乘位或正面骑乘位及谁面向谁，逆骑乘位中女一的手不能放在男一肩颈/胸口/脸上，除非有转身过渡”“后续段落错误引用第一段起始帧作为姿态依据”等逻辑问题，并检查提示词是否重新定义了已有参考图角色的静态服装、发型或身材。剧情明确的服装变化且有对应参考图时不算问题，动作带来的自然身体动态不算身材描写。如果存在静态重新定义，把这些列为问题，并输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images: visionImages,
    signal,
  });
  return {
    ok: result.ok !== false,
    issues: String(result.issues || ""),
  };
}

function applyTailFrameRevision(segment, check, next = null) {
  if (!check) return;
  if (check.revisedTailFramePrediction) {
    segment.tailFramePrediction = check.revisedTailFramePrediction;
  }
  // 落位继承：ok=true 时实际画面就是事实（actual 优先）；ok=false 时画面违背剧情，以剧情修正为准（revised 优先）
  const actual = Array.isArray(check.actualEndingPositions) && check.actualEndingPositions.length
    ? check.actualEndingPositions
    : null;
  const revised = Array.isArray(check.revisedEndingPositions) && check.revisedEndingPositions.length
    ? check.revisedEndingPositions
    : null;
  const finalPositions = check.ok === false ? revised || actual : actual || revised;
  if (finalPositions) {
    segment.endingPositions = finalPositions;
    if (next && !next.newScene) {
      next.characterPositions = finalPositions;
    }
  }
  if (check.revisedNextStateSummary) {
    segment.nextStateSummary = check.revisedNextStateSummary;
  }
}

async function validateTailFrame({
  job = null,
  segment,
  tailFramePath,
  settings,
  visionImages,
  contextImages = [],
  contextImageLabels = [],
  visionImageLabels = [],
  previousStateText = "",
  promptBody = "",
  signal,
}) {
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const endingPositions = Array.isArray(segment.endingPositions) && segment.endingPositions.length
    ? segment.endingPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
        .join("\n")
    : "- 无";
  const system = `你是 H3 视频尾帧检查员。判断标准只有一个：实际尾帧是否达到剧情原文想表达的结果，并符合本段起始状态、位移/姿势变化、上一段尾帧或起始帧的连续性。
判断规则：
0. 先核对本段尾帧预描写与本段起始状态/上一段结尾状态是否自洽。如果预描写把“逆骑乘位”写成“正面骑乘位”、把坐姿写成站姿、把人物相对朝向反转，或逆骑乘位中女一的手放在男一肩颈/胸口/脸上，且原文没有明确过渡动作，说明预描写本身错误：即使实际画面符合这个错误的预描写，ok 也必须为 false。
1. 必须结合实际尾帧图片判断，不要用尾帧预描写文字作为硬标准。预描写只是辅助参考，措辞不标准、术语写反、提示词文字与预描写不一致，都不能单独判定失败。
2. 判断实际画面中的人物相对位置、朝向、接触关系、姿势变化、场景和连续性是否与原文想表达的内容一致。如果实际画面符合原文意图，ok=true。
3. 只有实际画面确实违背剧情原文或人物状态逻辑（例如该逆骑乘位却拍成正骑乘位、该坐姿却站姿、位置跳变无过渡、人物朝向与空间关系矛盾）时，ok=false。某角色被其他人物或物体遮挡导致不可见，不自动判失败，除非原文明确要求该角色必须可见。
4. 如果实际画面正确，但尾帧预描写文字本身需要修正，predictionCorrect=false，revisedTailFramePrediction 给出修正后的文字即可，ok 仍为 true。
5. 站位姿势必须写清人物相对位置、身体朝向、接触部位和动作路径；不能只写"骑乘位""背后抱"等术语。<Picture 1> 始终是系统提供的本段起始帧，不得引用其它段落或历史画面作为姿态依据。重点核对人物相对当前机位/画面的朝向、双方接触部位和视线目标（多人同框时互相对看或看向主体，不无故看镜头）。
6. 运镜容差：推近、拉远、摇移、环绕等运镜会让实际尾帧的景别/构图与起始帧不同，这本身不是失败理由。只有当镜头时间轴要求固定机位/固定景别、画面却出现无过渡硬切跳变，或画面内容（人物位置、朝向、接触关系、在场人物）发生违背原文的跳变时，才因机位/构图判 ok=false。景别从起始帧的中景缓推到更紧的景别属于正常运镜发展，不判失败——但如果最终尾帧因此落在特写/近景，按规则 10 处理。
7. 首尾呼应与复读的区分（重要）：本段视频时长内有镜头设计和过程发展（本段镜头设计中包含运镜——横移/推拉/摇移/环绕/跟拍——或多个镜头切换，即 [Shot 2]、[Shot 3] 等多镜头结构）时，实际尾帧的构图与起始帧相近是"首尾呼应定场"的合法手法，绝不能判为复读——视频中间已有可感知的镜头运动和内容发展，尾帧回到宽景只是收束。只有当整段设计就是单一固定机位、无任何运镜和切镜，且实际尾帧与起始帧人物姿态、机位、构图几乎相同（只有呼吸、汗液等轻微差异）时，才判为静态复读，ok=false，并在 promptFeedback 中要求下一版改变结尾姿态、机位或构图。判定时先读本段镜头设计文本，再下结论。
8. 图片识别防混淆（最高优先级）：传入的图片按顺序编号，第 1 张永远是待检查的本段实际尾帧，是唯一的判定对象；第 2 张起是上一段尾帧/起始帧或角色、场景参考图，只用于连续性对比和身份识别。判定和 issues 描述只能针对第 1 张图；绝不能把参考图（尤其是无人的场景图）当成实际尾帧来描述或判失败。
9. 视线独立判定（不依赖预描写是否提及）：逐一检查实际尾帧中每个人物的眼睛朝向。只要画面里存在互动对象（对方人物、被触碰的身体部位、被操作的物体）或明确的事件方向，人物的眼睛却明显对准镜头/观众方向（直视镜头、对观众微笑、对观众表演），且本段原文没有明确要求该角色对镜头说话，就必须判 ok=false，issues 写明"人物看向镜头而非看向XX"。视线看向画外声源方向、看向画面边缘外的进出画人物、闭眼、低头看接触部位都合法；只有眼睛明确对准观众方向才算违规。多人同框时互相对看或看向主体，倾听者看向说话者。
10. 尾帧景别独立判定（不依赖预描写是否提及，按构图判定不看景别标签）：检查实际尾帧的画面构图。判定标准：①主要人物是否膝盖以上或全身入画；②画面边缘或背景是否有至少一个环境参照物（门、墙、家具、道具、另一人物）可辨识。如果尾帧是面部、头肩或身体局部占满画面的特写/近景——包括仅头部、肩部和躯干入画、台面只有一小条边缘可见的情况——判 ok=false，issues 写明"尾帧为特写/近景，缺少全局位置信息"，promptFeedback 写"结尾必须拉回或切出到人物膝盖以上/全身入画、且环境参照物（门/墙/道具/另一人物）可辨识的构图；推近面部的运镜只能放在段中"。尾帧满足上述两条标准时，即使景别比起始紧，也不违反本条。只有本段是纯转场空镜（画面中没有任何人物）时本条不适用。
11. 实际落位读取（与 ok 判定无关，必须总是执行）：仔细观察第 1 张图（本段实际尾帧）中每个人物，把画面里真实呈现的人物位置读出来写进 actualEndingPositions——每人一条：name（人物名，按剧情原文人物对号）、position（人物在画面/场景中的真实位置与相对当前机位的朝向：面向镜头/背对镜头/侧对镜头，以及相对其他人物的方位：前方/后方/侧方）、state（画面中真实的姿态、动作与接触部位，如坐姿/站姿/骑乘/半跪、手放哪里）。描述的是画面事实，不是剧情应该怎样；人物被部分遮挡时按可见部分如实描述（写明"上半身被门框遮挡"之类）。画面中没有人物则输出空数组。
12. 图片记忆判定（与 ok 判定无关，必须总是执行）：判断第 1 张图（本段实际尾帧）能否作为下一段的全景人物关系"图片记忆"锚点——标准：主要人物同框、膝盖以上或全身入画、画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具/另一人物）、无重大遮挡、能看清每个人物的相对站位与朝向。满足则 anchorUsable=true（下一段直接以尾帧作为记忆锚点）；不满足则 false。
只输出 JSON：
{
  "ok": true,
  "predictionCorrect": true,
  "issues": "没有问题，或列出实际画面与原文意图的差异",
  "revisedTailFramePrediction": "如果预描写文字需要修正，给出修正后的完整预描写；否则填空字符串",
  "revisedEndingPositions": [],
  "actualEndingPositions": "从实际尾帧画面读出的人物真实落位数组（规则11），每项 {name, position, state}；画面无人则空数组",
  "revisedNextStateSummary": "",
  "promptFeedback": "如果实际画面没达到原文意图，写出需要强化进提示词的约束",
  "anchorUsable": false
}
不要输出其他字段。`;
  const imageEntries = [];
  if (tailFramePath) {
    imageEntries.push({ path: tailFramePath, label: "待检查的本段实际尾帧（唯一判定对象）" });
  }
  (contextImages || []).forEach((item, index) => {
    if (imageEntries.length >= 8) return;
    imageEntries.push({
      path: item,
      label: `${contextImageLabels[index] || "上一段尾帧/起始帧"}（连续性对比用，不是本段画面）`,
    });
  });
  (visionImages || []).forEach((item, index) => {
    if (imageEntries.length >= 8) return;
    imageEntries.push({
      path: item,
      label: `${visionImageLabels[index] || "参考图"}（场景/角色参考图，仅供识别身份与场景，不是本段画面）`,
    });
  });
  const images = imageEntries.map((entry) => entry.path);
  const imageManifest = imageEntries
    .map((entry, index) => `第 ${index + 1} 张：${entry.label}`)
    .join("\n");
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

上一段结尾状态 / 本段起始状态（本段起始必须延续，第一优先）：
${previousStateText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段结束状态：
${endingPositions}

本段尾帧预描写：
${segment.tailFramePrediction || "- 未提供"}

本段镜头时间轴（判断尾帧景别/构图是否属于计划内运镜的依据）：
${
  Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map(
          (shot, index) =>
            `- 镜头${index + 1}（约 ${shot.startTime}—${shot.endTime}）：${shot.cameraDesc || "机位未说明"}${shot.action ? `，动作：${shot.action}` : ""}`,
        )
        .join("\n")
    : "- 未提供"
}

本段实际渲染提示词中的镜头设计（视频真实执行的运镜与切镜方案，判断首尾呼应是否合法的依据）：
${
  promptBody
    ? String(promptBody)
        .slice(0, 4000)
        .replace(/\n+/g, "\n")
    : "- 未提供"
}

传给下一段的状态：
${segment.nextStateSummary || "- 未提供"}

本段位移 / 姿势变化：
${stateChanges}

待检查的实际尾帧、上一段尾帧/起始帧和参考图已按顺序作为图片传入。图片清单（编号与你收到的图片顺序一一对应）：
${imageManifest}

判定规则：只有第 1 张图（待检查的本段实际尾帧）是判定对象，ok/不ok 只针对它；第 2 张起是历史帧或参考图，只用于连续性对比和身份识别，绝不能当成实际尾帧来描述或判定。请结合第 1 张图判断是否达到原文想表达的结果；预描写文字只作辅助，不作为硬标准，输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });
  return {
    ok: result.ok !== false,
    predictionCorrect: result.predictionCorrect !== false,
    issues: String(result.issues || ""),
    revisedTailFramePrediction: String(result.revisedTailFramePrediction || ""),
    revisedEndingPositions: normalizeCharacterPositions(result.revisedEndingPositions),
    actualEndingPositions: normalizeCharacterPositions(result.actualEndingPositions),
    revisedNextStateSummary: String(result.revisedNextStateSummary || ""),
    promptFeedback: String(result.promptFeedback || ""),
    anchorUsable: result.anchorUsable === true,
  };
}

async function classifyTailMismatch({
  segment,
  tailFramePath,
  previousTailFramePath,
  settings,
  visionImages,
  visionImageLabels = [],
  signal,
}) {
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const endingPositions = Array.isArray(segment.endingPositions) && segment.endingPositions.length
    ? segment.endingPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
        .join("\n")
    : "- 无";
  const system = `你是 H3 尾帧纠错分析员。实际生成的尾帧没有达到剧情原文想表达的结果。你需要找出实际画面与原文意图的具体差异，并输出 JSON：
{
  "predictionCorrect": true,
  "issues": "实际画面与原文意图的具体差异，包括人物位置、朝向、姿态、景别、光线",
  "revisedTailFramePrediction": "如果预描写文字本身需要修正，给出修正后的完整尾帧预描写；否则填空字符串",
  "revisedEndingPositions": [],
  "revisedNextStateSummary": "",
  "promptFeedback": "写出必须强化进提示词的约束，例如明确人物朝向、接触关系、站位、动作结束姿态"
}

判断规则：
1. 先结合实际尾帧图片、剧情原文、本段起始状态、位移变化和上一段尾帧，判断实际画面哪里不符合原文想表达的结果；预描写文字只作辅助，不作为硬标准。
2. 如果实际画面方向或姿势与原文意图相反，predictionCorrect 只表示预描写文字是否需要修正：文字正确就 true，文字也需要修正就 false。不要因为文字措辞不标准而判定画面失败。
3. 朝向必须写清“人物相对对方身体的方位、人物相对当前机位/画面的朝向、手放在哪个部位”；不能只写“骑乘位”“背后抱”等术语。朝向以当前机位为准：同一个姿势在不同机位下可以面向或背对镜头。同时检查视线目标：多人同框时角色应互相看或看向主体，无故看镜头属于画面错误。某角色被其他人物或物体遮挡导致不可见，不自动判定为错误，除非原文明确要求该角色必须可见。
4. 站位姿势必须写全人物相对位置、身体朝向、接触部位和动作路径；第一段以“第一段起始帧”作为 <Picture 1>，后续段落以“上一段尾帧”作为 <Picture 1>，不得把第一段起始帧当作后续段落的姿态依据。
5. 你拥有视觉能力，必须结合实际尾帧图片判断，不能只凭文字推测。`;
  const classifyEntries = [];
  if (tailFramePath) {
    classifyEntries.push({ path: tailFramePath, label: "待分析的实际尾帧（唯一分析对象）" });
  }
  if (previousTailFramePath) {
    classifyEntries.push({ path: previousTailFramePath, label: "上一段尾帧/起始帧（连续性对比用，不是本段画面）" });
  }
  (visionImages || []).forEach((item, index) => {
    if (classifyEntries.length >= 5) return;
    classifyEntries.push({
      path: item,
      label: `${visionImageLabels[index] || "参考图"}（场景/角色参考图，仅供识别身份与场景，不是本段画面）`,
    });
  });
  const images = classifyEntries.map((entry) => entry.path);
  const classifyManifest = classifyEntries
    .map((entry, index) => `第 ${index + 1} 张：${entry.label}`)
    .join("\n");
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段结束状态：
${endingPositions}

本段位移 / 姿势变化：
${stateChanges}

本段尾帧预描写：
${segment.tailFramePrediction || "- 未提供"}

传给下一段的状态：
${segment.nextStateSummary || "- 未提供"}

实际尾帧、上一段尾帧和参考图已按顺序作为图片传入。图片清单（编号与你收到的图片顺序一一对应）：
${classifyManifest}

判定规则：第 1 张是待分析的实际尾帧，第 2 张是上一段尾帧/起始帧（连续性对比用），其余是场景/角色参考图（仅供识别身份与场景）。issues 只能描述第 1 张图的画面内容，绝不能把参考图当成实际尾帧来描述。请结合第 1 张图找出实际画面与原文意图的差异，预描写文字只作辅助，输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });
  return {
    predictionCorrect: result.predictionCorrect !== false,
    issues: String(result.issues || ""),
    revisedTailFramePrediction: String(result.revisedTailFramePrediction || ""),
    revisedEndingPositions: normalizeCharacterPositions(result.revisedEndingPositions),
    revisedNextStateSummary: String(result.revisedNextStateSummary || ""),
    promptFeedback: String(result.promptFeedback || ""),
  };
}

async function checkTailDifferentiation({ previousTail, promptBody, settings, signal }) {
  const system = `你是尾帧差异化检查员。检查当前 H3 提示词的 detailed_description 结尾画面是否与上一段尾帧过于相似。

规则：
1. 如果结尾机位、景别、人物姿态、视线关系、构图和上一段尾帧几乎相同，ok=false。
2. 如果结尾只是轻微接近但机位、姿态或视线关系有明显变化，ok=true。
3. 只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或说明结尾与上一段尾帧哪里重复"
}
不要输出其他内容。`;
  const user = `上一段尾帧预描写：
${previousTail || "- 未提供"}

当前 H3 提示词：
${promptBody}

请判断当前提示词结尾是否与上一段尾帧过于相似，输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    signal,
  });
  return {
    ok: result.ok !== false,
    issues: String(result.issues || ""),
  };
}

async function validateSegmentProcess({
  job = null,
  segment,
  frames,
  promptBody,
  settings,
  visionImages,
  visionImageLabels = [],
  contextImages = [],
  contextImageLabels = [],
  signal,
}) {
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const endingPositions = Array.isArray(segment.endingPositions) && segment.endingPositions.length
    ? segment.endingPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
        .join("\n")
    : "- 无";
  const shotsText = Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map(
          (shot, index) =>
            `- 镜头${index + 1}（约 ${shot.startTime}—${shot.endTime}）：${shot.cameraDesc || ""}${shot.action ? `，动作：${shot.action}` : ""}${shot.dialogue ? `，台词：${shot.dialogue}` : ""}`,
        )
        .join("\n")
    : "- 未提供";
  const frameList = frames
    .map((frame) => `- 第 ${Math.max(1, Math.round(frame.approxSeconds))} 秒的画面（第 ${frames.indexOf(frame) + 1} 张图）`)
    .join("\n");
  const refList = (visionImages || [])
    .map(
      (item, index) =>
        `- 第 ${frames.length + (contextImages || []).length + index + 1} 张图：${visionImageLabels[index] || "角色/场景参考图"}（仅供辨认身份，不是本段画面）`,
    )
    .join("\n");
  const contextList = (contextImages || [])
    .map(
      (item, index) =>
        `- 第 ${frames.length + index + 1} 张图：${contextImageLabels[index] || "起始帧/上一段尾帧"}（连续性对比基准，不是本段过程帧）`,
    )
    .join("\n");
  const system = `你是 H3 视频过程检查员。你会收到从同一段视频里按时间顺序每秒抽取的过程帧（含秒级时间戳）和参考图，这些帧代表这段视频每秒发生的变化。你的任务是判断这段视频的“中段过程”是否达到了剧情原文想表达的结果、是否符合原文剧情走向，而不是只看结尾一帧。

判断规则：
1. 动作推进：相邻过程帧之间必须有可感知的进展（人物动作、姿态、表情、相对位置或镜头运动任一变化）。如果所有过程帧几乎相同（只有轻微光影/呼吸差异），说明整段画面静止或复读，ok=false。
2. 人物在场性：剧情要求出场的人物应在过程帧中出现；如果主要人物中途消失、凭空多出人物、或人物位置发生无过渡的跳变，ok=false。
3. 朝向与关系错乱：人物相对位置、朝向、接触关系与原文意图明显矛盾（例如该面对面却全程背对、接触部位与剧情不符），ok=false。
4. 画面崩坏：过程帧出现严重肢体畸变、面部崩坏、画面撕裂、黑屏花屏等明显质量问题，ok=false。
5. 时间轴大致吻合：过程帧内容与本段 shots 时间轴或提示词描述的先后顺序大致一致即可，抽帧时间戳是近似值，允许 ±2 秒误差，不要因为时间戳细微偏差判失败。
6. 轻微的画质噪点、构图与预期略有出入、抽帧恰好落在切镜瞬间，都不算失败。只在本段过程确实违背剧情意图或存在明显崩坏时判 false。
7. 提示词正文只是理解意图的参考材料，不是硬标准。若过程帧画面与本段起始状态/起始帧（若传入）一致且符合原文意图，但与提示词文字的细节（如手部位置、服装细节）矛盾，说明是提示词文字写错：ok 必须为 true，并在 issues 中说明"提示词文字与画面不符，建议修正提示词"，promptFeedback 填"提示词文字需修正：…"，禁止要求重拍视频。
8. 镜头缓推、缓拉、缓摇属于正常运镜发展：过程帧之间景别逐渐变化不算失败，只有无过渡的硬切跳变且违背 shots 时间轴时才算。但结尾帧景别单独检查（见规则 10）。
8.5 视线独立判定：检查过程帧中人物的眼睛朝向。画面里有互动对象（对方人物、被触碰部位、被操作物体）或明确事件方向时，人物却明显直视镜头/对观众表演（且原文没有要求对镜头说话），ok=false，issues 写明"人物看向镜头而非看向XX"。视线看向画外声源、闭眼、低头看接触部位都合法；只有眼睛明确对准观众方向才违规；单帧存疑不算，需多帧一致才判失败。
9. 你拥有视觉能力，必须结合实际过程帧图片判断，不能只凭文字推测。参考图（角色/场景设定图）只用于辨认人物身份，不作为过程帧的对比标准。
10. 结尾帧景别独立判定（与尾帧校验同标准，不依赖提示词是否描述了推近）：检查时间最靠后的过程帧（本段结尾附近的画面）。如果它已经是面部、头肩或身体局部占满画面的特写/近景（人物膝盖以上不完整、看不到任何环境参照物），且本段还有后续运镜空间，ok=false，issues 写明"结尾画面为特写/近景，缺少全局位置信息"，promptFeedback 写"结尾必须拉回或切出到人物膝盖以上/全身入画、且环境参照物可辨识的构图；推近面部的运镜只能放在段中"。若该特写只是段中推进的中间状态（后续帧已拉回），不算违规。

判定与置信度：
11. 能根据画面明确判断是否符合原文剧情走向时，confident=true，给出确定的 ok 判定。
12. 画面模糊、关键动作看不清、人物被大量遮挡、画面崩坏无法辨认，或你无法确定是否符合原文剧情走向时，confident=false：此时必须把 description 写详细——客观描述从每秒画面中看到的实际内容（人物、动作、姿态、相对位置、场景变化、发生顺序），ok 按你的最佳猜测填写，由更强的模型复核，不要硬编造结论。
13. 人物面向与空间方位描述（相对镜头，务必特别注意）：description 中描述人物时必须写清每个人物的面向（面向镜头/背对镜头/侧对镜头）和空间方位（相对当前机位/镜头的方位，如"镜头左前方""镜头右后方"，以及相对其他人物的方位关系），不要用"在房间中间""站着"这类模糊描述。这是判断剧情走向、人物关系与朝向是否正确的最关键依据。

图片记忆判定（与 ok 判定无关，总是执行）：
14. 从本段过程帧里找出所有能作为"图片记忆"的画面，写进 anchors 数组（对应上面列出的第 N 张过程帧图，时间戳是近似值，每段最多报 3 个，每帧一个元素）：
   - kind 为 "panorama"：主要人物同框的全景人物关系帧——主要人物同框、膝盖以上或全身入画、画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具）、无重大遮挡、能看清每个人物的相对站位与朝向。同一段可能有多帧合格，只报人物关系交代最完整、最接近本段结尾状态的一帧。
   - kind 为 "person"：镜头单独交代某个人物位置的画面——某个主要人物单独或占画面主体的镜头（如他独自走到窗台、独自进入门口），人物姿态与位置清晰、环境参照物可辨识、能看清他站在哪、面向哪。每个角色只报最新（时间最靠后）的一帧。
   - 同时存在全景帧与单人位置帧时都要报（组合记忆）；没有合格画面则 anchors 填空数组 []。
15. 当 anchors 为空数组时，判断传入的上一段图片记忆图（若有，在连续性对比基准里，标签含"图片记忆"）是否仍然适用于下一段：只要人物关系、场景、站位没有发生根本性变化（过时），keepMemory=true（保留旧记忆）；若本段剧情已根本改变站位/换了场景、旧图人物关系已完全过时，keepMemory=false（舍弃旧记忆）。没有传入旧记忆图时 keepMemory 填 null。

只输出 JSON：
{
  "ok": true,
  "confident": true,
  "issues": "没有问题，或列出过程帧与原文意图的具体差异（写清是第几张图、约几秒处）",
  "description": "对每秒过程帧实际画面的客观描述（confident=false 时必须详细填写；confident=true 时可填空字符串）",
  "promptFeedback": "如果过程没达到原文意图，写出需要强化进提示词的约束，例如动作节奏、人物在场、朝向关系",
  "anchors": [],
  "keepMemory": null
}
不要输出其他字段。`;
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段镜头时间轴：
${shotsText}

本段提示词正文（仅供理解意图，不是判定标准）：
${promptBody ? String(promptBody).slice(0, 2500) : "- 未提供"}

待检查的过程帧（按时间顺序，每秒 1 帧抽帧，已作为图片传入。这些画面代表这段视频每秒发生的变化，请判断是否符合原文剧情走向）：
${frameList}

连续性对比基准（起始帧/上一段尾帧，跟在过程帧之后传入，只用于对比人物姿态与画面是否延续，不是本段过程帧）：
${contextList || "- 无"}

角色/场景参考图清单（跟在连续性基准之后传入，仅供辨认人物身份，绝不能当成过程帧来判定）：
${refList || "- 无"}

图片记忆任务（与 ok 判定无关）：从过程帧中找出所有能作为"图片记忆"的画面写进 anchors——全景人物关系帧（主要人物同框、全身或大半身、环境参照物可辨识、能看清相对站位与朝向，kind=panorama，每段最多报 1 帧）和镜头单独交代某个主要人物位置的画面（人物单独或占画面主体、能看到他站在哪面向哪，kind=person，每个角色只报最新一帧，最多 2 帧）；同时存在时都要报。没有合格画面 anchors 填 []。anchors 为 [] 时，判断连续性基准里的上一段图片记忆图（若有）是否已过时，输出 keepMemory。请结合过程帧判断中段过程是否达到原文想表达的结果、是否符合原文剧情走向。若画面模糊、关键内容无法看清，请客观描述你看到的画面内容并把 confident 置为 false，输出 JSON。`;
  const images = frames.map((frame) => frame.path);
  for (const imagePath of contextImages || []) {
    if (images.length >= MAX_VISION_IMAGES) break;
    images.push(imagePath);
  }
  for (const imagePath of visionImages || []) {
    if (images.length >= MAX_VISION_IMAGES) break;
    images.push(imagePath);
  }
  const visionResult = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });

  const confident = visionResult.confident !== false;
  const visionIssues = String(visionResult.issues || "");
  const description = String(visionResult.description || "");
  // 兼容新旧 schema：新模型输出 anchors 数组；旧模型仍输出单值 anchorSec 时归一化为全景锚点。
  const normalizeAnchors = (result) => {
    if (Array.isArray(result.anchors) && result.anchors.length) {
      return result.anchors
        .map((item, index) => {
          const sec =
            item.sec == null || item.sec === "" ? null : Number(item.sec);
          if (sec == null || !Number.isFinite(sec)) return null;
          return {
            sec,
            kind: item.kind === "person" ? "person" : "panorama",
            subjects: Array.isArray(item.subjects)
              ? item.subjects.map((s) => String(s).trim()).filter(Boolean)
              : [],
            index,
          };
        })
        .filter(Boolean)
        .slice(0, 3);
    }
    if (result.anchorSec != null && result.anchorSec !== "") {
      const sec = Number(result.anchorSec);
      if (Number.isFinite(sec)) return [{ sec, kind: "panorama", subjects: [], index: 0 }];
    }
    return [];
  };
  if (confident) {
    return {
      ok: visionResult.ok !== false,
      confident: true,
      issues: visionIssues,
      promptFeedback: String(visionResult.promptFeedback || ""),
      description,
      anchors: normalizeAnchors(visionResult),
      keepMemory: visionResult.keepMemory == null ? null : visionResult.keepMemory !== false,
      escalated: false,
    };
  }

  // 保险机制：视觉模型无法判断时，把它看到的画面描述 + 原文甩给更强的文本模型复核
  const escalateSystem = `你是 H3 视频剧情复核员。视频视觉检查员无法明确判断某段视频是否符合剧情原文，它提供了从该视频每秒抽帧后看到的画面描述。你的任务：结合剧情原文和这段画面描述，判断这段视频的过程是否符合原文剧情走向。

判断规则：
1. 画面描述是唯一的事实依据（按时间顺序描述每秒画面，重点包含人物面向与空间方位——全部相对镜头的表述，如"面向镜头/背对镜头/镜头左前方"），不得臆测描述之外的画面。
2. 对照剧情原文，判断画面内容与原文想表达的情节、人物动作、位置关系、人物面向与空间方位、发生顺序是否一致。
3. 存疑从宽：只要画面描述与原文意图没有明显矛盾，或从描述中看不出明确违背原文的地方，ok=true（避免因视觉模型看不清而误杀重拍）。
4. 只有画面描述明显违背原文剧情（人物动作、位置关系、情节顺序与原文相反或完全无关）时，ok=false。
5. 提示词正文只是参考材料，不是硬标准。

只输出 JSON：
{
  "ok": true,
  "issues": "复核结论与依据，说明画面描述与原文的对应或矛盾之处",
  "promptFeedback": "如果复核认为未达到原文意图，写出需要强化进提示词的约束；否则填空字符串"
}
不要输出其他字段。`;

  const escalateUser = `剧情原文：
${segment.storyText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段结束状态：
${endingPositions}

本段位移 / 姿势变化：
${stateChanges}

视觉模型对视频过程帧（每秒 1 帧）的画面描述：
${description || "- 视觉模型未提供描述"}

请结合剧情原文判断这段视频过程是否符合原文剧情走向，输出 JSON。`;

  const escalated = await chatJsonLogic({
    system: escalateSystem,
    user: escalateUser,
    settings,
    signal,
  });
  return {
    ok: escalated.ok !== false,
    confident: true,
    issues: String(escalated.issues || ""),
    promptFeedback: String(escalated.promptFeedback || ""),
    visionIssues,
    description,
    anchors: normalizeAnchors(visionResult),
    keepMemory: visionResult.keepMemory == null ? null : visionResult.keepMemory !== false,
    escalated: true,
  };
}

function buildSegmentBaseName(segment, segmentIndex, mode, duration) {
  const title = sanitizeFileName(segment.title);
  const safeMode = sanitizeFileName(mode || segment.mode || "片段");
  return `第${String(segmentIndex).padStart(2, "0")}段_${title}_${safeMode}_${Number(duration) || 10}s`;
}

async function exportFile(settings, jobId, fileName, sourcePath) {
  const outputRoot = resolveOutputDir(settings);
  const outputDir = path.join(outputRoot, jobId);
  await fs.mkdir(outputDir, { recursive: true });
  const destination = path.join(outputDir, fileName);
  await fs.copyFile(sourcePath, destination);
  return destination;
}

function localUrl(jobDir, relativePath) {
  const parts = relativePath.split(path.sep).map((part) => encodeURIComponent(part));
  return `/media/jobs/${path.basename(jobDir)}/${parts.join("/")}`;
}

// 图片记忆：把选中的记忆帧（全景关系帧或单人物位置帧）持久化到 UPLOADS_DIR，
// 返回可加入 job.images 的图片记录。只在任务内引用（kind=relationAnchor），
// 不写入全局 images.json，避免污染参考图库。
async function persistRelationAnchor(sourcePath, label, extra = {}) {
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

function assetAliases(name) {
  const value = String(name || "").trim();
  if (/女主|女主角/.test(value)) return ["女主", "女一", "女一裸体"];
  if (/男主|男主角/.test(value)) return ["男主", "男一", "裸体男一", "男一只漏阴茎"];
  if (/女配/.test(value)) return ["女配", "女二", "女二裸体"];
  if (/男配/.test(value)) return ["男配", "男二", "男二裸体"];
  return [value];
}

function assetAlreadyExists(item, images) {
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
    const aliases = assetAliases(name);
    return list.some((image) => {
      const label = String(image.label || "").trim();
      if (!label) return false;
      if (image.kind === "startFrame" || image.kind === "lastFrame") return label === name;
      return aliases.some(
        (alias) =>
          alias &&
          (label === alias || (alias.length >= 2 && label.includes(alias))),
      );
    });
  }
  return list.some((image) => String(image.label || "").trim() === name);
}

export class JobManager {
  constructor() {
    this.jobs = new Map();
    this.chain = Promise.resolve();
  }

  schedulePersist(job, delayMs = 3000) {
    if (job.persistTimer) return;
    job.persistTimer = setTimeout(() => {
      job.persistTimer = null;
      this.persistJob(job).catch(() => {});
    }, delayMs);
    if (job.persistTimer.unref) job.persistTimer.unref();
  }

  async persistJob(job) {
    if (!job?.id) return;
    const snapshot = {};
    for (const key of PERSIST_FIELDS) {
      if (job[key] !== undefined) snapshot[key] = job[key];
    }
    snapshot.updatedAt = new Date().toISOString();
    snapshot.events = (job.events || []).slice(-300);
    const jobDir = path.join(JOBS_DIR, job.id);
    await fs.mkdir(jobDir, { recursive: true });
    await fs.writeFile(
      path.join(jobDir, "job.json"),
      JSON.stringify(snapshot),
      "utf8",
    );
  }

  async loadPersisted() {
    let entries = [];
    let restored = 0;
    try {
      entries = await fs.readdir(JOBS_DIR, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let snapshot = null;
      try {
        snapshot = JSON.parse(
          await fs.readFile(path.join(JOBS_DIR, entry.name, "job.json"), "utf8"),
        );
      } catch {
        continue;
      }
      if (!snapshot?.id) continue;
      const job = {
        ...snapshot,
        controller: new AbortController(),
        listeners: new Set(),
        events: Array.isArray(snapshot.events) ? snapshot.events : [],
        persistTimer: null,
      };
      if (job.status === "running" || job.status === "queued") {
        job.status = "interrupted";
        job.events.push({
          type: "warning",
          message: "服务重启，任务已中断；已完成的段落与进度已恢复，可从断点继续生成",
          data: {},
          at: new Date().toISOString(),
        });
      }
      if (Array.isArray(job.segments)) {
        const castNames = collectCastNames(job.segments);
        job.segments = job.segments.map((segment) => {
          if (segment?.dialogueManual === true) return segment;
          const details = Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [];
          const hasUnattributed = details.some((item) => item?.text && !item?.speaker);
          return hasUnattributed ? syncDialogueFields(segment, castNames) : segment;
        });
      }
      // 恢复白膜确认门：awaitingWhiteMembraneConfirms 已持久化，但 whiteMembraneGates /
      // whiteMembraneGatePromises（内含 Promise）无法序列化、恢复后为空。若不复建幽灵门，
      // 前端白膜确认窗口点「确认/跳过」时后端找不到门，抛「该任务当前没有等待确认的白膜」，
      // awaiting 永远清不掉——白膜确认窗口一直弹出且关不掉。复建后确认/跳过可正常清除 awaiting，
      // H3 阶段也能照常拿到门承诺等待确认。
      if (Array.isArray(job.awaitingWhiteMembraneConfirms) && job.awaitingWhiteMembraneConfirms.length) {
        job.whiteMembraneGates = [];
        job.whiteMembraneGatePromises = {};
        for (const entry of job.awaitingWhiteMembraneConfirms) {
          const sceneKey = String(entry?.sceneName || "").trim();
          if (!sceneKey) continue;
          this.createWhiteMembraneGate(job, {
            sceneName: sceneKey,
            blockingLayout: entry.blockingLayout || null,
            whiteMembrane: entry.whiteMembrane || null,
            sceneImage: entry.sceneImageUrl ? { url: entry.sceneImageUrl } : null,
            characterModels: Array.isArray(entry.characterModels) ? entry.characterModels : [],
            gateId: entry.gateId || undefined,
          });
          console.log(`[恢复] 任务 ${job.id} 重建白膜门「${sceneKey}」 gateId=${entry?.gateId || "(new)"}`);
        }
      }
      this.jobs.set(job.id, job);
      restored += 1;
    }
    return restored;
  }

  async createJob(input = {}) {
    const settings = await loadSettings();
    // 前端传入的图片可能是过期副本（缺 humanConfirmed/布局指纹等运行期元数据）——
    // 与图片库按 id 合并、库记录优先，保证新任务从权威状态出发：
    // 已人工确认的位置图才能被复用判定命中，而不是被当成未确认图删除重做。
    const libraryImages = await listImages();
    const libraryById = new Map(libraryImages.map((image) => [image.id, image]));
    const images = (input.images || libraryImages).map(
      (image) => libraryById.get(image.id) || image,
    );
    const startingFrame =
      Number(input.startIndex || 0) === 0
        ? images.find((image) => image.kind === "startFrame") ||
          images.find((image) => image.kind === "lastFrame")
        : null;
    const job = {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "queued",
      story: input.story || "",
      notes: input.notes || "",
      images,
      settings,
      options: {
        engine: input.engine || (settings.app.demoMode ? "demo" : "comfy"),
        defaultDuration: Number(input.defaultDuration ?? settings.generation.defaultDuration),
        startIndex: Number(input.startIndex ?? 0),
        maxRefImages: Number(input.maxRefImages ?? settings.generation.maxRefImages ?? 9),
        pipeline: String(input.pipeline || settings.generation?.pipeline || "minimal"),
        // 动作迁移必然需要跨段接续（尾帧→首帧 + lastVideo 运动上下文 + 潜空间接续）
        useRefVideo: input.pipeline === "actionMigrate"
          ? true
          : Boolean(input.useRefVideo ?? settings.generation?.useRefVideo ?? false),
        useLastFrame: input.pipeline === "actionMigrate"
          ? true
          : Boolean(input.useLastFrame ?? settings.generation.useLastFrame),
        singleSegment: Boolean(input.singleSegment),
        fullAuto: Boolean(input.fullAuto),
      },
      segments: Array.isArray(input.segments) ? input.segments : null,
      currentSegmentIndex: null,
      currentPrompt: null,
      currentRefs: [],
      results: [],
      initialStartFramePath: startingFrame ? path.join(UPLOADS_DIR, startingFrame.filename) : null,
      initialStartFrameUrl: startingFrame ? startingFrame.url : null,
      lastFramePath: typeof input.lastFramePath === "string" ? input.lastFramePath : null,
      lastFrameFileUrl: typeof input.lastFrameFileUrl === "string" ? input.lastFrameFileUrl : null,
      lastVideoPath: typeof input.lastVideoPath === "string" ? input.lastVideoPath : null,
      lastVideoFileUrl: typeof input.lastVideoFileUrl === "string" ? input.lastVideoFileUrl : null,
      progress: { current: 0, total: 0 },
      error: null,
      cancelled: false,
      // 总控 Agent 状态：惰性——默认 null，首次激活（对话/求助）时才初始化，零 token 消耗
      agentState: null,
      controller: new AbortController(),
      listeners: new Set(),
      events: [
        {
          type: "status",
          message: "任务已创建",
          data: {},
          at: new Date().toISOString(),
        },
      ],
    };
    if (job.segments && job.notes) {
      const castNames = collectCastNames(job.segments);
      job.segments = job.segments.map((segment) =>
        syncDialogueFields({ ...segment, globalNotes: segment.globalNotes || job.notes }, castNames),
      );
    } else if (job.segments) {
      const castNames = collectCastNames(job.segments);
      job.segments = job.segments.map((segment) => syncDialogueFields(segment, castNames));
    }
    this.jobs.set(job.id, job);
    return job;
  }

  async createHqJob(sourceId) {
    const id = String(sourceId || "").trim();
    if (!id) throw new Error("缺少源任务 ID");
    const sourceDir = path.join(JOBS_DIR, id);
    let source = this.jobs.get(id) || null;
    if (!source) {
      try {
        source = JSON.parse(await fs.readFile(path.join(sourceDir, "job.json"), "utf8"));
      } catch {
        throw new Error(`找不到源任务 ${id} 的数据`);
      }
    }
    if (source.options?.engine === "demo") throw new Error("演示任务不支持高清直出");
    if (!Array.isArray(source.segments) || !source.segments.length) {
      throw new Error("源任务没有分段数据，无法高清直出");
    }
    let available = 0;
    for (let i = 0; i < source.segments.length; i += 1) {
      try {
        await fs.access(path.join(sourceDir, `replay_seg_${String(i + 1).padStart(2, "0")}.json`));
        available += 1;
      } catch {
        // 该段无复用数据。
      }
    }
    if (!available) {
      throw new Error("源任务没有可复用的渲染数据：需要先用当前版本工作流生成一次（旧任务缺少 replay 文件）");
    }
    const settings = await loadSettings();
    const clonedSettings = structuredClone(source.settings || settings);
    clonedSettings.generation = {
      ...(clonedSettings.generation || {}),
      quality: "final",
      validateProcess: false,
      validateTailFrame: false,
    };
    const job = {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "queued",
      story: source.story || "",
      notes: source.notes || "",
      images: Array.isArray(source.images) ? source.images : [],
      settings: clonedSettings,
      options: {
        engine: source.options?.engine || "comfy",
        defaultDuration: Number(source.options?.defaultDuration ?? 10),
        useLastFrame: false,
        startIndex: 0,
        maxRefImages: Number(source.options?.maxRefImages ?? 9),
        pipeline: "minimal",
        useRefVideo: false,
        singleSegment: false,
        fullAuto: false,
        hqFrom: id,
      },
      segments: source.segments.map((segment) => ({ ...segment })),
      currentSegmentIndex: null,
      currentPrompt: null,
      currentRefs: [],
      results: [],
      initialStartFramePath: source.initialStartFramePath || null,
      initialStartFrameUrl: source.initialStartFrameUrl || null,
      lastFramePath: null,
      lastFrameFileUrl: null,
      lastVideoPath: null,
      lastVideoFileUrl: null,
      progress: { current: 0, total: available },
      error: null,
      cancelled: false,
      controller: new AbortController(),
      listeners: new Set(),
      events: [
        {
          type: "status",
          message: `高清直出任务已创建：复用任务 ${id} 已验证的 ${available} 段提示词与参考图`,
          data: { hqFrom: id },
          at: new Date().toISOString(),
        },
      ],
    };
    this.jobs.set(job.id, job);
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list() {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => this.publicJob(job));
  }

  async deleteJob(id, { deleteExports = true } = {}) {
    const key = String(id || "").trim();
    if (!key || !/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("无效的任务 ID");
    const live = this.jobs.get(key) || null;
    if (live && ["running", "queued", "segmenting", "generating"].includes(live.status)) {
      throw new Error("任务正在运行，请先取消再删除");
    }
    const jobDir = path.join(JOBS_DIR, key);
    let snapshot = live;
    if (!snapshot) {
      try {
        snapshot = JSON.parse(await fs.readFile(path.join(jobDir, "job.json"), "utf8"));
      } catch {
        snapshot = null;
      }
    }
    const dirExists = await fs
      .stat(jobDir)
      .then(() => true)
      .catch(() => false);
    if (!snapshot && !dirExists) throw new Error("任务不存在或已删除");
    if (live) this.jobs.delete(key);
    const removed = [];
    if (dirExists) {
      await fs.rm(jobDir, { recursive: true, force: true });
      removed.push(jobDir);
    }
    if (deleteExports) {
      try {
        const settings = snapshot?.settings || (await loadSettings());
        const exportDir = path.join(resolveOutputDir(settings), key);
        await fs.rm(exportDir, { recursive: true, force: true });
        removed.push(exportDir);
      } catch {
        // 导出目录可能不存在。
      }
    }
    return { removed, hadResults: Boolean(snapshot?.results?.length) };
  }

  cancel(id) {
    const job = this.get(id);
    if (!job) return false;
    job.cancelled = true;
    job.controller.abort();
    for (const gate of job.positionGates || []) {
      gate.resolve({ action: "cancelled" });
    }
    job.positionGates = [];
    job.awaitingPositionConfirms = [];
    job.positionGatePromises = {};
    for (const gate of job.whiteMembraneGates || []) {
      gate.resolve({ action: "cancelled" });
    }
    job.whiteMembraneGates = [];
    job.awaitingWhiteMembraneConfirms = [];
    job.whiteMembraneGatePromises = {};
    cancelActiveLlmRequests();
    this.addEvent(job, "status", "正在取消任务并通知模型端停止生成…");
    if (job.status === "running" || job.status === "queued") {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
    }
    if (!job._cancelWatchdog) {
      job._cancelWatchdog = setTimeout(() => {
        if (job.status === "running" || job.status === "queued") {
          job.status = "cancelled";
          cancelActiveLlmRequests();
          this.addEvent(job, "status", "任务已强制取消");
        }
      }, 3000);
    }
    return true;
  }

  // 位置图确认门（多门并发）：每个场景链首各挂各的门，门挂起期间流水线继续处理其他场景，
  // 场景链只在自己的链头等自己的门（runWorkerLoop → chainGatePromise）。
  // 门承诺登记在 job.positionGatePromises（按场景名/“__opening”索引），供场景链按需 await；
  // 同一场景重复挂门时旧门按 skip 了结。opening=true 时额外登记 __opening 键
  // （开场门场景名可能取自场景图标签而非 segment.scene，两条键都能找到同一个门）。
  awaitPositionConfirm(job, { image, passed, verify, sceneName, attempts, opening = false }) {
    const sceneKey = String(sceneName || "").trim();
    const gateKey = sceneKey || "__opening";
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    job.positionGates = job.positionGates || [];
    job.awaitingPositionConfirms = job.awaitingPositionConfirms || [];
    job.positionGatePromises = job.positionGatePromises || {};
    const stale = job.positionGates.find((gate) => gate.gateKey === gateKey);
    if (stale) stale.resolve({ action: "skip", image: null });
    const gate = {
      gateId: `${gateKey}|${image?.id || `${Date.now()}-${job.positionGates.length}`}`,
      gateKey,
      imageId: image?.id || null,
      sceneName: sceneKey,
      resolve: (decision) => {
        job.positionGates = job.positionGates.filter((item) => item !== gate);
        job.awaitingPositionConfirms = job.awaitingPositionConfirms.filter(
          (item) => item.gateId !== gate.gateId,
        );
        if (job.positionGatePromises[gateKey] === promise) delete job.positionGatePromises[gateKey];
        if (job.positionGatePromises.__opening === promise) delete job.positionGatePromises.__opening;
        settle(decision);
      },
    };
    job.positionGates.push(gate);
    job.positionGatePromises[gateKey] = promise;
    if (opening) job.positionGatePromises.__opening = promise;
    const unverified = Boolean(verify?.unverified);
    const statusText = passed
      ? unverified
        ? "未经自动校验——校验服务不可用，请人工仔细把关站位/朝向/人数"
        : "自动校验通过"
      : `自动校验未过：${String(verify?.issues || "").slice(0, 120)}`;
    job.awaitingPositionConfirms.push({
      gateId: gate.gateId,
      imageId: image?.id || null,
      imageUrl: image?.url || null,
      imageLabel: image?.label || "",
      sceneName: sceneKey,
      passed: Boolean(passed),
      unverified,
      attempts: Number(attempts) || 1,
      issues: String(verify?.issues || "").slice(0, 800),
      canEditLayout: Boolean(image?.blockingLayout),
    });
    this.addEvent(
      job,
      "opening_frame",
      `【位置图·待确认】位置图「${image?.label || "位置关系图"}」已就绪（${statusText}）。等待人工确认——该场景链暂候，其余场景继续处理不受阻塞`,
      { imageId: image?.id || null },
    );
    return promise;
  }

  // 开场门的确认结果由 then 回调落地（positionAnchorImage / 日志），调用方不再 await，
  // 这样开场图等人工确认时，后续场景的拆解/场景图/位置图合成照常进行。
  attachOpeningGateDecision(job, gatePromise) {
    gatePromise.then((decision) => {
      if (job.cancelled || decision.action === "cancelled") return;
      if (decision.action === "confirm" && decision.image) {
        job.positionAnchorImage = decision.image;
        this.addEvent(
          job,
          "opening_frame",
          `人工已确认位置关系图「${decision.image.label}」，作为第一段参考图传入，开始生成视频`,
          { image: decision.image },
        );
      } else {
        this.addEvent(job, "opening_frame", "人工选择不使用位置图，第一段将按普通参考图生成");
      }
    });
    return gatePromise;
  }

  // 场景链首门的确认结果同样由 then 回调落地（锚定/日志），挂门不阻塞后续场景处理。
  attachChainGateDecision(job, sceneName, gatePromise, anchorPositionImage) {
    gatePromise.then((decision) => {
      if (job.cancelled || decision.action === "cancelled") return;
      if (decision.action === "confirm") {
        anchorPositionImage(sceneName, decision.image);
      } else {
        this.addEvent(
          job,
          "chain_position",
          `人工选择不使用场景「${sceneName}」位置图，该链首按普通参考图生成`,
        );
      }
    });
    return gatePromise;
  }

  async resolvePositionConfirm(id, body = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const gates = job.positionGates || [];
    if (!gates.length) throw new Error("该任务当前没有等待确认的位置图");
    const wantedImageId = body.imageId ? String(body.imageId) : "";
    const wantedScene = body.sceneName ? String(body.sceneName).trim() : "";
    const gate =
      (wantedImageId && gates.find((item) => String(item.imageId || "") === wantedImageId)) ||
      (wantedScene && gates.find((item) => item.sceneName === wantedScene)) ||
      gates[0];
    const action = body.action === "skip" ? "skip" : "confirm";
    if (action === "skip") {
      gate.resolve({ action: "skip", image: null });
      return { ok: true, action: "skip" };
    }
    const labelBase = gate.sceneName ? `位置关系·${gate.sceneName}` : "位置关系·开场";
    const images = await listImages();
    const matches = images.filter(
      (item) =>
        item.kind === "position" &&
        String(item.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
    );
    let image =
      images.find((item) => item.id === gate.imageId) ||
      (matches.length
        ? matches.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0]
        : null);
    if (!image) throw new Error("找不到待确认的位置图（可能已被删除），请选择跳过或删除后重跑任务");
    if (!image.humanConfirmed) {
      try {
        await updateImage(image.id, { humanConfirmed: true });
        image = { ...image, humanConfirmed: true };
      } catch {
        // 标记失败不影响本次确认。
      }
    }
    // 确认标记必须同步回 job.images（按 id 原位替换），否则任务快照/重启数据里
    // 该图仍是“未确认”，重跑时人工确认过的位置图会被指纹比对删除重做。
    if ((job.images || []).some((item) => item.id === image.id)) {
      job.images = (job.images || []).map((item) => (item.id === image.id ? image : item));
    } else {
      job.images = [...(job.images || []), image];
    }
    const libraryIds = new Set(images.map((item) => item.id));
    job.images = (job.images || []).filter(
      (item) => item.kind !== "position" || libraryIds.has(item.id) || item.id === image.id,
    );
    gate.resolve({ action: "confirm", image });
    return { ok: true, action: "confirm", image };
  }

  // 真实白膜生成：TRELLIS.2 神经重建把场景底图变成 3D 白膜（几何+烘焙贴图 GLB，低面数）。
  // 产物已归一化到工作台地板系（10m 跨度、中心原点、地板 y=0），与人物 floorX/floorY 网格
  // 同坐标系直接对齐。同图缓存复用（重复场景/重跑任务不重建）。失败＝硬错误中止链路，
  // 绝不降级回 img2scene 深度壳或 LLM 程序化方块。
  async generateSceneWhiteMembrane(job, sceneName, sceneImage) {
    const sceneKey = String(sceneName || "").trim();
    if (!sceneImage?.filename) {
      this.addEvent(job, "error", `【白膜】场景「${sceneKey}」没有场景底图，无法生成真实白膜（不降级，链路中止）`);
      throw new Error(`场景「${sceneKey}」没有场景底图，真实白膜无法生成（不降级）`);
    }
    const imagePath = path.join(UPLOADS_DIR, sceneImage.filename);
    try {
      const settings = await loadSettings();
      this.addEvent(
        job,
        "white_membrane",
        `【白膜】场景「${sceneKey}」TRELLIS 神经重建白膜：单图 → 低面数几何＋烘焙贴图（约 8 分钟，同图缓存复用）…`,
        { sceneName: sceneKey },
      );
      const wm = await ensureTrellisScene(imagePath, {
        name: path.parse(sceneImage.filename).name,
        comfyUrl: settings.trellis?.baseUrl,
      });
      const whiteMembrane = {
        glbUrl: wm.glbUrl,
        objUrl: wm.objUrl,
        source: "trellis",
        faces: wm.meta?.faces ?? null,
        spanMeters: wm.meta?.spanMeters ?? null,
        heightMeters: wm.meta?.heightMeters ?? null,
      };
      this.addEvent(
        job,
        "white_membrane",
        `【白膜】场景「${sceneKey}」真实白膜已就绪（TRELLIS 重建${wm.cached ? "·命中缓存" : "完成"}：${wm.meta?.faces ?? "?"} 面、${wm.meta?.spanMeters ?? "?"}m 跨度、烘焙贴图 GLB 挂入确认门）`,
        { sceneName: sceneKey, whiteMembrane },
      );
      return whiteMembrane;
    } catch (error) {
      this.addEvent(job, "error", `【白膜】场景「${sceneKey}」真实白膜生成失败（TRELLIS）：${error.message}`);
      throw new Error(`场景「${sceneKey}」真实白膜生成失败（不降级）：${error.message}`);
    }
  }

  // 人物白膜：场景内每个有角色表参考图的人物，TRELLIS 多视图重建（角色表四视图→低面数
  // 白膜 8000 面，1.75m 归一化，同表缓存复用）。产物挂到白膜确认卡替换胶囊人偶。
  // 失败＝硬错误中止（与场景白膜同规则，绝不静默降级回胶囊）。
  async generateCharacterWhiteMembranes(job, sceneName, characterRefs) {
    const models = [];
    for (const ref of characterRefs || []) {
      const name = String(ref?.name || "").trim();
      if (!name || !ref?.image?.filename) continue;
      const sheetPath = path.join(UPLOADS_DIR, ref.image.filename);
      try {
        const settings = await loadSettings();
        this.addEvent(
          job,
          "white_membrane",
          `【白膜】人物「${name}」TRELLIS 多视图重建（角色表四视图自动切割→低面数白膜，约 8 分钟，同表缓存复用）…`,
          { sceneName, characterName: name },
        );
        const cm = await ensureTrellisCharacter(sheetPath, { name, comfyUrl: settings.trellis?.baseUrl });
        // 建模后自动绑定骨骼：静态 GLB → Quaternius 动作库绑定（53 骨骼 + 46 动作）的 GLB，
        // 白膜确认门里就能直接播放 LLM 选定的动作摆位。绑定失败不阻断建模（回退静态模型，明确告警）。
        let rig = null;
        try {
          rig = await ensureCharacterRig(cm.glbPath, { name, height: cm.meta?.heightMeters ?? 1.75 });
        } catch (rigError) {
          this.addEvent(
            job,
            "white_membrane",
            `【白膜】人物「${name}」骨骼绑定失败，回退静态模型（无动作）：${rigError.message}`,
            { sceneName, characterName: name },
          );
        }
        models.push({
          name,
          glbUrl: rig?.glbUrl || cm.glbUrl,
          staticGlbUrl: cm.glbUrl,
          heightMeters: cm.meta?.heightMeters ?? 1.75,
          cached: cm.cached,
          rigged: Boolean(rig),
        });
        this.addEvent(
          job,
          "white_membrane",
          `【白膜】人物「${name}」白膜已就绪（${cm.cached ? "命中缓存" : "重建完成"}：${cm.meta?.faces ?? "?"} 面，1.75m 归一化，贴图 GLB 挂入确认门${rig ? "，骨骼已绑定可播放动作" : ""}）`,
          { sceneName, characterName: name },
        );
      } catch (error) {
        this.addEvent(job, "error", `【白膜】人物「${name}」白膜生成失败（TRELLIS）：${error.message}`);
        throw new Error(`人物「${name}」白膜生成失败（不降级）：${error.message}`);
      }
    }
    return models;
  }

  // 白膜确认门：真实白膜（TRELLIS GLB 几何+烘焙贴图）＋视觉 LLM 人物站位就绪后、
  // H3 抽帧前暂停场景链。前端在 3D 编辑器里看到重建白膜＋人物，可微调摆位/朝向，
  // 确认后才放行到 H3 合成位置图。
  // 门承诺登记在 job.whiteMembraneGatePromises（按场景名索引），供 ensureChainPositionImages
  // 阶段四在调用 H3 合成前 await——通过与 positionGatePromises 并行的独立注册表，两者互不覆盖。
  // gateType='whiteMembrane' 让前端能区分"白膜待确认"和"位置图待确认"两类门。
  // 建门逻辑抽成 createWhiteMembraneGate 供 awaitWhiteMembraneConfirm 与任务恢复（loadPersisted）
  // 共用，保证两路登记结构一致（awaiting 条目 + gate 表 + 门承诺）。
  createWhiteMembraneGate(job, { sceneName, blockingLayout, whiteMembrane, sceneImage, characterModels, gateId }) {
    const sceneKey = String(sceneName || "").trim();
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    job.whiteMembraneGates = job.whiteMembraneGates || [];
    job.awaitingWhiteMembraneConfirms = job.awaitingWhiteMembraneConfirms || [];
    job.whiteMembraneGatePromises = job.whiteMembraneGatePromises || {};
    const stale = job.whiteMembraneGates.find((gate) => gate.gateKey === sceneKey);
    if (stale) stale.resolve({ action: "skip", layout: null });
    const gate = {
      gateId: gateId || `wm|${sceneKey}|${Date.now()}-${job.whiteMembraneGates.length}`,
      gateKey: sceneKey,
      sceneName: sceneKey,
      resolve: (decision) => {
        job.whiteMembraneGates = job.whiteMembraneGates.filter((item) => item !== gate);
        job.awaitingWhiteMembraneConfirms = job.awaitingWhiteMembraneConfirms.filter(
          (item) => item.gateId !== gate.gateId,
        );
        if (job.whiteMembraneGatePromises[sceneKey] === promise) delete job.whiteMembraneGatePromises[sceneKey];
        settle(decision);
      },
    };
    job.whiteMembraneGates.push(gate);
    job.whiteMembraneGatePromises[sceneKey] = promise;
    // 任务恢复（loadPersisted）时 awaitingWhiteMembraneConfirms 已反序列化填好，
    // 此处按 gateId/sceneName 去重，避免同一场景重复登记条目导致前端弹多张卡。
    const duplicated = (job.awaitingWhiteMembraneConfirms || []).some(
      (item) => item.gateId === gate.gateId || item.sceneName === sceneKey,
    );
    if (duplicated) return gate;
    job.awaitingWhiteMembraneConfirms.push({
      gateType: "whiteMembrane",
      gateId: gate.gateId,
      sceneName: sceneKey,
      imageLabel: `白膜·${sceneName}`,
      imageId: null,
      imageUrl: null,
      sceneImageUrl: sceneImage?.url || null,
      whiteMembrane: {
        glbUrl: whiteMembrane?.glbUrl || null,
        objUrl: whiteMembrane?.objUrl || null,
        source: whiteMembrane?.source || null,
      },
      characterModels: Array.isArray(characterModels) ? characterModels : [],
      blockingLayout,
      canEditLayout: Boolean(blockingLayout),
    });
    return gate;
  }

  awaitWhiteMembraneConfirm(job, { sceneName, blockingLayout, whiteMembrane, sceneImage, characterModels }) {
    const sceneKey = String(sceneName || "").trim();
    const gate = this.createWhiteMembraneGate(job, {
      sceneName: sceneKey,
      blockingLayout,
      whiteMembrane,
      sceneImage,
      characterModels,
    });
    const promise = job.whiteMembraneGatePromises[sceneKey];
    this.addEvent(
      job,
      "white_membrane",
      `【白膜·待确认】场景「${sceneName}」白膜已就绪（${whiteMembrane?.glbUrl ? "TRELLIS 重建白膜＋" : ""}${(Array.isArray(characterModels) ? characterModels : []).length} 个人物真实模型＋人物站位），请确认/微调摆位——确认后进入 H3 抽帧合成位置图`,
      { sceneName, gateType: "whiteMembrane", whiteMembrane },
    );
    return promise;
  }

  async resolveWhiteMembraneConfirm(id, body = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const gates = job.whiteMembraneGates || [];
    if (!gates.length) throw new Error("该任务当前没有等待确认的白膜");
    const wantedScene = body.sceneName ? String(body.sceneName).trim() : "";
    const gate =
      (wantedScene && gates.find((item) => item.sceneName === wantedScene)) || gates[0];
    const action = body.action === "skip" ? "skip" : "confirm";
    if (action === "skip") {
      gate.resolve({ action: "skip", layout: null });
      this.addEvent(job, "white_membrane", `场景「${gate.sceneName}」跳过白膜确认，按当前布局直接进入 H3 抽帧`);
      return { ok: true, action: "skip" };
    }
    // 确认时可携带微调后的 blockingLayout（用户在前端 3D 编辑器拖过人物/锚点）。
    // 阶段四 H3 合成会读取该布局并优先采用；未携带则沿用生成时注入真实白膜锚点的布局。
    const layout = body.blockingLayout || null;
    if (layout) {
      try {
        // 前端确认体只回传 floor 坐标（俯视为唯一事实源，画面坐标由投影重算）：
        // 归一必须 floor-first。旧写法两处皆错——knownCharacters=null 在 normalize 内
        // .filter 直接抛错（微调被静默丢弃）；screenFirst 条件对 proj=nominal 布局恒 true，
        // 缺 x/y 的人物全部被 clamp 到画面中心 (50,50)。
        const awaitingEntry = (job.awaitingWhiteMembraneConfirms || []).find(
          (item) => item.gateId === gate.gateId || item.sceneName === gate.sceneName,
        );
        const original = awaitingEntry?.blockingLayout || null;
        const base = normalizeBlockingLayout(layout, [], { screenFirst: false });
        // 前端确认体不带 silhouette/facing/refLabel 等人物几何字段，从挂门时的原布局按名字
        // 合并回来；白膜 OBJ 引用同理保留——确认后的布局必须是完整布局而非瘦身版。
        const merged = base
          ? {
              ...base,
              ...(layout.whiteMembrane || original?.whiteMembrane
                ? { whiteMembrane: layout.whiteMembrane || original?.whiteMembrane }
                : {}),
              characters: base.characters.map((item) => {
                const orig = (original?.characters || []).find(
                  (o) => String(o?.name || "").trim() === item.name,
                );
                if (!orig) return item;
                return {
                  ...item,
                  ...(!item.silhouette && orig.silhouette ? { silhouette: orig.silhouette } : {}),
                  ...(!item.facing && orig.facing ? { facing: orig.facing } : {}),
                  ...(!item.refLabel && orig.refLabel ? { refLabel: orig.refLabel } : {}),
                  ...(!item.insideDoor && orig.insideDoor ? { insideDoor: true } : {}),
                };
              }),
            }
          : null;
        gate.resolve({ action: "confirm", layout: merged, raw: layout });
      } catch (layoutError) {
        this.addEvent(job, "warning", `场景「${gate.sceneName}」白膜微调布局归一失败，沿用原布局：${layoutError.message}`);
        gate.resolve({ action: "confirm", layout: null, raw: null });
      }
    } else {
      gate.resolve({ action: "confirm", layout: null, raw: null });
    }
    this.addEvent(
      job,
      "white_membrane",
      `场景「${gate.sceneName}」白膜已确认${layout ? "（采用微调后的站位布局）" : "（沿用原布局）"}，进入 H3 抽帧合成位置图`,
    );
    return { ok: true, action: "confirm" };
  }

  // 阶段四给某个场景链取白膜确认门的承诺；没有门返回 null。
  // 门承诺登记在 job 上（job.whiteMembraneGatePromises），必须按 job 查——
  // 之前误读管理器实例 this 上的同名属性（恒 undefined），导致 H3 合成从不等门直接开烧。
  whiteMembraneGatePromise(job, sceneName) {
    const key = String(sceneName || "").trim();
    return (job?.whiteMembraneGatePromises || {})[key] || null;
  }

  findPositionConfirmJob(labelBase) {
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      for (const gate of job.positionGates || []) {
        const gateLabel = gate.sceneName ? `位置关系·${gate.sceneName}` : "位置关系·开场";
        if (gateLabel === labelBase) return job;
      }
    }
    return null;
  }

  // 布局编辑重合成后，刷新对应门的待确认信息（换图后 gate.imageId 也要跟上，
  // 否则 resolvePositionConfirm 按图定位会找不到门）。
  refreshPositionConfirmContext(job, { image, passed, issues, attempts }) {
    if (!job?.positionGates?.length || !(job.awaitingPositionConfirms || []).length) return;
    const sceneName = String(image?.label || "").replace(/^位置关系·/, "").replace(/（[^）]*）$/, "").trim();
    const entry =
      (image?.id && job.awaitingPositionConfirms.find((item) => item.imageId === image.id)) ||
      job.awaitingPositionConfirms.find((item) => item.sceneName === sceneName);
    if (!entry) return;
    const gate = job.positionGates.find((item) => item.gateId === entry.gateId);
    if (gate) gate.imageId = image?.id || gate.imageId;
    const index = job.awaitingPositionConfirms.indexOf(entry);
    job.awaitingPositionConfirms[index] = {
      ...entry,
      imageId: image?.id || entry.imageId,
      imageUrl: image?.url || entry.imageUrl,
      imageLabel: image?.label || entry.imageLabel,
      passed: Boolean(passed),
      issues: String(issues || "").slice(0, 800),
      attempts: Number(attempts) || entry.attempts || 1,
      canEditLayout: Boolean(image?.blockingLayout),
    };
    this.addEvent(
      job,
      "opening_frame",
      `布局编辑后的新位置图已生成（${passed ? "自动校验通过" : `自动校验未过：${String(issues || "").slice(0, 100)}`}），回到确认弹窗点「确认使用」继续，或「编辑布局」再调`,
      { imageId: image?.id || null },
    );
  }

  async synthesizePositionViaDraft(job, {
    sceneName,
    sceneImage,
    placedRefs,
    layoutBrief,
    layoutChecks,
    layout,
    visionReady,
    videoNodeUrl = null,
    onEvent = () => {},
  }) {
    const jobDir = path.join(JOBS_DIR, job.id);
    const draftsDir = path.join(jobDir, "position_drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    const client = new ComfyClient(videoNodeUrl || job.settings.comfyui.baseUrl);
    // 白膜图不能作为 H3 参考图：实测（test-position-h3 e2e）模型会把参考图内容
    // （暗化背景+彩色人偶）复现进成品画面——H3 参考图是外观参考，不是位置指导。
    // H3 链路位置靠文字坐标+门洞几何约束+数值校验闭环；白膜视觉引导走图片编辑链路。
    const basePrompt = buildPositionFramePrompt({ sceneImage, placedRefs, layoutBrief, layout });
    const maxAttempts = visionReady ? 3 : 1;
    const probeTimestamps = [1, 2, 3];
    let lastVerify = { ok: false, issues: "", feedback: "" };
    let lastFailedFrame = null;

    // 单次定场草稿渲染 + 抽帧 [1,2,3]s + 视觉校验 的完整闭环（供重试/总控有界重试复用）
    const renderAttempt = async (attempt, feedback) => {
      if (job.controller?.signal?.aborted) throw new Error("已取消");
      const prompt = [basePrompt, feedback ? `上一版画面存在的问题（本版必须修正）：${feedback}` : ""]
        .filter(Boolean)
        .join("");
      const refs = [];
      if (sceneImage) {
        refs.push({
          path: path.join(UPLOADS_DIR, sceneImage.filename),
          label: `场景：${sceneName || sceneImage.label}`,
          source: "positionScene",
        });
      }
      for (const item of placedRefs) {
        refs.push({
          path: path.join(UPLOADS_DIR, item.image.filename),
          label: `人物：${item.name}`,
          source: "positionChar",
        });
      }
      const uploadedRefs = [];
      for (const ref of refs) {
        const uploaded = await client.uploadImage(
          ref.path,
          `${job.id}_pos${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase() || ".png"}`,
        );
        uploadedRefs.push({ ...ref, ...uploaded });
      }
      onEvent(`【H3抽帧】正在用视频模型渲染定场草稿（第 ${attempt} 版，${refs.length} 张参考图，时间静止·每秒一机位）`);
      const workflow = await buildWorkflow({
        prompt,
        durationSeconds: 3,
        refs: uploadedRefs,
        refVideos: [],
        refAudios: [],
        jobId: job.id,
        segmentIndex: 0,
        outputBaseName: `posdraft_v${attempt}_${Date.now()}`,
        quality: "fast",
        upscale: false, // 定场草稿固定极速直出，不走高清放大
        aspectRatio: job.settings?.generation?.aspectRatio,
        draftMegapixels: 0.6,
        draftSteps: 8,
        saveLatent: false,
        onEvent: (m) => onEvent(`【参考注入】${m}`),
      });
      const adapted = await this.adaptWorkflowForWorker(job, client, null, workflow);
      const promptId = await client.submit(adapted);
      let history;
      try {
        history = await client.waitForHistory(promptId, {
          signal: job.controller?.signal,
          timeoutMs: estimateSegmentTimeoutMs(job.settings, 3),
          onProgress: (progress) => {
            job.comfyProgress = progress;
          },
        });
      } catch (waitError) {
        if (/生成超时/.test(String(waitError.message || ""))) {
          await client.cancelPrompt(promptId);
        }
        throw waitError;
      }
      const videoFile = client.findVideo(history.outputs);
      if (!videoFile) throw new Error("定场草稿没有返回视频文件");
      const videoPath = path.join(draftsDir, `pos_draft_v${attempt}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
      await client.downloadFile(videoFile, videoPath);
      await client.freeMemory();
      onEvent(`【H3抽帧】定场草稿 v${attempt} 渲染完成，抽取候选帧并用视觉模型核对人物位置`);

      let bestFrame = null;
      for (const [frameIdx, timestamp] of probeTimestamps.entries()) {
        const framePath = path.join(draftsDir, `pos_frame_v${attempt}_${frameIdx + 1}.jpg`);
        try {
          await extractVideoFrame(videoPath, timestamp, framePath);
        } catch {
          continue;
        }
        if (!visionReady) {
          bestFrame = { path: framePath, verify: { ok: true, unverified: true, issues: "", feedback: "" } };
          break;
        }
        try {
          const verify = await verifyWithRetry(
            {
              settings: job.settings,
              signal: job.controller?.signal,
              imagePath: framePath,
              layoutBrief,
              layoutChecks,
              layout,
              sceneImage,
              placedRefs,
              characters: layout?.characters?.map((item) => item?.name).filter(Boolean),
            },
            { onEvent },
          );
          onEvent(`【视觉校验】候选帧 ${frameIdx + 1}（${timestamp}s）校验：${verify.ok ? "通过" : `未通过——${String(verify.issues || "").slice(0, 220)}`}`);
          if (verify.ok) {
            bestFrame = { path: framePath, verify };
            break;
          }
          if (!bestFrame || String(bestFrame.verify.issues || "").length < String(verify.issues || "").length) {
            bestFrame = { path: framePath, verify };
          }
        } catch (error) {
          onEvent(`【视觉校验】候选帧 ${frameIdx + 1} 校验服务不可用（${error.message}），按未校验处理`);
          bestFrame = { path: framePath, verify: { ok: true, unverified: true, issues: "", feedback: "" } };
          break;
        }
      }
      if (!bestFrame) throw new Error("定场草稿抽帧失败：没有可用候选帧");
      lastVerify = bestFrame.verify;
      if (lastVerify.ok) {
        return { ok: true, framePath: bestFrame.path, verify: lastVerify, videoPath, attempt };
      }
      lastFailedFrame = { path: bestFrame.path, verify: bestFrame.verify, attempt, videoPath };
      return { ok: false, framePath: bestFrame.path, verify: bestFrame.verify, videoPath, attempt };
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await renderAttempt(attempt, String(lastVerify.feedback || "").trim());
      if (outcome.ok) {
        return {
          imagePath: outcome.framePath,
          passed: true,
          verify: outcome.verify,
          attempts: outcome.attempt,
          videoPath: outcome.videoPath,
          mode: "draftFrame",
        };
      }
    }

    // 兜底点 1：位置图连做 N 版不过 → 求助总控拍板（未配置/求助失败返回 null 走原逻辑，绝不阻塞）
    if (
      lastFailedFrame &&
      !job.controller?.signal?.aborted &&
      agent.isAgentConfigured(job.settings) &&
      job.settings.agent?.consultOnFallback !== false
    ) {
      const consulted = await agent.agentConsult({
        job,
        settings: job.settings,
        kind: "positionDraft",
        materials: {
          sceneName,
          layoutBrief,
          layoutChecks,
          layout,
          verify: lastVerify,
          framePath: lastFailedFrame.path,
          attempts: maxAttempts,
          videoPath: lastFailedFrame.videoPath,
        },
        onEvent: (m) => onEvent(`【总控】${m}`),
      });
      if (consulted?.decision?.action === "relax") {
        onEvent("【总控】放宽校验，采用最后一版位置图");
        return {
          ...lastFailedFrame,
          passed: true,
          verify: { ...lastVerify, agentRelaxed: true, issues: `${lastVerify.issues || ""}（总控放宽校验）` },
          attempts: maxAttempts,
          mode: "draftFrame",
          agentReviewed: true,
        };
      }
      if (consulted?.decision?.action === "promptFix") {
        // 有界重试一次：按总控修正方向重新渲染
        const retry = await renderAttempt(
          maxAttempts + 1,
          `${String(lastVerify.feedback || "")} 总控修正方向：${consulted.decision.detail}`,
        );
        if (retry.ok) {
          return {
            imagePath: retry.framePath,
            passed: true,
            verify: retry.verify,
            attempts: retry.attempt,
            videoPath: retry.videoPath,
            mode: "draftFrame",
            agentReviewed: true,
          };
        }
        await this.agentStopForUnsolved(job, `位置图连续 ${maxAttempts} 版未通过视觉校验，总控修正后仍未通过`);
        return {
          imagePath: lastFailedFrame.path,
          passed: false,
          verify: lastVerify,
          attempts: maxAttempts + 1,
          mode: "draftFrame",
        };
      }
      if (consulted?.decision?.action === "degrade" || consulted?.decision?.action === "none") {
        await this.agentStopForUnsolved(job, `位置图连续 ${maxAttempts} 版未通过视觉校验，总控判定无法解决`);
        return { ...lastFailedFrame, passed: false, verify: lastVerify, attempts: maxAttempts, mode: "draftFrame" };
      }
    }

    if (lastFailedFrame) {
      return {
        imagePath: lastFailedFrame.path,
        passed: false,
        verify: lastFailedFrame.verify,
        attempts: maxAttempts,
        videoPath: lastFailedFrame.videoPath,
        mode: "draftFrame",
      };
    }
    return {
      imagePath: null,
      passed: false,
      verify: lastVerify,
      attempts: maxAttempts,
      mode: "draftFrame",
      error: `草稿抽帧 ${maxAttempts} 版均未通过视觉校验：${String(lastVerify.issues || "").slice(0, 300)}`,
    };
  }

  async runPositionPipeline(job, args) {
    const mode = job.settings?.generation?.positionMode || "draftFrame";
    if (job.options.engine === "demo" || mode === "imageEdit") {
      return runPositionSynthesis(args);
    }
    if (mode !== "compare") {
      // draftFrame 单轨：H3 抽帧。失败不回退图片编辑链（位置摆放偏差大，宁缺毋滥），
      // 由调用方优雅降级为按普通参考图生成。
      const draft = await this.synthesizePositionViaDraft(job, args);
      if (!draft.imagePath) throw new Error(draft.error || "草稿抽帧未产出可用帧");
      return draft;
    }

    // compare 模式：图片编辑（图片机）与 H3 抽帧（视频机）并行各出一版，视觉模型评审选优。
    const taggedEvent = (tag) => (message) => args.onEvent(`[${tag}] ${message}`);
    const [imageSettled, draftSettled] = await Promise.allSettled([
      runPositionSynthesis({ ...args, onEvent: taggedEvent("图片编辑") }),
      this.synthesizePositionViaDraft(job, { ...args, onEvent: taggedEvent("H3抽帧") }),
    ]);
    const imageResult = imageSettled.status === "fulfilled" ? imageSettled.value : null;
    const draftResult = draftSettled.status === "fulfilled" ? draftSettled.value : null;
    if (imageSettled.status === "rejected") {
      this.addEvent(job, "warning", `[图片编辑] 链路失败：${imageSettled.reason?.message || imageSettled.reason}`);
    }
    if (draftSettled.status === "rejected") {
      this.addEvent(job, "warning", `[H3抽帧] 链路失败：${draftSettled.reason?.message || draftSettled.reason}`);
    }
    const imageCandidate =
      imageResult?.imagePath
        ? { imagePath: imageResult.imagePath, label: "图片编辑", result: imageResult }
        : null;
    const draftCandidate =
      draftResult?.imagePath
        ? { imagePath: draftResult.imagePath, label: "H3抽帧", result: draftResult }
        : null;

    if (!imageCandidate && !draftCandidate) {
      throw new Error(
        `双轨位置图均失败：图片编辑${imageSettled.status === "rejected" ? "（" + String(imageSettled.reason?.message || "").slice(0, 120) + "）" : "（无产出）"}；H3抽帧${draftSettled.status === "rejected" ? "（" + String(draftSettled.reason?.message || "").slice(0, 120) + "）" : "（无产出）"}`,
      );
    }
    if (imageCandidate && draftCandidate) {
      const trackStatus = (result) =>
        result.passed && !result.verify?.unverified ? "过" : result.verify?.unverified ? "未经校验" : "未过";
      const imageVerified = trackStatus(imageCandidate.result) === "过";
      const draftVerified = trackStatus(draftCandidate.result) === "过";
      if (imageVerified && !draftVerified) {
        args.onEvent(`双轨完成：仅图片编辑版通过自动校验，采用图片编辑版`);
        return imageCandidate.result;
      }
      if (draftVerified && !imageVerified) {
        args.onEvent(`双轨完成：仅 H3 抽帧版通过自动校验，采用 H3 抽帧版`);
        return draftCandidate.result;
      }
      try {
        args.onEvent(
          `双轨完成（图片编辑校验:${trackStatus(imageCandidate.result)}，H3抽帧校验:${trackStatus(draftCandidate.result)}），正在用视觉模型评审两版优劣`,
        );
        const verdict = await judgePositionCandidates({
          settings: args.settings,
          signal: args.signal,
          candidates: [imageCandidate, draftCandidate],
          layoutBrief: args.layoutBrief,
          layoutChecks: args.layoutChecks || [],
          sceneImage: args.sceneImage,
          placedRefs: args.placedRefs,
          characters: args.layout?.characters?.map((item) => item?.name).filter(Boolean),
        });
        const winner = verdict.winner === "B" ? draftCandidate : imageCandidate;
        args.onEvent(
          `评审结论：采用${winner.label}版——${verdict.reason || "更符合布局要求"}（图片编辑校验:${trackStatus(imageCandidate.result)}，H3抽帧校验:${trackStatus(draftCandidate.result)}）`,
        );
        return winner.result;
      } catch (error) {
        args.onEvent(
          `评审调用失败（${error.message}），改用校验状态决定：优先通过校验的版本，未经校验的版本优先于明确未过的版本`,
        );
        if (imageVerified) return imageCandidate.result;
        if (draftVerified) return draftCandidate.result;
        const imageUnverified = trackStatus(imageCandidate.result) === "未经校验";
        const draftUnverified = trackStatus(draftCandidate.result) === "未经校验";
        if (imageUnverified && !draftUnverified) return imageCandidate.result;
        if (draftUnverified && !imageUnverified) return draftCandidate.result;
        return draftCandidate.result;
      }
    }
    const solo = imageCandidate || draftCandidate;
    args.onEvent(`双轨完成：仅${solo.label}产出成品，采用该版`);
    return solo.result;
  }

  addEvent(job, type, message, data = {}) {
    // /api/segment 等入口用临时任务对象（无 events/listeners），只跑解析不落日志
    if (!Array.isArray(job.events) || !job.listeners) return;
    const event = { type, message, data, at: new Date().toISOString() };
    job.events.push(event);
    job.updatedAt = event.at;
    if (job.events.length > 500) job.events.splice(0, job.events.length - 500);
    const payload = JSON.stringify({ type: "event", event });
    for (const listener of job.listeners) {
      try {
        listener.write(`event: message\ndata: ${payload}\n\n`);
      } catch {
        job.listeners.delete(listener);
      }
    }
    if (type !== "comfy_progress") this.schedulePersist(job);
  }

  // 总控判定无解：停止任务并发出警报音（前端收到 agent_unsolved 事件后播放提示音）
  async agentStopForUnsolved(job, reason) {
    job.agentStopped = { at: new Date().toISOString(), reason: String(reason || "总控判定无法解决") };
    job.cancelled = true;
    this.addEvent(job, "agent_unsolved", `总控判定无法解决，任务已停止：${reason}`, {
      reason: String(reason || ""),
      alarm: true,
    });
    await this.persistJob(job).catch(() => {});
  }

  publicJob(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      status: job.status,
      error: job.error,
      progress: job.progress,
      options: job.options,
      story: job.story,
      notes: job.notes,
      images: job.images,
      segments: job.segments,
      currentSegmentIndex: job.currentSegmentIndex,
      currentPrompt: job.currentPrompt,
      currentPromptConstraintsLength: job.currentPromptConstraintsLength || 0,
      currentRefs: job.currentRefs,
      results: job.results,
      awaitingPositionConfirms: job.awaitingPositionConfirms || [],
      awaitingPositionConfirm: (job.awaitingPositionConfirms || [])[0] || null,
      awaitingWhiteMembraneConfirms: job.awaitingWhiteMembraneConfirms || [],
      agentStopped: job.agentStopped || null,
      events: job.events.slice(-200),
    };
  }

  subscribe(id, response) {
    const job = this.get(id);
    if (!job) return false;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.write(
      `event: snapshot\ndata: ${JSON.stringify({ type: "snapshot", job: this.publicJob(job) })}\n\n`,
    );
    job.listeners.add(response);
    const heartbeat = setInterval(() => {
      response.write(`: heartbeat\n\n`);
    }, 15000);
    response.on("close", () => {
      clearInterval(heartbeat);
      job.listeners.delete(response);
    });
    return true;
  }

  async run(job) {
    const previous = this.chain;
    let release;
    this.chain = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.runNow(job);
    } finally {
      release();
    }
  }

  async runNow(job) {
    if (job.cancelled) {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
      return this.publicJob(job);
    }
    job.settings = await loadSettings();
    job.status = "running";
    this.addEvent(job, "status", `任务开始｜${serverInfoLine()}`);
    try {
      if (job.options.hqFrom) {
        await this.runHqReplay(job);
        return await this.finalizeJob(job);
      }
      if (job.segments) {
        const extracted = extractGlobalNotes(job.story);
        job.notes = extracted.notes;
        job.story = extracted.cleanStory;
        job.segments = job.segments.map((segment) => ({
          ...segment,
          globalNotes: segment.globalNotes || job.notes,
        }));
      }
      const isActionMigrate = job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
      if (!job.segments) {
        if (isActionMigrate) {
          // 动作迁移模式：没有 segments 不应该发生（/api/action-migrate 已经塞好了），
          // 兜底跳过，让后续渲染循环直接用空 summary 跑
          this.addEvent(job, "segmented", "动作迁移：使用预设切段", { count: 0 });
        } else {
          this.addEvent(job, "segmenting", "正在自动分段…");
          job.segments = await this.segmentStory(job);
          this.addEvent(job, "segmented", `分段完成，共 ${job.segments.length} 段`, {
            count: job.segments.length,
          });
        }
      } else if (!isActionMigrate && job.options.engine !== "demo") {
        // 时长同步：续跑/重跑时旧段可能带着过期 durationSeconds（改设置前分好的段），
        // 统一按当前 defaultDuration 刷新；手动延长过（manualDuration）的段保持原值不动。
        // 同时清掉旧 fitCheck，让容量检测按新时长重跑。
        const targetDuration = Number(job.options.defaultDuration) || 10;
        let durationSynced = 0;
        for (const segment of job.segments) {
          if (segment.manualDuration === true) continue;
          if (Number(segment.durationSeconds) !== targetDuration) {
            segment.durationSeconds = targetDuration;
            segment.fitCheck = null;
            durationSynced += 1;
          }
        }
        if (durationSynced) {
          this.addEvent(
            job,
            "status",
            `时长同步：${durationSynced} 个片段时长刷新为 ${targetDuration} 秒（以当前设置「每段视频时长」为准）`,
          );
        }
        const hasUnitRanges = job.segments.every(
          (segment) => Number(segment.startUnit) > 0,
        );
        if (!job.options.singleSegment && hasUnitRanges) {
          job.segments = this.repairSegmentCoverage(job.segments, job.story);
        }
      }
      if (
        !isActionMigrate &&
        job.options.engine !== "demo" &&
        job.settings.generation?.dialogueLLMAttribution !== false
      ) {
        // 每次任务启动都重跑台词归属（含幻觉防护/原文校验）：存量脏数据（幻觉句、叙述碎片、子段重复）在此被清洗
        let resetCount = 0;
        for (const segment of job.segments) {
          if (segment.dialogueManual === true) continue;
          if (segment.dialogueLLMAttributed === true) {
            segment.dialogueLLMAttributed = false;
            resetCount += 1;
          }
        }
        if (resetCount) {
          this.addEvent(job, "dialogue_attribution", `任务启动：重置 ${resetCount} 个分段的台词归属标记，重新校验`);
        }
        await this.attributeDialogues(job, { signal: job.controller.signal });
      }
      if (
        !isActionMigrate &&
        job.options.engine !== "demo" &&
        job.options.pipeline !== "minimal" &&
        job.segments.some(
          (segment) => {
            const freeCamera = isFreeCameraMode(segment.globalNotes || job.notes);
            return (
              segment.needsReenrich ||
              (!freeCamera &&
                (!segment.shots?.length ||
                  segment.shots.every(
                    (shot) =>
                      !shot.cameraDesc &&
                      !shot.action &&
                      !shot.performance &&
                      !shot.dialogue,
                  ))) ||
              segment.fitCheck == null ||
              !segment.tailFramePrediction
            );
          },
        )
      ) {
        this.addEvent(job, "enriching", "正在生成导演细化信息…");
        job.segments = await this.enrichSegments({
          segments: job.segments,
          story: job.story,
          globalNotes: job.notes,
          images: job.images,
          settings: job.settings,
          duration: job.options.defaultDuration,
          signal: job.controller.signal,
          onProgress: (index, total) => {
            if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
            this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
          },
        });
      }
      if (
        job.options.engine !== "demo" &&
        job.settings.generation?.autoGenerateMissingAssets !== false
      ) {
        await this.ensureMissingAssets(job, job.segments);
      }
      job.progress.total = Math.max(
        1,
        (job.options.singleSegment
          ? job.options.startIndex + 1
          : job.segments.length) - job.options.startIndex,
      );
      const fullAuto = job.options.fullAuto === true;
      const advancedPipeline = job.options.pipeline !== "minimal";
      const expandCurrentSegment = async (index) => {
        const segment = job.segments[index];
        if (job.progress) {
          job.progress.detail = `容量检测 ${index + 1}/${job.segments.length} 段`;
        }
        this.addEvent(job, "expanding", `正在检测第 ${index + 1} 段 ${job.options.defaultDuration} 秒容量…`);
        const expanded = await expandSegments({
          segments: [segment],
          story: job.story,
          images: job.images,
          settings: job.settings,
          demoMode: job.options.engine === "demo",
          duration: job.options.defaultDuration,
          onProgress: (message) =>
            this.addEvent(job, "expanding_progress", `第 ${index + 1} 段：${message}`),
          signal: job.controller?.signal,
        });
        if (expanded.length === 1 && expanded[0].id === segment.id) {
          job.segments[index] = expanded[0];
          return;
        }
        const enriched = await this.enrichSplitSegments(expanded, job);
        const delta = enriched.length - 1;
        job.segments.splice(index, 1, ...enriched);
        if (job.options.startIndex > index) {
          job.options.startIndex += delta;
        }
        job.progress.total = Math.max(
          1,
          (job.options.singleSegment
            ? job.options.startIndex + 1
            : job.segments.length) - job.options.startIndex,
        );
        this.addEvent(
          job,
          "expanded",
          `第 ${index + 1} 段 ${job.options.defaultDuration} 秒检测完成，拆成 ${enriched.length} 段`,
          { count: enriched.length },
        );
      };
      const runSegmentWithRetries = async (segment, index, promptResult, worker, options = {}) => {
        const maxAttempts = fullAuto && advancedPipeline
          ? Math.max(1, Number(job.settings.generation?.maxSegmentRetries ?? 5) || 1)
          : 2;
        let lastError = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            return await this.runSegment(job, segment, index, promptResult, worker, options);
          } catch (error) {
            lastError = error;
            if (job.cancelled) throw error;
            this.addEvent(
              job,
              "warning",
              `第 ${index + 1} 段视频生成失败（第 ${attempt} 次）：${error.message}`,
            );
            if (/fetch failed/.test(String(error.message || ""))) {
              this.addEvent(
                job,
                "warning",
                "ComfyUI 连接中断，正在等待服务恢复后自动重试…",
              );
              const ready = await waitForComfyReady(
                job.settings,
                job.controller.signal,
                180000,
                worker?.baseUrl,
              );
              if (!ready) {
                if (job.cancelled) throw error;
                throw new Error(`ComfyUI 长时间未恢复：${error.message}`);
              }
            }
            await sleep(5000);
          }
        }
        throw lastError || new Error("视频生成失败");
      };
      // 场景并发：先集中完成全部容量预检测（避免拆段打乱并发索引），再按场景链调度
      if (advancedPipeline && !job.cancelled) {
        let expandIndex = job.options.startIndex;
        while (
          expandIndex < job.segments.length &&
          !(job.options.singleSegment && expandIndex > job.options.startIndex) &&
          !job.cancelled
        ) {
          await expandCurrentSegment(expandIndex);
          expandIndex += 1;
        }
      }
      // 拆段完成后、链调度前：补全各场景链的场景图与位置关系图（链首定场参考）
      if (
        !job.cancelled &&
        job.options.engine !== "demo" &&
        job.settings.generation?.autoGenerateMissingAssets !== false
      ) {
        await this.ensureChainSceneImages(job);
      }
      // 开场白膜确认门：必须在 ensureChainSceneImages 之后——先补齐所有场景图/人物参考图，
      // 素材齐了才生成白膜并挂门确认（否则开场门拿不到第一段场景图，会错拿别的段的图）。
      if (
        !job.cancelled &&
        job.options.engine !== "demo" &&
        job.settings.generation?.autoOpeningFrame !== false &&
        job.options.startIndex === 0 &&
        !job.initialStartFramePath
      ) {
        await this.ensureOpeningFrame(job);
      }
      if (
        !job.cancelled &&
        job.options.engine !== "demo" &&
        job.settings.generation?.autoOpeningFrame !== false
      ) {
        await this.ensureChainPositionImages(job);
      }
      const runChainBody = async (chain, worker) => {
        const isFirstChain = chain.start === job.options.startIndex;
        // 极速验证模式：本链各段先跑极速验证渲染→vLLM 校验→通过后再按正式档位生成正片；
        // 校验重试只重验不重正式，正式渲染每段只跑一次。
        const fastValidateOn =
          job.options.engine !== "demo" && job.settings.generation?.fastValidate === true;
        // 验证渲染固定提交到设置的验证节点（一个跑验证、一个跑正片），正片仍走当前链节点池。
        const validationWorker =
          fastValidateOn && this.resolveValidationWorker
            ? this.resolveValidationWorker(job, worker)
            : worker;
        let autoBacktrackBudget = fullAuto && advancedPipeline
          ? Math.max(0, Number(job.settings.generation?.maxAutoBacktracks ?? 8) || 0)
          : 0;
        let backtrackFeedback = "";
        const state = {
          lastFramePath: isFirstChain ? job.lastFramePath : null,
          lastFrameFileUrl: isFirstChain ? job.lastFrameFileUrl : null,
          lastVideoPath: isFirstChain ? job.lastVideoPath : null,
          lastVideoFileUrl: isFirstChain ? job.lastVideoFileUrl : null,
          lastSegmentIndex: null,
        };
        let cursor = 0;
        let prefetched = null;
        // 校验服务（vLLM）健康哨兵：连续 3 次校验请求失败说明服务可能宕了，
        // 此时所有校验都在"按通过处理"，必须醒目告警而不是静默放行
        let validationFailureStreak = 0;
        const noteValidationFailure = (segmentNumber, stage, message) => {
          validationFailureStreak += 1;
          if (validationFailureStreak >= 3) {
            this.addEvent(
              job,
              "error",
              `校验服务连续 ${validationFailureStreak} 次请求失败（最近一次：第 ${segmentNumber} 段${stage}），画面质量校验实际未生效，请检查 vLLM 服务是否正常`,
            );
          } else {
            this.addEvent(job, "warning", `第 ${segmentNumber} 段${stage}请求失败，按通过处理：${message}`);
          }
        };
        const noteValidationSuccess = () => {
          validationFailureStreak = 0;
        };
        while (cursor >= 0 && cursor < chain.indices.length && !job.cancelled) {
          const i = chain.indices[cursor];
          const segment = job.segments[i];
          job.currentSegmentIndex = i;
          if (job.progress) job.progress.detail = `渲染第 ${i + 1}/${job.segments.length} 段：${segment.title || ""}`;
          this.addEvent(job, "segment_started", `开始生成第 ${i + 1}/${job.segments.length} 段：${segment.title}${worker.suffix}`, {
            segment: this.segmentPublic(segment, i),
            worker: worker.name,
          });
        const next = i < job.segments.length - 1 ? job.segments[i + 1] : null;
        const chainHead = cursor === 0;
        const isSceneStartHead =
          chainHead && !isFirstChain && sceneReallyChanges(i > 0 ? job.segments[i - 1] : null, segment);
        const previous = i > 0 && !isSceneStartHead ? job.segments[i - 1] : null;
        const continuityMode =
          chainHead && isFirstChain && job.options.startIndex === 0 && Boolean(job.initialStartFramePath)
            ? "start"
            : chainHead && isFirstChain && job.options.startIndex > 0 && job.options.useLastFrame && Boolean(state.lastFramePath)
              ? "continuation"
              : !chainHead && job.options.useLastFrame && Boolean(state.lastFramePath)
                ? "continuation"
                : null;
        const prefetchedData = prefetched ? await prefetched : null;
        prefetched = null;
        let promptResult = null;
        if (
          prefetchedData &&
          !backtrackFeedback &&
          prefetchedData.segmentIndex === i &&
          prefetchedData.continuityMode === continuityMode &&
          prefetchedData.stateFramePath === state.lastFramePath &&
          prefetchedData.predictionSnapshot === String(previous?.tailFramePrediction || "") &&
          prefetchedData.nextSummarySnapshot === String(previous?.nextStateSummary || "") &&
          prefetchedData.positionsSnapshot === JSON.stringify(segment.characterPositions || []) &&
          prefetchedData.relationAnchorSnapshot ===
            JSON.stringify(Array.isArray(state.relationAnchors) ? state.relationAnchors : null) &&
          prefetchedData.tailAnchorUsableSnapshot === (state.tailAnchorUsable === true)
        ) {
          promptResult = prefetchedData.promptResult;
          this.addEvent(job, "status", `第 ${i + 1} 段提示词已提前生成（与上一段校验并行）`);
        } else {
          promptResult = await this.generateScenePrompt(
            job,
            segment,
            previous,
            next,
            continuityMode,
            backtrackFeedback,
            state,
          );
        }
        backtrackFeedback = "";
        job.currentPrompt = promptResult.finalPrompt;
        job.currentPromptConstraintsLength = promptResult.constraintsLength || 0;
        job.currentRefs = promptResult.refs;
        this.addEvent(job, "prompt_ready", "提示词已生成", {
          prompt: promptResult.finalPrompt,
          mode: promptResult.mode,
          refs: promptResult.refs,
        });

        let result;
        try {
          // 极速验证：先用极速工作流渲染验证版（pass="validate"），校验通过后由下方
          // finalizeSegmentRender 按正式档位生成正片；关闭时维持原有单次渲染。
          result = await runSegmentWithRetries(
            segment,
            i,
            promptResult,
            validationWorker,
            fastValidateOn ? { pass: "validate" } : {},
          );
        } catch (error) {
          if (job.cancelled) break;
          if (fullAuto && autoBacktrackBudget > 0) {
            autoBacktrackBudget -= 1;
            if (cursor > 0) {
              const prevResultIndex = job.results.findIndex(
                (item) => item.segmentIndex === i,
              );
              const prevResult =
                prevResultIndex >= 0 ? job.results[prevResultIndex] : null;
              state.lastFramePath = prevResult?.lastFramePath || job.initialStartFramePath;
              state.lastFrameFileUrl = prevResult?.lastFrameUrl || job.initialStartFrameUrl;
              state.lastVideoPath = prevResult?.videoPath || null;
              state.lastVideoFileUrl = prevResult?.videoUrl || null;
              state.lastSegmentIndex = prevResult?.segmentIndex || null;
              if (prevResultIndex >= 0) job.results.splice(prevResultIndex, 1);
              backtrackFeedback = `第 ${i + 1} 段（下一段）生成失败，怀疑第 ${i} 段尾帧或逻辑有问题。请重新生成本段，确保尾帧人物位置、朝向、姿态清晰可延续。`;
              this.addEvent(
                job,
                "auto_backtrack",
                `第 ${i + 1} 段视频生成连续失败，回退到第 ${i} 段重新生成`,
                { reason: error.message },
              );
              cursor -= 1;
              continue;
            } else {
              state.lastFramePath = job.initialStartFramePath;
              state.lastFrameFileUrl = job.initialStartFrameUrl;
              state.lastVideoPath = null;
              state.lastVideoFileUrl = null;
              state.lastSegmentIndex = null;
              backtrackFeedback = `第 ${chain.start + 1} 段视频生成失败：${error.message}。请重新检查本段起始画面、人物位置、朝向、接触关系和提示词逻辑，重新生成本段，直到尾帧可延续。`;
              this.addEvent(
                job,
                "auto_backtrack",
                `第 ${i + 1} 段视频生成连续失败，重新生成并检查逻辑`,
                { reason: error.message },
              );
              cursor = 0;
              continue;
            }
          }
          if (fullAuto && advancedPipeline) {
            this.addEvent(
              job,
              "error",
              `第 ${i + 1} 段回退预算耗尽后仍然失败，已跳过该段继续后续段落（下一段将接续更早的段落画面，连续性可能受影响）：${error.message}`,
            );
            cursor += 1;
            continue;
          }
          throw error;
        }
        if (job.cancelled) break;
        job.results.push(result);
        const nextCursor = cursor + 1;
        const nextChainIndex = nextCursor < chain.indices.length ? chain.indices[nextCursor] : null;
        if (
          nextChainIndex != null &&
          !job.cancelled &&
          job.options.engine !== "demo" &&
          job.options.useLastFrame &&
          result.lastFramePath &&
          // 极速验证模式下此刻 result 还是低清验证版，正式渲染会替换它，
          // 预取的尾帧快照必然与正式尾帧不匹配而被作废——跳过预取，避免白烧一次提示词生成
          !fastValidateOn
        ) {
          const prefetchSegment = job.segments[nextChainIndex];
          const prefetchNext =
            nextChainIndex + 1 < job.segments.length ? job.segments[nextChainIndex + 1] : null;
          const predictionSnapshot = String(segment.tailFramePrediction || "");
          const nextSummarySnapshot = String(segment.nextStateSummary || "");
          const positionsSnapshot = JSON.stringify(prefetchSegment.characterPositions || []);
          const relationAnchorSnapshot = JSON.stringify(
            Array.isArray(state.relationAnchors) ? state.relationAnchors : null,
          );
          const tailAnchorUsableSnapshot = state.tailAnchorUsable === true;
          const prefetchFramePath = result.lastFramePath;
          prefetched = this.generateScenePrompt(
            job,
            prefetchSegment,
            segment,
            prefetchNext,
            "continuation",
            "",
            {
              lastFramePath: result.lastFramePath,
              lastFrameFileUrl: result.lastFrameUrl,
              lastVideoPath: result.videoPath || null,
              lastVideoFileUrl: result.videoUrl || null,
              lastSegmentIndex: result.segmentIndex,
              // 图片记忆：预取时快照当前记忆库与尾帧全景信号；本段校验后若记忆更新，预取结果作废重生成
              relationAnchors: Array.isArray(state.relationAnchors) ? state.relationAnchors : null,
              tailAnchorUsable: state.tailAnchorUsable === true,
            },
          )
            .then((prefetchResult) => ({
              segmentIndex: nextChainIndex,
              promptResult: prefetchResult,
              continuityMode: "continuation",
              stateFramePath: prefetchFramePath,
              predictionSnapshot,
              nextSummarySnapshot,
              positionsSnapshot,
              relationAnchorSnapshot,
              tailAnchorUsableSnapshot,
            }))
            .catch(() => null);
        } else {
          prefetched = null;
        }
        const tailVisionSources = job.images
          ? job.images
              .filter(
                (image) =>
                  i === 0 ||
                  (image.kind !== "startFrame" && image.kind !== "lastFrame"),
              )
              .slice(0, 4)
          : [];
        const tailVisionImages = tailVisionSources.map((image) =>
          path.join(UPLOADS_DIR, image.filename),
        );
        const tailVisionLabels = tailVisionSources.map(
          (image) => `${image.label || "参考图"}（${image.kind === "scene" ? "场景" : image.kind === "character" ? "角色" : "道具"}参考图）`,
        );
        const tailContextImages = [];
        const tailContextLabels = [];
        if (i === 0 && job.initialStartFramePath) {
          tailContextImages.push(job.initialStartFramePath);
          tailContextLabels.push("第一段起始帧（本段 0.00 秒首帧）");
        }
        if (state.lastFramePath) {
          tailContextImages.push(state.lastFramePath);
          tailContextLabels.push(i === 0 ? "本段（第一段）实际尾帧" : "上一段尾帧（本段起始的连续性依据）");
        }
        // 图片记忆：把上一段选出的记忆图（全景关系图 + 单人物位置图）全部作为连续性基准传入，
        // 让校验模型判断它们是否已过时（keepMemory）以及本段是否产出新的合格记忆帧（anchors/anchorUsable）。
        const relationAnchorEnabled =
          job.options.engine !== "demo" && job.settings.generation?.relationAnchor === true;
        if (relationAnchorEnabled && Array.isArray(state.relationAnchors) && state.relationAnchors.length) {
          for (const anchor of state.relationAnchors.slice(0, 3)) {
            tailContextImages.push(path.join(UPLOADS_DIR, anchor.filename));
            tailContextLabels.push(
              `上一段图片记忆（${
                anchor.memoryKind === "person"
                  ? `单人物位置：${anchor.subjects?.join("、") || "单人"}`
                  : "全景人物关系"
              }参考，用于判断是否过时，不是本段画面）`,
            );
          }
        }
        let tailValid = true;
        let processValid = true;
        let processFeedback = "";
        // 图片记忆跟踪：记录最近一次过程/尾帧校验结果与过程帧锚点拷贝，供重试循环结束后解析最终记忆。
        let lastProcessCheck = null;
        let lastTailCheck = null;
        let lastAnchorRecords = [];
        const previousStateText =
          i === 0
            ? "第一段起始帧"
            : isSceneStartHead
              ? "本段为切换场景后的新场景起点，不延续上一段画面"
              : previous?.tailFramePrediction ||
                previous?.nextStateSummary ||
                previous?.summary ||
                "上一段结尾状态未提供";
        const processCheckEnabled = Boolean(
          result.videoPath &&
            job.options.engine !== "demo" &&
            job.settings.generation?.validateProcess !== false,
        );
        const processTask = processCheckEnabled
          ? (async () => {
              let frameCtx = null;
              try {
                this.addEvent(job, "process_checking", `正在校验第 ${i + 1} 段过程画面…`);
                const segmentSeconds =
                  Number(segment.durationSeconds) || job.options.defaultDuration || 10;
                frameCtx = await extractProcessFrames(result.videoPath, {
                  // 每秒 1 帧抽帧，把每秒画面变化喂给视觉模型判断是否符合原文剧情走向
                  intervalSeconds: 1,
                  maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segmentSeconds))),
                });
                const check = await validateSegmentProcess({
                  segment,
                  frames: frameCtx.frames,
                  promptBody: promptResult?.finalPrompt,
                  settings: job.settings,
                  visionImages: tailVisionImages,
                  visionImageLabels: tailVisionLabels,
                  contextImages: tailContextImages,
                  contextImageLabels: tailContextLabels,
                  signal: job.controller?.signal,
                });
                lastProcessCheck = check;
                let anchorRecord = null;
                let anchorRecords = [];
                if (relationAnchorEnabled && check.anchors?.length && frameCtx && frameCtx.frames.length) {
                  const records = [];
                  for (const anchorItem of check.anchors.slice(0, 3)) {
                    const targetSec = Math.round(Number(anchorItem.sec));
                    const anchorFrame = frameCtx.frames.find(
                      (frame) => Math.round(Number(frame.approxSeconds)) === targetSec,
                    );
                    if (!anchorFrame) continue;
                    try {
                      const record = await persistRelationAnchor(
                        anchorFrame.path,
                        `人物关系记忆·第${i + 1}段·约${targetSec}s${anchorItem.kind === "person" ? "·单人" : ""}`,
                        { kind: anchorItem.kind, subjects: anchorItem.subjects, segmentIndex: i },
                      );
                      records.push(record);
                    } catch (error) {
                      this.addEvent(
                        job,
                        "warning",
                        `图片记忆帧保存失败，跳过本段锚点：${error.message}`,
                      );
                    }
                  }
                  anchorRecord = records[0] || null;
                  anchorRecords = records;
                }
                return { check, anchorRecord, anchorRecords };
              } catch (error) {
                return { error };
              } finally {
                if (frameCtx) await cleanupProcessFrames(frameCtx.outDir);
              }
            })()
          : null;
        const tailCheckEnabled = Boolean(
          result.lastFramePath &&
            job.options.engine !== "demo" &&
            job.settings.generation?.validateTailFrame !== false,
        );
        const tailTask = tailCheckEnabled
          ? (async () => {
              try {
                this.addEvent(job, "tail_checking", `正在校验第 ${i + 1} 段尾帧逻辑…`);
                const check = await validateTailFrame({
                  segment,
                  tailFramePath: result.lastFramePath,
                  settings: job.settings,
                  visionImages: tailVisionImages,
                  visionImageLabels: tailVisionLabels,
                  contextImages: tailContextImages,
                  contextImageLabels: tailContextLabels,
                  previousStateText,
                  promptBody: promptResult?.finalPrompt || "",
                  signal: job.controller?.signal,
                });
                lastTailCheck = check;
                return { check };
              } catch (error) {
                return { error };
              }
            })()
          : null;
        const [processOutcome, tailOutcome] = await Promise.all([processTask, tailTask]);
        if (processOutcome?.check) {
          noteValidationSuccess();
          processValid = Boolean(processOutcome.check.ok);
          if (!processValid) {
            processFeedback = processOutcome.check.promptFeedback || processOutcome.check.issues || "";
          }
          const escalatedMark = processOutcome.check.escalated ? "（置信度不足，已由更强模型复核）" : "";
          this.addEvent(
            job,
            "process_validation",
            `第 ${i + 1} 段过程校验：${processValid ? "通过" : "未通过"}${escalatedMark}`,
            {
              ok: processValid,
              issues: processOutcome.check.issues || "",
              escalated: Boolean(processOutcome.check.escalated),
            },
          );
        } else if (processOutcome?.error) {
          noteValidationFailure(i + 1, "过程校验", processOutcome.error.message);
        }
        if (tailOutcome?.check) {
          noteValidationSuccess();
          tailValid = Boolean(tailOutcome.check.ok);
          applyTailFrameRevision(segment, tailOutcome.check, next);
          this.addEvent(
            job,
            "tail_validation",
            `第 ${i + 1} 段尾帧校验：${tailValid ? "通过" : "未通过"}`,
            {
              ok: tailValid,
              issues: tailOutcome.check.issues || "",
            },
          );
          if (Array.isArray(tailOutcome.check.actualEndingPositions) && tailOutcome.check.actualEndingPositions.length && next && !next.newScene) {
            this.addEvent(
              job,
              "tail_position_inherited",
              `第 ${i + 1} 段尾帧实际落位已提取，并作为第 ${i + 2} 段的起始站位继承`,
              { actualEndingPositions: tailOutcome.check.actualEndingPositions },
            );
          }
        } else if (tailOutcome?.error) {
          noteValidationFailure(i + 1, "尾帧校验", tailOutcome.error.message);
        }
        const maxTailRetries = Math.max(
          0,
          Number(job.settings.generation?.maxTailRetries ?? 2) || 0,
        );
        let tailAttempt = 0;
        let latestTailIssues = tailOutcome?.check?.issues || "";
        // 极速验证：记录"最后通过的提示词"，校验通过后正式渲染用它（重试只重验不重正式）
        let activePromptResult = promptResult;
        while (
          (!tailValid || !processValid) &&
          result.lastFramePath &&
          job.options.engine !== "demo" &&
          (job.settings.generation?.validateTailFrame !== false ||
            job.settings.generation?.validateProcess !== false) &&
          tailAttempt < maxTailRetries
        ) {
          tailAttempt += 1;
          let diagnosis = null;
          if (!tailValid) {
            try {
              diagnosis = await classifyTailMismatch({
                segment,
                tailFramePath: result.lastFramePath,
                previousTailFramePath: state.lastFramePath || job.initialStartFramePath,
                settings: job.settings,
                visionImages: tailVisionImages,
                visionImageLabels: tailVisionLabels,
                signal: job.controller?.signal,
              });
            } catch (diagnoseError) {
              this.addEvent(
                job,
                "warning",
                `第 ${i + 1} 段尾帧错误分析失败，改用通用重试反馈：${diagnoseError.message || ""}`,
              );
              diagnosis = null;
            }
          }
          let retryFeedback =
            diagnosis?.promptFeedback || diagnosis?.issues || "请增强尾帧约束，确保结尾画面与预描写一致。";
          if (processFeedback) {
            retryFeedback = `过程校验发现的问题：${processFeedback}。${retryFeedback}`;
            this.addEvent(
              job,
              "process_retry",
              `第 ${i + 1} 段过程校验未通过，已把过程问题并入重试提示词（第 ${tailAttempt} 次）`,
              { issues: processFeedback },
            );
            processFeedback = "";
          }
          if (diagnosis && !diagnosis.predictionCorrect && diagnosis.revisedTailFramePrediction) {
            segment.tailFramePrediction = diagnosis.revisedTailFramePrediction;
            if (diagnosis.revisedEndingPositions.length) {
              segment.endingPositions = diagnosis.revisedEndingPositions;
            }
            if (diagnosis.revisedNextStateSummary) {
              segment.nextStateSummary = diagnosis.revisedNextStateSummary;
            }
            if (next && !next.newScene && diagnosis.revisedEndingPositions.length) {
              next.characterPositions = diagnosis.revisedEndingPositions;
            }
            retryFeedback = `尾帧预描写已根据剧情修正为：${diagnosis.revisedTailFramePrediction}。请严格按新的尾帧预描写生成，并把人物位置、朝向、姿态落实到 detailed_description 的结尾。${
              diagnosis.promptFeedback ? `另外：${diagnosis.promptFeedback}` : ""
            }`;
            this.addEvent(
              job,
              "tail_prediction_revised",
              `第 ${i + 1} 段尾帧预描写已重新预测：${diagnosis.revisedTailFramePrediction}`,
              { revisedTailFramePrediction: diagnosis.revisedTailFramePrediction },
            );
          } else if (diagnosis) {
            this.addEvent(
              job,
              "tail_retry",
              `第 ${i + 1} 段预描写正确但画面未达到，正在强化提示词重新生成（第 ${tailAttempt} 次）`,
              { issues: diagnosis.issues || "" },
            );
          }
          const closeupFailText = `${latestTailIssues} ${diagnosis?.issues || ""} ${diagnosis?.promptFeedback || ""} ${retryFeedback}`;
          if (/特写|近景/.test(closeupFailText)) {
            retryFeedback = `尾帧景别违规整改（必须逐条执行，禁止只贴景别标签敷衍）：上一版尾帧是特写/近景（面部或头肩躯干占满画面）。①删除 summary 和 detailed_description 里所有"推进聚焦面部/聚焦双眼/聚焦表情"的收尾方向描述，summary 不得把推进聚焦面部写成最终落点；②面部特写（如剧情需要）移到段中，其后必须拉回或切出；③重新设计最后一个镜头：机位后退或侧移到能同时拍到主要人物膝盖以上或全身、以及至少一个环境参照物（门/墙/家具/道具/另一人物）的位置，用固定镜头或缓缓拉远收尾，写清人物入画范围和参照物在画面中的方位——只写"中景"但机位对着脸、聚焦面部细节视为违规。${retryFeedback}`;
            this.addEvent(
              job,
              "tail_retry",
              `第 ${i + 1} 段尾帧为特写/近景，重试提示词已注入构图重构指令`,
              { issues: latestTailIssues },
            );
          }
          try {
            const revisedPrompt = await this.generateScenePrompt(
              job,
              segment,
              previous,
              next,
              continuityMode,
              retryFeedback,
              state,
            );
            job.currentPrompt = revisedPrompt.finalPrompt;
            job.currentPromptConstraintsLength = revisedPrompt.constraintsLength || 0;
            job.currentRefs = revisedPrompt.refs;
            this.addEvent(job, "prompt_ready", "尾帧重试提示词已生成", {
              prompt: revisedPrompt.finalPrompt,
              mode: revisedPrompt.mode,
              refs: revisedPrompt.refs,
            });
            activePromptResult = revisedPrompt;
            // 极速验证：重试只跑极速验证渲染（pass="validate"），正式渲染在校验通过后统一进行
            result = await this.runSegment(
              job,
              segment,
              i,
              revisedPrompt,
              validationWorker,
              fastValidateOn ? { pass: "validate" } : {},
            );
            const ownSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
            if (ownSlot >= 0) job.results[ownSlot] = result;
            else job.results.push(result);
            const retryProcessTask =
              result.videoPath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateProcess !== false
                ? (async () => {
                    let retryFrameCtx = null;
                    try {
                      const segSec = Number(segment.durationSeconds) || job.options.defaultDuration || 10;
                      retryFrameCtx = await extractProcessFrames(result.videoPath, {
                        // 每秒 1 帧抽帧，把每秒画面变化喂给视觉模型判断是否符合原文剧情走向
                        intervalSeconds: 1,
                        maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segSec))),
                      });
                      const check = await validateSegmentProcess({
                        job,
                        segment,
                        frames: retryFrameCtx.frames,
                        promptBody: revisedPrompt.finalPrompt,
                        settings: job.settings,
                        visionImages: tailVisionImages,
                        visionImageLabels: tailVisionLabels,
                        contextImages: tailContextImages,
                        contextImageLabels: tailContextLabels,
                        signal: job.controller?.signal,
                      });
                      lastProcessCheck = check;
                      let anchorRecord = null;
                      let anchorRecords = [];
                      if (relationAnchorEnabled && check.anchors?.length && retryFrameCtx && retryFrameCtx.frames.length) {
                        const records = [];
                        for (const anchorItem of check.anchors.slice(0, 3)) {
                          const targetSec = Math.round(Number(anchorItem.sec));
                          const anchorFrame = retryFrameCtx.frames.find(
                            (frame) => Math.round(Number(frame.approxSeconds)) === targetSec,
                          );
                          if (!anchorFrame) continue;
                          try {
                            const record = await persistRelationAnchor(
                              anchorFrame.path,
                              `人物关系记忆·第${i + 1}段·约${targetSec}s${anchorItem.kind === "person" ? "·单人" : ""}`,
                              { kind: anchorItem.kind, subjects: anchorItem.subjects, segmentIndex: i },
                            );
                            records.push(record);
                          } catch (error) {
                            this.addEvent(
                              job,
                              "warning",
                              `图片记忆帧保存失败，跳过本段锚点：${error.message}`,
                            );
                          }
                        }
                        anchorRecord = records[0] || null;
                        anchorRecords = records;
                      }
                      return { check, anchorRecord, anchorRecords };
                    } catch (error) {
                      return { error };
                    } finally {
                      if (retryFrameCtx) await cleanupProcessFrames(retryFrameCtx.outDir);
                    }
                  })()
                : null;
            this.addEvent(job, "tail_checking", `正在重试校验第 ${i + 1} 段尾帧逻辑…`);
            const retryTailTask = validateTailFrame({
              segment,
              tailFramePath: result.lastFramePath,
              settings: job.settings,
              visionImages: tailVisionImages,
              visionImageLabels: tailVisionLabels,
              contextImages: tailContextImages,
              contextImageLabels: tailContextLabels,
              previousStateText,
              // 重试验证的是 revisedPrompt 渲染出的新视频，必须用最后实际渲染的提示词，
              // 否则校验模型拿旧提示词核对新画面会误判"画面与提示词不符"
              promptBody: activePromptResult?.finalPrompt || "",
              signal: job.controller?.signal,
            }).then(
              (check) => {
                lastTailCheck = check;
                return { check };
              },
              (error) => ({ error }),
            );
            const [retryProcessOutcome, retryTailOutcome] = await Promise.all([
              retryProcessTask,
              retryTailTask,
            ]);
            if (retryProcessOutcome?.check) {
              noteValidationSuccess();
              processValid = Boolean(retryProcessOutcome.check.ok);
              if (!processValid) {
                processFeedback = retryProcessOutcome.check.promptFeedback || retryProcessOutcome.check.issues || "";
              }
              const retryEscalatedMark = retryProcessOutcome.check.escalated ? "（置信度不足，已由更强模型复核）" : "";
              this.addEvent(
                job,
                "process_validation",
                `第 ${i + 1} 段过程重试校验：${processValid ? "通过" : "仍未通过"}${retryEscalatedMark}`,
                {
                  ok: processValid,
                  issues: retryProcessOutcome.check.issues || "",
                  escalated: Boolean(retryProcessOutcome.check.escalated),
                },
              );
            } else if (retryProcessOutcome?.error) {
              noteValidationFailure(i + 1, "过程重试校验", retryProcessOutcome.error.message);
            }
            if (retryTailOutcome?.check) {
              noteValidationSuccess();
              tailValid = Boolean(retryTailOutcome.check.ok);
              if (!tailValid) {
                latestTailIssues = retryTailOutcome.check.issues || latestTailIssues;
              }
              applyTailFrameRevision(segment, retryTailOutcome.check, next);
              this.addEvent(
                job,
                "tail_validation",
                `第 ${i + 1} 段尾帧重试校验：${tailValid ? "通过" : "仍未通过"}`,
                { ok: tailValid, issues: retryTailOutcome.check.issues || "" },
              );
            } else if (retryTailOutcome?.error) {
              noteValidationFailure(i + 1, "尾帧重试校验", retryTailOutcome.error.message);
            }
          } catch (retryError) {
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段尾帧重试失败，停止重试：${retryError.message || ""}`,
            );
            break;
          }
        }
        // 兜底点 2：极速验证反复重试仍未通过（重试次数耗尽）→ 求助总控拍板
        if (
          fastValidateOn &&
          (!tailValid || !processValid) &&
          !job.controller?.signal?.aborted &&
          agent.isAgentConfigured(job.settings) &&
          job.settings.agent?.consultOnFallback !== false
        ) {
          const consulted = await agent.agentConsult({
            job,
            settings: job.settings,
            kind: "validate",
            materials: {
              segmentIndex: i,
              segmentPublic: this.segmentPublic(segment, i),
              tailIssues: latestTailIssues || "",
              processFeedback: processFeedback || "",
              tailFramePath: result?.lastFramePath,
              promptBody: activePromptResult?.finalPrompt,
              maxAttempts: maxTailRetries,
            },
            onEvent: (m) => this.addEvent(job, "agent", `【总控】${m}`),
          });
          if (consulted?.decision?.action === "relax") {
            this.addEvent(job, "agent", "【总控】放宽校验，本段按通过处理");
            tailValid = true;
            processValid = true;
            if (result) result.agentRelaxed = true;
          } else if (consulted?.decision?.action === "promptFix" && activePromptResult) {
            // 有界重试一次：按总控修正方向重新生成提示词并再跑一轮极速验证
            this.addEvent(job, "agent", `【总控】按修正方向重试一次极速验证：${consulted.decision.detail}`);
            try {
              const revisedPrompt = await this.generateScenePrompt(
                job,
                segment,
                previous,
                next,
                continuityMode,
                `总控修正方向：${consulted.decision.detail}`,
                state,
              );
              job.currentPrompt = revisedPrompt.finalPrompt;
              job.currentPromptConstraintsLength = revisedPrompt.constraintsLength || 0;
              job.currentRefs = revisedPrompt.refs;
              activePromptResult = revisedPrompt;
              result = await this.runSegment(job, segment, i, revisedPrompt, validationWorker, { pass: "validate" });
              const ownSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
              if (ownSlot >= 0) job.results[ownSlot] = result;
              else job.results.push(result);
              let retryTail = true;
              let retryProcess = true;
              if (
                result.lastFramePath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateTailFrame !== false
              ) {
                try {
                  const check = await validateTailFrame({
                    job,
                    segment,
                    tailFramePath: result.lastFramePath,
                    settings: job.settings,
                    visionImages: tailVisionImages,
                    visionImageLabels: tailVisionLabels,
                    contextImages: tailContextImages,
                    contextImageLabels: tailContextLabels,
                    previousStateText,
                    promptBody: revisedPrompt.finalPrompt,
                    signal: job.controller?.signal,
                  });
                  retryTail = Boolean(check.ok);
                  if (!check.ok) latestTailIssues = check.issues || latestTailIssues;
                } catch {
                  retryTail = true;
                }
              }
              if (
                result.videoPath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateProcess !== false
              ) {
                let frameCtx = null;
                try {
                  const segSec = Number(segment.durationSeconds) || job.options.defaultDuration || 10;
                  frameCtx = await extractProcessFrames(result.videoPath, {
                    intervalSeconds: 1,
                    maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segSec))),
                  });
                  const check = await validateSegmentProcess({
                    job,
                    segment,
                    frames: frameCtx.frames,
                    promptBody: revisedPrompt.finalPrompt,
                    settings: job.settings,
                    visionImages: tailVisionImages,
                    visionImageLabels: tailVisionLabels,
                    contextImages: tailContextImages,
                    contextImageLabels: tailContextLabels,
                    signal: job.controller?.signal,
                  });
                  retryProcess = Boolean(check.ok);
                } catch {
                  retryProcess = true;
                } finally {
                  if (frameCtx) await cleanupProcessFrames(frameCtx.outDir).catch(() => {});
                }
              }
              tailValid = retryTail;
              processValid = retryProcess;
              if (!tailValid || !processValid) {
                await this.agentStopForUnsolved(job, `第 ${i + 1} 段极速验证总控修正后仍未通过`);
                throw new Error("总控修正后极速验证仍未通过，任务已停止");
              }
            } catch (error) {
              if (job.agentStopped) throw error;
              await this.agentStopForUnsolved(job, `第 ${i + 1} 段总控修正重试异常：${error.message}`);
              throw error;
            }
          } else if (consulted?.decision?.action === "degrade" || consulted?.decision?.action === "none") {
            await this.agentStopForUnsolved(job, `第 ${i + 1} 段极速验证反复未过，总控判定无法解决`);
            throw new Error("总控判定无法解决，任务已停止");
          }
        }
        // 极速验证：vLLM 校验通过后按正式档位生成正片（每段只正式渲染一次；验证视频已抽帧完毕可安全覆盖）。
        // 校验重试只跑极速验证（上面 while 内 pass="validate"），正式渲染用最后通过的提示词。
        if (fastValidateOn && tailValid && processValid && result?.isValidatePass) {
          this.addEvent(
            job,
            "segment_started",
            `第 ${i + 1} 段极速验证通过，正在按正式档位生成正片${worker?.suffix || ""}`,
            { segment: this.segmentPublic(segment, i), worker: worker?.name || null },
          );
          try {
            result = await runSegmentWithRetries(segment, i, activePromptResult, worker, { pass: "final" });
          } catch (finalError) {
            // 验证已通过、正式渲染失败：问题出在正式档位渲染本身，记录后抛错交由上层失败兜底
            this.addEvent(
              job,
              "error",
              `第 ${i + 1} 段极速验证已通过，但正式档位渲染失败：${finalError.message}`,
            );
            throw finalError;
          }
          const finalSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
          if (finalSlot >= 0) job.results[finalSlot] = result;
          else job.results.push(result);
          this.addEvent(
            job,
            "segment_rendered",
            `第 ${i + 1} 段正片已生成（正式档位）`,
            { segmentIndex: i + 1 },
          );
        }
        await this.markReplayCameraEligible(job, i, tailValid && processValid);
        if (result.lastFramePath && job.options.engine !== "demo" && tailValid) {
          if (job.settings.generation?.autoRepairTailFrame) {
            this.addEvent(job, "tail_repairing", `正在修复并高清放大第 ${i + 1} 段尾帧…`);
            try {
              const repaired = await repairTailFrameFile({
                inputPath: result.lastFramePath,
                settings: job.settings,
              });
              result.lastFramePath = repaired.path;
              result.lastFrameUrl = repaired.url;
              result.tailFrameRepaired = true;
              if (result.outputLastFramePath && result.outputBaseName) {
                const ext = path.extname(repaired.path).toLowerCase() || ".png";
                result.outputLastFramePath = await exportFile(
                  job.settings,
                  job.id,
                  `尾帧_${result.outputBaseName}${ext}`,
                  repaired.path,
                );
              }
              this.addEvent(job, "tail_repaired", `第 ${i + 1} 段尾帧修复完成`, {
                url: repaired.url,
              });
            } catch (repairError) {
              this.addEvent(
                job,
                "warning",
                `第 ${i + 1} 段尾帧修复失败，继续使用原始尾帧：${repairError.message}`,
              );
            }
          }
        } else if (!tailValid) {
          if (job.options.pipeline === "minimal") {
            this.addEvent(
              job,
              "error",
              `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
            );
            throw new Error(
              `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
            );
          }
          if (fullAuto && autoBacktrackBudget > 0) {
            autoBacktrackBudget -= 1;
            if (cursor > 0) {
              const selfResultIndex = job.results.findIndex(
                (item) => item.segmentIndex === i + 1,
              );
              if (selfResultIndex >= 0) job.results.splice(selfResultIndex, 1);
              const prevResultIndex = job.results.findIndex(
                (item) => item.segmentIndex === i,
              );
              const prevResult =
                prevResultIndex >= 0 ? job.results[prevResultIndex] : null;
              state.lastFramePath = prevResult?.lastFramePath || job.initialStartFramePath;
              state.lastFrameFileUrl = prevResult?.lastFrameUrl || job.initialStartFrameUrl;
              state.lastVideoPath = prevResult?.videoPath || null;
              state.lastVideoFileUrl = prevResult?.videoUrl || null;
              state.lastSegmentIndex = prevResult?.segmentIndex || null;
              if (prevResultIndex >= 0) job.results.splice(prevResultIndex, 1);
              backtrackFeedback = `第 ${i + 1} 段（下一段）尾帧校验失败，怀疑第 ${i} 段尾帧有问题。请重新生成本段，确保尾帧人物位置、朝向、姿态清晰可延续，并给出可靠的 tailFramePrediction。`;
              this.addEvent(
                job,
                "auto_backtrack",
                `第 ${i + 1} 段尾帧连续未通过，回退到第 ${i} 段重新生成`,
                { reason: "全自动回溯" },
              );
              cursor -= 1;
              continue;
            } else {
              state.lastFramePath = job.initialStartFramePath;
              state.lastFrameFileUrl = job.initialStartFrameUrl;
              state.lastVideoPath = null;
              state.lastVideoFileUrl = null;
              state.lastSegmentIndex = null;
              backtrackFeedback = `第 ${chain.start + 1} 段尾帧校验失败。请重新检查本段起始画面、人物位置、朝向和接触关系，重新生成本段，并给出可靠的 tailFramePrediction。`;
              this.addEvent(
                job,
                "auto_backtrack",
                `第 ${i + 1} 段尾帧连续未通过，重新生成并检查逻辑`,
                { reason: "全自动回溯" },
              );
              cursor = 0;
              continue;
            }
          }
          if (fullAuto) {
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段尾帧逻辑校验未通过，全自动模式已按通过继续`,
            );
            tailValid = true;
          } else {
            this.addEvent(
              job,
              "error",
              `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
            );
            throw new Error(
              `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
            );
          }
        }
        // 图片记忆：解析传给下一段的记忆库（尾帧全景优先，其次过程帧记忆，再次保留旧记忆）。
        // 记忆库 = 1 张全景关系图（权威全员站位）+ 最多 2 张单人物位置图（镜头单独交代的人物），共 ≤3 张；
        // 组合起来才是本段的完整记忆。下一段是新场景时不做（新场景链状态独立，旧锚点必然过时）。
        const nextIsSceneChange = Boolean(next && sceneReallyChanges(segment, next));
        if (relationAnchorEnabled && next && !nextIsSceneChange && !job.cancelled) {
          const oldAnchors = Array.isArray(state.relationAnchors) ? state.relationAnchors : [];
          const newRecords = [];
          if (lastTailCheck?.anchorUsable && result.lastFramePath) {
            try {
              const tailAnchor = await persistRelationAnchor(
                result.lastFramePath,
                `人物关系记忆·第${i + 1}段·尾帧`,
                { kind: "panorama", subjects: [], segmentIndex: i },
              );
              newRecords.push(tailAnchor);
            } catch (error) {
              this.addEvent(
                job,
                "warning",
                `图片记忆尾帧保存失败，按无新锚点处理：${error.message}`,
              );
            }
          }
          for (const record of Array.isArray(lastAnchorRecords) ? lastAnchorRecords : []) {
            if (!newRecords.some((item) => item.id === record.id)) newRecords.push(record);
          }
          // keepOld：旧记忆是否保留。仅当模型明确判定旧记忆已过时（anchors 空且 keepMemory=false）才全清，
          // 否则旧记忆与新记忆互补保留（新全景未拍到的单人位置、旧单人图未被本段覆盖时延续）。
          const keepOld = lastProcessCheck?.keepMemory !== false;
          let merged = [];
          // 全景关系图：本段新全景 > 旧全景（keepOld 时）
          const newPanorama = newRecords.find((record) => record.memoryKind !== "person");
          if (newPanorama) merged.push(newPanorama);
          else if (keepOld) {
            const oldPanorama = oldAnchors.find((anchor) => anchor.memoryKind !== "person");
            if (oldPanorama) merged.push(oldPanorama);
          }
          // 单人物位置图：本段新单人覆盖同角色旧单人，旧单人未被覆盖时延续；每角色最新一张，最多 2 张
          const personBySubject = new Map();
          for (const record of newRecords) {
            if (record.memoryKind !== "person") continue;
            const key = (record.subjects?.join(",") || "single").trim();
            personBySubject.set(key, record);
          }
          if (keepOld) {
            for (const old of oldAnchors) {
              if (old.memoryKind !== "person") continue;
              const key = (old.subjects?.join(",") || "single").trim();
              if (!personBySubject.has(key)) personBySubject.set(key, old);
            }
          }
          for (const personRecord of personBySubject.values()) merged.push(personRecord);
          // 上限 3 张，全景优先
          merged = merged.slice(0, 3);
          // 清理被替换/弃用的旧记忆文件与 job.images 条目
          const keptIds = new Set(merged.map((anchor) => anchor.id));
          for (const old of oldAnchors) {
            if (keptIds.has(old.id)) continue;
            await fs.unlink(path.join(UPLOADS_DIR, old.filename)).catch(() => {});
          }
          job.images = (job.images || []).filter((img) => img.kind !== "relationAnchor" || keptIds.has(img.id));
          for (const anchor of merged) {
            if (!(job.images || []).some((img) => img.id === anchor.id)) {
              job.images = [...(job.images || []), anchor];
            }
          }
          state.relationAnchors = merged;
          if (merged.length) {
            const sourceSummary = merged
              .map((anchor) =>
                anchor.memoryKind === "person"
                  ? `${anchor.subjects?.join("、") || "单人"}位置`
                  : "全景关系",
              )
              .join(" + ");
            this.addEvent(
              job,
              "relation_anchor",
              `第 ${i + 1} 段图片记忆已更新（${sourceSummary}），将传给第 ${i + 2} 段稳定人物站位`,
              { anchors: merged, source: sourceSummary },
            );
          } else {
            if (oldAnchors.length) {
              this.addEvent(
                job,
                "relation_anchor",
                `第 ${i + 1} 段图片记忆已舍弃（模型判定过时或无合格记忆帧），第 ${i + 2} 段不传记忆图`,
              );
            }
          }
        }
        // 尾帧能否看全全员位置（供下一段决定是否启用记忆图兜底）：本段尾帧即下一段起始帧，
        // 若尾帧校验判定它是合格全景（能看到全员相对站位），下一段不需要记忆图占参考名额。
        state.tailAnchorUsable = lastTailCheck?.anchorUsable === true;
        if (result.lastFramePath) {
          state.lastFramePath = result.lastFramePath;
          state.lastFrameFileUrl = result.lastFrameUrl;
        }
        if (result.videoPath) {
          state.lastVideoPath = result.videoPath;
          state.lastVideoFileUrl = result.videoUrl;
          state.lastSegmentIndex = result.segmentIndex;
        }
        job.progress.current = Math.min(job.progress.total, job.results.length);
        this.addEvent(job, "segment_completed", `第 ${i + 1} 段完成${worker.suffix}`, {
          result: this.resultPublic(result),
          worker: worker.name,
        });
        try {
          await new ComfyClient(worker.baseUrl).freeMemory();
        } catch {
          // Cleanup is best-effort.
        }
        cursor += 1;
        }
      };
      const chains = buildSceneChains(
        job.segments,
        job.options.startIndex,
        job.options.singleSegment,
        job.options.useLastFrame,
      );
      const workers = await this.resolveRenderWorkers(job, chains.length);
      const parallel = workers.length > 1 && chains.length > 1;
      this.addEvent(
        job,
        "chains_planned",
        `共 ${job.segments.length} 段，划分为 ${chains.length} 条场景链${parallel ? `，已启用 ${workers.length} 台渲染节点并发执行` : ""}`,
        { chains: chains.length, workers: workers.map((worker) => worker.name) },
      );
      const chainQueue = [...chains];
      // 场景链自己的确认门：链首场景挂了门（或开场门）就返回该门承诺，没有门返回 null。
      const chainGatePromise = (chain) => {
        const promises = job.positionGatePromises || {};
        const sceneName = String(job.segments?.[chain.start]?.scene || "").trim();
        const gateKey = sceneName || "__opening";
        if (promises[gateKey]) return promises[gateKey];
        if (chain.start === (Number(job.options.startIndex) || 0) && promises.__opening) {
          return promises.__opening;
        }
        return null;
      };
      const runWorkerLoop = async (worker) => {
        while (chainQueue.length && !job.cancelled) {
          // 优先跑没有等确认门的链，被门的链留在队列里——等人工确认某场景时，
          // 空闲节点继续处理其他场景，不干等。
          let pickIndex = chainQueue.findIndex((chain) => !chainGatePromise(chain));
          let gateToWait = null;
          if (pickIndex < 0) {
            pickIndex = 0;
            gateToWait = chainGatePromise(chainQueue[0]);
            if (gateToWait) {
              const settled = await Promise.race(
                chainQueue.map((chain) => chainGatePromise(chain)).filter(Boolean),
              );
              if (job.cancelled || settled?.action === "cancelled") break;
              pickIndex = chainQueue.findIndex((chain) => !chainGatePromise(chain));
              if (pickIndex < 0) pickIndex = 0;
            }
          }
          const chain = chainQueue.splice(pickIndex, 1)[0];
          const ownGate = chainGatePromise(chain);
          if (ownGate) {
            const decision = await ownGate;
            if (job.cancelled || decision?.action === "cancelled") break;
          }
          if (parallel && chain.start > job.options.startIndex) {
            this.addEvent(
              job,
              "chain_started",
              `场景链并发启动：第 ${chain.start + 1}—${chain.indices[chain.indices.length - 1] + 1} 段（${worker.name}）`,
              { start: chain.start + 1, worker: worker.name },
            );
          }
          await runChainBody(chain, worker);
        }
      };
      await Promise.all(workers.map(runWorkerLoop));
      job.results.sort((a, b) => Number(a.segmentIndex || 0) - Number(b.segmentIndex || 0));
      if (job.cancelled) {
        job.status = "cancelled";
        this.addEvent(job, "status", "任务已取消");
      } else {
        job.status = "completed";
        this.addEvent(job, "status", "全部片段生成完成", { count: job.results.length });
      }
    } catch (error) {
      if (job.agentStopped) {
        job.status = "failed";
        job.error = job.agentStopped.reason;
        this.addEvent(job, "error", job.agentStopped.reason);
      } else if (job.cancelled) {
        job.status = "cancelled";
        this.addEvent(job, "status", "任务已取消");
      } else {
        job.status = "failed";
        job.error = error.message;
        this.addEvent(job, "error", error.message, { stack: error.stack });
      }
    }
    return await this.finalizeJob(job);
  }

  async finalizeJob(job) {
    if (job.options.engine !== "demo") {
      const nodeUrls = [
        job.settings.comfyui.baseUrl,
        ...((job.settings.comfyui?.nodes || []) || [])
          .filter((node) => node?.baseUrl && node.enabled !== false)
          .map((node) => String(node.baseUrl).trim()),
      ]
        .map((url) => String(url || "").replace(/\/+$/, ""))
        .filter(Boolean);
      await Promise.all(
        [...new Set(nodeUrls)].map(async (url) => {
          try {
            await new ComfyClient(url).freeMemory();
          } catch {
            // Cleanup is best-effort.
          }
        }),
      );
    }
    if (job.persistTimer) {
      clearTimeout(job.persistTimer);
      job.persistTimer = null;
    }
    await this.persistJob(job).catch(() => {});
    return this.publicJob(job);
  }

  async markReplayCameraEligible(job, segmentIndex, eligible) {
    const replayPath = path.join(
      JOBS_DIR,
      job.id,
      `replay_seg_${String(segmentIndex + 1).padStart(2, "0")}.json`,
    );
    try {
      const payload = JSON.parse(await fs.readFile(replayPath, "utf8"));
      payload.cameraRefEligible = Boolean(eligible);
      await fs.writeFile(replayPath, JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // replay 文件不存在（旧版本渲染或异常路径）时跳过。
    }
  }

  async runHqReplay(job) {
    const sourceId = String(job.options.hqFrom);
    const sourceDir = path.join(JOBS_DIR, sourceId);
    job.settings.generation = {
      ...job.settings.generation,
      quality: "final",
      validateProcess: false,
      validateTailFrame: false,
    };
    const runnable = [];
    for (let i = 0; i < job.segments.length; i += 1) {
      try {
        const payload = JSON.parse(
          await fs.readFile(path.join(sourceDir, `replay_seg_${String(i + 1).padStart(2, "0")}.json`), "utf8"),
        );
        if (!payload?.prompt) continue;
        let manualCameraPath = null;
        for (const ext of CAMERA_REF_EXTENSIONS) {
          const candidate = path.join(sourceDir, `camera_seg_${String(i + 1).padStart(2, "0")}${ext}`);
          try {
            await fs.access(candidate);
            manualCameraPath = candidate;
            break;
          } catch {
            // 该扩展名没有手动运镜文件。
          }
        }
        runnable.push({ index: i, payload, manualCameraPath });
      } catch {
        // 该段没有复用数据，跳过。
      }
    }
    if (!runnable.length) {
      throw new Error("源任务没有可复用的渲染数据：需要用当前版本工作流重新生成一次（旧任务缺少 replay 文件）");
    }
    const missing = job.segments.length - runnable.length;
    if (missing > 0) {
      this.addEvent(
        job,
        "warning",
        `有 ${missing} 段缺少复用数据（源任务未完成或版本过旧），本次仅高清直出 ${runnable.length} 段`,
      );
    }
    job.progress.total = runnable.length;
    job.progress.current = 0;
    const cameraRefEnabled = job.settings.generation?.hqCameraRef !== false;
    for (const item of runnable) {
      const payload = item.payload;
      if ((payload.refVideos || []).some((video) => video?.source === "lastVideo")) {
        item.cameraRef = null;
        continue;
      }
      if (item.manualCameraPath) {
        const planFile = path.join(
          sourceDir,
          `camera_plan_${String(item.index + 1).padStart(2, "0")}.json`,
        );
        const fromPreview = await fs
          .access(planFile)
          .then(() => true)
          .catch(() => false);
        if (fromPreview) {
          const previewCheck = await this.validateCameraPreviewLayout(job, item.index, sourceDir);
          if (!previewCheck.ok) {
            this.addEvent(
              job,
              "warning",
              `第 ${item.index + 1} 段跳过3D白膜预演参考：${previewCheck.reason}。如需使用，请在3D预演中按当前布局重新导出`,
            );
            item.cameraRef = null;
            continue;
          }
        }
        item.cameraRef = {
          source: "cameraManual",
          path: item.manualCameraPath,
          label: fromPreview ? "3D白膜预演（运镜参考）" : "手动运镜参考",
          durationSeconds: Number(payload.durationSeconds || job.options.defaultDuration || 10),
        };
        item.cameraHeader = fromPreview ? PREVIEW_REF_HEADER : CAMERA_REF_HEADER;
      } else if (
        cameraRefEnabled &&
        payload.fastQuality &&
        payload.draftVideoPath &&
        payload.cameraRefEligible !== false
      ) {
        item.cameraRef = {
          source: "cameraDraft",
          path: payload.draftVideoPath,
          label: "运镜参考（极速草稿）",
          durationSeconds: Number(payload.durationSeconds || job.options.defaultDuration || 10),
        };
      } else {
        item.cameraRef = null;
      }
    }
    const cameraCount = runnable.filter((item) => item.cameraRef).length;
    const manualCount = runnable.filter((item) => item.cameraRef?.source === "cameraManual").length;
    const workers = await this.resolveRenderWorkers(job, runnable.length);
    this.addEvent(
      job,
      "chains_planned",
      `高清直出：复用 ${runnable.length} 段已验证的提示词与参考图，双采样精修直出${workers.length > 1 ? `，已启用 ${workers.length} 台渲染节点并发执行` : ""}`,
      { segments: runnable.length, workers: workers.map((worker) => worker.name) },
    );
    if (cameraCount) {
      const parts = [`已启用运镜参考：${cameraCount} 段将跟随已验证草稿的机位与运镜（画质仍按正片渲染）`];
      if (manualCount) {
        parts.push(`其中 ${manualCount} 段检测到手动运镜参考视频（camera_seg_NN.mp4），已优先使用`);
      }
      const skipped = runnable.length - cameraCount;
      if (skipped) {
        parts.push(`${skipped} 段因带接续参考、草稿未过校验或缺少草稿数据而不使用运镜参考`);
      }
      this.addEvent(job, "status", parts.join("；"));
    }
    const queue = [...runnable];
    const runReplayWorker = async (worker) => {
      while (queue.length && !job.cancelled) {
        const item = queue.shift();
        const i = item.index;
        const segment = job.segments[i];
        job.currentSegmentIndex = i;
        this.addEvent(job, "segment_started", `高清直出第 ${i + 1}/${job.segments.length} 段：${segment.title}${worker.suffix}`, {
          segment: this.segmentPublic(segment, i),
          worker: worker.name,
        });
        const payload = item.payload;
        const promptResult = {
          finalPrompt: item.cameraRef ? `${item.cameraHeader || CAMERA_REF_HEADER}${payload.prompt}` : payload.prompt,
          refs: payload.refs || [],
          refVideos: item.cameraRef
            ? [...(payload.refVideos || []), item.cameraRef]
            : payload.refVideos || [],
          voiceAudios: payload.voiceAudios || [],
          mode: payload.mode || "文戏",
          startFrameRequired: (payload.refs || []).some(
            (ref) => ref.source === "startFrame" || ref.source === "lastFrame",
          ),
        };
        try {
          const result = await this.runSegment(job, segment, i, promptResult, worker);
          job.results.push(result);
          job.progress.current = Math.min(job.progress.total, job.results.length);
          this.addEvent(job, "segment_completed", `第 ${i + 1} 段高清直出完成${worker.suffix}`, {
            result: this.resultPublic(result),
          });
          try {
            await new ComfyClient(worker.baseUrl).freeMemory();
          } catch {
            // Cleanup is best-effort.
          }
        } catch (error) {
          if (job.cancelled) break;
          this.addEvent(
            job,
            "warning",
            `第 ${i + 1} 段高清直出失败（${error.message}），自动重试一次`,
          );
          if (/fetch failed/i.test(String(error.message || ""))) {
            const ready = await waitForComfyReady(
              job.settings,
              job.controller.signal,
              180000,
              worker.baseUrl,
            );
            if (!ready) {
              this.addEvent(job, "warning", `第 ${i + 1} 段：ComfyUI 长时间未恢复，跳过该段`);
              continue;
            }
          }
          try {
            const result = await this.runSegment(job, segment, i, promptResult, worker);
            job.results.push(result);
            job.progress.current = Math.min(job.progress.total, job.results.length);
            this.addEvent(job, "segment_completed", `第 ${i + 1} 段高清直出重试成功${worker.suffix}`, {
              result: this.resultPublic(result),
            });
          } catch (retryError) {
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段高清直出重试仍失败，已跳过：${retryError.message}`,
            );
          }
        }
      }
    };
    await Promise.all(workers.map(runReplayWorker));
    job.results.sort((a, b) => Number(a.segmentIndex || 0) - Number(b.segmentIndex || 0));
    if (job.cancelled) {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
    } else {
      job.status = "completed";
      this.addEvent(job, "status", "全部片段高清直出完成", { count: job.results.length });
    }
  }

  async resolveRenderWorkers(job, chainCount = 1) {
    const primaryUrl = String(job.settings.comfyui?.baseUrl || "http://127.0.0.1:8188")
      .trim()
      .replace(/\/+$/, "");
    const primary = {
      key: "primary",
      name: "主渲染节点",
      baseUrl: primaryUrl,
      suffix: "",
    };
    const seenUrls = new Set([primaryUrl]);
    const extraNodes = [];
    (job.settings.comfyui?.nodes || []).forEach((node, index) => {
      const baseUrl = String(node?.baseUrl || "").trim().replace(/\/+$/, "");
      if (!baseUrl || node.enabled === false || seenUrls.has(baseUrl)) return;
      seenUrls.add(baseUrl);
      extraNodes.push({
        key: `node_${baseUrl.replace(/[^a-zA-Z0-9]/g, "")}`,
        name: String(node?.name || "").trim() || `渲染节点 ${index + 1}`,
        baseUrl,
        suffix: "",
      });
    });
    if (
      job.options.engine === "demo" ||
      chainCount <= 1 ||
      job.settings.comfyui?.parallelScenes === false ||
      !extraNodes.length
    ) {
      return [primary];
    }
    const checked = await Promise.all(
      extraNodes.map(async (node) => ({
        node,
        status: await new ComfyClient(node.baseUrl).status(),
      })),
    );
    const required = await requiredVideoModels(job.settings);
    await Promise.all(
      checked.map(async (item) => {
        if (!item.status.ok) return;
        item.models = await new ComfyClient(item.node.baseUrl).checkVideoModels(required);
      }),
    );
    const healthy = [];
    const offline = [];
    const missingModels = [];
    for (const item of checked) {
      if (!item.status.ok) {
        offline.push(item.node);
        continue;
      }
      if (item.models && !item.models.ok) {
        missingModels.push({ node: item.node, missing: item.models.missing });
        continue;
      }
      healthy.push({ ...item.node, suffix: `（${item.node.name}）` });
    }
    if (offline.length) {
      this.addEvent(
        job,
        "warning",
        `渲染节点离线，本次不参与并发：${offline
          .map((node) => `${node.name}（${node.baseUrl}）`)
          .join("、")}`,
      );
    }
    if (missingModels.length) {
      this.addEvent(
        job,
        "warning",
        `渲染节点缺少视频模型，本次不参与并发：${missingModels
          .map(
            (item) =>
              `${item.node.name}（缺 ${item.missing.slice(0, 3).join("、")}${item.missing.length > 3 ? " 等" : ""}）`,
          )
          .join("、")}`,
      );
    }
    return healthy.length ? [primary, ...healthy] : [primary];
  }

  // 极速验证节点解析：按设置里 validateWorker 的名字/键/baseUrl 匹配主节点与并发节点，
  // 验证渲染固定提交到该节点，正片仍走场景链节点池；未配置或找不到时回退到当前链节点。
  resolveValidationWorker(job, chainWorker) {
    const wanted = String(job.settings?.generation?.validateWorker || "").trim();
    if (!wanted) return chainWorker;
    const primaryUrl = String(job.settings.comfyui?.baseUrl || "http://127.0.0.1:8188")
      .trim()
      .replace(/\/+$/, "");
    const candidates = [
      { key: "primary", name: "主渲染节点", baseUrl: primaryUrl },
      ...(Array.isArray(job.settings.comfyui?.nodes) ? job.settings.comfyui.nodes : [])
        .filter((node) => node?.baseUrl && node.enabled !== false)
        .map((node, index) => ({
          key: `node_${String(node.baseUrl).trim().replace(/[^a-zA-Z0-9]/g, "")}`,
          name: String(node?.name || "").trim() || `渲染节点 ${index + 1}`,
          baseUrl: String(node.baseUrl).trim().replace(/\/+$/, ""),
        })),
    ];
    const found = candidates.find(
      (worker) => worker.name === wanted || worker.key === wanted || worker.baseUrl === wanted,
    );
    if (!found) {
      this.addEvent(
        job,
        "warning",
        `未找到验证节点「${wanted}」，验证渲染回退到当前链节点（${chainWorker?.name || "主渲染节点"}）`,
      );
      return chainWorker;
    }
    return { ...found, suffix: "" };
  }

  segmentPublic(segment, index) {
    return {
      index: index + 1,
      id: segment.id,
      title: segment.title,
      summary: segment.summary,
      mode: segment.mode,
      durationSeconds: segment.durationSeconds,
      scene: segment.scene || null,
      sceneDurationSeconds: segment.sceneDurationSeconds || null,
      primaryCamera: segment.primaryCamera || segment.camera || null,
      camera: segment.camera || null,
      cameraDesc: segment.cameraDesc || null,
      contentType: segment.contentType || "动作",
      tailFramePrediction: segment.tailFramePrediction || null,
      startTime: segment.startTime || null,
      endTime: segment.endTime || null,
      shots: segment.shots || [],
      characterPositions: segment.characterPositions || [],
      endingPositions: segment.endingPositions || [],
      stateChanges: segment.stateChanges || [],
      nextStateSummary: segment.nextStateSummary || null,
      timeSkip: segment.timeSkip || null,
      startUnit: segment.startUnit,
      endUnit: segment.endUnit,
      globalNotes: segment.globalNotes || null,
      characters: segment.characters || [],
      dialogueLines: segment.dialogueLines || [],
      imageIds: segment.imageIds || [],
      imagePrompts: segment.imagePrompts || [],
      needsLastFrame: segment.needsLastFrame,
    };
  }

  async resolveJobCast(job) {
    if (Array.isArray(job.cast) && job.cast.length) return job.cast;
    if (!job.story) return [];
    const screenplaySegments = (job.segments || []).some(
      (segment) => segment && (Array.isArray(segment.screenplayShots) || segment.dialogueManual === true),
    );
    if (!screenplaySegments) return [];
    try {
      const parsed = parseScreenplay(job.story, { duration: job.options?.defaultDuration });
      job.cast = (parsed.cast || []).map((character) => ({
        name: character.name,
        gender: character.gender || "",
        age: character.age || "",
        appearance: character.appearance || "",
        voiceOnly: Boolean(character.voiceOnly),
      }));
      return job.cast;
    } catch {
      return [];
    }
  }

  async ensureMissingAssets(job, segments) {
    const missing = [];
    const seen = new Set();
    const cast = await this.resolveJobCast(job);
    const castByName = new Map((cast || []).map((c) => [String(c.name || "").trim(), c]));
    const groupRe = /^[一两二三四五六七八九十百\d]+\s*个|^众|^[几多][名个]|们$/;
    const genericRe = /^(女主|女一|女1|男主|男一|男1|主角|主人公|女主公|旁白|画外音)$/;
    for (const segment of segments || []) {
      for (const item of segment.imagePrompts || []) {
        if (
          item.needsGeneration !== true ||
          (item.type !== "character" && item.type !== "scene")
        ) {
          continue;
        }
        const key = `${item.type}:${item.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists(item, job.images || [])) {
          item.needsGeneration = false;
          continue;
        }
        if (item.type === "character") {
          const cleanName = String(item.name || "").trim();
          if (groupRe.test(cleanName) || genericRe.test(cleanName)) {
            item.needsGeneration = false;
            this.addEvent(
              job,
              "warning",
              `跳过「${cleanName}」形象图生成：这是群体/泛指称谓，不是具体角色（具体角色请在剧本角色简表里定义）`,
            );
            continue;
          }
          const castInfo = castByName.get(cleanName);
          if (castInfo && String(item.prompt || "").length < 150 && castInfo.appearance) {
            const details = [
              castInfo.gender,
              castInfo.age,
              castInfo.appearance,
            ].filter(Boolean).join("，");
            item.prompt = `${cleanName}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`;
          }
        }
        missing.push({ ...item, segmentTitle: segment.title || "" });
      }
    }
    // 兜底（minimal 管线跳过导演细化时 imagePrompts 为空）：从角色简表 cast 与各段出场人物推导缺失的角色图。
    // 此前"自动生成缺失角色"只认 imagePrompts，一旦走极简管线就整体哑火，位置图合成因绑不到人而静默跳过。
    if (cast.length) {
      const appearing = new Set();
      for (const segment of segments || []) {
        for (const name of Array.isArray(segment.characters) ? segment.characters : []) {
          const clean = String(name || "").trim();
          if (clean) appearing.add(clean);
        }
      }
      let fallbackAdded = 0;
      for (const castInfo of cast) {
        const clean = String(castInfo.name || "").trim();
        if (!clean || !appearing.has(clean)) continue;
        if (castInfo.voiceOnly) continue;
        if (groupRe.test(clean) || genericRe.test(clean)) continue;
        const key = `character:${clean}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists({ type: "character", name: clean }, job.images || [])) continue;
        const details = [castInfo.gender, castInfo.age, castInfo.appearance].filter(Boolean).join("，");
        missing.push({
          type: "character",
          name: clean,
          prompt: details
            ? `${clean}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`
            : `${clean} 正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例清晰，16:9 写实风格，适合作为视频参考图。`,
          needsGeneration: true,
          segmentTitle: "",
        });
        fallbackAdded += 1;
      }
      if (fallbackAdded) {
        this.addEvent(
          job,
          "asset_generating",
          `按角色简表与出场人物核对：${fallbackAdded} 个角色缺少参考图，将自动生成`,
        );
      }
    }
    if (!missing.length) return;
    const nodeCount = Math.max(1, imageNodeCountFor(job.settings, "scene"));
    this.addEvent(
      job,
      "asset_generating",
      `检测到 ${missing.length} 个缺失角色/场景，开始生成（${nodeCount > 1 ? `${nodeCount} 台图片机并行` : "单机串行"}）…`,
      { count: missing.length, parallel: nodeCount },
    );
    const pendingItems = [...missing];
    const generateOne = async (item) => {
      const kindLabel = item.type === "character" ? "角色" : "场景";
      this.addEvent(job, "asset_generating", `正在生成${kindLabel}：${item.name}`);
      try {
        const sceneNoPeople =
          item.type === "scene"
            ? " 纯环境场景硬约束：画面中不得出现任何人物、人形躯体、人影、躺卧轮廓、假人模特、义体人形——只画环境、家具、道具与光线；后续人物会单独合成进场景。"
            : "";
        const result = await runImageWorkflow({
          type: item.type,
          prompt: String(item.prompt || "") + sceneNoPeople,
          settings: job.settings,
          label: item.name,
        });
        const image = await addImage({
          filePath: result.path,
          originalName: `${item.type}_${Date.now()}.png`,
          label: item.name,
          kind: item.type,
        });
        job.images = [...(job.images || []), image];
        for (const segment of job.segments || []) {
          for (const prompt of segment.imagePrompts || []) {
            if (prompt.type === item.type && prompt.name === item.name) {
              prompt.needsGeneration = false;
              prompt.generatedAsset = { id: image.id, label: image.label };
            }
          }
        }
        this.addEvent(job, "asset_generated", `${item.name} 已生成并加入参考图`, {
          image,
          segmentTitle: item.segmentTitle || "",
        });
      } catch (error) {
        this.addEvent(
          job,
          "warning",
          `${kindLabel}「${item.name}」生成失败，继续使用现有参考图：${error.message}`,
        );
      }
    };
    const workers = Array.from({ length: Math.min(nodeCount, missing.length) }, async () => {
      while (!job.cancelled && pendingItems.length) {
        await generateOne(pendingItems.shift());
      }
    });
    await Promise.all(workers);
  }

  async composeScenePrompt(job, segment, sceneName) {
    try {
      const result = await chatJson({
        system:
          "你是影视场景美术指导。根据剧情原文为一个场景写图像生成提示词：60—120字中文，按镜头从远到近描述空间结构、主要家具/道具及其位置关系、光源与色调氛围、材质细节。提示词中禁止出现任何人物。",
        user: [
          `场景名：${sceneName}`,
          `全局说明：${String(agent.effectiveNotes(job, segment?.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "").slice(0, 500)}`,
          `剧情原文：`,
          String(segment?.storyText || "").slice(0, 1500),
          "",
          '只输出 JSON：{"prompt":"提示词"}',
        ].join("\n"),
        settings: job.settings,
        signal: job.controller?.signal,
      });
      const composed = String(result?.prompt || "").trim();
      if (composed) return composed;
    } catch {
      // 生成失败时退回极简提示词，保证场景图仍可合成。
    }
    return `「${sceneName}」场景环境，电影感构图，空间结构与剧情氛围一致，无人物`;
  }

  async ensureChainSceneImages(job) {
    if (job.cancelled || job.options.engine === "demo") return;
    const sceneImages = () => (job.images || []).filter((image) => image.kind === "scene");
    const findSceneImage = (sceneName) => matchSceneImage(job.images || [], sceneName);
    const missing = [];
    const headByScene = new Map();
    for (const segment of job.segments || []) {
      const sceneName = String(segment.scene || "").trim();
      if (!sceneName || headByScene.has(sceneName)) continue;
      headByScene.set(sceneName, segment);
      if (!findSceneImage(sceneName)) missing.push(sceneName);
    }
    if (!missing.length) return;
    const nodeCount = Math.max(1, imageNodeCountFor(job.settings, "scene"));
    this.addEvent(
      job,
      "asset_generating",
      `检测到 ${missing.length} 个场景缺少场景图（${missing.join("、")}），开始补全（${nodeCount > 1 ? `${nodeCount} 台图片机并行` : "单机串行"}，各场景链的定场参考）…`,
      { scenes: missing, parallel: nodeCount },
    );
    const pendingScenes = [...missing];
    const generateScene = async (sceneName) => {
      try {
        const prompt = await this.composeScenePrompt(job, headByScene.get(sceneName), sceneName);
        const result = await runImageWorkflow({
          type: "scene",
          prompt: `${prompt} 纯环境场景硬约束：画面中不得出现任何人物、人形躯体、人影、躺卧轮廓、假人模特、义体人形——只画环境、家具、道具与光线；后续人物会单独合成进场景。`,
          settings: job.settings,
          label: sceneName,
        });
        const image = await addImage({
          filePath: result.path,
          originalName: `scene_${Date.now()}.png`,
          label: sceneName,
          kind: "scene",
        });
        job.images = [...(job.images || []), image];
        this.addEvent(job, "asset_generated", `场景「${sceneName}」图已生成并加入参考图`, { image });
      } catch (error) {
        this.addEvent(
          job,
          "warning",
          `场景「${sceneName}」图生成失败，该场景链将使用文字描述与角色参考图生成：${error.message}`,
        );
      }
    };
    const workers = Array.from({ length: Math.min(nodeCount, missing.length) }, async () => {
      while (!job.cancelled && pendingScenes.length) {
        await generateScene(pendingScenes.shift());
      }
    });
    await Promise.all(workers);
  }

  async ensureChainPositionImages(job) {
    if (job.cancelled || job.options.engine === "demo") return;
    const startIndex = Math.max(0, Number(job.options.startIndex) || 0);
    const manualConfirm = job.settings?.generation?.positionManualConfirm !== false;
    const visionReady = Boolean(job.settings?.llm?.visionEnabled);
    job.scenePositionAnchors = { ...(job.scenePositionAnchors || {}) };
    const castNames = collectCastNames(job.segments);
    const heads = [];
    for (let i = 0; i < (job.segments || []).length; i += 1) {
      const segment = job.segments[i];
      const sceneName = String(segment.scene || "").trim();
      if (!sceneName || i === 0 || i < startIndex) continue;
      if (job.options.singleSegment && i !== startIndex) continue;
      if (!sceneReallyChanges(job.segments[i - 1], segment)) continue;
      if (job.scenePositionAnchors[sceneName]) continue;
      heads.push({ segment, sceneName });
    }
    if (!heads.length) return;
    const anchorPositionImage = (sceneName, image) => {
      if (!image) return;
      job.scenePositionAnchors[sceneName] = image;
      this.addEvent(
        job,
        "chain_position",
        `场景「${sceneName}」位置关系图「${image.label}」已就绪，将作为该场景链首段的定场参考`,
        { image },
      );
    };
    // 阶段一（串行，轻量）：早期复用检查——人工确认过的直接复用，不再重复确认/重新合成；
    // 未人工确认但布局与场景底图都没变的图，先视觉校验，通过即自动采用，避免 LLM 坐标抖动导致的反复重合成。
    // 不触发 LLM 布局描述与视频渲染；重跑任务时绝大多数场景在这里就结束。
    const pending = [];
    for (const { segment, sceneName } of heads) {
      if (job.cancelled) break;
      const labelBase = `位置关系·${sceneName}`;
      const declaredCharacters = resolveSegmentCharacters(segment, castNames);
      if (!declaredCharacters.length) {
        this.addEvent(job, "chain_position", `场景「${sceneName}」链首无出场人物，跳过位置图（纯空镜链首用场景图即可）`);
        continue;
      }
      const imageList = job.images || [];
      const characterImages = imageList.filter((image) => image.kind === "character");
      const sceneImage = matchSceneImage(imageList, sceneName);
      if (declaredCharacters.length && !characterImages.length) {
        this.addEvent(
          job,
          "warning",
          `场景「${sceneName}」链首人物（${declaredCharacters.join("、")}）没有可用角色参考图，跳过位置图合成——宁缺毋滥`,
        );
        continue;
      }
      const priorPosition =
        (job.images || [])
          .filter(
            (image) =>
              image.kind === "position" &&
              String(image.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
          )
          .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
      if (priorPosition && priorPosition.humanConfirmed) {
        await this.refreshPositionLayoutFromImage(job, priorPosition, {
          sceneImage,
          declaredCharacters,
          characterImages,
          segment,
          eventKind: "chain_position",
        });
        anchorPositionImage(sceneName, priorPosition);
        this.addEvent(
          job,
          "chain_position",
          `场景「${sceneName}」位置图「${priorPosition.label}」人工已确认过，直接复用（不再重复确认或重新合成；如需重做请在参考图面板删除或编辑布局）`,
        );
        continue;
      }
      if (
        priorPosition &&
        priorPosition.blockingLayout &&
        priorPosition.blockingLayoutV === 2 &&
        sceneImage &&
        priorPosition.blockingSceneImageId === sceneImage.id &&
        !String(priorPosition.label || "").includes("校验未过")
      ) {
        const storedNames = (priorPosition.blockingLayout.characters || []).map((c) => String(c.name || "").trim());
        const sameCast =
          storedNames.length === declaredCharacters.length &&
          declaredCharacters.every((name) => storedNames.includes(name));
        const storedFp = blockingFingerprint(priorPosition.blockingLayout, sceneImage.id);
        if (sameCast && storedFp && storedFp === priorPosition.blockingFingerprint) {
          let verify = null;
          let unverified = false;
          if (visionReady) {
            try {
              const boundRefs = declaredCharacters
                .map((name) => {
                  const image = pickCharacterImage(
                    characterImages,
                    name,
                    `${segment.storyText || ""} ${segment.globalNotes || ""}`,
                  );
                  return image ? { image, name } : null;
                })
                .filter(Boolean);
              verify = await verifyPositionImage({
                settings: job.settings,
                signal: job.controller?.signal,
                imagePath: path.join(UPLOADS_DIR, priorPosition.filename),
                layoutBrief: layoutToText(priorPosition.blockingLayout),
                layoutChecks: [],
                layout: priorPosition.blockingLayout,
                sceneImage,
                placedRefs: boundRefs,
                characters: declaredCharacters,
              });
            } catch (error) {
              verify = null;
              unverified = true;
              this.addEvent(
                job,
                "warning",
                `场景「${sceneName}」已有位置图视觉校验服务异常（${error.message}），按未经校验复用`,
              );
            }
          }
          if (!visionReady || !verify || verify.ok || unverified) {
            anchorPositionImage(sceneName, priorPosition);
            this.addEvent(
              job,
              "chain_position",
              `场景「${sceneName}」已有位置图「${priorPosition.label}」布局未变化${visionReady ? (unverified ? "（未经校验）" : "、视觉校验通过") : ""}，直接复用`,
            );
            continue;
          }
          this.addEvent(
            job,
            "chain_position",
            `场景「${sceneName}」已有位置图视觉校验未过（${String(verify.issues || "").slice(0, 120)}），删除后重新合成`,
          );
          try {
            await removeImage(priorPosition.id);
            job.images = (job.images || []).filter((image) => image.id !== priorPosition.id);
          } catch {
            // 删除失败时 LLM 路径仍会按最新图处理。
          }
        }
      }
      pending.push({ segment, sceneName, labelBase, declaredCharacters, characterImages, sceneImage });
    }
    if (!pending.length || job.cancelled) return;
    this.addEvent(
      job,
      "chain_position",
      `检测到 ${heads.length} 个后续场景链首（${heads.map((head) => head.sceneName).join("、")}）：已有人工确认过的位置图直接复用，其余 ${pending.length} 个并行合成（每张都会像开场位置图一样走校验/确认）`,
    );
    // 阶段二（并行）：各场景同时做布局描述（LLM）——串行逐个描述是此前"场景一个一个来"的耗时大头之一
    // 日志前缀按模式区分：图片记忆走【布局】（无 3D 白膜），否则【白膜】
    const chainWmTag = job.settings?.generation?.relationAnchor === true ? "【布局】" : "【白膜】";
    const describedScenes = await Promise.all(
      pending.map(async (item) => {
        const { segment, sceneName, declaredCharacters, characterImages, sceneImage } = item;
        const positionText = (Array.isArray(segment.characterPositions) ? segment.characterPositions : [])
          .map((entry) => {
            const parts = [entry.position, entry.state].filter(Boolean);
            return parts.length ? `${entry.name}：${parts.join("，")}` : "";
          })
          .filter(Boolean)
          .join("；");
        try {
          const described = await describeOpeningLayout({
            settings: job.settings,
            notes: job.notes,
            signal: job.controller?.signal,
            segment,
            sceneName,
            declaredCharacters,
            characterImageLabels: characterImages
              .map((image) => String(image.label || "").trim())
              .filter(Boolean),
            positionText,
            sceneImagePath: sceneImage ? path.join(UPLOADS_DIR, sceneImage.filename) : null,
          });
          // 人物几何提取：对场景每个就位人物，用视觉LLM从参考图"切出"人物轮廓与面朝，
          // 合并进 layout.characters（silhouette/facing），供3D人偶按真实比例/朝向渲染。失败降级null不阻塞。
          const geometryByChar = {};
          const geometryJobs = declaredCharacters.map(async (cname) => {
            const cimg = pickCharacterImage(
              characterImages,
              cname,
              `${segment.storyText || ""} ${segment.globalNotes || ""}`,
            );
            if (!cimg?.filename) return;
            const cpath = path.join(UPLOADS_DIR, cimg.filename);
            const geo = await describeCharacterGeometry({
              settings: job.settings,
              signal: job.controller?.signal,
              characterImagePath: cpath,
            });
            if (geo) geometryByChar[cname] = geo;
          });
          await Promise.all(geometryJobs);
          if (Object.keys(geometryByChar).length) {
            (described.layout?.characters || []).forEach((ch) => {
              const key = String(ch?.name || "").trim();
              const geo = geometryByChar[key];
              if (!geo) return;
              if (geo.silhouette) ch.silhouette = geo.silhouette;
              if (geo.facing) ch.facing = geo.facing;
            });
            this.addEvent(
              job,
              "chain_position",
              `${chainWmTag}场景「${sceneName}」人物几何已由视觉模型切出：${Object.keys(geometryByChar).join("、")}（轮廓+面朝）`,
            );
          }
          const blockingLayout = constrainDoorLayout(
            normalizeBlockingLayout(described.layout, declaredCharacters, {
              screenFirst: Boolean(described.screenSourced),
            }),
          );
          if (blockingLayout?.doorConstrained?.length) {
            this.addEvent(
              job,
              "chain_position",
              `${chainWmTag}场景「${sceneName}」门内人物坐标几何约束：${blockingLayout.doorConstrained.join("、")}（门洞矩形内偏深处侧）`,
            );
          }
          this.addEvent(
            job,
            "chain_position",
            `${chainWmTag}场景「${sceneName}」布局${described.screenSourced ? "由视觉模型从场景底图读出，标记锚定图中实物位置" : "按原文文本整理（视觉链路未启用或调用失败）"}`,
          );
          if (described.fittedCam) {
            this.addEvent(
              job,
              "chain_position",
              `${chainWmTag}场景「${sceneName}」相机已按门洞实测拟合（俯角${described.fittedCam.pitchDeg}°·视场${described.fittedCam.fovDeg}°）——${job.settings?.generation?.relationAnchor === true ? "位置参考图" : "3D 白膜“场景机位”视图"}与底图透视逐点对齐`,
            );
          }
          // 人物站位＝视觉 LLM 从场景底图读出的语义坐标（提案，供人工在扫描白膜上微调）；
          // 真实白膜 OBJ 由 img2scene 在挂门阶段扫描生成（见下方白膜确认门循环），
          // 不用 LLM 推断的程序化方块冒充白膜。
          return { ...item, positionText, described, blockingLayout };
        } catch (error) {
          this.addEvent(job, "warning", `${chainWmTag}场景「${sceneName}」位置描述失败，跳过该链首位置图：${error.message}`);
          return null;
        }
      }),
    );
    // 阶段三（串行）：布局指纹比对已有图——命中的走确认门/直接锚定；未命中的删除旧图进合成队列
    const toSynthesize = [];
    for (const item of describedScenes) {
      if (!item) continue;
      if (job.cancelled) break;
      const { sceneName, labelBase, sceneImage, blockingLayout } = item;
      const existing = (job.images || [])
        .filter(
          (image) =>
            image.kind === "position" &&
            String(image.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
        )
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
      if (existing && !String(existing.label || "").includes("校验未过")) {
        const fingerprintMatch =
          blockingLayout && sceneImage && existing.blockingFingerprint
            ? existing.blockingFingerprint === blockingFingerprint(blockingLayout, sceneImage.id)
            : true;
        if (fingerprintMatch) {
          if (existing.humanConfirmed || !manualConfirm) {
            anchorPositionImage(sceneName, existing);
            continue;
          }
          this.attachChainGateDecision(
            job,
            sceneName,
            this.awaitPositionConfirm(job, {
              image: existing,
              passed: true,
              verify: { issues: "" },
              sceneName,
              attempts: 1,
            }),
            anchorPositionImage,
          );
          continue;
        }
        try {
          await removeImage(existing.id);
          job.images = (job.images || []).filter((image) => image.id !== existing.id);
          this.addEvent(
            job,
            "chain_position",
            `场景「${sceneName}」人物站位已变化（指纹不一致），旧位置图已删除并重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `场景「${sceneName}」旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      } else if (existing) {
        try {
          await removeImage(existing.id);
          job.images = (job.images || []).filter((image) => image.id !== existing.id);
        } catch {
          // 删除失败继续合成，新图入库后按创建时间取最新。
        }
      }
      toSynthesize.push(item);
    }
    if (!toSynthesize.length || job.cancelled) return;
    // 白膜确认门前置：所有带结构化布局的待合成场景，先挂白膜门（在 H3 抽帧前暂停），
    // 场景链只在自己的链头等自己的白膜门；确认后才允许该场景进入 H3 合成位置图。
    // 与位置图确认门并行独立——白膜门管"几何布局得先确认"，位置图门管"H3 成品得再确认"。
    // 每个场景先跑 TRELLIS 把场景底图重建成真实白膜 GLB（失败＝硬错误中止，不降级回
    // LLM 程序化方块），门上布局＝重建白膜＋视觉 LLM 人物站位。
    // 图片记忆与 TRELLIS 3D 白膜建模互斥：开启图片记忆时跳过整条白膜链（场景重建＋人物模型＋确认门），
    // 站位由全景人物关系记忆图在段间传递锚定，不再重建 3D 白膜，链首位置图仍按 LLM 语义布局经 H3 合成。
    const relationAnchorEnabled = job.settings?.generation?.relationAnchor === true;
    let whiteMembraneRegistered = 0;
    for (const item of toSynthesize) {
      if (job.cancelled) break;
      if (relationAnchorEnabled || !item.blockingLayout || job.whiteMembraneGatePromises?.[item.sceneName]) continue;
      const whiteMembrane = await this.generateSceneWhiteMembrane(job, item.sceneName, item.sceneImage);
      // 人物白膜：布局里的每个就位人物，按角色表重建真实模型替换胶囊（缺参考图的角色跳过）。
      const context = `${item.segment?.storyText || ""} ${item.segment?.globalNotes || ""}`;
      const charRefs = (item.blockingLayout.characters || [])
        .map((ch) => {
          const name = String(ch?.name || "").trim();
          const image = name ? pickCharacterImage(item.characterImages, name, context) : null;
          return image ? { name, image } : null;
        })
        .filter(Boolean);
      const characterModels = await this.generateCharacterWhiteMembranes(job, item.sceneName, charRefs);
      item.blockingLayout = { ...item.blockingLayout, whiteMembrane };
      this.awaitWhiteMembraneConfirm(job, {
        sceneName: item.sceneName,
        blockingLayout: item.blockingLayout,
        whiteMembrane,
        sceneImage: item.sceneImage,
        characterModels,
      });
      whiteMembraneRegistered += 1;
    }
    if (whiteMembraneRegistered) {
      this.addEvent(
        job,
        "white_membrane",
        `【白膜·待确认】已挂起 ${whiteMembraneRegistered} 个场景的白膜确认门（${toSynthesize
          .filter((item) => item.blockingLayout)
          .map((item) => item.sceneName)
          .join("、")}）——请在前端确认/微调站位，确认后才开始 H3 抽帧合成位置图`,
      );
    }
    // 阶段四（并行）：H3 位置图合成分布到多台渲染节点同时执行。每个场景在合成前先等自己的白膜门
    // （如有），确认后采用微调布局；跳过则沿用视觉 LLM 语义布局。不同场景各自并行、互不阻塞。
    const videoWorkers = await this.resolveRenderWorkers(job, toSynthesize.length);
    const parallelNote =
      videoWorkers.length > 1 ? `，分布在 ${videoWorkers.length} 台渲染节点（${videoWorkers.map((worker) => worker.name).join("、")}）并行` : "";
    this.addEvent(
      job,
      "chain_position",
      `【H3抽帧】开始合成 ${toSynthesize.length} 张链首位置图（${toSynthesize.map((item) => item.sceneName).join("、")}）${parallelNote}…`,
    );
    const synthesisSettled = await Promise.allSettled(
      toSynthesize.map(async (item, index) => {
        const worker = videoWorkers[index % videoWorkers.length];
        const wmGate = this.whiteMembraneGatePromise(job, item.sceneName);
        let effectiveItem = item;
        if (wmGate) {
          const decision = await wmGate;
          if (job.cancelled || decision?.action === "cancelled") return { skipped: true };
          if (decision?.action === "confirm" && decision?.layout) {
            effectiveItem = { ...item, blockingLayout: decision.layout };
          }
        }
        return this.synthesizeChainPositionImage(job, effectiveItem, {
          videoNodeUrl: worker.baseUrl,
          nodeTag: videoWorkers.length > 1 ? `（${worker.name}）` : "",
          visionReady,
        });
      }),
    );
    // 阶段五（并行挂门）：所有链首位置图的确认门一次性全部挂起，前端并排弹出各自的确认卡，
    // 每条场景链只在自己的链头等自己的门——确认 A 场景不阻塞 B 场景的合成与渲染。
    for (let index = 0; index < synthesisSettled.length; index += 1) {
      if (job.cancelled) break;
      const item = toSynthesize[index];
      const outcome = synthesisSettled[index];
      if (outcome.status === "rejected") {
        // 缺人物属于素材硬缺失，不允许静默降级继续生成——直接停任务
        if (outcome.reason?.code === "missing_characters") {
          this.addEvent(job, "error", String(outcome.reason?.message || outcome.reason));
          throw outcome.reason;
        }
        this.addEvent(
          job,
          "warning",
          `场景「${item.sceneName}」位置图合成失败，该链首按普通参考图生成：${outcome.reason?.message || outcome.reason}`,
        );
        continue;
      }
      const result = outcome.value;
      if (!result || result.skipped || !result.image) continue;
      if (manualConfirm) {
        this.attachChainGateDecision(
          job,
          item.sceneName,
          this.awaitPositionConfirm(job, {
            image: result.image,
            passed: result.passed,
            verify: result.verify,
            sceneName: item.sceneName,
            attempts: result.attempts,
          }),
          anchorPositionImage,
        );
        continue;
      }
      if (result.passed) {
        anchorPositionImage(item.sceneName, result.image);
      } else {
        this.addEvent(
          job,
          "warning",
          `场景「${item.sceneName}」位置图经 ${result.attempts} 次合成仍未通过校验，已入库供人工查看，但不作为该链首定场参考`,
        );
      }
    }
  }

  // 单个场景链首位置图合成（布局描述已完成）：绑定参考图 → 画标注底图 → H3/双轨合成 → 入库。
  // 可指定视频节点（videoNodeUrl）实现多机并行；nodeTag 用于事件日志区分渲染节点。
  async synthesizeChainPositionImage(job, item, { videoNodeUrl = null, nodeTag = "", visionReady }) {
    const { segment, sceneName, labelBase, declaredCharacters, characterImages, sceneImage, described, blockingLayout, positionText } = item;
    const boundRefs = declaredCharacters
      .map((name) => {
        const image = pickCharacterImage(
          characterImages,
          name,
          `${segment.storyText || ""} ${segment.globalNotes || ""}`,
        );
        return image ? { image, name } : null;
      })
      .filter(Boolean);
    for (const name of declaredCharacters) {
      if (boundRefs.some((entry) => entry.name === name)) continue;
      const label = String(described.roleBindings?.[name] || "").trim();
      if (!label) continue;
      const image =
        characterImages.find((entry) => String(entry.label || "").trim() === label) ||
        characterImages.find((entry) => entry.label && (entry.label.includes(label) || label.includes(entry.label)));
      if (image && !boundRefs.some((entry) => entry.id === image.id)) boundRefs.push({ image, name });
    }
    const placeable = Math.max(0, 5 - (sceneImage ? 1 : 0));
    if (boundRefs.length < Math.min(declaredCharacters.length, placeable)) {
      const missing = declaredCharacters.filter((name) => !boundRefs.some((entry) => entry.name === name));
      this.addEvent(
        job,
        "warning",
        `场景「${sceneName}」链首人物 ${missing.join("、")} 无法对应角色参考图，跳过位置图合成——宁缺毋滥`,
      );
      return { skipped: true };
    }
    const placedRefs = boundRefs.slice(0, placeable);
    let layoutBrief = String(described.layoutBrief || "").trim();
    if (!layoutBrief) layoutBrief = positionText || extractSpatialBrief(segment.storyText || segment.summary || "");
    const layoutChecks = Array.isArray(described.checks) ? described.checks.map(String) : [];
    let effectiveLayout = blockingLayout;
    let annotatedPath = null;
    let overlayPath = null;
    let fingerprint = null;
    if (sceneImage && effectiveLayout) {
      if (effectiveLayout.missing.length) {
        effectiveLayout = null;
      } else {
        try {
          fingerprint = blockingFingerprint(effectiveLayout, sceneImage.id);
          const tmpDir = await ensureTempDir(path.join(UPLOADS_DIR, "..", "tmp"));
          annotatedPath = tempAnnotatedPath(tmpDir, fingerprint);
          await renderAnnotatedBase({
            scenePath: path.join(UPLOADS_DIR, sceneImage.filename),
            layout: effectiveLayout,
            outputPath: annotatedPath,
            minimal: true,
          });
        } catch (error) {
          this.addEvent(job, "warning", `场景「${sceneName}」站位标注底图绘制失败，退回纯文字布局：${error.message}`);
          annotatedPath = null;
          effectiveLayout = null;
        }
      }
    }
    if (sceneImage && effectiveLayout) {
      // 3D白膜摆位图：图片编辑链路的输入底图（人偶→真人替换），2D标注底图退居展示/兜底。
      // 仅在链路会用到时渲染（imageEdit/compare）；draftFrame 单轨走 H3 文字坐标，不用白膜。
      const positionMode = job.settings?.generation?.positionMode || "draftFrame";
      if (positionMode === "imageEdit" || positionMode === "compare") {
        try {
          const tmpDir = await ensureTempDir(path.join(UPLOADS_DIR, "..", "tmp"));
          overlayPath = path.join(tmpDir, `block3d_${fingerprint || Date.now()}.png`);
          await renderBlockOverlayFile({
            layout: effectiveLayout,
            sceneImagePath: path.join(UPLOADS_DIR, sceneImage.filename),
            outputPath: overlayPath,
          });
          this.addEvent(job, "chain_position", `「${sceneName}」${nodeTag}3D白膜摆位图已生成，图片编辑链路按人偶位置摆人`);
        } catch (error) {
          this.addEvent(job, "warning", `场景「${sceneName}」3D白膜摆位图渲染失败，图片编辑链路退回2D标注底图：${error.message}`);
          overlayPath = null;
        }
      }
    }
    if (job.cancelled) return { skipped: true };
    const synthesis = await this.runPositionPipeline(job, {
      settings: job.settings,
      signal: job.controller?.signal,
      sceneName,
      annotatedPath,
      overlayPath,
      overlayLegend: overlayPath ? overlayColorLegend(effectiveLayout) : "",
      sceneImage,
      placedRefs,
      layoutBrief,
      layoutChecks,
      layout: effectiveLayout,
      visionReady,
      videoNodeUrl,
      onEvent: (message) => this.addEvent(job, "chain_position", `「${sceneName}」${nodeTag}${message}`),
    });
    const passed = synthesis.passed;
    let blockingAnnotatedImageId = null;
    if (annotatedPath) {
      try {
        const annotatedImage = await addImage({
          filePath: annotatedPath,
          originalName: `blocking_${Date.now()}.png`,
          label: `站位标注·${sceneName}`,
          kind: "blocking",
          extra: { note: "场景链首位置图的标注底图，仅供查看，不作为生成参考" },
        });
        blockingAnnotatedImageId = annotatedImage.id;
        job.images = [...(job.images || []), annotatedImage];
      } catch {
        // 标注底图入库失败不影响位置图。
      }
    }
    const image = await addImage({
      filePath: synthesis.imagePath,
      originalName: `position_${Date.now()}.png`,
      label: passed ? labelBase : `${labelBase}（校验未过）`,
      kind: "position",
      extra: effectiveLayout
        ? {
            blockingLayout: effectiveLayout,
            blockingFingerprint: fingerprint || blockingFingerprint(effectiveLayout, sceneImage?.id),
            blockingSceneImageId: sceneImage?.id || null,
            blockingRefLabels: placedRefs.map((entry) => `${entry.name}=${entry.image.label}`).join(";"),
            blockingAnnotatedImageId,
            blockingLayoutV: 2,
          }
        : null,
    });
    job.images = [...(job.images || []), image];
    return { image, passed, verify: synthesis.verify, attempts: synthesis.attempts };
  }

  buildOpeningFramePlan(job) {
    const segment = job.segments?.[0];
    if (!segment) return null;
    const imageList = job.images || [];
    const sceneImage = matchSceneImage(imageList, segment.scene);
    const characterImages = imageList.filter((image) => image.kind === "character");
    // 出场人物以角色简表 cast 为准过滤（与链首 resolveSegmentCharacters 同口径）：
    // 剧本直入的 characters 列表可能混入台词误判名（如整句台词），不过滤会导致位置图绑定失败而静默跳过
    const castNames = (job.cast || []).map((c) => String(c.name || "").trim()).filter(Boolean);
    const declaredCharacters = resolveSegmentCharacters(segment, castNames);
    const characterRefs = [];
    for (const name of declaredCharacters) {
      const image = pickCharacterImage(
        characterImages,
        name,
        `${segment.storyText || ""} ${segment.globalNotes || ""}`,
      );
      if (image && !characterRefs.some((item) => item.id === image.id)) {
        characterRefs.push({ image, name });
      }
    }
    const unmatchedNames = declaredCharacters.filter(
      (name) => !characterRefs.some((item) => item.name === name),
    );
    const images = [sceneImage, ...characterRefs.map((item) => item.image)].filter(Boolean);
    if (!images.length) return null;
    return { segment, sceneImage, characterImages, declaredCharacters, unmatchedNames, characterRefs, images };
  }

  async ensureOpeningFrame(job) {
    if (job.cancelled) return;
    const plan = this.buildOpeningFramePlan(job);
    if (!plan) {
      this.addEvent(job, "status", "没有可用参考图，跳过人物位置关系图合成");
      return;
    }
    const { segment, sceneImage, characterImages, declaredCharacters, unmatchedNames, characterRefs } = plan;
    const sceneName = String(segment.scene || sceneImage?.label || "").trim();
    const findExistingPosition = () =>
      (job.images || []).find((image) => {
        if (image.kind !== "position") return false;
        if (String(image.label || "").includes("校验未过")) return false;
        const label = String(image.label || "").toLowerCase();
        const scene = sceneName.toLowerCase();
        return (label && scene && label.includes(scene)) || (label && scene && scene.includes(label));
      });
    const legacyExisting = findExistingPosition();
    const manualConfirm = job.settings?.generation?.positionManualConfirm !== false;
    // 图片记忆与 TRELLIS 3D 白膜建模互斥：开启图片记忆时跳过白膜链（场景重建＋人物模型＋确认门），
    // 开场位置图仍按 LLM 语义布局经 H3 合成，站位由全景人物关系记忆图在段间传递锚定。
    const relationAnchorEnabled = job.settings?.generation?.relationAnchor === true;
    // 日志前缀按模式区分：图片记忆走【布局】（无 3D 白膜），否则【白膜】，避免误导
    const wmTag = relationAnchorEnabled ? "【布局】" : "【白膜】";
    if (legacyExisting && !legacyExisting.blockingFingerprint) {
      if (legacyExisting.humanConfirmed || !manualConfirm) {
        await this.refreshPositionLayoutFromImage(job, legacyExisting, {
          sceneImage,
          declaredCharacters,
          characterImages,
          segment,
          eventKind: "opening_frame",
        });
        job.positionAnchorImage = legacyExisting;
        this.addEvent(
          job,
          "opening_frame",
          `检测到已有位置关系图「${legacyExisting.label}」（旧版无布局指纹），直接复用（如需重新合成，请在参考图面板删除该图后重跑）`,
        );
        return;
      }
      this.attachOpeningGateDecision(
        job,
        this.awaitPositionConfirm(job, {
          image: legacyExisting,
          passed: !String(legacyExisting.label || "").includes("校验未过"),
          verify: { issues: String(legacyExisting.label || "").includes("校验未过") ? "该图此前自动校验未通过" : "" },
          sceneName,
          attempts: 1,
          opening: true,
        }),
      );
      return;
    }
    if (declaredCharacters.length && !characterImages.length) {
      throw new Error(
        `开场人物（${declaredCharacters.join("、")}）没有可用角色参考图，任务停止——无人位置图无法锚定站位，缺人直接生成会漏摆人物。请在参考图面板补齐角色参考图后重跑；若人物名是剧本误判（如整句台词被当成人名），请先修正分段人物列表`,
      );
    }
    // 早期复用（在调 LLM 重新描述之前）：人工确认过的位置图直接用；未确认但布局与场景底图未变的图先视觉校验，通过即自动采用
    const visionReady = Boolean(job.settings?.llm?.visionEnabled);
    const priorPosition =
      (job.images || [])
        .filter((image) => {
          if (image.kind !== "position") return false;
          const label = String(image.label || "").replace(/（校验未过）$/, "").trim().toLowerCase();
          const scene = `位置关系·${sceneName}`.toLowerCase();
          return label && (label === scene || label.includes(scene) || scene.includes(label));
        })
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
    if (priorPosition && priorPosition.humanConfirmed) {
      await this.refreshPositionLayoutFromImage(job, priorPosition, {
        sceneImage,
        declaredCharacters,
        characterImages,
        segment,
        eventKind: "opening_frame",
      });
      job.positionAnchorImage = priorPosition;
      this.addEvent(
        job,
        "opening_frame",
        `位置关系图「${priorPosition.label}」人工已确认过，直接复用（不再重复确认或重新合成；如需重做请在参考图面板删除或编辑布局）`,
      );
      return;
    }
    if (
      priorPosition &&
      priorPosition.blockingLayout &&
      priorPosition.blockingLayoutV === 2 &&
      sceneImage &&
      priorPosition.blockingSceneImageId === sceneImage.id &&
      !String(priorPosition.label || "").includes("校验未过")
    ) {
      const storedNames = (priorPosition.blockingLayout.characters || []).map((c) => String(c.name || "").trim());
      const sameCast =
        storedNames.length === declaredCharacters.length &&
        declaredCharacters.every((name) => storedNames.includes(name));
      const storedFp = blockingFingerprint(priorPosition.blockingLayout, sceneImage.id);
      if (sameCast && storedFp && storedFp === priorPosition.blockingFingerprint) {
        let verify = null;
        let unverified = false;
        if (visionReady) {
          try {
            verify = await verifyPositionImage({
              settings: job.settings,
              signal: job.controller?.signal,
              imagePath: path.join(UPLOADS_DIR, priorPosition.filename),
              layoutBrief: layoutToText(priorPosition.blockingLayout),
              layoutChecks: [],
              layout: priorPosition.blockingLayout,
              sceneImage,
              placedRefs: characterRefs,
              characters: declaredCharacters,
            });
          } catch (error) {
            verify = null;
            unverified = true;
            this.addEvent(
              job,
              "warning",
              `已有位置图视觉校验服务异常（${error.message}），按未经校验复用`,
            );
          }
        }
        if (!visionReady || !verify || verify.ok || unverified) {
          job.positionAnchorImage = priorPosition;
          this.addEvent(
            job,
            "opening_frame",
            `已有位置图「${priorPosition.label}」布局未变化${visionReady ? (unverified ? "（未经校验）" : "、视觉校验通过") : ""}，直接复用`,
          );
          return;
        }
        this.addEvent(
          job,
          "opening_frame",
          `已有位置图视觉校验未过（${String(verify.issues || "").slice(0, 120)}），删除后重新合成`,
        );
        try {
          await removeImage(priorPosition.id);
          job.images = (job.images || []).filter((image) => image.id !== priorPosition.id);
        } catch {
          // 删除失败时后续 LLM 路径仍会按最新图处理。
        }
      }
    }
    const positionText = (Array.isArray(segment.characterPositions) ? segment.characterPositions : [])
      .map((item) => {
        const parts = [item.position, item.state].filter(Boolean);
        return parts.length ? `${item.name}：${parts.join("，")}` : "";
      })
      .filter(Boolean)
      .join("；");
    const characterImageLabels = characterImages
      .map((image) => String(image.label || "").trim())
      .filter(Boolean);
    this.addEvent(
      job,
      "opening_frame",
      `${wmTag}第一段没有起始帧，先由 LLM 整理开场人物位置关系，再合成定场参考图（场景：${sceneImage ? sceneImage.label : "按人物参考图生成"}；人物：${declaredCharacters.length ? declaredCharacters.join("、") : "无"}${unmatchedNames.length ? `；其中 ${unmatchedNames.join("、")} 未直接匹配参考图，由 LLM 绑定（可用标签：${characterImageLabels.join("、")}）` : ""}）`,
    );

    let layoutBrief = "";
    let layoutChecks = [];
    let roleBindings = {};
    let blockingLayout = null;
    try {
      const described = await describeOpeningLayout({
        settings: job.settings,
        notes: job.notes,
        signal: job.controller?.signal,
        segment,
        sceneName,
        declaredCharacters,
        characterImageLabels,
        positionText,
        sceneImagePath: sceneImage ? path.join(UPLOADS_DIR, sceneImage.filename) : null,
      });
      layoutBrief = String(described.layoutBrief || "").trim();
      layoutChecks = Array.isArray(described.checks) ? described.checks.map(String) : [];
      roleBindings =
        described.roleBindings && typeof described.roleBindings === "object" ? described.roleBindings : {};
      blockingLayout = constrainDoorLayout(
        normalizeBlockingLayout(described.layout, declaredCharacters, {
          screenFirst: Boolean(described.screenSourced),
        }),
      );
      if (blockingLayout?.doorConstrained?.length) {
        this.addEvent(
          job,
          "opening_frame",
          `开场门内人物坐标几何约束：${blockingLayout.doorConstrained.join("、")}（门洞矩形内偏深处侧）`,
        );
      }
      this.addEvent(
        job,
        "opening_frame",
        `${wmTag}开场布局${described.screenSourced ? "由视觉模型从场景底图读出，标记锚定图中实物位置" : "按原文文本整理（视觉链路未启用或调用失败）"}`,
      );
      if (described.fittedCam) {
        this.addEvent(
          job,
          "opening_frame",
          `${wmTag}场景相机已按门洞实测拟合（俯角${described.fittedCam.pitchDeg}°·视场${described.fittedCam.fovDeg}°·机位高${described.fittedCam.pos[1].toFixed(1)}m）——${relationAnchorEnabled ? "位置参考图" : "3D 白膜“场景机位”视图"}与底图透视逐点对齐`,
        );
      }
    } catch (error) {
      this.addEvent(
        job,
        "warning",
        `${wmTag}LLM 位置关系描述失败（${String(error.message || "").slice(0, 300)}）——绝不盲渲染 H3，改用默认站位${relationAnchorEnabled ? "布局" : "白膜"}交人工摆放确认`,
      );
      // 铁律：布局 LLM 挂了也必须先过白膜确认门再进 H3（用户要求"摆放人物位置至少先弹一次
      // 确认/微调窗口"）。默认站位只求结构合法（人物齐、画面中景散开），真摆位由用户在
      // 3D 确认卡里拖拽完成——宁可人工摆，不可跳过确认盲烧 4 分钟一版的 H3。
      if (!blockingLayout && declaredCharacters.length && sceneImage) {
        const fallbackRaw = {
          characters: declaredCharacters.slice(0, 6).map((name, index, arr) => ({
            name,
            x: Math.round(30 + (40 * (index + 0.5)) / arr.length),
            y: 62,
            pose: "standing",
            rotation: 0,
          })),
        };
        blockingLayout = constrainDoorLayout(
          normalizeBlockingLayout(fallbackRaw, declaredCharacters, { screenFirst: true }),
        );
        this.addEvent(
          job,
          "opening_frame",
          relationAnchorEnabled
            ? `【布局】已按默认站位生成布局（${declaredCharacters.join("、")} 居中散开）——图片记忆模式跳过 3D 白膜确认，直接进入 H3 抽帧合成位置图`
            : `【白膜】已按默认站位生成白膜（${declaredCharacters.join("、")} 居中散开）——请在白膜确认窗内人工摆放/调朝向，确认后才开始 H3 抽帧`,
        );
      }
    }
    // 开场白膜＝视觉 LLM 从场景底图读出的语义锚点（与链条场景同管线），
    // 后接白膜确认门 → H3 抽帧；不注入 img2scene 切块锚点（AI 场景图上深度切块不可用）。
    const fingerprintedExisting = findExistingPosition();
    if (fingerprintedExisting && blockingLayout && sceneImage) {
      const currentFingerprint = blockingFingerprint(blockingLayout, sceneImage.id);
      if (currentFingerprint && currentFingerprint === fingerprintedExisting.blockingFingerprint) {
        if (fingerprintedExisting.humanConfirmed || !manualConfirm) {
          job.positionAnchorImage = fingerprintedExisting;
          this.addEvent(
            job,
            "opening_frame",
            `布局指纹一致（${currentFingerprint}），人物站位未变化，直接复用已确认的位置关系图「${fingerprintedExisting.label}」`,
          );
          return;
        }
        if (!String(fingerprintedExisting.label || "").includes("校验未过")) {
          this.attachOpeningGateDecision(
            job,
            this.awaitPositionConfirm(job, {
              image: fingerprintedExisting,
              passed: true,
              verify: { issues: "" },
              sceneName,
              attempts: 1,
              opening: true,
            }),
          );
          return;
        }
        try {
          await removeImage(fingerprintedExisting.id);
          job.images = (job.images || []).filter((image) => image.id !== fingerprintedExisting.id);
          this.addEvent(
            job,
            "opening_frame",
            `上一张位置图自动校验未过（含标记残留/人物位置问题），已删除并按新版标注管线重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `校验未过的旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      }
      if (currentFingerprint && fingerprintedExisting.blockingFingerprint) {
        try {
          await removeImage(fingerprintedExisting.id);
          job.images = (job.images || []).filter((image) => image.id !== fingerprintedExisting.id);
          this.addEvent(
            job,
            "opening_frame",
            `人物位置关系已变化（指纹 ${fingerprintedExisting.blockingFingerprint} → ${currentFingerprint}），旧位置图已删除，重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      }
    }
    const boundRefs = [...characterRefs];
    for (const name of unmatchedNames) {
      const label = String(roleBindings[name] || "").trim();
      if (!label) continue;
      const image =
        characterImages.find((item) => String(item.label || "").trim() === label) ||
        characterImages.find(
          (item) =>
            item.label &&
            (item.label.includes(label) || label.includes(item.label)),
        );
      if (image && !boundRefs.some((item) => item.id === image.id)) {
        boundRefs.push({ image, name });
      }
    }
    const placeable = Math.max(0, 5 - (sceneImage ? 1 : 0));
    const required = Math.min(declaredCharacters.length, placeable);
    if (declaredCharacters.length && boundRefs.length < required) {
      const missing = declaredCharacters.filter((name) => !boundRefs.some((item) => item.name === name));
      this.addEvent(
        job,
        "warning",
        `开场人物 ${missing.join("、")} 无法对应到任何角色参考图（可用标签：${characterImageLabels.join("、") || "无"}），跳过位置图合成——缺人的位置图会让第一段漏摆人物，宁缺毋滥`,
      );
      return;
    }
    const placedRefs = boundRefs.slice(0, placeable);
    if (unmatchedNames.length) {
      this.addEvent(
        job,
        "opening_frame",
        `人物-参考图绑定：${boundRefs.map((item) => `${item.name}＝${item.image.label}`).join("；")}`,
      );
    }
    if (!layoutBrief) {
      layoutBrief = positionText || extractSpatialBrief(segment.storyText || segment.summary || "");
    }
    if (layoutBrief) {
      this.addEvent(
        job,
        "opening_frame",
        `${wmTag}LLM 位置关系描述：${layoutBrief.slice(0, 500)}`,
      );
    }
    // 白膜确认门：开场在 H3 抽帧前先暂停，让用户确认/微调白膜站位（与位置图确认门独立）。
    // 布局＝TRELLIS 重建白膜 GLB＋视觉 LLM 人物站位（生成失败＝硬错误中止，不降级）。
    // 布局缺人物（missing）时会回落纯文字合成，不挂白膜门，避免白确认后被弃用。
    // 图片记忆模式：跳过白膜确认门（relationAnchor 与 3D 白膜互斥），直接进 H3 抽帧。
    if (!relationAnchorEnabled && blockingLayout && !blockingLayout.missing?.length) {
      let wmGate = this.whiteMembraneGatePromise(job, sceneName);
      if (!wmGate) {
        const whiteMembrane = await this.generateSceneWhiteMembrane(job, sceneName, sceneImage);
        const characterModels = await this.generateCharacterWhiteMembranes(job, sceneName, boundRefs);
        blockingLayout = { ...blockingLayout, whiteMembrane };
        wmGate = this.awaitWhiteMembraneConfirm(job, {
          sceneName,
          blockingLayout,
          whiteMembrane,
          sceneImage,
          characterModels,
        });
      }
      const decision = await wmGate;
      if (job.cancelled || decision?.action === "cancelled") return;
      if (decision?.action === "confirm" && decision?.layout) {
        blockingLayout = decision.layout;
      }
    }

    let annotatedPath = null;
    let overlayPath = null;
    let fingerprint = null;
    if (sceneImage && blockingLayout) {
      if (blockingLayout.missing.length) {
        this.addEvent(
          job,
          "warning",
          `结构化布局缺少人物 ${blockingLayout.missing.join("、")}，本版退回纯文字布局（不画标注底图）`,
        );
        blockingLayout = null;
      } else {
        try {
          fingerprint = blockingFingerprint(blockingLayout, sceneImage.id);
          const tmpDir = await ensureTempDir(path.join(UPLOADS_DIR, "..", "tmp"));
          annotatedPath = tempAnnotatedPath(tmpDir, fingerprint);
          await renderAnnotatedBase({
            scenePath: path.join(UPLOADS_DIR, sceneImage.filename),
            layout: blockingLayout,
            outputPath: annotatedPath,
            minimal: true,
          });
          this.addEvent(
            job,
            "opening_frame",
            `${wmTag}已按结构化布局在场景底图上绘制站位标记（${blockingLayout.characters.map((item) => `${item.name}@${item.x}%,${item.y}%`).join("、")}），标记仅为合成指示，成品不得残留`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `站位标注底图绘制失败，退回纯文字布局：${error.message}`);
          annotatedPath = null;
          blockingLayout = null;
        }
      }
    }
    if (sceneImage && blockingLayout) {
      // 3D白膜摆位图：图片编辑链路的输入底图（人偶→真人替换），2D标注底图退居展示/兜底。
      // 仅在链路会用到时渲染（imageEdit/compare）；draftFrame 单轨走 H3 文字坐标，不用白膜。
      const positionMode = job.settings?.generation?.positionMode || "draftFrame";
      if (positionMode === "imageEdit" || positionMode === "compare") {
        try {
          const tmpDir = await ensureTempDir(path.join(UPLOADS_DIR, "..", "tmp"));
          overlayPath = path.join(tmpDir, `block3d_${fingerprint || Date.now()}.png`);
          await renderBlockOverlayFile({
            layout: blockingLayout,
            sceneImagePath: path.join(UPLOADS_DIR, sceneImage.filename),
            outputPath: overlayPath,
          });
          this.addEvent(job, "opening_frame", "3D白膜摆位图已生成，图片编辑链路按人偶位置摆人");
        } catch (error) {
          this.addEvent(job, "warning", `3D白膜摆位图渲染失败，图片编辑链路退回2D标注底图：${error.message}`);
          overlayPath = null;
        }
      }
    }

    if (!visionReady) {
      this.addEvent(
        job,
        "opening_frame",
        "未开启「视觉辅助生成提示词」，位置图合成后将跳过自动校验（主模型为多模态或已配置视觉模型时，开启该开关即可启用校验）",
      );
    }

    try {
      if (job.cancelled) return;
      const synthesis = await this.runPositionPipeline(job, {
        settings: job.settings,
        signal: job.controller?.signal,
        sceneName,
        annotatedPath,
        overlayPath,
        overlayLegend: overlayPath ? overlayColorLegend(blockingLayout) : "",
        sceneImage,
        placedRefs,
        layoutBrief,
        layoutChecks,
        layout: blockingLayout,
        visionReady,
        onEvent: (message) => this.addEvent(job, "opening_frame", message),
      });

      const passed = synthesis.passed;
      const labelBase = sceneName ? `位置关系·${sceneName}` : "位置关系·开场";
      let blockingAnnotatedImageId = null;
      if (annotatedPath) {
        try {
          const annotatedImage = await addImage({
            filePath: annotatedPath,
            originalName: `blocking_${Date.now()}.png`,
            label: sceneName ? `站位标注·${sceneName}` : "站位标注·开场",
            kind: "blocking",
            extra: { note: "合成位置图的标注底图：人物站位/朝向标记画在场景底图上，仅供查看，不作为生成参考" },
          });
          blockingAnnotatedImageId = annotatedImage.id;
          job.images = [...(job.images || []), annotatedImage];
        } catch (annotatedError) {
          this.addEvent(job, "warning", `站位标注底图入库失败（不影响位置图）：${annotatedError.message}`);
        }
      }
      const image = await addImage({
        filePath: synthesis.imagePath,
        originalName: `position_${Date.now()}.png`,
        label: passed
          ? synthesis.verify?.unverified
            ? `${labelBase}（未经校验）`
            : labelBase
          : `${labelBase}（校验未过）`,
        kind: "position",
        extra: blockingLayout
          ? {
              blockingLayout,
              blockingFingerprint: fingerprint || blockingFingerprint(blockingLayout, sceneImage?.id),
              blockingSceneImageId: sceneImage?.id || null,
              blockingRefLabels: placedRefs.map((item) => `${item.name}=${item.image.label}`).join(";"),
              blockingAnnotatedImageId,
              blockingLayoutV: 2,
            }
          : blockingAnnotatedImageId
            ? { blockingAnnotatedImageId }
            : null,
      });
      job.images = [...(job.images || []), image];
      if (manualConfirm) {
        this.attachOpeningGateDecision(
          job,
          this.awaitPositionConfirm(job, {
            image,
            passed,
            verify: synthesis.verify,
            sceneName,
            attempts: synthesis.attempts,
            opening: true,
          }),
        );
        return;
      }
      if (passed) {
        job.positionAnchorImage = image;
        const verifiedNote = !visionReady
          ? "完成（未校验）"
          : synthesis.verify?.unverified
            ? "完成（校验服务不可用，未经校验）"
            : "并校验通过";
        this.addEvent(
          job,
          "opening_frame",
          `人物位置关系图「${image.label}」合成${verifiedNote}，已加入参考图面板，将作为第一段的参考图传入`,
          { image },
        );
      } else {
        this.addEvent(
          job,
          "warning",
          `位置图经 ${synthesis.attempts} 次合成仍未通过校验（${String(synthesis.verify.issues || "").slice(0, 200)}），已加入参考图面板供人工查看，但不作为第一段位置参考——第一段将按普通参考图生成`,
          { image },
        );
      }
    } catch (error) {
      this.addEvent(
        job,
        "warning",
        `人物位置关系图合成失败，第一段将按普通参考图生成：${error.message}`,
      );
    }
  }

  async segmentStory(job) {
    const extracted = extractGlobalNotes(job.story);
    job.notes = job.notes || extracted.notes;
    job.story = extracted.cleanStory;
    const units = splitUnits(job.story);
    if (!units.length) throw new Error("故事内容为空，无法分段");
    if (job.options.engine === "demo") {
      return demoSegmentStoryWithDelay(job.story, job.options.defaultDuration).map((segment) => ({
        ...segment,
        globalNotes: job.notes,
      }));
    }

    const isScreenplay = job.options.inputMode === "screenplay" || detectScreenplay(job.story);
    if (isScreenplay) {
      if (job.options.inputMode !== "screenplay") {
        this.addEvent?.(
          job,
          "screenplay",
          "检测到分镜剧本格式（片段/镜头/画面小节），已自动按「剧本直入」解析：尊重输入片段边界，台词按剧本直接归属",
        );
      }
      const parsed = parseScreenplay(job.story, { duration: job.options.defaultDuration });
      if (!parsed.segments.length) throw new Error("剧本解析失败：没有可用的场景内容");
      for (const segment of parsed.segments) segment.globalNotes = job.notes;
      job.cast = (parsed.cast || []).map((character) => ({
        name: character.name,
        gender: character.gender || "",
        age: character.age || "",
        appearance: character.appearance || "",
        voiceOnly: Boolean(character.voiceOnly),
      }));
      const visualCast = (parsed.cast || []).filter((character) => !character.voiceOnly);
      if (parsed.warnings.length) {
        this.addEvent?.(job, "screenplay", `剧本导入提示：${parsed.warnings.join("；")}`);
      }
      this.addEvent?.(
        job,
        "screenplay",
        `剧本解析完成：${parsed.scenes.length} 个场景 → ${parsed.segments.length} 个分段（台词 ${parsed.segments.reduce((sum, s) => sum + (s.dialogueDetails?.length || 0), 0)} 句已按剧本说话人直接归属；角色 ${visualCast.length} 名${(parsed.cast || []).some((c) => c.voiceOnly) ? "，画外音角色不计形象" : ""}）`,
      );
      // 剧本分段没有小说单元区间，跳过 repairSegmentCoverage（它会按小说原文重切并覆写台词）
      const enriched = await this.enrichSegments({
        segments: parsed.segments,
        story: job.story,
        globalNotes: job.notes,
        images: job.images,
        settings: job.settings,
        duration: job.options.defaultDuration,
        onProgress: (index, total) => {
          if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
          this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
        },
      });
      // 回写剧本权威字段：enrich 的 LLM 输出不得覆盖用户剧本里的站位/生图提示/台词/时间轴
      return enriched.map((segment, order) => {
        const source = parsed.segments[order];
        if (!source) return segment;
        const voiceOnlyHere = (name) => {
          const clean = String(name || "").trim();
          if (!clean) return false;
          if ((source.characterPositions || []).some((p) => String(p?.name || "").trim() === clean)) return false;
          const lines = (source.dialogueDetails || []).filter(
            (line) => line && String(line.speaker || "").trim() === clean,
          );
          return lines.length > 0 && lines.every((line) => line.voiceover === true || line.mode === "off");
        };
        const mergedPrompts = [...(segment.imagePrompts || [])].filter(
          (prompt) => !(prompt.type === "character" && voiceOnlyHere(prompt.name)),
        );
        for (const item of source.imagePrompts || []) {
          const existing = mergedPrompts.findIndex(
            (prompt) => prompt.type === item.type && prompt.name === item.name,
          );
          if (existing >= 0) mergedPrompts[existing] = item;
          else mergedPrompts.push(item);
        }
        const shotsUsable =
          Array.isArray(segment.shots) &&
          segment.shots.some((shot) => String(shot.cameraDesc || "").trim() || String(shot.action || "").trim() || String(shot.dialogue || "").trim());
        return {
          ...segment,
          scene: source.scene,
          newScene: source.newScene,
          sceneStyle: source.sceneStyle,
          durationSeconds: source.durationSeconds,
          startTime: source.startTime,
          endTime: source.endTime,
          characterPositions: source.characterPositions.length
            ? source.characterPositions
            : segment.characterPositions,
          characters: [...new Set([...(source.characters || []), ...(segment.characters || [])])],
          imagePrompts: mergedPrompts,
          shots: shotsUsable ? segment.shots : source.screenplayShots || segment.shots,
          dialogueDetails: source.dialogueDetails.length ? source.dialogueDetails : segment.dialogueDetails,
          dialogueLines: source.dialogueDetails.length ? source.dialogueLines : segment.dialogueLines,
          dialogueManual: source.dialogueManual,
        };
      });
    }

    const duration = job.options.defaultDuration;
    const imageList = job.images;
    const directorMode = /场景|机位|镜头|分镜/.test(job.story);
    const visionImages = imageList
      .slice(0, 4)
      .map((image) => path.join(UPLOADS_DIR, image.filename));
    const chunks = chunkUnits(units, 2500, 4);
    const allSegments = [];
    let globalOffset = 0;
    let previousSummary = "";

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      if (job.cancelled) break;
      const chunk = chunks[chunkIndex];
      const chunkBase = globalOffset + 1;
      if (job.progress) {
        job.progress.detail = `分段批 ${chunkIndex + 1}/${chunks.length}（第 ${chunkBase} 句起，已识别 ${allSegments.length} 段）…`;
      }
      this.addEvent?.(
        job,
        "segmenting_progress",
        `分段批 ${chunkIndex + 1}/${chunks.length}（第 ${chunkBase} 句起，已识别 ${allSegments.length} 段）…`,
      );
      const system = await basicSegmentationSystem(duration);
      const user = basicSegmentationUser({
        units: chunk,
        duration,
        imageList,
        chunkIndex: chunkIndex + 1,
        chunkTotal: chunks.length,
        previousSummary,
        directorMode,
        globalNotes: job.notes,
      });
      const parsed = await chatJson({
        system,
        user,
        settings: job.settings,
        images: visionImages,
        signal: job.controller?.signal,
      });
      if (job.cancelled) break;
      let segments = Array.isArray(parsed.segments) ? parsed.segments : [];
      if (!segments.length) {
        segments = [
          {
            title: `片段 ${allSegments.length + 1}`,
            startUnit: 1,
            endUnit: chunk.length,
            summary: chunk.join("").slice(0, 60),
            mode: "文戏",
            durationSeconds: duration,
          },
        ];
      }
      for (const raw of segments) {
        const startUnit = clamp(Number(raw.startUnit || 1) + globalOffset, chunkBase, units.length);
        const endUnit = clamp(Number(raw.endUnit || startUnit) + globalOffset, startUnit, units.length);
        const storyText = extractUnits(units, startUnit, endUnit);
        const primaryCamera = String(
          raw.primaryCamera || raw.camera || raw.shots?.[0]?.camera || "主视角",
        );
        const startTime = String(raw.startTime || "00:00");
        const endTime = String(raw.endTime || "");
        allSegments.push({
          id: `seg_${allSegments.length + 1}`,
          title: raw.title || `片段 ${allSegments.length + 1}`,
          summary: raw.summary || storyText.slice(0, 60),
          mode: ["文戏", "武戏", "九宫格"].includes(raw.mode) ? raw.mode : "文戏",
          // 时长以用户设置为准：LLM 只负责切内容边界，不允许它自行输出时长（否则会覆盖设置里的 defaultDuration）
          durationSeconds: duration,
          scene: String(raw.scene || ""),
          newScene:
            allSegments.length === 0 ||
            raw.newScene === true ||
            Boolean(raw.timeSkip),
          sceneDurationSeconds: Number(raw.sceneDurationSeconds) || null,
          primaryCamera,
          camera: primaryCamera,
          cameraDesc: String(raw.cameraDesc || raw.shots?.[0]?.cameraDesc || ""),
          contentType: ["台词", "动作", "台词+动作", "混合"].includes(raw.contentType)
            ? raw.contentType
            : "动作",
          tailFramePrediction: String(raw.tailFramePrediction || ""),
          startTime,
          endTime,
          shots: normalizeShots(raw.shots, primaryCamera, startTime, endTime, duration),
          characterPositions: normalizeCharacterPositions(raw.characterPositions),
          endingPositions: normalizeCharacterPositions(raw.endingPositions),
          stateChanges: normalizeStateChanges(raw.stateChanges),
          nextStateSummary: String(raw.nextStateSummary || ""),
          timeSkip: raw.timeSkip && typeof raw.timeSkip === "object"
            ? {
                kind: String(raw.timeSkip.kind || "fast-forward"),
                durationText: String(raw.timeSkip.durationText || ""),
                note: String(raw.timeSkip.note || ""),
              }
            : null,
          startUnit,
          endUnit,
          characters: Array.isArray(raw.characters) ? raw.characters : [],
          imageIds: Array.isArray(raw.imageIds) ? raw.imageIds : [],
          imageUsage: raw.imageUsage || {},
          imagePrompts: normalizeImagePrompts(raw.imagePrompts, { storyText }, raw.mode),
          needsLastFrame: raw.needsLastFrame !== false,
          globalNotes: job.notes,
          storyText,
          ...dialogueFieldsFor(storyText, collectCastNames(allSegments)),
        });
      }
      previousSummary = allSegments.at(-1)?.summary || "";
      globalOffset += chunk.length - (chunkIndex > 0 ? 4 : 0);
    }
    if (job.options.engine !== "demo") {
      const repaired = this.repairSegmentCoverage(allSegments, job.story);
      // 过碎片段合并：相邻同场景且内容远低于容量的片段并成一个，减少总段数（剧本模式保留用户结构，不合并）
      const { segments: mergedSegments, merged, messages } = mergeTinySegments(repaired, job.story);
      if (merged) {
        this.addEvent?.(
          job,
          "segmenting_progress",
          `过碎片段合并 ${merged} 组（相邻同场景且内容远低于容量），段数 ${repaired.length} → ${mergedSegments.length}`,
        );
        for (const message of messages) this.addEvent?.(job, "segmenting_progress", message);
      }
      return this.enrichSegments({
        segments: mergedSegments,
        story: job.story,
        globalNotes: job.notes,
        images: job.images,
        settings: job.settings,
        duration: job.options.defaultDuration,
        onProgress: (index, total) => {
          if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
          this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
        },
      });
    }
    return allSegments;
  }

  repairSegmentCoverage(segments, story) {
    const units = splitUnits(story);
    if (!units.length) return segments;
    const castNames = collectCastNames(segments);
    const sorted = [...segments].sort(
      (a, b) => Number(a.startUnit || 1) - Number(b.startUnit || 1),
    );
    const fixed = [];
    let expectedStart = 1;
    let fillIndex = 0;
    for (const segment of sorted) {
      let start = Math.max(1, Number(segment.startUnit) || expectedStart);
      if (start < expectedStart) {
        // 与上一段重叠（分块重叠区的剧情被重复识别成段）：截断到 expectedStart，避免同一段原文被切进两段
        start = expectedStart;
      }
      if (start > units.length) continue; // 完全被上一段覆盖，直接丢弃
      if (start > expectedStart) {
        const gapSize = start - expectedStart;
        if (gapSize <= 4 && fixed.length) {
          const previous = fixed.pop();
          const previousStory = extractUnits(units, previous.startUnit, start - 1);
          fixed.push({
            ...previous,
            endUnit: start - 1,
            storyText: previousStory,
            ...dialogueFieldsFor(previousStory, castNames),
            fitCheck: null,
            needsReenrich: true,
          });
        } else {
          fixed.push(
            this.makeFillSegment({
              start: expectedStart,
              end: start - 1,
              units,
              segment,
              fillIndex: fillIndex += 1,
              castNames,
            }),
          );
        }
      }
      const end = Math.min(units.length, Number(segment.endUnit) || start);
      if (end < start) continue; // 与上一段完全重叠，丢弃
      const trimmed = start !== Math.max(1, Number(segment.startUnit) || start);
      const storyText = extractUnits(units, start, end);
      fixed.push({
        ...segment,
        startUnit: start,
        endUnit: end,
        storyText,
        ...dialogueFieldsFor(storyText, castNames),
        fitCheck: null,
        needsReenrich: trimmed ? true : segment.needsReenrich,
      });
      expectedStart = end + 1;
    }
    if (expectedStart <= units.length) {
      fixed.push(
        this.makeFillSegment({
          start: expectedStart,
          end: units.length,
          units,
          segment: sorted[sorted.length - 1],
          fillIndex: fillIndex += 1,
          castNames,
        }),
      );
    }
    return fixed.sort(
      (a, b) => Number(a.startUnit || 1) - Number(b.startUnit || 1),
    );
  }

  makeFillSegment({ start, end, units, segment, fillIndex, castNames }) {
    const storyText = extractUnits(units, start, end);
    return {
      id: `seg_fill_${fillIndex}`,
      parentId: segment?.id,
      title: `补缺 ${start}—${end}`,
      scene: segment?.scene || "补缺",
      newScene: false,
      sceneDurationSeconds: segment?.sceneDurationSeconds || null,
      startTime: segment?.startTime || "",
      endTime: segment?.endTime || "",
      durationSeconds: segment?.durationSeconds || 10,
      mode: segment?.mode || "文戏",
      contentType: "动作",
      startUnit: start,
      endUnit: end,
      summary: "",
      characters: [],
      storyText,
      ...dialogueFieldsFor(storyText, castNames),
      shots: [],
      characterPositions: [],
      endingPositions: [],
      stateChanges: [],
      nextStateSummary: "",
      tailFramePrediction: "",
      timeSkip: null,
      imageIds: [],
      imageUsage: {},
      imagePrompts: [],
      needsLastFrame: true,
      globalNotes: segment?.globalNotes || "",
      fitCheck: null,
    };
  }

  async enrichSplitSegments(segments, job) {
    const missing = segments.filter(
      (segment) => {
        const freeCamera = isFreeCameraMode(segment.globalNotes || job.notes);
        return (
          (!freeCamera &&
            (!segment.shots?.length ||
              segment.shots.every(
                (shot) =>
                  !shot.cameraDesc &&
                  !shot.action &&
                  !shot.performance &&
                  !shot.dialogue,
              ))) ||
          segment.fitCheck == null ||
          !segment.tailFramePrediction
        );
      },
    );
    if (!missing.length) return segments;
    const enriched = await this.enrichSegments({
      segments: missing,
      story: job.story,
      globalNotes: job.notes,
      images: job.images,
      settings: job.settings,
      duration: job.options.defaultDuration,
      signal: job.controller.signal,
      checkContentFit: false,
    });
    const enrichedById = new Map(enriched.map((segment) => [segment.id, segment]));
    return segments.map((segment) => enrichedById.get(segment.id) || segment);
  }

  async attributeStandaloneSegments(segments, settings, { llm } = {}) {
    const target = (Array.isArray(segments) ? segments : []).filter(
      (segment) =>
        segment &&
        Array.isArray(segment.dialogueDetails) &&
        segment.dialogueDetails.length > 0 &&
        segment.dialogueManual !== true,
    );
    if (!target.length) {
      return { segments, summary: "没有需要校验的台词段（无台词或均已人工校准）" };
    }
    const pseudo = {
      segments: JSON.parse(JSON.stringify(segments)),
      settings: settings || { generation: { dialogueLLMAttribution: true } },
      events: [],
      listeners: new Set(),
      progress: {},
      updatedAt: new Date().toISOString(),
    };
    await this.attributeDialogues(pseudo, { ignoreCancelled: true, ...(llm ? { llm } : {}) });
    const summary =
      pseudo.events
        .filter((event) => event.type === "dialogue_attribution")
        .map((event) => event.message)
        .pop() || "台词归属校验完成";
    return { segments: pseudo.segments, summary };
  }

  async reattributeDialogues(id, { llm } = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    if (["running", "queued", "segmenting", "generating"].includes(job.status)) {
      throw new Error("任务运行中，请先取消任务再重新校验台词归属");
    }
    const castNames = collectCastNames(job.segments);
    let touched = 0;
    let reextracted = 0;
    for (const segment of job.segments || []) {
      if (segment.dialogueManual === true) continue;
      // 先按当前 storyText 重新跑正则提取，替换掉历史遗留的脏台词（幻觉句/叙述碎片/重复继承），再交给 LLM 归属
      const before = (segment.dialogueDetails || []).length;
      const fields = dialogueFieldsFor(segment.storyText || "", castNames);
      segment.dialogueDetails = fields.dialogueDetails;
      segment.dialogueLines = fields.dialogueLines;
      segment.dialogueLLMAttributed = false;
      if (fields.dialogueDetails.length || before) reextracted += 1;
      if (segment.dialogueDetails.length || before) touched += 1;
    }
    if (!touched) return { ok: true, attributed: 0, message: "没有需要校验的台词段" };
    this.addEvent(
      job,
      "dialogue_attribution",
      `重新校验：已按原文重提 ${reextracted} 个分段的台词（清除幻觉/叙述碎片/子段重复），开始 LLM 归属`,
    );
    await this.attributeDialogues(job, { ignoreCancelled: true, ...(llm ? { llm } : {}) });
    await this.persistJob?.(job);
    return {
      ok: true,
      attributed: (job.segments || []).filter((s) => s.dialogueLLMAttributed === true).length,
    };
  }

  async attributeDialogues(job, { signal, llm = chatJson, ignoreCancelled = false } = {}) {
    const segments = job.segments || [];
    const castNames = collectCastNames(segments);
    const normalizeForMatch = (text) =>
      String(text || "")
        .replace(/[“”「」『』"'“\s—…·，。！？；：、（）()\[\]]/g, "")
        .toLowerCase();
    const NARRATION_GARBAGE_RE =
      /^(?:一个|某个|那个|这|一声|有人|人影|声音)(?:声音|人|嗓音|低语|回答|应答|低响|突然说|突然响起|传来)?[。.!！？?]?$|^嘶[——]?[。.!！？?]?$|^哼[——]?[。.!！？?]?$|^啊[——]?[。.!！？?]?$/;
    const hasDialogueMarker = (text) =>
      /[“"「『]/.test(String(text || "")) || /<d>/.test(String(text || ""));
    const cleanedNoDialogue = [];
    let cleanedGarbage = 0;
    const candidates = segments
      .map((segment, order) => ({ segment, order }))
      .filter(
        ({ segment }) =>
          Array.isArray(segment.dialogueDetails) &&
          segment.dialogueManual !== true,
      )
      .filter(({ segment }) => {
        if (segment.dialogueManual === true) return false;
        if (!hasDialogueMarker(segment.storyText)) {
          // 原文没有任何引号对白——既不可能有正则台词，也不该有 LLM 台词；全部清空防幻觉（含历史脏数据）
          if (segment.dialogueDetails.length) {
            cleanedNoDialogue.push(segment.title || segment.id);
            segment.dialogueDetails = [];
            segment.dialogueLines = [];
          }
          segment.dialogueLLMAttributed = true;
          return false;
        }
        if (segment.dialogueLLMAttributed === true) return false;
        const before = segment.dialogueDetails.length;
        segment.dialogueDetails = segment.dialogueDetails.filter(
          (item) => !NARRATION_GARBAGE_RE.test(String(item.text || "").trim()),
        );
        cleanedGarbage += before - segment.dialogueDetails.length;
        segment.dialogueLines = segment.dialogueDetails.map((item) => formatDialogueLine(item));
        return segment.dialogueDetails.length > 0;
      });
    if (cleanedNoDialogue.length) {
      this.addEvent(
        job,
        "dialogue_attribution",
        `清除 ${cleanedNoDialogue.length} 个无对白分段的幻觉台词（原文不含任何引号对白）：${cleanedNoDialogue.slice(0, 5).map((t) => `「${t}」`).join("、")}${cleanedNoDialogue.length > 5 ? " 等" : ""}`,
      );
    }
    if (cleanedGarbage) {
      this.addEvent(job, "dialogue_attribution", `预过滤剔除叙述性伪台词 ${cleanedGarbage} 句（如「一个声音。」）`);
    }
    const pending = candidates;
    if (!pending.length) return;
    const BATCH_SIZE = 8;
    const voiceLabels = [];
    let attributedCount = 0;
    let droppedCount = 0;
    let hallucinationCount = 0;
    let voiceoverCount = 0;
    let innerCount = 0;
    let failedBatches = 0;
    this.addEvent(
      job,
      "dialogue_attribution",
      `台词归属 LLM 整体校验开始：${pending.length} 个分段含台词，人物名单 [${castNames.join("、") || "未提取"}]`,
    );
    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      if (signal?.aborted || (!ignoreCancelled && job.cancelled)) return;
      const batch = pending.slice(offset, offset + BATCH_SIZE);
      const system = [
        "你是小说改编流水线的台词归属校验员。输入是分段的小说原文和正则初步识别的台词列表，你要结合上下文输出每一段最终确认的台词归属。只输出 JSON。",
        "规则：",
        "1. speaker 优先使用「全片人物名单」中的角色名；名单只含真实出场人物，声音标签不算人物。正则识别出的名字可以确认或纠正（例如把动作尾巴误当成名字的改回正确角色）。",
        "2. 说话人刻意隐藏的神秘声音/电话/广播/记忆闪回，以及「没有实体」的存在（只有声音、AI、幻象、已死之人、脑内入侵者这类不占画面空间的说话者）：给它一个固定的描述性声音标签，如「神秘声音」「诈骗电话男声」「广播女声」「沈观澜的声音」。同一个未知声音在多段出现时必须使用完全相同的标签。",
        "3. 禁止用代词或脏短语当 speaker：他/她/它/祂/我/你/一个/那声音/某人/对方 都不行；实在无法判断且无固定声音线索时才留空字符串。",
        "4. mode 三分类（决定视频口型）：",
        "   - speech＝画面内角色开口说出（要口型动作）。",
        "   - inner＝心声/心理活动（原文「心里想」「心中默念」「暗想」等）：说话人在画面内但不出声，观众听见内心声音，嘴唇全程不动。",
        "   - off＝画外/无实体（电话另一端、广播、隔壁、未露面的隐藏者、只有声音的存在、回忆闪回的声音、信件朗读、旁白）：说话者不出现在画面里。",
        "   画面内角色说的一切——包括气音、压低声音、躲藏中低语、自言自语——都是 speech，声音大小与分类无关。若该段 characters 里列有此人，说明他在画面内：只允许 speech 或 inner，禁止 off。",
        "5. 引号里不是人说的话（落款签名、招牌、书名、编号）用 drop=true 剔除；纯叙述性短语（如「一个声音」「有人应了一声」）也不是台词，drop=true。喊人名字（如「沈观澜——」）是台词，不剔除。",
        "6. text 必须逐字来自 storyText 原文（去掉首尾引号），禁止改写、增删字、凭空编造。storyText 中不存在的内容绝对不允许出现在 lines 里。正则漏识别的台词必须补上（drop=false）；一句都不能漏。",
        "7. storyText 内没有任何引号对白时，lines 必须是空数组 []——宁可空，不可编。",
        '输出 JSON：{"voices":["本批新建或延续的声音标签"],"segments":[{"index":1,"lines":[{"text":"...","speaker":"...","mode":"speech|inner|off","drop":false}]}]}，segments[].index 对应输入分段列表的序号（从 1 开始）。',
      ].join("\n");
      const payload = batch.map(({ segment }, i) => ({
        index: i + 1,
        segmentIndex: segment.index,
        characters: Array.isArray(segment.characters) ? segment.characters : [],
        storyText: segment.storyText || "",
        regexLines: segment.dialogueDetails.map((item) => ({
          text: item.text,
          speaker: item.speaker || "",
          voiceover: Boolean(item.voiceover),
        })),
      }));
      const user = [
        `全片人物名单：${castNames.join("、") || "（未提取，请从原文判断并保持一致）"}`,
        voiceLabels.length ? `已确立的声音标签（延续使用，勿改名）：${voiceLabels.join("、")}` : "已确立的声音标签：（暂无）",
        "",
        "分段列表：",
        JSON.stringify(payload, null, 1),
        "",
        "只输出 JSON。",
      ].join("\n");
      let raw = null;
      try {
        raw = await llm({ system, user, settings: job.settings, images: [], signal });
      } catch (error) {
        failedBatches += 1;
        this.addEvent(
          job,
          "warning",
          `台词归属校验第 ${offset / BATCH_SIZE + 1} 批失败（保留正则识别结果）：${error.message}`,
        );
        continue;
      }
      const rawSegments = Array.isArray(raw?.segments) ? raw.segments : [];
      if (!rawSegments.length) {
        failedBatches += 1;
        this.addEvent(job, "warning", `台词归属校验第 ${offset / BATCH_SIZE + 1} 批返回为空（保留正则识别结果）`);
        continue;
      }
      for (const voice of Array.isArray(raw.voices) ? raw.voices : []) {
        const label = String(voice || "").trim();
        if (label && !voiceLabels.includes(label)) voiceLabels.push(label);
      }
      for (const entry of rawSegments) {
        const slot = batch[Number(entry.index) - 1];
        const lines = Array.isArray(entry.lines) ? entry.lines : null;
        if (!slot || !lines) continue;
        const storyNorm = normalizeForMatch(slot.segment.storyText || "");
        const kept = [];
        const seen = new Set();
        let droppedHere = 0;
        let hallucinatedHere = 0;
        for (const line of lines) {
          const text = String(line?.text || "").replace(/^[“"「『]|[”"」』]$/g, "").trim();
          if (!text || seen.has(text)) continue;
          seen.add(text);
          if (NARRATION_GARBAGE_RE.test(text)) {
            droppedHere += 1;
            droppedCount += 1;
            continue;
          }
          if (line.drop === true) {
            droppedHere += 1;
            droppedCount += 1;
            continue;
          }
          // 幻觉防护：台词正文必须逐字存在于该段原文，编造的一律丢弃
          if (!normalizeForMatch(text) || !storyNorm.includes(normalizeForMatch(text))) {
            hallucinatedHere += 1;
            continue;
          }
          const speaker = String(line.speaker || "").trim();
          const onScreen =
            speaker &&
            !isVoiceLabelName(speaker) &&
            (slot.segment.characters || []).some(
              (name) => String(name || "").trim() === speaker,
            );
          let mode = line.mode;
          if (mode !== "speech" && mode !== "inner" && mode !== "off") {
            mode = line.voiceover === true ? "off" : "speech";
          }
          if (isVoiceLabelName(speaker)) mode = "off";
          else if (onScreen && mode === "off") mode = "speech";
          const item = { text, speaker, mode, voiceover: mode !== "speech" };
          if (mode === "off") voiceoverCount += 1;
          if (mode === "inner") innerCount += 1;
          kept.push(item);
        }
        const originalTexts = slot.segment.dialogueDetails.map((item) => item.text);
        const llmCoversOriginal =
          kept.length > 0 ||
          originalTexts.every((text) => seen.has(text)) ||
          droppedHere > 0 ||
          hallucinatedHere > 0;
        if (!llmCoversOriginal) continue;
        slot.segment.dialogueDetails = kept;
        slot.segment.dialogueLines = kept.map((item) => formatDialogueLine(item));
        slot.segment.dialogueLLMAttributed = true;
        attributedCount += 1;
        hallucinationCount += hallucinatedHere;
      }
      job.progress.detail = `台词归属校验 ${Math.min(offset + BATCH_SIZE, pending.length)}/${pending.length} 段`;
      this.addEvent(
        job,
        "dialogue_attribution",
        `台词归属校验进度：${Math.min(offset + BATCH_SIZE, pending.length)}/${pending.length} 段`,
      );
    }
    this.addEvent(
      job,
      "dialogue_attribution",
      `台词归属 LLM 整体校验完成：${attributedCount} 段已归属${voiceLabels.length ? `，声音标签 [${voiceLabels.join("、")}]` : ""}${voiceoverCount ? `，画外音 ${voiceoverCount} 句` : ""}${innerCount ? `，心声 ${innerCount} 句` : ""}${droppedCount ? `，剔除非台词 ${droppedCount} 句` : ""}${hallucinationCount ? `，拦截编造台词 ${hallucinationCount} 句` : ""}${failedBatches ? `，${failedBatches} 批失败回退正则` : ""}`,
    );
  }

  async enrichSegments({
    segments,
    story,
    globalNotes,
    images,
    settings,
    duration,
    signal,
    checkContentFit = true,
    onProgress,
  }) {
    const imageList = images || [];
    const castNames = collectCastNames(segments);
    const limit = 1;
    const results = new Array(segments.length);
    let cursor = 0;
    const runners = [];
    const count = Math.min(limit, segments.length);
    for (let i = 0; i < count; i += 1) {
      runners.push(
        (async () => {
          while (cursor < segments.length) {
            if (signal?.aborted) break;
            const index = cursor;
            cursor += 1;
            const segment = segments[index];
            try {
              if (onProgress) onProgress(index, segments.length, segment);
              const segmentFreeCamera = isFreeCameraMode(
                segment.globalNotes || globalNotes || "",
              );
              const system = await enrichSystem(duration || segment.durationSeconds || 10, {
                freeCamera: segmentFreeCamera,
              });
              const user = enrichUser({
                segment,
                globalNotes: segment.globalNotes || globalNotes || "",
                imageList,
                previousState:
                  index > 0
                    ? segments[index - 1].tailFramePrediction ||
                      segments[index - 1].nextStateSummary ||
                      segments[index - 1].summary ||
                      ""
                    : "",
              });
              const raw = await chatJson({
                system,
                user,
                settings,
                images: [],
                signal,
              });
              const primaryCamera = String(
                raw.primaryCamera || raw.camera || raw.shots?.[0]?.camera || "主视角",
              );
              const startTime = String(raw.startTime || segment.startTime || "00:00");
              const endTime = String(raw.endTime || segment.endTime || "");
              const shotHasDialogue =
                Array.isArray(raw.shots) &&
                raw.shots.some((shot) => cleanDialogueText(shot.dialogue));
              const textHasDialogue =
                extractDialogueLines(segment.storyText || "").length > 0;
              const lastShot =
                Array.isArray(raw.shots) && raw.shots.length
                  ? raw.shots[raw.shots.length - 1]
                  : null;
              const tailFallback = lastShot
                ? [
                    lastShot.camera ? `${lastShot.camera}机位` : "",
                    lastShot.performance || "",
                    lastShot.action || "",
                  ]
                    .filter(Boolean)
                    .join("，")
                : "";
              let computedFit =
                typeof raw.fits === "boolean"
                  ? {
                      fits: Boolean(raw.fits),
                      estimatedSeconds: Number(
                        raw.estimatedSeconds || segment.durationSeconds || duration || 10,
                      ),
                      reason: String(raw.reason || ""),
                    }
                  : segment.fitCheck || null;
              const contentIssue = contentFitIssue(segment, raw.shots);
              const budgetIssue = dialogueBudgetIssue(segment, raw.shots);
              const deliveryIssue = dialogueDeliveryIssue(segment, raw.shots);
              if (checkContentFit && computedFit?.fits && (contentIssue || budgetIssue || deliveryIssue)) {
                computedFit = {
                  fits: false,
                  estimatedSeconds: 8,
                  reason: [deliveryIssue, budgetIssue, contentIssue].filter(Boolean).join("；"),
                };
              }
              let resolvedContentType = ["台词", "动作", "台词+动作"].includes(raw.contentType)
                ? raw.contentType
                : segment.contentType || "动作";
              if ((shotHasDialogue || textHasDialogue) && resolvedContentType === "动作") {
                resolvedContentType = "台词+动作";
              }
              if (!shotHasDialogue && !textHasDialogue && resolvedContentType !== "动作") {
                resolvedContentType = "动作";
              }
              const manualDialogue = segment.dialogueManual === true;
              const keepDetails =
                (manualDialogue || segment.dialogueLLMAttributed === true) &&
                Array.isArray(segment.dialogueDetails) &&
                segment.dialogueDetails.length > 0;
              const reextractedDetails = keepDetails
                ? segment.dialogueDetails
                : extractDialogueDetails(segment.storyText || "", castNames);
              const voiced = ensureVoiceoverMarks(
                segment.storyText,
                normalizeShots(raw.shots, primaryCamera, startTime, endTime, duration),
                keepDetails
                  ? segment.dialogueLines
                  : reextractedDetails.map((item) =>
                      item.voiceover ? `（画外音）${item.text}` : item.text,
                    ),
                reextractedDetails,
              );
              results[index] = {
                ...segment,
                sceneDurationSeconds: Number(raw.sceneDurationSeconds || segment.sceneDurationSeconds) || null,
                characters: resolveSegmentCharacters(
                  { ...segment, characters: Array.isArray(raw.characters) ? raw.characters : segment.characters || [] },
                  castNames,
                ),
                contentType: resolvedContentType,
                expandedText: "",
                fitCheck: computedFit,
                primaryCamera,
                camera: primaryCamera,
                cameraDesc: String(raw.cameraDesc || raw.shots?.[0]?.cameraDesc || ""),
                cameraGuidance: Array.isArray(raw.cameraGuidance)
                  ? raw.cameraGuidance.map((item) => String(item || "")).filter(Boolean)
                  : segment.cameraGuidance || [],
                shots: voiced.shots,
                dialogueLines: voiced.dialogueLines || segment.dialogueLines || [],
                dialogueDetails: voiced.dialogueDetails || segment.dialogueDetails || [],
                dialogueManual: segment.dialogueManual === true,
                characterPositions: normalizeCharacterPositions(raw.characterPositions),
                endingPositions: normalizeCharacterPositions(raw.endingPositions),
                stateChanges: normalizeStateChanges(raw.stateChanges),
                nextStateSummary: String(raw.nextStateSummary || segment.nextStateSummary || ""),
                tailFramePrediction: String(
                  raw.tailFramePrediction || segment.tailFramePrediction || tailFallback,
                ),
                timeSkip: raw.timeSkip && typeof raw.timeSkip === "object"
                  ? {
                      kind: String(raw.timeSkip.kind || "fast-forward"),
                      durationText: String(raw.timeSkip.durationText || ""),
                      note: String(raw.timeSkip.note || ""),
                    }
                  : segment.timeSkip || null,
                imageIds: Array.isArray(raw.imageIds) ? raw.imageIds : segment.imageIds || [],
                imageUsage: raw.imageUsage || segment.imageUsage || {},
                imagePrompts:
                  Array.isArray(raw.imagePrompts) && raw.imagePrompts.length
                    ? normalizeImagePrompts(
                        raw.imagePrompts,
                        segment,
                        raw.mode || segment.mode || "文戏",
                      )
                    : [],
                needsLastFrame: raw.needsLastFrame !== false,
                globalNotes: segment.globalNotes || globalNotes || "",
                needsReenrich: false,
              };
              if (
                !results[index].tailFramePrediction &&
                Array.isArray(results[index].shots) &&
                results[index].shots.length
              ) {
                const lastShot = results[index].shots[results[index].shots.length - 1];
                results[index].tailFramePrediction = [
                  lastShot.camera ? `${lastShot.camera}机位` : "",
                  lastShot.performance || lastShot.action || "",
                ]
                  .filter(Boolean)
                  .join("，");
              }
              const enrichShots = Array.isArray(results[index].shots) ? results[index].shots : [];
              const missedDialogues = (segment.dialogueLines || []).filter(Boolean);
              if (
                missedDialogues.length &&
                enrichShots.length &&
                enrichShots.every((shot) => !cleanDialogueText(shot.dialogue))
              ) {
                missedDialogues.forEach((line, i) => {
                  const target =
                    enrichShots.length === 1
                      ? enrichShots[0]
                      : enrichShots[Math.min(i, enrichShots.length - 1)];
                  target.dialogue = target.dialogue
                    ? `${target.dialogue} ${line}`
                    : String(line);
                });
              }
              const closeupTailRe = /特写|近景/;
              const lastEnrichShot = enrichShots[enrichShots.length - 1];
              if (lastEnrichShot) {
                const tailText = `${lastEnrichShot.cameraDesc || ""} ${lastEnrichShot.action || ""}`;
                if (closeupTailRe.test(tailText)) {
                  const pullOut =
                    "镜头在本镜最后2秒缓缓拉远至中景，交代人物相对位置与环境布局";
                  lastEnrichShot.cameraDesc = lastEnrichShot.cameraDesc
                    ? `${lastEnrichShot.cameraDesc}；${pullOut}`
                    : pullOut;
                  if (results[index].tailFramePrediction) {
                    results[index].tailFramePrediction += "；结尾拉远至中景，人物与环境布局完整可见";
                  }
                }
              }
              segments[index] = results[index];
            } catch {
              results[index] = segment;
              segments[index] = segment;
              if (signal?.aborted) break;
            }
          }
        })(),
      );
    }
    await Promise.all(runners);
    return results;
  }

  async generateScenePrompt(job, segment, previous, next, continuityMode = null, externalFeedback = "", chainState = null) {
    const lastFramePath = chainState ? chainState.lastFramePath : job.lastFramePath;
    const lastFrameFileUrl = chainState ? chainState.lastFrameFileUrl : job.lastFrameFileUrl;
    const lastVideoPath = chainState ? chainState.lastVideoPath : job.lastVideoPath;
    const lastVideoFileUrl = chainState ? chainState.lastVideoFileUrl : job.lastVideoFileUrl;
    const lastSegmentIndex = chainState ? Number(chainState.lastSegmentIndex) || null : null;
    const useStart = continuityMode === "start" && Boolean(job.initialStartFramePath);
    const useContinuation = continuityMode === "continuation" && Boolean(lastFramePath);
    const useRef = useStart || useContinuation;
    const hasRefVideo = useContinuation && Boolean(lastVideoPath) && job.options.useRefVideo !== false;
    if (!segment.globalNotes && job.notes) {
      segment.globalNotes = job.notes;
    }
    const freeCamera = isFreeCameraMode(segment.globalNotes || job.notes);
    const imageList = job.images || [];
    const imagesById = new Map(imageList.map((image) => [image.id, image]));
    const castNames = collectCastNames(job.segments);
    const segmentCharacters = resolveSegmentCharacters(segment, castNames);
    if (segmentCharacters.length && !(Array.isArray(segment.characters) && segment.characters.length)) {
      segment.characters = segmentCharacters;
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」出场人物缺失，已按原文自动识别为：${segmentCharacters.join("、")}`,
      );
    }
    const audioList = await listAudioAssets().catch(() => []);
    const isJobOpeningSegment =
      Number(job.options.startIndex || 0) === 0 &&
      Boolean(job.segments?.[0]) &&
      job.segments[0].id === segment.id;
    const positionAnchor =
      isJobOpeningSegment && !useStart && job.positionAnchorImage
        ? imagesById.get(job.positionAnchorImage.id) || job.positionAnchorImage
        : null;
    const sceneAnchorSceneName = String(segment.scene || "").trim();
    const sceneAnchor =
      !useStart && !useContinuation && !isJobOpeningSegment && sceneAnchorSceneName
        ? imagesById.get(job.scenePositionAnchors?.[sceneAnchorSceneName]?.id) || null
        : null;
    // 图片记忆（兜底启用）：仅当本段起始帧（上一段尾帧）看不全全员位置关系时才启用，
    // 避免挤占 H3 参考名额（H3 最佳参考 6 张，9 张都用不过来）。
    // 启用时优先带全景关系图（1 张）；无全景图时才补单人物位置图（≤2 张）。
    const memoryAnchors =
      useContinuation && Array.isArray(chainState?.relationAnchors) && chainState.relationAnchors.length
        ? chainState.relationAnchors
        : [];
    const memoryFallbackEnabled =
      useContinuation && memoryAnchors.length && chainState?.tailAnchorUsable !== true;
    const relationAnchorImages = memoryFallbackEnabled
      ? (() => {
          const panorama = memoryAnchors.find((anchor) => anchor.memoryKind !== "person");
          if (panorama) return [panorama];
          return memoryAnchors.filter((anchor) => anchor.memoryKind === "person").slice(0, 2);
        })()
      : [];
    const visionImages = [];
    if (useStart && job.initialStartFramePath) {
      visionImages.push(job.initialStartFramePath);
    }
    if (positionAnchor) {
      visionImages.push(path.join(UPLOADS_DIR, positionAnchor.filename));
    }
    if (sceneAnchor) {
      visionImages.push(path.join(UPLOADS_DIR, sceneAnchor.filename));
    }
    for (const anchorImage of relationAnchorImages) {
      visionImages.push(path.join(UPLOADS_DIR, anchorImage.filename));
    }
    let result;
    const isActionMigratePrompt =
      job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
    if (isActionMigratePrompt && job.options.engine !== "demo") {
      // 动作迁移模式：不走 LLM，直接按 MiniMax H3 官方 R2V（参考生视频）六段式提示词规范构造。
      // 参考 https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md
      // {PIC_LIST} 占位符在 refs 组装完成后替换为实际的 <Picture N> 枚举。
      const orderedImages = [
        ...imageList.filter((image) => image.kind === "scene"),
        ...imageList.filter((image) => image.kind === "character"),
      ];
      result = {
        mode: "动作迁移",
        promptBody: `subject_definitions:
<Subject 1> is the performer in the target video, whose appearance, outfit and identity come from {PIC_LIST}, and whose actions, performance, body motion and blocking come from the performer in <Video 1>.
<Video 1> is the original reference clip for this segment; it defines the action choreography, camera movement, cutting rhythm, timing and composition of the target video.
<Audio 1> is the synchronized audio track of <Video 1> and is reused in the target video.

summary:
[reference generation + audio reuse] The target video re-performs <Video 1> with the character appearance from the picture references: the same actions at the same timestamps, the same camera work and cuts, and the original audio track kept in sync.

retention_analysis:
<Subject 1> (appears throughout): attribute_transfer - the appearance of the picture references is transferred onto the performer's body in <Video 1>, replacing the original performer's identity while keeping the full action.
<Video 1> (action, camera and pacing structure): fully_preserved - the target video reproduces every action, camera move and cut of <Video 1> at the same timestamps; nothing is added, removed or reordered.
<Audio 1>: fully_copy - <Audio 1> is reused as the target video's complete final audio track.

detailed_description:
[Shot 1] The target video plays through the full content of <Video 1> in lockstep: the same action beats, the same gestures, the same camera moves and the same cut points at the same times, with the performer's appearance replaced by <Subject 1>. Every movement, step and expression timing matches <Video 1> exactly.

overall_soundscape:
The complete original audio of <Audio 1> — dialogue, ambient sound and effects — plays in sync with the visuals.

non_diegetic_music:
The background music of <Audio 1> is kept exactly as in the original reference.`,
        imageOrder: orderedImages.map((image) => ({
          id: image.id,
          usage: `${image.label || "参考图"}提供角色/场景外观，动作与运镜以 <Video 1> 为准`,
        })),
        voiceRefs: [],
      };
    } else if (job.options.engine === "demo") {
      result = demoScenePrompt({
        segment,
        imageList,
        continuityMode: useStart ? "start" : useContinuation ? "continuation" : null,
        useRef,
      });
    } else {
      const makeResult = async (feedback) => {
        const system = await promptSystem(continuityMode, { freeCamera, hasRefVideo, hasAudioAssets: audioList.length > 0 });
        const baseUser = promptUser({
          segment,
          imageList,
          audioList,
          continuityMode,
          previousSummary: previous?.nextStateSummary || previous?.summary || "",
          nextSummary: next?.nextStateSummary || next?.summary || "",
          freeCamera,
          globalNotesOverride: agent.effectiveNotes(job, segment.globalNotes || job.notes, {
            segmentIndex: job?.currentSegmentIndex ?? null,
          }),
          refVideoText: hasRefVideo
            ? "本段视频无缝接续上一段：系统已把上一段结尾的真实画面和声音作为运动上下文锁定，本段开头的人物站位、朝向、接触关系和动作趋势会自动延续上一段结尾，不需要也不会引用 <Video 1>。提示词正文禁止出现“上一段”“上一段尾帧”“<Video 1>”等跨段措辞；本段只需专注描写从上一段结尾状态出发的新动作发展，身份、服装、场景一律以 <Picture N> 为准。本段结尾不能与开头帧完全相同或近乎静止地重复（画面必须有可感知的发展：人物动作、表演或镜头运动任一即可）；主角保持静止、仅靠环绕/推近/摇移等运镜推进并收尾的镜头是允许的。"
            : "",
        });
        const user = [baseUser, externalFeedback, feedback].filter(Boolean).join("\n\n");
        return chatJson({
          system,
          user,
          settings: job.settings,
          images: visionImages,
          signal: job.controller?.signal,
        });
      };
      const allowClothingChange =
        /脱下|脱掉|褪去|换下|解开\s*(外套|衣服|上衣|夹克|裙子|裤子)|服装状态变化/.test(
          segment.storyText || "",
        ) ||
        /服装状态变化/.test(segment.globalNotes || "");
      result = await makeResult("");
      const runAdvancedPromptChecks = job.options.pipeline !== "minimal";
      if (runAdvancedPromptChecks) {
      let appearanceIssues = findStaticAppearanceIssues(result.promptBody, allowClothingChange);
      for (let attempt = 1; attempt <= 3 && appearanceIssues.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词包含静态外观描述（${appearanceIssues.join("、")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          `上一次输出的 H3 提示词出现了静态外观描述：${appearanceIssues.join("、")}。已有参考图的角色在六个字段中禁止逐项列出服装、发型、裸露或身材，只能写“保持 <Picture N> 中的服装与造型/裸露状态”。请删除这些描述后重新输出完整提示词。`,
        );
        appearanceIssues = findStaticAppearanceIssues(result.promptBody, allowClothingChange);
      }
      if (appearanceIssues.length) {
        result = {
          ...result,
          promptBody: sanitizeStaticAppearance(result.promptBody),
        };
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词仍包含静态外观描述（${appearanceIssues.join("、")}），已自动清理 subject_definitions/retention_analysis`,
          );
        }
      }
      let poseIssues = findPoseContradictions(result.promptBody, segment);
      for (let attempt = 1; attempt <= 2 && poseIssues.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词存在姿势语义矛盾（${poseIssues.join("；")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          `提示词存在姿势语义矛盾：${poseIssues.join("；")}。请保持原文/起始帧的逆骑乘位和人物相对朝向，不要因切换机位改变姿势；若姿势确实改变，必须写清翻身/换位动作。重新输出完整 H3 提示词。`,
        );
        poseIssues = findPoseContradictions(result.promptBody, segment);
      }
      if (poseIssues.length) {
        throw new Error(`H3 提示词仍存在姿势语义矛盾：${poseIssues.join("；")}`);
      }
      let missingDialogue = findMissingDialogue(result.promptBody, segment);
      for (let attempt = 1; attempt <= 2 && missingDialogue.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词缺少台词（${missingDialogue.join(" / ")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          `本段有以下台词必须逐字写入 detailed_description 的 <d>[语言] 原文</d> 中，不允许省略、改写或换成语气词：${missingDialogue.join("；")}。请重新输出完整 H3 提示词。`,
        );
        missingDialogue = findMissingDialogue(result.promptBody, segment);
      }
      if (missingDialogue.length) {
        const dialogueFallback = missingDialogue
          .map((line) => `<d>[中文] ${line}</d>`)
          .join("\n");
        result = {
          ...result,
          promptBody: `${result.promptBody}\n\n补充台词（必须出现在视频中）：\n${dialogueFallback}`,
        };
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词仍缺少台词（${missingDialogue.join("；")}），已自动补入 <d> 台词`,
          );
        }
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (meetsPromptMinimum(String(result.promptBody || ""))) break;
        if (typeof job.addEvent === "function") {
          this.addEvent(job, "warning", `H3 提示词不足 500 字，正在重新生成详细版（第 ${attempt} 次）…`);
        }
        result = await makeResult(
          "上一次输出的 H3 提示词太短。你必须重新输出，确保去掉空白后不少于 500 字（中文），英文不少于 300 词；完整描写导演意图、场景、人物站位、动作、机位、运镜、光线和声音，不要用短句概括。",
        );
      }
      if (!meetsPromptMinimum(String(result.promptBody || ""))) {
        throw new Error("H3 提示词连续多次不足 500 字，请检查模型输出或调大最大输出 Token");
      }
      try {
        const checked = await checkPromptLogic({
          job,
          segment,
          promptBody: String(result.promptBody || "").trim(),
          settings: job.settings,
          visionImages,
          continuityMode,
          previousStateSummary: previous?.nextStateSummary || previous?.summary || "",
          freeCamera,
          signal: job.controller?.signal,
        });
        if (!checked.ok && checked.issues) {
          if (typeof job.addEvent === "function") {
            this.addEvent(job, "warning", `逻辑自检发现问题，正在重新生成：${checked.issues}`);
          }
          result = await makeResult(
            `逻辑自检发现以下问题：${checked.issues}。请根据人物站位和起始帧状态修正人物朝向、位置和接触关系，重新输出完整 H3 提示词。`,
          );
          if (!meetsPromptMinimum(String(result.promptBody || ""))) {
            throw new Error("逻辑修正后的 H3 提示词仍不足 500 字");
          }
        }
      } catch {
        // Keep the original prompt if the logic check itself fails.
      }
      }
      if (previous?.tailFramePrediction) {
        try {
          const tailDiff = await checkTailDifferentiation({
            previousTail: previous.tailFramePrediction,
            promptBody: String(result.promptBody || ""),
            settings: job.settings,
            signal: job.controller?.signal,
          });
          if (!tailDiff.ok && tailDiff.issues) {
            if (typeof job.addEvent === "function") {
              this.addEvent(
                job,
                "warning",
                `片段「${segment.title}」结尾与上一段尾帧过于相似，正在重新生成：${tailDiff.issues}`,
              );
            }
            result = await makeResult(
              `当前 detailed_description 的结尾与上一段尾帧过于相似：${tailDiff.issues}。请改变结尾机位、景别、人物姿态、视线关系或构图，确保结尾画面与上一段尾帧明显不同，再输出完整 H3 提示词。`,
            );
            if (!meetsPromptMinimum(String(result.promptBody || ""))) {
              throw new Error("尾帧差异化重试后的 H3 提示词仍不足 500 字");
            }
          }
        } catch {
          // Keep the prompt if the differentiation check itself fails.
        }
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const orderIds = (Array.isArray(result.imageOrder) ? result.imageOrder : [])
          .map((item) => String(item?.id || item?.imageId || ""))
          .filter(Boolean);
        const uniqueOrderIds = [...new Set(orderIds)];
        const bodyText = String(result.promptBody || "");
        const pictureNums = [...bodyText.matchAll(/<Picture\s+(\d+)>/gi)].map((m) => Number(m[1]));
        const maxPicture = pictureNums.length ? Math.max(...pictureNums) : 0;
        const expectedPictures = (useRef ? 1 : 0) + uniqueOrderIds.length;
        const knownIds = new Set(imageList.map((image) => String(image.id)));
        const invalidIds = uniqueOrderIds.filter((id) => !knownIds.has(id));
        const foreignPicks = [...new Set(
          uniqueOrderIds
            .map((id) => foreignCharacterName(imagesById.get(id), castNames, segmentCharacters))
            .filter(Boolean),
        )];
        // 图片记忆：每段最多引用 1 张全景锚点（上一段选出的记忆图）
        const anchorPicks = uniqueOrderIds.filter(
          (id) => imagesById.get(id)?.kind === "relationAnchor",
        );
        if (
          maxPicture <= expectedPictures &&
          !invalidIds.length &&
          !foreignPicks.length &&
          anchorPicks.length <= 1
        ) break;
        const issues = [];
        if (anchorPicks.length > 1) {
          issues.push(
            `imageOrder 同时引用了 ${anchorPicks.length} 张全景人物关系记忆图（图片记忆锚点），每段最多只能引用 1 张，只能保留最新的一张`,
          );
        }
        if (maxPicture > expectedPictures) {
          issues.push(
            `正文引用了 <Picture ${maxPicture}>，但你的 imageOrder 只有 ${uniqueOrderIds.length} 张普通参考图${useRef ? "（起始帧固定为 <Picture 1>，不计入 imageOrder）" : ""}，最多只能编号到 <Picture ${expectedPictures}>`,
          );
        }
        if (invalidIds.length) {
          issues.push(`imageOrder 中的 id 不在可用参考图列表里：${invalidIds.join("、")}`);
        }
        if (foreignPicks.length) {
          issues.push(
            `imageOrder 选用了未出场人物的参考图（${foreignPicks.join("、")} 的图片）。本段出场人物：${segmentCharacters.join("、") || "（未识别）"}，角色参考图只能来自出场人物`,
          );
        }
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `「${segment.title || "片段"}」H3 提示词参考图校验未通过，正在重新生成（第 ${attempt} 次）：${issues.join("；")}`,
          );
        }
        result = await makeResult(
          `你上一次的输出存在参考图问题：${issues.join("；")}。请修正后重新输出完整 H3 提示词：imageOrder 必须逐一列出正文中实际引用的每张普通参考图（起始帧不计入），或删掉正文中多余的 <Picture N> 引用，保证编号连续且不超出 imageOrder 数量加${useRef ? "起始帧" : ""}${useRef ? "（1 张）" : ""}的总数；imageOrder 的 id 必须来自输入的可用参考图列表${segmentCharacters.length ? `；本段出场人物是 ${segmentCharacters.join("、")}，禁止选用其他人物（如 ${foreignPicks.join("、")}）的角色参考图，正文中也不得出现未出场人物` : ""}。`,
        );
      }
    }

    const mode = result.mode || segment.mode || "文戏";
    let promptBody = String(result.promptBody || "").trim();
    if (!promptBody) throw new Error("模型没有返回提示词正文");
    promptBody = promptBody.replace(/\[Shot 1\]\s+At\s+00:00\.\d{3},?\s*/i, "[Shot 1] ");

    const rawOrder = Array.isArray(result.imageOrder)
      ? result.imageOrder
      : (Array.isArray(segment.imageIds) ? segment.imageIds : []).map((id) => ({ id }));
    const selectedIds = rawOrder
      .map((item) => String(item.id || item.imageId || ""))
      .filter(Boolean);
    const usageMap = {};
    for (const item of rawOrder) {
      if (item.id) usageMap[String(item.id)] = item.usage || "";
    }
    for (const [id, usage] of Object.entries(segment.imageUsage || {})) {
      if (!usageMap[id]) usageMap[id] = usage;
    }

    const characterImagesForPick = imageList.filter((image) => image.kind === "character");
    const coveredCharacter = (name, idList) =>
      idList.some((otherId) => {
        const other = imagesById.get(otherId);
        return other && other.kind === "character" && String(other.label || "").includes(name);
      });
    const patchedSelectedIds = [];
    const foreignReplacements = [];
    for (const id of selectedIds) {
      const image = imagesById.get(id);
      const foreignName = foreignCharacterName(image, castNames, segmentCharacters);
      if (!foreignName) {
        patchedSelectedIds.push(id);
        continue;
      }
      const missingName =
        segmentCharacters.find((name) => !coveredCharacter(name, patchedSelectedIds)) ||
        segmentCharacters[0] ||
        null;
      const replacement = missingName
        ? pickCharacterImage(
            characterImagesForPick,
            missingName,
            `${segment.storyText || ""} ${segment.globalNotes || ""}`,
          )
        : null;
      if (!replacement) {
        patchedSelectedIds.push(id);
        this.addEvent(
          job,
          "warning",
          `「${segment.title || "片段"}」imageOrder 选用了未出场人物「${foreignName}」的参考图，且出场人物没有可用参考图，暂保留该图`,
        );
        continue;
      }
      patchedSelectedIds.push(replacement.id);
      if (!usageMap[replacement.id]) {
        usageMap[replacement.id] = `角色参考：${missingName}`;
      }
      foreignReplacements.push({
        fromLabel: String(image.label || ""),
        toLabel: String(replacement.label || ""),
        foreignName,
        targetName: missingName,
      });
    }
    if (foreignReplacements.length) {
      for (const item of foreignReplacements) {
        if (item.fromLabel && item.toLabel && item.fromLabel !== item.toLabel) {
          promptBody = promptBody.split(item.fromLabel).join(item.toLabel);
        }
      }
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」检测到未出场人物参考图（${[...new Set(foreignReplacements.map((item) => item.foreignName))].join("、")}），已自动替换为出场人物「${[...new Set(foreignReplacements.map((item) => item.targetName))].join("、")}」的参考图并同步修正提示词`,
      );
    }

    // 图片记忆图按张数占参考图预算：保证组合记忆（全景+单人）不被角色/场景图挤掉
    const maxImages = Math.max(
      1,
      Number(job.options.maxRefImages || 9) - (useRef ? 1 : 0) + relationAnchorImages.length,
    );
    const refs = [];
    if (useStart) {
      refs.push({
        source: "startFrame",
        path: job.initialStartFramePath,
        id: "start_frame",
        label: "第一段起始帧",
        usage: "作为第一段 0.00 秒的首帧完全参考，画面从这里开始向前发展；不是本段结尾帧",
        url: job.initialStartFrameUrl || null,
      });
    } else if (useContinuation) {
      refs.push({
        source: "lastFrame",
        path: lastFramePath,
        id: "last_frame",
        label: "本段起始帧",
        usage: "作为本段起始帧参考：人物位置、朝向和动作趋势从它连续延续，不是本段结尾帧；本段结尾不能与它完全相同或近乎静止地重复，运镜推进的收尾允许",
        url: lastFrameFileUrl || null,
      });
    }
    const audioById = new Map(audioList.map((asset) => [asset.id, asset]));
    const pushedIds = new Set(refs.map((ref) => ref.id));
    const pushRef = (image, usage) => {
      if (!image || pushedIds.has(image.id) || refs.length >= maxImages) return;
      if (image.kind === "startFrame" || image.kind === "lastFrame") return;
      pushedIds.add(image.id);
      refs.push({
        source: "upload",
        path: path.join(UPLOADS_DIR, image.filename),
        id: image.id,
        label: image.label,
        usage: usage || `${image.label || "参考图"}作为视觉参考`,
        url: image.url,
      });
    };
    if (positionAnchor) {
      pushRef(
        positionAnchor,
        `人物位置关系参考：${positionAnchor.label || "位置关系图"}交代开场人物站位、朝向与空间布局，人物身份与外观以角色参考图为准`,
      );
    }
    if (sceneAnchor) {
      pushRef(
        sceneAnchor,
        `人物位置关系参考：${sceneAnchor.label || "位置关系图"}交代本段所在场景「${sceneAnchorSceneName}」的人物站位、朝向与空间布局，人物身份与外观以角色参考图为准`,
      );
    }
    // 图片记忆：逐张注入记忆库（全景关系图 + 单人物位置图），记录各张记忆的语义角色
    const relationAnchorRefIndexes = [];
    for (const anchorImage of relationAnchorImages) {
      pushRef(
        anchorImage,
        anchorImage.memoryKind === "person"
          ? `单人物位置记忆（上一段图片记忆）：本段「${anchorImage.subjects?.join("、") || "该角色"}」的最新位置（站在哪、面向哪）以此图为准并保持，人物身份与外观以角色参考图为准`
          : `全景人物关系记忆（上一段图片记忆）：本段人物站位、朝向、相对方位以此图为准并全程保持，人物身份与外观以角色参考图为准`,
      );
      if (refs.length && refs[refs.length - 1].id === anchorImage.id) {
        relationAnchorRefIndexes.push(refs.length - 1);
      }
    }
    const sceneImages = imageList.filter((image) => image.kind === "scene");
    const sceneText = String(segment.scene || "").toLowerCase();
    const requiredScene =
      sceneImages.find((image) => {
        const label = String(image.label || "").toLowerCase();
        return (
          (label && sceneText.includes(label)) ||
          (label && label.includes(sceneText)) ||
          (sceneText.includes("客厅") && label.includes("客厅"))
        );
      }) || sceneImages[0];
    pushRef(requiredScene, `场景参考：${segment.scene || requiredScene?.label || "当前场景"}`);
    const characterImages = imageList.filter((image) => image.kind === "character");
    for (const name of Array.isArray(segment.characters) ? segment.characters : []) {
      const character = pickCharacterImage(
        characterImages,
        name,
        `${segment.storyText || ""} ${segment.globalNotes || ""}`,
      );
      if (character) {
        pushRef(character, `角色参考：${name}`);
      }
    }
    for (const id of patchedSelectedIds) {
      pushRef(imagesById.get(id), usageMap[id]);
    }
    if (!refs.length) {
      const fallbackImages = imageList.filter(
        (image) => image.kind !== "startFrame" && image.kind !== "lastFrame",
      );
      if (!fallbackImages.length) {
        if (job.options.engine === "demo") {
          refs.push({
            source: "placeholder",
            path: null,
            id: "no_reference",
            label: "无参考图",
            usage: "根据文字描述建立全新画面",
            url: null,
          });
        } else {
          throw new Error("至少需要一张参考图，请先上传图片节点");
        }
      } else {
        for (const image of fallbackImages) {
          pushRef(image, `${image.label || "参考图"}作为视觉参考`);
        }
      }
    }

    const rawVoiceRefs = Array.isArray(result.voiceRefs) ? result.voiceRefs : [];
    const voiceAudios = [];
    const seenAudioIds = new Set();
    for (const item of rawVoiceRefs) {
      const id = String(item?.id || "").trim();
      const asset = audioById.get(id);
      if (!asset || seenAudioIds.has(id) || voiceAudios.length >= 4) continue;
      seenAudioIds.add(id);
      voiceAudios.push({
        id: asset.id,
        label: asset.label,
        path: path.join(AUDIO_UPLOADS_DIR, asset.filename),
        ext: path.extname(asset.filename).toLowerCase() || ".wav",
        usage: item.usage || `${asset.label}台词配音的人声参考`,
      });
    }

    // 动作迁移：把 R2V 提示词里的 {PIC_LIST} 占位符替换为实际 <Picture N> 枚举
    // （尾帧/起始帧占用 Picture 1，其余参考图从 2 开始，与 refs 数组顺序一致）
    if (isActionMigratePrompt) {
      const picStart = useRef ? 2 : 1;
      const picTags = refs
        .slice(useRef ? 1 : 0)
        .map((_, i) => `<Picture ${picStart + i}>`);
      const picList = picTags.length ? picTags.join(", ") : "the picture references";
      promptBody = promptBody.replace(/\{PIC_LIST\}/g, picList);
    }
    promptBody = promptBody.replace(/@图片\s*(\d+)/g, (match, index) => {
      const offset = useRef ? 1 : 0;
      return `<Picture ${Number(index) + offset}>`;
    });
    const logicalIds = [];
    if (useRef && refs[0]?.id) logicalIds.push(refs[0].id);
    for (const id of patchedSelectedIds) {
      if (id && !logicalIds.includes(id)) logicalIds.push(id);
    }
    for (const ref of refs) {
      if (ref.id && !logicalIds.includes(ref.id)) logicalIds.push(ref.id);
    }
    const finalIndexById = new Map(refs.map((ref, index) => [ref.id, index]));
    promptBody = promptBody.replace(/<Picture\s+(\d+)>/gi, (match, number) => {
      const logicalId = logicalIds[Number(number) - 1];
      if (!logicalId) return match;
      const finalIndex = finalIndexById.get(logicalId);
      if (finalIndex == null) return match;
      return `<Picture ${finalIndex + 1}>`;
    });
    promptBody = sanitizeReverseCowgirlTerms(promptBody, segment);
    const continuityHeader =
      useStart || useContinuation
        ? "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n首帧参考：<Picture 1> 是本段 0.00 秒首帧，人物位置、朝向、接触关系与场景环境从它完全延续后向前发展；它不是结尾帧，结尾不得与它完全相同或近乎静止重复——人物动作、表演或运镜任一有发展即可（主角静止、仅运镜收尾允许）。\n\n"
        : "";
    const videoContinuity =
      useContinuation && lastVideoPath && job.options.useRefVideo !== false
        ? "Video continuity: this segment continues the previous one seamlessly — the system pins the motion context, so the opening positions, orientations and movement trajectories automatically continue from the previous ending. Do not mention <Video 1> or the previous segment in the text. The ending must not repeat the opening near-statically; camera-only development (orbit/push-in/pan around a static subject) is a valid ending. Identity, clothing and scene follow <Picture N>.\n\n本段无缝接续上一段：开头站位、朝向与动作趋势已由系统锁定的运动上下文自动延续上一段结尾；禁止出现“上一段”“<Video 1>”等跨段措辞。结尾不得与开头帧近乎静止重复；主角静止、以环绕/推近/摇移运镜收尾允许。人物身份、服装、场景以 <Picture N> 为准。\n\n"
        : "";
    const positionHeader = positionAnchor
      ? "Position reference: <Picture 1> is THE authoritative spatial layout of this segment — who is where, in what pose, facing which direction, and the key furniture anchors around them. Read that layout from <Picture 1> and keep it fixed in every shot; do not re-invent placement. Character identity, clothing and appearance follow the character reference images. It is not a mandatory literal first frame — the opening camera may frame freely.\n\n位置关系参考：<Picture 1> 是本段唯一权威空间布局：谁在哪、什么姿势、朝向哪里、周围参照物。每个镜头都遵守该布局，不得重新发明站位；人物身份与服装以角色参考图为准。它不是强制首帧——开场机位可自由取景，但图中空间关系必须全程保持。\n\n"
      : "";
    const relationAnchorHeader =
      relationAnchorRefIndexes.length
        ? `图片记忆（上一段传下的记忆图，组合起来才是本段的完整人物站位记忆）：\n${relationAnchorRefIndexes
            .map((refIndex, slot) => {
              const anchor = relationAnchorImages[slot];
              return `- <Picture ${
                refIndex + 1
              }>（${anchor?.memoryKind === "person" ? `单人物位置：${anchor.subjects?.join("、") || "该角色"}` : "全景关系"}）：${
                anchor?.memoryKind === "person"
                  ? `记录「${anchor.subjects?.join("、") || "该角色"}」上一段的最新位置——他站在哪、面向哪、与场景参照物的相对关系以此图为准；本段他持续在场时位置保持稳定，位置变化必须通过可见的移动/入场动作完成。`
                  : `记录本场景权威的全员站位（谁在哪、面向哪、相对方位），本段必须全程保持稳定；缺席后重新出场的人物经可见入场动作或蒙太奇过渡进入画面，禁止凭空瞬移进站位；若本段剧情根本性改变站位，变化必须通过可见过渡动作完成。`
              }`
            })
            .join("\n")}\n\n`
        : "";
    const gazeConstraint =
      "Gaze hard constraint: no character ever looks at the camera or into the lens. Every character's eyes lock onto a concrete in-scene target — the interaction partner's face, the ongoing action, the object being touched, or an off-screen sound source; when several characters share the frame they look at each other, listeners look at speakers. Characters never perform for the viewer.\n\n视线硬约束：禁止任何人物看向镜头或直视观众；每人的视线必须落在具体目标——互动对象的脸、正在发生的动作、被触碰的物体、事件方向或画外声源方向；多人同框时互相对看，倾听者看向说话者。人物永不对观众表演。\n\n";
    const allDialogueSources = [
      ...(Array.isArray(segment.dialogueLines) ? segment.dialogueLines : []),
      ...(Array.isArray(segment.shots) ? segment.shots.map((shot) => shot.dialogue) : []),
      ...extractDialogueLines(segment.storyText || ""),
    ].filter(Boolean);
    const detailList = Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [];
    const offLines = [
      ...new Set([
        ...allDialogueSources.filter((line) => String(line).startsWith("（画外音）")).map((line) => stripVoiceoverMark(line)),
        ...detailList.filter((item) => dialogueModeOf(item) === "off").map((item) => item.text),
      ]),
    ];
    const innerLines = [
      ...new Set([
        ...allDialogueSources.filter((line) => String(line).startsWith("（心声）")).map((line) => stripVoiceoverMark(line)),
        ...detailList.filter((item) => dialogueModeOf(item) === "inner").map((item) => item.text),
      ]),
    ];
    const uniqueVoiceoverLines = offLines;
    const voiceoverConstraint = uniqueVoiceoverLines.length
      ? `Voiceover hard constraint: ${uniqueVoiceoverLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} are voiceover lines — spoken off-screen, the speaker never appears in frame. Every visible character keeps the mouth CLOSED for the whole segment (no lip movement, no mouthing); they only REACT to the voice — expression changes, breath shifts, freezing, eyes turning toward the sound source. The lines still go into the <d> tag, but never attach any speaking action to an in-frame character.\n\n画外音硬约束：${uniqueVoiceoverLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} 是画外音——说话者不出画、无实体。画面中所有人物全程闭口、无任何口型动作，只表现“听到声音”的反应：表情变化、呼吸改变、僵住、视线转向声源方向。台词本体照常写进 <d> 标签，严禁把开口/张嘴/说话等动作安在画内人物身上。\n\n`
      : "";
    const innerConstraint = innerLines.length
      ? `Inner monologue hard constraint: ${innerLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} are INNER THOUGHTS (心声), not spoken aloud. The thinking character IS in frame but keeps the mouth fully closed and lips still for these lines — no mouthing, no whispering posture. Convey the psychology through eyes, micro-expressions, breath, gaze drift or small gestures only. The lines go into the <d> tag as inner voice; never write any mouth movement for them.\n\n心声硬约束：${innerLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} 是人物内心活动（心声），不是说出口的话。思考者在画面内但全程闭口、嘴唇不动——不得出现口型、张嘴、耳语姿态。心理活动只通过眼神、微表情、呼吸、视线游移或小动作传达。台词本体作为内心声音写进 <d> 标签，严禁为其描写任何嘴部动作。\n\n`
      : "";
    const deliveryMap = extractDialogueDelivery(segment.storyText || "");
    const softDeliveryEntries = [];
    for (const [quote, terms] of deliveryMap) {
      if (uniqueVoiceoverLines.some((line) => line.includes(quote))) continue;
      if (innerLines.some((line) => line.includes(quote))) continue;
      const isSoft = terms.some((term) => !/放开音量/.test(term));
      if (isSoft) softDeliveryEntries.push({ quote, terms });
    }
    const deliveryConstraint = softDeliveryEntries.length
      ? `Dialogue delivery hard constraint: the delivery of specific lines below overrides any conflicting action description — the character's voice volume, vocal texture and mouth movement must follow the delivery annotation, NOT a generic "shout/yell" interpretation. Detailed_description must describe the matching physical delivery (small mouth opening for soft lines, tense throat, breathy voice); never write 张大幅度/放声/大声/吼 for these lines.\n\n台词演绎硬约束：以下台词的演绎方式优先级高于正文里任何冲突的动作描写——音量、嗓音质感、口型幅度必须按标注执行，禁止按“喊/吼”字面理解。detailed_description 必须写出匹配的身体演绎（轻台词=小口型开合、喉咙紧绷、气声），禁止给这些台词写张大幅度/放声/大声/吼。\n${softDeliveryEntries.map((item) => `「${item.quote.slice(0, 40)}」→ ${item.terms.join("；")}`).join("\n")}\n\n`
      : "";
    if (softDeliveryEntries.length) {
      const quotesForCleanup = softDeliveryEntries.map((item) => item.quote.slice(0, 12)).filter(Boolean);
      promptBody = promptBody.replace(
        /(喊出|喊道|吼出|嘶喊|叫出|喊)[^。\n]{0,10}(<d>[^<]{0,80}<\/d>)/g,
        (match, verb, tag) => {
          const quoted = quotesForCleanup.some((quote) => tag.includes(quote));
          return quoted ? `低声吐出${tag}` : match;
        },
      );
      const shoutPhrases = [
        [/嘴巴张大幅度/g, "嘴唇小幅度张开"],
        [/张大幅度/g, "小幅度"],
        [/放声/g, "低声"],
        [/嘶吼/g, "气声"],
        [/吼出/g, "吐出"],
      ];
      for (const [re, replacement] of shoutPhrases) {
        promptBody = promptBody.replace(re, (match, offset) => {
          const window = promptBody.slice(Math.max(0, offset - 60), offset + match.length);
          const nearSoftQuote = quotesForCleanup.some((quote) => window.includes(quote));
          return nearSoftQuote ? replacement : match;
        });
      }
    }
    const tailFrameConstraint =
      "Final frame hard constraint (judged by framing, not shot-scale labels): the last shot must show the main character(s) from the knees up or full-body in frame, AND at least one environment anchor (door, wall, furniture, prop, another character) recognizable at the edge or background. A face- or head-and-shoulders-dominant framing is forbidden as the ending; a push-in toward the face may only happen mid-segment and must pull back or cut away before the end. The final frame is the spatial anchor for the next segment's seamless continuation.\n\n尾帧构图硬约束（按构图判定，不看景别标签）：最后一个镜头必须同时满足——①主要人物膝盖以上或全身入画；②画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具/另一人物）。面部或头肩占满画面的收尾构图违规；推向面部的运镜只能放段中，且结束前必须拉回或切出。尾帧是下一段无缝续接的空间锚点。\n\n";
    const spatialConstraint =
      "Spatial layout hard constraint: this segment has exactly ONE fixed spatial layout, established at 0.00 seconds. Character positions, body orientations and facings stay fixed throughout the segment; they change ONLY through visible transition actions shown in the shots. Direction words (left/right/deep/rear) must stay consistent across all shots — the same room direction never flips sides; on-screen left/right derives from the camera position.\n\n空间布局硬约束：本段只有一套固定布局，0.00 秒建立。人物位置、身体朝向与面向全程保持不变，只有写出可见过渡动作时才能改变。所有镜头的方位词（左/右/深处/后方）必须与固定布局一致——同一房间方向绝不在镜头间左右互换；画面左右由机位位置推导。\n\n";
    const dialogueDetailsForSpeaker = Array.isArray(segment.dialogueDetails) && segment.dialogueDetails.length
      ? segment.dialogueDetails
      : extractDialogueDetails(segment.storyText || "", collectCastNames(job.segments));
    const speakerEntries = dialogueDetailsForSpeaker
      .filter((item) => item && item.text && item.speaker && !item.voiceover)
      .slice(0, 10);
    const speakerConstraint = speakerEntries.length
      ? `Dialogue attribution constraint: ${speakerEntries.map((item) => `「${item.text.slice(0, 40)}」 is spoken by ${item.speaker}`).join("; ")}. Only the attributed speaker has lip movement for that line; every other character in frame keeps the mouth closed and reacts by listening/turning/expression. Never swap the attribution when writing the <d> tag.\n\n台词归属约束：${speakerEntries.map((item) => `「${item.text.slice(0, 40)}」由${item.speaker}说出`).join("；")}。每句台词只有归属的说话人有开口/口型动作，其余画内人物闭口并做出倾听/转头/表情反应；写 <d> 标签时归属不得弄错。\n\n`
      : "";
    // 动作迁移模式：只保留首帧锚定约束（尾帧→首帧衔接），去掉所有文戏向约束——
    // 动作、运镜、节奏全部由 <Video 1> 参考视频决定，文戏约束反而会与参考视频打架
    const constraintPrefix = isActionMigratePrompt
      ? continuityHeader
      : `${continuityHeader}${positionHeader}${relationAnchorHeader}${videoContinuity}${voiceoverConstraint}${innerConstraint}${deliveryConstraint}${speakerConstraint}${gazeConstraint}${tailFrameConstraint}${spatialConstraint}`;
    const finalPrompt = `${constraintPrefix}${promptBody}`.trim();
    // 保险丝：提示词若引用了超出参考图数量的 <Picture N>，立即大声失败而不是静默错位
    const pictureTags = finalPrompt.match(/<Picture\s+(\d+)>/gi) || [];
    for (const tag of pictureTags) {
      const n = Number(tag.replace(/\D/g, ""));
      if (!n || n > refs.length) {
        throw new Error(
          `提示词引用了 <Picture ${n}>，但本段只有 ${refs.length} 张参考图（含起始帧/尾帧），编号映射可能错位`,
        );
      }
    }
    return {
      finalPrompt,
      promptBody,
      constraintsLength: constraintPrefix.length,
      mode,
      refs,
      voiceAudios,
      contextLatentClipIndex: hasRefVideo ? lastSegmentIndex : null,
      refVideos:
        useContinuation && lastVideoPath && job.options.useRefVideo !== false
          ? [
              {
                source: "lastVideo",
                path: lastVideoPath,
                id: "last_video",
                label: "上一段视频",
                usage: "运动上下文接续：系统把上一段结尾画面和声音锁定为本段开头的运动状态，实现无缝接续",
                url: lastVideoFileUrl || null,
                durationSeconds: Number(segment.durationSeconds || job.options.defaultDuration || 10),
              },
            ]
          : [],
      startFrameRequired: useStart,
      continuityFrameUsed: useRef,
    };
  }

  async runSegment(job, segment, index, promptResult, worker = null, options = {}) {
    const workerBaseUrl = worker?.baseUrl || job.settings.comfyui?.baseUrl;
    const group = gpuGroupForUrl(workerBaseUrl);
    return await withGpuQueue(group, () => this.runSegmentInner(job, segment, index, promptResult, worker, options), {
      label: `视频渲染·${worker?.name || "主节点"}`,
      onQueued: ({ ahead }) =>
        this.addEvent(
          job,
          "status",
          `同机 GPU 忙碌（${group === "local" ? "本机" : group}），本段视频已排队（前方 ${ahead} 个任务）`,
        ),
    });
  }

  async adaptWorkflowForWorker(job, client, worker, workflow) {
    let available;
    try {
      available = await client.availableNodeTypes();
    } catch {
      return workflow;
    }
    const usedTypes = [...new Set(Object.values(workflow).map((node) => node?.class_type).filter(Boolean))];
    const missing = usedTypes.filter((type) => !available.has(type));
    if (!missing.length) return workflow;
    const workerName = worker?.name || client.baseUrl;
    const warned = (job.nodeTypeWarned ||= new Set());
    const warnKey = `${workerName}`;
    const shouldWarn = !warned.has(warnKey);
    let result = workflow;
    const bypassable = missing.filter((type) => type === "ModelAttentionBackend");
    if (bypassable.length) {
      result = bypassModelAttentionBackend(workflow);
      if (shouldWarn) {
        warned.add(warnKey);
        this.addEvent(
          job,
          "warning",
          `渲染节点「${workerName}」的 ComfyUI 版本较旧，不支持 ${bypassable.join("、")}，已自动绕过该节点改用默认注意力后端（渲染可能稍慢）`,
          { worker: workerName, bypassed: bypassable },
        );
      }
    }
    const fatal = missing.filter((type) => type !== "ModelAttentionBackend");
    if (fatal.length && !warned.has(`${warnKey}|fatal`)) {
      warned.add(`${warnKey}|fatal`);
      this.addEvent(
        job,
        "warning",
        `渲染节点「${workerName}」缺少节点类型：${fatal.join("、")}。本段提交大概率会被 ComfyUI 拒绝，需要更新该节点的 ComfyUI 或安装对应自定义节点`,
        { worker: workerName, missing: fatal },
      );
    }
    return result;
  }

  // 旧管线（纯文本想象布局）生成的位置图：人工确认过的保留原图，但布局数据需要按图面实际站位
  // 视觉反读刷新一次（blockingLayoutV 标记幂等，刷新过/新管线合成的不再刷），保证 2D/3D 与图面一致。
  async refreshPositionLayoutFromImage(job, image, { sceneImage, declaredCharacters, characterImages, segment, eventKind }) {
    if (!image || image.blockingLayoutV === 2) return false;
    if (!job.settings?.llm?.visionEnabled) return false;
    const boundRefs = (declaredCharacters || [])
      .map((name) => {
        const ref = pickCharacterImage(
          characterImages || [],
          name,
          `${segment?.storyText || ""} ${segment?.globalNotes || ""}`,
        );
        return ref ? { image: ref, name } : null;
      })
      .filter(Boolean);
    try {
      const described = await describeLayoutFromPositionImage({
        settings: job.settings,
        signal: job.controller?.signal,
        imagePath: path.join(UPLOADS_DIR, image.filename),
        declaredCharacters,
        placedRefs: boundRefs,
      });
      const layout = normalizeBlockingLayout(described?.layout, declaredCharacters, { screenFirst: true });
      if (!layout || layout.missing.length) {
        this.addEvent(
          job,
          "warning",
          `位置图「${image.label}」布局视觉反读不完整（缺 ${layout ? layout.missing.join("、") : "全部人物"}），保留原布局数据`,
        );
        return false;
      }
      const sceneImageId = image.blockingSceneImageId || sceneImage?.id || null;
      const fingerprint = blockingFingerprint(layout, sceneImageId);
      await updateImage(image.id, {
        blockingLayout: layout,
        blockingFingerprint: fingerprint,
        blockingSceneImageId: sceneImageId,
        blockingLayoutV: 2,
      });
      image.blockingLayout = layout;
      image.blockingFingerprint = fingerprint;
      image.blockingSceneImageId = sceneImageId;
      image.blockingLayoutV = 2;
      this.addEvent(
        job,
        eventKind || "chain_position",
        `位置图「${image.label}」保留原图，布局数据已按图面实际站位视觉反读刷新（2D标注/3D白膜将以图面内容为准）`,
      );
      return true;
    } catch (error) {
      if (job.controller?.signal?.aborted) return false;
      this.addEvent(
        job,
        "warning",
        `位置图「${image.label}」布局视觉反读失败（${error.message}），保留原布局数据，下次运行会重试`,
      );
      return false;
    }
  }

  async validateCameraPreviewLayout(job, segIndex, planDir = null) {
    let plan = null;
    try {
      plan = JSON.parse(
        await fs.readFile(
          path.join(planDir || path.join(JOBS_DIR, job.id), `camera_plan_${String(segIndex + 1).padStart(2, "0")}.json`),
          "utf8",
        ),
      );
    } catch {
      return { ok: true };
    }
    if (!plan?.positionImageId || !plan?.layoutFingerprint) return { ok: true };
    const bound = (job.images || []).find((image) => image.id === plan.positionImageId);
    if (!bound) {
      return { ok: false, reason: "预演绑定的位置关系图已被删除" };
    }
    if (!bound.blockingLayout) {
      return { ok: false, reason: "预演绑定的位置关系图没有布局数据" };
    }
    if (bound.humanConfirmed !== true) {
      return { ok: false, reason: "预演绑定的位置关系图尚未人工确认，3D预演需在确认后使用" };
    }
    if (String(bound.label || "").includes("校验未过")) {
      return { ok: false, reason: "该位置关系图自动视觉校验未通过（站位/人数/朝向不可信），请删除后重跑生成新的位置图再预演" };
    }
    const currentFingerprint = blockingFingerprint(bound.blockingLayout, bound.blockingSceneImageId || null);
    if (currentFingerprint !== plan.layoutFingerprint) {
      return { ok: false, reason: "位置图布局在录制预演之后被修改/重合成过，3D预演与当前2D成品已错位" };
    }
    return { ok: true };
  }

  async runSegmentInner(job, segment, index, promptResult, worker = null, options = {}) {
    // 极速验证渲染（pass="validate"）：只产出用于 vLLM 校验的快速草稿，不走正式档位、不导出输出目录。
    // 开启 fastValidate 后，链循环先跑验证渲染→校验→通过后再以 pass="final" 按正式档位生成正片。
    const validatePass =
      options.pass === "validate" &&
      job.options.engine !== "demo" &&
      job.settings?.generation?.fastValidate === true;
    const genSettings = job.settings?.generation || {};
    // 3D白膜预演运镜参考：任务目录里有 camera_seg_NN 视频且本段无视频接续时，注入为 <Video 1>（幂等，重试不重复加）。
    if (job.options.engine !== "demo" && promptResult && Array.isArray(promptResult.refVideos)) {
      const hasPreviewRef = promptResult.refVideos.some((video) => video?.source === "cameraPreview");
      const hasContinuation = promptResult.refVideos.some((video) => video?.source === "lastVideo");
      if (!hasPreviewRef && !hasContinuation) {
        let previewPath = null;
        for (const ext of CAMERA_REF_EXTENSIONS) {
          const candidate = path.join(JOBS_DIR, job.id, `camera_seg_${String(index + 1).padStart(2, "0")}${ext}`);
          try {
            await fs.access(candidate);
            previewPath = candidate;
            break;
          } catch {
            // 该扩展名无预演视频。
          }
        }
        if (previewPath) {
          const previewCheck = await this.validateCameraPreviewLayout(job, index);
          if (!previewCheck.ok) {
            this.addEvent(
              job,
              "warning",
              `第 ${index + 1} 段跳过3D白膜预演参考：${previewCheck.reason}。如需使用，请在3D预演中按当前布局重新导出`,
            );
          } else {
            promptResult.refVideos = [
              {
                source: "cameraPreview",
                path: previewPath,
                label: "3D白膜预演（运镜参考）",
                durationSeconds: Number(segment.durationSeconds || job.options.defaultDuration || 10),
              },
              ...promptResult.refVideos,
            ];
            promptResult.finalPrompt = `${PREVIEW_REF_HEADER}${promptResult.finalPrompt}`;
            this.addEvent(
              job,
              "status",
              `第 ${index + 1} 段检测到3D白膜预演视频（camera_seg_${String(index + 1).padStart(2, "0")}），已注入为运镜参考`,
            );
          }
        }
      }
    }
    // 动作迁移模式（pipeline=actionMigrate）：把用户上传的原始参考视频按各段时长自动切割，
    // 每段注入完整视频片段作为动作/运镜参考（source="actionMigrate" 走 workflow.js 全长加载），
    // 同时从片段中提取音频轨作为原始音频参考（覆盖 LLM 自动配音）。
    if (
      job.options.engine !== "demo" &&
      job.options.pipeline === "actionMigrate" &&
      promptResult
    ) {
      // 动作迁移模式没有 LLM 环节，promptResult.refVideos 可能是 undefined——
      // 这里补成空数组，保证下面的切割注入逻辑一定会执行（否则会静默跳过、无任何日志）
      if (!Array.isArray(promptResult.refVideos)) {
        promptResult.refVideos = [];
      }
      // 找到 action_ref_video.* 源文件
      let actionRefSrc = null;
      for (const ext of [".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v"]) {
        const candidate = path.join(JOBS_DIR, job.id, `action_ref_video${ext}`);
        try {
          await fs.access(candidate);
          actionRefSrc = candidate;
          break;
        } catch {}
      }
      if (actionRefSrc) {
        // 计算当前段在原始视频中的起始偏移
        let offsetSec = 0;
        for (let k = 0; k < index; k++) {
          offsetSec += Number(job.segments?.[k]?.durationSeconds || job.options.defaultDuration || 10);
        }
        const segDuration = Number(segment.durationSeconds || job.options.defaultDuration || 10);
        // 探测源视频总时长，做容错（不够则循环；超出则截断）
        let probe;
        try {
          probe = await probeVideo(actionRefSrc);
        } catch {
          probe = { durationSeconds: null };
        }
        const totalSec = Number(probe.durationSeconds) || 0;
        let actualOffset = offsetSec;
        if (totalSec > 0 && actualOffset + segDuration > totalSec) {
          if (actualOffset < totalSec) {
            // 剩余不够，但能凑一点，只切到末尾
          } else {
            // 完全超出——循环回开头
            actualOffset = actualOffset % totalSec;
          }
        }
        const segBase = path.join(JOBS_DIR, job.id, "action_segments", `seg_${String(index + 1).padStart(2, "0")}`);
        await fs.mkdir(path.dirname(segBase), { recursive: true });
        const segVideoPath = `${segBase}.mp4`;
        const segAudioPath = `${segBase}.wav`;
        try {
          this.addEvent(
            job,
            "status",
            `第 ${index + 1} 段 [动作迁移] 切割原始参考视频：偏移 ${actualOffset.toFixed(1)}s，时长 ${segDuration}s`,
          );
          await splitVideoSegment(actionRefSrc, actualOffset, segDuration, segVideoPath);
          try {
            await extractAudioFromVideo(segVideoPath, segAudioPath);
          } catch (audioErr) {
            this.addEvent(job, "warning", `第 ${index + 1} 段 [动作迁移] 提取音频失败，本段回退模型自动配音：${audioErr.message}`);
          }
          // 注入 refVideos（放在最前面，最高优先级）
          promptResult.refVideos = [
            {
              source: "actionMigrate",
              path: segVideoPath,
              label: `原始参考·动作迁移（段 ${index + 1}）`,
              durationSeconds: segDuration,
              fullVideo: true,
            },
            ...promptResult.refVideos,
          ];
          // 提示词已在 generateScenePrompt 按官方 R2V 六段式构造（subject_definitions /
          // summary / retention_analysis / detailed_description / overall_soundscape /
          // non_diegetic_music），此处不再叠加 header 前缀，避免重复指令冲突
          // 注入 refAudios（覆盖默认角色音色参考）
          const actionAudios = promptResult.actionAudios || [];
          if (probe.hasAudio !== false) {
            actionAudios.push({ path: segAudioPath, label: `原始参考·音轨（段 ${index + 1}）` });
            promptResult.actionAudios = actionAudios;
          }
          this.addEvent(
            job,
            "status",
            `第 ${index + 1} 段 [动作迁移] 已注入：动作参考视频（${segDuration}s）${probe.hasAudio !== false ? "＋原始音轨" : ""}`,
          );
        } catch (splitErr) {
          this.addEvent(job, "error", `第 ${index + 1} 段 [动作迁移] 切割参考视频失败：${splitErr.message}`);
        }
      } else if (index === 0) {
        // 只在第一段报警，避免每段都报
        this.addEvent(
          job,
          "warning",
          `pipeline=动作迁移但任务目录下未找到 action_ref_video.*，本段按普通流程生成`,
        );
      }
    }
    const workerBaseUrl = worker?.baseUrl || job.settings.comfyui.baseUrl;
    const workerKey = worker?.key || "primary";
    const jobDir = path.join(JOBS_DIR, job.id);
    const segmentIndex = index + 1;
    const outputBaseName = buildSegmentBaseName(
      segment,
      segmentIndex,
      promptResult.mode,
      segment.durationSeconds || job.options.defaultDuration,
    );
    if (job.options.engine === "demo") {
      await sleep(1000);
      const artifacts = await writeDemoArtifacts(jobDir, segmentIndex, segment, promptResult);
      let outputVideoPath = null;
      let outputLastFramePath = null;
      try {
        outputVideoPath = await exportFile(job.settings, job.id, `${outputBaseName}.svg`, artifacts.videoPath);
        outputLastFramePath = await exportFile(job.settings, job.id, `尾帧_${outputBaseName}.svg`, artifacts.lastFramePath);
      } catch (error) {
        this.addEvent(job, "warning", `保存到输出目录失败：${error.message}`);
      }
      return {
        segmentIndex,
        segment,
        engine: "demo",
        outputBaseName,
        prompt: promptResult.finalPrompt,
        mode: promptResult.mode,
        refs: promptResult.refs,
        videoPath: artifacts.videoPath,
        videoUrl: artifacts.videoUrl,
        previewImageUrl: artifacts.videoUrl,
        lastFramePath: artifacts.lastFramePath,
        lastFrameUrl: artifacts.lastFrameUrl,
        outputVideoPath,
        outputLastFramePath,
        startFrameUsed: promptResult.startFrameRequired,
      };
    }

    const client = new ComfyClient(workerBaseUrl);
    const videosDir = path.join(jobDir, "videos");
    const framesDir = path.join(jobDir, "frames");
    await fs.mkdir(videosDir, { recursive: true });
    await fs.mkdir(framesDir, { recursive: true });

    const uploadedRefs = [];
    for (const ref of promptResult.refs) {
      const uploaded = await client.uploadImage(ref.path, `${job.id}_ref${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase() || ".png"}`);
      uploadedRefs.push({ ...ref, ...uploaded });
    }
    const uploadedVideos = [];
    for (const video of promptResult.refVideos || []) {
      if (!video?.path) continue;
      try {
        const uploaded = await client.uploadImage(
          video.path,
          `${job.id}_refvideo${uploadedVideos.length + 1}${path.extname(video.path).toLowerCase() || ".mp4"}`,
        );
        uploadedVideos.push({ ...video, ...uploaded });
      } catch (error) {
        if (isCameraRefSource(video.source)) {
          this.addEvent(
            job,
            "warning",
            `运镜参考视频上传失败，本段按无运镜参考渲染：${error.message}`,
          );
          continue;
        }
        throw error;
      }
    }
    const refAudios = [];
    // 动作迁移模式的原始音轨参考优先放入 refAudios 最前面（workflow.js 最多保留 4 条，
    // slice(0,4) 截断时优先保留原始音轨）
    if (promptResult.actionAudios?.length) {
      for (const asset of promptResult.actionAudios.slice(0, 2)) {
        try {
          const ext = path.extname(asset.path);
          const uploaded = await client.uploadImage(
            asset.path,
            `${job.id}_${sanitizeFileName(asset.label)}${ext}`,
          );
          refAudios.push({ filename: uploaded.filename, label: asset.label });
        } catch (error) {
          this.addEvent(job, "warning", `[动作迁移] 原始音轨上传失败，本段回退模型自动配音：${error.message}`);
        }
      }
    }
    // 角色参考音色作为补充（动作迁移时可能因 4 条上限被截断，属于预期）
    const voiceAudios = (promptResult?.voiceAudios || []).slice(0, Math.max(0, 4 - refAudios.length));
    if (voiceAudios.length) {
      job.voiceRefComfyNames = job.voiceRefComfyNames || {};
      for (const asset of voiceAudios) {
        try {
          const cacheKey = `${workerKey}::${asset.id}`;
          let comfyName = job.voiceRefComfyNames[cacheKey];
          if (!comfyName && workerKey === "primary") {
            comfyName = job.voiceRefComfyNames[asset.id];
          }
          if (comfyName && !(await client.verifyInputFile(comfyName))) {
            comfyName = null;
            this.addEvent(job, "warning", `角色「${asset.label}」的音频缓存已失效（ComfyUI 可能重启过），正在重新上传`);
          }
          if (!comfyName) {
            const uploaded = await client.uploadImage(
              asset.path,
              `${job.id}_${sanitizeFileName(asset.label)}_voice${asset.ext}`,
            );
            comfyName = uploaded.filename;
            job.voiceRefComfyNames[cacheKey] = comfyName;
          }
          refAudios.push({ filename: comfyName, label: asset.label });
        } catch (error) {
          this.addEvent(job, "warning", `角色「${asset.label}」参考音频上传失败，本段该角色由模型自动配音：${error.message}`);
        }
      }
    }
    const replayRender = Boolean(job.options.hqFrom);
    // 二采关闭（quality=fast）＝草稿直出，标记 fastQuality 供高清直出复用为运镜参考。
    // 注意：极速模式下线时曾误删该声明，导致渲染写 replay 文件抛 ReferenceError，此处补回。
    const fastQuality = job.settings?.generation?.quality === "fast";
    let contextLatentClipIndex = null;
    const wantsLatentChain =
      !replayRender &&
      Number(promptResult.contextLatentClipIndex) > 0 &&
      (promptResult.refVideos || []).some((video) => video?.source === "lastVideo");
    if (wantsLatentChain) {
      const clipIndex = Number(promptResult.contextLatentClipIndex);
      const latentName = `clip_${String(clipIndex).padStart(5, "0")}.safetensors`;
      const latentReady = await client
        .verifyOutputFile(latentName, `h3_context/${job.id}`)
        .catch(() => false);
      if (latentReady) {
        contextLatentClipIndex = clipIndex;
        this.addEvent(
          job,
          "status",
          `已启用潜空间接续：直接复用第 ${clipIndex} 段采样输出的潜空间（跳过 mp4 解码与 VAE 重编码的链式损耗）`,
        );
      } else {
        this.addEvent(
          job,
          "warning",
          `第 ${clipIndex} 段的潜空间缓存不可用（旧版本任务或 ComfyUI 重启清空），本段回退像素接续`,
        );
      }
    }
    // 文戏/武戏分流：按 LLM 分段判断的 mode 动态调整融合模型 LoRA 链强度。
    // mystic＝文戏LoRA、wushu＝武戏LoRA、turbo＝加速常驻；动作迁移模式动作由参考视频主导，走中性档。
    const actionMigrating = job.options?.pipeline === "actionMigrate" || job.options?.actionMigrate === true;
    const segmentMode = actionMigrating ? "中性" : promptResult?.mode || segment?.mode || "文戏";
    const loraChain =
      segmentMode === "武戏"
        ? { mystic: 0.15, turbo: 1.0, wushu: 0.6 }
        : segmentMode === "文戏"
          ? { mystic: 0.6, turbo: 1.0, wushu: 0.0 }
          : { mystic: 0.5, turbo: 1.0, wushu: 0.3 };
    const workflow = await buildWorkflow({
      prompt: promptResult.finalPrompt,
      durationSeconds: Number(segment.durationSeconds || job.options.defaultDuration),
      refs: uploadedRefs,
      refVideos: uploadedVideos,
      refAudios,
      jobId: job.id,
      segmentIndex,
      outputBaseName,
      // 极速验证：固定极速草稿直出（不二采不放大），步数/分辨率用验证参数压到最快，
      // 用独立验证模板（validateTemplate，同节点结构的快模板）；正式渲染沿用用户档位。
      quality: validatePass ? "fast" : job.settings?.generation?.quality,
      upscale: validatePass ? false : job.settings?.generation?.upscale === true,
      aspectRatio: job.settings?.generation?.aspectRatio,
      draftMegapixels: validatePass
        ? genSettings.validateMegapixels ?? 0.25
        : job.settings?.generation?.draftMegapixels,
      finalMegapixels: job.settings?.generation?.finalMegapixels,
      draftSteps: validatePass ? genSettings.validateSteps ?? 2 : undefined,
      loraChain: validatePass
        ? { mystic: 0.5, turbo: 1.0, wushu: 0.3 }
        : loraChain,
      contextLatentClipIndex,
      saveLatent: validatePass ? false : !replayRender,
      templateName: validatePass ? genSettings.validateTemplate || undefined : undefined,
      onEvent: (m) => this.addEvent(job, "warning", m),
    });
    const adaptedWorkflow = await this.adaptWorkflowForWorker(job, client, worker, workflow);
    const promptId = await client.submit(adaptedWorkflow);
    this.addEvent(job, "comfy_started", `已提交 ComfyUI 任务 ${promptId}${worker?.suffix || ""}`, { promptId, worker: worker?.name || null, baseUrl: workerBaseUrl });
    const segmentSeconds = Number(segment.durationSeconds || job.options.defaultDuration);
    let history;
    let lastProgressLogAt = 0;
    try {
      history = await client.waitForHistory(promptId, {
        signal: job.controller.signal,
        timeoutMs: estimateSegmentTimeoutMs(
          job.settings,
          segmentSeconds,
          job.options.pipeline === "actionMigrate" ? segmentSeconds : 0,
        ),
        onProgress: (progress) => {
          job.comfyProgress = progress;
          // 节点级进度每 tick 都推 SSE 会导致前端全量重渲染把主线程打满；20 秒记一条保活性即可
          const now = Date.now();
          if (now - lastProgressLogAt > 20000) {
            lastProgressLogAt = now;
            this.addEvent(job, "comfy_progress", `ComfyUI 生成中 ${progress.value}/${progress.max}`, progress);
          }
        },
      });
    } catch (waitError) {
      if (/生成超时/.test(String(waitError.message || ""))) {
        const action = await client.cancelPrompt(promptId);
        this.addEvent(
          job,
          "warning",
          `生成超时，已取消 ComfyUI 任务 ${promptId.slice(0, 8)}（${action}），避免僵尸渲染继续占用 GPU`,
          { promptId, action },
        );
      }
      throw waitError;
    }

    const videoFile = client.findVideo(history.outputs);
    const lastFrameFile = client.findLastFrame(history.outputs);
    if (!videoFile) throw new Error("ComfyUI 没有返回视频文件，请检查 VHS_VideoCombine 输出");

    const videoExt = path.extname(videoFile.filename).toLowerCase() || ".mp4";
    const frameExt = lastFrameFile ? path.extname(lastFrameFile.filename).toLowerCase() : ".png";
    const videoPath = path.join(videosDir, `video_seg_${String(segmentIndex).padStart(2, "0")}${videoExt}`);
    let lastFramePath = null;
    await client.downloadFile(videoFile, videoPath);
    if (lastFrameFile) {
      lastFramePath = path.join(framesDir, `last_frame_seg_${String(segmentIndex).padStart(2, "0")}${frameExt}`);
      await client.downloadFile(lastFrameFile, lastFramePath);
    } else {
      this.addEvent(job, "warning", "未在输出中找到尾帧图，将继续沿用上一段尾帧");
    }

    // 极速验证渲染跳过技术质检：QC 针对最终正片（正式渲染时做），验证视频只用于视觉校验。
    if (!validatePass && job.options.engine !== "demo" && job.settings?.generation?.technicalQc !== false) {
      let qc = null;
      try {
        qc = await runTechnicalQc(videoPath, { expectedSeconds: segmentSeconds });
      } catch (qcError) {
        this.addEvent(job, "warning", `技术质检执行失败，按通过处理：${qcError.message}`);
      }
      if (qc && !qc.ok) {
        this.addEvent(
          job,
          "qc_failed",
          `第 ${segmentIndex + 1} 段技术质检未通过：${qc.issues.join("；")}`,
          qc,
        );
        throw new Error(`技术质检未通过（${qc.issues.join("；")}），自动重试`);
      }
      if (qc) {
        this.addEvent(
          job,
          "qc_passed",
          `第 ${segmentIndex + 1} 段技术质检通过：${qc.durationSeconds.toFixed(1)}s · ${
            qc.hasAudio ? "音轨正常" : "无音轨"
          } · ${(qc.sizeBytes / 1024 / 1024).toFixed(1)}MB · 首中末帧正常`,
          { durationSeconds: qc.durationSeconds, hasAudio: qc.hasAudio, sizeBytes: qc.sizeBytes },
        );
      }
    }

    await fs.writeFile(
      path.join(jobDir, `prompt_seg_${String(segmentIndex).padStart(2, "0")}.txt`),
      promptResult.finalPrompt,
      "utf8",
    );
    await fs.writeFile(
      path.join(jobDir, `replay_seg_${String(segmentIndex).padStart(2, "0")}.json`),
      JSON.stringify(
        {
          prompt: promptResult.finalPrompt,
          refs: (promptResult.refs || []).map((ref) => ({
            source: ref.source,
            label: ref.label,
            path: ref.path,
          })),
          refVideos: (promptResult.refVideos || []).map((video) => ({
            source: video.source,
            path: video.path,
          })),
          voiceAudios: (promptResult.voiceAudios || []).map((audio) => ({
            id: audio.id,
            label: audio.label,
            path: audio.path,
            ext: audio.ext,
          })),
          mode: promptResult.mode,
          durationSeconds: segment.durationSeconds || job.options.defaultDuration,
          draftVideoPath: videoPath,
          fastQuality: Boolean(fastQuality),
        },
        null,
        2,
      ),
      "utf8",
    );
    let outputVideoPath = null;
    let outputLastFramePath = null;
    // 极速验证渲染不导出输出目录（只留任务目录内的验证视频供抽帧校验），正式渲染才导出正片。
    if (!validatePass) {
      try {
        outputVideoPath = await exportFile(job.settings, job.id, `${outputBaseName}${videoExt}`, videoPath);
        if (lastFramePath) {
          outputLastFramePath = await exportFile(job.settings, job.id, `尾帧_${outputBaseName}${frameExt}`, lastFramePath);
        }
      } catch (error) {
        this.addEvent(job, "warning", `保存到输出目录失败：${error.message}`);
      }
    }
    return {
      segmentIndex,
      segment,
      engine: "comfy",
      outputBaseName,
      prompt: promptResult.finalPrompt,
      mode: promptResult.mode,
      refs: promptResult.refs,
      videoPath,
      videoUrl: localUrl(jobDir, path.relative(jobDir, videoPath)),
      previewImageUrl: null,
      lastFramePath,
      lastFrameUrl: lastFramePath ? localUrl(jobDir, path.relative(jobDir, lastFramePath)) : null,
      outputVideoPath,
      outputLastFramePath,
      startFrameUsed: promptResult.startFrameRequired,
      comfyPromptId: promptId,
      isValidatePass: validatePass || undefined,
    };
  }

  resultPublic(result) {
    return {
      segmentIndex: result.segmentIndex,
      engine: result.engine,
      mode: result.mode,
      outputBaseName: result.outputBaseName,
      videoUrl: result.videoUrl,
      previewImageUrl: result.previewImageUrl,
      lastFrameUrl: result.lastFrameUrl,
      lastFramePath: result.lastFramePath,
      tailFrameRepaired: result.tailFrameRepaired,
      outputVideoPath: result.outputVideoPath,
      outputLastFramePath: result.outputLastFramePath,
      startFrameUsed: result.startFrameUsed,
      prompt: result.prompt,
    };
  }
}
