// 分步确认「闸门」验证（用户 2026-10-10）：P1 骨架。
//   · 闸门候选：从**成功的媒体调用**里认出要人确认的工序（成片 / 场景图 / 分镜图）；
//   · 状态机：建卡→停；通过→同一份产物不再拦；要求改/驳回→该工序重出后重新拦；
//   · 事实文本：待确认 + 旧批注都如实带给总控；
//   · 要人确认的工序列表（默认 + settings 覆盖）；
//   · 设置：缺键补 gates.require；校验接受/拒绝；
//   · 任务列表 summary 暴露 gates.pendingCount（客户端据此响提醒）。
// **全程零提交 ComfyUI、不跑真实 LLM**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_gates.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { gateCandidate, isActionObject, needsSelfcheck, reviewedGateCandidate } from "../lib/conductor.js";
import { isPaused, setPause, clearPause, readPause, pauseFactText } from "../lib/pause.js";
import { listGates, pendingGates, raiseGate, decideGate, gatesFactText, resolveRequireSteps } from "../lib/gates.js";
import { loadSettings, publicSettings, upgradeSettings, validateSettings, DEFAULT_REQUIRE_STEPS } from "../lib/settings.js";
import { summarizeJob } from "../lib/jobList.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const STAMP = Date.now().toString(36);

async function seed(jobId) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await fs.writeFile(stateFile(jobId, "story.txt"), "第一句。", "utf8");
}

async function main() {
  const OK = { ok: true };

  // ═══════════════ ① 闸门候选：从成功的媒体调用认出工序 ═══════════════
  hr("① 闸门候选：只认「成功的媒体调用」——成片 / 场景图 / 分镜图");
  const v = gateCandidate({ tool: "call_media", args: { kind: "video", segment: 3, tier: "final" } }, OK);
  check("① 成片 → step=video、scope=seg-3、文案写「正片档」", v && v.step === "video" && v.scope === "seg-3" && v.explain.includes("正片档"), JSON.stringify(v));
  const vd = gateCandidate({ tool: "call_media", args: { kind: "video", segment: 2, tier: "draft" } }, OK);
  check("① 草稿档 → 文案写「草稿档」", vd && vd.explain.includes("草稿档"));
  const s = gateCandidate({ tool: "call_media", args: { kind: "image", type: "scene", name: "老桥桥洞" } }, OK);
  check("① 场景图 → step=scene_image、scope=场景名", s && s.step === "scene_image" && s.scope === "老桥桥洞");
  const sb = gateCandidate({ tool: "call_media", args: { kind: "image", type: "storyboard", name: "storyboard:3:1" } }, OK);
  check("① 分镜图 → step=storyboard_image、scope=整段（seg-3）", sb && sb.step === "storyboard_image" && sb.scope === "seg-3", JSON.stringify(sb));
  check("① 失败的调用不算候选", gateCandidate({ tool: "call_media", args: { kind: "video", segment: 1 } }, { ok: false }) === null);
  check("① 非媒体调用不算候选", gateCandidate({ tool: "call_agent", args: { role: "roles" } }, OK) === null);
  const ch = gateCandidate({ tool: "call_media", args: { kind: "image", type: "character", name: "甲" } }, OK);
  check("① 角色定妆图 → step=character_image（用户没给图的角色：生成后停下确认）", ch && ch.step === "character_image" && ch.scope === "甲", JSON.stringify(ch));
  const pr = gateCandidate({ tool: "call_media", args: { kind: "image", type: "prop", name: "旧锅" } }, OK);
  check("① 道具图能识别为 prop_image，但**默认不在要确认名单**（用户「道具一般用不到」）", pr && pr.step === "prop_image" && !DEFAULT_REQUIRE_STEPS.includes("prop_image"), JSON.stringify(pr));
  // 【2026-10-12 修真实 bug】出图走的是**编辑（图生图）路由** `type:"edit"`（实测 job-fc77c9 分镜就是这条）——
  //   旧代码只认 ① 的 `type:"storyboard"` → 分镜/带用户图的场景图**出了图却从不建卡**（用户报障"分镜没给我确认/没确认就出草稿"）。
  const sbe = gateCandidate({ tool: "call_media", args: { kind: "image", type: "edit", name: "storyboard:1:2" } }, OK);
  check("① 编辑路由的分镜图也认（EDIT-route storyboard → seg-1 / storyboard-2.png）",
    sbe && sbe.step === "storyboard_image" && sbe.scope === "seg-1" && sbe.artifacts[0].path === "segments/1/storyboard-2.png", JSON.stringify(sbe));
  const sce = gateCandidate({ tool: "call_media", args: { kind: "image", type: "edit", name: "scene:老桥桥洞" } }, OK);
  check("① 编辑路由的场景图也认（EDIT-route scene → scene_image / 场景名去前缀）",
    sce && sce.step === "scene_image" && sce.scope === "老桥桥洞" && sce.artifacts[0].path === "images/scene-老桥桥洞.png", JSON.stringify(sce));
  const frm = gateCandidate({ tool: "call_media", args: { kind: "image", type: "edit", name: "frame:2" } }, OK);
  check("① 编辑路由的开场锚也认（EDIT-route frame → frame_image / seg-2）",
    frm && frm.step === "frame_image" && frm.scope === "seg-2" && frm.artifacts[0].path === "segments/2/frame.png", JSON.stringify(frm));
  check("① 编辑路由但 key 不是 scene/frame/storyboard（如道具编辑）→ 不在此分支",
    gateCandidate({ tool: "call_media", args: { kind: "image", type: "edit", name: "prop:旧锅" } }, OK) === null);

  // ═══════════════ ② 闸门状态机 ═══════════════
  hr("② 状态机：建卡→停；通过→不再拦；要求改→重出后重新拦");
  const j = `gates-${STAMP}`;
  await seed(j);
  const g1 = await raiseGate(j, v);
  check("② 首次产出 → 建 pending 卡 + halt=true", g1.halt === true && g1.gate.status === "pending" && g1.gate.step === "video");
  const g2 = await raiseGate(j, v);
  check("② 同一工序重复产出 → 仍是同一张 pending（不重复建卡）", g2.halt === true && (await listGates(j)).gates.length === 1);
  check("② pendingGates 有 1 条", (await pendingGates(j)).length === 1);
  const d1 = await decideGate(j, g1.gate.gateId, { decision: "approve", note: "这段可以" });
  check("② 通过 → status=approved", d1.ok && d1.gate.status === "approved");
  const g3 = await raiseGate(j, v);
  check("② 通过后再遇到同一份产物 → halt=false（不再拦）", g3.halt === false);
  const d2 = await decideGate(j, g1.gate.gateId, { decision: "revise", note: "第二个人的位置不对" });
  check("② 要求改 → status=revise", d2.ok && d2.gate.status === "revise");
  const g4 = await raiseGate(j, v);
  check("② 要求改后该工序重出 → 重新变 pending + halt=true", g4.halt === true && g4.gate.status === "pending");
  check("② 非法决定 → 如实拒绝", (await decideGate(j, g1.gate.gateId, { decision: "x" })).ok === false);
  check("② 不存在的卡 → 如实拒绝", (await decideGate(j, "gate-none", { decision: "approve" })).ok === false);
  // 【2026-10-12】同一张卡**来了新产物**（同段补出第 2 张分镜）→ 合并进同卡、重新等确认（不绕过）。
  const gA = await raiseGate(j, { step: "storyboard_image", scope: "seg-5", artifacts: [{ kind: "image", path: "segments/5/storyboard-1.png" }], explain: "镜头参考图已出" });
  await decideGate(j, gA.gate.gateId, { decision: "approve" });
  const gB = await raiseGate(j, { step: "storyboard_image", scope: "seg-5", artifacts: [{ kind: "image", path: "segments/5/storyboard-2.png" }], explain: "镜头参考图已出" });
  check("② 同卡补出新产物 → 合并进同卡、重新 pending、halt=true、两条产物都在",
    gB.halt === true && gB.gate.status === "pending" && gB.gate.artifacts.length === 2, JSON.stringify({ halt: gB.halt, status: gB.gate.status, n: gB.gate.artifacts.length }));
  const gC = await raiseGate(j, { step: "storyboard_image", scope: "seg-5", artifacts: [{ kind: "image", path: "segments/5/storyboard-2.png" }], explain: "镜头参考图已出" });
  check("② 同卡无新产物再遇到 → 同一张 pending、不再重复合并", gC.halt === true && gC.gate.artifacts.length === 2, JSON.stringify({ halt: gC.halt, n: gC.gate.artifacts.length }));

  // ═══════════════ ③ 事实文本 ═══════════════
  hr("③ 给总控的事实：待确认 + 旧批注都如实带上");
  const { gate: gv } = await raiseGate(j, v); // 沿用②里那张成片卡
  await decideGate(j, gv.gateId, { decision: "revise", note: "第二个人的位置不对" });
  await raiseGate(j, { step: "scene_image", scope: "老桥桥洞", explain: "场景图已出" });
  const txt = gatesFactText((await listGates(j)).gates);
  check("③ 含【待用户确认】并列出工序（成片/场景图）", txt.includes("【待用户确认") && txt.includes("成片") && txt.includes("场景图"));
  // 要求改 vs 驳回**语义分明**（用户 2026-10-10 追问"有什么区别"）：要求改＝就地重做；驳回＝不自动重做、先提新方案。
  check("③ 含【用户要求改】（就地重做）与批注原文", txt.includes("用户**要求改**") && txt.includes("就地重做") && txt.includes("第二个人的位置不对"));
  const { gate: gRj } = await raiseGate(j, { step: "storyboard_image", scope: "seg-9", explain: "分镜图已出" });
  await decideGate(j, gRj.gateId, { decision: "reject", note: "这个做法不认" });
  const txt2 = gatesFactText((await listGates(j)).gates);
  check("③ 含【用户驳回】（不许照原样重做 / 先提新方案）", txt2.includes("用户**驳回**") && txt2.includes("提出新方案") && txt2.includes("这个做法不认"));

  // ═══════════════ ④ 要人确认的工序列表 ═══════════════
  hr("④ 要人确认的工序：默认 + settings 覆盖");
  check("④ 默认＝站位/成片/场景图/开场锚/分镜图", JSON.stringify(resolveRequireSteps(null)) === JSON.stringify(DEFAULT_REQUIRE_STEPS), JSON.stringify(DEFAULT_REQUIRE_STEPS));
  check("④ settings.gates.require 覆盖生效", JSON.stringify(resolveRequireSteps({ require: ["previs"] })) === JSON.stringify(["previs"]));

  // ═══════════════ ⑤ 设置：补键 + 校验 ═══════════════
  hr("⑤ 设置：缺键补 gates.require；校验接受/拒绝");
  const up = upgradeSettings({}).data;
  check("⑤ upgradeSettings 补 gates.require", Array.isArray(up.gates?.require) && up.gates.require.length > 0, JSON.stringify(up.gates));
  // 用户**改过**（_meta.editedKeys 记了 gates.require）→ 一律尊重，绝不擅自加回。
  const up2 = upgradeSettings({ gates: { require: ["video"] }, _meta: { editedKeys: ["gates.require"] } }).data;
  check("⑤ 用户改过的 gates.require → 不覆盖", JSON.stringify(up2.gates.require) === JSON.stringify(["video"]));
  // 没改过（装的是旧默认）→ 补到**当前默认**（新增工序 positions/frame_image 要能自动进名单，否则"出了图没人问"）。
  const up3 = upgradeSettings({ gates: { require: ["video"] } }).data;
  check("⑤ 未改过的旧默认 → 补上新增工序（positions/frame_image）",
    up3.gates.require.includes("positions") && up3.gates.require.includes("frame_image") && up3.gates.require.includes("video"),
    JSON.stringify(up3.gates.require));
  check("⑤ 校验：合法通过", validateSettings({ gates: { require: ["video", "scene_image"] } }).ok === true);
  check("⑤ 校验：非数组 / 空数组 → 拒绝", validateSettings({ gates: { require: "video" } }).ok === false && validateSettings({ gates: { require: [] } }).ok === false);

  // ═══════════════ ⑥ 任务列表暴露 gates ═══════════════
  hr("⑥ 任务列表 summary 暴露 gates.pendingCount（客户端据此响提醒）");
  const settings = JSON.parse(JSON.stringify(publicSettings(await loadSettings({ force: true }))));
  const sum = await summarizeJob(j, settings, () => false).catch((e) => ({ __err: String(e?.message || e) }));
  check("⑥ summary.gates.pendingCount ≥ 1", sum && sum.gates && sum.gates.pendingCount >= 1, JSON.stringify(sum?.gates?.pendingCount ?? sum?.__err));
  check("⑥ summary.stopReason 未运行时照旧（闸门不伪造运行态）", sum && sum.running === false);

  // ═══════════════ ⑦ 暂停（人机协作·停下来讨论，用户 2026-10-12）═══════════════
  hr("⑦ 暂停：总控可自行 pause + 用户可置暂停；恢复清暂停");
  const jp = `gates-pause-${STAMP}`;
  await seed(jp);
  check("⑦ 初始未暂停", (await isPaused(jp)) === false);
  await setPause(jp, { by: "user" });
  check("⑦ 用户置暂停 → paused=true（by=user）", (await isPaused(jp)) === true && (await readPause(jp)).by === "user");
  check("⑦ 暂停事实文本含「只回答…不要推进」", pauseFactText({ paused: true, by: "user" }).includes("只回答") && pauseFactText({ paused: true }).includes("不要推进"));
  await clearPause(jp);
  check("⑦ clearPause → 恢复（未暂停）", (await isPaused(jp)) === false);
  check("⑦ 总控动作允许 `pause` 键（isActionObject）", isActionObject({ say: "停一下跟你确认", pause: true }) === true);
  check("⑦ 总控暂停（by=conductor）也落同一状态", (await setPause(jp, { by: "conductor" })).ok && (await readPause(jp)).by === "conductor");
  await fs.rm(jobDir(jp), { recursive: true, force: true }).catch(() => {});

  // ═══════════════ ⑧ 先自检、过了才给人看（用户 2026-10-12 定）═══════════════
  hr("⑧ 自检闸门：出图/出片不直接建卡，qc 判 pass 才建卡");
  check("⑧ 出图/出片类工序都需自检", ["scene_image", "character_image", "prop_image", "frame_image", "storyboard_image", "video"].every((s) => needsSelfcheck(s)));
  check("⑧ 站位/3D 预演**不**需自检（没有对应质检 agent）", needsSelfcheck("positions") === false && needsSelfcheck("previs") === false);
  const mediaCand = gateCandidate({ tool: "call_media", args: { kind: "image", type: "scene", name: "分租楼窄巷（岔路口）" } }, { ok: true });
  check("⑧ 出图候选仍能算出（scene → scene_image，路径走唯一口径）",
    mediaCand && mediaCand.step === "scene_image" && mediaCand.artifacts[0].path === "images/scene-分租楼窄巷_岔路口_.png", JSON.stringify(mediaCand && mediaCand.artifacts));
  const okQc = reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:image", type: "scene", name: "分租楼窄巷（岔路口）" } }, { ok: true, status: "pass" });
  check("⑧ qc:image 判 pass → 建 scene_image 卡",
    okQc && okQc.step === "scene_image" && okQc.artifacts[0].path === "images/scene-分租楼窄巷_岔路口_.png", JSON.stringify(okQc));
  check("⑧ qc 判 escalated → **不**建卡（交总控裁决）", reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:image", type: "scene", name: "巷" } }, { ok: true, status: "escalated" }) === null);
  check("⑧ qc 判 fixed → **不**建卡（只改了锚点/提示词，图还是旧的）", reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:image", type: "character", name: "宗馨薇" } }, { ok: true, status: "fixed" }) === null);
  const frameQc = reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:image", type: "frame", name: "1" } }, { ok: true, status: "pass" });
  check("⑧ 开场锚自检（type=frame, name=段号）→ frame_image 卡 segments/1/frame.png",
    frameQc && frameQc.step === "frame_image" && frameQc.artifacts[0].path === "segments/1/frame.png", JSON.stringify(frameQc));
  const sbQc = reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:image", type: "storyboard", name: "3:2" } }, { ok: true, status: "pass" });
  check("⑧ 镜头参考图自检（type=storyboard, name=3:2）→ segments/3/storyboard-2.png",
    sbQc && sbQc.step === "storyboard_image" && sbQc.artifacts[0].path === "segments/3/storyboard-2.png", JSON.stringify(sbQc));
  const vQc = reviewedGateCandidate({ tool: "call_agent", args: { role: "qc:video", segment: 2, tier: "draft" } }, { ok: true, status: "pass" });
  check("⑧ 成片自检 pass → video 卡（按 tier 落草稿档）",
    vQc && vQc.step === "video" && vQc.artifacts[0].path === "segments/2/video.draft.mp4", JSON.stringify(vQc));
  check("⑧ 非质检调用不产生自检卡", reviewedGateCandidate({ tool: "call_agent", args: { role: "enrich", segment: 1 } }, { ok: true, status: "pass" }) === null);

  await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 分步确认闸门验证：${pass}/${results.length} 通过 ===`);
  console.log("（全程零提交 ComfyUI：本脚本不碰媒体层、不跑真实 LLM）");
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
