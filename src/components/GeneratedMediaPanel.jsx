import {
  Film,
  Frame,
  Clapperboard,
  FolderDown,
  Maximize2,
  WandSparkles,
  Trash2,
  History,
  Loader2,
  ChevronDown,
} from "lucide-react";
import { mediaUrl } from "../lib/url.js";

const MODE_CLASS = {
  文戏: "mode-drama",
  武戏: "mode-action",
  九宫格: "mode-grid",
};

const RUNNING_JOB_STATUS = new Set(["running", "queued", "segmenting", "generating"]);

function isVideoUrl(url) {
  return /\.(mp4|webm|mov|mkv)$/i.test(url || "");
}

function formatJobDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export default function GeneratedMediaPanel({
  jobs = [],
  currentJobId,
  onToggleCollapse,
  onRepairTailFrame,
  repairingTail,
  onDeleteJob,
  deletingJobIds = [],
  readOnly = false,
}) {
  const items = [];
  for (const job of jobs) {
    for (const result of job.results || []) {
      items.push({ job, result });
    }
  }
  const deletableJobs = (jobs || []).filter((job) => !RUNNING_JOB_STATUS.has(job.status));

  return (
    <section className="panel media-panel">
      <div className="panel-head">
        <button
          className="panel-collapse-btn"
          title="完全收起已生成视频（分段故事板里的视频不受影响，底部会留一个展开按钮）"
          onClick={() => onToggleCollapse?.()}
        >
          <ChevronDown size={16} />
        </button>
        <div className="panel-title">
          <Film size={17} />
          <h2>已生成视频</h2>
        </div>
        <span className="count-badge">{items.length} 段</span>
      </div>
      <div className="panel-body media-body">
        {onDeleteJob && jobs.length > 0 && (
          <details className="job-cleanup">
            <summary>
              <History size={14} />
              历史任务清理（{deletableJobs.length} 个可删）
            </summary>
            <div className="job-cleanup-list">
              {(jobs || []).filter((job) => !RUNNING_JOB_STATUS.has(job.status)).map((job) => {
                const busy = RUNNING_JOB_STATUS.has(job.status);
                const deleting = deletingJobIds.includes(job.id);
                return (
                  <div className="job-cleanup-row" key={job.id}>
                    <span className="job-cleanup-id">{job.id}</span>
                    <span className="job-cleanup-meta">
                      {formatJobDate(job.createdAt)} · {(job.results || []).length}/
                      {(job.segments || []).length} 段 · {job.status}
                      {job.options?.hqFrom ? " · 高清直出" : ""}
                      {job.id === currentJobId ? " · 当前" : ""}
                    </span>
                    <button
                      className="secondary-button compact-action danger-action"
                      disabled={readOnly || busy || deleting}
                      title={
                        busy
                          ? "任务运行中，请先取消"
                          : "删除该任务的全部视频、尾帧、提示词记录与导出副本（不可恢复）"
                      }
                      onClick={() => onDeleteJob(job)}
                    >
                      {deleting ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                      {deleting ? "删除中" : "删除"}
                    </button>
                  </div>
                );
              })}
            </div>
          </details>
        )}
        {items.length === 0 ? (
          <div className="empty-state tall">
            生成的视频和尾帧会集中显示在这里。
          </div>
        ) : (
          <div className="media-grid">
            {items.map(({ job, result }) => (
              <details className="media-card" key={`${job.id}-${result.segmentIndex}`}>
                <summary>
                  <span className="media-index">{job.id}</span>
                  <span className="media-segment">片段 {result.segmentIndex}</span>
                  <span className={`mode-badge ${MODE_CLASS[result.mode] || "mode-drama"}`}>
                    {result.mode || "文戏"}
                  </span>
                  <span className="result-engine">{result.engine === "demo" ? "演示" : "H3"}</span>
                  {job.id === currentJobId && <span className="current-tag">当前任务</span>}
                </summary>
                <div className="media-preview">
                  {result.videoUrl && isVideoUrl(result.videoUrl) ? (
                    <video src={mediaUrl(result.videoUrl)} controls preload="metadata" />
                  ) : result.previewImageUrl ? (
                    <img src={mediaUrl(result.previewImageUrl)} alt={`片段 ${result.segmentIndex} 预览`} />
                  ) : (
                    <div className="media-placeholder">
                      <Clapperboard size={26} />
                      <span>视频输出位置</span>
                    </div>
                  )}
                </div>
                <div className="media-footer">
                  {result.videoUrl && (
                    <a
                      className="media-open-original"
                      href={mediaUrl(result.videoUrl)}
                      target="_blank"
                      rel="noreferrer"
                      title="按原始分辨率打开视频"
                    >
                      <Maximize2 size={13} />
                      原尺寸打开
                    </a>
                  )}
                  {result.lastFramePath && onRepairTailFrame && (
                    <div className="media-repair-row">
                      <button
                        className="secondary-button compact-action"
                        disabled={readOnly || Boolean(repairingTail)}
                        onClick={() => onRepairTailFrame(result)}
                      >
                        <WandSparkles size={13} />
                        {repairingTail ? "修复中…" : "修复尾帧"}
                      </button>
                      {result.tailFrameRepaired && <span className="repaired-tag">已修复并高清放大</span>}
                    </div>
                  )}
                  <div className="media-last">
                    <span>
                      <Frame size={13} />
                      尾帧
                    </span>
                    {result.lastFrameUrl ? (
                      <img src={mediaUrl(result.lastFrameUrl)} alt={`片段 ${result.segmentIndex} 尾帧`} />
                    ) : (
                      <span className="no-frame">未保存</span>
                    )}
                  </div>
                  {(result.outputVideoPath || result.outputLastFramePath) && (
                    <div className="media-output">
                      <FolderDown size={13} />
                      <span title={result.outputVideoPath || result.outputLastFramePath}>
                        {result.outputVideoPath || result.outputLastFramePath}
                      </span>
                    </div>
                  )}
                  {result.prompt && (
                    <details className="media-prompt">
                      <summary>提示词</summary>
                      <pre>{result.prompt}</pre>
                    </details>
                  )}
                </div>
              </details>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
