// 画布清单（**只读、纯结构**）：把任务里「看得见的东西」按画布四区归类。
//   · 素材类：uploads/（用户提供）、images/（agent 生成的参考图/机位版）、transitions/（转场图）
//   · 3D 预演类：scene3d/<场景>/render/（白模机位图）、storyboard/（分镜图）、video/（预演视频）
//   · 草稿成片类：不在这里——成片两档由 /api/jobs 的 segments 给出（客户端直接读）。
// 铁律：目录不在/没有文件 → 如实给空列表；不猜内容、不补默认、不造文件。
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, safeName } from "./paths.js";
import { readState } from "./state.js";

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov)$/i;

// 列一个目录里的文件（只该层；不存在＝空列表，不报错、不编）。
async function listDir(jobId, relDir, keep) {
  const abs = path.join(jobDir(jobId), relDir);
  let entries = [];
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !keep(entry.name)) continue;
    const stat = await fs.stat(path.join(abs, entry.name)).catch(() => null);
    out.push({
      rel: `${relDir}/${entry.name}`,
      name: entry.name,
      bytes: stat?.size ?? 0,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

// 场景目录名是 safeName(场景名)；拿 scenes.json 回表翻出原始场景名（翻不到就如实用目录名）。
async function sceneNames(jobId) {
  const file = path.join(jobDir(jobId), "scenes.json");
  const map = new Map();
  try {
    const doc = JSON.parse(await fs.readFile(file, "utf8"));
    for (const row of Array.isArray(doc?.scenes) ? doc.scenes : []) {
      const name = String(row?.name ?? "").trim();
      if (name) map.set(safeName(name, "scene"), name);
    }
  } catch {
    // 场景表不在/不是 JSON：只影响显示名，不影响清单
  }
  return map;
}

// 该场景最近的建模进度（只读 log.ndjson 尾部，不猜）：第几轮、处在哪个阶段。
async function sceneProgress(jobId, scene) {
  let text = "";
  try {
    text = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n").filter(Boolean).slice(-600);
  let lastWithRound = null;
  let lastAny = null;
  let total = 0;
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      if (e?.type !== "previs" || String(e?.scene || "") !== scene) continue;
      lastAny = e;
      if (Number(e?.rounds) > 0) total = Number(e.rounds);
      if (Number(e?.round) > 0) lastWithRound = e;
    } catch {
      // 坏行忽略
    }
  }
  if (!lastAny) return null;
  const phase = String(lastAny.phase || "");
  // 轮号：优先最近一条带轮号的事件；都没有就用总轮数（model-done 那种只带 rounds 的事件）。
  const round = Number(lastWithRound?.round) || (phase === "model-done" ? total : 0);
  return { round, rounds: total || Number(lastAny.rounds) || 0, phase, at: String(lastAny.at || "") };
}

export async function buildCanvasFiles(jobId) {
  const assets = {
    uploads: await listDir(jobId, "uploads", (n) => IMAGE_EXT.test(n)),
    images: await listDir(jobId, "images", (n) => IMAGE_EXT.test(n)),
    transitions: await listDir(jobId, "transitions", (n) => IMAGE_EXT.test(n)),
  };

  const names = await sceneNames(jobId);
  const root = path.join(jobDir(jobId), "scene3d");
  let dirs = [];
  try {
    dirs = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    dirs = [];
  }

  const previs = [];
  for (const key of dirs.sort((a, b) => a.localeCompare(b, "zh"))) {
    const renders = await listDir(jobId, `scene3d/${key}/render`, (n) => IMAGE_EXT.test(n) && !/-depth\.png$/i.test(n));
    const storyboards = await listDir(jobId, `scene3d/${key}/storyboard`, (n) => IMAGE_EXT.test(n));
    const videos = await listDir(jobId, `scene3d/${key}/video`, (n) => VIDEO_EXT.test(n));
    if (!renders.length && !storyboards.length && !videos.length) continue;
    // 每一轮的归档图（previs-run.mjs 每轮渲完会写 render.round<N>/）：画布上按"第 N 轮"排成过程时间线。
    const rounds = [];
    const sceneAbs = path.join(jobDir(jobId), "scene3d", key);
    const entries = await fs.readdir(sceneAbs, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const m = /^render\.round(\d+)$/.exec(entry.name);
      if (!m) continue;
      const files = await listDir(jobId, `scene3d/${key}/${entry.name}`, (n) => IMAGE_EXT.test(n) && !/-depth\.png$/i.test(n));
      if (files.length) rounds.push({ round: Number(m[1]), files });
    }
    rounds.sort((a, b) => a.round - b.round);
    previs.push({
      key,
      scene: names.get(key) || key,
      renders,
      storyboards,
      videos,
      rounds,
      progress: await sceneProgress(jobId, names.get(key) || key),
    });
  }

  // 场景表 + 确认表 → 画布上的「场景图」清单（缺图/待确认/已确认，用户可直接上传或确认）。
  const scenesRes = await readState(jobId, "scenes.json");
  const approvalRes = await readState(jobId, "scenes-approval.json");
  const approvalMap = new Map(
    (approvalRes.ok && Array.isArray(approvalRes.data?.scenes) ? approvalRes.data.scenes : [])
      .map((row) => [String(row?.name ?? "").trim(), row]),
  );
  const sceneImages = (scenesRes.ok && Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [])
    .map((row) => {
      const name = String(row?.name ?? "").trim();
      if (!name) return null;
      const file = String(row?.image?.file ?? "").trim();
      const ap = approvalMap.get(name) || {};
      const approved = String(ap?.status ?? "") === "approved";
      const extras = (Array.isArray(row?.image?.extraFiles) ? row.image.extraFiles : [])
        .map((x) => ({ file: String(x?.file ?? "").trim(), usage: String(x?.usage ?? "").trim() }))
        .filter((x) => x.file);
      return {
        name,
        file,
        extras,
        source: String(row?.image?.source ?? "").trim(),
        status: !file ? "missing" : (approved ? "approved" : "pending"),
        approvedBy: String(ap?.approvedBy ?? ""),
      };
    })
    .filter(Boolean);

  return { ok: true, jobId, assets, previs, sceneImages };
}
