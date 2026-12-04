// 画布上直接管理「场景图」（用户 2026-10-21：缺什么图我直接在画布上添加，状态我也在画布上确认）。
//   POST /api/jobs/<id>/scene-image   multipart: scene=<场景名> + 一个图片文件 → 落 uploads/ 并挂到该场景
//   POST /api/jobs/<id>/scene-status  JSON: { scene, approved }        → 直接改该场景的确认状态
// 口径：这是**用户明确点名**的动作（上传时带 scene），不需要模型判断；程序只做结构写入 + 同步确认表/闸门。
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, safeName } from "./paths.js";
import { readState, writeState } from "./state.js";
import { safeUploadName, uniqueWriteName } from "./assets.js";
import { logEvent } from "./log.js";
import { sendJson, readBody, parseMultipart, dirExists } from "./httpUtil.js";

async function loadScenes(jobId) {
  const res = await readState(jobId, "scenes.json");
  if (!res.ok) return { ok: false, error: `读不到 scenes.json：${res.error}` };
  const doc = res.data && typeof res.data === "object" ? res.data : { scenes: [] };
  return { ok: true, doc, list: Array.isArray(doc.scenes) ? doc.scenes : [] };
}

// 确认表：有这条就改，没有就补一条（用户点名过的场景必须有记录）。
async function writeApproval(jobId, scene, file, approved, by) {
  const res = await readState(jobId, "scenes-approval.json");
  const doc = res.ok && res.data && typeof res.data === "object" ? res.data : { job: jobId, scenes: [] };
  const list = Array.isArray(doc.scenes) ? doc.scenes : [];
  let row = list.find((x) => String(x?.name ?? "").trim() === scene);
  if (!row) {
    row = { name: scene, key: safeName(scene, "scene"), image: "", status: "pending" };
    list.push(row);
  }
  if (file) {
    row.image = file;
    row.baseImage = file;
    row.source = "user";
    delete row.error;
    delete row.missing;
  }
  row.status = approved ? "approved" : "pending";
  row.approvedAt = approved ? new Date().toISOString() : "";
  row.approvedBy = approved ? by : "";
  if (!approved) row.gateNote = "产物集上撤回了确认";
  doc.scenes = list;
  doc.at = new Date().toISOString();
  await writeState(jobId, "scenes-approval.json", doc);
}

// 闸门同步：用户的决定就是最终决定，别让确认卡和审批表各说一套。
async function writeGate(jobId, scene, file, approved, by) {
  const res = await readState(jobId, "gates.json");
  if (!res.ok || !res.data || !Array.isArray(res.data.gates)) return;
  const doc = res.data;
  const gate = doc.gates.find((g) => ["previs_scenes", "scene_image"].includes(String(g?.step))
    && String(g?.scope ?? "").trim() === scene);
  if (!gate) return;
  if (file) gate.artifacts = [{ kind: "image", path: file, scene }];
  gate.status = approved ? "approved" : "pending";
  gate.decidedAt = approved ? new Date().toISOString() : "";
  gate.by = approved ? by : "";
  if (!approved) gate.note = "产物集上撤回了确认";
  await writeState(jobId, "gates.json", doc);
}

// POST /api/jobs/<id>/scene-image（multipart：scene 字段 + 一个图片文件）
export async function handleAttachSceneImage(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const contentType = String(req.headers["content-type"] || "");
  if (!/multipart\/form-data/i.test(contentType)) {
    return sendJson(res, 400, { ok: false, jobId, error: "只接受 multipart/form-data（scene 字段 + 一个图片文件）" });
  }
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] || match?.[2] || "").trim();
  if (!boundary) return sendJson(res, 400, { ok: false, jobId, error: "multipart 缺少 boundary" });
  let buffer;
  try {
    buffer = await readBody(req);
  } catch (error) {
    return sendJson(res, 413, { ok: false, jobId, error: String(error?.message || error) });
  }
  const parsed = parseMultipart(buffer, boundary);
  if (parsed.error) return sendJson(res, 400, { ok: false, jobId, error: parsed.error });
  const scene = String(parsed.parts.find((p) => p.name === "scene" && !p.filename)?.body?.toString("utf8") || "").trim();
  // mode：main＝换主图（默认）；extra＝追加一张"辅助局部特写"（保留主图，不动 image.file）
  const mode = String(parsed.parts.find((p) => p.name === "mode" && !p.filename)?.body?.toString("utf8") || "main").trim() || "main";
  const filePart = parsed.parts.find((p) => p.filename && p.body?.length);
  if (!scene) return sendJson(res, 400, { ok: false, jobId, error: "缺 scene（要挂到哪个场景，逐字用场景表里的名字）" });
  if (!filePart) return sendJson(res, 400, { ok: false, jobId, error: "没有收到图片文件" });

  const scenes = await loadScenes(jobId);
  if (!scenes.ok) return sendJson(res, 500, { ok: false, jobId, error: scenes.error });
  const entry = scenes.list.find((s) => String(s?.name ?? "").trim() === scene);
  if (!entry) {
    return sendJson(res, 404, {
      ok: false, jobId, scene,
      error: `场景表里没有「${scene}」`,
      scenes: scenes.list.map((s) => String(s?.name ?? "")).filter(Boolean),
    });
  }

  const uploadsDir = path.join(jobDir(jobId), "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const name = await uniqueWriteName(uploadsDir, safeUploadName(filePart.filename));
  const dest = path.resolve(uploadsDir, name);
  if (!dest.startsWith(path.resolve(uploadsDir) + path.sep)) {
    return sendJson(res, 403, { ok: false, jobId, error: "落点越界：只允许写 uploads/" });
  }
  await fs.writeFile(dest, filePart.body);
  const rel = `uploads/${name}`;

  const prev = entry.image && typeof entry.image === "object" ? entry.image : {};
  const hasMain = Boolean(String(prev.file || "").trim());
  if (mode === "extra" && hasMain) {
    // 辅助图＝周围环境（全景/侧面）：出片时一起当环境参考，防止侧面镜头穿帮（用户 2026-10-21 定）。
    const extras = Array.isArray(prev.extraFiles) ? prev.extraFiles : [];
    if (!extras.some((x) => String(x?.file || "").trim() === rel)) {
      extras.push({ file: rel, usage: "周围环境（全景/侧面）：出片时一起当环境参考，防止侧面镜头穿帮" });
    }
    entry.image = { ...prev, extraFiles: extras };
    await writeState(jobId, "scenes.json", scenes.doc);
    await logEvent(jobId, { type: "scene-image", phase: "attach-extra", scene, file: rel, bytes: filePart.body.length, by: "画布" });
    return sendJson(res, 200, { ok: true, jobId, scene, file: rel, bytes: filePart.body.length, mode: "extra" });
  }

  entry.image = {
    ...prev,
    id: String(prev.id || "").trim() || `scene-${safeName(scene, "scene")}`,
    kind: String(prev.kind || "").trim() || "场景底图",
    usage: String(prev.usage || "").trim() || "用户提供的场景底图（该场景所有镜头的环境基准）",
    file: rel,
    source: "user",
  };
  delete entry.image.previs45; // 不再拿旧的自动生成图当建模底图
  await writeState(jobId, "scenes.json", scenes.doc);

  const by = "画布上传（用户）";
  await writeApproval(jobId, scene, rel, true, by);
  await writeGate(jobId, scene, rel, true, by);
  await logEvent(jobId, { type: "scene-image", phase: "attach", scene, file: rel, bytes: filePart.body.length, by: "画布" });
  return sendJson(res, 200, { ok: true, jobId, scene, file: rel, bytes: filePart.body.length, mode: "main" });
}

// POST /api/jobs/<id>/scene-image-remove（JSON：{scene, file}）——只允许删"辅助图"；主图只能更换，不能删空。
export async function handleRemoveSceneExtra(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let payload = {};
  try {
    payload = JSON.parse(String(await readBody(req) || "{}"));
  } catch {
    return sendJson(res, 400, { ok: false, jobId, error: "请求体必须是 JSON" });
  }
  const scene = String(payload.scene || "").trim();
  const file = String(payload.file || "").trim();
  if (!scene || !file) return sendJson(res, 400, { ok: false, jobId, error: "需要 scene 与 file" });
  const scenes = await loadScenes(jobId);
  if (!scenes.ok) return sendJson(res, 500, { ok: false, jobId, error: scenes.error });
  const entry = scenes.list.find((s) => String(s?.name ?? "").trim() === scene);
  if (!entry) return sendJson(res, 404, { ok: false, jobId, scene, error: `场景表里没有「${scene}」` });
  const image = entry.image && typeof entry.image === "object" ? entry.image : {};
  if (String(image.file || "").trim() === file) {
    return sendJson(res, 409, { ok: false, jobId, scene, error: "这张是主图，不能删——要换请用「更换主图」" });
  }
  const extras = Array.isArray(image.extraFiles) ? image.extraFiles : [];
  const next = extras.filter((x) => String(x?.file || "").trim() !== file);
  if (next.length === extras.length) return sendJson(res, 404, { ok: false, jobId, scene, file, error: "这张补充图不在这条场景里" });
  entry.image = { ...image, extraFiles: next };
  await writeState(jobId, "scenes.json", scenes.doc);
  await logEvent(jobId, { type: "scene-image", phase: "remove-extra", scene, file, by: "画布" });
  return sendJson(res, 200, { ok: true, jobId, scene, file, removed: true });
}

// POST /api/jobs/<id>/scene-status（JSON：{scene, approved}）
export async function handleSceneStatus(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 413, { ok: false, jobId, error: String(error?.message || error) });
  }
  let payload = {};
  try {
    payload = JSON.parse(String(body || "{}"));
  } catch {
    return sendJson(res, 400, { ok: false, jobId, error: "请求体必须是 JSON" });
  }
  const scene = String(payload.scene || "").trim();
  if (!scene) return sendJson(res, 400, { ok: false, jobId, error: "缺 scene" });
  const scenes = await loadScenes(jobId);
  if (!scenes.ok) return sendJson(res, 500, { ok: false, jobId, error: scenes.error });
  const entry = scenes.list.find((s) => String(s?.name ?? "").trim() === scene);
  if (!entry) return sendJson(res, 404, { ok: false, jobId, scene, error: `场景表里没有「${scene}」` });
  const file = String(entry?.image?.file || "").trim();
  if (!file) return sendJson(res, 409, { ok: false, jobId, scene, error: `「${scene}」还没有图，不能确认——先上传一张` });
  const approved = payload.approved !== false;
  const by = "画布确认（用户）";
  await writeApproval(jobId, scene, file, approved, by);
  await writeGate(jobId, scene, file, approved, by);
  await logEvent(jobId, { type: "scene-image", phase: approved ? "approve" : "unapprove", scene, file, by: "画布" });
  return sendJson(res, 200, { ok: true, jobId, scene, approved });
}
