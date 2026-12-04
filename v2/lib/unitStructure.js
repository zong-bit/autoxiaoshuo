// 原文单元的**结构分类**（程序只做结构判断，不读内容；唯一一份实现）。
//
// 为什么必须单独分类（2026-10-22 实障 job-0d54a2）：
//   `splitSentences` 只按标点/换行切，会把**剧本结构行**也切成"句子"：
//     `---`（场次分隔）、`1-2 十七号楼门口 <晨> <内>`（场次头）、`人物：宗馨薇，阿萤，中年女人`（人物行）。
//   分段给的 startUnit/endUnit 是这份原始单元的下标，于是第 2 段的区间 [17–25] 把**下一场的人物行**也圈了进来 →
//   细化照着"本段原文"把阿萤/中年女住户写进参考图与提示词 → 质检按原文核对又判"她们该在场" →
//   用户让删，下一轮从原文重生成又回来（来回复打架）。
//
// 口径（结构，不含内容判断）：
//   · separator：整行只有分隔符（`---`、`===` 等）
//   · sceneHeader：场次头（`1-2 场景名 <晨> <内>` 这类"编号-编号 + 空白 + 内容"）
//   · cast：人物行（`人物：…`）
//   · frontMatter：剧本头部元信息（`第 1 集剧本`、`> 生成时间：…`、`作品名：`、`目标时长：`、`画幅：`、`风格：`、`剧情梗概：`）
//   · appendix：**剧本正文之后**的 Markdown 标题段（`## 创作说明（不属于正文）` 及其后所有行）。
//     判定要**上下文**：只在该标题之前已经出现过场次头（`N-M …`）时才认——纯小说用 `## 第3章` 时不触发（见 classifyUnits）。
//   · body：其余（真正的剧情/动作/台词）
//
// 用法：下游凡是要"本段原文"的地方，一律走 `segmentSlice` —— 结构行**保留编号、但不进正文**。
//   这样既不改变既有任务的编号口径（startUnit/endUnit 不用迁移），也不会把下一场的人物带进本段。
const SEPARATOR_RE = /^[-—–_=*·]{2,}$/u;
const SCENE_HEADER_RE = /^\d+\s*[-–—]\s*\d+\s+\S/u;
const CAST_RE = /^人物\s*[:：]/u;
const HEADING_RE = /^#{1,6}\s+\S/u;
const FRONT_MATTER_RE = /^(第\s*\d+\s*集|>\s*生成时间|作品名\s*[:：]|目标时长\s*[:：]|画幅\s*[:：]|风格\s*[:：]|剧情梗概\s*[:：]|类型\s*[:：]|集数\s*[:：])/u;

export function unitKind(text) {
  const line = String(text ?? "").trim();
  if (!line) return "separator";
  if (SEPARATOR_RE.test(line)) return "separator";
  if (SCENE_HEADER_RE.test(line)) return "sceneHeader";
  if (CAST_RE.test(line)) return "cast";
  if (FRONT_MATTER_RE.test(line)) return "frontMatter";
  return "body";
}

// 逐单元分类（**唯一入口**：所有 downstream 都用这个，别再用单条 unitKind 拼上下文）。
// appendix 的上下文口径：见到场次头之后、再遇到 Markdown 标题 → 从该标题起全算附录（剧本格式见 prompts/agents/script.episode.txt）。
//   纯小说（没有场次头）永远不会有 appendix，`## 第3章` 照旧当正文。
export function classifyUnits(units) {
  const list = Array.isArray(units) ? units : [];
  const kinds = list.map(unitKind);
  let seenScene = false;
  let inAppendix = false;
  for (let i = 0; i < list.length; i += 1) {
    if (kinds[i] === "sceneHeader") seenScene = true;
    if (!inAppendix && seenScene && HEADING_RE.test(String(list[i] ?? "").trim())) inAppendix = true;
    if (inAppendix) kinds[i] = "appendix";
  }
  return kinds;
}

export function isStructureUnit(text) {
  return unitKind(text) !== "body";
}

export const UNIT_KIND_LABEL = {
  separator: "场次分隔线",
  sceneHeader: "场次头",
  cast: "人物行",
  frontMatter: "剧本头部信息",
  appendix: "创作说明附录（不属于正文）",
};

// 结构行的单元号（1 起）。下游校验/切片共用。
export function structureUnitNumbers(units) {
  const out = [];
  classifyUnits(units).forEach((kind, i) => {
    if (kind !== "body") out.push(i + 1);
  });
  return out;
}

// 最后一句**正文**的单元号（末尾常跟分隔线/下一集头/创作说明附录，不能用 units.length 当"必须覆盖到"）。
export function lastContentUnit(units) {
  const kinds = classifyUnits(units);
  for (let i = kinds.length - 1; i >= 0; i -= 1) {
    if (kinds[i] === "body") return i + 1;
  }
  return 0;
}

// 本段原文切片：**保留原编号**，剔除结构行。
// 返回 { lines（可直接拼进事实的 "12. …" 行数组）, text, dropped:[{n,kind,text}] }。
// dropped 非空 = 该段区间吃到了结构行（上游分段没对齐场次边界），调用方应如实告知，不要静默吞掉。
export function segmentSlice(units, startUnit, endUnit) {
  const list = Array.isArray(units) ? units : [];
  const kinds = classifyUnits(list);
  const start = Math.max(1, Number(startUnit) || 1);
  const end = Math.min(list.length || start, Number(endUnit) || start);
  const lines = [];
  const dropped = [];
  for (let n = start; n <= end; n += 1) {
    const text = list[n - 1];
    if (text == null) continue;
    const kind = kinds[n - 1] || "body";
    if (kind !== "body") {
      dropped.push({ n, kind, text: String(text).trim() });
      continue;
    }
    lines.push(`${n}. ${text}`);
  }
  return { lines, text: lines.join("\n"), dropped };
}

// 去掉**创作说明附录**（剧本正文之后的 Markdown 标题段）：给 agent 的材料用这个，原文文件本身不动。
//   判据与 classifyUnits 完全同口径（见过场次头之后遇到 Markdown 标题 → 从该行起截断），
//   所以纯小说（没有场次头）不会被误切。
//   为什么（用户 2026-10-22）：「生成阶段粘贴剧本那一步」常把文末的创作说明一起贴进来——
//   那段不是剧情，却会被 script/dialogue 当成内容（写进 beats、把说明里的引号当台词）。
export function stripAppendix(text) {
  const raw = String(text ?? "");
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let seenScene = false;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (SCENE_HEADER_RE.test(t)) seenScene = true;
    if (seenScene && HEADING_RE.test(t)) return lines.slice(0, i).join("\n").trimEnd();
  }
  return raw;
}

// 场次的**句区间**（结构推导，唯一一份）：每个场次头 → { no, header, start（第一句正文）, end（下一场头之前最后一句正文） }。
//   用途（用户 2026-10-22）：分段不必一次切全片——只切"当前这一段所在的场次"，做完再看下一场。
//   没有场次头的剧本（纯小说）返回 []（调用方退回整篇）。
export function sceneUnitRanges(units) {
  const list = Array.isArray(units) ? units : [];
  const kinds = classifyUnits(list);
  const heads = [];
  for (let i = 0; i < list.length; i += 1) {
    if (kinds[i] === "sceneHeader") heads.push({ at: i + 1, header: String(list[i] || "").trim() });
  }
  const out = [];
  for (let h = 0; h < heads.length; h += 1) {
    const nextAt = h + 1 < heads.length ? heads[h + 1].at : list.length + 1;
    let firstBody = 0;
    let lastBody = 0;
    for (let n = heads[h].at + 1; n < nextAt; n += 1) {
      if (kinds[n - 1] !== "body") continue;
      if (!firstBody) firstBody = n;
      lastBody = n;
    }
    if (!firstBody) continue;
    const no = (heads[h].header.match(/^(\d+)\s*[-–—]\s*(\d+)/u) || [])[0] || "";
    out.push({ no, header: heads[h].header, start: firstBody, end: lastBody });
  }
  return out;
}

export function structureRangeIssues(segments, units) {
  const issues = [];
  (Array.isArray(segments) ? segments : []).forEach((seg, i) => {
    const start = Number(seg?.startUnit);
    const end = Number(seg?.endUnit);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const { dropped } = segmentSlice(units, start, end);
    if (!dropped.length) return;
    const first = dropped[0].n;
    const detail = dropped
      .slice(0, 4)
      .map((d) => `第 ${d.n} 句（${UNIT_KIND_LABEL[d.kind] || d.kind}「${String(d.text).slice(0, 24)}」）`)
      .join("、");
    issues.push({
      at: `segments[${i}]`,
      field: "endUnit",
      hard: true,
      error: `区间 ${start}–${end} 吃进了下一场的结构行：${detail}`
        + `——本段应止于第 ${first - 1} 句；结构行只是场次标记，不是本段剧情（带着它会把下一场的人物写进本段的参考图/提示词）`,
    });
  });
  return issues;
}
