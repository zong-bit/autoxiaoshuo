// 外部通知（2026-11-08 用户定）——把「真的需要人来处理」的事件推到聊天软件，手机上能收到。
//
// 口径（沿用铁律）：
//   · 只推**要人动手**的三种：总控`ask_user`停下问问题、建了待确认卡、任务崩了/停了。
//     总控每轮都 `say` 一段进度，**不推**——不然一天几百条。
//   · 程序只做「拼一条人话 + 发出去 + 如实记结果」；**不判断内容重要不重要**（谁该推由调用方决定）。
//   · 发失败**不影响任务**（catch 住、写一条 `notify` 日志），绝不因为通知发不出去把活停了。
//
// 现在支持的渠道：
//   · `qqbot`：QQ 开放平台的官方机器人（AppID / AppSecret / 目标 openid）。
//     注意：官方机器人对**主动推送**有额度/权限限制（被动回复不受限），具体额度以开放平台后台为准；
//     发不出去时日志里会有原始错误，按它去后台申请权限/额度即可。
//   · `webhook`：任意接收 JSON 的地址（自建中转、飞书/企微群机器人也能用这个口）。
import fs from "node:fs/promises";
import { loadSettings } from "./settings.js";
import { logEvent } from "./log.js";

const TOKEN = { value: "", expiresAt: 0 };
let LAST_SENT_AT = 0;
const DEDUPE = new Map(); // dedupeKey → 上次发送时间
// 最近一次**真正推出去**的任务：QQ 回复要送回来的就是它（见 qqGateway.js 的入站消息处理）。
let LAST_JOB = { id: "", at: 0 };
export function lastNotifiedJob() {
  return LAST_JOB.id;
}

function trim(v) { return String(v || "").trim(); }

async function postJson(url, { headers = {}, body, timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, text, json };
}

// QQ 开放平台：拿 app access token（缓存到过期前 60 秒）。
export async function qqAccessToken(cfg) {
  if (TOKEN.value && Date.now() < TOKEN.expiresAt) return TOKEN.value;
  const r = await postJson("https://bots.qq.com/app/getAppAccessToken", {
    body: { appId: trim(cfg.appId), clientSecret: trim(cfg.clientSecret) },
  });
  const token = trim(r.json?.access_token);
  if (!token) throw new Error(`QQ 取 token 失败（HTTP ${r.status}）：${String(r.text || "").slice(0, 200)}`);
  const ttl = Math.max(60, Number(r.json?.expires_in) || 7200);
  TOKEN.value = token;
  TOKEN.expiresAt = Date.now() + (ttl - 60) * 1000;
  return token;
}

// **被动回复窗口**（2026-11-08）：网关收到用户消息后，5 分钟内带上那条消息的 `msg_id` 回复，
//   走的是"被动消息"（不受主动消息额度限制）。这里只记最近一条，不存历史。
const PASSIVE = new Map(); // openid/group_openid → { msgId, at }
export function rememberPassiveMsg(key, msgId) {
  const k = trim(key);
  const id = trim(msgId);
  if (!k || !id) return;
  PASSIVE.set(k, { msgId: id, at: Date.now() });
}

async function sendQqBot(cfg, content, attachments = []) {
  const token = await qqAccessToken(cfg);
  const targetType = trim(cfg.targetType) || "c2c";
  const openid = trim(cfg.targetOpenid);
  if (!openid) throw new Error("没配 notify.targetOpenid（要发给谁）");
  const base = trim(cfg.apiBase) || "https://api.sgroup.qq.com";
  const url = targetType === "group"
    ? `${base}/v2/groups/${encodeURIComponent(openid)}/messages`
    : `${base}/v2/users/${encodeURIComponent(openid)}/messages`;
  const passive = PASSIVE.get(openid);
  const inWindow = passive && Date.now() - passive.at < 4.5 * 60 * 1000;
  const sendMsg = (body) => postJson(url, {
    headers: { Authorization: `QQBot ${token}` },
    body: { msg_seq: Math.floor(Date.now() / 1000) % 100000, ...(inWindow ? { msg_id: passive.msgId } : {}), ...body },
  });
  const first = await sendMsg({ content, msg_type: 0 });
  if (first.status < 200 || first.status >= 300) {
    throw new Error(`QQ 发送失败（HTTP ${first.status}）：${String(first.text || "").slice(0, 300)}`);
  }
  // **附件**（用户 2026-11-08：确认卡要看图/看片）：先传文件拿 file_info，再发 msg_type=7。
  //   实测（2026-11-08）：multipart 会被判"富媒体文件下载失败"；**JSON + file_data(base64)** 才行。
  const sent = [];
  for (const abs of attachments.slice(0, Math.max(0, Number(cfg.maxAttachments) || 3))) {
    try {
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) { sent.push({ file: abs, skipped: "文件不存在" }); continue; }
      const maxBytes = Math.max(1024 * 1024, Number(cfg.maxAttachmentBytes) || 12 * 1024 * 1024);
      if (st.size > maxBytes) { sent.push({ file: abs, skipped: `太大（${Math.round(st.size / 1048576)}MB > ${Math.round(maxBytes / 1048576)}MB）` }); continue; }
      const fileType = /\.(mp4|mov|webm|mkv)$/i.test(abs) ? 2 : 1;
      const up = await postJson(`${base}/v2/${targetType === "group" ? "groups" : "users"}/${encodeURIComponent(openid)}/files`, {
        headers: { Authorization: `QQBot ${token}` },
        body: { file_type: fileType, file_data: (await fs.readFile(abs)).toString("base64"), srv_send_msg: false },
        timeoutMs: 120000,
      });
      const info = up.json?.file_info || "";
      if (up.status < 200 || up.status >= 300 || !info) {
        sent.push({ file: abs, error: `上传失败 HTTP ${up.status} ${String(up.text || "").slice(0, 160)}` });
        continue;
      }
      const m = await sendMsg({ content: "", msg_type: 7, media: { file_info: info } });
      sent.push({ file: abs, ok: m.status >= 200 && m.status < 300, status: m.status });
    } catch (error) {
      sent.push({ file: abs, error: String(error?.message || error).slice(0, 160) });
    }
  }
  return { ok: true, channel: "qqbot", target: targetType, status: first.status, attachments: sent };
}

async function sendWebhook(cfg, payload) {
  const url = trim(cfg.webhookUrl);
  if (!url) throw new Error("没配 notify.webhookUrl");
  const r = await postJson(url, { body: payload });
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`webhook 发送失败（HTTP ${r.status}）：${String(r.text || "").slice(0, 300)}`);
  }
  return { ok: true, channel: "webhook", status: r.status };
}

// 对外唯一入口：notify(jobId, { kind, title, body, dedupeKey })
//   kind：awaiting-answer / gate / crashed / stopped（只用于日志分类与去重，不影响渠道）
//   dedupeKey：同一条事重复触发时用它去重（默认用 kind+title）
export async function notify(jobId, { kind = "info", title = "", body = "", dedupeKey = "", attachments = [] } = {}) {
  let settings = null;
  try { settings = await loadSettings(); } catch { settings = null; }
  const cfg = settings?.notify;
  if (!cfg || cfg.enabled !== true) return { ok: false, skipped: "未开启通知（settings.notify.enabled）" };
  const events = Array.isArray(cfg.events) && cfg.events.length ? cfg.events : ["awaiting-answer", "gate", "crashed"];
  if (kind !== "test" && !events.includes(kind)) return { ok: false, skipped: `这类事件不推（${kind}）` };

  const key = trim(dedupeKey) || `${kind}:${title}`;
  const minGap = Math.max(0, Number(cfg.dedupeMs) || 120000);
  const last = DEDUPE.get(key) || 0;
  if (last && Date.now() - last < minGap) return { ok: false, skipped: "重复通知，已去重" };
  // 全局最小间隔：一次建好几张卡时不要连发（手机通知会糊成一片）
  const gap = Math.max(0, Number(cfg.minIntervalMs) || 1500);
  if (Date.now() - LAST_SENT_AT < gap) await new Promise((r) => setTimeout(r, gap - (Date.now() - LAST_SENT_AT)));

  const text = [title, body].filter(Boolean).join("\n").slice(0, 900);
  const payload = { kind, title, body, jobId: String(jobId || ""), at: new Date().toISOString() };
  const provider = trim(cfg.provider) || "qqbot";
  try {
    let out;
    if (provider === "qqbot") out = await sendQqBot(cfg, text, Array.isArray(attachments) ? attachments : []);
    else if (provider === "webhook") out = await sendWebhook(cfg, { ...payload, attachments });
    else throw new Error(`不认识的 notify.provider：${provider}`);
    LAST_SENT_AT = Date.now();
    DEDUPE.set(key, Date.now());
    if (String(jobId || "") && !String(jobId).startsWith("notify-")) LAST_JOB = { id: String(jobId), at: Date.now() };
    await logEvent(jobId, { type: "notify", phase: "sent", kind, provider, title, chars: text.length, attachments: (out?.attachments || []).length }).catch(() => {});
    return out;
  } catch (error) {
    const msg = String(error?.message || error);
    await logEvent(jobId, { type: "notify", phase: "fail", kind, provider, title, error: msg.slice(0, 300) }).catch(() => {});
    return { ok: false, error: msg };
  }
}

// **回一句话**（QQ 场景：用户回复后回执"已转给总控"）：
//   走 qqbot 的被动回复窗口（rememberPassiveMsg 记的 msg_id），**不**受 notify.events / 去重限制；
//   发失败只如实返回，不抛给调用方（网关不能因为回执失败就掉线）。
export async function replyQqText(content, { jobId = "" } = {}) {
  const text = String(content || "").trim();
  if (!text) return { ok: false, error: "空回执" };
  let settings = null;
  try { settings = await loadSettings(); } catch { settings = null; }
  const cfg = settings?.notify;
  if (!cfg || cfg.enabled !== true) return { ok: false, skipped: "通知没开" };
  if ((trim(cfg.provider) || "qqbot") !== "qqbot") return { ok: false, skipped: "渠道不是 qqbot" };
  if (!trim(cfg.appId) || !trim(cfg.clientSecret) || !trim(cfg.targetOpenid)) return { ok: false, skipped: "QQ 没配全（appId/clientSecret/targetOpenid）" };
  try {
    const out = await sendQqBot(cfg, text.slice(0, 900), []);
    if (trim(jobId)) await logEvent(jobId, { type: "notify", phase: "sent", kind: "reply", provider: "qqbot", chars: text.length }).catch(() => {});
    return out;
  } catch (error) {
    const msg = String(error?.message || error);
    if (trim(jobId)) await logEvent(jobId, { type: "notify", phase: "fail", kind: "reply", provider: "qqbot", error: msg.slice(0, 300) }).catch(() => {});
    return { ok: false, error: msg };
  }
}

// 测试用：不进任务、直接发一条（配好设置后先跑这个确认能收到）。
export async function notifyTest(message = "这是一条测试通知：桥接已通。") {
  return notify("notify-test", { kind: "test", title: "【测试】", body: message, dedupeKey: `test:${Date.now()}` });
}
