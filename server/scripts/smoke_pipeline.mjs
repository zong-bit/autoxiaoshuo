// 期0 冒烟测试：假 Agent 跑通编排器 + 注册表 schema 归一化 + 旧任务兜底推导 + 双写一致性。
// 用法：node scripts/smoke_pipeline.mjs（不依赖 LLM/网络，测试数据写到临时 job 目录后自清理）
import fs from "node:fs/promises";
import path from "node:path";
import { JOBS_DIR } from "../lib/settings.js";
import { normalizeRegistry, isRegistryKind, REGISTRY_KINDS } from "../lib/registries/schema.js";
import { writeRegistry, readRegistry, syncRegistriesFromDisk } from "../lib/registries/store.js";
import { ensureRegistriesForJob } from "../lib/registries/migrate.js";
import { runPipeline, approveStage, pipelineView } from "../lib/pipeline/orchestrator.js";
import { STAGE_STATUS } from "../lib/pipeline/events.js";

let passed = 0;
let failed = 0;
function assert(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`  ok  ${label}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${label}`);
  }
}

const TEST_ID = `smoke_${Date.now().toString(36)}`;
const testDir = path.join(JOBS_DIR, TEST_ID);

async function main() {
  console.log("== schema 归一化 ==");
  assert(isRegistryKind("sceneRegistry") && !isRegistryKind("bogus"), "isRegistryKind");
  const scenes = normalizeRegistry("sceneRegistry", {
    scenes: [
      { name: "义体铺", visualAnchor: "  霓虹昏暗的改造摊位  ", baseImagePrompt: "x".repeat(2000) },
      { name: "   " }, // 空名 → 丢弃
      { name: "街道", lighting: "夜" },
    ],
  });
  assert(scenes.scenes.length === 2, "空名场景被丢弃");
  assert(scenes.scenes[0].id === "SC001" && scenes.scenes[1].id === "SC002", "自动补 id");
  assert(scenes.scenes[0].visualAnchor === "霓虹昏暗的改造摊位", "字符串裁剪");
  assert(scenes.scenes[0].baseImagePrompt.length === 800, "prompt 截断到上限");
  const trans = normalizeRegistry("transitionRegistry", {
    transitions: [
      { fromScene: "义体铺", toScene: "街道", technique: "不存在的技法" },
      { fromScene: "A", toScene: "B", technique: "声音先行" },
    ],
  });
  assert(trans.transitions[0].technique === "硬切", "非法手法回落硬切");
  assert(trans.transitions[1].technique === "声音先行", "合法手法保留");

  console.log("== 双写一致性 ==");
  const job = { id: TEST_ID, registries: null };
  await writeRegistry(job, "sceneRegistry", { scenes: [{ name: "义体铺", visualAnchor: "锚点A" }] }, { persist: null });
  assert(job.registries?.sceneRegistry?.scenes?.[0]?.name === "义体铺", "写快照");
  const onDisk = await readRegistry(TEST_ID, "sceneRegistry");
  assert(onDisk?.scenes?.[0]?.visualAnchor === "锚点A", "写文件");
  // 模拟重启：新 job 只有文件没有快照 → sync 回快照
  const job2 = { id: TEST_ID, registries: null };
  await syncRegistriesFromDisk(job2);
  assert(job2.registries?.sceneRegistry?.scenes?.[0]?.name === "义体铺", "重启后从文件同步回快照");

  console.log("== 旧任务兜底推导 ==");
  const legacy = {
    id: `${TEST_ID}_legacy`,
    cast: [{ name: "林澈", gender: "男", appearance: "银发青年" }],
    props: [{ name: "义体手臂", description: "镀铬机械臂", recurring: true }],
    images: [{ id: "img1", kind: "character", label: "林澈" }, { id: "img2", kind: "scene", label: "义体铺" }],
    segments: [
      { scene: "义体铺", characters: ["林澈"], imagePrompts: [{ type: "scene", name: "义体铺", prompt: "霓虹摊位" }] },
    ],
    registries: null,
  };
  const written = await ensureRegistriesForJob(legacy, { persist: null });
  assert(written.includes("characterRegistry") && written.includes("sceneRegistry"), "推导角色+场景");
  assert(legacy.registries.characterRegistry.characters[0].referenceImageIds.includes("img1"), "角色挂参考图");
  assert(legacy.registries.sceneRegistry.scenes[0].visualAnchor === "霓虹摊位", "场景锚点取生图提示词");
  // 幂等：已有注册表不被推导覆盖
  legacy.registries.sceneRegistry.scenes[0].visualAnchor = "人工改过";
  const again = await ensureRegistriesForJob(legacy, { persist: null });
  assert(!again.includes("sceneRegistry"), "已有注册表不重推导（幂等）");
  assert(legacy.registries.sceneRegistry.scenes[0].visualAnchor === "人工改过", "人工值不被冲掉");

  console.log("== 编排器：依赖/并行/重试/降级/审核门 ==");
  const order = [];
  const pipeJob = { id: `${TEST_ID}_pipe`, pipeline: null };
  const emit = (stage, status) => order.push(`${stage}:${status}`);
  let flakyTries = 0;
  const stages = [
    { id: "a", title: "A", dependsOn: [], run: async () => { order.push("run-a"); return { ok: true, data: 1 }; } },
    { id: "b", title: "B", dependsOn: [], run: async () => { order.push("run-b"); return { ok: true, data: 2 }; } },
    { id: "c", title: "C", dependsOn: ["a", "b"], run: async () => { order.push("run-c"); return { ok: true, data: 3 }; } },
    {
      id: "d", title: "D", dependsOn: ["c"], maxAttempts: 3,
      run: async () => { flakyTries += 1; if (flakyTries < 3) return { ok: false, error: "抽风" }; return { ok: true, data: "d" }; },
    },
    {
      id: "e", title: "E", dependsOn: ["d"], maxAttempts: 2,
      run: async () => ({ ok: false, error: "永远失败" }),
      fallback: () => "旧值E",
    },
  ];
  const result = await runPipeline({ job: pipeJob, stages, ctx: {}, emit });
  assert(order.indexOf("run-c") > order.indexOf("run-a") && order.indexOf("run-c") > order.indexOf("run-b"), "C 等 A/B 完成后才跑");
  assert(flakyTries === 3, "D 重试到第3次成功");
  assert(pipeJob.pipeline.stages.e.status === STAGE_STATUS.degraded, "E 降级沿用旧值");
  assert(result.summary.degraded === 1 && result.summary.done >= 4, "汇总统计正确");

  // 断点恢复：重跑同一 job，done 阶段不重复执行
  order.length = 0;
  const rerun = await runPipeline({ job: pipeJob, stages, ctx: {}, emit });
  assert(!order.includes("run-a"), "已完成阶段不重跑（断点恢复）");
  assert(rerun.summary.done + rerun.summary.degraded === 5, "全部就绪");

  // 人工审核门
  const reviewJob = { id: `${TEST_ID}_review`, pipeline: null };
  const reviewStages = [
    { id: "r1", title: "R1", dependsOn: [], needsReview: true, run: async () => ({ ok: true, data: 1 }) },
    { id: "r2", title: "R2", dependsOn: ["r1"], run: async () => ({ ok: true, data: 2 }) },
  ];
  const first = await runPipeline({ job: reviewJob, stages: reviewStages, ctx: {}, emit: () => {} });
  assert(first.waitingReview === true, "needsReview 暂停下游");
  assert(reviewJob.pipeline.stages.r2.status === STAGE_STATUS.pending, "审核门前 r2 未跑");
  approveStage(reviewJob, "r1");
  const second = await runPipeline({ job: reviewJob, stages: reviewStages, ctx: {}, emit: () => {} });
  assert(reviewJob.pipeline.stages.r2.status === STAGE_STATUS.done, "放行后 r2 继续");
  assert(second.waitingReview === false, "无待审");

  const view = pipelineView(stages, pipeJob);
  assert(view.stages.length === 5 && view.stages[0].id === "a", "pipelineView 结构");

  console.log(`\n通过 ${passed}，失败 ${failed}`);
}

main()
  .catch((err) => {
    console.error("冒烟测试异常：", err);
    failed += 1;
  })
  .finally(async () => {
    for (const dir of [testDir, `${testDir}_legacy`, `${testDir}_pipe`, `${testDir}_review`]) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    process.exit(failed ? 1 : 0);
  });
