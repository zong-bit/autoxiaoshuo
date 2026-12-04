// QQ 官方机器人**网关常驻**（2026-11-08 用户定：「保持在线吧，我总有不在电脑边上的情况」）。
//
// 干什么（只做结构）：
//   · 用一个 WebSocket 长连接挂到 QQ 的网关，让机器人在 QQ 里显示**在线**；
//   · 心跳（op 1）/ 心跳应答（op 11）/ 要求重连（op 7）/ 失效重连（op 9）都按协议处理；
//   · 断线自动重连（指数退避，最长 60s），每次重连重新取 token（token 约 2 小时过期）；
//   · 顺手记下最近一条用户消息的 `msg_id`（交给 notify.js 做**被动回复**，不占主动消息额度）；
//   · **双向**（2026-11-09）：收到**目标对象**发来的消息 → 交给服务端注册的 onUserMessage 回调
//     （见 server.js 的 handleQqUserMessage：落成人工指令 + 对话，并叫醒/续跑总控），再回一句回执。
// 边界：只接受 settings.notify.targetOpenid（群＝group_openid / 私聊＝author.user_openid）发来的消息，
//   其他人发来的**一律忽略**（不让陌生人驱动这台机器）。程序不解析命令，原话交给总控。
import { loadSettings } from "./settings.js";
import { qqAccessToken, rememberPassiveMsg, replyQqText } from "./notify.js";

const INTENTS = 1 << 25;              // GROUP_AND_C2C_EVENT（群聊 @ / 私聊）
const MAX_BACKOFF_MS = 60000;

let started = false;
let ws = null;
let heartbeat = null;
let seq = 0;
let backoff = 3000;
let reconnectTimer = null;
let USER_HANDLER = null;              // server.js 注册：({text, from, msgId, kind}) → {ok, jobId, running, error}
const SEEN = new Map();               // msgId → 时间（网关可能重复投递；只留最近 200 条）
const SEEN_MAX = 200;

function log(...args) {
  console.log("[qq-gateway]", ...args);
}

// 入站消息 → 服务端总控（唯一入口）：鉴权（只认配置的目标对象）→ 去重 → 原话交给回调 → 回执。
async function handleUserMessage(cfg, m, kind) {
  const msgId = String(m?.d?.id || "");
  const from = kind === "group" ? String(m?.d?.group_openid || "") : String(m?.d?.author?.user_openid || "");
  const target = String(cfg.targetOpenid || "").trim();
  if (target && from !== target) {
    log(`忽略非配置对象的消息（${kind} from=${from || "(空)"}）`);
    return;
  }
  if (msgId) {
    if (SEEN.has(msgId)) return;                 // 重复投递：不重复转给总控
    SEEN.set(msgId, Date.now());
    if (SEEN.size > SEEN_MAX) SEEN.delete(SEEN.keys().next().value);
  }
  // 去掉 @机器人 的标记（群聊 @ 时会带 <@!xxxx>），其余原话照转，不解析命令。
  const text = String(m?.d?.content || "").replace(/<@!?[^>]*>/g, "").trim();
  if (!text) return;
  log(`收到${kind === "group" ? "群" : "私聊"}消息：${text.slice(0, 80)}`);
  let result = { ok: false, error: "服务端没有注册 QQ 消息处理器" };
  if (USER_HANDLER) {
    try {
      result = (await USER_HANDLER({ text, from, msgId, kind })) || result;
    } catch (error) {
      result = { ok: false, error: String(error?.message || error) };
    }
  }
  const head = result.ok
    ? `已转给总控${result.jobId ? `（${result.jobId}）` : ""}${result.running === false ? "，已当场续跑" : ""}：`
    : "没送到总控：";
  const tail = result.ok ? text.slice(0, 80) : String(result.error || "未知原因").slice(0, 160);
  await replyQqText(`${head}${tail}`, { jobId: result.jobId || "" }).catch(() => {});
}

async function gatewayUrl(cfg, token) {
  const base = String(cfg.apiBase || "").trim() || "https://api.sgroup.qq.com";
  const res = await fetch(`${base}/gateway`, { headers: { Authorization: `QQBot ${token}` } });
  if (!res.ok) throw new Error(`取网关地址失败：HTTP ${res.status} ${String(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  if (!json?.url) throw new Error("取网关地址失败：响应里没有 url");
  return String(json.url);
}

function scheduleReconnect(cfg, reason) {
  if (!started) return;
  if (reconnectTimer) return;
  const wait = Math.min(MAX_BACKOFF_MS, backoff);
  log(`断开（${reason}），${Math.round(wait / 1000)}s 后重连`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    backoff = Math.min(MAX_BACKOFF_MS, Math.round(backoff * 1.7));
    connect(cfg);
  }, wait);
}

function stopHeartbeat() {
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
}

function connect(cfg) {
  (async () => {
    try {
      const token = await qqAccessToken(cfg);
      const url = await gatewayUrl(cfg, token);
      ws = new WebSocket(url);
      ws.onopen = () => {
        log("WS 已连上，发送 identify");
        ws.send(JSON.stringify({ op: 2, d: { token: `QQBot ${token}`, intents: INTENTS, shard: [0, 1] } }));
      };
      ws.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.s !== undefined && m.s !== null) seq = m.s;
        if (m.op === 10) {
          const iv = Math.max(5000, Number(m.d?.heartbeat_interval) || 30000);
          stopHeartbeat();
          heartbeat = setInterval(() => {
            try { ws.send(JSON.stringify({ op: 1, d: seq || null })); } catch { /* 等 onclose 处理 */ }
          }, iv);
          return;
        }
        if (m.op === 11) return;                       // 心跳应答
        if (m.op === 7) { log("服务端要求重连"); try { ws.close(4000, "reconnect"); } catch {} return; }
        if (m.op === 9) { log("会话失效，重连"); try { ws.close(4001, "invalid session"); } catch {} return; }
        if (m.op !== 0) return;
        if (m.t === "READY") {
          backoff = 3000;
          log("在线：", m.d?.user?.username || m.d?.user?.id || "(unknown)");
          return;
        }
        // 收到用户消息 → 记 msg_id（之后 5 分钟内的通知走被动回复）+ 转给总控（双向）。
        if (m.t === "C2C_MESSAGE_CREATE") {
          rememberPassiveMsg(m.d?.author?.user_openid, m.d?.id);
          void handleUserMessage(cfg, m, "c2c");
        } else if (m.t === "GROUP_AT_MESSAGE_CREATE") {
          rememberPassiveMsg(m.d?.group_openid, m.d?.id);
          void handleUserMessage(cfg, m, "group");
        }
      };
      ws.onerror = () => { /* 由 onclose 统一重连 */ };
      ws.onclose = (e) => {
        stopHeartbeat();
        ws = null;
        scheduleReconnect(cfg, `WS 关闭 ${e?.code ?? ""} ${e?.reason ?? ""}`.trim());
      };
    } catch (error) {
      scheduleReconnect(cfg, String(error?.message || error));
    }
  })();
}

// 进程启动时调一次：没配 / 没开 / 不是 qqbot → 什么都不做（如实返回 skipped，不报错）。
// onUserMessage：入站消息处理器（server.js 注册）；没注册时消息只记 msg_id、不转总控。
export async function startQqGateway({ onUserMessage = null } = {}) {
  if (typeof onUserMessage === "function") USER_HANDLER = onUserMessage;
  if (started) return { ok: true, already: true };
  let cfg = null;
  try { cfg = (await loadSettings())?.notify || null; } catch { cfg = null; }
  if (!cfg || cfg.enabled !== true) return { ok: false, skipped: "通知没开" };
  if ((String(cfg.provider || "qqbot")) !== "qqbot") return { ok: false, skipped: "渠道不是 qqbot" };
  if (!String(cfg.appId || "").trim() || !String(cfg.clientSecret || "").trim()) {
    return { ok: false, skipped: "没配 appId/clientSecret" };
  }
  if (String(cfg.stayOnline) === "false") return { ok: false, skipped: "stayOnline=false" };
  started = true;
  connect(cfg);
  return { ok: true, started: true };
}

export function qqGatewayState() {
  const open = ws && ws.readyState === 1;
  return { started, online: Boolean(open), backoffMs: backoff };
}
