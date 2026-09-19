import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { mediaUrl } from "../lib/url.js";

function formatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatFullTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 字符数 → 人类可读：12000 → "12K"，3500 → "3.5K"，800 → "800"
function formatK(value) {
  const v = Number(value) || 0;
  if (v < 1000) return `${Math.round(v)}`;
  const k = v / 1000;
  return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}K`;
}

// 时间分隔标签：今天 / 昨天 / 具体日期
function dayLabel(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const today = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(today) - startOfDay(date)) / 86400000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 按时间把「对话 / 指令 / 求助 / 反馈」合并成一条统一时间线，方便整体查看记录
function buildTimeline({ dialogue, directives, consultations, systemNotes }) {
  const entries = [];
  (dialogue || []).forEach((d, index) => {
    entries.push({ type: "message", at: d.at, day: dayLabel(d.at), data: d, key: `msg-${index}-${d.at || ""}` });
  });
  (directives || []).forEach((d) => {
    entries.push({ type: "directive", at: d.at, day: dayLabel(d.at), data: d, key: `dir-${d.id}` });
  });
  (consultations || []).forEach((c) => {
    entries.push({ type: "consult", at: c.at, day: dayLabel(c.at), data: c, key: `con-${c.id}` });
  });
  (systemNotes || []).forEach((n) => {
    entries.push({ type: "note", at: n.at, day: dayLabel(n.at), data: n, key: `note-${n.id}` });
  });
  return entries.sort((a, b) => {
    const ta = a.at ? new Date(a.at).getTime() : Number.MIN_SAFE_INTEGER;
    const tb = b.at ? new Date(b.at).getTime() : Number.MIN_SAFE_INTEGER;
    return ta - tb;
  });
}

const DECISION_LABEL = {
  relax: "放宽校验",
  promptFix: "修提示词重试",
  adjustLayout: "改布局",
  degrade: "无解停止",
  none: "无动作",
};

const CONSULT_KIND_LABEL = {
  positionDraft: "位置图卡壳",
  validate: "极速验证卡壳",
  chat: "对话",
};

// 以下四个条目组件用 memo 包裹，避免输入框每次敲字都重渲染整条时间线。
const AgentMessageItem = memo(function AgentMessageItem({ item }) {
  return (
    <div className={`agent-msg ${item.role === "user" ? "agent-user" : "agent-bot"}`}>
      <div className="agent-msg-avatar">
        {item.role === "user" ? (
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
            <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-3.3 0-8 1.7-8 5v1h16v-1c0-3.3-4.7-5-8-5Z" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
            <path d="M20 3H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4v3l4-3h8a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Zm-9 11H6v-1.5h5V14Zm7-4H6V8.5h12V10Z" />
          </svg>
        )}
      </div>
      <div className="agent-msg-main">
        <div className="agent-msg-meta">
          <span className="agent-msg-role">{item.role === "user" ? "你" : "总导演"}</span>
          {item.at && <span className="agent-msg-time">{formatTime(item.at)}</span>}
        </div>
        <div className="agent-msg-content">{item.content}</div>
        {item.images?.length > 0 && (
          <div className="agent-msg-images">
            {item.images.map((img, imgIndex) => (
              <img key={imgIndex} src={img} alt="" className="agent-msg-img" />
            ))}
          </div>
        )}
        {item.directives?.length > 0 && (
          <div className="agent-msg-directives">
            {item.directives.map((directive) => (
              <span key={directive.id} className="agent-directive-tag">
                {directive.scope === "segment" ? `[第 ${(directive.segmentIndex ?? 0) + 1} 段] ` : "[全局] "}
                {directive.text}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

const AgentDirectiveItem = memo(function AgentDirectiveItem({ item, onDeactivate }) {
  return (
    <div className={`agent-sys-msg directive${item.active ? "" : " inactive"}`}>
      <div className="agent-sys-avatar">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" />
        </svg>
      </div>
      <div className="agent-sys-main">
        <div className="agent-sys-meta">
          <span className="agent-sys-tag tag-directive">指令</span>
          <span className="agent-sys-scope">
            {item.scope === "segment" ? `第 ${(item.segmentIndex ?? 0) + 1} 段` : "全局"}
          </span>
          <span className={`agent-directive-state ${item.active ? "on" : "off"}`}>
            {item.active ? "生效中" : "已停用"}
          </span>
          {item.at && <span className="agent-sys-time">{formatFullTime(item.at)}</span>}
        </div>
        <div className="agent-sys-body">{item.text}</div>
        {item.active && (
          <div className="agent-sys-actions">
            <button
              className="secondary-button agent-mini-button"
              onClick={() => onDeactivate(item.id)}
            >
              停用
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

const AgentConsultItem = memo(function AgentConsultItem({ item }) {
  return (
    <div className="agent-sys-msg consult">
      <div className="agent-sys-avatar">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-2h2v2Zm0-4h-2c0-2.5 2-2.5 2-4.5a1.5 1.5 0 1 0-3 0H8a3.5 3.5 0 1 1 7 0c0 1.8-1.8 2.4-2 4.5Z" />
        </svg>
      </div>
      <div className="agent-sys-main">
        <div className="agent-sys-meta">
          <span className="agent-sys-tag tag-consult">求助</span>
          <span className="agent-consult-kind">
            {CONSULT_KIND_LABEL[item.kind] || item.kind || "对话"}
          </span>
          <span className="agent-consult-decision">
            {DECISION_LABEL[item.decision?.action] || "无动作"}
          </span>
          {item.at && <span className="agent-sys-time">{formatFullTime(item.at)}</span>}
        </div>
        {item.trigger && <div className="agent-sys-trigger">{item.trigger}</div>}
      </div>
    </div>
  );
});

const AgentNoteItem = memo(function AgentNoteItem({ item, onMarkRead }) {
  return (
    <div className="agent-sys-msg note">
      <div className="agent-sys-avatar">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1 5h2v7h-2V7Zm0 9h2v2h-2v-2Z" />
        </svg>
      </div>
      <div className="agent-sys-main">
        <div className="agent-sys-meta">
          <span className="agent-sys-tag tag-note">反馈</span>
          {item.at && <span className="agent-sys-time">{formatFullTime(item.at)}</span>}
        </div>
        <div className="agent-sys-body">{item.text}</div>
        {!item.read && (
          <div className="agent-sys-actions">
            <button
              className="secondary-button agent-mini-button"
              onClick={() => onMarkRead(item.id)}
            >
              标记已读
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

// 总控 Agent（总导演）面板：任务级长上下文助手。
// 只对话 / 下发作品内容指令（H3 提示词、原文、分段、布局、校验方向）；
// 系统提示词/系统规则问题只出现在「反馈」里，需人工确认，绝不自动生效。
export default function AgentPanel({ jobId, job, onClose }) {
  const [agentState, setAgentState] = useState(null);
  const [configured, setConfigured] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attached, setAttached] = useState([]);
  const [compressing, setCompressing] = useState(false);
  const [compressMsg, setCompressMsg] = useState("");
  const [tab, setTab] = useState("chat");
  const [showAll, setShowAll] = useState(true); // 对话流里是否整合指令/求助/反馈
  const bottomRef = useRef(null);
  const modalRef = useRef(null);
  const resizeStateRef = useRef(null);
  // 面板宽高记忆：拖拽右下角手柄可调，结果存 localStorage
  const [panelSize, setPanelSize] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("agentPanelSize") || "null");
      return saved && Number.isFinite(saved.width) && Number.isFinite(saved.height) ? saved : null;
    } catch {
      return null;
    }
  });

  const [refreshError, setRefreshError] = useState("");
  const refresh = useCallback(async () => {
    try {
      const data = await api.getAgentState(jobId);
      setAgentState(data.agentState);
      setConfigured(Boolean(data.configured));
      setRefreshError("");
    } catch (refreshErr) {
      setRefreshError(refreshErr.message);
    }
  }, [jobId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 面板打开期间自动刷新：5 秒轮询兜底＋任务日志里 agent 事件（求助/压缩/指令）一有增加立即拉取，
  // 否则运行中产生的求助与统计变化在面板里永远看不到（此前只在打开时拉一次快照）。
  useEffect(() => {
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const agentEventCount = useMemo(
    () => ((job?.events || []).filter((event) => event.type === "agent" || event.type === "warning").length),
    [job],
  );
  const lastAgentEventCountRef = useRef(agentEventCount);
  useEffect(() => {
    if (lastAgentEventCountRef.current !== agentEventCount) {
      lastAgentEventCountRef.current = agentEventCount;
      refresh();
    }
  }, [agentEventCount, refresh]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [agentState?.dialogue?.length, busy, tab]);

  const send = async () => {
    const question = text.trim();
    if (!question || busy) return;
    setBusy(true);
    setError("");
    try {
      const data = await api.agentChat(jobId, { text: question, images: attached });
      setAgentState(data.agentState || agentState);
      setText("");
      setAttached([]);
    } catch (sendError) {
      setError(sendError.message);
    } finally {
      setBusy(false);
    }
  };

  const toggleAttach = (url) => {
    setAttached((prev) => (prev.includes(url) ? prev.filter((item) => item !== url) : [...prev, url]));
  };

  const deactivateDirective = useCallback(async (directiveId) => {
    try {
      const data = await api.deactivateAgentDirective(jobId, directiveId);
      setAgentState(data.agentState);
    } catch (deactivateError) {
      setError(deactivateError.message);
    }
  }, [jobId]);

  const compressContext = async () => {
    if (compressing) return;
    setCompressing(true);
    setError("");
    setCompressMsg("");
    try {
      const data = await api.compressAgentContext(jobId);
      setAgentState(data.agentState || agentState);
      if (!data.compressed) setCompressMsg(data.reason || "已是最精简");
    } catch (compressError) {
      setError(compressError.message);
    } finally {
      setCompressing(false);
    }
  };

  const markNoteRead = useCallback(async (noteId) => {
    try {
      const data = await api.markAgentNoteRead(jobId, noteId);
      setAgentState(data.agentState);
    } catch (readError) {
      setError(readError.message);
    }
  }, [jobId]);

  // 右下角手柄拖拽调尺寸：宽 640px~视口，高 420px~视口，松手后记住
  const startResize = (event) => {
    event.preventDefault();
    const el = modalRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    resizeStateRef.current = { x: event.clientX, y: event.clientY, w: rect.width, h: rect.height };
    el.style.maxHeight = "none";
    document.body.style.cursor = "nwse-resize";
    document.body.style.userSelect = "none";
    const onMove = (ev) => {
      const start = resizeStateRef.current;
      if (!start) return;
      const width = Math.min(Math.max(start.w + (ev.clientX - start.x), 640), window.innerWidth - 24);
      const height = Math.min(Math.max(start.h + (ev.clientY - start.y), 420), window.innerHeight - 40);
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
    };
    const onUp = () => {
      resizeStateRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const width = parseFloat(el.style.width) || el.offsetWidth;
      const height = parseFloat(el.style.height) || el.offsetHeight;
      const size = { width, height };
      try {
        localStorage.setItem("agentPanelSize", JSON.stringify(size));
      } catch {
        // 存储失败不影响本次调节
      }
      setPanelSize(size);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  // 标题栏拖拽移动：把常驻窗口挪到不碍事的位置，不影响点主界面其他东西。
  const startMove = (event) => {
    if (event.target.closest("button")) return; // 点关闭/按钮不触发拖拽
    event.preventDefault();
    const el = modalRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = rect.left;
    const startTop = rect.top;
    el.style.right = "auto";
    el.style.left = `${startLeft}px`;
    el.style.top = `${startTop}px`;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "move";
    const onMove = (ev) => {
      const left = Math.min(Math.max(startLeft + (ev.clientX - startX), 8), window.innerWidth - rect.width - 8);
      const top = Math.min(Math.max(startTop + (ev.clientY - startY), 8), window.innerHeight - 48);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    const onUp = () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  const dialogue = agentState?.dialogue || [];
  const directives = agentState?.directives || [];
  const systemNotes = agentState?.systemNotes || [];
  const consultations = agentState?.consultations || [];
  const unreadNotes = systemNotes.filter((note) => !note.read);
  const stats = agentState?.contextStats || null;
  const timeline = useMemo(
    () => buildTimeline({ dialogue, directives, consultations, systemNotes }),
    [dialogue, directives, consultations, systemNotes],
  );

  const budgetPct = stats?.maxContextChars
    ? Math.min(100, Math.round(((stats.totalChars || 0) / stats.maxContextChars) * 100))
    : 0;
  const budgetClass =
    budgetPct >= 100 ? "over" : budgetPct >= 75 ? "warn" : "";

  return (
    <div
      ref={modalRef}
      className="settings-modal agent-panel-modal"
      style={panelSize ? { width: `${panelSize.width}px`, height: `${panelSize.height}px`, maxHeight: "none" } : undefined}
    >
      <div className="settings-modal-head" onMouseDown={startMove}>
        <div className="settings-modal-title">
          <strong>总控 Agent（总导演）</strong>
          <span className={`agent-panel-status ${configured ? "ok" : "off"}`}>
            {configured ? "已配置 · 惰性激活" : "未配置：请在运行设置里填写云端模型地址"}
          </span>
        </div>
        <button className="icon-button" title="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="agent-tabs">
        <button
          type="button"
          className={`agent-tab${tab === "chat" ? " active" : ""}`}
          onClick={() => setTab("chat")}
        >
          对话
          {stats && stats.compressible && <span className="agent-tab-dot" title="可压缩" />}
        </button>
        <button
          type="button"
          className={`agent-tab${tab === "directives" ? " active" : ""}`}
          onClick={() => setTab("directives")}
        >
          指令{directives.length > 0 && <span className="agent-tab-count">{directives.length}</span>}
        </button>
        <button
          type="button"
          className={`agent-tab${tab === "consults" ? " active" : ""}`}
          onClick={() => setTab("consults")}
        >
          求助{consultations.length > 0 && <span className="agent-tab-count">{consultations.length}</span>}
        </button>
        <button
          type="button"
          className={`agent-tab${tab === "notes" ? " active" : ""}`}
          onClick={() => setTab("notes")}
        >
          反馈
          {unreadNotes.length > 0 && <span className="agent-tab-badge">{unreadNotes.length}</span>}
        </button>
      </div>

      <div className="agent-panel-body">
        {tab === "chat" && (
          <div className="agent-chat">
            <div className="agent-chat-head">
              <div className="agent-chat-head-left">
                <div className="agent-block-title">与总导演对话</div>
                <div className="agent-view-toggle">
                  <button
                    type="button"
                    className={showAll ? "active" : ""}
                    onClick={() => setShowAll(true)}
                    title="对话、指令、求助、反馈按时间混排展示"
                  >
                    全部记录
                  </button>
                  <button
                    type="button"
                    className={!showAll ? "active" : ""}
                    onClick={() => setShowAll(false)}
                    title="只看你与总导演的对话"
                  >
                    仅对话
                  </button>
                </div>
              </div>
              {stats && (
                <div className="agent-context-bar">
                  <span className={`agent-context-chip${stats.compressible ? "" : " minimal"}`}>
                    {stats.dialogueRounds > 0
                      ? `原文 ${stats.dialogueRounds} 轮 · 摘要 ${formatK(stats.summaryChars)} 字 · ${formatK(stats.totalChars)}/${formatK(stats.maxContextChars)} 字${stats.imageChars || stats.consultChars ? `（含图 ${formatK((stats.imageChars || 0) + (stats.consultChars || 0))}）` : ""}`
                      : "暂无对话"}
                  </span>
                  {configured && (
                    <button
                      className="secondary-button agent-mini-button"
                      onClick={compressContext}
                      disabled={compressing || !stats.compressible}
                      title={`把更早的对话压进滚动摘要，原文只保留最近 ${stats.keepRawRounds ?? 2} 轮`}
                    >
                      {compressing ? "压缩中…" : "压缩上下文"}
                    </button>
                  )}
                </div>
              )}
            </div>
            {stats && (
              <div className="agent-budget-row">
                <div className={`agent-budget-track ${budgetClass}`}>
                  <div
                    className="agent-budget-fill"
                    style={{ width: `${budgetPct}%` }}
                  />
                </div>
                <span className={`agent-budget-text ${budgetClass}`}>
                  {budgetPct >= 100
                    ? stats.compressible
                      ? "已超最大上下文，自动压缩"
                      : "已超最大上下文，但原文仅剩最近 2 轮（附图当量占大头）——减图或重开对话"
                    : budgetPct >= 75
                      ? `接近上限（${budgetPct}%），将自动压缩`
                      : `上下文占用 ${budgetPct}%`}
                </span>
              </div>
            )}
            {compressMsg && <div className="agent-compress-msg">{compressMsg}</div>}
            {refreshError && <div className="agent-compress-msg">状态刷新失败：{refreshError}</div>}
            {error && tab === "chat" && <div className="agent-error">{error}</div>}
            {agentState?.summary && (
              <div className="agent-summary">
                <span className="agent-summary-label">滚动摘要</span>
                <span className="agent-summary-text">{agentState.summary}</span>
              </div>
            )}
            {(showAll ? timeline.length === 0 : dialogue.length === 0) && (
              <div className="agent-empty">
                {showAll
                  ? "还没有任何记录。你可以直接下达指令（例如「第 3 段改成两人对视的中景收尾」、\n「下一段站位以尾帧为准，容差放宽到 18%」），两个卡壳点（位置图连做多版不过、极速验证反复不过）会自动求助并记录在这里。"
                  : "还没有对话。你可以直接下达指令（例如「第 3 段改成两人对视的中景收尾」、\n「下一段站位以尾帧为准，容差放宽到 18%」）。"}
              </div>
            )}
            {timeline.map((entry, index) => {
              const prevDay = index > 0 ? timeline[index - 1].day : null;
              const item = entry.data;
              if (!showAll && entry.type !== "message") return null;
              return (
                <Fragment key={entry.key}>
                  {entry.day && entry.day !== prevDay && (
                    <div className="agent-msg-divider">
                      <span>{entry.day}</span>
                    </div>
                  )}
                  {entry.type === "message" && <AgentMessageItem item={item} />}
                  {entry.type === "directive" && (
                    <AgentDirectiveItem item={item} onDeactivate={deactivateDirective} />
                  )}
                  {entry.type === "consult" && <AgentConsultItem item={item} />}
                  {entry.type === "note" && <AgentNoteItem item={item} onMarkRead={markNoteRead} />}
                </Fragment>
              );
            })}
            {busy && (
              <div className="agent-busy">
                <span className="agent-typing-dot" />
                <span className="agent-typing-dot" />
                <span className="agent-typing-dot" />
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        )}

        {tab === "directives" && (
          <div className="agent-records">
            <div className="agent-block-title">已下发指令（注入后续生成，可停用）</div>
            {directives.length === 0 && <div className="agent-empty">暂无指令。</div>}
            {directives.map((directive) => (
              <div key={directive.id} className={`agent-directive-item ${directive.active ? "" : "inactive"}`}>
                <span className="agent-directive-scope">
                  {directive.scope === "segment" ? `第 ${(directive.segmentIndex ?? 0) + 1} 段` : "全局"}
                </span>
                <span className="agent-directive-text">{directive.text}</span>
                <span className={`agent-directive-state ${directive.active ? "on" : "off"}`}>
                  {directive.active ? "生效中" : "已停用"}
                </span>
                {directive.active && (
                  <button
                    className="secondary-button agent-mini-button"
                    onClick={() => deactivateDirective(directive.id)}
                  >
                    停用
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {tab === "consults" && (
          <div className="agent-records">
            <div className="agent-block-title">卡壳点求助记录</div>
            {consultations.length === 0 && <div className="agent-empty">暂无求助记录。</div>}
            {consultations.slice().reverse().map((item) => (
              <div key={item.id} className="agent-consult-item">
                <span className="agent-consult-kind">{CONSULT_KIND_LABEL[item.kind] || item.kind || "对话"}</span>
                <span className="agent-consult-decision">{DECISION_LABEL[item.decision?.action] || "无动作"}</span>
                <span className="agent-consult-trigger">{item.trigger || ""}</span>
                {item.at && <span className="agent-consult-time">{formatFullTime(item.at)}</span>}
              </div>
            ))}
          </div>
        )}

        {tab === "notes" && (
          <div className="agent-records">
            <div className="agent-block-title">系统反馈（需你确认，不会自动生效）</div>
            {systemNotes.length === 0 && <div className="agent-empty">暂无系统反馈。</div>}
            {systemNotes.slice().reverse().map((note) => (
              <div key={note.id} className={`agent-note-item${note.read ? " read" : ""}`}>
                <div className="agent-note-main">
                  <span className="agent-note-text">{note.text}</span>
                  <span className="agent-note-time">{formatFullTime(note.at)}</span>
                </div>
                {!note.read && (
                  <button
                    className="secondary-button agent-mini-button"
                    onClick={() => markNoteRead(note.id)}
                  >
                    已读
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {tab === "chat" && (
        <div className="agent-actions">
          {job?.images?.length > 0 && (
            <div className="agent-attach-row">
              <span className="muted">附参考图（可选，最多 4 张）：</span>
              <div className="agent-attach-list">
                {(job.images || [])
                  .filter((image) => image?.url)
                  .slice(0, 12)
                  .map((image) => {
                    const selected = attached.includes(image.url);
                    return (
                      <img
                        key={image.id}
                        src={mediaUrl(image.url)}
                        alt={image.label || ""}
                        title={image.label || ""}
                        className={`agent-attach-img ${selected ? "selected" : ""}`}
                        onClick={() => toggleAttach(image.url)}
                      />
                    );
                  })}
              </div>
            </div>
          )}
          <div className="agent-input-row">
            <textarea
              className="agent-input"
              rows={3}
              placeholder="对总导演说点什么或下达指令…（它只能改作品内容，改不了系统规则）"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <button className="primary-button agent-send-button" onClick={send} disabled={busy || !text.trim()}>
              {busy ? "思考中…" : "发送"}
            </button>
          </div>
        </div>
      )}
      <div
        className="agent-resize-handle"
        title="拖拽调整窗口大小"
        onMouseDown={startResize}
      />
    </div>
  );
}
