// 「定点修订单条」执行器（**唯一一份**，跨 roles / scenes / props / transitions）——
//
// 为什么需要它（用户 2026-10-13 定）：分段漂移的根因是"**只到步级、没有条目级定点能力**"；
//   同一个病在四张表上更隐蔽：它们是**整表产出 agent**（roles/scenes/props 由两步式 agent 一次交回整表，
//   transitions 由 transitions agent 一次交回全部换场）——于是"改一条"就得**整表重跑**，
//   其余条目常被顺手改动（措辞/字段漂移），下游按表取图的段就引用到了"没让人改、却变了"的锚点。
//   tools.js 的 `wholeTable` 缩表护栏只挡"条目被丢"，**挡不住"条目被改"**（那是另一条通道，见
//   call_agent 的 `onlyEntry` 定点护栏）。
// 本工具把"改一条"变成**定点**：只改**被点名的那一条**的指定字段，**其余条目逐字不动**——
//   这个保证由**工具形状**给出（只写回那一条），不靠模型自觉。
//
// 边界（铁律：程序只做结构）：
//   · 程序只校验：表名已知、条目名能**唯一定位**、`set` 是对象且字段名在**该表已知字段集**内、必须写 `reason`；
//   · **"改成什么"是内容判断，归总控**（程序不改写、不补全、不判好坏、不筛词）；
//   · `name` 与 `image`（生成图登记）**由程序管，不许手改**——改名会断掉引用，改 image 会冲掉已出的图。
//   · 视觉字段被改 → 该条已有的参考图**不再匹配**（如实报告 `imageStale`，**不静默删图、不假装有效**）。
import { readState, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { validateStructure } from "./validate.js";
import { parseSegIndex, isSegIndex } from "./paths.js";

// 表注册表（**唯一一份**）：table 名 → 文件 + 数组键 + 可改字段集（结构白名单）+ 视觉字段（改了图就过期）。
// 注：字段集**不含** `name`（身份，不可改）与 `image`（生成图登记，程序管）。
export const TABLES = {
  roles: {
    file: "roles.json", key: "characters", label: "角色表",
    fields: ["aliases", "appearanceAnchor", "wardrobe", "build", "age", "height", "voiceOnly"],
    visual: ["appearanceAnchor", "wardrobe", "build"],
  },
  scenes: {
    file: "scenes.json", key: "scenes", label: "场景表",
    fields: ["aliases", "space", "lighting", "palette", "materials", "visualAnchor", "timeOfDay", "weather"],
    visual: ["space", "lighting", "palette", "materials", "visualAnchor", "timeOfDay", "weather"],
  },
  props: {
    file: "props.json", key: "props", label: "道具表",
    fields: ["aliases", "kind", "anchor", "interactive", "states", "scene", "owner", "appearanceAnchor"],
    visual: ["kind", "appearanceAnchor"],
  },
  transitions: {
    file: "transitions.json", key: "transitions", label: "转场表",
    fields: ["technique", "bridgeNeed", "bridgeNeedReason", "imagePrompt", "fromScene", "toScene", "fromSegment", "toSegment", "continuous"],
    visual: ["technique", "imagePrompt"],
  },
};

// 值的可读短写（日志/回报用；对象截断）。
function brief(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
  const t = String(s);
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

// 找出**引用了这条表项**的段（结构判定：refs.json 的 type+name 命中，或段表 scene 命中该场景），
// 并给它们落 `_stale.json`（不删产物）。为什么需要（用户 2026-10-18）：
//   导演中途改一处表字段，以前"改完就完了"——已生成的段提示词仍拿着旧内容，总控也不知道该重做哪几段。
//   标失效只是**如实告知范围**，重做仍由总控逐段发起（enrich / qc:segment）。
const REF_TYPE_TO_TABLE = { character: "roles", scene: "scenes", prop: "props", transition: "transitions" };
async function markAffectedSegments(jobId, { table, name, reason }) {
  const segRes = await readState(jobId, "segments.json");
  const segments = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const affected = [];
  for (const seg of segments) {
    const n = parseSegIndex(seg?.index);
    if (!isSegIndex(n)) continue;
    const refsRes = await readState(jobId, `segments/${n}/refs.json`);
    const refs = refsRes.ok && Array.isArray(refsRes.data?.refs) ? refsRes.data.refs : [];
    const hitRef = refs.some((r) => REF_TYPE_TO_TABLE[String(r?.type || "")] === table
      && String(r?.name ?? "").trim() === name);
    const hitScene = table === "scenes" && String(seg?.scene ?? "").trim() === name;
    if (!hitRef && !hitScene) continue;
    affected.push(n);
    await writeState(jobId, `segments/${n}/_stale.json`, {
      stale: true,
      at: new Date().toISOString(),
      source: "table-patch",
      table,
      name,
      reason: String(reason || ""),
      note: "这条表项被定点修改过：本段的提示词/参考图需要按新值重做（enrich），不要拿旧产物出片。",
    });
  }
  return affected;
}

// 唯一入口：定点修订单条。args = { table, name, set:{字段:新值}, reason }
export async function patchTableEntry(jobId, args = {}, ctx = {}) {
  const startedAt = Date.now();
  const table = String(args?.table ?? "").trim();
  const spec = TABLES[table];
  if (!spec) {
    return { ok: false, tool: "patch_entry", error: `未知的表「${table || "(空)"}」；可选：${Object.keys(TABLES).join(" / ")}（分别对应 roles/scenes/props/transitions.json）` };
  }
  const name = String(args?.name ?? "").trim();
  if (!name) return { ok: false, tool: "patch_entry", error: "必须给 name（要改的那一条的条目名，逐字）。" };
  const set = args?.set;
  if (!set || typeof set !== "object" || Array.isArray(set) || !Object.keys(set).length) {
    return { ok: false, tool: "patch_entry", error: `set 必须是**非空对象**（形如 {"字段":新值}）；实际 ${JSON.stringify(set ?? null)}` };
  }
  const reason = String(args?.reason ?? "").trim();
  if (!reason) return { ok: false, tool: "patch_entry", error: "必须写 reason（为什么改这一条）——程序不替你想。" };
  const bad = Object.keys(set).filter((k) => !spec.fields.includes(k));
  if (bad.length) {
    return { ok: false, tool: "patch_entry", error: `字段不在${spec.label}的可改字段集内：${bad.join("、")}（可改：${spec.fields.join("、")}）。**name 与 image 由程序管，不许手改**（改名会断掉引用、改 image 会冲掉已出的图）。` };
  }

  const res = await readState(jobId, spec.file);
  if (!res.ok) return { ok: false, tool: "patch_entry", error: `读不到 ${spec.file}：${res.error}` };
  const list = Array.isArray(res.data?.[spec.key]) ? res.data[spec.key] : [];
  const hits = [];
  list.forEach((it, i) => { if (String(it?.name ?? "").trim() === name) hits.push({ it, i }); });
  if (!hits.length) {
    const names = list.map((it) => String(it?.name ?? "").trim()).filter(Boolean);
    return {
      ok: false, tool: "patch_entry",
      error: `${spec.label}里没有名为「${name}」的条目（现有 ${names.length} 条：${names.slice(0, 12).join("、")}${names.length > 12 ? "…" : ""}）。`,
    };
  }
  if (hits.length > 1) {
    return { ok: false, tool: "patch_entry", error: `${spec.label}里有 ${hits.length} 条同名「${name}」——无法唯一定位，先让对应 agent 去重。` };
  }

  const { it, i } = hits[0];
  // —— 逐条比对：只算**真的变了**的字段（值相同＝不算改动，避免白写一版）。 ——
  const changes = [];
  for (const k of Object.keys(set)) {
    if (JSON.stringify(it[k] ?? null) === JSON.stringify(set[k] ?? null)) continue;
    changes.push({ field: k, from: it[k] ?? null, to: set[k] ?? null });
  }
  if (!changes.length) {
    return { ok: true, tool: "patch_entry", applied: false, table, name, note: `「${name}」这些字段本来就等于要改的值，无需改动。` };
  }

  const nextEntry = { ...it, ...set };
  const nextList = list.map((x, idx) => (idx === i ? nextEntry : x));
  // **同一个别名只能有一个主人**（2026-10-31 job-9f9f28 实障）：总控给「走廊」补别名「停尸间过道」，
  //   而「停尸间（拆解间）」本来就收着这个别名 → 一个场次头同时属于两个场景；下游按别名归并时
  //   把剧本 1-4「停尸间过道 夜 **内**」判成了门外的「走廊」，女主下台后的整段都用了门外走廊的图。
  //   这里只做结构判断：新别名撞上别的条目 → **拒绝落盘**，等总控决定它到底归谁（不替人挑）。
  if (Array.isArray(set?.aliases)) {
    const key = (v) => String(v ?? "").trim();
    const mine = new Set([key(name), ...set.aliases.map(key)].filter(Boolean));
    const clash = [];
    for (const other of nextList) {
      const otherName = key(other?.name);
      if (!otherName || otherName === key(name)) continue;
      const otherKeys = [otherName, ...(Array.isArray(other?.aliases) ? other.aliases : [])].map(key).filter(Boolean);
      for (const k of otherKeys) if (mine.has(k)) clash.push(`${k}（已被「${otherName}」占用）`);
    }
    if (clash.length) {
      await logEvent(jobId, {
        type: "table-patch", ok: false, phase: "alias-conflict", table, name,
        clash: [...new Set(clash)], reason, round: ctx?.round || 0,
      });
      return {
        ok: false, tool: "patch_entry", table, name,
        error: `别名冲突：${[...new Set(clash)].join("、")}——同一个场次头/名字只能属于一条${spec.label}。`
          + `程序不改、也不替你挑：先决定它归哪一条（删掉另一条里重复的别名，或换个别名），再改。`,
      };
    }
  }
  await writeState(jobId, spec.file, { ...res.data, [spec.key]: nextList });

  // 视觉字段被改 → 已出的那张图**不再匹配**（如实报告；不删图、不假装有效）。
  const touchedVisual = changes.map((c) => c.field).filter((f) => spec.visual.includes(f));
  const hasImage = Boolean(String(it?.image?.id || "").trim() || String(it?.image?.file || "").trim());
  const imageStale = Boolean(hasImage && touchedVisual.length);

  // 结构提示（只提示、不拦截；口径与 call_agent 落盘后一致）。
  const structure = validateStructure(table, { [spec.key]: nextList });
  // 这条表项被动过 → 把**引用了它的段**如实标失效（不删产物；重做由总控发起）。
  const affectedSegments = await markAffectedSegments(jobId, { table, name, reason });

  await logEvent(jobId, {
    type: "table-patch", ok: true, table, file: spec.file, name, changes,
    untouched: Math.max(0, list.length - 1), imageStale, touchedVisual, reason, affectedSegments,
    round: ctx?.round || 0, elapsedMs: Date.now() - startedAt,
  });

  return {
    ok: true, tool: "patch_entry", applied: true, table, name, changes,
    untouched: Math.max(0, list.length - 1), imageStale, touchedVisual,
    affectedSegments,
    structureIssues: structure.issues,
    summary: `已**定点**改「${name}」（${spec.label}）：${changes.map((c) => `${c.field}: ${brief(c.from)} → ${brief(c.to)}`).join("；")}；`
      + `其余 ${Math.max(0, list.length - 1)} 条**未动**（工具形状保证：只写回这一条）。`
      + (structure.ok ? "" : `；结构提示 ${structure.issues.length} 条（不拦截）`)
      + (imageStale ? ` **注意：${touchedVisual.join("/")} 是视觉锚点——该条已有的参考图已不再匹配，需 call_media 重出并自检。**` : "")
      + (affectedSegments.length
        ? ` **受影响段：第 ${affectedSegments.join("、")} 段**——这些段的提示词/参考图已按旧值生成，需逐段重做 enrich（不要拿旧产物出片）。`
        : "（当前没有已生成的段引用它，无需重做段产物。）"),
    startedAt, elapsedMs: Date.now() - startedAt,
  };
}
