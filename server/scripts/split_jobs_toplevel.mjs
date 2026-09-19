// 期7 一次性机械切分脚本：把 jobs.js 顶层（class 之前）的纯函数按域搬到 server/lib/job/*.js。
// 保证：函数体逐字节搬运（含其上方紧邻 // 注释）；自动补 export；自动算 import（区分 default/namespace/named）；
// 重写 jobs.js＝保留原 import 块 + 新增域文件 import + 从 class 起原样接上。运行前自动备份。用完即删。
import fs from "node:fs";
import path from "node:path";

const LIB = "e:/autoxiaoshuo/server/lib";
const JOBS = path.join(LIB, "jobs.js");
const OUT_DIR = path.join(LIB, "job");
const src = fs.readFileSync(JOBS, "utf8");
const lines = src.split("\n");
const classStart = lines.findIndex((l) => l.startsWith("export class JobManager"));
if (classStart < 0) throw new Error("找不到 class 起点");

// —— 解析顶层 import：name -> {spec, kind} ——
const meta = new Map(); // name -> {spec, kind:'default'|'namespace'|'named'}
const importRe = /^import\s+(?:\*\s+as\s+(\w+)|(\w+)|\{([^}]+)\})\s+from\s+["']([^"']+)["']/gm;
for (const m of src.matchAll(importRe)) {
  const spec = m[4];
  if (m[1]) meta.set(m[1], { spec, kind: "namespace" });
  else if (m[2]) meta.set(m[2], { spec, kind: "default" });
  else for (const p of m[3].split(",")) { const n = p.trim().split(/\s+as\s+/).pop().trim(); if (n) meta.set(n, { spec, kind: "named" }); }
}

// —— 顶层函数边界（0 缩进 function 声明），start 向上并入紧邻 // 注释 ——
const decls = [];
for (let i = 0; i < classStart; i += 1) {
  const m = lines[i].match(/^(?:export )?(?:async )?function (\w+)/);
  if (m) decls.push({ name: m[1], declLine: i });
}
for (const d of decls) {
  let start = d.declLine;
  while (start - 1 >= 0 && lines[start - 1].trim().startsWith("//")) start -= 1;
  d.start = start;
}
for (let k = 0; k < decls.length; k += 1) {
  decls[k].end = k + 1 < decls.length ? decls[k + 1].start : classStart;
}

// —— 安全闸：import 块与 class 之间只能有函数声明/注释/空行 ——
const fnDeclLines = new Set(decls.flatMap((d) => { const r = []; for (let i = d.start; i < d.end; i += 1) r.push(i); return r; }));
let lastImportLine = -1;
for (let i = 0; i < classStart; i += 1) if (/^import\b/.test(lines[i])) lastImportLine = i;
for (let i = lastImportLine + 1; i < classStart; i += 1) {
  const t = lines[i].trim();
  if (t === "" || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
  if (fnDeclLines.has(i)) continue;
  throw new Error(`区域含非函数顶层语句（行 ${i + 1}）：${lines[i]}`);
}

const fnByName = new Map(decls.map((d) => [d.name, d]));
const fnNames = new Set(decls.map((d) => d.name));
for (const d of decls) {
  d.body = lines.slice(d.start, d.end).join("\n");
  d.extNames = [...meta.keys()].filter((n) => new RegExp(`\\b${n}\\b`).test(d.body) && !fnNames.has(n));
  d.fnRefs = [...fnNames].filter((n) => n !== d.name && new RegExp(`\\b${n}\\b`).test(d.body));
}

const DOMAINS = {
  "comfy.js": ["sleep", "waitForComfyReady", "estimateSegmentTimeoutMs"],
  "chains.js": ["sceneKeyOf", "sceneReallyChanges", "matchSceneImage", "buildSceneChains", "isCameraRefSource", "extractSpatialBrief"],
  "io.js": ["sanitizeFileName", "buildSegmentBaseName", "exportFile", "localUrl", "persistRelationAnchor", "assetAliases", "assetAlreadyExists", "normalizeAppearance", "characterImageStale"],
  "dialogue.js": ["cleanDialogueText", "countEffectiveDialogueChars", "dialogueBudgetLimit", "dialogueBudgetIssue", "dialogueDeliveryIssue", "isVoiceLabelName", "collectCastNames", "isGenericCharacterName", "resolveSegmentCharacters", "foreignCharacterName", "normalizeCharacterPositions", "normalizeStateChanges", "stripVoiceoverMark", "dialogueFieldsFor", "syncDialogueFields", "segmentUnitCount", "normalizeDialogueText", "ensureVoiceoverMarks", "shortLabelText"],
  "segmentation.js": ["clamp", "mergeTinySegments", "normalizeShots"],
  "promptChecks.js": ["promptLengthInfo", "meetsPromptMinimum", "findStaticAppearanceIssues", "findPoseContradictions", "sanitizeReverseCowgirlTerms", "sanitizeStaticAppearance", "findMissingDialogue", "contentFitIssue", "checkPromptLogic"],
  "tailFrame.js": ["applyTailFrameRevision", "propCheckBlock", "transitionCheckBlock", "validateTailFrame", "classifyTailMismatch", "checkTailDifferentiation"],
  "processCheck.js": ["validateSegmentProcess"],
};
const assigned = new Set(Object.values(DOMAINS).flat());
for (const d of decls) if (!assigned.has(d.name)) throw new Error(`未归域：${d.name}`);
for (const n of assigned) if (!fnNames.has(n)) throw new Error(`域里有不存在的函数：${n}`);
const nameToDomain = new Map();
for (const [file, names] of Object.entries(DOMAINS)) for (const n of names) nameToDomain.set(n, file);

const relSpec = (spec) => (spec.startsWith("./") ? "../" + spec.slice(2) : spec);
fs.mkdirSync(OUT_DIR, { recursive: true });
const HEADER = "// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。\n";

function buildImports(names, ownFile) {
  const here = new Set(names);
  const extDefault = new Map(); // "name|spec" -> true
  const extNamespace = new Map();
  const namedBySpec = new Map();
  const crossByFile = new Map();
  for (const n of names) {
    const d = fnByName.get(n);
    for (const en of d.extNames) {
      const { spec, kind } = meta.get(en);
      const rs = relSpec(spec);
      if (kind === "default") extDefault.set(`${en}|${rs}`, { name: en, spec: rs });
      else if (kind === "namespace") extNamespace.set(`${en}|${rs}`, { name: en, spec: rs });
      else { if (!namedBySpec.has(rs)) namedBySpec.set(rs, new Set()); namedBySpec.get(rs).add(en); }
    }
    for (const cn of d.fnRefs) {
      const cd = nameToDomain.get(cn);
      if (cd && cd !== ownFile && !here.has(cn)) {
        if (!crossByFile.has(cd)) crossByFile.set(cd, new Set());
        crossByFile.get(cd).add(cn);
      }
    }
  }
  const out = [];
  for (const { name, spec } of extDefault.values()) out.push(`import ${name} from "${spec}";`);
  for (const { name, spec } of extNamespace.values()) out.push(`import * as ${name} from "${spec}";`);
  for (const [spec, set] of [...namedBySpec.entries()].sort()) out.push(`import { ${[...set].sort().join(", ")} } from "${spec}";`);
  for (const [cd, set] of [...crossByFile.entries()].sort()) out.push(`import { ${[...set].sort().join(", ")} } from "./${cd}";`);
  return out;
}

for (const [file, names] of Object.entries(DOMAINS)) {
  const imports = buildImports(names, file);
  const bodies = names.map((n) => {
    const d = fnByName.get(n);
    const declText = lines[d.declLine];
    if (declText.startsWith("export ")) return d.body.replace(/\s+$/, "");
    const comment = lines.slice(d.start, d.declLine).join("\n");
    const rest = lines.slice(d.declLine, d.end).join("\n").replace(/\s+$/, "");
    return (comment ? comment + "\n" : "") + "export " + rest;
  });
  const out = HEADER + (imports.length ? imports.join("\n") + "\n" : "") + "\n" + bodies.join("\n\n") + "\n";
  fs.writeFileSync(path.join(OUT_DIR, file), out, "utf8");
}

// —— 重写 jobs.js ——
const classBody = lines.slice(classStart).join("\n");
const jobsNeeds = decls.filter((d) => new RegExp(`\\b${d.name}\\b`).test(classBody)).map((d) => d.name);
const jobsByFile = new Map();
for (const n of jobsNeeds) { const f = nameToDomain.get(n); if (!jobsByFile.has(f)) jobsByFile.set(f, []); jobsByFile.get(f).push(n); }
const newImports = [];
for (const f of Object.keys(DOMAINS)) {
  if (!jobsByFile.has(f)) continue;
  newImports.push(`import { ${[...jobsByFile.get(f)].sort().join(", ")} } from "./job/${f}";`);
}
const importOnly = lines.slice(0, lastImportLine + 1);
const rewritten = importOnly.join("\n") + "\n" + newImports.join("\n") + "\n\n" + classBody;

fs.writeFileSync(JOBS + ".pre_p7", src, "utf8");
fs.writeFileSync(JOBS, rewritten, "utf8");
console.log("域文件：", Object.entries(DOMAINS).map(([f, n]) => `${f}(${n.length})`).join("  "));
console.log("jobs.js 新 import：\n" + newImports.join("\n"));
console.log("jobs.js 行数：", lines.length, "→", rewritten.split("\n").length);
