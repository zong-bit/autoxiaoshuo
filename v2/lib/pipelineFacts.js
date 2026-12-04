// 「小说→成片」链路上各环节的**事实注入**（唯一一份）——
// 把已产出的上游产物（剧本/风格圣经/声线/台词归属）作为**事实**交给下游子 agent（segment / enrich / qc:*）。
// 程序只做结构：读文件 + 拼事实文本；**不解读内容、不替 agent 做判断**。缺产物＝返回空串（不推、不造）。
import { readState } from "./state.js";
import { extractH3Utterances } from "./sentences.js";
import { parseSegIndex, isSegIndex } from "./paths.js";

export const PIPELINE_FILES = {
  script: "script.json",
  style: "style.json",
  sound: "sound.json",
  dialogue: "dialogue.json",
};

// 通读一个 JSON 产物；缺＝null（如实"没有"，不假装成空对象）。
async function readJson(jobId, rel) {
  const res = await readState(jobId, rel);
  return res.ok && res.data && typeof res.data === "object" ? res.data : null;
}

// 全片定稿剧本（**内容事实来源**：谁在哪、说了什么、做了什么，以它为准）。
// 返回 { text, path }（path 供当轮预算超限时降级为「摘要+路径」；见 agentBudget.js）；缺产物＝返回空串。
export async function scriptFact(jobId) {
  const data = await readJson(jobId, PIPELINE_FILES.script);
  if (!data) return "";
  return {
    path: PIPELINE_FILES.script,
    text: "【全片定稿剧本 script.json（**内容事实来源**：场次/动作/台词以它为准；下游在确定的内容之上执行）】\n"
      + JSON.stringify(data, null, 2),
  };
}

// 全片视觉圣经（**全片视觉锚点**）：各表 image 提示词与 enrich 必须与它一致。
// 缺失时**如实把"暂无风格圣经"当事实写明**、并要求"从原文自证世界与时代"——**绝不静默没有锚**
// （静默无锚时，下游只能拿现代日常常识去补形制，正是"中式垃圾桶"这类错的根因）。
// 仍是一处实现：present / missing 两种口径都在这里，不另开第二份。
export async function styleFact(jobId) {
  const data = await readJson(jobId, PIPELINE_FILES.style);
  if (!data) {
    return {
      text: "【全片风格圣经 style.json】**尚未产出**（state 里没有 style.json，或读不出）——这是事实：现在**没有可引用的风格锚点**。"
        + "你必须**从原文自证**该世界与时代：依据**原文线索**推断题材 / 时代技术层级 / 材质与工艺代际，"
        + "并把推断依据一并写进你的产物；**不得套用现代日常常识形制、不得凭空编造题材**。",
    };
  }
  return {
    path: PIPELINE_FILES.style,
    text: "【全片风格圣经 style.json（**全片视觉锚点**：角色造型/场景底图/道具/转场的 image 提示词与 enrich 正文都必须与它一致；"
      + "逐项对齐 genre/eraTexture/materials/palette/characterStyling；negativeStyle 要遵守）】\n"
      + JSON.stringify(data, null, 2),
  };
}

// 声线绑定（说话人 → 固定声线描述）；enrich 用它给每个说话人固定声线（无实体说话者＝独立角色 + 画外音）。
export async function soundFact(jobId) {
  const data = await readJson(jobId, PIPELINE_FILES.sound);
  if (!data) return "";
  return {
    path: PIPELINE_FILES.sound,
    text: "【声线绑定 sound.json（说话人 → 固定声线；enrich 给每个说话人固定用它，别自己另造声线）】\n"
      + JSON.stringify(data, null, 2),
  };
}

// 台词归属（**剧本为权威**）：本段的对白逐句 speaker/mode/drop **+ shot（该句属于本段第几镜）**；无实体声音给固定标签。
// segmentIndex 给了就只附本段的行（更聚焦）；没给附全部。path 仍指向完整 dialogue.json。
// shot 透传（用户 2026-10-09 定）：dialogue agent 判的镜号原样交给 enrich，让 enrich 把每句 `<d>` 落到它指定的那一镜；
//   归属表没给（空/null）时 enrich 按语义落镜并如实写 notes——**程序不替它补镜号、不编**。
export async function dialogueFact(jobId, segmentIndex = null) {
  const data = await readJson(jobId, PIPELINE_FILES.dialogue);
  if (!data) return "";
  const segs = Array.isArray(data.segments) ? data.segments : [];
  const scoped = isSegIndex(segmentIndex) ? segs.filter((s) => Number(s?.index) === parseSegIndex(segmentIndex)) : segs;
  const payload = {
    voices: data.voices || [],
    lines: scoped.map((s) => ({
      index: s?.index,
      lines: (Array.isArray(s?.lines) ? s.lines : []).map((l) => ({
        text: l?.text, speaker: l?.speaker, mode: l?.mode, drop: l?.drop, shot: l?.shot,
      })),
    })),
    disputes: Array.isArray(data.disputes) ? data.disputes : [],
  };
  return {
    path: PIPELINE_FILES.dialogue,
    text: `【台词归属 dialogue.json（**剧本为权威**；speaker 用表里名字；无实体说话者给固定标签；mode=speech/inner/off；`
      + `shot＝该句属于本段第几镜、从 1 起，空/null 表示归属表未给出）】\n`
      + `→ **每句 \`<d>\` 必须落在它 shot 指定的那一镜里**；shot 为空/null 时按语义落镜，并把"哪句缺 shot、落在第几镜"如实写进 notes。\n`
      + `→ **mode 决定台词怎么写，不能只把 mode 传下去**：\`speech\`＝画内开口说（写"嘴唇开合、下颌随说话活动"）；`
      + `\`inner\`（心声）/ \`off\`（画外音、无实体角色）**必须写成三行**——先单独一行 \`画外音\`（或 \`OS\` / \`内心\`），`
      + `下一行才是 \`<Subject N> (SN) says:\`，再下一行 \`<d>…</d>\`；同时**声音必须能听见**（overall_soundscape 写明），`
      + `而画面里的听者/本人**嘴唇不动**（写"嘴唇闭合、下颌无动作"）。不许把 inner/off 写成画内开口，也不许静音、删句。\n`
      + JSON.stringify(payload, null, 2),
  };
}

// ───────── 台词归属对账（**唯一一处**；程序结构比对，**只报事实、不判合格**）─────────
// 用户 2026-10-09 定：`dialogue.json`（台词归属表）的 lines 与 `prompt.h3.txt` 里抽出的 `<d>` 台词序列，
//   此前**没有任何程序对账**（实测 job-d10743：段 1 提示词里躺着别段台词、与归属表对不上，出片前没人拦）。
// 口径：按**文本**顺序比对（两边都应是原文顺序），报三类**结构事实**：
//   · 多出：提示词里有、归属表里没有的台词句数；
//   · 漏掉：归属表里有、提示词里没有的台词句数；
//   · 说话人变化不一致：相邻配对句在两边"是否换人"的判断不一样的次数（说话人取自 `<d>` 上一行 says 的 <Subject N>）。
// 局限（如实说明）：程序**无法**从 <Subject N> 结构地映射到归属表里的说话人名字，故只能比对"换人边界"是否一致——
//   够用来抓张冠李戴（该换人却写成同一 Subject / 不该换却换了），但对"两边都用同一个 Subject 标错同一个人"这种
//   内部一致错误无感。**只报事实，不判合格**。
export function reconcileDialogue({ promptText = "", lines = [] } = {}) {
  const d = (Array.isArray(lines) ? lines : [])
    .filter((l) => l && l.drop !== true)
    .map((l) => ({ text: String(l?.text ?? "").trim(), speaker: String(l?.speaker ?? "").trim() }));
  const h = extractH3Utterances(promptText)
    .map((u) => ({ text: String(u?.text ?? "").trim(), speaker: String(u?.speaker ?? "").trim() }))
    .filter((u) => u.text);
  let i = 0; let j = 0; let extra = 0; let missing = 0;
  const matched = [];
  const findD = (text, from) => { for (let k = from; k < d.length; k += 1) if (d[k].text === text) return k; return -1; };
  const findH = (text, from) => { for (let k = from; k < h.length; k += 1) if (h[k].text === text) return k; return -1; };
  while (i < d.length && j < h.length) {
    if (d[i].text === h[j].text) { matched.push([d[i], h[j]]); i += 1; j += 1; continue; }
    const kd = findH(d[i].text, j); // 归属表当前句在后面提示词里出现的位置 → 中间的是 extra
    const kh = findD(h[j].text, i); // 提示词当前句在后面归属表里出现的位置 → 中间的是 missing
    if (kh !== -1 && (kd === -1 || kh - i <= kd - j)) { missing += kh - i; i = kh; }
    else if (kd !== -1) { extra += kd - j; j = kd; }
    else { extra += 1; missing += 1; i += 1; j += 1; }
  }
  extra += h.length - j;
  missing += d.length - i;
  let speakerMismatch = 0;
  for (let k = 1; k < matched.length; k += 1) {
    const dChanged = matched[k][0].speaker !== matched[k - 1][0].speaker;
    const hChanged = matched[k][1].speaker !== matched[k - 1][1].speaker;
    if (dChanged !== hChanged) speakerMismatch += 1;
  }
  return `【台词归属对账（程序结构比对；**只报事实、不判合格**）】prompt.h3.txt 抽出 \`<d>\` 台词 ${h.length} 句、`
    + `dialogue.json 本段归属 ${d.length} 句。多出（提示词有、归属表没有）${extra} 句；漏掉（归属表有、提示词没有）${missing} 句；`
    + `说话人变化不一致 ${speakerMismatch} 处（说话人取 \`<d>\` 上一行 says 里的 <Subject N>；程序不做名字映射，故只比对"是否换人"）。`;
}

// 读 dialogue.json + 提示词，产出对账事实（缺 dialogue.json 就如实返回空串，不推不造）。供 qc.js 注入质检材料。
export async function dialogueReconcileFact(jobId, segmentIndex, promptText) {
  const data = await readJson(jobId, PIPELINE_FILES.dialogue);
  if (!data) return "";
  const segs = Array.isArray(data.segments) ? data.segments : [];
  const scoped = isSegIndex(segmentIndex) ? segs.filter((s) => Number(s?.index) === parseSegIndex(segmentIndex)) : segs;
  const lines = scoped.flatMap((s) => (Array.isArray(s?.lines) ? s.lines : []));
  return reconcileDialogue({ promptText, lines });
}
