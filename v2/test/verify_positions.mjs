// 位置契约（人物 × 机位注册表）验证（用户 2026-10-10）：P3 的第一块。
//   · 结构校验：id 唯一、坐标必须是 3 个数字（不知道要留空、不许编造）、缺场景名要拒；
//   · 存/读：按场景名 upsert；摘要可读；落盘 positions.json；
//   · 闸门：write_positions 成功 → 建「站位/机位」待确认卡（停下等人）；
//   · 要人确认的工序列表含 positions；工序中文名「站位/机位」。
// **全程零提交 ComfyUI、不跑真实 LLM**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_positions.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { listPositions, getSceneRegistry, saveSceneRegistry, validateSceneRegistry, registrySummary } from "../lib/positions.js";
import { gateCandidate } from "../lib/conductor.js";
import { DEFAULT_REQUIRE_STEPS } from "../lib/settings.js";
import { stepLabel } from "../lib/gates.js";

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
  // ═══════════════ ① 结构校验（只判形状） ═══════════════
  hr("① 结构校验：id 唯一 / 坐标须 3 个数字 / 缺场景名要拒");
  check("① 合法注册表通过", validateSceneRegistry({ scene: "老桥桥洞", cameras: [{ id: "cam-A", pos: [1, 2, 3], lookAt: [0, 0, 0], desc: "从巷口往桥洞看" }], slots: [{ id: "slot-1", pos: [4, 0, 1], facing: "朝桥洞", occupant: "主角甲" }] }).ok === true);
  check("① 缺 scene → 拒", validateSceneRegistry({ cameras: [], slots: [] }).ok === false);
  check("① camera id 重复 → 拒", validateSceneRegistry({ scene: "x", cameras: [{ id: "cam-A" }, { id: "cam-A" }], slots: [] }).ok === false);
  check("① slot id 缺 → 拒", validateSceneRegistry({ scene: "x", cameras: [], slots: [{ facing: "朝外" }] }).ok === false);
  check("① 坐标不是 3 个数字 → 拒（不知道要留空、不许编造）", validateSceneRegistry({ scene: "x", cameras: [{ id: "cam-A", pos: [1, 2] }], slots: [] }).ok === false);
  check("① 坐标留空（不填 pos）→ 通过", validateSceneRegistry({ scene: "x", cameras: [{ id: "cam-A", desc: "机位1" }], slots: [{ id: "slot-1", occupant: "" }] }).ok === true);

  // ═══════════════ ② 存 / 读 / 摘要 ═══════════════
  hr("② 存/读：按场景名 upsert；摘要可读");
  const j = `pos-${STAMP}`;
  await seed(j);
  const s1 = await saveSceneRegistry(j, "老桥桥洞", {
    cameras: [{ id: "cam-A", desc: "从巷口往桥洞看", lens: "35mm" }, { id: "cam-B", desc: "桥洞内看向巷口" }],
    slots: [{ id: "slot-1", facing: "朝桥洞", occupant: "主角甲" }, { id: "slot-2", facing: "朝巷口", occupant: "猎人甲" }],
  });
  check("② 首次保存成功", s1.ok === true, JSON.stringify(s1.errors || ""));
  const listed = await listPositions(j);
  check("② 落一条场景注册表", listed.scenes.length === 1 && listed.scenes[0].scene === "老桥桥洞");
  const got = await getSceneRegistry(j, "老桥桥洞");
  check("② 按场景名取到、机位/站位数量对", got && got.cameras.length === 2 && got.slots.length === 2);
  const sum = registrySummary(got);
  check("② 摘要含场景名/机位/站位/占用者", sum.includes("老桥桥洞") && sum.includes("机位 2") && sum.includes("站位 2") && sum.includes("主角甲"), sum);
  const s2 = await saveSceneRegistry(j, "老桥桥洞", { cameras: [{ id: "cam-A", desc: "改过" }], slots: [] });
  const after = await listPositions(j);
  check("② 同场景再存 = 覆盖（不新增一条）", s2.ok === true && after.scenes.length === 1 && after.scenes[0].cameras.length === 1);
  const bad = await saveSceneRegistry(j, "窄巷", { cameras: [{ id: "cam-A" }, { id: "cam-A" }], slots: [] });
  check("② 非法不落盘、如实报错", bad.ok === false && (await listPositions(j)).scenes.length === 1);

  // ═══════════════ ③ 闸门候选 + 要人确认列表 ═══════════════
  hr("③ 闸门：write_positions 成功 → 建「站位/机位」待确认卡");
  const cand = gateCandidate({ tool: "write_positions", args: { scene: "老桥桥洞" } }, { ok: true, summary: "场景「老桥桥洞」：机位 1 个；站位 0 个" });
  check("③ 候选 = positions / scope=场景名", cand && cand.step === "positions" && cand.scope === "老桥桥洞");
  check("③ explain 带摘要（人能在确认卡里看到）", cand && cand.explain.includes("老桥桥洞") && cand.explain.includes("请确认"));
  check("③ 失败 / 缺场景名 不算候选", gateCandidate({ tool: "write_positions", args: { scene: "x" } }, { ok: false }) === null && gateCandidate({ tool: "write_positions", args: {} }, { ok: true }) === null);
  check("③ 默认要人确认的工序含 positions", DEFAULT_REQUIRE_STEPS.includes("positions"), JSON.stringify(DEFAULT_REQUIRE_STEPS));
  check("③ 工序中文名＝「站位/机位」", stepLabel("positions") === "站位/机位");

  await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 位置契约（人物×机位）验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
