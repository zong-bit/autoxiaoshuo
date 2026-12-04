// 批量回归（**共享同一个临时数据目录**）+ 收尾零残留自检。
//
// 为什么需要一个批量入口：部分 verify 脚本依赖"上一脚本产出的夹具"（如 t3/t4 读 t1-main、t5/t8 读 t5-live）。
// 逐脚本单跑时每个进程的临时目录互相独立、跨脚本夹具会丢；批量入口把整批脚本放进**同一个**临时工作区，
// 既保住跨脚本依赖，又保证**真实 v2/data / v2/backups 全程不被碰**；跑完删掉临时工作区。
//
// 用法：
//   node test/run_all.mjs                 # 跑默认（离线安全、零提交 ComfyUI）清单
//   node test/run_all.mjs --only a.mjs,b.mjs
//   node test/run_all.mjs --list
//
// 注：真跑真实 LLM 的脚本（t0/t1/t3/t4/t5/t8/v06/v061/settings 等）与需真实素材的脚本（v07/v062_tools/
// user_refs_vision）不在默认清单里——它们要么依赖真实 LLM，要么依赖真实 t5-live/t1-main 夹具；单列在 LIVE 清单，
// 由用户按需在真机上跑（见 ARCHITECTURE.md 第 2 节）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2_ROOT = path.resolve(HERE, "..");

// 默认清单：全程零提交 ComfyUI、且不依赖真实 LLM / 真实历史夹具。
const DEFAULT_LIST = [
  "verify_v064_switches.mjs",
  "verify_v081_timeouts.mjs",
  "verify_v083_progress.mjs",
  "verify_v09.mjs",
  "verify_skills.mjs",
  "verify_agent_context.mjs",
  "verify_facts_budget.mjs",
  "verify_context_budget.mjs",
  "verify_segment_stage.mjs",
  "verify_media_capabilities.mjs",
  "verify_ultimate_motion_template.mjs",
  "verify_draft_continuation.mjs",
  "verify_position_map_vision.mjs",
  "verify_previs_schema.mjs",
  "verify_script_flow.mjs",
  "verify_dialogue_fidelity.mjs",
  "verify_v062_media.mjs",
  "verify_v071_assets.mjs",
  "verify_v091.mjs",
  "verify_update.mjs",
  "verify_v084.mjs",
  "verify_v097.mjs",
  "verify_refs_dialogue_tools.mjs",
  "verify_v099.mjs",
  "verify_v0910.mjs",
  "verify_v0911.mjs",
  "verify_v0912.mjs",
  "verify_style_anchor.mjs",
  "verify_node_switch_live.mjs",
  "verify_audio_ref.mjs",
  "verify_segment_ref_image.mjs",
  "verify_program_refs.mjs",
  "verify_layout_ref.mjs",
  "verify_conductor_action_guard.mjs",
  "verify_voiceonly_ref.mjs",
  "verify_anchor_base_ref.mjs",
  "verify_roles_two_step.mjs",
  "verify_storyboard_shots.mjs",
  "verify_segment_anchor_plain.mjs",
  "verify_script_plain.mjs",
  "verify_whole_table_guard.mjs",
  "verify_gates.mjs",
  "verify_positions.mjs",
  "verify_chat.mjs",
  "verify_storyboard_registry.mjs",
  "verify_characters.mjs",
  "verify_shots.mjs",
  "verify_skill_wiring.mjs",
  "verify_image_path.mjs",
  "verify_patch_bounds.mjs",
  "verify_patch_entry.mjs",
  "verify_state_write_race.mjs",
  "verify_image_prompt_and_vision.mjs",
  "verify_opening_anchor.mjs",
  "verify_patch_segment_field.mjs",
  "verify_segment_characters.mjs",
  "verify_xml_tool_call.mjs",
  "verify_previs_blender.mjs",
  "verify_blocking_check.mjs",
  "verify_collision.mjs",
  "verify_shot_grouping.mjs",
  "verify_live_output.mjs",
  "verify_live_mirror.mjs",
];
// 需真实 LLM 或真实历史夹具（真机按需跑；不纳入默认批量）。
const LIVE_LIST = [
  "verify_t0.mjs", "verify_t1_t2.mjs", "verify_t3.mjs", "verify_t4.mjs",
  "verify_t5_t6.mjs", "verify_t8.mjs", "verify_t7_server.mjs",
  "verify_settings.mjs", "verify_v06.mjs", "verify_v061.mjs", "verify_v062_tools.mjs",
  "verify_v07.mjs", "verify_user_refs_vision.mjs",
];

const args = process.argv.slice(2);
if (args.includes("--list")) {
  console.log("默认清单：\n  " + DEFAULT_LIST.join("\n  "));
  console.log("LIVE 清单（真机按需）：\n  " + LIVE_LIST.join("\n  "));
  process.exit(0);
}
const onlyIdx = args.indexOf("--only");
const list = onlyIdx >= 0 && args[onlyIdx + 1] ? args[onlyIdx + 1].split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_LIST;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "v2-verify-"));
// **测试绝不推真实 QQ**（2026-12-04 实障）：真实设置里的通知开关与机器人凭据会被测试进程读到，
//   跑到 gate / ask_user 时真的发到用户手机 → 刷屏。这里统一给整批复用一份**关掉通知**的临时副本；
//   真实 v2/settings.json 一个字节都不动。
const settingsCopy = path.join(tempRoot, "settings.json");
try {
  const realSettings = path.join(V2_ROOT, "settings.json");
  if (fs.existsSync(realSettings)) {
    const data = JSON.parse(fs.readFileSync(realSettings, "utf8"));
    if (data?.notify) {
      data.notify.enabled = false;
      data.notify.webhookUrl = "";
    }
    fs.writeFileSync(settingsCopy, JSON.stringify(data, null, 2), "utf8");
  }
} catch (error) {
  console.error(`[批量] 设置副本生成失败（测试将用默认设置）：${String(error?.message || error)}`);
}
const env = {
  ...process.env,
  V2_DATA_DIR: path.join(tempRoot, "data"),
  V2_BACKUPS_DIR: path.join(tempRoot, "backups"),
  V2_SETTINGS_FILE: settingsCopy,
};
console.log(`[批量] 共享临时工作区：${tempRoot}`);
console.log(`[批量] 共 ${list.length} 个脚本：${list.join(", ")}\n`);

const run = (script, extraEnv) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(HERE, script)], { cwd: V2_ROOT, env: extraEnv || env, stdio: "inherit" });
  child.on("exit", (code) => resolve({ script, code: code ?? 1 }));
});

const results = [];
for (const script of list) {
  const res = await run(script);
  results.push(res);
  console.log(`\n[批量] ${res.code === 0 ? "✅" : "❌"} ${script}（exit=${res.code}）\n${"-".repeat(60)}`);
}

// 收尾 1：删掉共享临时工作区。
try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (error) { console.error(`[批量] 临时工作区删除失败：${String(error?.message || error)}`); }
console.log(`\n[批量] 临时工作区已删除：${tempRoot}（existsSync=${fs.existsSync(tempRoot)}）`);

// 收尾 2：真实 data 目录零残留自检（独立进程，读基线）。
const residue = await run("verify_no_residue.mjs", process.env);

const failed = results.filter((r) => r.code !== 0);
console.log(`\n=== 批量回归：${results.length - failed.length}/${results.length} 脚本通过；零残留自检 exit=${residue.code} ===`);
if (failed.length) { for (const f of failed) console.log(`  FAIL ${f.script}`); process.exit(1); }
process.exit(residue.code === 0 ? 0 : 1);
