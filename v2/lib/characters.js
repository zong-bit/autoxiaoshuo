// 角色资产表（**跨任务复用**，与图片/音频素材同级，落在 `v2/data/_assets/characters.json`）。
//
// 定位（用户 2026-10-11 定）：
//   · **任务是任务、角色是角色**——角色跨任务复用，"和其他资产一样"，放资产库下面。
//   · 承载「剧本给不出、只有作者知道」的字段：性别呈现 / 年龄段 / 身高 / 声线；**缺的必须问用户**。
//   · **一个角色可有多个名字**：早期叫"小女孩 / 老头"，后面出真名 → `aliases`（别名）用于匹配。
//   · 条目**可以没有图**（无实体角色，只闻其声，`voiceOnly=true`），所以它不挂在某个图片素材上。
//   · 用户**可直接编辑**这张表（客户端入口）；改了就生效，不用再问。
//
// 程序只做结构（**不许自补**）：
//   · 读写、按「名字 / 别名」匹配、**如实列出一条里"哪些关键字段空着"**；
//   · **不替作者填**、不猜、不判内容好坏；缺的字段交给"提问回路"去问用户（见 t4）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { ASSETS_DIR } from "./paths.js";

const FILE = "characters.json";
const SCHEMA = "ads.characters.v1";

// 关键字段（程序**只负责如实报"空着"**，不判该填什么）。
// voice 一栏按 H3 官方口径必须含「性别呈现 + 年龄段」，空着就是缺。
export const CHARACTER_FIELDS = ["gender", "age", "height", "voice"];
// 可写字段（PATCH/POST 接受这些键）。
const STRING_FIELDS = ["name", "gender", "age", "height", "build", "voice", "appearance", "imageAssetId", "note"];

const LABEL = { gender: "性别呈现", age: "年龄段", height: "身高", voice: "声线", build: "体型", appearance: "外观锚点", imageAssetId: "参考图素材 id", note: "备注" };

function file() { return path.join(ASSETS_DIR, FILE); }
function norm(v) { return String(v ?? "").trim(); }

// 读整张表。文件不存在＝空表（如实标 missing:true）；文件坏了**抛**（不静默当空）。
export async function readCharacters() {
  try {
    const raw = JSON.parse(await fs.readFile(file(), "utf8"));
    const list = Array.isArray(raw?.characters) ? raw.characters : [];
    return { ok: true, characters: list.filter((c) => c && typeof c === "object") };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, characters: [], missing: true };
    throw error;
  }
}

async function writeCharacters(list) {
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  // 临时名**必须唯一**（pid+随机）：同一进程里可能**并发**写同一张表——
  // 实测 job-aeb68a：总控一轮并发发 6 个 set_character，旧的固定名 `characters.json.tmp` 被互相抢，
  // 第一个 rename 把 .tmp 挪走后其余拿不到文件 → `rename ENOENT` → **整个任务 crashed**。
  const tmp = `${file()}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  const payload = { schema: SCHEMA, updatedAt: new Date().toISOString(), characters: list };
  try {
    await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await fs.rename(tmp, file());
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

// 写串行化（**唯一一份**）：对角色资产表的「读-改-写」必须排队，不能并发。
// 为什么：并发时每个人都是"先读旧表 → 改 → 写回"，后写的会把先写的**覆盖掉**（丢更新）；
// 加上上面的唯一临时名，两个问题一起解决：不 crash、也不丢条目。
// 前一次失败也继续往下放（不把队列卡死）；调用方仍能从返回值/异常看到真实失败。
let tableChain = Promise.resolve();
function withTableLock(fn) {
  const run = tableChain.then(() => fn());
  tableChain = run.then(() => {}, () => {});
  return run;
}

// 一个条目对外暴露的"名字集合"＝主名 + 全部别名（用于匹配）。
export function namesOf(entry) {
  return [norm(entry?.name), ...(Array.isArray(entry?.aliases) ? entry.aliases.map(norm) : [])].filter(Boolean);
}

// 按名字/别名匹配（trim + 大小写不敏感）。找不到＝null（**如实**，不模糊匹配、不猜）。
export function matchCharacter(list, name) {
  const key = norm(name).toLowerCase();
  if (!key) return null;
  for (const c of Array.isArray(list) ? list : []) {
    if (namesOf(c).some((k) => k.toLowerCase() === key)) return c;
  }
  return null;
}

// 这一条里**空着的关键字段**（只报事实，不判好坏）。
// **无实体角色（voiceOnly＝只闻其声，如"观澜"）不要求身高**：它根本没有身体，算进去就是永远"缺"、
// 会一直拿这条去烦用户（用户 2026-10-11：「一些资料也不用反复问我」）。
export function missingFields(entry) {
  return CHARACTER_FIELDS.filter((f) => !(entry?.voiceOnly && f === "height") && !norm(entry?.[f]));
}

// 全表里所有角色**空着的关键字段**清单（供"提问回路"用：缺什么就问什么）。
export function missingReport(list) {
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    const miss = missingFields(c);
    if (miss.length) out.push({ id: norm(c.id), name: norm(c.name), missing: miss });
  }
  return out;
}

// 把「剧本提取出的角色表」(roles.json 的 characters) 与「角色资产表」对一遍，产出**结构缺口**（只报事实）：
//   · notInTable：roles 里有、资产表**按名字/别名都匹配不上**的角色名；
//   · incomplete：资产表里有、但**缺关键字段**的角色（点名缺哪几项）。
//   · ignored：**用户已定为"只是台词里提到的名字"**的（mentionOnly / 本任务决策文件列出的）——不算缺口。
// 程序只做匹配与点名，**不判内容、不替作者补**；缺口交给"提问回路"去问用户。
export function gapAgainstRoles(characters, roles, mentionOnly = new Set()) {
  const list = Array.isArray(characters) ? characters : [];
  const skip = mentionOnly instanceof Set ? mentionOnly : new Set(Array.isArray(mentionOnly) ? mentionOnly.map(norm) : []);
  const roleList = (Array.isArray(roles) ? roles : []).filter((r) => r && typeof r === "object");
  const notInTable = [];
  const incomplete = [];
  const ignored = [];
  for (const r of roleList) {
    const name = norm(r.name) || norm(r.character) || norm(r.label);
    if (!name) continue;
    // 用户已经明确"不是角色、不出场、不建档"（用户 2026-12-01 实障：同一个老耿一晚问三次）：
    //   这是**决策**，不是缺口——不再问，也不再要求补性别/年龄/身高/声线。
    if (r.mentionOnly === true || skip.has(name)) { ignored.push(name); continue; }
    const hit = matchCharacter(list, name);
    if (!hit) { notInTable.push(name); continue; }
    const miss = missingFields(hit);
    if (miss.length) incomplete.push({ name: norm(hit.name), missing: miss });
  }
  return { notInTable, incomplete, ignored };
}

// —— 用户已在角色资产表里写明的「参考音频 ↔ 角色」映射（**只搬运用户的原话，不猜**）——
// 为什么要有（用户 2026-12-02 实障 job-fc7b90）：表里 `voice` 已经写了「对应音频：观澜.mp3（出片时绑给该角色）」，
//   但 enrich 每次都只写文字声线、不写 `<Audio N>` → 观澜的参考音从没绑上，成片用的是别人的音色。
// 判据（结构）：`voice` 字段里**点到某条音频的文件名**就算用户已声明对应关系。
export function audioCharacterBindings(characters, audioFiles = []) {
  const files = (Array.isArray(audioFiles) ? audioFiles : []).map((f) => norm(f)).filter(Boolean);
  const out = [];
  for (const c of Array.isArray(characters) ? characters : []) {
    const voice = norm(c?.voice);
    if (!voice) continue;
    for (const file of files) {
      if (voice.includes(file)) {
        out.push({
          file,
          character: norm(c?.name),
          aliases: Array.isArray(c?.aliases) ? c.aliases.map(norm).filter(Boolean) : [],
        });
      }
    }
  }
  return out;
}

// 给 enrich / qc 的**硬事实文本**：用户已确认的音频↔角色，本段该角色说话就必须绑 `<Audio N>`。
// 没有这种声明就返回空串（调用方不推）。
export function audioBindingFactText(characters, audioFiles = []) {
  const files = (Array.isArray(audioFiles) ? audioFiles : []).map((f) => norm(f)).filter(Boolean);
  const binds = audioCharacterBindings(characters, files);
  if (!binds.length) return "";
  const lines = binds.map((b) => {
    const idx = files.indexOf(b.file) + 1;
    const alias = b.aliases.length ? `（别名：${b.aliases.join("、")}）` : "";
    return `- 第 ${idx} 条 \`<Audio ${idx}>\`（${b.file}）＝角色「${b.character}」${alias}`
      + `——**这是用户在本片角色资产表里写明的对应关系**：本段该角色只要有一句台词，它的 subject 行就必须写 `
      + `\`声线参考：<Audio ${idx}>/…\`，**不许只写文字声线**。`;
  });
  return "【已确认的「参考音频 ↔ 角色」（抄自用户角色资产表 voice 字段，不是程序猜的）】\n"
    + lines.join("\n")
    + "\n· 该角色本段没有台词 → 不绑（不要给没说话的角色挂音频）。";
}

// 供 agent 读的**权威事实文本**（逐字给表里的内容；缺的字段点明"必须问用户"）。
export function charactersFactText(list) {
  const arr = Array.isArray(list) ? list : [];
  if (!arr.length) {
    return "【角色资产表（跨任务复用的角色库）】**当前是空的**（用户可在客户端里编辑这张表）。"
      + "所以本片角色的「性别呈现 / 年龄段 / 身高 / 声线」这类**只有作者知道**的信息，**一律去问用户**——"
      + "**不许自己猜、不许自己补**；问到的答案由用户写进角色资产表，之后跨任务复用。";
  }
  const lines = arr.map((c) => {
    const miss = missingFields(c);
    const alias = Array.isArray(c.aliases) && c.aliases.length ? `（别名：${c.aliases.map(norm).filter(Boolean).join("、")}）` : "";
    const fields = ["gender", "age", "height", "voice", "build", "appearance"]
      .map((f) => `${LABEL[f] || f}=${norm(c[f]) || "（空）"}`).join("｜");
    return `- ${norm(c.name) || "（无名）"}${alias}｜${fields}${c.voiceOnly ? "｜无实体形象（只闻其声）" : ""}`
      + (miss.length ? `\n    **缺：${miss.map((f) => LABEL[f] || f).join(" / ")}——必须问用户，不许自补**` : "");
  });
  return "【角色资产表（**权威**：用户手写、跨任务复用；表里的字**逐字采用**，不改写、不替作者润色）】\n"
    + lines.join("\n")
    + "\n· 表里**缺**的字段（上面标了「缺」的）：**如实去问用户**（或按该角色的参考图给一个建议、等用户确认）——**不许自己补**。\n"
    + "· 同一角色的不同叫法（含别名）指向同一条；出现表里没有的名字＝**如实指出「角色表未覆盖」**，不要跳过、也不要替它编设定。";
}

// —— 重复条目合并（结构合并，不判内容）——
// 为什么需要：agent 的 set_character 只给名字时不带 id，旧实现就新建一条 → 同一个角色被写了很多行
//（实测：黎叔 4 条、老周 3 条、神秘跑腿男人 4 条…）。合并口径：名字/别名有交集的算同一条；
// 主条目取"字段填得最多"的那条（并列取最早创建），其余条目的非空字段补进去，别名取并集。
function scoreOf(c) {
  let n = 0;
  for (const f of STRING_FIELDS) if (norm(c?.[f])) n += 1;
  if (c?.voiceOnly) n += 1;
  return n;
}

export function dedupeEntries(list) {
  const arr = (Array.isArray(list) ? list : []).filter((c) => c && typeof c === "object");
  const groups = [];
  for (const c of arr) {
    const names = namesOf(c).map((n) => n.toLowerCase());
    const hit = groups.find((g) => g.names.some((n) => names.includes(n)));
    if (hit) {
      hit.items.push(c);
      for (const n of names) if (!hit.names.includes(n)) hit.names.push(n);
    } else if (names.length) {
      groups.push({ names, items: [c] });
    } else {
      groups.push({ names: [], items: [c] }); // 无名字的坏条目：原样保留，不合并
    }
  }
  const out = [];
  let removed = 0;
  for (const g of groups) {
    if (g.items.length === 1) { out.push(g.items[0]); continue; }
    removed += g.items.length - 1;
    const sorted = [...g.items].sort((a, b) =>
      scoreOf(b) - scoreOf(a) || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    const base = { ...sorted[0], aliases: [...(sorted[0].aliases || [])] };
    for (const other of sorted.slice(1)) {
      for (const f of STRING_FIELDS) {
        if (f === "name" || f === "imageAssetId") continue;
        if (!norm(base[f]) && norm(other[f])) base[f] = other[f];
      }
      if (!norm(base.imageAssetId) && norm(other.imageAssetId)) base.imageAssetId = other.imageAssetId;
      if (other.voiceOnly) base.voiceOnly = true;
      for (const a of other.aliases || []) if (norm(a)) base.aliases.push(a);
      if (norm(other.note) && !norm(base.note)) base.note = other.note;
      if (String(other.createdAt || "") && (!base.createdAt || String(other.createdAt) < String(base.createdAt))) base.createdAt = other.createdAt;
    }
    // 别名去掉主名本身、去重（大小写不敏感）
    const seen = new Set([norm(base.name).toLowerCase()]);
    base.aliases = base.aliases.map(norm).filter((a) => {
      const k = a.toLowerCase();
      if (!a || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    base.updatedAt = new Date().toISOString();
    out.push(base);
  }
  return { list: out, removed };
}

// 对外：把整张表现存的重复条目合并一次（幂等；不重复就什么都不写）。
export async function dedupeCharacterTable() {
  return withTableLock(async () => {
    const { characters } = await readCharacters();
    const { list, removed } = dedupeEntries(characters);
    if (removed) await writeCharacters(list);
    return { ok: true, before: characters.length, after: list.length, removed };
  });
}

// 新建（无 id）或更新（有 id）。程序只做字段写入与归一，不判内容。
// **读-改-写整段排队**（并发 set_character 不互相覆盖）。
export async function upsertCharacter(patch = {}) {
  return withTableLock(async () => {
    const { characters: raw } = await readCharacters();
    // 先合并历史重复项（幂等），再按 id / 名字 / 别名找目标条目 —— 不再凭"没给 id"就新建。
    const { list: characters } = dedupeEntries(raw);
    const id = norm(patch.id);
    let entry = id ? characters.find((c) => norm(c.id) === id) : null;
    if (id && !entry) return { ok: false, missing: true, error: `角色资产表里没有这个 id：${id}` };

    if (!entry) {
      const name = norm(patch.name);
      if (!name) return { ok: false, error: "新建角色必须给 name" };
      const aliasList = (Array.isArray(patch.aliases) ? patch.aliases : []).map(norm).filter(Boolean);
      entry = matchCharacter(characters, name)
        || aliasList.map((a) => matchCharacter(characters, a)).find(Boolean)
        || null;
      if (!entry) {
        entry = {
          id: `char-${crypto.randomBytes(4).toString("hex")}`,
          name, aliases: [], gender: "", age: "", height: "", build: "", voice: "",
          voiceOnly: false, appearance: "", imageAssetId: "", note: "",
          createdAt: new Date().toISOString(),
        };
        characters.push(entry);
      }
    } else if (patch.name !== undefined && !norm(patch.name)) {
      return { ok: false, error: "name 不能改成空" };
    }

    for (const f of STRING_FIELDS) if (patch[f] !== undefined) entry[f] = norm(patch[f]);
    if (patch.aliases !== undefined) {
      const seen = new Set();
      entry.aliases = (Array.isArray(patch.aliases) ? patch.aliases : []).map(norm)
        .filter((a) => a && !seen.has(a) && (seen.add(a), true));
    }
    if (patch.voiceOnly !== undefined) entry.voiceOnly = Boolean(patch.voiceOnly);
    entry.updatedAt = new Date().toISOString();

    await writeCharacters(characters);
    return { ok: true, character: entry, missing: missingFields(entry) };
  });
}

// 删除一条（直接删、不归档、不可恢复——与素材/任务口径一致）。
export async function removeCharacter(id) {
  const key = norm(id);
  if (!key) return { ok: false, error: "必须给 id" };
  return withTableLock(async () => {
    const { characters: raw } = await readCharacters();
    // 先合并历史重复项（幂等）：否则删掉一条 id，剩下同名条目还留着。
    const { list: characters, removed } = dedupeEntries(raw);
    const next = characters.filter((c) => norm(c.id) !== key);
    if (next.length === characters.length) {
      if (removed) await writeCharacters(characters);
      return { ok: false, missing: true, error: `角色资产表里没有这个 id：${key}` + (removed ? `（已顺带合并 ${removed} 条重复项）` : "") };
    }
    await writeCharacters(next);
    return { ok: true, removed: key, count: next.length, merged: removed };
  });
}
