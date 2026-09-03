import { extractDialogueLines } from "../server/lib/text.js";
import fs from "node:fs";

const j = JSON.parse(fs.readFileSync("W:/data/jobs/f6d3c7e5/job.json", "utf8"));
const s4 = j.segments[3];

const shotsNoMark = [
  {
    index: 1,
    dialogue:
      "别动。你斜上方第二个扫描灯，三十秒后扫到这张台。被扫中，警报一响，磨刀的那个会过来把你当货拆了——先拆你这条新腿。",
  },
];

const lines = extractDialogueLines(s4.storyText);
console.log("层1 提取:", JSON.stringify(lines.map((l) => l.slice(0, 40))));

const voPlain = lines.filter((l) => l.startsWith("（画外音）")).map((l) => l.replace(/^（画外音）/, ""));
const norm = (v) =>
  String(v || "")
    .replace(/[\s“”"「『」』<d>/]/g, "")
    .replace(/[，。！？…；]/g, "");
const patched = shotsNoMark.map((s) =>
  voPlain.some((vo) => norm(vo) === norm(s.dialogue)) ? { ...s, dialogue: `（画外音）${s.dialogue}` } : s,
);
console.log("层2 补标记:", patched[0].dialogue.slice(0, 30));

const hasVo = [s4.dialogueLines || [], patched.map((s) => s.dialogue), lines]
  .flat()
  .filter(Boolean)
  .some((l) => String(l).startsWith("（画外音）"));
console.log("层3 触发画外音约束:", hasVo);

const s1 = extractDialogueLines(j.segments[0].storyText);
console.log("seg1（无台词段）提取条数:", s1.length);
const s3 = extractDialogueLines(j.segments[2].storyText);
console.log("seg3 提取:", JSON.stringify(s3.map((l) => l.slice(0, 25))));

const plain = ["别动。你斜上方第二个扫描灯"];
const marked = "（画外音）别动。你斜上方第二个扫描灯";
console.log("混排去重(剥前缀后相等):", norm(strip(marked)) === norm(plain[0]));
function strip(t) {
  return String(t || "").replace(/^（画外音）/, "").trim();
}
