// 两个**图片类质检**的材料组织（唯一一份实现）——参考图质检 qc:image / 转场质检 qc:transitions。
// 与 qc.js（文本类）同构：程序只做结构（找表、取图、拼事实），内容判断全交质检 agent；
// **绝不提交 ComfyUI 任务**（这两个质检只看已经产出的图，不重出图——重出图由总控决定）。
//
//   · qc:image：校验某条参考图（角色/场景/道具/转场）**是否符合该条目在表里的锚点**，
//     以及**有没有混入不该有的元素**（画面文字招牌、场景元素混进角色定妆图 …）。它**能就地改**的是
//     "这条在表里的锚点/生图提示词"（可落回产物字段）；真需要重出图 → 如实升级（不自动重出）。
//   · qc:transitions：校验 transitions.json 里 `bridgeNeed=需要` 的换场**是否真产出了图、图与上下游段落
//     时空是否一致**（场景/时间/光线/方位）；缺图或矛盾 → 判需修正或升级（不许静默放过）。
import fs from "node:fs/promises";
import { stateFile } from "./paths.js";
import { readState, readTextState } from "./state.js";
import { TABLES } from "./tables.js";

export const QC_IMAGE_ID = "qc:image";
export const QC_TRANSITIONS_ID = "qc:transitions";
const IMAGE_MAX = 6;

const TYPE_LABELS = { character: "角色", scene: "场景", prop: "道具", transition: "转场" };

// 解析出图目标：优先 {type,name}；兼容 {target:"character:名字"}；兼容"只给 name（跨三张表找）"。
export function parseTarget(args = {}) {
  let type = String(args?.type || "").trim();
  let name = String(args?.name || "").trim();
  const target = String(args?.target || "").trim();
  const m = target.match(/^(character|scene|prop|transition|frame|storyboard)\s*[:：]\s*(.+)$/);
  if (m) { type = type || m[1]; name = name || m[2].trim(); }
  if (!name && target && !m) name = target;
  return { type, name };
}

async function tableEntry(jobId, type, name) {
  const table = TABLES[type];
  if (!table) return { ok: false, error: `未知 type：${type || "(空)"}（可选 character/scene/prop/transition）` };
  const res = await readState(jobId, table.file);
  const list = res.ok && Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
  if (!list.length) return { ok: false, error: `读不到 ${table.file} 或表为空（${res.error || "空"}）` };
  const entry = list.find((item) => String(item?.name ?? "").trim() === name);
  if (!entry) return { ok: false, error: `${table.file} 里没有名为「${name}」的条目` };
  return { ok: true, entry, file: table.file, key: table.key };
}

// 各表的**名字清单**：给质检交叉核对"画面里是不是混进了别条的元素"。
// **为什么不附全表 JSON**（真事故 job-2d6f60）：全表体积随表增长——实测 transitions.json 32k ＋ props 15.7k
//   ＋ scenes 9.3k ＋ roles 4.4k ≈ 62k，加上 system/会话历史 → 单次 qc:image **需要 79644 字符 > 上限 65536**
//   → **请求根本没发出去**（日志「未发送该请求」）→ 自检永远过不了 → 在"自检过了才上卡"的口径下**永远不出卡**，
//   总控只好自己去查原因（又踩到下面的 run_command 引号坑）→ 任务停。
//   核对"混入别条元素"只需要**名字**；要看某条的锚点/提示词全文，让质检自己 `read_state` 读那张表（程序不替它裁内容）。
async function tablesFacts(jobId) {
  const rows = [];
  const specs = [["roles.json", "characters", "角色"], ["scenes.json", "scenes", "场景"], ["props.json", "props", "道具"]];
  for (const [file, key, label] of specs) {
    const res = await readState(jobId, file);
    if (!res.ok) continue;
    const names = (Array.isArray(res.data?.[key]) ? res.data[key] : []).map((x) => String(x?.name ?? "").trim()).filter(Boolean);
    rows.push(`- ${label}（${file}）：${names.join("、") || "（无）"}`);
  }
  const tx = await readState(jobId, "transitions.json");
  if (tx.ok) {
    const list = Array.isArray(tx.data?.transitions) ? tx.data.transitions : [];
    const brief = list.map((t) => `${t?.fromScene || "?"}→${t?.toScene || "?"}`);
    rows.push(`- 换场（transitions.json）：${brief.join("、") || "（无）"}`);
  }
  if (!rows.length) return [];
  return [`【各表条目**名字清单**（供交叉核对"画面里是不是混进了别条的元素"）】\n${rows.join("\n")}\n要看某条条目的锚点/生图提示词全文，用 read_state 读对应那张表（这里只给名字，避免把全表塞爆上下文）。`];
}

// ───────── qc:image 材料 ─────────
// 返回 { ok, facts, images, type, name } 或 { ok:false, error }。
export async function buildImageQcFacts(ctx, args = {}) {
  const { type, name } = parseTarget(args);
  if (!type || !name) return { ok: false, error: `参考图质检需要 type（character/scene/prop/transition/frame/storyboard）与 name（表里的条目名，或——frame/storyboard——段号）；实际 type=${type || "(空)"} name=${name || "(空)"}` };
  // 开场锚 / 镜头参考图（用户 2026-10-12：这些也要"先自检、过了才给人看"）→ 走段文件，不查表。
  if (type === "frame" || type === "storyboard") return await buildSegmentImageQcFacts(ctx, type, name);
  const found = await tableEntry(ctx.jobId, type, name);
  if (!found.ok) return found;
  const entry = found.entry;
  const rel = String(entry?.image?.file || "").trim();
  const abs = rel ? stateFile(ctx.jobId, rel) : "";
  if (!rel) return { ok: false, error: `「${name}」（${type}）还没有产出的参考图（image.file 为空）——没有图可质检（如实失败，不假装检查过）` };
  try { await fs.access(abs); } catch { return { ok: false, error: `「${name}」的表里 image.file=${rel}，但文件不存在——没有图可质检（如实失败）` }; }

  const story = await readTextState(ctx.jobId, "story.txt");
  const facts = [];
  facts.push(`【待质检的参考图】${TYPE_LABELS[type] || type}图「${name}」；文件=${rel}\n`
    + `【该条目在表里的现有内容（锚点 + 生图提示词；你是拿它当"标准"来核这张图）】\n${JSON.stringify(entry, null, 2)}`);
  facts.push(story.ok && story.text.trim() ? `【用户剧本】\n${story.text.trim()}` : "【注意】state 里没有可用的 story.txt（用户剧本）——核对锚点时如实说缺，不要凭空编。");
  facts.push(...await tablesFacts(ctx.jobId));
  facts.push("【本轮任务】按你的判定规则给出结论 JSON（verdict/summary/fixes/escalations）。这张图已作为视觉输入发给你。**你只质检、不重出图**；能就地改的写进 fixes（改该条目在表里的锚点/生图提示词），改不动的写进 escalations。");
  return { ok: true, facts, images: [abs], type, name };
}

// 开场锚 / 镜头参考图质检材料（**唯一一份**）：name＝**段号**（`3`），storyboard 可给 `3:2`（该段第 2 张）；
//   不给张号＝核该段全部 `storyboard-*.png`。与表类质检同口径：程序只找图、拼事实；内容判断全交质检 agent；**不重出图**。
async function buildSegmentImageQcFacts(ctx, type, name) {
  const m = String(name).match(/^(\d+)(?:\s*[:：]\s*(\d+))?$/);
  if (!m) return { ok: false, error: `${type} 质检的 name 应是**段号**（如 3，或 3:2 表示第 3 段第 2 张）；实际「${name}」` };
  const seg = Number(m[1]); const shot = m[2] || "";
  const segRes = await readState(ctx.jobId, "segments.json");
  const segs = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const segInfo = segs.find((s) => Number(s?.index) === seg);
  if (!segInfo) return { ok: false, error: `segments.json 里没有第 ${seg} 段——没有图可质检（如实失败）` };

  const cand = [];
  if (type === "frame") {
    cand.push({ rel: `segments/${seg}/frame.png`, label: `第 ${seg} 段 开场锚（起始帧）` });
  } else if (shot) {
    cand.push({ rel: `segments/${seg}/storyboard-${shot}.png`, label: `第 ${seg} 段 镜头参考图 第 ${shot} 张` });
  } else {
    const names = await fs.readdir(stateFile(ctx.jobId, `segments/${seg}`)).catch(() => []);
    const shots = names.filter((f) => /^storyboard-\d+\.png$/i.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    for (const f of shots) cand.push({ rel: `segments/${seg}/${f}`, label: `第 ${seg} 段 镜头参考图 ${f}` });
    if (!cand.length) cand.push({ rel: `segments/${seg}/storyboard.png`, label: `第 ${seg} 段 镜头参考图` });
  }
  const images = []; const map = [];
  for (const c of cand) {
    if (images.length >= IMAGE_MAX) break;
    const abs = stateFile(ctx.jobId, c.rel);
    try { await fs.access(abs); images.push(abs); map.push(`第 ${images.length} 张图 ＝ ${c.label}`); } catch { /* 缺 → 下文如实报 */ }
  }
  if (!images.length) return { ok: false, error: `第 ${seg} 段的${type === "frame" ? "开场锚" : "镜头参考图"}没有产出（文件不在）——没有图可质检（如实失败，不假装检查过）` };

  const facts = [];
  facts.push(`【待质检的图】第 ${seg} 段｜${type === "frame" ? "开场锚（起始帧）" : "镜头参考图"}｜共送 ${images.length} 张：\n${map.join("\n")}`);
  facts.push(`【本段信息（对照依据）】\n${JSON.stringify({ index: segInfo.index, segId: segInfo.segId, scene: segInfo.scene, title: segInfo.title, mode: segInfo.mode, startUnit: segInfo.startUnit, endUnit: segInfo.endUnit }, null, 2)}`);
  const promptRel = type === "frame" ? `segments/${seg}/frame.json` : `segments/${seg}/storyboard.json`;
  const pj = await readTextState(ctx.jobId, promptRel);
  facts.push(pj.ok && String(pj.text || "").trim() ? `【该图的出图依据（${promptRel}）】\n${pj.text.trim()}` : `【注意】读不到 ${promptRel}（出图依据）——如实说缺，不要凭空编。`);
  const story = await readTextState(ctx.jobId, "story.txt");
  if (story.ok && story.text.trim()) facts.push(`【用户剧本（判内容/位置关系的依据）】\n${story.text.trim()}`);
  const sc = await readState(ctx.jobId, "scenes.json");
  if (sc.ok) facts.push(`【场景表（判空间/锚点的依据）】\n${JSON.stringify(sc.data, null, 2)}`);
  const roles = await readState(ctx.jobId, "roles.json");
  if (roles.ok) facts.push(`【角色表（判角色身份/外观的依据）】\n${JSON.stringify(roles.data, null, 2)}`);
  facts.push("【本轮任务】按你的判定规则给出结论 JSON（verdict/summary/fixes/escalations）。上面这些图已作为视觉输入发给你。**你只质检、不重出图**：能就地改的写进 fixes；改不动（要重出图）→ 写进 escalations。");
  return { ok: true, facts, images, type, name };
}

// ───────── qc:transitions 材料 ─────────
// 返回 { ok, facts, images } 或 { ok:false, error }。
export async function buildTransitionsQcFacts(ctx) {
  const txRes = await readState(ctx.jobId, "transitions.json");
  if (!txRes.ok) return { ok: false, error: `读不到 transitions.json（${txRes.error}）——没有换场设计可质检` };
  const list = Array.isArray(txRes.data?.transitions) ? txRes.data.transitions : [];
  if (!list.length) return { ok: false, error: "transitions.json 里没有换场条目——没有可质检的换场" };
  const need = list.filter((t) => String(t?.bridgeNeed || "").trim() === "需要");

  const facts = [];
  const rows = list.map((t) => {
    const img = String(t?.image?.file || "").trim();
    return `- index=${t.index}｜${t.fromScene}（第 ${t.fromSegment} 段）→ ${t.toScene}（第 ${t.toSegment} 段）`
      + `｜同一大场景内延续：${t.sameScene ? "是" : "否"}｜是否需转场图：${t.bridgeNeed || "(未标)"}`
      + `｜转场图：${img ? `已产出 ${img}` : "**未产出（image.file 为空）**"}`
      + `｜手法=${t.technique || "(空)"}｜衔接设计=${t.description || "(空)"}｜转场指导=${t.directing || "(空)"}｜转场图提示词=${t.imagePrompt || "(空)"}`;
  });
  facts.push(`【换场清单（含图产出状态；共 ${list.length} 处，其中需转场图 ${need.length} 处）】\n${rows.join("\n")}`);
  facts.push(need.length
    ? "【本轮要重点核的】上面标记「是否需转场图＝需要」的换场：① **是否真产出了图**（image.file 为空＝缺图）；② **已产出的图与上下游段落是否时空一致**（场景/时间/光线/方位）。缺图或矛盾 → 判需修正或升级，**不许静默放过**。"
    : "【本轮要核的】本次没有任何 `bridgeNeed=需要` 的换场：如实说明「没有需要过渡图的换场」，不要硬找问题。");

  const story = await readTextState(ctx.jobId, "story.txt");
  if (story.ok && story.text.trim()) facts.push(`【用户剧本（判时空一致的依据）】\n${story.text.trim()}`);
  const sceneRes = await readState(ctx.jobId, "scenes.json");
  if (sceneRes.ok) facts.push(`【场景表（判场景/光线/方位一致的依据）】\n${JSON.stringify(sceneRes.data, null, 2)}`);
  const segRes = await readState(ctx.jobId, "segments.json");
  if (segRes.ok && Array.isArray(segRes.data?.segments)) {
    const brief = segRes.data.segments.map((s) => ({ index: s.index, scene: s.scene, summary: s.summary }));
    facts.push(`【段列表（上下游段落在同一时空的依据）】\n${JSON.stringify(brief, null, 2)}`);
  }

  // 视觉输入：已产出的转场图（缺图的那些没有图可送，由文本事实里明确标出"未产出"）
  const images = [];
  const map = [];
  for (const t of need) {
    const img = String(t?.image?.file || "").trim();
    if (!img || images.length >= IMAGE_MAX) continue;
    const abs = stateFile(ctx.jobId, img);
    try { await fs.access(abs); images.push(abs); map.push(`第 ${images.length} 张图 ＝ 换场 index=${t.index}（${t.fromScene}→${t.toScene}）`); } catch { /* 图不在 → 不送，事实里已标缺失 */ }
  }
  if (images.length) facts.push(`【随本轮附上的转场图（视觉输入，按下面顺序）】\n${map.join("\n")}`);
  facts.push("【本轮任务】按你的判定规则给出结论 JSON（verdict/summary/fixes/escalations）。**你只质检、不重出图**：能就地改的（改该换场的设计/图提示词）写进 fixes；缺图或时空矛盾改不动 → 写进 escalations（如实升级，交总控裁决）。");
  return { ok: true, facts, images };
}
