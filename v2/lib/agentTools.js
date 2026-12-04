// 总控的「系统工具」（程序实现，只做结构）：读文件 / 列目录 / 写文件（备份+diff留痕）/ 跑命令 / 读日志 / 读会话。
//
// 边界（用户定，硬拦）：
//   · 只允许在**本仓库 v2/** 内读写（`v2/data/` 下真实任务目录也允许）；越界路径**拒绝并说明**。
//   · 旧仓库 `server/`、`client_flutter/`、`data/settings.json` 一律不许写（都在 v2/ 之外，天然被拦）。
//   · 危险命令（删除/格式化/关机/删库类）**拒绝执行并说明**。
//   · 每次写文件都要**留痕**：改前自动备份到 `v2/backups/<时间戳>/<原路径>`，并把 diff 摘要记进 log.ndjson（可回滚）。
// 判据边界：这里只判**结构**（路径在不在 v2 内、命令是否命中危险表、备份/diff 是否生成）——内容判断仍归总控。
import fs from "node:fs/promises";
import path from "node:path";
import { exec } from "node:child_process";
import { V2_ROOT, DATA_DIR, BACKUPS_DIR, PROMPTS_DIR, jobDir, logFile } from "./paths.js";
import { nowIso, logEvent } from "./log.js";
import { readSession } from "./agentSession.js";
import { normalizeRefsFileText, refsPathSegmentIndex } from "./tables.js";
import { decideWrite } from "./writeScope.js";
import { checkLockedTexts, checkRequiredPreserved } from "./directorLocks.js";
import { assertSegmentWritable, segmentIndexOfPath } from "./segmentLock.js";
import { assertDialogueScope } from "./segmentIdentity.js";
// 参考图↔提示词结构对账（唯一实现）：qc:segment 改提示词也走这里，编号/绑定对不上就不许落盘。
import { checkPromptRefs } from "./promptRefsCheck.js";
import { SKILLS_DIR, REGULATION_FILES, availableSkillNames } from "./skills.js";

const READ_LIMIT_BYTES = 2 * 1024 * 1024; // 单次读文件上限 2MB（防把大文件塞进上下文）
const WRITE_LIMIT_BYTES = 4 * 1024 * 1024; // 单次写文件上限 4MB
// 二进制文件**一律不按文本读**（唯一判据）：按扩展名 + 内容嗅探（前 8KB 出现 NUL 字节）双判。
// 根因（job-f95990 实证）：qc:video 用 read_file 去读过程帧 PNG（segments/3/tail.png 等），
// 二进制被当成 UTF-8 → 会话里落了 10 万+ 个 U+FFFD 替换符（客户端看到的"乱码"）。
// 这里只判**结构**（是不是二进制），不解读内容；命中就如实拒绝，绝不返回乱码文本。
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff",
  ".mp4", ".webm", ".mov", ".mkv", ".avi", ".mp3", ".wav", ".flac", ".m4a",
  ".zip", ".gz", ".7z", ".rar", ".pdf", ".xlsx", ".docx", ".pptx", ".exe", ".dll", ".bin", ".onnx", ".safetensors", ".pt", ".ckpt",
]);
function looksBinary(absPath, buffer) {
  if (BINARY_EXT.has(path.extname(absPath).toLowerCase())) return true;
  const head = buffer.subarray(0, Math.min(buffer.length, 8192));
  return head.includes(0); // 文本文件里不应出现 NUL 字节
}
const CMD_DEFAULT_TIMEOUT_MS = 120000;
const CMD_MAX_TIMEOUT_MS = 600000;
const CMD_MAX_BUFFER = 4 * 1024 * 1024;

// **产物写权限护栏**（2026-10-18 事故 job-692f0c）：总控用 `run_command` 跑 node 脚本直接改 refs.json，
//   绕过了 write_file 的白名单。产物文件只能由对应 agent 写（enrich / qc:*），总控跑命令也不许写。
const PRODUCT_FILE_RE = /(prompt\.h3\.txt|refs\.json|(^|[\\/])(roles|scenes|props|segments|transitions|script|style|sound|dialogue)\.json)/i;
const PRODUCT_WRITE_RE = /(Set-Content|Add-Content|Out-File|writeFileSync|writeFile|appendFile|createWriteStream|Copy-Item|Move-Item|Remove-Item|\bdel\b|\brm\b|sed\s+-i|\btee\b|truncate|(?<![0-9])>{1,2}(?!&))/i;

// 危险命令黑名单（删除 / 格式化 / 关机 / 删库类）——命中一律拒绝执行。
const DANGEROUS = [
  { re: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i, why: "rm 递归/强制删除" },
  { re: /\bdel\s+\/[a-z]*[sqf]/i, why: "del /s /q /f 删除" },
  { re: /\b(rd|rmdir)\s+\/s/i, why: "rd/rmdir /s 递归删目录" },
  { re: /\bRemove-Item\b/i, why: "PowerShell Remove-Item 删除" },
  { re: /\bformat\s+[a-z]:/i, why: "format 格式化磁盘" },
  { re: /\bmkfs(\.\w+)?\b/i, why: "mkfs 格式化文件系统" },
  { re: /\bdiskpart\b/i, why: "diskpart 分区操作" },
  { re: /\bdd\s+if=/i, why: "dd 裸写设备" },
  { re: /\bshutdown\b/i, why: "shutdown 关机" },
  { re: /\bStop-Computer\b/i, why: "Stop-Computer 关机" },
  { re: /\bRestart-Computer\b/i, why: "Restart-Computer 重启" },
  { re: /\b(git\s+clean\s+-[a-z]*f|git\s+reset\s+--hard|git\s+checkout\s+--\s+\.)/i, why: "git 丢弃改动（清空工作区）" },
  { re: /\b(drop\s+(database|table)|truncate\s+table|delete\s+from)\b/i, why: "删库/删表" },
  { re: /\breg\s+delete\b/i, why: "注册表删除" },
];

// 路径必须落在指定根之内；否则拒绝。
// root 默认＝WORKSPACE_ROOT（总控：可在整个 v2/ 内读写；测试隔离时＝临时工作区）；子 agent 走 ctx.fileRoot（**只在自己的任务目录内**）。
export function resolveInsideRoot(root, p, { allowRoot = false, label = "v2/" } = {}) {
  const base = path.resolve(root);
  const abs = path.resolve(base, String(p || "."));
  if (abs === base) return allowRoot ? abs : (() => { throw new Error(`拒绝：路径指向 ${label} 根目录本身（要的是文件/子目录）：${p}`); })();
  if (!abs.startsWith(base + path.sep)) throw new Error(`路径越界：只允许在 ${label} 内读写（实际解析为 ${abs}）`);
  return abs;
}
export function resolveInsideV2(p, opts = {}) {
  return resolveInsideRoot(V2_ROOT, p, { label: "v2/", ...opts });
}
// 当前调用者的读写根（唯一判定处）：子 agent（ctx.fileRoot）→ 自己的任务目录；否则总控 → 整个 v2/。
function toolRoot(ctx) {
  return ctx?.fileRoot ? path.resolve(ctx.fileRoot) : V2_ROOT;
}
// 测试隔离（**唯一实现**）：仅当 DATA_DIR 被指到别处（≠ v2/data）时，把「data/ 子树」映射到 DATA_DIR。
// 生产（不设环境变量）时 ISOLATED=false，resolve/relative 全部与旧口径逐字节一致，零变化。
const REAL_DATA_ROOT = path.join(V2_ROOT, "data");
const ISOLATED = path.resolve(DATA_DIR) !== REAL_DATA_ROOT;
// 相对路径基准：隔离时＝临时根（DATA_DIR 的父目录），否则＝V2_ROOT。
const REL_BASE = ISOLATED ? path.dirname(path.resolve(DATA_DIR)) : V2_ROOT;
function remapData(abs) {
  if (!ISOLATED) return abs;
  if (abs === REAL_DATA_ROOT) return path.resolve(DATA_DIR);
  const prefix = REAL_DATA_ROOT + path.sep;
  return abs.startsWith(prefix) ? path.join(path.resolve(DATA_DIR), abs.slice(prefix.length)) : abs;
}
function toolRootLabel(ctx) {
  return ctx?.fileLabel || (ctx?.fileRoot ? "本任务目录 data/<job>/" : "v2/");
}
function scopePath(ctx, rel, opts = {}) {
  // 总控的读写根已经是 `v2/`；模型常把路径写成 `v2/data/<job>/...`（实测 job-692f0c 连续两次
  // 因此报"文件不存在"）——这里去掉多余前缀，再按根解析。子 agent（fileRoot＝任务目录）不动。
  let p = String(rel ?? "");
  if (!ctx?.fileRoot) p = p.replace(/^[.\\/]*v2[\\/]+/i, "");
  return remapData(resolveInsideRoot(toolRoot(ctx), p, { label: toolRootLabel(ctx), ...opts }));
}

async function fileExists(abs) {
  try { await fs.stat(abs); return true; } catch { return false; }
}

// —— read_file ——
export async function readFileTool({ path: rel } = {}, ctx) {
  const startedAt = Date.now();
  // 子 agent **不读会话记录**（sessions/*.jsonl）：会话是给人/总控看的，不是 agent 的输入。
  //   实测（job-ea8278 的 dialogue）：它把结论和工具调用写在同一轮 → 结论被当工具轮丢掉 →
  //   它去读自己的 jsonl "找回输出"，一直空转到 24 轮上限。这里直接拒，并告诉它结论程序已保留。
  const relText = String(rel || "").replace(/\\/g, "/");
  if (String(ctx?.agentScope || "").trim() && /(^|\/)sessions\//.test(relText)) {
    const error = "子 agent 不读会话记录（sessions/）：你上一轮的文本结论程序已经保留；要交结果请**直接输出结果 JSON**（不要再调工具）。";
    await logEvent(ctx.jobId, { type: "agent-tool", event: "read-denied", tool: "read_file", ok: false, by: String(ctx.by || ""), denied: true, path: relText, error });
    return { ok: false, tool: "read_file", path: relText, denied: true, error, note: "会话记录不给 agent 当输入" };
  }
  let abs;
  try { abs = scopePath(ctx, rel, { allowRoot: false }); } catch (error) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_file", ok: false, path: String(rel || ""), error: String(error.message || error) });
    return { ok: false, tool: "read_file", path: String(rel || ""), error: String(error.message || error), note: "越界路径已拒绝" };
  }
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_file", ok: false, path: String(rel || ""), error: "文件不存在" });
    return { ok: false, tool: "read_file", path: String(rel || ""), error: "文件不存在（或不是文件）", note: "本任务原文请用 read_story（按句编号）；产物 JSON 用 read_state" };
  }
  if (stat.size > READ_LIMIT_BYTES) {
    const error = `文件过大（${stat.size} 字节 > ${READ_LIMIT_BYTES} 上限）；请用 read_log / 更精确的路径`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_file", ok: false, path: String(rel || ""), error });
    return { ok: false, tool: "read_file", path: String(rel || ""), bytes: stat.size, error };
  }
  const raw = await fs.readFile(abs);
  if (looksBinary(abs, raw)) {
    const error = `这是二进制文件（${path.extname(abs).toLowerCase() || "无扩展名"}），read_file 只读文本，不把二进制当文本读（返回会是乱码）。`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_file", ok: false, path: String(rel || ""), binary: true, error });
    return { ok: false, tool: "read_file", path: String(rel || ""), bytes: stat.size, binary: true, error, note: "二进制文件不按文本读（防止乱码写进会话/上下文）" };
  }
  const text = raw.toString("utf8");
  await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_file", ok: true, path: path.relative(REL_BASE, abs), bytes: stat.size, elapsedMs: Date.now() - startedAt });
  return { ok: true, tool: "read_file", path: path.relative(REL_BASE, abs).replace(/\\/g, "/"), bytes: stat.size, text };
}

// —— list_dir ——
export async function listDirTool({ path: rel = "." } = {}, ctx) {
  const startedAt = Date.now();
  let abs;
  try { abs = scopePath(ctx, rel, { allowRoot: true }); } catch (error) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "list_dir", ok: false, path: String(rel || ""), error: String(error.message || error) });
    return { ok: false, tool: "list_dir", path: String(rel || ""), error: String(error.message || error), note: "越界路径已拒绝" };
  }
  let items;
  try {
    items = await fs.readdir(abs, { withFileTypes: true });
  } catch (error) {
    const message = `列目录失败：${String(error?.message || error)}`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "list_dir", ok: false, path: String(rel || ""), error: message });
    return { ok: false, tool: "list_dir", path: String(rel || ""), error: message };
  }
  const entries = [];
  for (const item of items) {
    const child = path.join(abs, item.name);
    const stat = await fs.stat(child).catch(() => null);
    entries.push({ name: item.name, type: item.isDirectory() ? "dir" : "file", bytes: item.isDirectory() ? null : (stat?.size ?? null) });
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === "dir" ? -1 : 1)));
  const shown = path.relative(REL_BASE, abs).replace(/\\/g, "/") || ".";
  await logEvent(ctx.jobId, { type: "agent-tool", tool: "list_dir", ok: true, path: shown, count: entries.length, elapsedMs: Date.now() - startedAt });
  return { ok: true, tool: "list_dir", path: shown, count: entries.length, entries };
}

// 结构化 diff 摘要（**只按行计数与首处变化，不判内容好坏**）：供留痕/回滚参考。
function diffSummary(before, after) {
  const a = String(before ?? "").split("\n");
  const b = String(after ?? "").split("\n");
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const removed = a.length - prefix - suffix;
  const added = b.length - prefix - suffix;
  const oldMid = a.slice(prefix, a.length - suffix).slice(0, 3);
  const newMid = b.slice(prefix, b.length - suffix).slice(0, 3);
  return {
    changed: removed !== 0 || added !== 0,
    addedLines: added, removedLines: removed, atLine: prefix + 1,
    firstRemoved: oldMid, firstAdded: newMid,
  };
}

// —— write_file（写前备份到 v2/backups/<时间戳>/<原路径>；diff 进 log）——
export async function writeFileTool({ path: rel, content } = {}, ctx) {
  const startedAt = Date.now();
  let abs;
  try { abs = scopePath(ctx, rel, { allowRoot: false }); } catch (error) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "write_file", ok: false, path: String(rel || ""), error: String(error.message || error) });
    return { ok: false, tool: "write_file", path: String(rel || ""), error: String(error.message || error), note: "越界路径已拒绝（旧仓库/仓库外一律不许写）" };
  }
  // 写权限白名单（**唯一实现在 writeScope.js**）：每个写手只允许写它自己负责的产物；越权一律拒绝并如实记日志。
  const agent = String(ctx?.agentScope || "conductor").trim() || "conductor";
  const jobRel = path.relative(jobDir(ctx.jobId), abs).replace(/\\/g, "/");
  const decision = decideWrite(agent, jobRel);
  if (!decision.allow) {
    await logEvent(ctx.jobId, {
      type: "agent-tool", event: "write-denied", tool: "write_file", ok: false, denied: true,
      by: String(ctx.by || "conductor"), agent, path: jobRel, allowed: decision.allowed, error: decision.reason,
    });
    return {
      ok: false, tool: "write_file", path: jobRel, denied: true, agent, allowed: decision.allowed,
      error: decision.reason, note: "越权写入被拒（只允许写自己负责的产物；唯一白名单见 lib/writeScope.js）",
    };
  }
  const text = String(content ?? "");
  // 【段确认锁】人已通过本段的准备/成片确认卡 → 这段的产物不许被 agent 就地改写（要改先点「要求改」）。
  {
    const segNo = segmentIndexOfPath(jobRel);
    if (segNo) {
      const lock = await assertSegmentWritable(ctx.jobId, segNo, { what: "本段产物" });
      if (!lock.ok) {
        await logEvent(ctx.jobId, {
          type: "agent-tool", event: "write-denied", tool: "write_file", ok: false, denied: true, locked: true,
          by: String(ctx.by || "conductor"), agent, path: jobRel, segment: segNo, gate: lock.state?.gate?.gateId || "", error: lock.error,
        });
        return { ok: false, tool: "write_file", path: jobRel, denied: true, locked: true, segment: segNo, error: lock.error, note: "段已人确认：写入被拒（要改请先点『要求改』）" };
      }
    }
  }
  const relPosix = path.relative(REL_BASE, abs).replace(/\\/g, "/");
  // refs.json 形状统一（**唯一口径**见 tables.js）：agent 用 write_file 手写产物时可能写成裸数组（真实任务 job-f95990 实证），
  // 落地前一律规范成对象形状，堵住"两种形状并存"的根因；refs 内容逐条保留，规范化本身也进日志留痕。
  const refsSeg = refsPathSegmentIndex(relPosix);
  const refsNormalize = refsSeg >= 1 ? normalizeRefsFileText(text, refsSeg) : null;
  let body = refsNormalize && refsNormalize.changed ? refsNormalize.text : text;
  if (refsNormalize && refsNormalize.changed) {
    await logEvent(ctx.jobId, {
      type: "refs-shape-normalized", by: String(ctx.by || "conductor"), round: ctx.round || 0,
      path: relPosix, segment: refsSeg, reason: refsNormalize.reason,
      note: "写前把 refs.json 规范化成对象形状（refs 内容逐条保留）",
    });
  }
  if (Buffer.byteLength(body, "utf8") > WRITE_LIMIT_BYTES) {
    const error = `写入内容过大（${Buffer.byteLength(body, "utf8")} 字节 > ${WRITE_LIMIT_BYTES} 上限）`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "write_file", ok: false, path: String(rel || ""), error });
    return { ok: false, tool: "write_file", path: String(rel || ""), error };
  }
  const existed = await fileExists(abs);
  const before = existed ? await fs.readFile(abs, "utf8") : "";

  // 【导演锁定·落盘硬护栏】（用户 2026-10-25：「来自人工的意见必须保持」）——
  //   为什么放在**唯一的写盘入口**：此前只有 enrich / qc:segment / previs:video 各自校验，
  //   别的执行端（qc:video 用工具改提示词、qc:extract 改三张表…）可以绕过 → "总控说了、执行端照材料又写回去"。
  //   这里只对**受锁定的产物**生效（段落提示词/参考图清单/三张表），规则全部来自锁定，程序不解读内容：
  //     · forbid：产物里一次都不许出现（写回旧词 → 拒绝落盘）；
  //     · require：写之前有、写之后没了 → 拒绝落盘（保留口径，避免误杀"本来就没有"的段）。
  const LOCK_GUARDED = [/^segments\/\d+\/prompt\.h3\.txt$/, /^segments\/\d+\/refs\.json$/, /^(roles|scenes|props|transitions)\.json$/];
  if (LOCK_GUARDED.some((re) => re.test(jobRel))) {
    const segNo = segmentIndexOfPath(jobRel) || 0;
    const lockHits = await checkLockedTexts(ctx.jobId, segNo, [{ where: jobRel, text: body }]).catch(() => []);
    const lockLost = /prompt\.h3\.txt$/.test(jobRel)
      ? await checkRequiredPreserved(ctx.jobId, segNo, before, body, jobRel).catch(() => [])
      : [];
    if (lockHits.length || lockLost.length) {
      const why = [
        ...lockHits.map((h) => `仍有禁词「${h.term}」`),
        ...lockLost.map((h) => `把「${h.term}」改没了`),
      ];
      const error = `违反导演锁定：${why.join("；")}（用户已拍板，不许写回/不许删掉）`;
      await logEvent(ctx.jobId, {
        type: "agent-tool", event: "write-denied", tool: "write_file", ok: false, denied: true, locked: true,
        by: String(ctx.by || "conductor"), agent, path: jobRel, hits: lockHits, lost: lockLost, error,
      });
      return {
        ok: false, tool: "write_file", path: jobRel, denied: true, locked: true, hits: lockHits, lost: lockLost,
        error, note: "导演锁定命中 → 本次**未落盘**（程序不代改内容；请照锁定值重写后再写一次）。若原材料（剧本/表格）里就是这种写法，应让总控用 rewrite_story 改源头，而不是在这里反复试探",
      };
    }
  }

  // 【台词归属·落盘硬校验】（用户 2026-10-26 实障）：提示词里的 <d> 只能是**本段**的台词；
  //   写进别的段的台词 → 越界拒绝（否则会两段念同一句，且总控被确认锁挡着改不了）。
  if (/^segments\/\d+\/prompt\.h3\.txt$/.test(jobRel)) {
    const segNo = segmentIndexOfPath(jobRel);
    const scope = await assertDialogueScope(ctx.jobId, segNo, body);
    if (!scope.ok) {
      await logEvent(ctx.jobId, {
        type: "agent-tool", event: "write-denied", tool: "write_file", ok: false, denied: true, scope: "dialogue",
        by: String(ctx.by || "conductor"), agent, path: jobRel, segment: segNo, issues: scope.issues, error: scope.error,
      });
      return { ok: false, tool: "write_file", path: jobRel, denied: true, scope: "dialogue", issues: scope.issues, error: scope.error, note: "台词越界 → 本次**未落盘**" };
    }
  }

  // 【参考图↔提示词结构对账】（用户 2026-11-12）：qc:segment 等 agent 就地改提示词时也拦——
  //   编号越过可用图张数、或视觉主体没绑定 <Picture K> → 不落盘（否则"模型qc说没问题"的坏提示词会一直躺着）。
  if (/^segments\/\d+\/prompt\.h3\.txt$/.test(jobRel)) {
    const segNo = segmentIndexOfPath(jobRel);
    const refCheck = await checkPromptRefs(ctx.jobId, segNo, body, { logType: "agent-tool" }).catch(() => null);
    // 0 张参考图 → 程序已把 <Picture N> 降级成纯文字（见 promptRefsCheck：不编图），本次写入的就是降级后的正文。
    if (refCheck?.text && refCheck.text !== body) body = refCheck.text;
    if (refCheck && !refCheck.ok) {
      await logEvent(ctx.jobId, {
        type: "agent-tool", event: "write-denied", tool: "write_file", ok: false, denied: true, scope: "refs-binding",
        by: String(ctx.by || "conductor"), agent, path: jobRel, segment: segNo, count: refCheck.count, issues: refCheck.issues,
        error: `参考图结构自检未通过：${refCheck.issues.join("；")}`,
      });
      return {
        ok: false, tool: "write_file", path: jobRel, denied: true, scope: "refs-binding", issues: refCheck.issues,
        error: `参考图结构自检未通过（本次**未落盘**）：${refCheck.issues.join("；")}`,
        note: "先把 refs.json 补齐（角色/场景图要有真实文件），或把正文改成实际可用的 <Picture N>；程序不代改内容",
      };
    }
  }

  // 写前备份（改前内容原样留痕，供回滚）——只有原文件存在才需要备份。
  let backupRel = "";
  if (existed) {
    const stamp = nowIso().replace(/[:.]/g, "-");
    const backupAbs = path.join(BACKUPS_DIR, stamp, relPosix);
    try {
      await fs.mkdir(path.dirname(backupAbs), { recursive: true });
      await fs.copyFile(abs, backupAbs);
      backupRel = path.relative(REL_BASE, backupAbs).replace(/\\/g, "/");
    } catch (error) {
      const message = `备份失败（未写入，避免无留痕改动）：${String(error?.message || error)}`;
      await logEvent(ctx.jobId, { type: "agent-tool", tool: "write_file", ok: false, path: relPosix, error: message });
      return { ok: false, tool: "write_file", path: relPosix, error: message, note: "写前备份失败 → 本次不写" };
    }
  }
  // diff 摘要按**最终要写的那份 body**算（0 张图降级会改 body：图号被去掉）。
  const diff = existed ? diffSummary(before, body) : { changed: true, addedLines: body.split("\n").length, removedLines: 0, atLine: 1, firstRemoved: [], firstAdded: body.split("\n").slice(0, 3), created: true };
  try {
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, "utf8");
  } catch (error) {
    const message = `写入失败：${String(error?.message || error)}`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "write_file", ok: false, path: relPosix, backup: backupRel, error: message });
    return { ok: false, tool: "write_file", path: relPosix, backup: backupRel, error: message };
  }
  const bytes = Buffer.byteLength(body, "utf8");
  // 留痕：谁（conductor 第几轮）改的、改前/改后、为什么（reason 由调用参数带，缺省空）。
  await logEvent(ctx.jobId, {
    type: "agent-tool", tool: "write_file", ok: true, by: String(ctx.by || "conductor"), round: ctx.round || 0,
    path: relPosix, snapshot: existed ? "modified" : "created", backup: backupRel, bytes, diff,
    ...(refsNormalize ? { refsShape: refsNormalize.reason } : {}),
    reason: String(ctx.reason || ""), elapsedMs: Date.now() - startedAt,
  });
  const refsNote = refsNormalize && refsNormalize.changed ? `；refs.json 已按形状口径规范化（${refsNormalize.reason}）` : "";
  return { ok: true, tool: "write_file", path: relPosix, created: !existed, backup: backupRel, bytes, diff, note: (existed ? `已改；改前内容备份在 ${backupRel}` : "已新建（原文件不存在，无需备份）") + refsNote };
}

// Windows 控制台命令（dir / PowerShell 等）默认按本地代码页（中文机是 GBK）输出。
// 直接当 UTF-8 解会变成乱码（用户 2026-10-21 报障：日志里中文文件名显示成乱码，agent 认不出是哪张图）。
// 这里先按 UTF-8 解；出现替换符（U+FFFD）说明不是 UTF-8，再按 GBK 解一次。
// 只影响**控制台文本**；文件名本身在盘上一直是正确的 UTF-8（fs.readdir 给的清单不受影响）。
function decodeConsole(buffer) {
  if (!buffer || !buffer.length) return "";
  const utf8 = buffer.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk", { fatal: false }).decode(buffer);
  } catch {
    return utf8;
  }
}

// —— run_command（跑系统命令；危险命令拒绝；cwd 必须落在 v2/ 内）——
export async function runCommandTool({ cmd, cwd = "", timeoutMs = 0 } = {}, ctx) {
  const startedAt = Date.now();
  const command = String(cmd || "").trim();
  if (!command) return { ok: false, tool: "run_command", error: "命令为空" };
  // 产物文件只能由对应 agent 写：总控不能用 run_command 绕过 write_file 白名单（实测有人用 node 脚本改 refs.json）。
  if (PRODUCT_FILE_RE.test(command) && PRODUCT_WRITE_RE.test(command)) {
    const error = "产物文件（prompt.h3.txt / refs.json / 四张表 / 段级 json）只能由对应 agent 写；总控不能用 run_command 绕过写权限——请用 call_agent 交给 enrich（整段重写）或 qc:segment（就地改）";
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "run_command", ok: false, refused: true, cmd: command, reason: "绕过产物写权限" });
    return { ok: false, tool: "run_command", cmd: command, refused: true, error, note: "用 call_agent 交给有写权限的 agent" };
  }
  const hit = DANGEROUS.find((d) => d.re.test(command));
  if (hit) {
    const error = `危险命令被拒绝执行（命中「${hit.why}」）：${command}`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "run_command", ok: false, refused: true, cmd: command, reason: hit.why });
    return { ok: false, tool: "run_command", cmd: command, refused: true, error, note: "危险命令（删除/格式化/关机/删库类）一律拒绝并说明" };
  }
  let workdir;
  try { workdir = scopePath(ctx, cwd || ".", { allowRoot: true }); } catch (error) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "run_command", ok: false, cmd: command, cwd: String(cwd || ""), error: String(error.message || error) });
    return { ok: false, tool: "run_command", cmd: command, cwd: String(cwd || ""), error: String(error.message || error), note: "越界工作目录已拒绝" };
  }
  const limit = Math.min(CMD_MAX_TIMEOUT_MS, Math.max(1000, Number(timeoutMs) || CMD_DEFAULT_TIMEOUT_MS));
  const result = await new Promise((resolve) => {
    // encoding:'buffer' → 自己按 UTF-8/GBK 解（见 decodeConsole）；默认按 UTF-8 解会把中文控制台输出变成乱码。
    exec(command, { cwd: workdir, timeout: limit, maxBuffer: CMD_MAX_BUFFER, windowsHide: true, encoding: "buffer" }, (error, stdoutBuf, stderrBuf) => {
      const timedOut = Boolean(error?.killed || error?.signal === "SIGTERM");
      resolve({
        exitCode: error ? (Number.isFinite(error.code) ? error.code : (timedOut ? -1 : 1)) : 0,
        stdout: decodeConsole(stdoutBuf), stderr: decodeConsole(stderrBuf),
        timedOut, spawnError: error && error.code === undefined ? String(error.message || error) : "",
      });
    });
  });
  const ok = result.exitCode === 0 && !result.timedOut;
  const out = {
    ok, tool: "run_command", cmd: command, cwd: path.relative(REL_BASE, workdir).replace(/\\/g, "/") || ".",
    exitCode: result.exitCode, timedOut: result.timedOut,
    stdout: result.stdout.slice(0, 8000), stderr: result.stderr.slice(0, 8000),
    stdoutChars: result.stdout.length, stderrChars: result.stderr.length,
    error: ok ? "" : (result.timedOut ? `命令超时（> ${Math.round(limit / 1000)} 秒），已终止` : (result.spawnError || `退出码 ${result.exitCode}`)),
  };
  await logEvent(ctx.jobId, {
    type: "agent-tool", tool: "run_command", ok, cmd: command, cwd: out.cwd, exitCode: out.exitCode, timedOut: out.timedOut,
    stdoutChars: out.stdoutChars, stderrChars: out.stderrChars, stdoutHead: out.stdout.slice(0, 300), stderrHead: out.stderr.slice(0, 300),
    error: out.error, elapsedMs: Date.now() - startedAt,
  });
  return out;
}

// —— read_log（读某任务的 log.ndjson 尾部 N 行）——
export async function readLogTool({ jobId = "", tail = 80 } = {}, ctx) {
  const id = String(jobId || ctx.jobId || "").trim();
  const n = Number.isInteger(Number(tail)) && Number(tail) >= 0 ? Number(tail) : 80;
  let text;
  try {
    text = await fs.readFile(logFile(id), "utf8");
  } catch (error) {
    const message = error?.code === "ENOENT" ? `任务 ${id} 没有 log.ndjson` : `读日志失败：${String(error?.message || error)}`;
    return { ok: false, tool: "read_log", jobId: id, error: message };
  }
  const all = text.split("\n").filter(Boolean);
  const slice = n === 0 ? all : all.slice(Math.max(0, all.length - n));
  const lines = slice.map((raw) => { try { return JSON.parse(raw); } catch { return { parseError: "坏行", raw: raw.slice(0, 200) }; } });
  await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_log", ok: true, targetJobId: id, total: all.length, returned: lines.length, tail: n });
  return { ok: true, tool: "read_log", jobId: id, total: all.length, returned: lines.length, lines };
}

// —— read_session（读某 agent 会话的**最近 tail 条**，供总控分析失败原因）——
// 只回**最近若干条**（默认 20，与 read_log 的 tail 同口径）：会话动辄十几万字符，整块回灌会把总控**本轮输入**撑爆
// （job-182312 实证：总控 read_session(enrich) 一次带进 14 万字符 → 超上限、如实停下）。要看更早的显式给 tail，或 read_file 读会话文件。
export async function readSessionTool({ agent = "", jobId = "", tail = 20 } = {}, ctx) {
  const id = String(jobId || ctx.jobId || "").trim();
  const who = String(agent || "").trim();
  if (!who) return { ok: false, tool: "read_session", error: "read_session 需要 agent（如 enrich / roles / qc:segment）" };
  const read = await readSession(id, who);
  if (read.missing) {
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_session", ok: false, targetJobId: id, agent: who, error: "没有该 agent 的会话" });
    return { ok: false, tool: "read_session", jobId: id, agent: who, missing: true, error: `任务 ${id} 没有 agent「${who}」的会话` };
  }
  const n = Number.isInteger(Number(tail)) && Number(tail) >= 1 ? Number(tail) : 20;
  const all = Array.isArray(read.entries) ? read.entries : [];
  const entries = all.length > n ? all.slice(all.length - n) : all;
  const note = all.length > n
    ? `只返回最近 ${n} 条（共 ${all.length} 条）。要看更早的用 tail 调大，或 read_file 读 data/${id}/sessions/${who}.jsonl（v2/ 相对路径）。`
    : "";
  await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_session", ok: true, targetJobId: id, agent: who, entries: all.length, returned: entries.length, tail: n, badLines: read.badLines.length });
  return { ok: true, tool: "read_session", jobId: id, agent: who, entries, totalEntries: all.length, returned: entries.length, tail: n, badLines: read.badLines, note };
}

// —— read_skill（**渐进式加载的唯一入口**，只读）——
// 白名单（硬拦）：只允许读 `v2/prompts/skills/**` 与三份顶层规范（usage_instructions / h3_shooting_rules / director_skill）。
//   · 越界路径 → **拒绝**，并按 write-denied 的口径记日志（`read-denied`），不静默。
//   · 文件不存在/名字对不上 → **如实报错并列出可用技能名**（不编、不兜底）。
//   · 读成功 → 返回**与磁盘逐字节一致的正文**（utf8 解码）。
// 它只判**结构**（路径在不在白名单、文件在不在）——内容怎么用仍归 agent。
const SKILLS_ROOT_ABS = path.resolve(SKILLS_DIR);

export function resolveSkillPath(name) {
  const raw = String(name || "").trim();
  if (!raw) return { ok: false, error: "read_skill 需要 name（技能文件名，如 08h-combat.md）" };
  // 允许带 prompts/ 或 skills/ 前缀（宽容写法）；去掉前缀后**必须只剩一个文件名**（不许目录穿越）。
  const stripped = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^prompts\//, "").replace(/^skills\//, "");
  const bad = !stripped || stripped.includes("/") || stripped.includes("..") || path.isAbsolute(stripped);
  if (bad) {
    return { ok: false, error: `越界路径已拒绝：read_skill 只允许读 prompts/skills/ 下的技能文件与 h3_shooting_rules.txt / usage_instructions.txt / director_skill.txt（实际：${raw}）` };
  }
  if (REGULATION_FILES.includes(stripped)) {
    return { ok: true, abs: path.join(PROMPTS_DIR, stripped), rel: `prompts/${stripped}`, name: stripped };
  }
  const abs = path.resolve(SKILLS_DIR, stripped);
  if (abs !== SKILLS_ROOT_ABS && !abs.startsWith(SKILLS_ROOT_ABS + path.sep)) {
    return { ok: false, error: `越界路径已拒绝：只允许读 prompts/skills/ 下的技能文件（实际：${raw}）` };
  }
  return { ok: true, abs, rel: `prompts/skills/${stripped}`, name: stripped };
}

export async function readSkillTool(args = {}, ctx) {
  const startedAt = Date.now();
  const by = String(ctx?.by || "conductor");
  // 参数名容错（ACI，2026-10-22）：模型实际会写成 name / path / file / skill 里的任意一个；
  //   只认 name 时它调一次就报错，然后要么放弃这份技能、要么白耗几轮（job-38d55b 的 qc 就这么空转的）。
  const name = String(args?.name ?? args?.path ?? args?.file ?? args?.skill ?? "").trim();
  const resolved = resolveSkillPath(name);
  if (!resolved.ok) {
    await logEvent(ctx.jobId, { type: "agent-tool", event: "read-denied", tool: "read_skill", ok: false, by, denied: true, name: String(name || ""), error: resolved.error });
    return { ok: false, tool: "read_skill", name: String(name || ""), denied: true, error: resolved.error, available: availableSkillNames() };
  }
  const stat = await fs.stat(resolved.abs).catch(() => null);
  if (!stat || !stat.isFile()) {
    const error = `没有这个技能文件：${resolved.name}`;
    await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_skill", ok: false, by, name: resolved.name, error });
    return { ok: false, tool: "read_skill", name: resolved.name, error, available: availableSkillNames() };
  }
  const raw = await fs.readFile(resolved.abs);
  const text = raw.toString("utf8");
  await logEvent(ctx.jobId, { type: "agent-tool", tool: "read_skill", ok: true, by, name: resolved.name, path: resolved.rel, bytes: stat.size, elapsedMs: Date.now() - startedAt });
  return { ok: true, tool: "read_skill", name: resolved.name, path: resolved.rel, bytes: stat.size, text };
}
