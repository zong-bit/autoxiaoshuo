// 任务集（预设）HTTP 路由（唯一一份；server.js 只做转发，避免主路由文件继续膨胀）。
//   GET    /api/presets              任务集列表（id/name/字数/图数/音频参考/角色表字数/时间/使用次数/缩略图素材；默认按 lastUsedAt 倒序）
//   POST   /api/presets              JSON {name, story, assetIds?, storyStartTime?, audioAssetIds?, castSheet?, notes?} 创建（**原文必填**）
//   GET    /api/presets/<id>         详情（含原文全文 + 素材明细：素材名/类型/是否存在 + 音频参考 + **用户角色表全文**）
//   PATCH  /api/presets/<id>         JSON 部分更新（改名/改原文/改图/改起始时间/改音频参考/改角色表/改备注）
//   DELETE /api/presets/<id>         删除（**直接删除、不归档、不可恢复**；不影响素材库与已有任务）
//
// 口径：非法入参 → 400（说清哪一项）；不存在 → 404；id 非法（非 preset-<hex> 形态）→ 400。
// castSheet＝**用户角色表**（整体文本，可空）：**原样存/原样给**，程序不解析表里字段、不改用户的字（表名≠角色名）。
import { listPresets, createPreset, getPreset, patchPreset, deletePreset, isValidPresetId } from "./presets.js";

async function parseJson(req, readBody) {
  try { return { ok: true, payload: JSON.parse((await readBody(req)).toString("utf8") || "{}") }; }
  catch (error) { return { ok: false, error: String(error?.message || error) }; }
}

// 处理 /api/presets 下的路由；命中返回 true，未命中返回 false（交回 server.js）。
export async function routePresets({ req, res, url, parts, method, sendJson, readBody }) {
  if (parts[0] !== "api" || parts[1] !== "presets") return false;

  if (parts.length === 2) {
    if (method === "GET" || method === "HEAD") {
      const result = await listPresets();
      return sendJson(res, 200, {
        ...result,
        note: "任务集＝可复用的一套「原文 ＋ 参考图 id（＋起始时间 ＋ 音频参考）」（v2/data/_presets/<id>/，独立于任务、与资产集同级）；"
        + "只**记 assetIds / audioAssetIds**（引用不拷贝），新建任务时才由既有流程把图/音频复制进该任务 uploads/。",
      });
    }
    if (method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      const result = await createPreset({
        name: p.name, story: p.story, assetIds: p.assetIds, storyStartTime: p.storyStartTime, notes: p.notes, audioAssetIds: p.audioAssetIds, castSheet: p.castSheet,
      });
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, { ...result, note: result.note });
    }
    return sendJson(res, 405, { ok: false, error: `任务集接口不支持 ${method}：只支持 GET / POST` });
  }

  const id = parts[2];
  // id 非法（形态不对）：**如实 400**，不进目录、不读盘。
  if (!isValidPresetId(id)) {
    return sendJson(res, 400, { ok: false, id, error: `id 非法：${id}（任务集 id 形如 preset-<hex>）` });
  }

  if (parts.length === 3 && (method === "GET" || method === "HEAD")) {
    const result = await getPreset(id);
    if (!result.ok) return sendJson(res, 404, result);
    return sendJson(res, 200, {
      ...result,
      note: "含原文全文 + 素材明细（素材名/类型/是否存在）；素材被删的条目如实标 exists:false（不静默忽略）。",
    });
  }

  if (parts.length === 3 && method === "PATCH") {
    const parsed = await parseJson(req, readBody);
    if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
    const payload = parsed.payload || {};
    const patch = {};
    for (const key of ["name", "story", "assetIds", "storyStartTime", "audioAssetIds", "castSheet", "notes"]) {
      if (payload?.[key] !== undefined) patch[key] = payload[key];
    }
    if (Object.keys(patch).length === 0) {
      return sendJson(res, 400, { ok: false, error: "PATCH 至少要带 name / story / assetIds / storyStartTime / audioAssetIds / castSheet / notes 之一" });
    }
    const result = await patchPreset(id, patch);
    if (!result.ok) return sendJson(res, result.missing ? 404 : 400, result);
    return sendJson(res, 200, { ...result, note: result.unchanged ? result.note : `已更新任务集 ${id}` });
  }

  if (parts.length === 3 && method === "DELETE") {
    const result = await deletePreset(id);
    if (!result.ok) return sendJson(res, result.missing ? 404 : 500, result);
    return sendJson(res, 200, {
      ...result,
      note: `已直接删除任务集 ${id}（不归档、不可恢复）；素材库与已有任务不受影响。`,
    });
  }

  return sendJson(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
}
