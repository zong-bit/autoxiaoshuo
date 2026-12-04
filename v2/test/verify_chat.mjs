// 对话（人 ↔ 总控）消息级会话验证（用户 2026-10-10）：P2。
//   · conversation.jsonl：append/读/尾截断/坏行跳过/空消息拒；
//   · 两侧只允许 user / conductor（程序别的角色不往里写——由调用方保证；这里只校验结构）。
// 注：**"发指令时若没在跑就当场续跑"** 在 server.js 的 /directives 里，属接口行为——本脚本只测可离线跑的部分，
//     接口行为在重启后由真机 curl 验证（见 ARCHITECTURE 记录）。
// **全程零提交 ComfyUI、不跑真实 LLM**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_chat.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { appendMessage, readConversation, CONVERSATION_FILE } from "../lib/conversation.js";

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
  hr("① 追加与读取：顺序、两侧、空消息");
  const j = `chat-${STAMP}`;
  await seed(j);
  check("① 空消息 → 拒", (await appendMessage(j, { by: "user", text: "   " })).ok === false);
  await appendMessage(j, { by: "user", text: "把第 3 段的机位改到巷口一侧" });
  await appendMessage(j, { by: "conductor", text: "收到，我把 cam-B 挪到巷口一侧，改完会让你确认。", round: 2 });
  await appendMessage(j, { by: "user", text: "顺便把猎人往前挪半步" });
  const conv = await readConversation(j);
  check("① 落 3 条、按时间顺序", conv.count === 3 && conv.messages[0].by === "user" && conv.messages[1].by === "conductor" && conv.messages[2].text.includes("半步"), JSON.stringify(conv.messages.map((m) => m.by)));
  check("① 每条带 at / text / round", conv.messages.every((m) => m.at && m.text) && conv.messages[1].round === 2);
  check("① 文件确实是 conversation.jsonl", (await fs.readFile(stateFile(j, CONVERSATION_FILE), "utf8")).split("\n").filter(Boolean).length === 3);

  hr("② 尾截断 + 坏行跳过");
  const convTail = await readConversation(j, { limit: 2 });
  check("② limit=2 → 只回最后 2 条、且标 truncated", convTail.messages.length === 2 && convTail.truncated === true && convTail.count === 3);
  await fs.appendFile(stateFile(j, CONVERSATION_FILE), "这不是 JSON\n", "utf8");
  const convBad = await readConversation(j);
  check("② 坏行跳过（不炸）、badLines 如实计", convBad.count === 3 && convBad.badLines === 1);

  hr("③ 没有会话文件时如实返回空");
  const j2 = `chat-empty-${STAMP}`;
  await seed(j2);
  const empty = await readConversation(j2);
  check("③ exists=false、count=0、messages 空", empty.exists === false && empty.count === 0 && empty.messages.length === 0);

  await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});
  await fs.rm(jobDir(j2), { recursive: true, force: true }).catch(() => {});

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 对话（人↔总控）验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
