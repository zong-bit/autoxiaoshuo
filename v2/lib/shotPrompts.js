// 逐镜提示词（用户 2026-10-24 定）：H3 改成按镜出片后，每镜要有一份**单独**的提示词文件，
//   画布上也能单镜改词、单镜重抽——否则一镜坏就把整段拖下水。
//
// 口径（程序只做结构，不写内容）：
//   · 主提示词仍是 `segments/<n>/prompt.h3.txt`（六段式，唯一真源）；
//   · 逐镜提示词＝把它的 `detailed_description` 按 `[Shot N]` 切出**该镜那一镜**，其余段落原样保留
//     （subject_definitions / summary / retention_analysis / overall_soundscape / 合规声明）；
//   · 切出来的镜内标记统一写成 `[Shot 1]`、去掉 `At MM:SS.mmm` 前缀（它现在是一条独立短片，不是长片里的第几镜）；
//   · **只在缺失、或主提示词比它新时**才重写——人在画布上改过的单镜提示词不会被一次重渲悄悄覆盖。
import fs from "node:fs/promises";
import { stateFile } from "./paths.js";
import { readTextState } from "./state.js";

export function shotPromptRel(n, k) {
  return `segments/${Number(n)}/shots/shot-${Number(k)}.h3.txt`;
}
export function shotsDirRel(n) {
  return `segments/${Number(n)}/shots`;
}

// 主提示词 → 每镜一份（返回 [{index, text, excerpt}]；没有 [Shot N] 标记时返回空数组）。
export function splitPromptByShots(text) {
  const src = String(text || "");
  const marks = [...src.matchAll(/(?:At\s+\d{2}:\d{2}\.\d{3}\s+)?\[Shot\s+(\d+)\]/g)]
    .map((m) => ({ index: m.index ?? 0, no: Number(m[1]) }));
  if (!marks.length) return [];
  const head = src.slice(0, marks[0].index).trimEnd();
  // 单镜提示词里不能再说"本段共 N 个镜头"（H3 拿到的是**一条单镜短片**，那句话会诱导它多演）。
  const fixedHead = head.replace(/detailed_description\s*[:：]\s*本段共\s*\d+\s*个镜头[。.]?/i,
    "detailed_description：本镜为单镜头。");
  const tailStart = src.search(/\n\s*overall_soundscape\s*[:：]/i);
  const bodyEnd = tailStart >= 0 ? tailStart : src.length;
  const tail = tailStart >= 0 ? src.slice(tailStart).trim() : "";
  const out = [];
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = Math.min(i + 1 < marks.length ? marks[i + 1].index : src.length, bodyEnd);
    let body = src.slice(start, end).trim();
    body = body.replace(/^At\s+\d{2}:\d{2}\.\d{3}\s+/, "").replace(/^\[Shot\s+\d+\]/, "[Shot 1]");
    if (!body) continue;
    out.push({
      index: i + 1,
      text: [fixedHead, body, tail].filter(Boolean).join("\n\n"),
      head: fixedHead,
      body,
      tail,
      frames: null,
      excerpt: body.replace(/\s+/g, " ").slice(0, 200),
    });
  }
  return out;
}

// 确保逐镜提示词存在且不比主提示词旧；返回该段有几镜（失败如实返回 error）。
export async function ensureShotPrompts(jobId, n) {
  const main = await readTextState(jobId, `segments/${Number(n)}/prompt.h3.txt`);
  if (!main.ok || !String(main.text || "").trim()) {
    return { ok: false, error: `第 ${Number(n)} 段没有 prompt.h3.txt`, shots: 0 };
  }
  const shots = splitPromptByShots(main.text);
  if (!shots.length) return { ok: false, error: `第 ${Number(n)} 段提示词里没有 [Shot N] 标记（不是分镜写法）`, shots: 0 };
  const mainStat = await fs.stat(stateFile(jobId, `segments/${Number(n)}/prompt.h3.txt`)).catch(() => null);
  await fs.mkdir(stateFile(jobId, shotsDirRel(n)), { recursive: true });
  for (const s of shots) {
    const rel = shotPromptRel(n, s.index);
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    if (st?.isFile() && mainStat && st.mtimeMs >= mainStat.mtimeMs) continue;  // 人改过的单镜词不覆盖
    await fs.writeFile(stateFile(jobId, rel), `${s.text}\n`, "utf8");
  }
  return { ok: true, shots: shots.length, items: shots };
}

export async function readShotPrompt(jobId, n, k) {
  const res = await readTextState(jobId, shotPromptRel(n, k));
  return res.ok ? String(res.text || "") : "";
}

export async function writeShotPrompt(jobId, n, k, text) {
  await fs.mkdir(stateFile(jobId, shotsDirRel(n)), { recursive: true });
  await fs.writeFile(stateFile(jobId, shotPromptRel(n, k)), `${String(text || "").trim()}\n`, "utf8");
}

// ── 生成分组（用户 2026-10-24 修正）────────────────────────────────────
// H3 单条 4–15 秒，但它**能做内部切镜**：所以不足 4 秒的镜头不要强行并入同一个机位，
//   而是与相邻镜头**合成一条 H3 片段**——每镜保留自己的机位/景别/台词，H3 在同一条里切镜。
//   程序只按顺序凑时长（凑够 4 秒成一组，最多 15 秒），内容一个字不改。
export function groupShots(shots, fps, { minSec = 4, maxSec = 15 } = {}) {
  const list = Array.isArray(shots) ? shots.filter((s) => s && Number(s.frames) > 0) : [];
  const minF = Math.round(minSec * fps);
  const maxF = Math.round(maxSec * fps);
  // **整段装得进 H3 单条上限 → 只分一组**（用户 2026-11-29：预演/正片必须是同一条时间轴）。
  //   以前"凑够 4 秒就分一条"，一段 10 秒被拆成 2–3 条分别生成：
  //   拼接点前后的运镜/进门过程接不上，预演里有、正片里就没了。整段一条就不会有接缝。
  const total = list.reduce((sum, s) => sum + Math.max(1, Math.round(Number(s.frames) || 0)), 0);
  if (list.length && total >= minF && total <= maxF) {
    return [{ index: 1, shots: list.slice(), frames: total }];
  }
  const groups = [];
  let cur = [];
  let frames = 0;
  const flush = () => {
    if (!cur.length) return;
    groups.push({ index: groups.length + 1, shots: cur, frames });
    cur = [];
    frames = 0;
  };
  for (const s of list) {
    const f = Math.max(1, Math.round(Number(s.frames) || 0));
    if (frames > 0 && frames + f > maxF) flush();
    cur.push(s);
    frames += f;
    if (frames >= minF) flush();
  }
  flush();
  // **收尾纠正：末尾不足 minSec 的组必须处理掉**（用户 2026-10-24 报障：最后一组 51 帧＝2.1 秒，直接出不了片）。
  //   两种修法（都只改"怎么分组"，不动任何镜头内容）：
  //     ① 能并进前一组（两组合计 ≤ maxSec）→ 并进去；
  //     ② 并进去会超上限 → 从前一组末尾挪一镜过来，让两组都落在 [minSec, maxSec]。
  //   一次循环处理一组，最多 list.length 次，修不动就如实停下（由调用方报错，不硬凑）。
  for (let guard = 0; guard < list.length; guard += 1) {
    if (groups.length < 2) break;
    const last = groups[groups.length - 1];
    if (last.frames >= minF) break;
    const prev = groups[groups.length - 2];
    if (prev.frames + last.frames <= maxF) {
      prev.shots = [...prev.shots, ...last.shots];
      prev.frames += last.frames;
      groups.pop();
      continue;
    }
    if (prev.shots.length <= 1) break;
    const moved = prev.shots[prev.shots.length - 1];
    const movedF = Math.max(1, Math.round(Number(moved.frames) || 0));
    if (prev.frames - movedF < minF || last.frames + movedF > maxF) break;
    prev.shots = prev.shots.slice(0, -1);
    prev.frames -= movedF;
    last.shots = [moved, ...last.shots];
    last.frames += movedF;
  }
  groups.forEach((g, i) => { g.index = i + 1; });
  return groups;
}

export function groupPromptRel(n, g) {
  return `segments/${Number(n)}/shots/group-${Number(g)}.h3.txt`;
}

// 把一组镜头的单镜提示词拼成"一条片段"的六段式：保留每镜自己的机位/动作/台词，镜间加 H3 的时间码。
export function buildGroupPrompt(group, fps = 24) {
  const shots = Array.isArray(group?.shots) ? group.shots : [];
  if (!shots.length) return "";
  const first = shots[0];
  const head = String(first.head || "").replace(
    /detailed_description\s*[:：]\s*本镜为单镜头[。.]?/i,
    `detailed_description：本片段共 ${shots.length} 个镜头。`,
  );
  let cursor = 0;
  const bodies = shots.map((s, i) => {
    let body = String(s.body || "").replace(/^\[Shot\s+\d+\]/, `[Shot ${i + 1}]`);
    if (i > 0) {
      const mm = String(Math.floor(cursor / 60)).padStart(2, "0");
      const ss = (cursor % 60).toFixed(3).padStart(6, "0");
      body = `At ${mm}:${ss} ${body}`;
    }
    cursor += (Number(s.frames) || 0) / fps;
    return body;
  });
  const tail = String(first.tail || "");
  return [head, bodies.join("\n\n"), tail].filter(Boolean).join("\n\n");
}

// 组提示词落盘：缺失、或比组内最新单镜提示词旧 → 重写；人改过的组提示词（更新）不覆盖。
export async function ensureGroupPrompts(jobId, n, groups, fps = 24) {
  await fs.mkdir(stateFile(jobId, shotsDirRel(n)), { recursive: true });
  for (const g of groups) {
    const rel = groupPromptRel(n, g.index);
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    let newest = 0;
    for (const s of g.shots) {
      const ss = await fs.stat(stateFile(jobId, shotPromptRel(n, s.index))).catch(() => null);
      if (ss) newest = Math.max(newest, ss.mtimeMs);
    }
    if (st?.isFile() && st.mtimeMs >= newest) continue;
    await fs.writeFile(stateFile(jobId, rel), `${buildGroupPrompt(g, fps)}\n`, "utf8");
  }
}

export async function readGroupPrompt(jobId, n, g) {
  const res = await readTextState(jobId, groupPromptRel(n, g));
  return res.ok ? String(res.text || "") : "";
}

export async function writeGroupPrompt(jobId, n, g, text) {
  await fs.mkdir(stateFile(jobId, shotsDirRel(n)), { recursive: true });
  await fs.writeFile(stateFile(jobId, groupPromptRel(n, g)), `${String(text || "").trim()}\n`, "utf8");
}

