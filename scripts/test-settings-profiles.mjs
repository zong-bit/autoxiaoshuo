import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  loadSettingsProfiles,
  saveSettingsProfile,
  applySettingsProfile,
  deleteSettingsProfile,
} from "../server/lib/settings.js";

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "profiles-"));
const profilesPath = path.join(tempDir, "settings-profiles.json");

assert.deepEqual(await loadSettingsProfiles(profilesPath), [], "空目录应返回空档位列表");

const { saved } = await saveSettingsProfile("省token档", profilesPath);
assert.equal(saved.name, "省token档");
assert.match(saved.summary, /主模型/, "档位摘要应包含主模型信息");
assert.equal((await loadSettingsProfiles(profilesPath)).length, 1);

await saveSettingsProfile("省token档", profilesPath);
assert.equal(
  (await loadSettingsProfiles(profilesPath)).length,
  1,
  "同名保存应覆盖而非追加",
);

await saveSettingsProfile("高质量档", profilesPath);
assert.equal((await loadSettingsProfiles(profilesPath)).length, 2);

await assert.rejects(
  () => applySettingsProfile("不存在的档", profilesPath),
  /不存在/,
  "应用不存在的档位应报错",
);
await assert.rejects(
  () => deleteSettingsProfile("不存在的档", profilesPath),
  /不存在/,
  "删除不存在的档位应报错",
);

const remaining = await deleteSettingsProfile("省token档", profilesPath);
assert.equal(remaining.length, 1);
assert.equal(remaining[0].name, "高质量档");

await fs.rm(tempDir, { recursive: true, force: true });
console.log("配置档回归测试全部通过（保存/覆盖/删除/异常）");
