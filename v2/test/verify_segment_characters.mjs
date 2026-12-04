// 出场角色结构自检（用户 2026-10-21 报障：「第一段宗馨薇又没有了」）。
//
// 根因：下游（enrich / 3D 预演出片提示词）**只按 segments.json 的 characters 取角色参考图**。
//   第 1 段原文写着"宗馨薇双手抱膝的蜷缩在右侧沙发上"（第 13 句）、"△老孙指着一旁的宗馨薇"（第 19 句），
//   段表 characters 却只有「老孙、神秘男人」→ 女主整段消失。
//
// 本文件锁 `materials.unlistedStageCharacters` 的结构判据：
//   ① 叙述/舞台说明里点到的人必须报；② 对白里"提到"不算（避免误伤）；③ 对白续句不算；④ 已列出的不重复报。
//
// 用法：node test/verify_segment_characters.mjs
import assert from "node:assert/strict";
import { unlistedStageCharacters } from "../lib/materials.js";

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL  ${name}  —— ${String(error?.message || error)}`);
  }
}

const ROLES = [
  { name: "老孙" },
  { name: "神秘男人", aliases: ["男人"] },
  { name: "宗馨薇" },
  { name: "黎叔" },
  { name: "阿萤" },
];

// 真实事故样本（第 1 段 12–16 句的编号切片）
const SEG1 = [
  "12. △暴雨如注，雨水顺着生锈的铁门框流淌。",
  "13. 老孙坐在门口左侧沙发上，短棒横在膝头，面无表情，宗馨薇双手抱膝的蜷缩在右侧沙发上。",
  "14. △一个浑身湿透的男人站在雨幕中，帽檐低垂，雨水顺着脸颊滴落。",
  "15. 老孙：价挂给谁，谁自己来领。",
  "16. 老孙：你替他跑腿，一趟多少钱？",
].join("\n");

check("① 叙述句里在场、却没进 characters → 报「宗馨薇」", () => {
  assert.deepEqual(unlistedStageCharacters(SEG1, ["老孙", "神秘男人"], ROLES), ["宗馨薇"]);
});

check("② 舞台说明（△）点名 → 也报", () => {
  const text = "1. △老孙指着一旁的宗馨薇。\n2. △男人沉默，雨水打湿他的肩膀。";
  assert.deepEqual(unlistedStageCharacters(text, ["老孙", "神秘男人"], ROLES), ["宗馨薇"]);
});

check("③ 只在**对白**里被提到 → 不报（避免误伤）", () => {
  const text = [
    "1. 阿萤：先喝。",
    "2. 阿萤：喝完去洗把脸。",
    "3. 阿萤：黎叔在楼下，今天得把你的事定了。",
    "4. △宗馨薇接过缸子，喝了两口。",
  ].join("\n");
  assert.deepEqual(unlistedStageCharacters(text, ["阿萤", "宗馨薇"], ROLES), []);
});

check("④ 对白续句（没带说话人前缀）→ 不报", () => {
  const text = [
    "1. 宗馨薇：你的意思是服务费才是大头？",
    "2. 阿萤：嗯。",
    "3. 黎叔那边晚了不好说话。",
    "4. △宗馨薇洗了脸。",
  ].join("\n");
  assert.deepEqual(unlistedStageCharacters(text, ["宗馨薇", "阿萤"], ROLES), []);
});

check("⑤ 已经在 characters 里的人不重复报", () => {
  assert.deepEqual(unlistedStageCharacters(SEG1, ["老孙", "神秘男人", "宗馨薇"], ROLES), []);
});

check("⑥ 别名也算（「男人」→ 神秘男人）", () => {
  const text = "1. △男人站了一会儿，转身走进雨里。";
  assert.deepEqual(unlistedStageCharacters(text, ["老孙"], ROLES), ["神秘男人"]);
});

check("⑦ 空切片 / 空名单 → 不抛错", () => {
  assert.deepEqual(unlistedStageCharacters("", [], ROLES), []);
  assert.deepEqual(unlistedStageCharacters(SEG1, [], []), []);
});

console.log(`\n=== 出场角色自检：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
