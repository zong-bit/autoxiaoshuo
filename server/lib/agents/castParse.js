// 角色表读取Agent：把用户在运行面板手填的「角色表」原文交给模型读成结构化 cast。
//
// 为什么不用正则解析：用户写的是自由文本——「无实体（男声）」「无生理年龄」「约8-10」
// 「围油污围裙，右臂为工业义体…」混在同一格，正则一遇到这些写法就把年龄/身高整列吞进外貌
// （实测用户角色表：7 个角色的「约XX 年龄 + 约XXXcm 身高」全部丢失，观澜的无实体标记也被忽略）。
// 模型读一遍就稳，且不会因为多一种写法就崩。
//
// 契约：写入 job.cast，元素形如
//   { name, aliases[], gender, age, height, appearance, wardrobe, voice, voiceOnly }
// 下游读取方：A2 角色注册（外貌/服装/体态以此为准）、A7 声音设计（voice 是最高优先级声线来源）、
// A5/导演会签（角色名清单）。
import { runAgent } from "./base.js";
import { withBrief } from "../job/teamDialogue.js";

export const CAST_PARSE_SYSTEM_NAME = "castParse";

function cleanCast(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const str = (v, max) => String(v ?? "").trim().slice(0, max);
  const name = str(e.name, 40);
  if (!name) return null;
  return {
    name,
    aliases: Array.isArray(e.aliases) ? e.aliases.map((a) => str(a, 40)).filter(Boolean) : [],
    gender: str(e.gender, 10),
    age: str(e.age, 20),
    height: str(e.height, 20),
    // 外貌给足长度：用户会写很长（义体/伤疤/穿戴细节），截断会让下游拿不到关键特征
    appearance: str(e.appearance, 600),
    wardrobe: str(e.wardrobe, 300),
    voice: str(e.voice, 200),
    voiceOnly: e.voiceOnly === true,
  };
}

// { job, settings, addEvent, signal, force } → { ok, skipped?, reused?, cast?, error? }
// 幂等：job.cast 已有内容且非 force 时直接复用，不重复烧模型。
export async function runCastParse({ job, settings, addEvent = null, signal = null, force = false }) {
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const text = String(job.castText || "").trim();
  if (!text) return { ok: true, skipped: true, reason: "无角色表" };
  if (!force && Array.isArray(job.cast) && job.cast.length) {
    return { ok: true, reused: true, cast: job.cast };
  }

  const result = await runAgent({
    name: CAST_PARSE_SYSTEM_NAME,
    user: await withBrief(job, "A2", `【角色表原文（逐行读取，行数与角色数必须一致）】\n${text.slice(0, 8000)}`, { stage: "castParse" }),
    settings,
    maxTokens: 4096,
    signal,
    validate: (data) =>
      Array.isArray(data?.cast) && data.cast.length
        ? { ok: true }
        : { ok: false, error: "cast 数组为空或格式不对（需要 { cast: [...] }）" },
    log: (msg) => report("warning", `角色表读取重试：${msg}`),
  });

  if (!result.ok) {
    // 读不出来不停拍：A2 的 user 里同时带着角色表原文，模型仍能按原文选角
    report("warning", `角色表读取失败（${result.error}）——A2 将直接依据角色表原文选角，声线绑定可能退化为按剧情推断`);
    return { ok: false, error: result.error };
  }

  const cast = (result.data.cast || []).map(cleanCast).filter(Boolean);
  if (!cast.length) {
    report("warning", "角色表读取结果为空——A2 将直接依据角色表原文选角");
    return { ok: false, error: "角色表读取结果为空" };
  }
  job.cast = cast;
  const voiceOnly = cast.filter((c) => c.voiceOnly).map((c) => c.name);
  report(
    "status",
    `角色表已读取：${cast.length} 个角色（${cast.map((c) => c.name).join("、")}）${voiceOnly.length ? `；无实体（仅声音）${voiceOnly.join("、")}` : ""}`,
  );
  return { ok: true, cast };
}
