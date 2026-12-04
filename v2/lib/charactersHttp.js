// 角色资产表 HTTP 路由（**唯一一份**；server.js 只做转发）。
// 角色资产表＝跨任务复用的角色库，落在 `v2/data/_assets/characters.json`（与图片/音频素材同级）。
//   GET    /api/characters            读整张表（含"哪些角色缺哪些关键字段"的如实清单）
//   POST   /api/characters            JSON 新建一条（必须 name）或按 id 更新（等价 PATCH）
//   PATCH  /api/characters/<id>       JSON 局部更新一条（字段见 characters.js）
//   DELETE /api/characters/<id>       删除一条（**直接删、不归档、不可恢复**）
//
// 口径：程序只做结构（读写/匹配/如实报缺）；缺的字段由"提问回路"去问用户，程序**不替作者填**。
import { readCharacters, upsertCharacter, removeCharacter, missingReport } from "./characters.js";

export async function routeCharacters({ req, res, parts, method, sendJson, readBody }) {
  if (parts[0] !== "api" || parts[1] !== "characters") return false;

  if (parts.length === 2) {
    if (method === "GET" || method === "HEAD") {
      const { characters } = await readCharacters();
      const missing = missingReport(characters);
      return sendJson(res, 200, {
        ok: true, count: characters.length, characters, missing,
        note: "角色资产表＝跨任务复用的角色库（v2/data/_assets/characters.json）："
          + "承载「剧本给不出、只有作者知道」的字段（性别呈现/年龄段/身高/声线）；缺的字段在 missing 里如实列出。",
      });
    }
    if (method === "POST") {
      let payload;
      try { payload = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
      catch (error) { return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` }); }
      const result = await upsertCharacter(payload);
      if (!result.ok) return sendJson(res, result.missing ? 404 : 400, result);
      return sendJson(res, 200, {
        ...result,
        note: `已写入角色资产表：${result.character.name}${result.missing.length ? `（仍缺：${result.missing.join("/")}）` : ""}`,
      });
    }
    return sendJson(res, 405, { ok: false, error: `角色资产表接口不支持 ${method}：只支持 GET / POST` });
  }

  if (parts.length === 3 && (method === "PATCH" || method === "POST")) {
    if (method === "POST") return sendJson(res, 409, { ok: false, error: "新建用 POST /api/characters（不带 id）；改某一条用 PATCH /api/characters/<id>" });
    let payload;
    try { payload = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch (error) { return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` }); }
    const result = await upsertCharacter({ ...payload, id: parts[2] });
    if (!result.ok) return sendJson(res, result.missing ? 404 : 400, result);
    return sendJson(res, 200, {
      ...result,
      note: `已更新角色资产表：${result.character.name}${result.missing.length ? `（仍缺：${result.missing.join("/")}）` : ""}`,
    });
  }

  if (parts.length === 3 && method === "DELETE") {
    const result = await removeCharacter(parts[2]);
    if (!result.ok) return sendJson(res, result.missing ? 404 : 400, result);
    return sendJson(res, 200, { ...result, note: `已从角色资产表删除 ${parts[2]}（不归档、不可恢复）` });
  }

  return sendJson(res, 404, { ok: false, error: "没有这个接口（角色资产表只支持 /api/characters 与 /api/characters/<id>）" });
}
