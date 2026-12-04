// 3D 白模**质检**（用户 2026-10-21：给白模加一道质控，"相似度不够就重新打磨"）。
//
// 它只做一件事：把「参考图 + 白模当前多机位渲染图」交给质检 agent，让它**一次把问题列全**（最多 6 条），
//   输出 { score, issues:[{item, expected, actual, fix}] }。
// 分工（沿用铁律）：程序只搬图片/搬事实、落盘、按阈值决定"要不要补一轮"；**"哪里不像、该怎么改"由 agent 判断**。
// 为什么不让它逐条循环：实测「质检一次只报一个问题、次次不通过」会把流程拖死——
//   所以提示词里写明"一次列全、最多 6 条"，上层**最多只补一次 6 轮**，然后无论有没有问题都交人审。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, safeName, stateFile } from "./paths.js";
import { readState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { describeLayout } from "./previs/blenderLocal.js";
// 导演锁定：用户已拍板的布景/机位要求，质检不要再当问题上报（与 qc:segment 同口径）。
import { listLocks, locksFactText } from "./directorLocks.js";

export const PREVIS_QC_AGENT = "previs:qc";
const PROMPT = path.join(PROMPTS_DIR, "agents", "previs.qc.txt");
const MAX_REF_IMAGES = 4;
const MAX_RENDER_IMAGES = 4;

export async function runPrevisQc(jobId, scene, ctx = {}, opts = {}) {
  // **复检口径**（用户 2026-10-30）：给了 prevIssues 就只核对"上一轮这些问题解决了没有"，
  //   **不许提新问题**——否则会出现"每轮质检只报一个新问题、永远不通过"的死循环（之前就是这么卡住的）。
  const prevIssues = Array.isArray(opts.prevIssues) ? opts.prevIssues : [];
  const key = safeName(scene, "scene");
  // 参考图：场景主图 + 辅助环境图（顺序有意义：主图在前）。
  const scenesRes = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
  const entry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
    ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === scene) : null;
  const refRels = [String(entry?.image?.file || "").trim(),
    ...(Array.isArray(entry?.image?.extraFiles) ? entry.image.extraFiles.map((x) => String(x?.file || "").trim()) : [])]
    .filter(Boolean).slice(0, MAX_REF_IMAGES);
  const refAbs = [];
  for (const rel of refRels) {
    const abs = stateFile(jobId, rel);
    const ok = await fs.stat(abs).then((st) => st.isFile()).catch(() => false);
    if (ok) refAbs.push(abs);
  }
  // 白模当前渲染图（按机位 id 排序、最多 4 张；深度图不算）。
  const renderDir = stateFile(jobId, `scene3d/${key}/render`);
  const renderFiles = (await fs.readdir(renderDir).catch(() => []))
    .filter((f) => f.toLowerCase().endsWith(".png") && !f.includes("-depth"))
    .sort()
    .slice(0, MAX_RENDER_IMAGES);
  const renderAbs = renderFiles.map((f) => path.join(renderDir, f));
  if (!refAbs.length) return { ok: false, error: `场景「${scene}」没有可用的参考图（scenes.json 的 image.file 为空或文件不在）` };
  if (!renderAbs.length) return { ok: false, error: `场景「${scene}」没有白模渲染图（scene3d/${key}/render/*.png）` };

  const system = await fs.readFile(PROMPT, "utf8");
  // **白模当前的体量清单（程序统计，不是从图里数）**：用户 2026-10-25——
  //   "数量对不对"必须能复现：程序给出"几类、各几个、长轴朝哪、纵深/横向位置"，质检只用它对照参考图，
  //   不要靠肉眼在渲染图里数（实测：肉眼会漏排，也会把同向的台子看成转了 90°）。
  const spaceRes = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const layout = spaceRes.ok ? describeLayout(spaceRes.data?.boxes) : "";
  // **参考图上"应该有什么"的清单**（2026-11-05 实障）：以前质检只拿"白模已经建了什么"去比图——
  //   单件（如唯一那张不锈钢解剖台）压根不在清单里，质检就永远不会核对它（用户："整段质检要求没提那个铁皮的"）。
  //   这里把建成前的读图清单（previs:inventory，模型从参考图点过名、带 count）一并给它，
  //   "清单里有、白模里没有"＝缺件，"白模里有、清单里没有"＝多建，都能量出来。
  const invRes = await readState(jobId, `scene3d/${key}/inventory.json`).catch(() => ({ ok: false }));
  const invItems = invRes.ok && Array.isArray(invRes.data?.items) ? invRes.data.items : [];
  const invText = invItems.length
    ? `【参考图上应该有的东西（建模型前的读图清单，只用来点名；数量可能有误差，最终以参考图为准）】\n`
      + invItems.slice(0, 40).map((it) => `- ${String(it?.name || "").trim()}：${Number(it?.count) || 1} 个`
        + `${it?.prominent ? "（显眼）" : ""}${String(it?.where || "").trim() ? `；位置：${String(it.where).trim()}` : ""}`).join("\n")
    : "";
  const lockFact = locksFactText(await listLocks(jobId).catch(() => []));
  const facts = [
    `【场景】${scene}`,
    `【图片顺序】前 ${refAbs.length} 张是**参考图**（主图在前、辅助环境图在后：${refRels.join(" / ")}）；`
      + `后面 ${renderAbs.length} 张是**白模当前渲染**（机位：${renderFiles.map((f) => f.replace(/\.png$/i, "")).join(" / ")}）。`,
    invText,
    layout ? `【白模当前的体量清单（程序按 space.json 统计；数量/位置/长轴一律以此为准，不要从图里数）】\n${layout}` : "",
    (invText && layout)
      ? "【逐项对照】**参考图清单里有、白模清单里没有的＝缺件（必须报）**；白模里多出来的＝多建（也要报）。"
        + "**单件的关键陈设（清单里写 1 个的，如解剖台/手术灯）也要逐条核**，不要跳过。"
        + "两边数量对不上时，**以你从参考图上数到的为准**（读图清单可能有误差），并在问题里写明「清单 X 个、图上 Y 个」。"
      : "",
    lockFact,
    prevIssues.length
      ? [
        `【复检口径（用户 2026-10-30 定）】只核对上一轮这 ${prevIssues.length} 条问题**是否已解决**：`,
        ...prevIssues.map((it, i) => `  ${i + 1}. ${String(it?.item || "")}：期望「${String(it?.expected || "")}」→ ${String(it?.fix || "")}`),
        "逐条判「已解决 / 未解决」；**不许提出新问题**（新发现只写进 `notes`，不进 `issues`、不扣分）；",
        "`issues` 里**只保留仍未解决的那几条**（item/expected/actual/fix 原样照抄上一轮）。只输出 JSON。",
      ].join("\n")
      : "请对照参考图检查白模，按要求**一次把问题列全**，只输出 JSON。",
  ].filter(Boolean).join("\n");

  const out = await askAgent(jobId, PREVIS_QC_AGENT, {
    newFacts: [facts],
    system,
    settings: ctx.settings,
    signal: ctx.signal,
    round: ctx.round,
    images: [...refAbs, ...renderAbs],
  });
  if (!out.ok) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_QC_AGENT, scene, phase: "fail", ok: false, error: out.error });
    return { ok: false, error: `质控调用失败：${out.error}` };
  }
  let data = null;
  try { data = extractJson(out.data.text); }
  catch (error) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_QC_AGENT, scene, phase: "parse-fail", ok: false, error: String(error?.message || error), raw: String(out.data.text).slice(0, 500) });
    return { ok: false, error: `质控输出不是合法 JSON：${String(error?.message || error)}` };
  }
  const score = Math.max(0, Math.min(100, Number(data?.score) || 0));
  const issues = (Array.isArray(data?.issues) ? data.issues : [])
    .slice(0, 6)
    .map((it) => ({
      item: String(it?.item || "").trim(),
      expected: String(it?.expected || "").trim(),
      actual: String(it?.actual || "").trim(),
      fix: String(it?.fix || "").trim(),
    }))
    .filter((it) => it.item || it.fix);
  await logEvent(jobId, { type: "previs", agent: PREVIS_QC_AGENT, scene, phase: "done", ok: true, score, issues: issues.length, detail: issues });
  return { ok: true, score, issues, at: new Date().toISOString() };
}
