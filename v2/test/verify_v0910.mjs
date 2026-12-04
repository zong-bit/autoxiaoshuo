// v0.9.10 验证（**不碰真实 data、零提交 ComfyUI**）：
//   用户原话（2026-10-06）：「**好几个 agent 名称也没有汉化呢，你这是非要我一个个点吗？**」
//   → 客户端里凡显示 agent 标识的地方都走**唯一一份**名称表 `client/lib/names.dart`（agentName）。
//   本脚本从**服务端真实注册表**导出 agent id 集合 → 断言每一个 id 在 names.dart 里都有中文名；
//   并断言客户端**只存在一份**名称实现（qc_mapper.dart 不再自带 'qc:' 字面量表、改调 agentName）。
//
//   覆盖的 id 来源（与客户端 test/agent_names_test.dart 的清单同源）：
//     · lib/tools.js         SUB_AGENTS 的键（roles/scenes/props/segment/enrich/script/style/sound/dialogue）
//     · lib/tools.js         callAgent 专属分派（enrich / transitions / sound:patch，模块内 const 未导出→显式列出）
//     · lib/qc.js            QC_AGENTS 的键（qc:extract / qc:segment）
//     · lib/qcVideo.js       QC_VIDEO_ID；lib/qcImage.js QC_IMAGE_ID / QC_TRANSITIONS_ID
//     · lib/agentContext.js  CONDUCTOR_AGENT_ID
//     · lib/media.js         媒体层标识 media（call_media 的日志/会话标识）
import "./_fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { V2_ROOT } from "../lib/paths.js";
import { SUB_AGENTS } from "../lib/tools.js";
import { QC_AGENTS } from "../lib/qc.js";
import { QC_VIDEO_ID } from "../lib/qcVideo.js";
import { QC_IMAGE_ID, QC_TRANSITIONS_ID } from "../lib/qcImage.js";
import { CONDUCTOR_AGENT_ID } from "../lib/agentContext.js";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

const CLIENT_LIB = path.join(V2_ROOT, "client", "lib");
const namesSrc = fs.readFileSync(path.join(CLIENT_LIB, "names.dart"), "utf8");
const qcMapperSrc = fs.readFileSync(path.join(CLIENT_LIB, "qc_mapper.dart"), "utf8");

// ───────── ① 服务端真实 agent id 集合 → 全部在 names.dart 里有中文名 ─────────
const IDS = [
  ...Object.keys(SUB_AGENTS),
  ...Object.keys(QC_AGENTS),
  "enrich", "transitions", "sound:patch", // tools.js:callAgent 专属分派（模块内 const，未导出）
  QC_VIDEO_ID, QC_IMAGE_ID, QC_TRANSITIONS_ID,
  CONDUCTOR_AGENT_ID,
  "media",
].filter((v, i, a) => a.indexOf(v) === i).sort();

console.log(`\n==================== ① 服务端 agent id → names.dart ====================`);
console.log(`[id 集合] ${IDS.join("，")}`);
const missing = [];
for (const id of IDS) {
  // 在 names.dart 里找键 `'<id>':`
  const ok = namesSrc.includes(`'${id}':`);
  if (!ok) missing.push(id);
  console.log(`  ${ok ? "✅" : "❌"} ${id}${ok ? "" : "（names.dart 无此键）"}`);
}
check("① 全部 agent id 都已汉化（names.dart 有键）", missing.length === 0, missing.length ? `缺：${missing.join("/")}` : `共 ${IDS.length} 个`);

// ───────── ② 会话文件名形态（':' → '_'）也认（服务端 paths.js:safeName）─────────
console.log(`\n==================== ② 会话文件名形态派生 ====================`);
const hasDerive = namesSrc.includes("replaceAll(':', '_')");
check("② names.dart 从同一张表派生「:→_」形态（不另立第二份表）", hasDerive);

// ───────── ③ 只存在一份名称实现 ─────────
console.log(`\n==================== ③ 名称实现唯一一份 ====================`);
check("③ qc_mapper.dart 不再有 'qc:xx': 字面名称表", !/'qc:[a-z]+'\s*:/.test(qcMapperSrc));
check("③ qc_mapper.dart 已删除重复的 _qcShortLabels", !qcMapperSrc.includes("_qcShortLabels"));
check("③ qc_mapper.dart 改调 names.dart 的 agentName()", /agentName\(/.test(qcMapperSrc));

// 遍历 client/lib 全部 dart：`'qc:xx':` 名称表只允许出现在 names.dart
const offenders = [];
for (const f of fs.readdirSync(CLIENT_LIB, { recursive: true })) {
  const p = path.join(CLIENT_LIB, String(f));
  if (!p.endsWith(".dart")) continue;
  if (path.basename(p) === "names.dart") continue;
  if (/'qc:[a-z]+'\s*:/.test(fs.readFileSync(p, "utf8"))) offenders.push(path.relative(V2_ROOT, p));
}
check("③ 客户端除 names.dart 外，无第二份 'qc:xx' 名称表", offenders.length === 0, offenders.join(" / "));

// 旧措辞「段质检」已统一为 names.dart 的「段产物质检」（同一界面不许两种译名）
const staled = [];
for (const f of fs.readdirSync(CLIENT_LIB, { recursive: true })) {
  const p = path.join(CLIENT_LIB, String(f));
  if (!p.endsWith(".dart")) continue;
  if (fs.readFileSync(p, "utf8").includes("段质检")) staled.push(path.relative(V2_ROOT, p));
}
check("③ 旧译名「段质检」已统一（客户端 lib 里不再出现）", staled.length === 0, staled.join(" / "));

// ───────── ④ 关键显示层确实取这一份（grep） ─────────
console.log(`\n==================== ④ 显示层走 agentName ====================`);
const displayFiles = ["log_mapper.dart", "widgets/sessions_panel.dart", "widgets/segments_view.dart", "session_mapper.dart"];
for (const rel of displayFiles) {
  const src = fs.readFileSync(path.join(CLIENT_LIB, rel), "utf8");
  check(`④ ${rel} 调用 agentName/agentLabel`, /agent(Name|Label)\(/.test(src));
}

console.log(`\n=== verify_v0910：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
if (failures) process.exit(1);
