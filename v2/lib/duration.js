// 段时长与集数：**按原文事件量算，不再先问用户"每段多长/几集"**（用户 2026-10-26 裁决）。
//
// 为什么放在程序侧：
//   · "这段要演多久"如果先定死（15 秒），改编/提示词就会往里硬塞内容——实测一个几秒的水滴镜头被拉成多镜、反复演。
//   · 事件量是**结构统计**（本段原文的台词字数、动作句数、是否换场建立），不是内容判断：
//     程序只数"多少个字、多少句动作、是不是本场第一段"，不判断剧情好坏、不写任何正文。
//   · 用户可显式覆盖：段上标 `estSecondsManual:true` 时，程序尊重它、不重算。
//
// 口径（唯一一处，别处不要再自算）：
//   秒数 = 台词字数 / 2.2（仓库硬标准 2.2 字/秒）
//        + 动作句数 × 1.5（每句 △ 动作按 1.5 秒）
//        + 换场建立 2 秒（本场第一段才加）
//   下限 4 秒（H3 单镜最短），上限 60 秒（防异常；段内可多镜）。
import { countSpokenChars } from "./sentences.js";

const DIALOGUE_RATE = 2.2;
const ACTION_SECONDS = 1.5;
const ESTABLISH_SECONDS = 2;
const MIN_SECONDS = 4;
const MAX_SECONDS = 60;
export const EPISODE_TARGET_SECONDS = 180; // 每集目标时长（只用于"按总时长切集"，不参与内容判断）

// **原文自己写的目标时长**（剧本元信息行「目标时长：180 秒」）。
// 为什么要有（用户 2026-11-06 实障 job-c4dd80）：分段规模锚按"总字数 ÷ 6 字每秒 ÷ 段长"估出 673 秒 ≈ 67 段，
//   而原文自己写着目标 180 秒（≈18 段）——两边差 3.7 倍，分段师照着 67 段切，总控只好推翻重切。
//   原文写了目标时长就以它为准；没写才退回按字数估。
export function parseTargetSeconds(text) {
  const m = String(text || "").match(/目标时长\s*[：:]\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)?/i);
  const n = m ? Math.round(Number(m[1])) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 一句是台词还是动作（**结构判据**）：台词行形如「角色：台词」/「角色:台词」；动作行以 △ ▲ （ ） 开头。
function classify(line) {
  const t = String(line || "").trim();
  if (!t) return { kind: "empty" };
  if (/^[△▲]/.test(t) || /^[（(]/.test(t)) return { kind: "action", text: t };
  const m = t.match(/^([^：:]{1,12})[：:]\s*(.+)$/);
  if (m) return { kind: "dialogue", speaker: m[1].trim(), text: m[2].trim() };
  return { kind: "action", text: t };
}

// 一段的秒数（texts＝该段原文的编号句子文本数组）。
export function estimateSegmentSeconds({ texts = [], isSceneFirst = false } = {}) {
  let dialogueChars = 0;
  let actions = 0;
  for (const raw of texts) {
    for (const line of String(raw || "").split(/\n/)) {
      const c = classify(line);
      if (c.kind === "dialogue") dialogueChars += countSpokenChars(c.text);
      else if (c.kind === "action") actions += 1;
    }
  }
  const raw = dialogueChars / DIALOGUE_RATE + actions * ACTION_SECONDS + (isSceneFirst ? ESTABLISH_SECONDS : 0);
  const seconds = Math.max(MIN_SECONDS, Math.min(MAX_SECONDS, Math.round(raw)));
  return {
    seconds, dialogueChars, actions, isSceneFirst,
    basis: `${dialogueChars} 字台词/${DIALOGUE_RATE} 字每秒 + ${actions} 句动作×${ACTION_SECONDS}s${isSceneFirst ? " + 建立 2s" : ""}`,
  };
}

// 按累计时长切集（纯结构：只累加 estSeconds，不判断剧情该在哪断）。
export function episodePlan(segments = [], targetSeconds = EPISODE_TARGET_SECONDS) {
  const eps = [];
  let cur = { index: 1, startSegment: null, endSegment: null, seconds: 0, segmentCount: 0 };
  for (const s of segments) {
    const n = Number(s?.index);
    const sec = Number(s?.estSeconds) || 0;
    if (cur.startSegment == null) cur.startSegment = n;
    cur.endSegment = n;
    cur.seconds += sec;
    cur.segmentCount += 1;
    const isLast = Number(s?.index) === Number(segments[segments.length - 1]?.index);
    if (cur.seconds >= targetSeconds || isLast) {
      eps.push({ ...cur });
      cur = { index: cur.index + 1, startSegment: null, endSegment: null, seconds: 0, segmentCount: 0 };
    }
  }
  return { targetSeconds, items: eps };
}
