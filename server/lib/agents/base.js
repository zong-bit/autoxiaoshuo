// Agent 运行框架：所有专职 Agent 共用的执行纪律，固化两条铁律——
// 1) 缓存铁律：system 提示词是 server/prompts/agents/<name>.txt 静态文件，进程内缓存、字节级不变；
//    动态素材（注册表/原文/计数等）一律由调用方拼进 user 尾部。
// 2) 契约铁律：输出必须是指定注册表 kind 的合法 JSON（schema 归一化后交回），解析失败带反馈重试。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chatJson } from "../llm.js";
import { isRegistryKind, normalizeRegistry } from "../registries/schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.join(__dirname, "..", "..", "prompts", "agents");

const systemCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 服务端瞬时不可用：模型 busy / 卸载中（409 unload pending）、网关超时、连接被掐断。
// 这类错误不是输出问题，立即重试必然再撞同一堵墙——必须退避等待服务端恢复。
const TRANSIENT_ERROR_RE = /409|busy|unload|超时|timeout|timed out|ECONNRESET|ECONNREFUSED|socket hang up|50[0-9]\b/i;

// 读取静态 system 提示词（首次读盘后缓存；文件缺失抛错——每个 Agent 必须有自己的静态文件）
export async function loadAgentSystem(name) {
  if (systemCache.has(name)) return systemCache.get(name);
  const file = path.join(PROMPTS_DIR, `${name}.txt`);
  const text = await fs.readFile(file, "utf8");
  systemCache.set(name, text);
  return text;
}

// 运行一个 Agent 调用。
// { name, user, settings, registryKind?, validate?, maxTokens?, signal?, images?, repairAttempts?, log?, history? }
// history＝多轮历史（[{role, content}]）：打回重做/多轮商议时把之前的轮次带上，
// 否则模型看不到自己上一轮说了什么，每轮都是"重新开庭"（反复横跳、重复犯错）。
// 返回 { ok, data?, raw?, error? } —— data 为归一化后的注册表对象（或 validate 自定义结构）。
export async function runAgent({
  name,
  user,
  settings,
  registryKind = null,
  validate = null,
  maxTokens = 8192,
  signal = null,
  images = null,
  repairAttempts = 2,
  log = null,
  history = [],
}) {
  const system = await loadAgentSystem(name);
  if (registryKind && !isRegistryKind(registryKind)) {
    return { ok: false, error: `未知注册表类型：${registryKind}` };
  }
  let lastError = "";
  // 打回重做**必须带原始上下文**（用户 2026-09-15 定稿）：每次"输出不合格 → 重试"都把**上一版输出**
  // 连同失败原因带进对话历史，并明确要求"只改被点出的问题、其余逐字保留"。
  // 为什么：此前重试只拼一句"上次输出无效（原因）"重发，模型看不到自己上一版到底写了什么 ——
  // 每轮都是从零抽卡，没问题的条目也跟着全变（用户原话：「不合格的那版提示词如果不带，
  // 那不是每次都要抽卡了？他起码要知道怎么改吧，没有问题的地方保留啊……不然还叫什么 agent」）。
  // 实现上就是多轮消息：第 1 轮 [素材]；第 2 轮 [素材][上一版输出] + [质检意见]；第 3 轮再追加一轮。
  // 素材只在第一轮出现一次，不会随重试次数翻倍（token 增量只是"上一版输出"本身）。
  const dialog = Array.isArray(history) ? [...history] : [];
  let turnUser = user;
  for (let attempt = 1; attempt <= repairAttempts + 1; attempt += 1) {
    if (signal?.aborted) return { ok: false, aborted: true, error: "已取消" };
    let parsed = null;
    try {
      parsed = await chatJson({
        system,
        user: turnUser,
        settings,
        maxTokens,
        images,
        signal,
        history: dialog,
      });
      if (parsed?.demo) return { ok: true, data: registryKind ? normalizeRegistry(registryKind, {}) : {}, demo: true, attempts: attempt };
      if (!parsed || typeof parsed !== "object") {
        lastError = "模型未返回可解析 JSON";
      } else {
        const data = registryKind ? normalizeRegistry(registryKind, parsed) : parsed;
        const check = typeof validate === "function" ? validate(data) : null;
        if (check && check.ok === false) {
          lastError = check.error || "输出未通过校验";
        } else {
          // raw＝模型原始输出（未归一化）。归一化会丢掉"不是注册表字段"的临时字段
          // （例如定点返工时用来定位场次的 index），调用方需要它才能做定点合并。
          return { ok: true, data, raw: parsed, attempts: attempt };
        }
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }
    if (typeof log === "function") log(`${name} 第${attempt}次输出不可用：${lastError}`);
    // 瞬时错误退避：3s → 6s（共 2 次等待），给服务端卸载/加载留窗口
    if (attempt <= repairAttempts && TRANSIENT_ERROR_RE.test(lastError)) {
      const waitMs = 3000 * attempt;
      if (typeof log === "function") log(`${name} 服务端瞬时不可用，退避 ${Math.round(waitMs / 1000)}s 后重试`);
      if (signal?.aborted) return { ok: false, aborted: true, error: "已取消" };
      await sleep(waitMs);
      // 服务端抖动不是"输出不合格"：保持同一请求原样重试，不追加历史、也不改措辞
      //（此时模型压根没产出可参照的上一版，追加历史只会把同一份素材再发一遍）
      continue;
    }
    // 把本轮请求与"上一版输出"记进历史，下一轮只喂质检意见 —— 这样模型是在自己上一版的基础上改，
    // 而不是重新开庭。解析不出 JSON 时没有"上一版"可带（如实说明，让它重出）。
    dialog.push({ role: "user", content: turnUser });
    if (parsed && typeof parsed === "object") {
      dialog.push({ role: "assistant", content: JSON.stringify(parsed) });
    }
    turnUser = parsed && typeof parsed === "object"
      ? `质检意见：${lastError}。请**只改被点出的问题**，其余内容（条目、字段、措辞、结构、顺序）与上一版逐字保持一致，不要重写没问题的部分；按规定的 JSON 格式**全量**重新输出完整结果（不是只输出改动的那几条）。`
      : `上次输出无法解析（${lastError}，没有可参照的上一版）。请严格按规定的 JSON 格式重新输出完整结果，不要输出任何额外内容。若报的是"条数不足/缺少某几条"，必须把清单里欠的条目全部补齐，**不得合并或跳过**。`;
  }
  return { ok: false, error: lastError || "Agent 输出不可用" };
}

// 把注册表渲染成 user 尾部素材块（动态内容永远在 user，不进 system）
export function registryBlock(title, data) {
  return `【${title}】\n${JSON.stringify(data ?? {}, null, 1)}`;
}
