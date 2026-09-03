import assert from "node:assert/strict";
import { bypassModelAttentionBackend } from "../server/lib/workflow.js";
import fs from "node:fs";

const workflow = JSON.parse(
  fs.readFileSync("W:/server/templates/minimax_h3_dual.json", "utf8"),
);
const before = JSON.parse(JSON.stringify(workflow));

// 模拟 buildWorkflow 后的完整模板：节点 22/36 的 model 输入来自节点 9
assert.equal(workflow["9"].class_type, "ModelAttentionBackend");
assert.deepEqual(workflow["22"].inputs.model, ["9", 0]);
assert.deepEqual(workflow["36"].inputs.model, ["9", 0]);

const adapted = bypassModelAttentionBackend(workflow);

assert.ok(!adapted["9"], "节点 9 应被删除");
assert.deepEqual(adapted["22"].inputs.model, ["8", 0], "22 应直连节点 8");
assert.deepEqual(adapted["36"].inputs.model, ["8", 0], "36 应直连节点 8");
assert.equal(adapted["6"].class_type, "CLIPLoader", "其余节点不受影响");
assert.equal(
  Object.keys(adapted).length,
  Object.keys(before).length - 1,
  "仅少一个节点",
);

// 幂等性：再次调用不报错
const twice = bypassModelAttentionBackend(adapted);
assert.ok(!twice["9"]);

// 原模板文件未被污染（loadTemplate 有 structuredClone，这里直接验证文件内容）
const raw = fs.readFileSync("W:/server/templates/minimax_h3_dual.json", "utf8");
assert.ok(raw.includes("ModelAttentionBackend"), "模板文件本身不应被修改");

// 超时预算验证
const { execSync } = await import("node:child_process");
const timeoutProbe = `
  const src = await import("file:///" + process.cwd().replace(/\\\\/g, "/") + "/server/lib/jobs.js").catch(() => null);
  // jobs.js 依赖较多，直接读取函数源码验证公式
  const text = await import("node:fs").then(fs => fs.readFileSync("server/lib/jobs.js", "utf8"));
  const m = text.match(/quality === "fast"\\s*\\?\\s*duration \\* 0\\.8 \\+ 6\\s*:\\s*duration \\* ([\\d.]+) \\+ (\\d+)/);
  if (!m) { console.error("formula not found"); process.exit(1); }
  const per = Number(m[1]); const base = Number(m[2]);
  if (per !== 7 || base !== 20) { console.error("unexpected formula", per, base); process.exit(1); }
  console.log("timeout formula ok: duration*" + per + "+" + base + " => 10s=" + (10*per+base) + "min");
`;
execSync(`node --input-type=module -e "${timeoutProbe.replace(/"/g, '\\"')}"`, {
  cwd: "W:/",
  stdio: "inherit",
});

console.log("✓ 4080 节点 ModelAttentionBackend 绕过逻辑测试全部通过");
