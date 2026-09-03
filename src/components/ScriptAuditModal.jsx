import { CircleAlert, X, RefreshCw } from "lucide-react";

export default function ScriptAuditModal({ result, onNext, onClose }) {
  const advisoryCount =
    (result.cameraIssues?.length || 0) + (result.durationIssues?.length || 0);
  const showNext =
    (result.appliedCount > 0) ||
    (result.logicIssues?.length || 0) > 0 ||
    advisoryCount > 0;
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="settings-modal script-audit-modal">
        <div className="settings-modal-head">
          <div className="settings-modal-title">
            <CircleAlert size={16} />
            <strong>剧本预审完成</strong>
          </div>
          <button className="icon-button" title="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="settings-modal-body">
          {result.summary && <p className="audit-summary">{result.summary}</p>}
          {result.appliedCount > 0 ? (
            <div className="audit-applied">
              <strong>已自动修改 {result.appliedCount} 处正文 / 机位</strong>
              {(result.appliedFixes || []).map((fix, index) => (
                <div className="audit-item" key={`applied-${index}`}>
                  {fix.sentence && (
                    <span className="audit-sentence">原文：{fix.sentence}</span>
                  )}
                  <span className="audit-suggestion">改为：{fix.replacement}</span>
                  {fix.reason && <span className="audit-issue">{fix.reason}</span>}
                </div>
              ))}
              {(result.cameraPositionAdditions || []).map((item, index) => (
                <div className="audit-item" key={`position-${index}`}>
                  <span className="audit-suggestion">新增机位：{item}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="audit-advisory">
              {advisoryCount
                ? `本轮没有可自动修改的正文，${advisoryCount} 条建议已写入全局说明。`
                : "本轮没有可自动修改的内容。"}
            </p>
          )}
          {advisoryCount > 0 && (
            <details className="audit-advisory-details">
              <summary>
                另有 {result.cameraIssues?.length || 0} 条机位建议、
                {result.durationIssues?.length || 0} 条时长建议（待处理，再审一轮继续自动修复）
              </summary>
              <div className="audit-list">
                {(result.cameraIssues || []).map((item, index) => (
                  <div className="audit-item" key={`camera-ad-${index}`}>
                    {item.sentence && (
                      <span className="audit-sentence">原文：{item.sentence}</span>
                    )}
                    <span className="audit-issue">{item.issue}</span>
                    {item.suggestion && (
                      <span className="audit-suggestion">建议：{item.suggestion}</span>
                    )}
                  </div>
                ))}
                {(result.durationIssues || []).map((item, index) => (
                  <div className="audit-item" key={`duration-ad-${index}`}>
                    {item.sentence && (
                      <span className="audit-sentence">原文：{item.sentence}</span>
                    )}
                    <span className="audit-issue">{item.issue}</span>
                    {item.suggestion && (
                      <span className="audit-suggestion">建议：{item.suggestion}</span>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
        <div className="settings-actions">
          <button className="secondary-button" onClick={onClose}>
            关闭
          </button>
          {showNext && (
            <button className="primary-button" onClick={onNext}>
              <RefreshCw size={14} />
              再审一轮
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
