import { useEffect, useRef, useState } from "react";
import {
  Play,
  StopCircle,
  RefreshCw,
  Film,
  Loader2,
  CircleAlert,
  CheckCircle2,
  WandSparkles,
  ChevronDown,
  Clock3,
  Layers,
  Sparkles,
  ChevronUp,
} from "lucide-react";

const EVENT_ICON = {
  status: <CheckCircle2 size={14} />,
  segmenting: <Layers size={14} />,
  segmenting_progress: <Loader2 size={14} />,
  segmented: <Layers size={14} />,
  screenplay: <Layers size={14} />,
  dialogue_attribution: <WandSparkles size={14} />,
  enriching: <WandSparkles size={14} />,
  asset_generating: <WandSparkles size={14} />,
  asset_generated: <CheckCircle2 size={14} />,
  segment_started: <Play size={14} />,
  prompt_ready: <WandSparkles size={14} />,
  expanding: <WandSparkles size={14} />,
  expanding_progress: <Loader2 size={14} />,
  expanded: <CheckCircle2 size={14} />,
  comfy_started: <Film size={14} />,
  comfy_progress: <Loader2 size={14} />,
  segment_completed: <CheckCircle2 size={14} />,
  tail_validation: <CheckCircle2 size={14} />,
  tail_checking: <Loader2 size={14} />,
  tail_prediction_revised: <RefreshCw size={14} />,
  tail_retry: <RefreshCw size={14} />,
  tail_repairing: <Loader2 size={14} />,
  tail_repaired: <CheckCircle2 size={14} />,
  process_checking: <Loader2 size={14} />,
  relation_anchor: <Layers size={14} />,
  chains_planned: <Layers size={14} />,
  auto_backtrack: <RefreshCw size={14} />,
  auto_reroll: <RefreshCw size={14} />,
  warning: <CircleAlert size={14} />,
  error: <CircleAlert size={14} />,
};

// 这些事件代表流水线各阶段正在处理中，用于顶部“当前阶段”提示
const PHASE_EVENT_TYPES = new Set([
  "segmenting_progress",
  "dialogue_attribution",
  "enriching",
  "expanding",
  "expanding_progress",
  "asset_generating",
  "process_checking",
  "tail_checking",
  "tail_repairing",
  "tail_retry",
  "segment_started",
  "comfy_started",
  "comfy_progress",
]);

function relativeTime(iso, now = Date.now()) {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  return new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

// 全局共享秒级时钟：几百条日志各自 setInterval 会在同一秒集中触发几百次 React 更新
// （"顺一会又卡"的周期性抖动源）。改为模块级单例定时器 + 订阅制，且只有显示文本
// 真的变化（相对时间跨档）时才 setState。
const clockSubscribers = new Set();
let clockTimer = 0;
function subscribeClock(fn) {
  clockSubscribers.add(fn);
  if (!clockTimer) clockTimer = setInterval(() => clockSubscribers.forEach((f) => f()), 1000);
  return () => {
    clockSubscribers.delete(fn);
    if (clockSubscribers.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = 0;
    }
  };
}

// 每条日志自己驱动秒级刷新（共享时钟），避免整面板每秒重渲染。
function LogTime({ iso }) {
  const [text, setText] = useState(() => relativeTime(iso));
  useEffect(() => {
    setText(relativeTime(iso));
    return subscribeClock(() => {
      // 输出没变化就不 setState——"5 分钟前"一分钟内 60 次 tick 只渲染 1 次。
      setText((prev) => {
        const next = relativeTime(iso);
        return next === prev ? prev : next;
      });
    });
  }, [iso]);
  return <span className="log-time">{text}</span>;
}

function PromptBox({ icon, title, text, constraintsLength = 0 }) {
  const [showConstraints, setShowConstraints] = useState(false);
  const clamped = Math.max(0, Math.min(Number(constraintsLength) || 0, text.length));
  const constraints = clamped > 0 ? text.slice(0, clamped) : "";
  const body = text.slice(clamped);
  return (
    <div className="prompt-box">
      <div className="box-title">
        {icon}
        <span>
          {title} · {text.length} 字
        </span>
      </div>
      {constraints && (
        <div className="prompt-constraints">
          <button
            type="button"
            className="constraints-toggle"
            onClick={() => setShowConstraints((value) => !value)}
          >
            <ChevronDown size={13} className={showConstraints ? "is-open" : ""} />
            系统注入约束 · {constraints.length} 字（首帧/视线/尾帧/布局硬约束，非创作正文）
          </button>
          {showConstraints && <pre className="constraints-body">{constraints}</pre>}
        </div>
      )}
      <pre>{body}</pre>
    </div>
  );
}

export default function RunPanel({
  job,
  jobId,
  jobs,
  segments,
  story,
  generating,
  engine,
  onEngineChange,
  onStartAll,
  onActionMigrate,
  onCancel,
  onPrompt,
  onHqExport,
  settings,
  hqExporting,
  manualPrompt,
  manualPromptConstraintsLength,
  readOnly = false,
}) {
  const [useLastFrame, setUseLastFrame] = useState(true);
  const [fullAuto, setFullAuto] = useState(
    () => localStorage.getItem("workbench-full-auto") !== "0",
  );
  const [pipeline, setPipeline] = useState(
    () => localStorage.getItem("workbench-pipeline") || "minimal",
  );
  const [actionRefFile, setActionRefFile] = useState(null);
  const [actionRefUploading, setActionRefUploading] = useState(false);
  const [useRefVideo, setUseRefVideo] = useState(() => {
    const saved = localStorage.getItem("workbench-ref-video");
    if (saved === "1" || saved === "0") return saved === "1";
    return Boolean(settings?.generation?.useRefVideo);
  });
  const [startIndex, setStartIndex] = useState(0);
  const [logExpanded, setLogExpanded] = useState(true);
  // 生成流程设置：默认折叠，持久化到 localStorage
  const [optionsExpanded, setOptionsExpanded] = useState(
    () => localStorage.getItem("run-panel-options-expanded") === "1",
  );
  const toggleOptionsExpanded = () => {
    setOptionsExpanded((prev) => {
      const next = !prev;
      localStorage.setItem("run-panel-options-expanded", next ? "1" : "0");
      return next;
    });
  };
  const logListRef = useRef(null);
  const logStickRef = useRef(true);
  const eventsCount = job?.events?.length || 0;

  useEffect(() => {
    const el = logListRef.current;
    if (!el || !logStickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [eventsCount, logExpanded]);

  const onLogScroll = () => {
    const el = logListRef.current;
    if (!el) return;
    logStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const total = job?.segments?.length || segments.length || 1;
  const done = job?.results?.length || 0;
  const progress = job?.progress?.current || done;
  const isRunning = generating || job?.status === "running";
  const running = isRunning;
  const prompt = job?.currentPrompt || job?.results?.at(-1)?.prompt || "";
  // 当前阶段：优先用后端进度详情（分段批/台词归属/导演细化/容量检测/渲染第 X 段…），
  // 缺失时回退到最近一条阶段事件，保证分段阶段不再黑盒
  const phaseDetail = job?.progress?.detail || "";
  const phaseEvent = [...(job?.events || [])]
    .reverse()
    .find((event) => PHASE_EVENT_TYPES.has(event.type));
  const currentPhase = phaseDetail || phaseEvent?.message || "";

  const startAll = () => {
    const selected = Number(startIndex) || 0;
    const previousResult =
      selected > 0
        ? job?.results?.find((result) => result.segmentIndex === selected) ||
          (jobs || [])
            .flatMap((item) => (item.results || []).filter((result) => result.segmentIndex === selected))
            .find(Boolean) ||
          null
        : null;
    onStartAll({
      engine,
      useLastFrame,
      startIndex: selected,
      lastFramePath: previousResult?.lastFramePath || null,
      lastFrameFileUrl: previousResult?.lastFrameUrl || null,
      lastVideoPath: previousResult?.videoPath || null,
      lastVideoFileUrl: previousResult?.videoUrl || null,
      fullAuto,
      pipeline,
      useRefVideo,
      actionRefFile: pipeline === "actionMigrate" ? actionRefFile : null,
    });
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title">
          <Film size={17} />
          <h2>连续生成</h2>
        </div>
        <span className={`job-status ${job?.status || "idle"}`}>{job?.status || "待命"}</span>
      </div>

      <div className="panel-body">
        <div className="engine-switch">
          <button
            className={engine === "comfy" ? "is-active" : ""}
            onClick={() => onEngineChange("comfy")}
            disabled={running}
          >
            真实工作流
          </button>
          <button
            className={engine === "demo" ? "is-active" : ""}
            onClick={() => onEngineChange("demo")}
            disabled={running}
          >
            演示模式
          </button>
        </div>

        <button type="button" className="log-toggle run-options-toggle" onClick={toggleOptionsExpanded}>
          <Layers size={14} />
          <span>生成流程设置</span>
          {optionsExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>

        {optionsExpanded && (
        <div className="run-options">
          <label className="field-label">
            生成流程
            <select
              className="select"
              value={pipeline}
              onChange={(event) => {
                const val = event.target.value;
                setPipeline(val);
                localStorage.setItem("workbench-pipeline", val);
              }}
              disabled={running}
            >
              <option value="minimal">极简流程（推荐）</option>
              <option value="standard">标准流程（含高级检查）</option>
              <option value="actionMigrate">动作迁移（参考原始视频）</option>
            </select>
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={useLastFrame}
              onChange={(event) => setUseLastFrame(event.target.checked)}
              disabled={running}
            />
            <span>保存并回传尾帧（连续性参考）</span>
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={fullAuto}
              onChange={(event) => {
                setFullAuto(event.target.checked);
                localStorage.setItem(
                  "workbench-full-auto",
                  event.target.checked ? "1" : "0",
                );
              }}
              disabled={running}
            />
            <span>
              {pipeline === "standard"
                ? "全自动模式（无限制重试/自动抽卡/回溯）"
                : "全自动模式（自动重试，不回溯）"}
            </span>
          </label>
          <div className="continuation-block">
            <label className="check-row">
              <input
                type="checkbox"
                checked={useRefVideo}
                onChange={(event) => {
                  setUseRefVideo(event.target.checked);
                  localStorage.setItem(
                    "workbench-ref-video",
                    event.target.checked ? "1" : "0",
                  );
                }}
                disabled={running}
              />
              <span>
                <strong>无缝接续（MotionContext 运动上下文）</strong>
              </span>
            </label>
            <div className="continuation-routes">
              <div className={`route${useRefVideo ? " on" : ""}`}>
                <strong>开启</strong>
                <span>
                  上一段成片视频（画面＋声音）注入 MotionContext 节点：结尾约 1 秒锁定为运动上下文，站位、朝向、动作趋势和音轨真实延续，衔接帧自动裁剪
                </span>
              </div>
              <div className={`route${!useRefVideo ? " on" : ""}`}>
                <strong>关闭</strong>
                <span>仅用上一段尾帧图片作本段首帧锚点：静态一帧参考，动作趋势靠模型推断，声音每段重新开始</span>
              </div>
            </div>
            <span className="field-hint">
              接续机制选择开关：决定段与段之间用「视频运动上下文」还是「尾帧图片」衔接。需配合上面的「保存并回传尾帧」使用；只作用于第 2 段起（第 1 段用指定起始帧），与极速验证/正片模式可自由组合
            </span>
          </div>
          {pipeline === "actionMigrate" && (
            <div className="continuation-block action-migrate-block">
              <label className="field-label">
                🎬 原始参考视频
                <span className="field-hint">
                  系统自动按各段时长切割，每段注入运镜/动作参考 + 原始音轨（音频参考在下方单独上传）
                </span>
              </label>
              <input
                type="file"
                accept="video/*"
                onChange={(event) => {
                  const file = event.target.files?.[0] || null;
                  setActionRefFile(file);
                }}
                disabled={running}
              />
              {actionRefFile && (
                <span className="field-hint" style={{ marginTop: 4 }}>
                  已选：{actionRefFile.name}（{(actionRefFile.size / 1024 / 1024).toFixed(1)}MB）
                </span>
              )}
            </div>
          )}
          <label className="field-label">
            起始段
            <select
              className="select"
              value={startIndex}
              onChange={(event) => setStartIndex(Number(event.target.value))}
              disabled={running || !segments.length}
            >
              {segments.length === 0 ? (
                <option value={0}>从第 1 段（自动分段）</option>
              ) : (
                segments.map((segment, index) => (
                  <option key={segment.id || index} value={index}>
                    第 {index + 1} 段：{segment.title || `片段 ${index + 1}`}
                  </option>
                ))
              )}
            </select>
          </label>
        </div>
        )}

        <div className="run-actions">
          {pipeline === "actionMigrate" ? (
            <button
              className="primary-button wide"
              onClick={() =>
                onActionMigrate({
                  engine,
                  actionRefFile,
                  defaultDuration: settings?.generation?.defaultDuration || 10,
                })
              }
              disabled={readOnly || !actionRefFile || running}
              title="独立入口：跳过剧本分段/台词归属/导演细化，直接用原始参考视频按默认时长自动切段，每段注入完整视频片段 + 提取音轨作为动作/运镜/音频参考"
            >
              <Play size={15} />
              🎬 动作迁移生成（自动切段）
            </button>
          ) : (
            <button className="primary-button wide" onClick={startAll} disabled={readOnly || !story.trim() || running}>
              <Play size={15} />
              分段并连续生成
            </button>
          )}
          {pipeline !== "actionMigrate" && (
            <button
              className="secondary-button"
              onClick={startAll}
              disabled={readOnly || !segments.length || running}
            >
              <RefreshCw size={14} />
              从选中段续跑
            </button>
          )}
          {onHqExport && pipeline !== "actionMigrate" && (
            <button
              className="secondary-button hq-export-button"
              onClick={() => onHqExport(job)}
              disabled={readOnly || running || hqExporting || !job?.results?.length}
              title="完全复用本任务已验证的提示词、参考图和音色参考，跳过所有 LLM 环节，用草稿+精修双采样直接重渲高清版本；已通过验证的极速草稿会作为运镜参考传入（跟随机位与运镜，画质按正片渲染）；多台渲染节点会自动并发"
            >
              <Sparkles size={14} />
              {hqExporting ? "高清直出启动中…" : "高清直出（复用提示词）"}
            </button>
          )}
        </div>

        {job && (
          <div className="progress-card">
            <div className="progress-head">
              <span>
                进度 {Math.min(progress, total)} / {total}
              </span>
              <span>{Math.round((Math.min(progress, total) / Math.max(1, total)) * 100)}%</span>
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${(Math.min(progress, total) / Math.max(1, total)) * 100}%` }}
              />
            </div>
            <div className="progress-meta">
              <span>{job.currentSegmentIndex != null ? `当前：第 ${job.currentSegmentIndex + 1} 段` : currentPhase || "准备中"}</span>
              <span>{job.error ? "已中断" : job.status}</span>
            </div>
            {running && currentPhase && (
              <div className="progress-phase">
                <Loader2 size={13} className="spin" />
                <span>{currentPhase}</span>
              </div>
            )}
          </div>
        )}

        {running && (
          <button className="danger-button wide" onClick={onCancel}>
            <StopCircle size={15} />
            停止任务
          </button>
        )}

        {job?.currentRefs?.length > 0 && (
          <div className="ref-audit">
            <div className="box-title">
              <Layers size={14} />
              <span>当前段参考图</span>
            </div>
            <div className="ref-audit-list">
              {job.currentRefs.map((ref, index) => (
                <div className="ref-audit-row" key={`${ref.id || ref.source}-${index}`}>
                  <span className={`ref-audit-kind ${ref.source}`}>
                    {ref.source === "lastFrame" ? "起始帧" : ref.source === "startFrame" ? "起始帧" : "参考图"}
                  </span>
                  <span className="ref-audit-label">{ref.label || "未命名"}</span>
                  {ref.source === "lastFrame" && <span className="ref-audit-note">作为本段起始状态参考</span>}
                </div>
              ))}
            </div>
          </div>
        )}

        {!running && !jobId && (
          <button className="secondary-button wide" onClick={onPrompt} disabled={readOnly || !story.trim()}>
            <WandSparkles size={14} />
            仅生成当前段提示词
          </button>
        )}

        {manualPrompt && !prompt && (
          <PromptBox
            icon={<WandSparkles size={14} />}
            title="手动生成提示词"
            text={manualPrompt}
            constraintsLength={manualPromptConstraintsLength}
          />
        )}

        {prompt && (
          <PromptBox
            icon={<WandSparkles size={14} />}
            title="当前提示词"
            text={prompt}
            constraintsLength={job?.currentPromptConstraintsLength}
          />
        )}

        {job?.events?.length > 0 && (
          <div className="event-log">
            <button className="log-toggle" onClick={() => setLogExpanded((value) => !value)}>
              <Clock3 size={14} />
              <span>运行日志</span>
              <ChevronDown size={14} className={logExpanded ? "is-open" : ""} />
            </button>
            {logExpanded && (
              <div className="log-list" ref={logListRef} onScroll={onLogScroll}>
                {job.events.slice(-40).map((event, index) => (
                  <div className={`log-line ${event.type}`} key={`${event.at}-${index}`}>
                    <span className="log-icon">{EVENT_ICON[event.type] || <Layers size={14} />}</span>
                    <span className="log-message">{event.message}</span>
                    <LogTime iso={event.at} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
