// 预演规格的**容错归一**（2026-11-02）。
//
// 用户 2026-11-02：不能因为一两轮 JSON 拼写错误就判"模型能力不行"——拼错/字段名不标准是常见情况。
//   这里只做**机械**的别名与类型归一（不改数值、不增删体量、不猜内容），并如实返回修了哪些字段。
//   归不了（缺必填/类型完全不对）才交给上层报"spec 不合法"，归因记在程序侧，不计入模型能力。
const ALIAS = {
  center: ["pos", "position", "location", "centre"],
  size: ["dimensions", "dims", "extent"],
  rotZ: ["rot_z", "rotationY", "rotY", "yaw"],
  color: ["colour", "rgb", "tint"],
  name: ["id", "label"],
};

function num(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return v;
}

// 返回 { data, repairs }：repairs 是"程序替它修了哪些字段"的可核对清单。
export function normalizeSpec(raw) {
  const repairs = [];
  if (!raw || typeof raw !== "object") return { data: raw, repairs };
  const list = Array.isArray(raw.boxes) ? raw.boxes : (Array.isArray(raw.items) ? raw.items : null);
  if (!list) return { data: raw, repairs };
  raw.boxes = list.map((b, i) => {
    if (!b || typeof b !== "object") return b;
    const o = { ...b };
    for (const [canon, alts] of Object.entries(ALIAS)) {
      if (o[canon] == null) {
        const hit = alts.find((k) => o[k] != null);
        if (hit) {
          o[canon] = o[hit];
          repairs.push(`boxes[${i}].${hit}→${canon}`);
        }
      }
    }
    for (const k of ["center", "size"]) {
      if (Array.isArray(o[k])) {
        const before = o[k].slice();
        o[k] = o[k].map(num);
        if (before.some((v, j) => v !== o[k][j])) repairs.push(`boxes[${i}].${k}→number[]`);
      }
    }
    if (typeof o.rotZ === "string" && Number.isFinite(Number(o.rotZ))) {
      o.rotZ = Number(o.rotZ);
      repairs.push(`boxes[${i}].rotZ→number`);
    }
    if (typeof o.name === "number") {
      o.name = String(o.name);
      repairs.push(`boxes[${i}].name→string`);
    }
    return o;
  });
  return { data: raw, repairs };
}
