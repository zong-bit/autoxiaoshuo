// 临时：从 AICC 日志的所有解码字符串里，为每个顶层函数挑最完整的定义。用完即删。
import fs from "node:fs";

const LOGS = [
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260908T235023/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260907T175715/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260907T135538/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
];

// 目标：期7 切分前的 56 个顶层函数
const NAMES = ["sleep","waitForComfyReady","sceneKeyOf","sceneReallyChanges","matchSceneImage","buildSceneChains","estimateSegmentTimeoutMs","isCameraRefSource","extractSpatialBrief","clamp","sanitizeFileName","cleanDialogueText","contentFitIssue","countEffectiveDialogueChars","dialogueBudgetLimit","dialogueBudgetIssue","dialogueDeliveryIssue","isVoiceLabelName","collectCastNames","isGenericCharacterName","resolveSegmentCharacters","foreignCharacterName","normalizeCharacterPositions","normalizeStateChanges","stripVoiceoverMark","dialogueFieldsFor","syncDialogueFields","segmentUnitCount","shortLabelText","mergeTinySegments","ensureVoiceoverMarks","normalizeShots","promptLengthInfo","meetsPromptMinimum","findStaticAppearanceIssues","normalizeDialogueText","findMissingDialogue","findPoseContradictions","sanitizeReverseCowgirlTerms","sanitizeStaticAppearance","checkPromptLogic","applyTailFrameRevision","propCheckBlock","transitionCheckBlock","validateTailFrame","classifyTailMismatch","checkTailDifferentiation","validateSegmentProcess","buildSegmentBaseName","exportFile","localUrl","persistRelationAnchor","assetAliases","assetAlreadyExists","normalizeAppearance","characterImageStale"];

function decodeAllStrings(s) {
  const out = [];
  // 扫描所有 "..." JSON 字符串值（粗略：找 : " 起始，向后找未转义收尾）
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '"') continue;
    let k = i - 1;
    while (k >= 0 && /\s/.test(s[k])) k -= 1;
    if (k < 0 || s[k] !== ":") continue;
    let end = -1;
    for (let j = i + 1; j < s.length; j += 1) {
      if (s[j] === '"') {
        let b = 0, p = j - 1;
        while (p >= 0 && s[p] === "\\") { b += 1; p -= 1; }
        if (b % 2 === 0) { end = j; break; }
      }
    }
    if (end < 0) continue;
    try { const d = JSON.parse(s.slice(i, end + 1)); if (d.length > 20) out.push(d); } catch {}
    i = end;
  }
  return out;
}

const allStrings = [];
for (const L of LOGS) { try { allStrings.push(...decodeAllStrings(fs.readFileSync(L, "utf8"))); } catch {} }
const haystack = allStrings.join("\n\u0000\n");

function extractFn(name) {
  const key = `function ${name}(`;
  let best = null;
  for (const d of allStrings) {
    let idx = 0;
    for (;;) {
      const i = d.indexOf(key, idx);
      if (i < 0) break;
      idx = i + 1;
      const body = d.slice(i);
      const m = body.match(/^function \w+\([\s\S]*?\n\}/);
      if (m && (!best || m[0].length > best.length)) best = m[0];
    }
  }
  return best;
}

const found = {};
const missing = [];
for (const n of NAMES) {
  const f = extractFn(n);
  if (f) found[n] = f; else missing.push(n);
}
fs.writeFileSync("e:/autoxiaoshuo/server/scripts/log_fns.json", JSON.stringify(found, null, 1), "utf8");
console.log(`覆盖 ${Object.keys(found).length}/${NAMES.length}`);
if (missing.length) console.log("日志缺失（需用 HEAD 兜底）：", missing.join(", "));
// 特别检查 validateTailFrame 是否含 transitionCheckBlock 调用（Phase6 版特征）
if (found.validateTailFrame) console.log("validateTailFrame 含 transitionCheckBlock 调用:", found.validateTailFrame.includes("transitionCheckBlock("), "含 propCheckBlock 调用:", found.validateTailFrame.includes("propCheckBlock("));
