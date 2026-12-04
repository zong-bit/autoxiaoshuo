// 按需跑一次「3D 预演」（真起 Blender）：空间拆解（预演 agent）→ 白模渲染（每机位一张）。
// 为什么单独一个入口：这一步**慢**（起 Blender + 真调模型），不该塞进批量回归；调试点/验收时单独跑。
//
// 用法：
//   node tools/previs-run.mjs <jobId> "<场景名>"              # 默认走 blender-local（真实渲染），1 轮
//   node tools/previs-run.mjs <jobId> "<场景名>" --rounds 3   # 同一场景**连续跑 3 轮**（白模多轮打磨）
//   node tools/previs-run.mjs <jobId> "<场景名>" --no-agent   # 只渲染（已有 space.json + 机位时用）
//
// 说明：**只在命令行显式跑**——它会真的写任务产物（scene3d/<场景>/ 与位置注册表 positions.json）。
import fs from "node:fs/promises";
import { loadSettings } from "../lib/settings.js";
import { runPrevisSpace, runPrevisPlacement, runPrevisReview } from "../lib/previsSpace.js";
import { runBlenderLocal } from "../lib/previs/blenderLocal.js";
import { readState, writeState } from "../lib/state.js";
import { safeName, stateFile } from "../lib/paths.js";

const [, , jobId, scene, ...flags] = process.argv;
if (!jobId || !scene) {
  console.error('用法：node tools/previs-run.mjs <jobId> "<场景名>" [--rounds N] [--no-agent]');
  process.exit(2);
}

// `--rounds N`（默认 1）：同一场景**连续跑 N 轮**。每轮 = ① 调 agent 出空间规格 ② 渲白模。
// 为什么做成"一个进程连跑 N 轮"而不是让人手动跑 N 次：预演 agent 的**输入**就是上一轮的产物
//   （buildFacts 会自动把上一版 space.json 当材料附上）——"同一场景再跑一次＝新一轮"；连跑能把 N 轮的
//   客观指标一次摊开，人一眼看出"第几轮收敛"。轮与轮**串行**（不并发）：后一轮要读前一轮刚落盘的规格。
let rounds = 1;
const roundsIdx = flags.indexOf("--rounds");
if (roundsIdx >= 0) {
  const raw = flags[roundsIdx + 1];
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--rounds 需要一个 ≥1 的整数（收到「${raw ?? ""}」）`);
    process.exit(2);
  }
  rounds = n;
}
const skipAgent = flags.includes("--no-agent");
// `--orient`：**只跑一轮朝向修正**（在现有 space.json 上改 size/rotZ，不重新拆内容）。
//   用途：内容已经对了、只是某些东西朝向不对时，单独补这一步（用户 2026-10-23）。
const orientOnly = flags.includes("--orient");
// `--refine`：**只跑一轮"位置精修"**（在现有 space.json 上对齐行列/拉开行距，不增删、不改朝向）。
//   用途：数量/朝向已经对了，只剩"摆得不整齐/两件叠在一起"时单独补这一步（用户 2026-10-29）。
const refineOnly = flags.includes("--refine");
// 与 `--no-agent` 同时给时，**以 --no-agent 为准**（跳过 agent 只剩渲染，没有"轮"的概念）；如实提示一句。
if (skipAgent && rounds > 1) {
  console.log("[预演] 提示：`--rounds` 与 `--no-agent` 同时给出——以 `--no-agent` 为准（跳过 agent，只渲一次）。");
  rounds = 1;
}

// —— 场景图人工确认**闸门**（用户 2026-10-17）——
// 建模前必须能在 `scenes-approval.json` 里找到这个场景、且状态是 approved；
// 未确认/没有这张表/图不存在 → **拒绝执行并如实报错**，不静默放行（这就是"--approve 才进建模"的卡点）。
const approval = await readState(jobId, "scenes-approval.json");
if (!approval.ok) {
  console.error(`[预演] 拒绝执行：读不到场景图审批表 scenes-approval.json（${approval.error}）。`);
  console.error("        先跑 `node tools/previs-scenes.mjs <jobId>` 出场景图，再由人看过后跑 `--approve`。");
  process.exit(1);
}
const approvedRow = (Array.isArray(approval.data?.scenes) ? approval.data.scenes : [])
  .find((x) => String(x?.name ?? "").trim() === String(scene).trim()) || null;
if (!approvedRow) {
  console.error(`[预演] 拒绝执行：场景「${scene}」不在 scenes-approval.json 里——先出场景图并确认。`);
  process.exit(1);
}
if (String(approvedRow.status || "") !== "approved") {
  console.error(`[预演] 拒绝执行：场景「${scene}」的场景图尚未通过人工确认（当前 status=${approvedRow.status || "（空）"}）。`);
  console.error(`        场景图：${approvedRow.image || "（无）"}；请人看过后跑 \`node tools/previs-scenes.mjs ${jobId} --approve\` 再建模。`);
  process.exit(1);
}
const approvedImageAbs = approvedRow.image ? stateFile(jobId, approvedRow.image) : "";
if (!approvedImageAbs || !(await fs.stat(approvedImageAbs).then((s) => s.size > 0).catch(() => false))) {
  console.error(`[预演] 拒绝执行：场景「${scene}」审批表记的图不在或为空（${approvedRow.image || "（无图路径）"}）——先重新出图并确认。`);
  process.exit(1);
}

const base = await loadSettings();
const settings = { ...base, previs: { ...(base.previs || {}), enabled: true, provider: "blender-local" } };
const key = safeName(scene, "scene");
const dirRel = `scene3d/${key}`;

console.log(`[预演] 任务=${jobId} 场景=${scene} provider=blender-local rounds=${rounds}`);

// 盘上是否已有**可用的**白模产物（_spec.json + 至少一张机位渲染图）。
// 用途：多轮细化时某一轮 agent 偶发输出空契约，不该把前几轮成果全部作废（见下面的失败分支）。
async function existingRenders() {
  const spec = await fs.stat(stateFile(jobId, `${dirRel}/_spec.json`)).catch(() => null);
  const entries = await fs.readdir(stateFile(jobId, `${dirRel}/render`)).catch(() => []);
  const pngs = entries.filter((f) => f.toLowerCase().endsWith(".png") && !f.includes("-depth"));
  return { ok: Boolean(spec?.isFile() && pngs.length), renders: pngs.length };
}

// 本轮的**客观指标**（只从盘上的产物里数，不掺主观判断）——这是"收敛曲线"的数据源：
//   boxes 总数 / 清单缺漏(missing) / 清单疑似未对上(unmatched) / skipped 条数 / 白模 warnings（含机位类）/ 用到的配方(preset)数。
// 为什么不直接用 agent 的返回值：读 space.json 读数与 agent 返回值口径一致（runPrevisSpace 先写盘再返回），
//   而且 `--no-agent` 这一路没有 agent 返回值、照样能统计——一份实现覆盖两条路。
async function roundMetrics(warnings) {
  const res = await readState(jobId, `${dirRel}/space.json`);
  const data = res.ok && res.data ? res.data : {};
  const boxes = Array.isArray(data.boxes) ? data.boxes : [];
  return {
    boxes: boxes.length,
    check: data.inventoryCheck || null,        // 没有 inventoryCheck（旧产物/人给的规格）→ null，打印时写"无"
    skipped: Array.isArray(data.skipped) ? data.skipped.length : 0,
    presets: boxes.filter((b) => String(b?.preset || "").trim()).length,
    warnings: Array.isArray(warnings) ? warnings : [],
  };
}

// 逐轮打印一行（格式**固定**，便于人/脚本一眼对比"第几轮收敛"）。
function printRound(round, m) {
  const chk = m.check
    ? `清单缺漏=${(m.check.missing || []).length} 未对上=${(m.check.unmatched || []).length}`
    : "清单缺漏=无 未对上=无";
  const camWarn = m.warnings.filter((w) => String(w).includes("机位")).length;
  console.log(`[预演] 第 ${round} 轮：boxes=${m.boxes} ｜ ${chk} ｜ skipped=${m.skipped} ｜ warnings=${m.warnings.length}（机位类 ${camWarn}）｜ 用配方=${m.presets}`);
}

// 归档**本轮的规格与白模图**，供事后逐轮对比。
// 为什么连白模图也归档：`render/` **每轮都会被覆盖**——只存 space.round<N>.json 的话，"第 1 轮长什么样"就回不来了；
//   归档到 `render.round<N>/` 后，各轮图各自留档（交付时按轮取名另存）。
// 命名固定为 round<N>：同名覆盖是接受的（重跑同一轮），但**绝不删别的轮次**（各轮各用各的名字）。
async function archiveRound(round, renders) {
  const copy = async (fromRel, toRel) => {
    try { await fs.copyFile(stateFile(jobId, fromRel), stateFile(jobId, toRel)); return true; }
    catch { return false; }   // 源不存在就跳过（如没渲过就没有 previs.json），不报错
  };
  await copy(`${dirRel}/space.json`, `${dirRel}/space.round${round}.json`);
  await copy(`${dirRel}/previs.json`, `${dirRel}/previs.round${round}.json`);
  const list = Array.isArray(renders) ? renders : [];
  if (!list.length) return 0;
  const imgDirRel = `${dirRel}/render.round${round}`;
  await fs.mkdir(stateFile(jobId, imgDirRel), { recursive: true });
  let n = 0;
  for (const r of list) {
    for (const rel of [r.rel, r.depth].filter(Boolean)) {
      if (await copy(rel, `${imgDirRel}/${String(rel).split("/").pop()}`)) n += 1;
    }
  }
  return n;
}

// **每轮只负责一个维度**（用户 2026-10-23 定）：粗排 → 补漏 → 精细位置 →（最后一轮）朝向。
//   为什么这么分：多轮里如果每轮都"整体重写"，模型会在几个问题之间来回打架（实测：改朝向时把货架厚度改了、
//   补数量时又把朝向改回去）。把维度拆开、每轮只盯一件事，才收敛得住。
const ROUND_PHASES = [
  { key: "blockout", title: "粗排", instruction: "只做**加体量 + 大致位置/尺寸**：把参考图里显眼的东西先都摆进来，位置能对上画面就行，不追求精细对齐、也不管朝向。" },
  { key: "fill", title: "补漏", instruction: "只做**补漏/补数量**：拿物件清单逐条对，缺的补、少摆的按 count 补齐；已经有了的**不要动**（位置/尺寸/朝向都别改）。" },
  { key: "refine", title: "精细位置", instruction: "只做**位置精修**：同一批家具对齐成行列、贴墙的贴到墙内侧、行距拉开；**不改数量、不增删、不改朝向**。" },
  { key: "orient", title: "朝向", instruction: "只做**朝向**：长边顺墙、正面朝室内（只允许 size 的 X/Y 互换、rotZ、≤0.5m 的 center 微调）。" },
];

function phaseOf(round, rounds, orientOnly, refineOnly) {
  if (orientOnly) return ROUND_PHASES[ROUND_PHASES.length - 1];
  if (refineOnly) return ROUND_PHASES[ROUND_PHASES.length - 2];
  if (rounds <= 1) return null;
  // **多轮＝粗模 → 朝向 → 精修**（2026-10-30 恢复用户口径「粗模/朝向/精修/复检」）。
  //   轮数 3 就是一轮一个方向，谁也不抢谁的活；复检由 previsPipeline 的质控负责（不在本脚本里）。
  //   轮数 >3 时，中间多出来的轮全部做"补漏"（不改位置/朝向）。
  if (rounds === 2) return [ROUND_PHASES[0], ROUND_PHASES[2]][round - 1];
  const seq = [ROUND_PHASES[0], ROUND_PHASES[3]];
  for (let i = 0; i < rounds - 3; i += 1) seq.push(ROUND_PHASES[1]);
  seq.push(ROUND_PHASES[2]);
  return seq[round - 1];
}

let lastNote = "";
for (let round = 1; round <= rounds; round += 1) {
  // **最后单独一轮是"朝向轮"**（用户 2026-10-23 定）：只修朝向/长边方向，别的轮次完全不碰这个问题。
  //   `--orient` ＝ 只跑这一轮（在已有规格上改 size/rotZ）。
  const phase = phaseOf(round, rounds, orientOnly, refineOnly) || { key: "single", title: "单轮" };
  const orientRound = phase.key === "orient";
  const ctx = { jobId, settings, signal: null, round, rounds, phase, ...(orientRound ? { mode: "orient" } : {}) };
  if (rounds > 1) console.log(`[预演] ===== 第 ${round}/${rounds} 轮（${phase.title}）=====`);

  if (!skipAgent) {
    console.log(orientRound ? "[预演] ① 朝向修正（只改 size/rotZ，不增删）…" : "[预演] ① 空间拆解（预演 agent）…");
    // **精修轮的硬护栏**（2026-10-29 实障：精修把"中前床"删掉来解决重叠 → 8 张床）：
    //   精修只允许"挪位置"，件数/名字/尺寸按上一版逐项对；违反就把上一版写回去，不采纳本次结果。
    const prevSpace = refineOnly ? await readState(jobId, `${dirRel}/space.json`) : null;
    const sp = await runPrevisSpace({ scene }, ctx);
    if (refineOnly && prevSpace?.ok && Array.isArray(prevSpace.data?.boxes)) {
      const after = await readState(jobId, `${dirRel}/space.json`).catch(() => ({ ok: false }));
      const A = prevSpace.data.boxes;
      const B = after.ok && Array.isArray(after.data?.boxes) ? after.data.boxes : null;
      const bad = [];
      if (!B) bad.push("没有产出 boxes");
      else {
        if (A.length !== B.length) bad.push(`件数 ${A.length}→${B.length}`);
        const byName = new Map(A.map((b) => [String(b.name || ""), b]));
        for (const b of B) {
          const a = byName.get(String(b.name || ""));
          if (!a) { bad.push(`多出「${b.name}」`); continue; }
          for (let i = 0; i < 3; i += 1) {
            const sa = Number(a.size?.[i] || 0);
            const sb = Number(b.size?.[i] || 0);
            if (sa > 0 && Math.abs(sb - sa) / sa > 0.05) { bad.push(`「${b.name}」尺寸 ${JSON.stringify(a.size)}→${JSON.stringify(b.size)}`); break; }
          }
        }
      }
      if (bad.length) {
        await writeState(jobId, `${dirRel}/space.json`, prevSpace.data);
        console.error(`[预演] 精修违反护栏（${bad.slice(0, 4).join("；")}）→ **已回滚到精修前**，不采纳本次结果`);
      } else {
        console.log("[预演] 精修护栏：件数/名字/尺寸都没变，只采纳位置调整");
      }
    }
    if (!sp.ok) {
      // **已有合格产物就别整体失败**（2026-10-22 job-ea8278 实测）：多轮细化时，某一轮模型偶发输出空契约
      //   （cameras 0 / boxes 非数组）不该把前几轮已经渲好的白模全部作废——沿用上一轮的 _spec + 白模图即可。
      const prior = await existingRenders();
      if (prior.ok) {
        // **不能 exit 0**（2026-11-02 实障）：停尸间本轮 layout 失败、脚本沿用 11/1 的旧白模，
        //   却返回 exit=0——批量日志写成"DONE 建模：停尸间 exit=0"，人以为重建过了，实际问题原样还在。
        //   改用退出码 3 并在 stdout 明说"未重建"，批量脚本/人一眼能分清"重建成功"与"沿用旧产物"。
        console.error(`[预演] 第 ${round} 轮空间拆解失败，**沿用上一轮的合格产物**（_spec.json + ${prior.renders} 张白模图，本轮未重建）`);
        console.error(`       本轮失败原因（如实记录）：${sp.error}`);
        console.log(`[预演] ${rounds > 1 ? `第 ${round}/${rounds} 轮` : ""}提前收工：**未重建**，沿用上一轮产物`);
        process.exit(3);
      }
      console.error(rounds > 1 ? `[预演] 第 ${round} 轮失败，已停（① 空间拆解：${sp.error}）` : `[预演] ① 失败：${sp.error}`);
      console.error("（也可以由人给：把空间/机位写进场景条目的 space，或用 write_positions 录机位）");
      process.exit(1);
    }
    console.log(`[预演] ① 完成：${sp.summary}`);
    console.log(`       依据参考图：${sp.sourceImage || "（没有可直接看的参考图——按空间文字拆的）"}`);
    console.log(`       空间规格 → ${sp.space}（boxes=${sp.boxes}）`);
    // 两步走的产物 + 对账摘要（缺料就如实说缺，不静默）：清单文件 + 显眼物建了/跳了/漏了各几件。
    console.log(`       物件清单 → ${sp.inventory || "（没拿到清单：这一步没出图或看图失败）"}`);
    const chk = sp.inventoryCheck || {};
    console.log(`       清单对账：显眼物 ${chk.prominent ?? 0}/${chk.total ?? 0}｜建了 ${(chk.built || []).length}｜交代跳过 ${(chk.skipped || []).length}｜漏 ${(chk.missing || []).length}`);
    for (const w of sp.warnings || []) console.log(`       ⚠ ${w}`);

    // ①-b 机位 + 站位（一次问完）：机位是硬要求（渲染就要用）；站位可缺（沿用上一份、白模照渲）。
    //   · 第 1 轮必须出；最后一轮（布局定稿）复核一次；
    //   · 中间轮沿用上一份，不重复问——它们跟"这轮修粗排/补漏/精修"无关，反复重出只会漂移。
    if (round === 1 || round === rounds || orientOnly) {
      console.log("[预演] ①-b 机位 + 站位（一次排完）…");
      const placed = await runPrevisPlacement({ scene }, ctx);
      if (!placed.ok) {
        console.error(`[预演] 机位/站位失败：${placed.error}（没有机位就渲不出图）`);
        process.exit(1);
      }
      console.log(`[预演] ①-b 机位：${(placed.cameras || []).map((c) => c.id).join("/")}`);
      console.log(`[预演] ①-c 站位：${(placed.slots || []).map((s) => `${s.id}${s.occupant ? `=${s.occupant}` : ""}`).join("/") || "（无）"}`);
    }
  } else {
    console.log("[预演] ① 跳过（--no-agent）");
  }

  // ② 白模渲染（可能一轮里渲多次：首渲 → 复核后重渲）
  const renderOnce = async (label) => {
    console.log(`[预演] ② 白模渲染（${label}，起 Blender）…`);
    const out = await runBlenderLocal(jobId, { scene }, ctx);
    if (!out.ok) {
      console.error(rounds > 1 ? `[预演] 第 ${round} 轮失败，已停（② 白模渲染·${label}：${out.error}）` : `[预演] ② 失败：${out.error}`);
      if (out.stderrTail) console.error(`        Blender 尾巴：${String(out.stderrTail).slice(-400)}`);
      process.exit(1);
    }
    console.log(`[预演] ② 完成（${label}）：${out.renders.length} 张白模图`);
    for (const x of out.renders) console.log(`   • ${x.rel}  (${(x.bytes / 1024).toFixed(0)} KB)${x.desc ? `  — ${x.desc}` : ""}`);
    console.log(`[预演] 清单：${out.manifest}`);
    return out;
  };
  let r = await renderOnce("首渲");
  lastNote = r.note;

  // ③ **看图自检——只做最后一轮**（用户 2026-10-25 定：前面的拆分动作做过了，质检收到最后一轮）。
  //   口径：体量/机位/站位**一次核完**（看的是同一批渲染图），模型说 `needFix:false` → pass；
  //   说需要改 → 当场改、程序重渲**一次**，改完就地放行（不回头再审一轮）。
  //   **精修轮跳过复核**（2026-10-29 实障：复核会把精修的结果再整场改一遍，把床删掉/改尺寸）——
  //   精修只允许挪位置，前面已有硬护栏，不需要再来一次"自由改"。
  if (!skipAgent && !refineOnly && (round === rounds || orientOnly)) {
    const rev = await runPrevisReview({ scene }, ctx);
    if (!rev.ok) {
      console.error(`[预演] ③ 复核没跑成（保留首渲结果）：${rev.error}`);
    } else if (rev.changed) {
      const c = rev.changes || {};
      console.log(`[预演] ③ 复核：已改（体量 ${c.boxes || 0} / 机位 ${c.cameras || 0} / 站位 ${c.slots || 0}）→ 重渲（就地放行）`);
      r = await renderOnce("复核后重渲");
      lastNote = r.note;
    } else {
      console.log(`[预演] ③ 复核：pass${rev.why ? `（${rev.why}）` : ""}`);
    }
  }

  const saved = await archiveRound(round, r.renders);
  if (saved) console.log(`[预演] 归档第 ${round} 轮：space.round${round}.json + previs.round${round}.json + ${saved} 张图 → ${dirRel}/`);

  printRound(round, await roundMetrics(r.warnings));
}
if (lastNote) console.log(`[预演] ${lastNote}`);
