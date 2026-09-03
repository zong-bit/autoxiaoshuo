import { useState } from "react";
import { CircleAlert, X, CheckCircle2 } from "lucide-react";

export default function OriginalFixModal({ items, onApply, onClose }) {
  const [selected, setSelected] = useState(() => {
    const map = {};
    for (const item of items || []) {
      for (const fix of item.fixes || []) {
        map[`${item.segmentId}:${fix.sentence}`] = true;
      }
    }
    return map;
  });

  const toggle = (key) => {
    setSelected((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const apply = () => {
    const appliedItems = (items || [])
      .map((item) => ({
        segmentId: item.segmentId,
        title: item.title,
        fixes: (item.fixes || []).filter(
          (fix) => selected[`${item.segmentId}:${fix.sentence}`],
        ),
      }))
      .filter((item) => item.fixes.length);
    if (appliedItems.length) onApply(appliedItems);
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="settings-modal original-fix-modal">
        <div className="settings-modal-head">
          <div className="settings-modal-title">
            <CircleAlert size={16} />
            <strong>原文可能存在逻辑问题</strong>
          </div>
          <button className="icon-button" title="忽略" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="settings-modal-body">
          <p>以下是模型检测到的具体原文冲突点，勾选后应用修改；也可以忽略，保留当前分段状态。</p>
          {(items || []).map((item, index) => (
            <div className="original-fix-segment" key={`${item.segmentId}-${index}`}>
              <div className="original-fix-segment-head">
                <strong>{item.title || `片段 ${index + 1}`}</strong>
              </div>
              {(item.fixes || []).map((fix, fixIndex) => {
                const key = `${item.segmentId}:${fix.sentence}`;
                return (
                  <label className="original-fix-item" key={`${key}-${fixIndex}`}>
                    <input
                      type="checkbox"
                      checked={Boolean(selected[key])}
                      onChange={() => toggle(key)}
                    />
                    <span className="original-fix-body">
                      {fix.reason && <span className="fix-reason">{fix.reason}</span>}
                      <span className="fix-original">原文：{fix.sentence}</span>
                      <span className="fix-replacement">改为：{fix.replacement}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          ))}
        </div>
        <div className="settings-actions">
          <button className="primary-button" onClick={apply}>
            <CheckCircle2 size={14} />
            应用选中修改
          </button>
          <button className="secondary-button" onClick={onClose}>
            忽略
          </button>
        </div>
      </div>
    </div>
  );
}
