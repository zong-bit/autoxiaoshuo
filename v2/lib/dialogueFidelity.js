// 台词保真核对（2026-10-20 用户定：台词尽可能忠于原著、最好不改）。
// 只做**结构比对**：原文引号里的台词 vs 剧本里"角色：台词"行；不改模型产物、不重写。
//   · 缺失：原文有引号台词，剧本里找不到（逐字或拆分后的逐字拼接）。
//   · 改写/新增：剧本里的台词在原文正文里找不到（完全新写；可能是有意的改编提案）。
// 注意：只核对台词文本，不核对动作/场景/心理描写；原文用「」或“”标记的都算引用。
function norm(text) {
  return String(text || "")
    .replace(/\s+/g, "")
    .replace(/[，。！？、；：""''「」『』（）()【】\[\]—…·.,!?;:"']/g, "");
}

// 对外只读版本：判断"这句台词是否已在别的集里出现"时要用同一套归一化口径。
export function normText(text) {
  return norm(text);
}

export function extractSourceQuotes(source) {
  const text = String(source || "");
  const out = [];
  const re = /[「“]([^」”]{2,})[」”]/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = String(m[1] || "").trim();
    if (raw) out.push(raw);
  }
  return out;
}

export function extractScriptLines(episodeText) {
  const body = String(episodeText || "").split(/^##\s*创作说明/m)[0] || "";
  const out = [];
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("△") || t.startsWith("#") || t.startsWith("|") || t.startsWith(">")) continue;
    if (/^人物[：:]/.test(t)) continue;
    if (/^目标时长|^画幅|^作品名|^剧情梗概|^本集结束点/.test(t)) continue;
    if (/^\[.*\]$/.test(t)) continue;
    if (/^[“「]/.test(t)) continue; // 整行是引用（广告/字幕说明），不是台词
    const m = t.match(/^([^：:\n]{1,8})[：:]\s*(.+)$/);
    if (!m) continue;
    const speaker = m[1].replace(/[（(].*?[）)]/g, "").trim();
    // 说话人必须是"像名字"的短词：带逗号/句号/动词性长句的一律不是台词行（避免把舞台说明当台词）。
    if (!speaker || /[，。！？、；]/.test(speaker) || speaker.length > 8) continue;
    // 台词前面紧跟的括注（如 `（不抬头）价挂给谁…`）是表演提示，不算台词正文。
    const said = m[2].replace(/^（[^）]*）\s*/, "").replace(/^\([^)]*\)\s*/, "").trim();
    if (!said) continue;
    out.push({ speaker, text: said });
  }
  return out;
}

// 相似度（0–1）：字二元组 Dice 系数。只用来给"剧本台词"找最接近的原文台词，供人工判断，
// 不参与通过/不通过的判定（判定仍以"逐字包含"为准）。
function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i += 1) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

export function textSimilarity(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  let na = 0;
  let nb = 0;
  for (const [g, c] of A) { na += c; const d = B.get(g) || 0; if (d) inter += Math.min(c, d); }
  for (const [, c] of B) nb += c;
  return na + nb ? (2 * inter) / (na + nb) : 0;
}

// 把"剧本有、原文找不到"的台词，各配一条最接近的原文台词：
//   { speaker, script, source, similarity }。source 为空＝原文里确实没有相近句（完全新增）。
// 用户要的就是这份清单：逐条自己决定"保留改编"还是"改回原文"。
export function pairAdaptations(invented, source) {
  const quotes = extractSourceQuotes(source);
  const quoteKeys = quotes.map((q) => ({ text: q, key: norm(q) }));
  const out = [];
  for (const line of invented || []) {
    const script = String(line?.text || "").trim();
    if (!script) continue;
    const key = norm(script);
    let best = "";
    let bestScore = 0;
    for (const q of quoteKeys) {
      const score = textSimilarity(key, q.key);
      if (score > bestScore) { bestScore = score; best = q.text; }
    }
    out.push({
      speaker: String(line?.speaker || ""),
      script,
      source: bestScore >= 0.45 ? best : "",
      similarity: Number(bestScore.toFixed(2)),
    });
  }
  return out;
}

// 台词顺序核对：把本集台词按出现顺序映射回"原文里第几句"，看有没有往回跳。
//   只比长度 ≥6 的台词（"嗯。""是。"这种短句到处都有，比了全是噪声）。
//   返回 jumps = 往回跳的处数，samples 给前几条示例（供界面如实提示，不代改）。
export function analyzeOrder(source, episodeText) {
  const quotes = extractSourceQuotes(source)
    .map((q, i) => ({ i, key: norm(q) }))
    .filter((x) => x.key.length >= 6);
  const used = new Set();
  const lines = extractScriptLines(episodeText);
  const samples = [];
  let matched = 0;
  let last = -1;
  let jumps = 0;
  for (const line of lines) {
    const key = norm(line.text);
    if (!key) continue;
    const hit = quotes.find((x) => !used.has(x.i) && key.includes(x.key));
    if (!hit) continue;
    used.add(hit.i);
    matched += 1;
    if (hit.i < last) {
      jumps += 1;
      if (samples.length < 3) samples.push({ text: line.text, sourceIndex: hit.i, after: last });
    } else {
      last = hit.i;
    }
  }
  return { matched, jumps, samples };
}

// 统一的"台词差异清单"：改写/新增（adapted）+ 缺失（missing）两类都列出来，供用户逐条选择。
//   adapted：剧本有、原文没有（或改写了）→ 默认保留，用户可勾掉要求改回原文。
//   missing：原文有、剧本里没有（漏掉/删了）→ 默认不补，用户可勾上要求补回原文。
export function combineDifferences(adaptations, missing) {
  return [
    ...(adaptations || []).map((a) => ({ ...a, kind: "adapted" })),
    ...(missing || []).map((q) => ({ kind: "missing", speaker: "", script: "", source: String(q), similarity: 0 })),
  ];
}

// 识别"合并台词"：剧本这一句＝原文里**相邻的多条台词**按顺序拼接（中间夹的叙述被移到动作行了）。
//   为什么要有（用户 2026-10-22）：一个人先说一句、中间一段叙述、再说一句——剧本把两句并成一句、
//   叙述移进动作行，**台词一字没改**，不该被当成"改编"（否则改编清单里全是误报）。
//   判据只看结构：剧本句里按原文顺序出现了 ≥2 条**相邻**原文台词，且拼起来能接上。
function mergeGroupOf(scriptKey, quotes) {
  const keys = quotes.map((q) => norm(q));
  const hits = [];
  keys.forEach((k, i) => { if (k && scriptKey.includes(k)) hits.push(i); });
  if (hits.length < 2) return null;
  let best = null;
  for (let s = 0; s < hits.length; s += 1) {
    let concat = keys[hits[s]];
    let end = s;
    while (end + 1 < hits.length && scriptKey.includes(concat + keys[hits[end + 1]])) {
      concat += keys[hits[end + 1]];
      end += 1;
    }
    const group = hits.slice(s, end + 1);
    if (group.length < 2) continue;
    const contiguous = group.every((v, k) => k === 0 || v === group[k - 1] + 1);
    if (contiguous && (!best || group.length > best.length)) best = group;
  }
  return best;
}

export function checkDialogueFidelity(source, episodeText) {
  const quotes = extractSourceQuotes(source);
  const lines = extractScriptLines(episodeText);
  const sourceAll = norm(source);
  const joinedScript = lines.map((l) => norm(l.text)).join("");
  // **单集只核"本集范围"**（用户 2026-10-22：「把应该是第二集的对话判定为第一集缺失了」）：
  //   以前拿**全书**所有台词跟单集比 → 凡是留给后面集的台词全被报成"本集缺失"。
  //   现在按原文顺序判断"本集覆盖到第几条"：其后未覆盖的台词属于后续集，单列 laterQuotes，**不进缺失清单**。
  //   本集中间漏掉的（序号 ≤ 已覆盖最大序号）才算缺失。
  const seen = new Set();
  const uniq = [];
  for (const q of quotes) {
    const key = norm(q);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniq.push({ text: q, key, covered: joinedScript.includes(key) });
  }
  let maxCovered = -1;
  uniq.forEach((q, i) => { if (q.covered) maxCovered = i; });
  const missing = [];
  const laterQuotes = [];
  uniq.forEach((q, i) => {
    if (q.covered) return;
    if (maxCovered < 0 || i <= maxCovered) missing.push(q.text);
    else laterQuotes.push(q.text);
  });
  const invented = [];
  const merged = [];
  for (const line of lines) {
    const key = norm(line.text);
    if (!key) continue;
    if (sourceAll.includes(key)) continue;
    // 合并（台词文字没变，只是把同一人相邻两句并成一句）→ 不算改编，单独列出来供核对。
    const group = mergeGroupOf(key, quotes);
    if (group) {
      merged.push({ speaker: line.speaker, script: line.text, sourceQuotes: group.map((i) => quotes[i]) });
      continue;
    }
    invented.push({ speaker: line.speaker, text: line.text });
  }
  const adaptations = pairAdaptations(invented, source);
  const coveredCount = uniq.filter((q) => q.covered).length;
  return {
    // 单集只拿"剧本里有、原文没有"判不通过——原文台词没在本集出现，可能是留给其他集
    //（全剧覆盖率由 scriptProject 汇总所有集再算，别把正常的跨集分配误判成丢台词）。
    ok: invented.length === 0,
    sourceQuotes: uniq.length,
    scriptLines: lines.length,
    missing,
    laterQuotes, // 属于后续集、本集不该有的原文台词（不算缺失）
    invented,
    merged, // 合并台词（不算改编）：{ speaker, script, sourceQuotes:[原文句…] }
    // 改编清单（带最接近的原文对照），供界面逐条勾选"保留改编 / 改回原文"。
    adaptations,
    // 差异清单：改写/新增 + 缺失，两类都交给用户逐条决定。
    differences: combineDifferences(adaptations, missing),
    coverage: uniq.length ? Number((coveredCount / uniq.length).toFixed(3)) : 1,
    note: [
      missing.length ? "本集中间有台词没落进剧本（上面这些才是本集缺失）" : "",
      laterQuotes.length ? `另有 ${laterQuotes.length} 句原文台词在后半段，属于后续集，本集不核对` : "",
      merged.length ? `另有 ${merged.length} 处是**把同一人相邻的两句台词并成一句**（台词文字未改，不算改编；请确认中间那段叙述已写进动作行）` : "",
    ].filter(Boolean).join("；"),
  };
}
