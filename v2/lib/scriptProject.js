// 「剧本化」独立流程（2026-10-20 用户定：单独做一条剧本化流程，试用 Toonflow 那套方法）。
//
// 与视频流水线**完全分开**：不读 segments、不出图/出片；只产文本。
// 数据落在 v2/data/scr-<id>/（任务目录同级，listJobs 会跳过 scr- 前缀）。
//
// 阶段（每步都要用户确认才进下一步）：
//   ① events   章节事件表（一章一行七字段 + 逐章补充）
//   ② skeleton 故事骨架 + 分集大纲（恰好 N 集）
//   ③ strategy 改编策略（3–5 条可执行原则）
//   ④ episodes 逐集剧本（一次一集，上一集确认后才写下一集）
//
// 铁律：程序只做结构（阶段状态、文件落盘、上下文装配、gating）；
//   内容判断全在 prompt（prompts/agents/script.*.txt）；失败如实报，不造占位。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR, PROMPTS_DIR, jobDir, stateFile, sessionFile, sessionsDir } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { loadSettings } from "./settings.js";
import { logEvent } from "./log.js";
import { checkDialogueFidelity, extractSourceQuotes, pairAdaptations, combineDifferences, normText, analyzeOrder } from "./dialogueFidelity.js";
// 节奏观察：只统计"变化点铺在多少秒上"，作为提醒随产物返回；不改剧本、不阻断确认。
import { checkPacing } from "./pacingNote.js";
import { extractJson } from "./extractJson.js";
import { stripAuthorNotes } from "./sourceText.js";

export const SCRIPT_PREFIX = "scr-";
const PROJECT_FILE = "project.json";
const SOURCE_FILE = "source.txt";
const PROMPTS = {
  events: "script.events.txt",
  skeleton: "script.skeleton.txt",
  strategy: "script.strategy.txt",
  episode: "script.episode.txt",
};
export const STAGE_LABELS = { events: "章节事件", skeleton: "故事骨架", strategy: "改编策略", episodes: "逐集剧本" };
const STAGE_KEYS = ["events", "skeleton", "strategy", "episodes"];
const MAX_SOURCE_CHARS = 100000; // 单次喂原文的上限（超出如实拒绝，不截断冒充读完）

// 进程内"正在跑"的项目（防重复触发；不落盘）。
const RUNNING = new Set();

export function isValidScriptId(id) {
  return /^scr-[0-9a-z]{6,}$/i.test(String(id || ""));
}

function newId() {
  return `${SCRIPT_PREFIX}${crypto.randomBytes(5).toString("hex")}`;
}

// **集数"待定"形态的迁移**（用户 2026-10-26：「这不还是显示 5 集吗」）：
//   集数由骨架那步定 ⇒ 创建时**不该先摆出 N 个集卡片**，更不该把"初估 5 集"当结论显示。
//   老项目（初估就建了 5 个空集、骨架还没确认）读到时统一改成：episodes=0（待定）+ estimatedEpisodes=5（只作参考）。
function migrateEpisodesPending(p) {
  const input = p?.input;
  const st = p?.stages?.episodes;
  if (!input || !st) return false;
  const items = Array.isArray(st.items) ? st.items : [];
  const source = String(input.episodesSource || "");
  // 人亲手定的集数、或骨架已定稿、或已有集产物 → 一律不动。
  if (source === "user" || source === "skeleton") return false;
  if (p?.stages?.skeleton?.status === "confirmed") return false;
  if (items.some((it) => it?.file)) return false;
  let changed = false;
  if (input.episodes && !input.estimatedEpisodes) { input.estimatedEpisodes = input.episodes; changed = true; }
  if (input.episodes) { input.episodes = 0; changed = true; }
  if (!source) { input.episodesSource = "initial-estimate"; changed = true; }
  if (input.estimatedEpisodes) {
    input.planBasis = `初估 ${input.estimatedEpisodes} 集（按原文句数粗估，仅参考；集数以骨架的分集大纲为准）`;
  }
  if (items.length) { st.items = []; st.status = "pending"; changed = true; }
  return changed;
}

async function readProject(id) {
  try {
    const text = await fs.readFile(stateFile(id, PROJECT_FILE), "utf8");
    const project = JSON.parse(text);
    if (migrateEpisodesPending(project)) await writeProject(id, project).catch(() => {});
    return { ok: true, project };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, notFound: true, error: "项目不存在" };
    return { ok: false, error: `读不到 project.json：${String(error?.message || error)}` };
  }
}

async function writeProject(id, project) {
  const next = { ...project, updatedAt: new Date().toISOString() };
  await fs.writeFile(stateFile(id, PROJECT_FILE), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function stageOf(project, key) {
  return project?.stages?.[key] || null;
}

// 当前应该做哪一步（给客户端显示；顺序推导，不落盘）。
export function nextAction(project) {
  const st = project?.stages || {};
  if (!st.events || st.events.status !== "confirmed") return { stage: "events", episode: 0 };
  if (!st.skeleton || st.skeleton.status !== "confirmed") return { stage: "skeleton", episode: 0 };
  if (!st.strategy || st.strategy.status !== "confirmed") return { stage: "strategy", episode: 0 };
  const items = Array.isArray(st.episodes?.items) ? st.episodes.items : [];
  // 集数还没定（骨架没给出分集表）→ 仍是"逐集剧本"这一步，但还没集可跑；不能算 done。
  if (!items.length) return { stage: "episodes", episode: 0 };
  const nextEp = items.find((it) => it.status !== "confirmed");
  if (nextEp) return { stage: "episodes", episode: Number(nextEp.index) };
  return { stage: "done", episode: 0 };
}

export async function listScriptProjects() {
  let entries = [];
  try { entries = await fs.readdir(DATA_DIR, { withFileTypes: true }); } catch { entries = []; }
  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !String(entry.name).startsWith(SCRIPT_PREFIX)) continue;
    const read = await readProject(entry.name).catch(() => ({ ok: false }));
    if (!read.ok) continue;
    const p = read.project;
    items.push({
      id: p.id,
      title: p.title,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      input: p.input,
      next: nextAction(p),
      stages: Object.fromEntries(STAGE_KEYS.map((key) => {
        const st = p.stages?.[key] || {};
        if (key === "episodes") {
          const list = Array.isArray(st.items) ? st.items : [];
          return [key, { label: STAGE_LABELS[key], status: st.status || "pending", done: list.filter((i) => i.status === "confirmed").length, total: list.length }];
        }
        return [key, { label: STAGE_LABELS[key], status: st.status || "pending", error: st.error || "" }];
      })),
    });
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { ok: true, dir: DATA_DIR, count: items.length, items };
}

// 分析用的原文：去掉文末「创作说明 / 作者说明」这类非剧情章节（**原文文件本身不动**）。
//   见 lib/sourceText.js：整段复制常把作者说明一起带进来，里面的引号会被当台词、意图会被当事实。
async function readSourceForAnalysis(id) {
  const raw = await fs.readFile(stateFile(id, SOURCE_FILE), "utf8").catch(() => "");
  return stripAuthorNotes(raw);
}

export async function getScriptProject(id) {
  if (!isValidScriptId(id)) return { ok: false, error: `id 非法：${id}（剧本项目 id 形如 scr-<hex>）` };
  const read = await readProject(id);
  if (!read.ok) return read;
  const p = read.project;
  const source = await readSourceForAnalysis(id);
  const outputs = {};
  // 先把每集正文读齐：判断"缺失"必须看其他集有没有出现——跨集分配的台词不算丢，
  // 否则第 2 集会把"本来就属于第 1 集"的台词列成缺失，让模型重复补一遍。
  const epItems = (p.stages?.episodes?.items || []).filter((it) => it.file);
  const epTexts = [];
  for (const it of epItems) epTexts.push(await fs.readFile(stateFile(id, it.file), "utf8").catch(() => ""));
  // 跨集重复检查：长度 ≥6 的原文台词落在哪几集里；同一句出现在两集＝写串了范围。
  const strongQuotes = extractSourceQuotes(source)
    .map((q, i) => ({ i, key: normText(q) }))
    .filter((x) => x.key.length >= 6);
  const epSets = epTexts.map((t) => {
    const k = normText(t);
    return new Set(strongQuotes.filter((x) => k.includes(x.key)).map((x) => x.i));
  });
  outputs.episodes = [];
  for (let i = 0; i < epItems.length; i += 1) {
    const it = epItems[i];
    const text = epTexts[i];
    let dialogue = it.dialogue || (text ? checkDialogueFidelity(source, text) : null);
    if (dialogue) {
      const adaptations = Array.isArray(dialogue.adaptations)
        ? dialogue.adaptations
        : pairAdaptations(dialogue.invented || [], source);
      const otherNorm = epTexts.filter((_, j) => j !== i).map(normText).join("");
      const missing = (dialogue.missing || []).filter((q) => {
        const key = normText(q);
        return !key || !otherNorm.includes(key);
      });
      // 与前面各集重复的台词（结构事实，不判断对错，只如实标出来）。
      const overlapWith = [];
      const overlapKeys = new Set();
      for (let j = 0; j < i; j += 1) {
        for (const k of epSets[j]) {
          if (!epSets[i].has(k)) continue;
          overlapKeys.add(k);
          if (!overlapWith.includes(Number(epItems[j].index))) overlapWith.push(Number(epItems[j].index));
        }
      }
      dialogue = {
        ...dialogue, adaptations, missing,
        differences: combineDifferences(adaptations, missing),
        // 覆盖率按"全剧都缺的缺失"重算：别的集已经说过的台词不该算这集漏掉。
        coverage: dialogue.sourceQuotes
          ? Number(((dialogue.sourceQuotes - missing.length) / dialogue.sourceQuotes).toFixed(3))
          : 1,
        // 跨集重复 + 台词顺序（往回跳）——只报告，不改产物。
        overlap: { count: overlapKeys.size, with: overlapWith },
        order: analyzeOrder(source, text),
      };
    }
    // 节奏观察随读取一起返回（旧集没有存过就现算一次）——给人看，也给下一次修改意见当参考。
    const pacing = it.pacing || (text ? checkPacing(text, p.input?.seconds) : null);
    outputs.episodes.push({ index: it.index, status: it.status, file: it.file, text, note: it.note || "", dialogue, pacing });
  }
  for (const key of STAGE_KEYS) {
    if (key === "episodes") continue;
    const rel = p.stages?.[key]?.file;
    outputs[key] = rel ? await fs.readFile(stateFile(id, rel), "utf8").catch(() => "") : "";
  }
  // 全剧台词覆盖（把已生成的所有集合起来比对原文）：单集缺的可能只是留给别的集，只有全剧合起来才算数。
  const allEpisodes = [];
  for (const it of p.stages?.episodes?.items || []) {
    if (!it.file) continue;
    allEpisodes.push(await fs.readFile(stateFile(id, it.file), "utf8").catch(() => ""));
  }
  const dialogueOverall = allEpisodes.length ? checkDialogueFidelity(source, allEpisodes.join("\n")) : null;
  return { ok: true, project: p, next: nextAction(p), outputs, dialogueOverall };
}

// 自动排集（用户 2026-10-26：**不要再先问用户"几集、每集多长"**）：
//   只做**初估**（结构统计：句数 × 每句约 3.5 秒，动作/台词混排的粗估）→ 按每集目标 180 秒粗切。
//   **最终集数以骨架那步的「分集大纲」为准**（见 syncFromSkeleton）：模型按事件量自己定几集，
//   程序只按它写下的结构重建集条目——不再用这个估算值硬套。
function autoPlan(story) {
  const sentences = String(story || "").split(/[。！？!?…\n]+/).map((s) => s.trim()).filter(Boolean).length;
  const totalSeconds = Math.max(60, Math.round(sentences * 3.5));
  const seconds = 180;
  const episodes = Math.max(1, Math.min(200, Math.ceil(totalSeconds / seconds)));
  return { episodes, seconds, sentences, totalSeconds, basis: `${sentences} 句 × 3.5 秒 ≈ ${totalSeconds} 秒 → 每集 ${seconds} 秒粗估 ${episodes} 集（初估，集数以骨架分集大纲为准）` };
}

export async function createScriptProject({ title, source, episodes, seconds, style, aspect } = {}) {
  const story = String(source || "").trim();
  if (!story) return { ok: false, error: "缺原文：把要改编的小说/故事正文贴进来（source 必填）" };
  if (story.length > MAX_SOURCE_CHARS) {
    return { ok: false, error: `原文 ${story.length} 字符，超过单次上限 ${MAX_SOURCE_CHARS}——请先截到本次要改编的范围（不要截断后冒充读完整本）` };
  }
  const auto = autoPlan(story);
  const totalRaw = Number(episodes);
  const secsRaw = Number(seconds);
  // 集数**不先定**（用户 2026-10-26）：只有人显式给了合法集数才建集条目；否则留"待定"，
  //   等骨架那步的「分集大纲」定稿后再建（`auto.episodes` 只作参考值，落进 estimatedEpisodes）。
  const userTotal = Number.isInteger(totalRaw) && totalRaw >= 1 && totalRaw <= 200 ? totalRaw : 0;
  const autoPlanned = userTotal === 0;
  const total = autoPlanned ? 0 : userTotal;
  const estimated = autoPlanned ? auto.episodes : 0;
  const secs = Number.isFinite(secsRaw) && secsRaw > 0 ? secsRaw : auto.seconds;
  const id = newId();
  await fs.mkdir(jobDir(id), { recursive: true });
  await fs.writeFile(stateFile(id, SOURCE_FILE), story, "utf8");
  const now = new Date().toISOString();
  const project = {
    id,
    title: String(title || "").trim() || `未命名剧本 ${id.slice(-4)}`,
    createdAt: now,
    updatedAt: now,
    input: {
      episodes: total,
      // 初估值（只作配置参考，界面显示为"待定/初估"；骨架定稿后 episodes 才是真数）
      estimatedEpisodes: estimated,
      seconds: Math.round(secs),
      autoPlanned,
      // 集数来源：user（人指定）/ initial-estimate（待定，骨架那步定稿）/ skeleton（已定稿）
      episodesSource: autoPlanned ? "initial-estimate" : "user",
      planBasis: autoPlanned ? auto.basis : "用户指定",
      style: String(style || "").trim(),
      aspect: String(aspect || "").trim(),
      sourceChars: story.length,
    },
    stages: {
      events: { status: "pending", file: "", note: "", error: "", startedAt: "", finishedAt: "" },
      skeleton: { status: "pending", file: "", note: "", error: "", startedAt: "", finishedAt: "" },
      strategy: { status: "pending", file: "", note: "", error: "", startedAt: "", finishedAt: "" },
      episodes: { status: "pending", items: total ? Array.from({ length: total }, (_, i) => ({ index: i + 1, status: "pending", file: "", note: "", error: "", finishedAt: "" })) : [] },
    },
  };
  await writeProject(id, project);
  await logEvent(id, {
    type: "script", phase: "created", title: project.title,
    episodes: total || null, estimatedEpisodes: estimated || null, seconds: Math.round(secs),
    sourceChars: story.length, autoPlanned, planBasis: project.input.planBasis,
  });
  return { ok: true, project };
}

// 从骨架的分集表里取出本集那一行（连同表头）：【本集大纲】要以**单集范围**的形式喂进去，
// 否则模型面对整张骨架表，容易把前后集的内容一起写进这一集。
function episodeOutlineRow(skeleton, episode) {
  const lines = String(skeleton || "").split(/\r?\n/);
  const isRow = (l) => l.trim().startsWith("|");
  const header = lines.find((l) => isRow(l) && /^\|\s*集号\s*\|/.test(l.trim())) || "";
  const row = lines.find((l) => {
    if (!isRow(l)) return false;
    const cells = l.split("|").map((s) => s.trim());
    return /^\d+$/.test(cells[1] || "") && Number(cells[1]) === Number(episode);
  }) || "";
  if (!row) return "";
  const sep = header ? header.replace(/[^|]+/g, "---") : "";
  return [header, sep, row.trim()].filter(Boolean).join("\n");
}

// —— 集数由**骨架那一步**定（用户 2026-10-26 选的口径）——
//   程序只认模型写下的结构：`本片集数：N` + 分集表恰好 N 行（集号 1..N 连续）。
//   对不上就如实失败/如实标注，**不替它编一个集数**；也不做剧情判断，只数结构。
function parseSkeletonEpisodes(text) {
  const t = String(text || "");
  const m = t.match(/本片集数\s*[：:]\s*(\d{1,3})/);
  if (!m) return { ok: false, error: "骨架里没有「本片集数：N」这一行（分集大纲那节第一行；让骨架重跑补上）" };
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > 200) return { ok: false, error: `「本片集数」必须是 1~200 的整数（读到「${m[1]}」）` };
  const rows = t.split(/\r?\n/).filter((l) => {
    const s = l.trim();
    if (!s.startsWith("|")) return false;
    const cells = s.split("|").map((x) => x.trim());
    return /^\d+$/.test(cells[1] || "");
  });
  if (rows.length !== n) {
    return { ok: false, error: `「本片集数：${n}」和分集表的 ${rows.length} 行对不上——让骨架重跑，把两者改成一致` };
  }
  const idx = rows.map((l) => Number(l.split("|").map((x) => x.trim())[1]));
  const expected = Array.from({ length: n }, (_, i) => i + 1);
  if (idx.join(",") !== expected.join(",")) {
    return { ok: false, error: `分集表的集号不是从 1 连续到 ${n}（读到 ${idx.join("、")}）` };
  }
  return { ok: true, episodes: n };
}

// 按骨架写的集数重建 episode 条目（只搬结构：集号/状态；已产出的集原样保留，不删）。
function syncFromSkeleton(project, text) {
  const plan = parseSkeletonEpisodes(text);
  if (!plan.ok) return plan;
  const st = project.stages.episodes;
  const items = Array.isArray(st.items) ? st.items : [];
  const produced = items.filter((it) => it?.file);
  if (produced.length && plan.episodes < items.length) {
    return { ok: false, error: `骨架写的是 ${plan.episodes} 集，但现在有 ${produced.length} 集产物——不自动减集（先处理掉多出来的集再重跑骨架）` };
  }
  const next = Array.from({ length: plan.episodes }, (_, i) => {
    const prev = items.find((it) => Number(it.index) === i + 1 && it.file);
    return prev || { index: i + 1, status: "pending", file: "", note: "", error: "", finishedAt: "" };
  });
  const changed = next.length !== items.length;
  st.items = next;
  if (st.status === "confirmed" || st.status === "ready") {
    st.status = next.every((x) => x.status === "confirmed") ? "confirmed" : "pending";
  }
  project.input.episodes = plan.episodes;
  project.input.episodesSource = "skeleton";
  project.input.planBasis = `骨架定稿 ${plan.episodes} 集（每集约 ${project.input.seconds} 秒；原文 ${project.input.sourceChars} 字符）`;
  return { ok: true, episodes: plan.episodes, changed };
}

// —— 阶段装配：只拼材料，不判断内容 ——
async function buildStageInput(project, stageKey, episode) {
  const id = project.id;
  const source = await readSourceForAnalysis(id);
  // 配置口径（用户 2026-10-26）：**集数由骨架那步定**，所以前两步给的是"初估/可调"，
  //   骨架定稿之后再跑的策略/逐集才把集数当硬约束。
  const cfgBase = (project.input.style ? `；风格：${project.input.style}` : "")
    + (project.input.aspect ? `；画幅：${project.input.aspect}` : "");
  const cfgInitial = (stageKey === "events" || stageKey === "skeleton")
    ? `【配置】每集目标 ${project.input.seconds} 秒（2–3 分钟）；`
      + `**集数由你（骨架那步）按章节事件量与节奏决定**`
      + (project.input.episodesSource === "skeleton"
        ? `（上一次骨架定的是 ${project.input.episodes} 集；这次可以改，改了要在「七、风险与待确认项」写明理由）`
        : `（程序按原文量初估约 ${Number(project.input.estimatedEpisodes) || 1} 集，只是参考，可上可下，调整理由写进「七、风险与待确认项」）`)
      + cfgBase
    : "";
  const cfg = cfgInitial || `【配置】共 ${project.input.episodes} 集（已由骨架的「分集大纲」定稿），单集目标 ${project.input.seconds} 秒${cfgBase}`;
  const readStage = async (key) => {
    const rel = project.stages?.[key]?.file;
    return rel ? await fs.readFile(stateFile(id, rel), "utf8").catch(() => "") : "";
  };
  if (stageKey === "events") {
    return { system: await fs.readFile(path.join(PROMPTS_DIR, "agents", PROMPTS.events), "utf8"), facts: [`【原文】\n${source}`, cfg] };
  }
  const events = await readStage("events");
  if (stageKey === "skeleton") {
    return {
      system: await fs.readFile(path.join(PROMPTS_DIR, "agents", PROMPTS.skeleton), "utf8"),
      facts: [`【章节事件表】\n${events}`, cfg],
    };
  }
  const skeleton = await readStage("skeleton");
  if (stageKey === "strategy") {
    return {
      system: await fs.readFile(path.join(PROMPTS_DIR, "agents", PROMPTS.strategy), "utf8"),
      facts: [`【章节事件表】\n${events}`, `【故事骨架与分集大纲】\n${skeleton}`, cfg],
    };
  }
  // 逐集：策略 + 骨架 + 事件 + 上一集结尾 + 原文（原文只在体积允许时带，避免把上下文撑爆）
  const strategy = await readStage("strategy");
  const items = Array.isArray(project.stages?.episodes?.items) ? project.stages.episodes.items : [];
  const prev = items.find((it) => Number(it.index) === Number(episode) - 1);
  const prevText = prev?.file ? await fs.readFile(stateFile(id, prev.file), "utf8").catch(() => "") : "";
  const facts = [
    `【本集】第 ${episode} 集（共 ${project.input.episodes} 集）`,
    ...(episodeOutlineRow(skeleton, episode)
      ? [`【本集大纲（只写这一行覆盖的范围；写到「结束点与期待/收束」为止）】\n${episodeOutlineRow(skeleton, episode)}`]
      : []),
    `【改编策略】\n${strategy}`,
    `【故事骨架与分集大纲】\n${skeleton}`,
    `【章节事件表】\n${events}`,
    `【上一集结尾】\n${prevText ? prevText.slice(-1200) : "（第 1 集，没有上一集）"}`,
    cfg,
  ];
  // 重跑某一集时，把程序对**上一版**的结构观察带上：观察语气、明确"不是修改要求"——
  //   让模型自己判断密度是否合适，而不是程序下命令（用户 2026-11-02：一说就改会毁掉有意的留白）。
  const current = items.find((it) => Number(it.index) === Number(episode));
  const pace = current?.pacing;
  const paceNotes = Array.isArray(pace?.notes) ? pace.notes.filter(Boolean) : [];
  if (paceNotes.length) {
    facts.push(`【程序对上一版的结构观察（只是观察，不是修改要求；你可以判断后决定是否调整）】\n`
      + `上一版目标 ${pace.targetSeconds ?? "（未设）"} 秒，约 ${pace.beats ?? 0} 个变化点`
      + `${pace.secondsPerBeat ? `，平均 ${pace.secondsPerBeat} 秒一次` : ""}。\n`
      + paceNotes.map((n) => `- ${n}`).join("\n"));
  }
  const usedWithoutSource = facts.reduce((n, f) => n + String(f).length, 0);
  if (source.length + usedWithoutSource <= 90000) facts.push(`【原文（本集范围参考）】\n${source}`);
  else facts.push(`【原文】因体量（原文 ${source.length} 字符）未随本轮附上；请以事件表 + 骨架 + 策略为准，不要编造原文没有的情节。`);
  // 台词保真（用户要求"尽量不改原著台词"）：把原文引号台词**原样列成清单**，
  //   模型不必从长文里自己摘抄（实测那样会被压缩/改写），照着清单逐字用即可。范围外的留给后面的集。
  const quotes = extractSourceQuotes(source);
  if (quotes.length) {
    facts.push(`【全书台词清单（逐字原样，仅用于核对用词；包含全书，不只是本集）】\n${quotes.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n本集只使用属于本集场景、且在【结束点】之前的台词；清单里其余句子属于后面的集，原样留在清单里，不要写进本集正文，也不要为了用上它们而加戏或提前写后面的剧情。`);
  }
  facts.push(`【范围纪律】本集从「来源范围」开始，写到「结束点」为止；结束点之后的事件、场景、人物一律不写，也不为凑时长或凑台词加戏。`);
  return { system: await fs.readFile(path.join(PROMPTS_DIR, "agents", PROMPTS.episode), "utf8"), facts };
}

function runnable(project, stageKey, episode) {
  const st = project?.stages || {};
  if (stageKey === "events") return { ok: true };
  if (stageKey === "skeleton") {
    return st.events?.status === "confirmed" ? { ok: true } : { ok: false, error: "章节事件还没确认——先确认第 1 步" };
  }
  if (stageKey === "strategy") {
    return st.skeleton?.status === "confirmed" ? { ok: true } : { ok: false, error: "故事骨架还没确认——先确认第 2 步" };
  }
  if (stageKey === "episodes") {
    if (st.strategy?.status !== "confirmed") return { ok: false, error: "改编策略还没确认——先确认第 3 步" };
    const items = Array.isArray(st.episodes?.items) ? st.episodes.items : [];
    const target = items.find((it) => Number(it.index) === Number(episode));
    if (!target) return { ok: false, error: `没有第 ${episode} 集` };
    if (Number(episode) > 1) {
      const prev = items.find((it) => Number(it.index) === Number(episode) - 1);
      if (prev?.status !== "confirmed") return { ok: false, error: `第 ${episode - 1} 集还没确认——逐集剧本必须按顺序写` };
    }
    return { ok: true };
  }
  return { ok: false, error: `未知阶段：${stageKey}` };
}

// 每次生成都从**干净会话**开始：旧稿留在会话里会形成锚定——实测"重新生成"仍照抄上一版越界的剧情
// （同一份材料 + 上文里有自己上次的输出 → 模型直接复述）。本阶段材料本来就自带
// （事件表/骨架/策略/原文），不需要跨轮记忆。旧会话改名留档，可追溯。
async function freshSession(id, agent) {
  const file = sessionFile(id, agent);
  const dir = sessionsDir(id);
  const base = path.basename(file);
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (name.startsWith(`${base}.prev-`)) await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
  const exists = await fs.stat(file).then((s) => s.isFile()).catch(() => false);
  if (exists) await fs.rename(file, `${file}.prev-${Date.now()}`).catch(() => {});
}

// 跑一个阶段（异步；调用方 await）。runner 可注入（测试用），默认走 askAgent。
export async function runScriptStage(id, { stage, episode = 0, note = "", runner = null } = {}) {
  const key = String(stage || "").trim();
  if (!STAGE_KEYS.includes(key)) return { ok: false, error: `stage 必须是 ${STAGE_KEYS.join(" / ")}` };
  if (RUNNING.has(id)) return { ok: false, error: "这个剧本项目正在跑，等它结束再触发" };
  const read = await readProject(id);
  if (!read.ok) return read;
  const project = read.project;
  const gate = runnable(project, key, episode);
  if (!gate.ok) return gate;

  const ep = key === "episodes" ? Number(episode) : 0;
  const input = await buildStageInput(project, key, ep);
  const runNote = String(note || "").trim()
    || (key === "episodes" ? (project.stages.episodes.items.find((i) => Number(i.index) === ep)?.note || "") : (project.stages[key]?.note || ""));
  if (runNote) input.facts.push(`【用户修改意见（本次必须照做）】${runNote}`);

  RUNNING.add(id);
  const startedAt = new Date().toISOString();
  // 状态：running
  if (key === "episodes") {
    const it = project.stages.episodes.items.find((i) => Number(i.index) === ep);
    it.status = "running"; it.error = ""; it.startedAt = startedAt;
    project.stages.episodes.status = "running";
  } else {
    project.stages[key] = { ...project.stages[key], status: "running", error: "", startedAt, finishedAt: "" };
  }
  await writeProject(id, project);
  await logEvent(id, { type: "script", phase: "stage-start", stage: key, episode: ep || undefined, note: runNote || undefined });

  try {
    const agentId = key === "episodes" ? `script:ep-${ep}` : `script:${key}`;
    let out;
    if (typeof runner === "function") {
      out = await runner({ project, stage: key, episode: ep, system: input.system, facts: input.facts });
    } else {
      const settings = await loadSettings();
      await freshSession(id, agentId);
      out = await askAgent(id, agentId, { newFacts: input.facts, system: input.system, settings, round: 0 });
    }
    if (!out?.ok) {
      const error = String(out?.error || "调用失败");
      if (key === "episodes") {
        const it = project.stages.episodes.items.find((i) => Number(i.index) === ep);
        it.status = "failed"; it.error = error;
        project.stages.episodes.status = "pending";
      } else {
        project.stages[key] = { ...project.stages[key], status: "failed", error, finishedAt: new Date().toISOString() };
      }
      await writeProject(id, project);
      await logEvent(id, { type: "script", phase: "stage-fail", stage: key, episode: ep || undefined, error });
      return { ok: false, error, stage: key, episode: ep || undefined };
    }
    const text = String(out.data?.text || "").trim();
    if (!text) {
      const error = "模型返回为空——如实记失败，不落占位文件";
      if (key === "episodes") {
        const it = project.stages.episodes.items.find((i) => Number(i.index) === ep);
        it.status = "failed"; it.error = error;
        project.stages.episodes.status = "pending";
      } else {
        project.stages[key] = { ...project.stages[key], status: "failed", error };
      }
      await writeProject(id, project);
      await logEvent(id, { type: "script", phase: "stage-fail", stage: key, episode: ep || undefined, error });
      return { ok: false, error, stage: key, episode: ep || undefined };
    }
    // 骨架这一步**定集数**（用户 2026-10-26）：结构必须自洽（`本片集数：N` 与分集表 N 行、集号 1..N）。
    //   不自洽就如实失败、让模型重跑——程序不替它编一个集数。
    if (key === "skeleton") {
      const plan = parseSkeletonEpisodes(text);
      if (!plan.ok) {
        project.stages.skeleton = { ...project.stages.skeleton, status: "failed", error: plan.error, finishedAt: new Date().toISOString() };
        await writeProject(id, project);
        await logEvent(id, { type: "script", phase: "stage-fail", stage: key, error: plan.error }).catch(() => {});
        return { ok: false, error: plan.error, stage: key };
      }
    }
    const rel = key === "episodes" ? `episodes/ep${String(ep).padStart(3, "0")}.md` : `${key}.md`;
    await fs.mkdir(path.dirname(stateFile(id, rel)), { recursive: true });
    const header = `# ${project.title}｜${key === "episodes" ? `第 ${ep} 集剧本` : STAGE_LABELS[key]}\n\n`
      + `> 生成时间：${new Date().toISOString()}${runNote ? `｜按修改意见：${runNote}` : ""}\n\n`;
    await fs.writeFile(stateFile(id, rel), `${header}${text}\n`, "utf8");
    const finishedAt = new Date().toISOString();
    // 台词保真核对（只报告，不代改）：原文引号台词有没有丢、剧本里有没有原文没有的台词。
    let dialogue = null;
    if (key === "episodes") {
      const source = await readSourceForAnalysis(id);
      dialogue = checkDialogueFidelity(source, text);
      await logEvent(id, {
        type: "script", phase: "dialogue-check", episode: ep,
        ok: dialogue.ok, sourceQuotes: dialogue.sourceQuotes, scriptLines: dialogue.scriptLines,
        missing: dialogue.missing.length, invented: dialogue.invented.length, coverage: dialogue.coverage,
      }).catch(() => {});
    }
    if (key === "episodes") {
      const it = project.stages.episodes.items.find((i) => Number(i.index) === ep);
      // 节奏观察：程序只数结构（变化点/目标秒），随该集一起落盘；**不判合格、不阻断确认**。
      const pacing = checkPacing(text, project.input?.seconds);
      Object.assign(it, { status: "ready", file: rel, error: "", finishedAt, dialogue, pacing });
      await logEvent(id, {
        type: "script", phase: "pacing-note", episode: ep,
        targetSeconds: pacing.targetSeconds, beats: pacing.beats, secondsPerBeat: pacing.secondsPerBeat,
        notes: pacing.notes.length,
      }).catch(() => {});
      project.stages.episodes.status = "ready";
    } else {
      project.stages[key] = { ...project.stages[key], status: "ready", file: rel, error: "", finishedAt };
      // 集数以骨架的「分集大纲」为准：按它重建 episode 条目（已产出的集原样保留；要减集就如实标注、不硬删）。
      if (key === "skeleton") {
        const sync = syncFromSkeleton(project, text);
        if (!sync.ok) project.stages.skeleton.note = sync.error;
        await logEvent(id, {
          type: "script", phase: "episodes-synced", ok: sync.ok !== false,
          episodes: sync.episodes || 0,
          note: sync.ok ? `按骨架分集大纲重建为 ${sync.episodes} 集` : sync.error,
        }).catch(() => {});
      }
    }
    await writeProject(id, project);
    await logEvent(id, { type: "script", phase: "stage-done", stage: key, episode: ep || undefined, file: rel, chars: text.length });
    return { ok: true, stage: key, episode: ep || undefined, file: rel, chars: text.length, text };
  } catch (error) {
    const message = String(error?.message || error);
    if (key === "episodes") {
      const it = project.stages.episodes.items.find((i) => Number(i.index) === ep);
      it.status = "failed"; it.error = message;
      project.stages.episodes.status = "pending";
    } else {
      project.stages[key] = { ...project.stages[key], status: "failed", error: message };
    }
    await writeProject(id, project).catch(() => {});
    await logEvent(id, { type: "script", phase: "stage-fail", stage: key, episode: ep || undefined, error: message }).catch(() => {});
    return { ok: false, error: message, stage: key, episode: ep || undefined };
  } finally {
    RUNNING.delete(id);
  }
}

// 确认 / 要求修改（**只改状态，不动产物**）
export async function confirmScriptStage(id, { stage, episode = 0 } = {}) {
  const read = await readProject(id);
  if (!read.ok) return read;
  const project = read.project;
  const key = String(stage || "").trim();
  if (!STAGE_KEYS.includes(key)) return { ok: false, error: `stage 必须是 ${STAGE_KEYS.join(" / ")}` };
  if (key === "episodes") {
    const it = project.stages.episodes.items.find((i) => Number(i.index) === Number(episode));
    if (!it) return { ok: false, error: `没有第 ${episode} 集` };
    if (it.status !== "ready") return { ok: false, error: `第 ${episode} 集当前是「${it.status}」，只有 ready 才能确认` };
    it.status = "confirmed";
    it.note = "";
    project.stages.episodes.status = project.stages.episodes.items.every((x) => x.status === "confirmed") ? "confirmed" : "ready";
  } else {
    const st = project.stages[key];
    if (st?.status !== "ready") return { ok: false, error: `「${STAGE_LABELS[key]}」当前是「${st?.status || "pending"}」，只有 ready 才能确认` };
    st.status = "confirmed";
    st.note = "";
  }
  await writeProject(id, project);
  await logEvent(id, { type: "script", phase: "stage-confirm", stage: key, episode: Number(episode) || undefined });
  return { ok: true, project, next: nextAction(project) };
}

// 定点把剧本里的台词改回原文（**不重跑模型**）：用户 2026-10-22 报障
//   「要求写回去，每次都不一样」——以前"改回原文"是给模型一条批注、**重写整集**，
//   整集重写必然带来新的漂移，于是改不完。这里只做结构操作：
//   · 找到那条台词行（说话人：文本），把台词**逐字替换**成原文；
//   · 一条剧本行对应多条原文句（合并句）时，拆成**同一说话人的多行**（逐字，不改字）；
//   · 找不到就说找不到（skipped），不猜。
export async function revertEpisodeLines(id, { episode = 0, reverts = [] } = {}) {
  const read = await readProject(id);
  if (!read.ok) return read;
  const project = read.project;
  const n = Number(episode);
  const it = (project.stages?.episodes?.items || []).find((x) => Number(x.index) === n);
  if (!it?.file) return { ok: false, error: `第 ${n} 集还没有产物，先跑一次` };
  const abs = stateFile(id, it.file);
  const text = await fs.readFile(abs, "utf8");
  const source = await readSourceForAnalysis(id);
  const list = (Array.isArray(reverts) ? reverts : [])
    .map((r) => ({ script: String(r?.script || "").trim(), source: String(r?.source || "").trim() }))
    .filter((r) => r.script && r.source);
  if (!list.length) return { ok: false, error: "没有要改回的台词（reverts 为空）" };

  // 按剧本台词分组（同一合并句可能对应多条原文句 → 拆成多行）
  const groups = new Map();
  for (const r of list) {
    if (!groups.has(r.script)) groups.set(r.script, []);
    groups.get(r.script).push(r.source);
  }

  const lines = text.split("\n");
  const changed = [];
  const skipped = [];
  for (const [script, sources] of groups) {
    const key = normText(script);
    const idx = lines.findIndex((line) => {
      const m = line.match(/^\s*([^：:\n]{1,8})[：:]\s*(.+)$/);
      return Boolean(m) && normText(m[2]).includes(key);
    });
    if (idx < 0) { skipped.push({ script, reason: "剧本里找不到这条台词行" }); continue; }
    const raw = lines[idx];
    const m = raw.match(/^(\s*[^：:\n]{1,8}[：:])\s*(.*)$/);
    const prefix = m ? m[1] : "";
    const indent = (raw.match(/^\s*/) || [""])[0];
    const replaced = prefix ? sources.map((s) => `${prefix}${s}`) : sources.map((s) => `${indent}${s}`);
    lines.splice(idx, 1, ...replaced);
    changed.push({ script, sources });
  }
  if (!changed.length) return { ok: false, error: "一条都没改动（剧本里找不到这些台词行）", skipped };

  const nextText = lines.join("\n");
  await fs.writeFile(abs, nextText, "utf8");
  it.dialogue = checkDialogueFidelity(source, nextText);
  it.pacing = checkPacing(nextText, project.input?.seconds);
  await writeProject(id, project);
  await logEvent(id, {
    type: "script", phase: "dialogue-revert", episode: n, changed: changed.length, skipped,
    note: `定点改回原文 ${changed.length} 处（不重跑模型，其余内容一字不动）`,
  });
  return { ok: true, id, episode: n, changed, skipped, dialogue: it.dialogue };
}

// 定点补回缺失台词（**不重写整集**）：模型只判断"属于本集哪一段、谁说、插在哪一行之后"，
//   程序按指令插入并重算台词核对。用户 2026-10-22：「改了这个，下一次又出现新」——
//   根因是"补回缺失"以前也走整集重写，整集重写必然漂移；这里改成补丁式。
export async function insertMissingLines(id, { episode = 0, missing = [] } = {}) {
  const read = await readProject(id);
  if (!read.ok) return read;
  const project = read.project;
  const n = Number(episode);
  const it = (project.stages?.episodes?.items || []).find((x) => Number(x.index) === n);
  if (!it?.file) return { ok: false, error: `第 ${n} 集还没有产物，先跑一次` };
  const abs = stateFile(id, it.file);
  const text = await fs.readFile(abs, "utf8");
  const source = await readSourceForAnalysis(id);
  const wanted = (Array.isArray(missing) ? missing : []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!wanted.length) return { ok: false, error: "没有要补回的台词（missing 为空）" };

  const ctx = wanted.map((m, i) => {
    const at = source.indexOf(m);
    const around = at >= 0 ? source.slice(Math.max(0, at - 400), at + m.length + 400) : "（原文里找不到这句）";
    return `【${i + 1}】${m}\n…${around}…`;
  }).join("\n\n");
  const numbered = text.split("\n").map((l, i) => `${i + 1}. ${l}`).join("\n");
  const system = await fs.readFile(path.join(PROMPTS_DIR, "agents", "script.insert.txt"), "utf8");
  const facts = [
    `【本集正文（带行号；afterLine 必须逐字来自这里某一行的内容，不要带行号）】\n${numbered}`,
    `【要补回的原文台词（逐字；只补属于本集的）】\n${wanted.map((m, i) => `${i + 1}. ${m}`).join("\n")}`,
    `【原文上下文（判断这几句属于本集哪一段、谁说、插在哪一行之后）】\n${ctx}`,
  ];
  const settings = await loadSettings();
  await freshSession(id, "script:insert");
  const out = await askAgent(id, "script:insert", { newFacts: facts, system, settings, round: 0 });
  if (!out?.ok) return { ok: false, error: `补句判断失败：${out?.error || "调用失败"}` };
  let parsed;
  try { parsed = extractJson(out.data?.text || ""); } catch (error) {
    return { ok: false, error: `补句判断输出不是 JSON：${String(error?.message || error).slice(0, 200)}` };
  }
  const inserts = Array.isArray(parsed?.inserts) ? parsed.inserts : [];
  const skips = Array.isArray(parsed?.skips) ? parsed.skips.slice() : [];
  if (!inserts.length) {
    return { ok: true, id, episode: n, changed: 0, skips, dialogue: it.dialogue, note: "模型判断这些台词不属于本集（或没有可插位置）" };
  }
  const lines = text.split("\n");
  const changed = [];
  for (const ins of inserts) {
    const after = String(ins?.afterLine || "").trim();
    const speaker = String(ins?.speaker || "").trim();
    const t = String(ins?.text || "").trim();
    if (!after || !t) { skips.push({ text: t, why: "缺 afterLine 或 text" }); continue; }
    if (!wanted.includes(t)) { skips.push({ text: t, why: "不是本次请求补的台词（防新增）" }); continue; }
    const idx = lines.findIndex((line) => line.trim() === after);
    if (idx < 0) { skips.push({ text: t, why: "afterLine 在正文里找不到（逐字不匹配）" }); continue; }
    lines.splice(idx + 1, 0, `${speaker ? `${speaker}：` : ""}${t}`);
    changed.push({ after, speaker, text: t });
  }
  if (!changed.length) {
    return { ok: true, id, episode: n, changed: 0, skips, dialogue: it.dialogue, note: "一条都没插入（afterLine 对不上，未改任何内容）" };
  }
  const nextText = lines.join("\n");
  await fs.writeFile(abs, nextText, "utf8");
  it.dialogue = checkDialogueFidelity(source, nextText);
  it.pacing = checkPacing(nextText, project.input?.seconds);
  await writeProject(id, project);
  await logEvent(id, {
    type: "script", phase: "dialogue-insert", episode: n, changed: changed.length, skips,
    note: `定点补回 ${changed.length} 句（不重写整集，其余内容一字不动）`,
  });
  return { ok: true, id, episode: n, changed: changed.length, inserts: changed, skips, dialogue: it.dialogue };
}

export async function reviseScriptStage(id, { stage, episode = 0, note = "" } = {}) {
  const text = String(note || "").trim();
  if (!text) return { ok: false, error: "要求修改必须写清改什么（note 必填）" };
  const read = await readProject(id);
  if (!read.ok) return read;
  const project = read.project;
  const key = String(stage || "").trim();
  if (!STAGE_KEYS.includes(key)) return { ok: false, error: `stage 必须是 ${STAGE_KEYS.join(" / ")}` };
  if (key === "episodes") {
    const it = project.stages.episodes.items.find((i) => Number(i.index) === Number(episode));
    if (!it?.file) return { ok: false, error: `第 ${episode} 集还没有产物，先跑一次` };
    it.status = "ready";
    it.note = text;
    project.stages.episodes.status = "ready";
  } else {
    const st = project.stages[key];
    if (!st?.file) return { ok: false, error: `「${STAGE_LABELS[key]}」还没有产物，先跑一次` };
    st.status = "ready";
    st.note = text;
  }
  await writeProject(id, project);
  await logEvent(id, { type: "script", phase: "stage-revise", stage: key, episode: Number(episode) || undefined, note: text });
  return { ok: true, project, next: nextAction(project) };
}

export async function deleteScriptProject(id) {
  if (!isValidScriptId(id)) return { ok: false, error: `id 非法：${id}` };
  if (RUNNING.has(id)) return { ok: false, error: "正在跑，不能删除" };
  const stat = await fs.stat(jobDir(id)).catch(() => null);
  if (!stat?.isDirectory()) return { ok: false, notFound: true, error: "项目不存在" };
  await fs.rm(jobDir(id), { recursive: true, force: true });
  return { ok: true };
}

// 仅供测试：清空"正在跑"标记
export function _clearScriptRunning() {
  RUNNING.clear();
}

export function isScriptRunning(id) {
  return RUNNING.has(String(id || ""));
}
