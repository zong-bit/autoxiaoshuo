import { useEffect, useRef, useState } from "react";
import {
  Layers,
  Play,
  Clock3,
  Copy,
  Check,
  WandSparkles,
  ChevronDown,
  ShieldCheck,
  RefreshCw,
  ScanSearch,
  Plus,
  Film,
  BadgeCheck,
  ListOrdered,
  Video as VideoIcon,
  Users,
  MessageSquare,
  Image as ImageIcon,
  PenLine,
  Trash2,
  Clapperboard,
  StopCircle,
  Loader2,
} from "lucide-react";
import { assetAvailable } from "../lib/assets.js";
import CameraPreviewModal from "./CameraPreviewModal.jsx";

const MODE_CLASS = {
  文戏: "mode-drama",
  武戏: "mode-action",
  九宫格: "mode-grid",
};

const PROMPT_TYPE_LABEL = {
  scene: "场景",
  character: "角色",
  prop: "道具",
  grid: "九宫格",
  other: "其他",
};

const REF_KIND_LABELS = {
  character: "角色",
  scene: "场景",
  prop: "道具",
  grid: "九宫格",
  startFrame: "起始帧",
  lastFrame: "尾帧/连续性",
  other: "其他",
};

function extractDialogue(text) {
  const value = String(text || "");
  const found = [];
  const patterns = [
    /<d>\s*([^<]{1,200}?)\s*<\/d>/g,
    /[“「]([^”」]{1,200})[”」]/g,
    /(?:说|道|问|回答|开口|回应|台词)[：:]\s*(.{2,160})/g,
  ];
  for (const pattern of patterns) {
    for (const match of value.matchAll(pattern)) {
      const line = String(match[1] || match[0] || "").trim();
      if (
        line &&
        !/^(导演指令|导演笔记|导演说明|表演|动作|台词|画面|机位|镜头|旁白|场景|时间|灯光|音乐|音效|[ABCD]机切)/.test(line) &&
        !found.includes(line)
      ) {
        found.push(line);
      }
    }
  }
  return found.slice(0, 40);
}

const DIALOGUE_MODES = [
  { value: "speech", label: "对白" },
  { value: "inner", label: "心声" },
  { value: "off", label: "画外音" },
];

function dialogueItemsFor(segment) {
  if (Array.isArray(segment?.dialogueDetails) && segment.dialogueDetails.length) {
    return segment.dialogueDetails
      .filter((item) => item && String(item.text || "").trim())
      .map((item) => ({
        text: String(item.text).trim(),
        speaker: String(item.speaker || "").trim(),
        voiceover: item.voiceover === true,
        mode:
          item.mode === "inner" || item.mode === "off" || item.mode === "speech"
            ? item.mode
            : item.voiceover === true
              ? "off"
              : "speech",
      }));
  }
  return (segment?.dialogueLines || [])
    .filter(Boolean)
    .map((line) => {
      const inner = line.startsWith("（心声）");
      const vo = inner || line.startsWith("（画外音）");
      return {
        text: line.replace(/^（画外音）|^（心声）/, "").trim(),
        speaker: "",
        voiceover: vo,
        mode: inner ? "inner" : vo ? "off" : "speech",
      };
    });
}

function DialogueEditor({ segment, onSave, onCancel, onReset }) {
  const [rows, setRows] = useState(() =>
    dialogueItemsFor(segment).map((item) => ({ ...item })),
  );

  const updateRow = (rowIndex, patch) =>
    setRows((prev) => prev.map((row, idx) => (idx === rowIndex ? { ...row, ...patch } : row)));

  return (
    <div className="dialogue-editor">
      {rows.map((row, rowIndex) => (
        <div className="dialogue-editor-row" key={rowIndex}>
          <input
            className="text-input compact dialogue-speaker-input"
            placeholder="说话人（留空＝待定）"
            value={row.speaker}
            onChange={(event) => updateRow(rowIndex, { speaker: event.target.value })}
          />
          <input
            className="text-input compact dialogue-text-input"
            placeholder="台词内容"
            value={row.text}
            onChange={(event) => updateRow(rowIndex, { text: event.target.value })}
          />
          <select
            className="dialogue-mode-select"
            value={row.mode || (row.voiceover ? "off" : "speech")}
            title="对白＝画面内开口说（有口型）；心声＝心理活动（人物在画内但闭口）；画外音＝说话者不在画面内/无实体"
            onChange={(event) => {
              const mode = event.target.value;
              updateRow(rowIndex, { mode, voiceover: mode !== "speech" });
            }}
          >
            {DIALOGUE_MODES.map((mode) => (
              <option key={mode.value} value={mode.value}>
                {mode.label}
              </option>
            ))}
          </select>
          <button
            className="icon-button"
            title="删除这行（不是台词的比喻/短信内容等请直接删除）"
            onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== rowIndex))}
          >
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      {rows.length === 0 && (
        <div className="empty-state small">没有台词行——保存后本段按“无台词”处理</div>
      )}
      <div className="dialogue-editor-actions">
        <button
          className="secondary-button compact-action"
          onClick={() =>
            setRows((prev) => [
              ...prev,
              { text: "", speaker: "", mode: "speech", voiceover: false },
            ])
          }
        >
          <Plus size={13} />
          添加台词
        </button>
        <button className="primary-button compact-action" onClick={() => onSave(rows)}>
          保存校准
        </button>
        <button className="secondary-button compact-action" onClick={onCancel}>
          取消
        </button>
        {segment.dialogueManual === true && (
          <button
            className="secondary-button compact-action"
            title="放弃人工校准，任务运行时由模型重新自动识别"
            onClick={onReset}
          >
            恢复自动识别
          </button>
        )}
      </div>
      <p className="section-note">
        校准规则：识别错的字词直接改正文字；说话人填角色名（如“宗馨薇”），填了才会注入“台词归属约束”控制口型。分类含义：对白＝画面内开口说（有口型）；心声＝心理活动（人物在画内但闭口，如“心里想”）；画外音＝说话者不在画面内或无实体（电话/广播/神秘声音）。比喻、短信内容、招牌文字等不是台词的行请直接删除。
      </p>
    </div>
  );
}

function SegmentTextEditor({ segment, onSave, onCancel }) {
  const [draft, setDraft] = useState(() => ({
    storyText: String(segment?.storyText || ""),
    expandedText: String(segment?.expandedText || ""),
  }));

  return (
    <div className="segment-text-editor">
      <label className="field-label">分段原文（storyText）</label>
      <textarea
        className="text-area compact"
        rows={4}
        value={draft.storyText}
        placeholder="本段剧本原文，重新生成提示词时作为「片段原文」输入"
        onChange={(event) => setDraft((prev) => ({ ...prev, storyText: event.target.value }))}
      />
      <label className="field-label">扩写正文（expandedText）</label>
      <textarea
        className="text-area compact"
        rows={5}
        value={draft.expandedText}
        placeholder="时长检测/导演细化产出的扩写正文，LLM 生成提示词时优先作为拍摄依据；没有可留空"
        onChange={(event) =>
          setDraft((prev) => ({ ...prev, expandedText: event.target.value }))
        }
      />
      <div className="dialogue-editor-actions">
        <button
          className="primary-button compact-action"
          onClick={() => {
            onSave({
              storyText: draft.storyText,
              expandedText: draft.expandedText,
            });
            onCancel();
          }}
        >
          保存原文
        </button>
        <button className="secondary-button compact-action" onClick={onCancel}>
          取消
        </button>
      </div>
      <p className="section-note">
        修改后点「保存原文」写入分段数据并持久化；再点「重新生成提示词」按新原文抽卡。保存原文不会自动重跑时长检测/导演细化，需要时请用面板顶部的「时长检测全部」「重新导演细化」。
      </p>
    </div>
  );
}

function StoryboardBar({ listRef }) {
  const trackRef = useRef(null);
  const dragging = useRef(false);
  const [state, setState] = useState({ ratio: 0, overflow: 0, thumbPct: 100 });

  useEffect(() => {
    const el = listRef.current;
    if (!el) return undefined;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      const thumbPct = el.scrollWidth > 0 ? (el.clientWidth / el.scrollWidth) * 100 : 100;
      setState({
        ratio: max > 0 ? Math.min(1, Math.max(0, el.scrollLeft / max)) : 0,
        overflow: max,
        thumbPct: Math.min(100, Math.max(8, thumbPct)),
      });
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [listRef]);

  const seek = (clientX) => {
    const el = listRef.current;
    const track = trackRef.current;
    if (!el || !track) return;
    const rect = track.getBoundingClientRect();
    const usable = Math.max(1, rect.width * (1 - state.thumbPct / 100));
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - (rect.width * state.thumbPct) / 200) / usable));
    const max = el.scrollWidth - el.clientWidth;
    // 拖动时直接赋值 scrollLeft（瞬时）：列表的 scroll-behavior:smooth 会与快速 seek 打架导致卡顿
    el.scrollLeft = ratio * max;
  };

  if (state.overflow <= 1) return null;

  return (
    <div
      ref={trackRef}
      className="storyboard-bar"
      title="拖动浏览分段时间线"
      onWheel={(event) => {
        const el = listRef.current;
        if (el) el.scrollLeft += event.deltaY + event.deltaX;
      }}
      onPointerDown={(event) => {
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        seek(event.clientX);
      }}
      onPointerMove={(event) => {
        if (dragging.current) seek(event.clientX);
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
    >
      <span
        className="storyboard-thumb"
        style={{
          width: `${state.thumbPct}%`,
          left: `${state.ratio * (100 - state.thumbPct)}%`,
        }}
      />
    </div>
  );
}

export default function SegmentsPanel({
  segments,
  images = [],
  selectedIndex,
  results = [],
  onRunFrom,
  onRunSingle,
  generating,
  currentSegmentIndex,
  onExpandAll,
  expanding,
  onStopExpanding,
  onReenrich,
  reenriching,
  onLogicCheck,
  logicChecking,
  onStopLogicCheck,
  onRepairFailed,
  onRepairSegment,
  onClearStatuses,
  onReorderTimeline,
  failedCount,
  onSelfCheck,
  selfChecking,
  onAddCamera,
  onToggleCameraExempt,
  onGenerateImage,
  onGenerateMissing,
  generatingMissing,
  onSplitSegment,
  imageJobType,
  onUpdateDialogue,
  onUpdateSegmentText,
  onRegeneratePrompt,
  segmentPrompts = {},
  regeneratingIndex = null,
  onReattribute,
  reattributing,
  onOpenPreview,
  jobId,
  onPlaySegment,
  onStartCardResize,
}) {
  const [copiedIndex, setCopiedIndex] = useState(null);
  const [cameraEditorIndex, setCameraEditorIndex] = useState(null);
  const [cameraDraft, setCameraDraft] = useState({});
  const [expandedDialogue, setExpandedDialogue] = useState({});
  const [textEditorIndex, setTextEditorIndex] = useState(null);
  const [dialogueEditorKey, setDialogueEditorKey] = useState(null);
  const [previewIndex, setPreviewIndex] = useState(null);
  const listRef = useRef(null);
  const wasListEmpty = useRef(true);
  useEffect(() => {
    if (segments.length > 0 && wasListEmpty.current) {
      wasListEmpty.current = false;
      requestAnimationFrame(() => {
        listRef.current?.querySelectorAll("details.segment-accordion").forEach((el) => {
          el.open = true;
        });
      });
    } else if (segments.length === 0) {
      wasListEmpty.current = true;
    }
  }, [segments.length]);
  const missingAssets = segments
    .flatMap((segment) =>
      (segment.imagePrompts || [])
        .filter((item) => item.needsGeneration === true && (item.type === "character" || item.type === "scene"))
        .map((item) => ({ ...item, segmentTitle: segment.title || "" })),
    )
    .filter((item) => !assetAvailable(item, images))
    .filter(
      (item, index, all) =>
        all.findIndex((other) => other.type === item.type && other.name === item.name) === index,
    );

  const copyPrompt = async (text, index) => {
    await navigator.clipboard.writeText(text);
    setCopiedIndex(index);
    setTimeout(() => setCopiedIndex(null), 1200);
  };

  const segmentVideo = (index) => {
    const matches = results.filter((item) => item.segmentIndex === index + 1 && item.videoUrl);
    return matches.length ? matches[matches.length - 1] : null;
  };

  const copyAllPrompts = async (segment) => {
    const text = segment.imagePrompts
      .map((item, index) => `【${PROMPT_TYPE_LABEL[item.type] || item.type}】${item.name}\n${item.prompt}`)
      .join("\n\n");
    await copyPrompt(text, "all");
  };

  const openCameraEditor = (index, segment) => {
    setCameraDraft({
      camera: "",
      startTime: segment.startTime || "00:00",
      endTime: segment.endTime || "",
      cameraDesc: "",
      action: "",
      dialogue: "",
      performance: "",
    });
    setCameraEditorIndex(index);
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title">
          <Layers size={17} />
          <h2>剧情分段</h2>
        </div>
        <div className="head-actions">
          <button
            className="secondary-button"
            disabled={!segments.length || reattributing || reenriching}
            title="用大模型重新校验所有段的台词说话人/心声/画外音（人工校准过的段不会动）。有任务时校验任务数据，无任务时直接校验当前剧本分段"
            onClick={onReattribute}
          >
            <MessageSquare size={14} />
            {reattributing ? "校验台词中…" : "重新校验台词"}
          </button>
          <button
            className="secondary-button self-check-button"
            disabled={
              !segments.length ||
              expanding ||
              reenriching ||
              logicChecking ||
              selfChecking
            }
            onClick={onSelfCheck}
          >
            <ScanSearch size={14} />
            {selfChecking ? "自检中…" : "一键自检"}
          </button>
          {missingAssets.length > 0 && (
            <button
              className="secondary-button"
              disabled={
                generating ||
                generatingMissing ||
                Boolean(imageJobType) ||
                reenriching ||
                selfChecking
              }
              onClick={onGenerateMissing}
            >
              <WandSparkles size={14} />
              {generatingMissing ? "生成中…" : `生成缺失角色/场景（${missingAssets.length}）`}
            </button>
          )}
          <button
            className="secondary-button"
            disabled={
              !segments.length ||
              expanding ||
              reenriching ||
              logicChecking ||
              selfChecking
            }
            onClick={onExpandAll}
          >
            <WandSparkles size={14} />
            {expanding ? "检测中…" : "时长检测全部"}
          </button>
          <button
            className="secondary-button"
            disabled={
              !segments.length ||
              expanding ||
              reenriching ||
              logicChecking ||
              selfChecking
            }
            onClick={onReenrich}
            title="按顺序重新生成导演细化信息，并继承上一段尾帧状态"
          >
            <RefreshCw size={14} />
            {reenriching ? "重新导演细化中…" : "重新导演细化"}
          </button>
          <button
            className="secondary-button"
            disabled={
              !segments.length ||
              expanding ||
              reenriching ||
              logicChecking ||
              selfChecking
            }
            onClick={onLogicCheck}
          >
            <ShieldCheck size={14} />
            {logicChecking ? "逻辑/机位检测中…" : "逻辑/机位检测"}
          </button>
          <button
            className="secondary-button"
            disabled={!segments.length || expanding || reenriching || logicChecking || selfChecking}
            onClick={onClearStatuses}
            title="清除所有逻辑/机位未通过标记"
          >
            <BadgeCheck size={14} />
            清除标记
          </button>
          <button
            className="secondary-button"
            disabled={!segments.length || expanding || reenriching || logicChecking || selfChecking}
            onClick={onReorderTimeline}
            title="按当前分段顺序重新生成连续时间轴"
          >
            <ListOrdered size={14} />
            重排时间轴
          </button>
          <button
            className="secondary-button"
            disabled={
              !failedCount ||
              expanding ||
              reenriching ||
              logicChecking ||
              selfChecking
            }
            onClick={onRepairFailed}
          >
            <RefreshCw size={14} />
            逐段修复（{failedCount}）
          </button>
          <span className="count-badge">{segments.length} 段</span>
        </div>
      </div>

      <div className="panel-body">
        {(expanding || reenriching || logicChecking || selfChecking) && (
          <div className="busy-row">
            <div className="indeterminate-progress">
              <div />
            </div>
            {expanding && (
              <button className="danger-button stop-mini" onClick={onStopExpanding}>
                <StopCircle size={13} />
                停止检测
              </button>
            )}
            {logicChecking && (
              <button className="danger-button stop-mini" onClick={onStopLogicCheck}>
                <StopCircle size={13} />
                停止检测
              </button>
            )}
          </div>
        )}
        {segments.length === 0 ? (
          <div className="empty-state tall">
            点击“首次自动分段”后，这里会按目标时长把整段剧情切成可连续生成的片段。
          </div>
        ) : (
          <>
            <StoryboardBar listRef={listRef} />
            <div className="segment-list" ref={listRef}>
            {segments.map((segment, index) => {
              const isCurrent = index === currentSegmentIndex && generating;
              const isSelected = index === selectedIndex;
              const logicFailed =
                segment.logicCheck && segment.logicCheck.passed === false;
              const cameraFailed =
                segment.cameraCheck && segment.cameraCheck.passed === false;
              const hasOriginalFixes =
                Array.isArray(segment.logicCheck?.originalFixes) &&
                segment.logicCheck.originalFixes.length > 0;
              const fitOk = segment.fitCheck?.fits === true;
              const fitPending = !segment.fitCheck;
              const refIds = [
                ...new Set([
                  ...(segment.imageIds || []),
                  ...Object.keys(segment.imageUsage || {}),
                ]),
              ];
              const refImages = refIds
                .map((id) => images.find((image) => image.id === id))
                .filter(Boolean);
              const videoResult = segmentVideo(index);
              const isPending = index === currentSegmentIndex && generating;
              return (
                <details
                  className={`segment-accordion ${isCurrent ? "is-current" : ""} ${
                    logicFailed ? "logic-failed" : ""
                  } ${cameraFailed ? "camera-failed" : ""}`}
                  key={segment.id || index}
                >
                  <summary className="segment-row segment-summary-row">
                    <span className="segment-index">{index + 1}</span>
                    <span className="segment-main">
                      <span className="segment-title-row">
                        <strong>{segment.title || `片段 ${index + 1}`}</strong>
                        <span className={`mode-badge ${MODE_CLASS[segment.mode] || "mode-drama"}`}>
                          {segment.mode || "文戏"}
                        </span>
                        {segment.newScene === true && (
                          <span
                            className="scene-boundary-chip"
                            title="场景切换点：本段开启新场景，可分配到其他渲染节点与上一场景并发生成"
                          >
                            新场景
                          </span>
                        )}
                        {segment.contentType && <span className="camera-chip">{segment.contentType}</span>}
                        {segment.dialogueLines?.length > 0 && (
                          <span className="camera-chip">台词 {segment.dialogueLines.length}</span>
                        )}
                        {segment.shots?.length > 0 && (
                          <span className="camera-chip">机位 {segment.shots.length}</span>
                        )}
                        <span className={`fit-status-chip ${fitOk ? "ok" : fitPending ? "pending" : "bad"}`}>
                          {fitPending ? "时长待检" : fitOk ? "时长通过" : "时长未通过"}
                        </span>
                        {logicFailed && (
                          <span
                            className="logic-failed-badge"
                            title={segment.logicCheck?.issues || "逻辑/机位检测未通过"}
                          >
                            逻辑/机位未通过
                          </span>
                        )}
                        {hasOriginalFixes && (
                          <span
                            className="original-pending-badge"
                            title="检测到原文冲突，需要你确认修改"
                          >
                            原文待确认
                          </span>
                        )}
                        {cameraFailed && (
                          <span
                            className="camera-failed-badge"
                            title={segment.cameraCheck?.issues || "机位检测未通过"}
                          >
                            机位未通过
                          </span>
                        )}
                        {isCurrent && <span className="current-pulse" />}
                      </span>
                      <span className="segment-meta">
                        第 {segment.startUnit}—{segment.endUnit} 句 · {segment.durationSeconds || 10} 秒
                        {segment.scene ? ` · ${segment.scene}` : ""}
                        {segment.sceneDurationSeconds ? ` · 预计 ${segment.sceneDurationSeconds} 秒` : ""}
                        {segment.startTime ? ` · ${segment.startTime}—${segment.endTime || ""}` : ""}
                        {segment.timeSkip?.durationText ? ` · 时间跳跃 ${segment.timeSkip.durationText}` : ""}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={`segment-play-key ${videoResult ? "has-video" : "is-disabled"}`}
                      title={
                        videoResult
                          ? "在大播放窗播放本段"
                          : isPending
                            ? "正在生成…"
                            : "本段尚未生成视频"
                      }
                      disabled={!videoResult}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (!videoResult) return;
                        onPlaySegment?.({
                          videoUrl: videoResult.videoUrl,
                          segmentIndex: videoResult.segmentIndex,
                          title: segment.title || `片段 ${index + 1}`,
                        });
                      }}
                    >
                      {isPending ? <Loader2 size={16} className="spin" /> : <Play size={16} />}
                    </button>
                    <ChevronDown className="segment-chevron" size={15} />
                    <span
                      className="segment-card-resize"
                      title="拖动调整所有分段卡统一宽度"
                      onMouseDown={(event) => onStartCardResize?.(event)}
                    />
                  </summary>

                  <div className="segment-detail">
                    {logicFailed && (
                      <div className="logic-issue-box">
                        <strong>逻辑/机位未通过</strong>
                        <span>{segment.logicCheck?.issues || "未通过逻辑/机位检测"}</span>
                        <button
                          className="secondary-button compact-action"
                          disabled={generating || logicChecking}
                          onClick={() => onRepairSegment(index)}
                        >
                          <RefreshCw size={13} />
                          重新修复本段
                        </button>
                      </div>
                    )}
                    {cameraFailed && (
                      <div className="camera-issue-box">
                        <strong>机位未通过（旧数据）</strong>
                        <span>{segment.cameraCheck?.issues || "未通过机位检测"}</span>
                      </div>
                    )}
                    <div className="detail-head">
                      <div>
                        <strong>{segment.title || `片段 ${index + 1}`}</strong>
                        <span className="detail-sub">
                          <Clock3 size={13} />
                          第 {segment.startUnit}—{segment.endUnit} 句 · {segment.durationSeconds || 10} 秒
                          {segment.sceneDurationSeconds ? ` · 场景预计 ${segment.sceneDurationSeconds} 秒` : ""}
                        </span>
                      </div>
                      <button
                        className="secondary-button"
                        disabled={generating}
                        onClick={() => onRunFrom(index)}
                      >
                        <Play size={14} />
                        从此段生成
                      </button>
                      <button
                        className="secondary-button compact-action"
                        disabled={generating}
                        onClick={() => onRunSingle(index)}
                      >
                        单独跑此段
                      </button>
                      <button
                        className="secondary-button compact-action"
                        disabled={generating || regeneratingIndex !== null}
                        title="用当前分段原文/扩写文本重新让 LLM 生成提示词（抽卡），结果展示在本段底部；修改原文后先点「保存原文」再抽卡"
                        onClick={() => onRegeneratePrompt(index)}
                      >
                        <WandSparkles size={13} />
                        {regeneratingIndex === index ? "生成中…" : "重新生成提示词"}
                      </button>
                      <button
                        className="secondary-button compact-action"
                        disabled={generating || segment.shots?.length < 2}
                        onClick={() => onSplitSegment(index, "shots")}
                      >
                        按机位拆分
                      </button>
                      <button
                        className="secondary-button compact-action"
                        disabled={generating}
                        onClick={() => onSplitSegment(index, "extend")}
                      >
                        延长2秒
                      </button>
                      <button
                        className="secondary-button compact-action"
                        disabled={generating}
                        onClick={() => openCameraEditor(index, segment)}
                      >
                        <Plus size={13} />
                        新增机位
                      </button>
                      <button
                        className="secondary-button compact-action"
                        title="3D白膜预演：按机位描述生成相机路径实时预览，可录制为运镜参考视频（需要带布局数据的位置图）"
                        onClick={() => onOpenPreview ? onOpenPreview(index, segment) : setPreviewIndex(index)}
                      >
                        <Clapperboard size={13} />
                        3D预演
                      </button>
                      <button
                        className={`secondary-button compact-action ${
                          segment.manualCameras ? "exempt-active" : ""
                        }`}
                        disabled={generating}
                        onClick={() => onToggleCameraExempt(index)}
                      >
                        {segment.manualCameras ? "机位免检中" : "机位免检"}
                      </button>
                    </div>

                    {cameraEditorIndex === index && (
                      <div className="camera-editor">
                        <input
                          className="text-input compact"
                          placeholder="机位，如 E机"
                          value={cameraDraft.camera || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              camera: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact"
                          placeholder="开始 00:00"
                          value={cameraDraft.startTime || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              startTime: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact"
                          placeholder="结束 00:08"
                          value={cameraDraft.endTime || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              endTime: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact camera-editor-wide"
                          placeholder="机位描述（位置、方向、景别）"
                          value={cameraDraft.cameraDesc || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              cameraDesc: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact camera-editor-wide"
                          placeholder="动作（可选）"
                          value={cameraDraft.action || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              action: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact camera-editor-wide"
                          placeholder="台词（可选）"
                          value={cameraDraft.dialogue || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              dialogue: event.target.value,
                            }))
                          }
                        />
                        <input
                          className="text-input compact camera-editor-wide"
                          placeholder="表演（可选）"
                          value={cameraDraft.performance || ""}
                          onChange={(event) =>
                            setCameraDraft((prev) => ({
                              ...prev,
                              performance: event.target.value,
                            }))
                          }
                        />
                        <div className="camera-editor-actions">
                          <button
                            className="primary-button compact-action"
                            disabled={!cameraDraft.camera?.trim()}
                            onClick={() => {
                              onAddCamera(index, {
                                camera: cameraDraft.camera.trim(),
                                cameraDesc: cameraDraft.cameraDesc || "",
                                startTime: cameraDraft.startTime || "00:00",
                                endTime: cameraDraft.endTime || "",
                                action: cameraDraft.action || "",
                                dialogue: cameraDraft.dialogue || "",
                                performance: cameraDraft.performance || "",
                              });
                              setCameraEditorIndex(null);
                            }}
                          >
                            添加并免检
                          </button>
                          <button
                            className="secondary-button compact-action"
                            onClick={() => setCameraEditorIndex(null)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="segment-detail-grid director-grid">
                      <div className="section-card">
                        <div className="section-card-title">
                          <Film size={14} />
                          <span>片段信息</span>
                        </div>
                        <div className="meta-grid">
                          <span>时长</span>
                          <strong>{segment.durationSeconds || 10} 秒</strong>
                          <span>场景</span>
                          <strong>{segment.scene || "未指定"}</strong>
                          <span>场景预计</span>
                          <strong>{segment.sceneDurationSeconds ? `${segment.sceneDurationSeconds} 秒` : "未提供"}</strong>
                          <span>模式</span>
                          <strong>{segment.mode || "文戏"}</strong>
                          <span>内容类型</span>
                          <strong>{segment.contentType || "动作"}</strong>
                          {segment.timeSkip && (
                            <>
                              <span>时间跳跃</span>
                              <strong>
                                {segment.timeSkip.kind || "fast-forward"}
                                {segment.timeSkip.durationText ? `（${segment.timeSkip.durationText}）` : ""}
                              </strong>
                            </>
                          )}
                        </div>
                        {segment.timeSkip?.note && (
                          <p className="section-note">{segment.timeSkip.note}</p>
                        )}
                      </div>

                      <div className="section-card">
                        <div className="section-card-title">
                          <MessageSquare size={14} />
                          <span>台词</span>
                          <span className="section-count">
                            {segment.dialogueLines?.length || 0}
                          </span>
                          {segment.dialogueManual === true && (
                            <span
                              className="dialogue-manual-chip"
                              title="本段台词已人工校准，任务运行时以校准结果为准"
                            >
                              人工校准
                            </span>
                          )}
                          {segment.dialogueManual !== true && segment.dialogueLLMAttributed === true && (
                            <span
                              className="dialogue-manual-chip"
                              title="本段台词说话人已由大模型结合上下文整体校验"
                            >
                              LLM已归属
                            </span>
                          )}
                          {onUpdateDialogue && dialogueEditorKey !== (segment.id || index) && (
                            <button
                              className="text-button"
                              title="人工校准台词内容、说话人与画外音标记"
                              onClick={() => setDialogueEditorKey(segment.id || index)}
                            >
                              <PenLine size={13} />
                              校准台词
                            </button>
                          )}
                        </div>
                        {dialogueEditorKey === (segment.id || index) ? (
                          <DialogueEditor
                            segment={segment}
                            onSave={(rows) => {
                              onUpdateDialogue(index, rows);
                              setDialogueEditorKey(null);
                            }}
                            onCancel={() => setDialogueEditorKey(null)}
                            onReset={() => {
                              onUpdateDialogue(index, null, {
                                reset: true,
                                fallbackLines: extractDialogue(segment.storyText),
                              });
                              setDialogueEditorKey(null);
                            }}
                          />
                        ) : segment.dialogueLines?.length > 0 ? (
                          <>
                            {(expandedDialogue[segment.id || index]
                              ? dialogueItemsFor(segment)
                              : dialogueItemsFor(segment).slice(0, 2)
                            ).map((item, dialogueIndex) => (
                              <p
                                className={`dialogue-line ${
                                  expandedDialogue[segment.id || index] ? "" : "is-clamped"
                                }`}
                                key={`${item.text}-${dialogueIndex}`}
                              >
                                {item.speaker && (
                                  <span className="dialogue-speaker">{item.speaker}</span>
                                )}
                                {item.mode === "inner" && (
                                  <span className="dialogue-vo-chip dialogue-inner-chip">心声</span>
                                )}
                                {item.mode === "off" && (
                                  <span className="dialogue-vo-chip">画外音</span>
                                )}
                                {item.text}
                              </p>
                            ))}
                            {segment.dialogueLines.length > 2 && (
                              <button
                                className="text-button dialogue-toggle"
                                onClick={() =>
                                  setExpandedDialogue((prev) => ({
                                    ...prev,
                                    [segment.id || index]: !prev[segment.id || index],
                                  }))
                                }
                              >
                                {expandedDialogue[segment.id || index]
                                  ? "收起台词"
                                  : `展开全部台词（${segment.dialogueLines.length}）`}
                              </button>
                            )}
                          </>
                        ) : (
                          <div className="empty-state small">本段无台词</div>
                        )}
                        {dialogueEditorKey !== (segment.id || index) &&
                          !segment.dialogueLines?.length &&
                          extractDialogue(segment.storyText).length > 0 && (
                          <p className="section-note">
                            原文可能包含台词，尚未完成台词识别：{extractDialogue(segment.storyText).slice(0, 3).join(" / ")}
                          </p>
                        )}
                      </div>

                      <div className="section-card wide">
                        <div className="section-card-title">
                          <VideoIcon size={14} />
                          <span>机位时间线</span>
                          <span className="section-count">{segment.shots?.length || 0}</span>
                        </div>
                        {segment.shots?.length > 0 ? (
                          segment.shots.map((shot, shotIndex) => (
                            <div className="shot-preview" key={`${shot.camera}-${shotIndex}`}>
                              <div className="shot-preview-head">
                                <strong>{shot.camera || `机位${shotIndex + 1}`}</strong>
                                <span>{shot.startTime || "00:00"}—{shot.endTime || ""}</span>
                              </div>
                              <p className="shot-preview-desc">{shot.cameraDesc || shot.action || "（未填写画面描述）"}</p>
                              {shot.performance && (
                                <p className="shot-preview-line">
                                  <strong>表演</strong>
                                  {shot.performance}
                                </p>
                              )}
                              {shot.dialogue && (
                                <p className="shot-preview-line shot-dialogue">
                                  <strong>台词</strong>
                                  {shot.dialogue}
                                </p>
                              )}
                              {shot.action && shot.cameraDesc && (
                                <p className="shot-preview-line">
                                  <strong>动作</strong>
                                  {shot.action}
                                </p>
                              )}
                            </div>
                          ))
                        ) : (
                          <div className="empty-state small">
                            {segment.manualCameras ? "机位免检中" : "暂无固定机位时间线"}
                          </div>
                        )}
                        {segment.manualCameras && (
                          <span className="exempt-chip">机位免检</span>
                        )}
                      </div>

                      <div className="section-card wide">
                        <div className="section-card-title">
                          <Users size={14} />
                          <span>人物站位与位移</span>
                        </div>
                        {segment.characterPositions?.length > 0 && (
                          <div className="position-block">
                            <span className="section-label">开始站位</span>
                            {segment.characterPositions.map((item, positionIndex) => (
                              <div className="position-row" key={`${item.name}-${positionIndex}`}>
                                <strong>{item.name}</strong>
                                <span>{item.position}{item.state ? `，${item.state}` : ""}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {segment.endingPositions?.length > 0 && (
                          <div className="position-block">
                            <span className="section-label">结束状态</span>
                            {segment.endingPositions.map((item, positionIndex) => (
                              <div className="position-row" key={`${item.name}-${positionIndex}`}>
                                <strong>{item.name}</strong>
                                <span>{item.position}{item.state ? `，${item.state}` : ""}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {segment.stateChanges?.length > 0 && (
                          <div className="position-block">
                            <span className="section-label">位移 / 姿态变化</span>
                            {segment.stateChanges.map((item, changeIndex) => (
                              <div className="timeline-row" key={`${item.character}-${changeIndex}`}>
                                <strong>{item.character}</strong>
                                <span>{item.from} → {item.to}</span>
                                <span>{item.action || "未写明动作"}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {segment.nextStateSummary && (
                          <div className="position-block">
                            <span className="section-label">传给下一段</span>
                            <div className="next-state-box">{segment.nextStateSummary}</div>
                          </div>
                        )}
                      </div>

                      <div className="section-card">
                        <div className="section-card-title">
                          <WandSparkles size={14} />
                          <span>尾帧预描写</span>
                        </div>
                        {segment.tailFramePrediction ? (
                          <div className="next-state-box">{segment.tailFramePrediction}</div>
                        ) : (
                          <div className="empty-state small">尚未生成尾帧预描写</div>
                        )}
                      </div>

                      <div className="section-card">
                        <div className="section-card-title">
                          <Clock3 size={14} />
                          <span>时长检测</span>
                          <span className={`fit-status-chip ${fitOk ? "ok" : fitPending ? "pending" : "bad"}`}>
                            {fitPending ? "待检测" : fitOk ? "通过" : "未通过"}
                          </span>
                        </div>
                        {segment.fitCheck ? (
                          <div className={`fit-check ${segment.fitCheck.fits ? "ok" : "bad"}`}>
                            <strong>{segment.fitCheck.fits ? "时长适配通过" : "时长适配未通过"}</strong>
                            <span>{segment.fitCheck.reason || ""}</span>
                            {segment.fitCheck.estimatedSeconds ? (
                              <span>预计 {segment.fitCheck.estimatedSeconds} 秒</span>
                            ) : null}
                            {segment.fitCheck.duplicate && (
                              <span className="duplicate-warning">
                                与上一段重复 {segment.fitCheck.duplicateSimilarity}%
                              </span>
                            )}
                          </div>
                        ) : (
                          <div className="empty-state small">点击“时长检测全部”，超时片段会自动拆分。</div>
                        )}
                        {segment.directorNotes && (
                          <div className="director-notes">
                            <span>导演说明</span>
                            <p>{segment.directorNotes}</p>
                          </div>
                        )}
                      </div>

                      {refImages.length > 0 && (
                        <div className="section-card">
                          <div className="section-card-title">
                            <ImageIcon size={14} />
                            <span>本段参考图</span>
                          </div>
                          <div className="segment-ref-names">
                            {refImages.map((image) => (
                              <span
                                className="ref-name-chip"
                                key={image.id}
                                title={segment.imageUsage?.[image.id] || ""}
                              >
                                {image.label || image.originalName || "未命名"}
                                <small>{REF_KIND_LABELS[image.kind] || image.kind || "其他"}</small>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="section-card wide">
                        <div className="section-card-title">
                          <ImageIcon size={14} />
                          <span>生图提示词</span>
                          {segment.imagePrompts?.length > 0 && (
                            <button className="text-button" onClick={() => copyAllPrompts(segment)}>
                              {copiedIndex === "all" ? <Check size={13} /> : <Copy size={13} />}
                              {copiedIndex === "all" ? "已复制" : "复制全部"}
                            </button>
                          )}
                        </div>
                        {segment.imagePrompts?.length > 0 ? (
                          <div className="image-prompt-list">
                            {segment.imagePrompts.map((item, promptIndex) => {
                              const hasAsset = assetAvailable(item, images);
                              const ready = item.needsGeneration === false || hasAsset;
                              return (
                              <div className="image-prompt-card" key={`${item.type}-${item.name}-${promptIndex}`}>
                                <div className="image-prompt-row">
                                  <span className={`prompt-type ${item.type}`}>
                                    {PROMPT_TYPE_LABEL[item.type] || item.type}
                                  </span>
                                  <strong>{item.name}</strong>
                                  <span className={`asset-state ${ready ? "ready" : item.needsGeneration === true ? "missing" : "unknown"}`}>
                                    {ready
                                      ? "已有参考图"
                                      : item.needsGeneration === true
                                        ? "需生成"
                                        : "待判断"}
                                  </span>
                                  <button
                                    className="icon-button"
                                    title="复制提示词"
                                    onClick={() => copyPrompt(item.prompt, promptIndex)}
                                  >
                                    {copiedIndex === promptIndex ? <Check size={13} /> : <Copy size={13} />}
                                  </button>
                                  {(item.type === "character" || item.type === "scene") && (
                                    <button
                                      className="secondary-button compact-action"
                                      disabled={Boolean(imageJobType) || ready || generatingMissing}
                                      title={ready ? "已有对应参考图，不需要重新生成" : ""}
                                      onClick={() =>
                                        onGenerateImage({
                                          type: item.type,
                                          prompt: item.prompt,
                                          name: item.name,
                                          saveToImages: true,
                                          kind: item.type,
                                        })
                                      }
                                    >
                                      <WandSparkles size={13} />
                                      {imageJobType === item.type
                                        ? "生成中…"
                                        : item.type === "character"
                                          ? "生成角色图"
                                          : "生成场景图"}
                                    </button>
                                  )}
                                </div>
                                <p>{item.prompt}</p>
                              </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="empty-state small">本段暂无生图提示词</div>
                        )}
                      </div>

                      <div className="section-card wide">
                        <div className="section-card-title">
                          <PenLine size={14} />
                          <span>片段原文</span>
                          {textEditorIndex !== index && (
                            <button
                              className="text-button"
                              title="编辑本段分段原文与扩写正文，保存后持久化"
                              onClick={() => setTextEditorIndex(index)}
                            >
                              <PenLine size={13} />
                              编辑原文
                            </button>
                          )}
                        </div>
                        {textEditorIndex === index ? (
                          <SegmentTextEditor
                            key={segment.id || index}
                            segment={segment}
                            onSave={(patch) => onUpdateSegmentText(index, patch)}
                            onCancel={() => setTextEditorIndex(null)}
                          />
                        ) : segment.storyText ? (
                          <pre className="expanded-text">{segment.storyText}</pre>
                        ) : (
                          <div className="empty-state small">本段无分段原文</div>
                        )}
                        {textEditorIndex !== index &&
                          segment.expandedText &&
                          segment.expandedText !== segment.storyText && (
                            <>
                              <span className="section-label">扩写正文</span>
                              <pre className="expanded-text">{segment.expandedText}</pre>
                            </>
                          )}
                      </div>

                      {segmentPrompts[index] && (
                        <div className="section-card wide">
                          <div className="section-card-title">
                            <WandSparkles size={14} />
                            <span>提示词抽卡结果</span>
                            <span className="section-count">
                              {segmentPrompts[index].mode || ""}
                              {segmentPrompts[index].time
                                ? ` · ${segmentPrompts[index].time}`
                                : ""}
                            </span>
                            <button
                              className="text-button"
                              onClick={() =>
                                copyPrompt(segmentPrompts[index].prompt, `seg-${index}`)
                              }
                            >
                              {copiedIndex === `seg-${index}` ? (
                                <Check size={13} />
                              ) : (
                                <Copy size={13} />
                              )}
                              {copiedIndex === `seg-${index}` ? "已复制" : "复制"}
                            </button>
                          </div>
                          <pre className="expanded-text prompt-result">
                            {segmentPrompts[index].prompt}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                </details>
              );
            })}
            </div>
          </>
        )}
      </div>
      {previewIndex !== null && segments[previewIndex] && (
        <CameraPreviewModal
          jobId={jobId}
          segment={segments[previewIndex]}
          segmentIndex={previewIndex}
          images={images}
          onClose={() => setPreviewIndex(null)}
        />
      )}
    </section>
  );
}
