// 分镜引用「位置契约」验证（用户 2026-10-10）：T3/T4。
//   · enrich 的段材料里：本段场景**有**位置契约 → 带【位置契约】事实（分镜按 cam/slot id 引用）；
//                              没有契约 → 不带（不虚报）；
//   · 结构自检 checkPositionRefs：分镜引用的 cam/slot id 不存在 → 如实报；无契约 → 不误报。
// **零提交 ComfyUI、不跑真实 LLM**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_storyboard_registry.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { buildEnrichFacts, checkPositionRefs } from "../lib/enrich.js";
import { saveSceneRegistry } from "../lib/positions.js";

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
  await fs.writeFile(stateFile(jobId, "story.txt"), "第一句。第二句。", "utf8");
  await writeState(jobId, "segments.json", { segments: [{ index: 1, segId: "seg-aaaaaa", startUnit: 1, endUnit: 2, scene: "老桥桥洞", mode: "文戏", title: "窥视", summary: "s", estSeconds: 12 }] });
  await writeState(jobId, "scenes.json", { scenes: [{ name: "老桥桥洞", space: "三根水泥墩/两盏旧灯", visualAnchor: "黄光泡在雨里", image: {} }] });
}

const factsText = (facts) => (facts || []).map((f) => String(f?.text ?? f ?? "")).join("\n");

async function main() {
  const j = `sbref-${STAMP}`;
  await seed(j);

  hr("① 没有位置契约 → 段材料里不带【位置契约】（不虚报）");
  const noReg = await buildEnrichFacts(j, 1, {});
  check("① buildEnrichFacts 成功", noReg.ok === true, String(noReg.error || ""));
  check("① 材料里没有【位置契约】", !factsText(noReg.facts).includes("【位置契约"));

  hr("② 有位置契约 → 段材料里带【位置契约】+ cam/slot 明细 + “按 id 引用”要求");
  await saveSceneRegistry(j, "老桥桥洞", {
    cameras: [{ id: "cam-A", desc: "从巷口往桥洞看" }, { id: "cam-B", desc: "桥洞内看向巷口" }],
    slots: [{ id: "slot-1", occupant: "主角甲", facing: "朝桥洞" }],
  });
  const withReg = await buildEnrichFacts(j, 1, {});
  const txt = factsText(withReg.facts);
  check("② 材料里带【位置契约】", txt.includes("【位置契约（人物×机位注册表；本段场景「老桥桥洞」）】"));
  check("② 明细里有 cam-A / cam-B / slot-1 / 占用者", txt.includes("cam-A") && txt.includes("cam-B") && txt.includes("slot-1") && txt.includes("主角甲"));
  check("② 写明“按 id 引用、不许自造 id”", txt.includes("cam-*") && txt.includes("slot-*") && txt.includes("别自己造 id"));

  hr("③ 结构自检 checkPositionRefs");
  const registry = { scene: "老桥桥洞", cameras: [{ id: "cam-A" }], slots: [{ id: "slot-1" }] };
  const okPlans = [{ prompt: "用 cam-A 从巷口往桥洞看；主角甲在 slot-1 朝桥洞", shots: [1] }];
  check("③ 引用存在的 id → 通过", checkPositionRefs(okPlans, registry).ok === true);
  const badPlans = [{ prompt: "用 cam-Z 看；主角甲在 slot-9", shots: [1] }];
  const bad = checkPositionRefs(badPlans, registry);
  check("③ 引用不存在的 id → 如实报（点名 cam-Z / slot-9）", bad.ok === false && bad.issues.length === 2 && bad.issues.join(" ").includes("cam-Z") && bad.issues.join(" ").includes("slot-9"));
  check("③ 没有契约 → 不误报", checkPositionRefs(badPlans, null).ok === true);
  const mixed = [{ prompt: "cam-A + slot-1 + cam-Z" }];
  check("③ 部分对、部分错 → 只报错的那个", checkPositionRefs(mixed, registry).issues.length === 1 && checkPositionRefs(mixed, registry).issues[0].includes("cam-Z"));

  await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 分镜引用位置契约 验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
