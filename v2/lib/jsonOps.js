// JSON 路径级原子编辑（2026-10-20，P6）：把"整篇重写"换成"只改指定字段"。
// 用途：预演规格（space.json）这类结构契约由 agent 大段重写时，容易顺手改坏别的字段/丢字段；
//   这里只允许 add / replace / remove 三种操作，**任一条非法则整批不生效**（全成全败），改完再由调用方做整体校验。
// 铁律：只搬结构，不解读内容；不做任何"猜你想改哪"的修正。

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

function pathLabel(path) {
  return path.map((p) => String(p)).join(".");
}

// operations: [{ path:["boxes",2,"center"], op:"replace", value:[...] }]
// 返回 { ok, doc, errors }；errors 非空时 doc 不存在（不改原对象）。
export function applyJsonOps(doc, operations, { maxOps = 200 } = {}) {
  if (!operations || !Array.isArray(operations) || !operations.length) {
    return { ok: false, errors: ["operations 必须是非空数组（每项 {path, op, value?}）"] };
  }
  if (operations.length > maxOps) {
    return { ok: false, errors: [`一次最多 ${maxOps} 条操作（实际 ${operations.length}）——分批改`] };
  }
  let next;
  try { next = structuredClone(doc); } catch { next = JSON.parse(JSON.stringify(doc)); }
  const errors = [];

  operations.forEach((op, index) => {
    const tag = `operations[${index}]`;
    const path = Array.isArray(op?.path) ? op.path : null;
    const kind = String(op?.op || "");
    if (!path || !path.length) { errors.push(`${tag} 缺 path（相对文档根，如 ["boxes",2,"center"]）`); return; }
    if (path.some((key) => FORBIDDEN.has(String(key)))) { errors.push(`${tag} path 含非法键：${pathLabel(path)}`); return; }
    if (!["add", "replace", "remove"].includes(kind)) { errors.push(`${tag} 的 op 只能是 add / replace / remove（实际「${kind}」）`); return; }
    if (kind !== "remove" && !Object.hasOwn(op, "value")) { errors.push(`${tag} 是 ${kind}，必须给 value`); return; }

    let parent = next;
    for (let i = 0; i < path.length - 1; i += 1) {
      const key = path[i];
      const value = parent?.[key];
      if (!value || typeof value !== "object") { errors.push(`${tag} 路径不存在：${pathLabel(path.slice(0, i + 1))}`); return; }
      parent = value;
    }
    const key = path[path.length - 1];
    const isArray = Array.isArray(parent);
    if (isArray) {
      const isAppend = kind === "add" && key === "-";
      const indexNum = Number(key);
      if (!isAppend && (!Number.isInteger(indexNum) || indexNum < 0 || indexNum > parent.length)) {
        errors.push(`${tag} 数组下标不合法：${pathLabel(path)}（想追加用 "-"）`);
        return;
      }
      if (kind === "add") {
        if (isAppend) parent.push(structuredClone(op.value));
        else parent.splice(indexNum, 0, structuredClone(op.value));
        return;
      }
      if (indexNum >= parent.length) { errors.push(`${tag} 数组下标越界：${pathLabel(path)}`); return; }
      if (kind === "remove") parent.splice(indexNum, 1);
      else parent[indexNum] = structuredClone(op.value);
      return;
    }
    if (!parent || typeof parent !== "object") { errors.push(`${tag} 父级不是对象：${pathLabel(path.slice(0, -1))}`); return; }
    const exists = Object.hasOwn(parent, key);
    if (kind === "add" && exists) { errors.push(`${tag} 字段已存在，要用 replace：${pathLabel(path)}`); return; }
    if (kind !== "add" && !exists) { errors.push(`${tag} 字段不存在：${pathLabel(path)}`); return; }
    if (kind === "remove") delete parent[key];
    else parent[key] = structuredClone(op.value);
  });

  if (errors.length) return { ok: false, errors };
  return { ok: true, doc: next, errors: [] };
}
