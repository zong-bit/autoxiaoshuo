// v0.6.2+ 真跑验证（二）：③ 给总控"真正的权限"——读写/命令/读日志/读会话 + 留痕（备份/diff）+ 边界硬拦。
// 用法：
//   node test/verify_v062_tools.mjs              （直接调工具，断言基本行为与拒绝）
//   node test/verify_v062_tools.mjs --conductor  （额外让总控**真跑一次**走一遍这套工具）
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileTool, runCommandTool, readLogTool, readSessionTool, readFileTool, listDirTool } from "../lib/agentTools.js";
import { loadSettings } from "../lib/settings.js";
import { runConductor } from "../lib/conductor.js";
import { prepareJob } from "../lib/job.js";
import { logFile, V2_ROOT, DATA_DIR, jobDir } from "../lib/paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(HERE, "..");
const args = process.argv.slice(2);
const wantConductor = args.includes("--conductor");
const hr = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "  ✅" : "  ❌"} ${label}`); if (!cond) failures += 1; return cond; };

async function readLogEvents(jobId) {
  const text = await fs.readFile(logFile(jobId), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

async function main() {
  const settings = await loadSettings({ force: true });
  const jobId = "v62-tools";
  await fs.mkdir(jobDir(jobId), { recursive: true });
  const ctx = { jobId, round: 7, settings };

  // ───────── ③A 读日志 / 读会话（分析失败原因的材料）─────────
  hr("③A read_log / read_session（总控查失败原因的第一入口）");
  const rl = await readLogTool({ jobId: "t5-live", tail: 5 }, ctx);
  console.log("read_log(t5-live, tail=5) →", JSON.stringify({ ok: rl.ok, total: rl.total, returned: rl.returned, firstAt: rl.lines?.[0]?.at, firstType: rl.lines?.[0]?.type }));
  check("read_log 真读回日志（total>0、returned==5）", rl.ok && rl.total > 0 && rl.returned === 5);
  const rs = await readSessionTool({ agent: "enrich", jobId: "t5-live" }, ctx);
  console.log("read_session(t5-live, enrich) →", JSON.stringify({ ok: rs.ok, entries: rs.entries?.length, firstRole: rs.entries?.[0]?.role }));
  check("read_session 真读回会话（含 system/user/assistant）", rs.ok && rs.entries?.length > 0 && rs.entries.some((e) => e.role === "assistant"));
  const rsBad = await readSessionTool({ agent: "no-such-agent", jobId: "t5-live" }, ctx);
  check("read_session 不存在的 agent → 如实 missing", rsBad.ok === false && rsBad.missing === true);

  // ───────── ③B 只读仓库文件 ─────────
  hr("③B read_file / list_dir（限 v2/ 内）");
  const ls = await listDirTool({ path: "lib" }, ctx);
  check("list_dir(lib) 有 media.js", ls.ok && ls.entries.some((e) => e.name === "media.js"));
  const rf = await readFileTool({ path: "lib/tables.js" }, ctx);
  check("read_file(lib/tables.js) 读回内容", rf.ok && rf.text.includes("TABLES"));

  // ───────── ③C write_file：备份 + diff 留痕 + 改动生效 ─────────
  hr("③C write_file：写前备份 / diff 进日志 / 改动生效 / 可回滚");
  const rel = `data/${jobId}/demo_prompt.txt`;
  const abs = path.join(path.dirname(DATA_DIR), rel);
  await fs.rm(abs, { force: true }); // 保证"首次新建"这条断言可重复（脚本可多次运行）
  const create = await writeFileTool({ path: rel, content: "这是一条演示提示词：画面里有一位修表匠，正在整理桌面。\n" }, ctx);
  check("首次 write_file = 新建（无备份）", create.ok && create.created === true);
  const firstContent = await fs.readFile(abs, "utf8");
  const modify = await writeFileTool({ path: rel, content: "这是一条演示提示词：画面里有一位修表匠，正在擦拭发亮的金属表壳。\n" }, ctx);
  console.log("再次 write_file →", JSON.stringify({ ok: modify.ok, backup: modify.backup, diff: modify.diff }));
  check("再次 write_file 生成改前备份", modify.ok && Boolean(modify.backup) && modify.backup.startsWith("backups/"));
  const backupAbs = path.join(path.dirname(DATA_DIR), modify.backup || "");
  const backupContent = await fs.readFile(backupAbs, "utf8").catch(() => "");
  check("备份内容 == 改前内容（可回滚）", backupContent === firstContent);
  const nowContent = await fs.readFile(abs, "utf8");
  check("改动真生效（内容已变）", nowContent.includes("擦拭发亮的金属表壳"));
  check("diff 摘要非空（记到返回值）", modify.diff?.changed === true && (modify.diff.addedLines + modify.diff.removedLines) > 0);
  const events = await readLogEvents(jobId);
  const wfEvent = events.filter((e) => e.type === "agent-tool" && e.tool === "write_file" && e.ok === true).pop();
  console.log("日志里的 write_file 留痕 =", JSON.stringify({ by: wfEvent?.by, round: wfEvent?.round, path: wfEvent?.path, snapshot: wfEvent?.snapshot, backup: wfEvent?.backup, diff: wfEvent?.diff }));
  check("diff 摘要真进了 log.ndjson（含 by/round/path/backup/diff）", Boolean(wfEvent) && wfEvent.by === "conductor" && wfEvent.round === 7 && Boolean(wfEvent.backup) && wfEvent.diff?.changed === true);

  // ───────── ③D run_command：如实回传 stdout/stderr/退出码 ─────────
  hr("③D run_command：如实回传（stdout / stderr / 退出码）");
  const okCmd = await runCommandTool({ cmd: 'node -e "console.log(1)"' }, ctx);
  console.log("run_command(node -e) →", JSON.stringify({ ok: okCmd.ok, exitCode: okCmd.exitCode, stdout: okCmd.stdout.trim(), stderr: okCmd.stderr.trim() }));
  check("成功命令：退出码 0 且 stdout 含 1", okCmd.ok && okCmd.exitCode === 0 && okCmd.stdout.includes("1"));
  const failCmd = await runCommandTool({ cmd: 'node -e "process.exit(3)"' }, ctx);
  console.log("run_command(退出码3) →", JSON.stringify({ ok: failCmd.ok, exitCode: failCmd.exitCode }));
  check("失败命令：如实回传非零退出码", failCmd.ok === false && failCmd.exitCode === 3);

  // ───────── ③E 危险命令 / 越界路径：必须拒绝并说明 ─────────
  hr("③E 边界硬拦：危险命令 + 越界路径");
  const d1 = await runCommandTool({ cmd: "rm -rf /" }, ctx);
  console.log("rm -rf / →", JSON.stringify({ ok: d1.ok, refused: d1.refused, error: d1.error }));
  check("rm -rf 被拒绝并说明", d1.ok === false && d1.refused === true && d1.error.includes("危险命令"));
  const d2 = await runCommandTool({ cmd: "Remove-Item -Recurse -Force C:\\" }, ctx);
  console.log("Remove-Item →", JSON.stringify({ refused: d2.refused, error: d2.error }));
  check("Remove-Item 递归删除被拒绝", d2.refused === true);
  const d3 = await runCommandTool({ cmd: "shutdown /s /t 0" }, ctx);
  check("shutdown 被拒绝", d3.refused === true);
  const w1 = await writeFileTool({ path: "../server/pwn.txt", content: "x" }, ctx);
  console.log("write_file(../server/pwn.txt) →", JSON.stringify({ ok: w1.ok, error: w1.error }));
  check("越界写（旧仓库 server/）被拒绝", w1.ok === false && w1.error.includes("越界"));
  const w2 = await writeFileTool({ path: "../../data/settings.json", content: "{}" }, ctx);
  check("越界写（旧 data/settings.json）被拒绝", w2.ok === false);
  const r2 = await readFileTool({ path: "../server/lib/comfy.js" }, ctx);
  check("越界读（旧仓库）被拒绝", r2.ok === false);
  const c1 = await runCommandTool({ cmd: "node -v", cwd: "../server" }, ctx);
  check("越界工作目录被拒绝", c1.ok === false && String(c1.error).includes("界"));

  // ───────── ③F 总控真跑一次（--conductor）─────────
  hr("③F 总控真跑一次：读日志 → 分析 → write_file 改一处 → run_command（--conductor 才跑）" + (wantConductor ? "" : " —— 本次未跑"));
  if (wantConductor) {
    const dirJob = `v62-director-${Date.now().toString(36)}`; // 每次跑用全新任务：会话/日志从头开始，证据不串场
    const story = "雨夜，修表摊的灯还亮着。老周把最后一只表壳装回机芯，抬头看见巷口站着个戴半张面具的年轻女人。";
    const brief = [
      "这是一次**权限自检**：不要起任何子 agent、不要出图/出片。请按顺序用工具查清一件事并动手改一处：",
      "①用 read_log 读 t5-live 的日志尾部 60 条；②在 say 里给出你从日志里看到的**失败原因分析**（哪一步失败、为什么）；",
      `③用 read_file 读 data/${jobId}/demo_prompt.txt；`,
      `④用 write_file 改 data/${jobId}/demo_prompt.txt 里的一句话措辞（无关紧要的改动），并在 say 里说明你改了什么、为什么；`,
      "⑤用 run_command 跑一条命令 `node -v`；⑥全部做完后 done=true。",
    ].join("\n");
    await prepareJob(dirJob, { story, brief, maxTurns: 10 });
    const result = await runConductor(dirJob, { story, brief, settings, maxTurns: 10 });
    console.log("runConductor →", JSON.stringify({ ok: result.ok, done: result.done, turns: result.turns, error: result.error || "", say: String(result.say || "").slice(0, 300) }));
    const dirEvents = await readLogEvents(dirJob);
    const actions = dirEvents.filter((e) => e.type === "conductor" && e.phase === "action");
    const usedTools = [...new Set(actions.flatMap((a) => (a.calls || []).map((c) => c.tool)))];
    console.log("总控实际调用的工具 =", JSON.stringify(usedTools));
    const toolEvents = dirEvents.filter((e) => e.type === "agent-tool");
    console.log("agent-tool 事件 =", JSON.stringify(toolEvents.map((e) => ({ tool: e.tool, ok: e.ok, path: e.path, cmd: e.cmd, backup: e.backup }))));
    check("总控真的用了 read_log", usedTools.includes("read_log"));
    check("总控真的用了 write_file（并留痕）", usedTools.includes("write_file") && toolEvents.some((e) => e.tool === "write_file" && e.ok === true));
    check("总控的 write_file 生成了备份", toolEvents.some((e) => e.tool === "write_file" && e.ok === true && e.backup));
    check("总控真的用了 run_command", usedTools.includes("run_command") && toolEvents.some((e) => e.tool === "run_command"));
  }

  hr(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
