// 资产集（全局素材库）HTTP 路由（唯一一份；server.js 只做转发，避免主路由文件继续膨胀）。
//   GET    /api/assets?kind=&limit=        素材库列表（全局，与任务解耦；kind=audio 看“音频参考”）
//   POST   /api/assets                     multipart 上传（可多文件；可带 kind/name/note 字段；收图片与音频）
//   PATCH  /api/assets/<id>                JSON {name?,kind?,note?} 改名/改类型/改用途备注
//   DELETE /api/assets/<id>                删除（**直接删除、不归档、不可恢复**）
//   GET    /api/assets/<id>/file           素材文件流式读取（图片 inline / 音频可试听；?download=1 走附件下载）
//   POST   /api/jobs/<id>/assets/collect   把该任务产出的参考图**显式**收纳进素材库（不自动偷偷塞）
//
// 注：2026-10-08 撤掉了「角色表 cast 素材」那条路（JSON 建文本素材 + GET <id>/text + PATCH text）——
// 角色表改挂**任务集**（presets.js 的 castSheet：整体文本、原样存/原样给）；素材库这里**只收图片与音频**。
import { createReadStream } from "node:fs";
import path from "node:path";
import { listAssets, addAssets, patchAsset, deleteAsset, resolveAssetFile, collectJobAssets, attachLibraryAssetsToJob } from "./assets.js";

// 库只收两类：图片（png/jpg/webp/gif）与音频参考（wav/mp3/flac/m4a/aac/ogg/opus）；
// 扩展名白名单分别与 assets.js 的 IMAGE_EXT / AUDIO_EXT 一致。
const IMAGE_CT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif",
};
const AUDIO_CT = {
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".flac": "audio/flac",
  ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".opus": "audio/opus",
};

// 处理 /api/assets 下的路由；命中返回 true，未命中返回 false（交回 server.js）。
export async function routeAssets({ req, res, url, parts, method, sendJson, readBody, parseMultipart }) {
  if (parts[0] !== "api" || parts[1] !== "assets") return false;

  if (parts.length === 2) {
    if (method === "GET" || method === "HEAD") {
      const kind = url.searchParams.get("kind") || "";
      const limit = Number(url.searchParams.get("limit")) || 500;
      const result = await listAssets({ kind, limit });
      return sendJson(res, 200, {
        ...result,
        note: "资产集＝全局素材库（v2/data/_assets/<id>/，跨任务、独立存在）：这里是**素材库本身**；"
          + "任务只是引用素材（新建时多选，复制进任务 uploads/）。「某任务的参考图」请看 GET /api/jobs/<id>/assets。",
      });
    }
    if (method === "POST") {
      const contentType = String(req.headers["content-type"] || "");
      if (!/multipart\/form-data/i.test(contentType)) {
        return sendJson(res, 400, { ok: false, error: "只接受 multipart/form-data 上传（每个文件一个带 filename 的 part，另可带 kind/name/note 文本字段）" });
      }
      const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
      const boundary = (match?.[1] || match?.[2] || "").trim();
      if (!boundary) return sendJson(res, 400, { ok: false, error: "multipart 缺少 boundary" });
      let buffer;
      try { buffer = await readBody(req); } catch (error) { return sendJson(res, 413, { ok: false, error: String(error?.message || error) }); }
      const parsed = parseMultipart(buffer, boundary);
      if (parsed.error) return sendJson(res, 400, { ok: false, error: parsed.error });
      const files = parsed.parts.filter((p) => p.filename && p.body?.length);
      const meta = {};
      for (const p of parsed.parts) {
        if (p.filename || !p.name) continue;
        const text = p.body.toString("utf8").trim();
        if (["kind", "name", "note"].includes(p.name)) meta[p.name] = text;
      }
      if (!files.length) return sendJson(res, 400, { ok: false, error: "没有可入库的文件（每个文件一个带 filename 的 part）" });
      const result = await addAssets({ files, meta });
      const failed = result.skipped.length > 0;
      return sendJson(res, result.count > 0 ? 200 : 400, {
        ok: result.count > 0, count: result.count, added: result.added, skipped: result.skipped,
        error: result.count > 0 ? undefined : `没有文件入库：${result.skipped.map((s) => `${s.name}（${s.reason}）`).join("；")}`,
        note: `已入库 ${result.count} 个条目${failed ? `；跳过 ${result.skipped.length} 个（见 skipped）` : ""}`,
      });
    }
    return sendJson(res, 405, { ok: false, error: `资产集接口不支持 ${method}：只支持 GET / POST` });
  }

  if (parts.length === 3 && method === "PATCH") {
    let payload;
    try { payload = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch (error) { return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` }); }
    const patch = {};
    for (const key of ["name", "kind", "note"]) if (payload?.[key] !== undefined) patch[key] = payload[key];
    if (Object.keys(patch).length === 0) return sendJson(res, 400, { ok: false, error: "PATCH 至少要带 name / kind / note 之一" });
    const result = await patchAsset(parts[2], patch);
    if (!result.ok) return sendJson(res, result.missing ? 404 : 400, result);
    return sendJson(res, 200, { ...result, note: result.unchanged ? result.note : `已更新素材 ${parts[2]}` });
  }

  if (parts.length === 3 && method === "DELETE") {
    const result = await deleteAsset(parts[2]);
    if (!result.ok) return sendJson(res, result.missing ? 404 : 500, result);
    return sendJson(res, 200, {
      ...result,
      note: `已从素材库直接删除 ${parts[2]}（不归档、不可恢复）`,
    });
  }

  if (parts.length === 4 && parts[3] === "file" && (method === "GET" || method === "HEAD")) {
    const resolved = await resolveAssetFile(parts[2]);
    if (resolved.status) return sendJson(res, resolved.status, { ok: false, id: parts[2], error: resolved.error });
    const ext = path.extname(resolved.abs).toLowerCase();
    const type = IMAGE_CT[ext] || AUDIO_CT[ext] || "application/octet-stream";
    const download = url.searchParams.get("download") === "1";
    const disp = download
      ? `attachment; filename*=UTF-8''${encodeURIComponent(resolved.entry.name || path.basename(resolved.abs))}`
      : "inline";
    const headers = { "Content-Type": type, "Content-Length": resolved.bytes, "Content-Disposition": disp, "Accept-Ranges": "bytes" };
    if (method === "HEAD") { res.writeHead(200, headers); return res.end(); }
    res.writeHead(200, headers);
    return createReadStream(resolved.abs).pipe(res);
  }

  return sendJson(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
}

// POST /api/jobs/<id>/library-assets —— 给**已有任务**从资产集补图（追加、按 assetId 去重）。
//   用户 2026-12-03：总控让补人物图，界面只能新建任务时选图 → 运行中也要能挂一张库图进来。
export async function handleAttachLibraryAssets(req, res, jobId, sendJson, dirExists, readBody) {
  if (!(await dirExists())) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let payload = {};
  try { payload = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
    return sendJson(res, 400, { ok: false, jobId, error: '请求体不是合法 JSON（要 {"assetIds":["asset-…"]}）' });
  }
  const ids = Array.isArray(payload?.assetIds)
    ? payload.assetIds.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  if (!ids.length) return sendJson(res, 400, { ok: false, jobId, error: 'assetIds 为空（要 {"assetIds":["asset-…"]}）' });
  const result = await attachLibraryAssetsToJob(jobId, ids, { append: true });
  return sendJson(res, 200, {
    ok: true, jobId,
    added: result.refs, skipped: result.skipped, missing: result.missing, refs: result.allRefs,
    note: `已从资产集补入 ${result.refs.length} 张`
      + (result.skipped.length ? `、跳过 ${result.skipped.length} 条（已在本任务）` : "")
      + (result.missing.length ? `；找不到 ${result.missing.length} 个素材 id` : "")
      + "（下一轮会出现在用户参考图清单里，由 agent 判断用途）",
  });
}

// POST /api/jobs/<id>/assets/collect —— 显式收纳。
//   请求体可选 {files:[相对任务根的文件路径...]}：只收这几张（用户挑的）；不带 files＝收该任务全部合格参考图。
export async function handleCollectAssets(req, res, jobId, sendJson, dirExists, readBody) {
  if (!(await dirExists())) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let payload = {};
  try { payload = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { payload = {}; }
  const files = Array.isArray(payload?.files) ? payload.files : null;
  const result = await collectJobAssets(jobId, files);
  const scope = files ? `点名的 ${files.length} 个文件` : "该任务产出且 ready 的参考图";
  return sendJson(res, 200, {
    ...result,
    note: `已收纳${scope}：新增 ${result.added.length} 张、跳过 ${result.skipped.length} 条（候选 ${result.candidateCount}）`,
  });
}
