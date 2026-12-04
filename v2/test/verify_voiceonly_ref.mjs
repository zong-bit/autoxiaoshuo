// 「无实体角色（voiceOnly）不得进参考图清单」验证（零提交、隔离临时目录）。
//
// 真实事故 job-2e8e6a（用户 2026-10-10 报障）：观澜是「仅声音出场、不出参考图」（`roles.json` 里 `voiceOnly:true`、
// `image.file` 为空），却被 enrich 写进了某段 `refs.json` → 出片时 `media.resolveRefImages` 如实报
// 「观澜没有已生成的参考图（image.file 为空）」→ **整段出片直接失败**；总控为查这个原因反复 grep 源码，
// Windows 下 `node -e` 引号嵌套全挂 → 连续 6 轮无进展 → 熔断（整任务停在 5/35 段）。
//
// 口径（程序只判结构）：表里明确 `voiceOnly === true` 的条目**不搬进 refs**（如实记 issue + missing 交总控/qc），
// 它本来就不该占用 `<Picture N>` 编号；而「还没出图」的普通条目**仍留在清单里**（既有口径不变：下游按 name 回表解析）。
//
// 断言：
//   ① voiceOnly 角色 → 不进 resolved；issues 里有说明；missing 里有原因；
//   ② 有图的普通角色 → 照常进 resolved（带 imageId/file/source）；
//   ③ 还没出图的普通角色 → **仍进 resolved**（missing:true 如实标注），口径不退化；
//   ④ 只引用 voiceOnly 时 → resolved 为空（出片侧就不会拿到"引用对不上"）。
import { makeFixtureJob } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { resolveRefs } from "../lib/enrich.js";

const JOB = makeFixtureJob("_verify_voiceonly");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

async function main() {
  await fs.mkdir(path.join(jobDir(JOB), "uploads"), { recursive: true });
  await fs.writeFile(stateFile(JOB, "uploads/宗馨薇.png"), "bytes");
  await writeState(JOB, "roles.json", {
    characters: [
      { name: "宗馨薇", voiceOnly: false, image: { id: "role-zong", file: "uploads/宗馨薇.png", source: "user" } },
      { name: "观澜", voiceOnly: true, image: { id: "", kind: "角色参考图", file: "", source: "" } },
      { name: "猎人乙", voiceOnly: false, image: { id: "", kind: "角色参考图", file: "", source: "" } },
    ],
  });

  hr("① voiceOnly 角色：不搬运、如实报");
  const r1 = await resolveRefs(JOB, [
    { name: "宗馨薇", type: "character", usage: "本段主角身份与服装参考" },
    { name: "观澜", type: "character", usage: "本段脑内音" },
  ]);
  const names = r1.resolved.map((x) => x.name);
  check("①-1 观澜**不在** resolved 里（事故根因）", !names.includes("观澜"), JSON.stringify(names));
  check("①-2 issues 里点明「voiceOnly / 不该列进 refImages」",
    r1.issues.some((x) => String(x.error).includes("voiceOnly") && String(x.error).includes("不该被列进")),
    JSON.stringify(r1.issues.map((x) => x.error)));
  check("①-3 missing 里如实给原因", r1.missing.some((m) => m.name === "观澜" && String(m.reason).includes("无实体")),
    JSON.stringify(r1.missing));
  check("①-4 有图的普通角色照常解析（带 imageId/file/source）",
    r1.resolved.length === 1 && r1.resolved[0].imageId === "role-zong" && r1.resolved[0].file === "uploads/宗馨薇.png" && r1.resolved[0].source === "user",
    JSON.stringify(r1.resolved[0]));

  hr("② 还没出图的普通角色：仍留在清单（口径不退化）");
  const r2 = await resolveRefs(JOB, [{ name: "猎人乙", type: "character", usage: "本段出场" }]);
  check("②-1 仍进 resolved", r2.resolved.some((x) => x.name === "猎人乙"));
  check("②-2 且如实标 missing:true（下游按 name 回表解析）",
    r2.resolved[0]?.missing === true, JSON.stringify(r2.resolved[0]));

  hr("③ 只引用 voiceOnly → resolved 为空（出片侧不会再拿到「对不上」）");
  const r3 = await resolveRefs(JOB, [{ name: "观澜", type: "character", usage: "本段脑内音" }]);
  check("③-1 resolved 为空", r3.resolved.length === 0, JSON.stringify(r3.resolved));
  check("③-2 但 issues/missing 都如实留痕（不静默）", r3.issues.length === 1 && r3.missing.length === 1);

  console.log(`\n=== 「无实体角色不进参考图清单」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
