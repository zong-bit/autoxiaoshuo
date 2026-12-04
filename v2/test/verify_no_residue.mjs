// 真实数据目录「零残留」总检查（**唯一一份实现**）。
//
// 用途：跑完一批 verify 脚本后，比对真实 `v2/data` 的目录快照——若出现基线之外的新条目（＝测试留下的夹具）
// 就**报错并逐条指名**（不为零即失败，绝不忽略）。
//
// 基线文件：test/.data-baseline.json（真实 data 目录的合法条目清单；用户新增真实任务后请 `--update` 重设）。
//   node test/verify_no_residue.mjs            # 比对；无基线时首次建立基线
//   node test/verify_no_residue.mjs --update   # 把当前 listing 写为新基线
//
// 说明：正常的 verify 脚本都跑在独立临时目录（见 test/_fixture.mjs），本检查是最后一道兜底。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_DATA_DIR = path.join(path.resolve(HERE, ".."), "data");
const BASELINE_FILE = path.join(HERE, ".data-baseline.json");
const update = process.argv.slice(2).includes("--update");

function listEntries() {
  try {
    return fs.readdirSync(REAL_DATA_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}
const current = listEntries();

if (update || !fs.existsSync(BASELINE_FILE)) {
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  console.log(`[零残留] ${update ? "已更新" : "首次建立"}基线：${BASELINE_FILE}`);
  console.log(`[零残留] 基线（${current.length} 项）：${JSON.stringify(current)}`);
  process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8"));
const added = current.filter((n) => !baseline.includes(n));
const missing = baseline.filter((n) => !current.includes(n));
console.log(`[零残留] 真实 v2/data：${REAL_DATA_DIR}`);
console.log(`[零残留] 基线（${baseline.length} 项）：${JSON.stringify(baseline)}`);
console.log(`[零残留] 现状（${current.length} 项）：${JSON.stringify(current)}`);

if (added.length) {
  console.error(`[零残留] ✘ 发现 ${added.length} 个基线之外的新目录（疑似测试残留）：`);
  for (const n of added) console.error(`    · ${n}`);
  console.error("[零残留] 处理：确认是测试夹具 → 删掉；确认是用户真实任务 → node test/verify_no_residue.mjs --update");
  process.exit(1);
}
if (missing.length) console.log(`[零残留] （提示）基线里有 ${missing.length} 项现已不存在：${JSON.stringify(missing)}——如为真实删除，可 --update 刷新基线。`);
console.log("[零残留] ✔ 真实 v2/data 无新增残留目录。");
process.exit(0);
