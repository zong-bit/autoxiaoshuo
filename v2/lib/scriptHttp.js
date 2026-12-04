// 「剧本化」HTTP 路由（唯一一份；server.js 只做转发）。
//   GET    /api/scripts                 列表
//   POST   /api/scripts                 {title, source, episodes, seconds, style?, aspect?} 建项目
//   GET    /api/scripts/<id>            详情（阶段状态 + 各阶段正文）
//   POST   /api/scripts/<id>/run        {stage, episode?, note?} 起跑当前阶段（后台跑，立即返回；前端轮询详情）
//   POST   /api/scripts/<id>/confirm    {stage, episode?} 确认通过（只有 ready 才能确认）
//   POST   /api/scripts/<id>/revise     {stage, episode?, note} 要求修改（记下意见，下次 run 带上）
//   DELETE /api/scripts/<id>            删除（直接删、不可恢复；正在跑拒绝）
import {
  listScriptProjects, getScriptProject, createScriptProject, runScriptStage,
  confirmScriptStage, reviseScriptStage, deleteScriptProject, isScriptRunning, isValidScriptId,
  revertEpisodeLines,
  insertMissingLines,
} from "./scriptProject.js";

async function parseJson(req, readBody) {
  try { return { ok: true, payload: JSON.parse((await readBody(req)).toString("utf8") || "{}") }; }
  catch (error) { return { ok: false, error: String(error?.message || error) }; }
}

export async function routeScripts({ req, res, url, parts, method, sendJson, readBody }) {
  if (parts[0] !== "api" || parts[1] !== "scripts") return false;

  if (parts.length === 2) {
    if (method === "GET" || method === "HEAD") {
      const result = await listScriptProjects();
      return sendJson(res, 200, {
        ...result,
        note: "剧本化＝独立流程（不读片段、不出图/片）：章节事件 → 故事骨架 → 改编策略 → 逐集剧本；每步确认后才进下一步。",
      });
    }
    if (method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const result = await createScriptProject(parsed.payload || {});
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 405, { ok: false, error: `剧本接口不支持 ${method}：只支持 GET / POST` });
  }

  const id = parts[2];
  if (!isValidScriptId(id)) return sendJson(res, 400, { ok: false, id, error: `id 非法：${id}（形如 scr-<hex>）` });

  if (parts.length === 3 && (method === "GET" || method === "HEAD")) {
    const result = await getScriptProject(id);
    if (!result.ok) return sendJson(res, result.notFound ? 404 : 400, result);
    return sendJson(res, 200, result);
  }
  if (parts.length === 3 && method === "DELETE") {
    const result = await deleteScriptProject(id);
    if (!result.ok) return sendJson(res, result.notFound ? 404 : 409, result);
    return sendJson(res, 200, { ...result, note: "已删除（直接删、不可恢复）" });
  }

  if (parts.length === 4) {
    const action = parts[3];
    if (action === "run" && method === "POST") {
      if (isScriptRunning(id)) return sendJson(res, 409, { ok: false, id, error: "这个剧本项目正在跑，等它结束再触发" });
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      // 后台跑：立即返回，前端轮询 GET /api/scripts/<id> 看状态与正文。
      runScriptStage(id, { stage: p.stage, episode: p.episode, note: p.note })
        .catch(() => { /* runScriptStage 内部已把失败写进 project.json */ });
      return sendJson(res, 200, { ok: true, id, started: true, stage: String(p.stage || ""), episode: Number(p.episode) || 0, note: "已开始；状态与正文用 GET /api/scripts/<id> 查" });
    }
    if (action === "confirm" && method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      const result = await confirmScriptStage(id, { stage: p.stage, episode: p.episode });
      if (!result.ok) return sendJson(res, 409, result);
      return sendJson(res, 200, result);
    }
    if (action === "revise" && method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      const result = await reviseScriptStage(id, { stage: p.stage, episode: p.episode, note: p.note });
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, result);
    }
    // 台词“改回原文”**不重跑模型**：定点替换/拆行（用户 2026-10-22：「要求写回去，每次都不一样」）。
    if (action === "revert" && method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      const result = await revertEpisodeLines(id, { episode: p.episode, reverts: p.reverts });
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, result);
    }
    // 缺失台词“补回”：模型只出插入指令，程序定点插入（**不重写整集**）。
    if (action === "insert" && method === "POST") {
      const parsed = await parseJson(req, readBody);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${parsed.error}` });
      const p = parsed.payload || {};
      const result = await insertMissingLines(id, { episode: p.episode, missing: p.missing });
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 405, { ok: false, error: `剧本接口不支持 ${method} /${action}` });
  }

  return sendJson(res, 404, { ok: false, error: `没有这个剧本接口：${url.pathname}` });
}
