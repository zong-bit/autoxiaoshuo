// 从模型输出里取出**第一个可解析的 JSON 容器**（对象或数组）。
// 只做结构解析：不猜内容、不改字段、不补不存在的键。取不到就抛错，由上层如实回报失败。
export function extractJson(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("模型输出为空，取不到 JSON");
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fenced ? [fenced[1], raw] : [raw];
  for (const candidate of candidates) {
    const found = tryParse(candidate);
    if (found !== undefined) return found;
  }
  throw new Error(`模型输出里没有可解析的 JSON：${raw.slice(0, 200)}`);
}

function tryParse(text) {
  const trimmed = String(text).trim();
  const direct = safeParse(trimmed);
  if (direct !== undefined) return direct;
  const { spans } = findJsonSpans(trimmed);
  // 取最先出现的完整容器（顶层对象/数组）
  spans.sort((a, b) => a.start - b.start);
  for (const span of spans) {
    const slice = trimmed.slice(span.start, span.end + 1);
    const parsed = safeParse(slice);
    if (parsed !== undefined) return parsed;
    // 唯一一处机械补救：多余的尾逗号（长度不变、不动内容）
    const repaired = safeParse(slice.replace(/,\s*([}\]])/g, "$1"));
    if (repaired !== undefined) return repaired;
  }
  return undefined;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// **截断补救**（2026-11-03 用户定：少个括号这类才是程序该容错的地方）。
// 场景：模型把 JSON 写到一半断了（尾部缺 `}` / `]`）。重跑整轮要 4–5 分钟，
//   这里从尾部往前找最近的合法断点，**只补括号、只丢尾部不完整的那个成员**，不改任何已有字段值。
// 返回解析出的值；补不出来（或本来就闭合）返回 null，交给上层重出。
export function repairTruncatedJson(text) {
  const raw = String(text ?? "");
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.search(/[{\[]/);
  if (start < 0) return null;
  const src = body.slice(start);
  // 候选断点：逗号 / 右括号 / 引号（越靠后越完整），最多试 400 个。
  const cuts = [];
  for (let i = src.length - 1; i >= 0 && cuts.length < 400; i -= 1) {
    const ch = src[i];
    if (ch === "," || ch === "}" || ch === "]" || ch === '"') cuts.push(i);
  }
  for (const cut of cuts) {
    const head = src.slice(0, cut + 1).replace(/[,\s]+$/, "");
    const closed = closeBrackets(head);
    if (!closed) continue;
    const parsed = safeParse(closed);
    if (parsed !== undefined) return parsed;
  }
  return null;
}

// 按栈补齐未闭合的 } / ]；截在字符串中间、或括号本来就不配对 → 返回 null。
function closeBrackets(head) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const ch of head) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return null;
    }
  }
  if (inString) return null;        // 截在字符串中间：这个断点不完整，往前再找
  if (!stack.length) return null;   // 本来就闭合：不是截断，不该走补救
  return head + stack.reverse().join("");
}

// 扫描配对完整的 {}/[] 区间；从第一个未闭合容器起停止（其后都是被截断容器的碎片，不收）。
function findJsonSpans(text) {
  const spans = [];
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === open) depth += 1;
      else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          spans.push({ start, end: index });
          closed = true;
          break;
        }
      }
    }
    if (!closed) break;
  }
  return { spans };
}
