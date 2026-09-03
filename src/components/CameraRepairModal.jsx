import { CircleAlert, X, CheckCircle2, Video } from "lucide-react";

function shotText(shot) {
  return [
    shot.camera
      ? shot.camera.endsWith("机")
        ? shot.camera
        : `${shot.camera}机`
      : "机位",
    shot.startTime ? ` ${shot.startTime}` : "",
    shot.endTime ? `—${shot.endTime}` : "",
    shot.cameraDesc ? `：${shot.cameraDesc}` : "",
    shot.action ? `；动作：${shot.action}` : "",
    shot.dialogue ? `；台词：${shot.dialogue}` : "",
    shot.performance ? `；表演：${shot.performance}` : "",
  ].join("");
}

export default function CameraRepairModal({ proposal, onApply, onReject }) {
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onReject();
      }}
    >
      <div className="settings-modal camera-repair-modal">
        <div className="settings-modal-head">
          <div className="settings-modal-title">
            <Video size={16} />
            <strong>机位修复确认</strong>
          </div>
          <button className="icon-button" title="忽略" onClick={onReject}>
            <X size={16} />
          </button>
        </div>
        <div className="settings-modal-body">
          <p className="camera-proposal-title">
            {proposal.title}
            {proposal.fixedBy ? ` · 修复模型：${proposal.fixedBy}` : ""}
          </p>
          <div className="camera-proposal-issues">
            <CircleAlert size={14} />
            <span>{proposal.issues}</span>
          </div>
          {proposal.cameraPositions?.length > 0 && (
            <div className="camera-position-additions">
              <strong>新增机位位置</strong>
              {proposal.cameraPositions.map((item, index) => (
                <span key={`${item}-${index}`}>{item}</span>
              ))}
            </div>
          )}
          <div className="camera-shot-compare">
            <div className="camera-shot-column">
              <strong>当前机位</strong>
              {proposal.beforeShots?.length ? (
                proposal.beforeShots.map((shot, index) => (
                  <div className="camera-shot-old" key={`before-${index}`}>
                    {shotText(shot)}
                  </div>
                ))
              ) : (
                <span className="camera-shot-empty">无机位</span>
              )}
            </div>
            <div className="camera-shot-column">
              <strong>修复后机位</strong>
              {proposal.afterShots?.length ? (
                proposal.afterShots.map((shot, index) => (
                  <div className="camera-shot-new" key={`after-${index}`}>
                    {shotText(shot)}
                  </div>
                ))
              ) : (
                <span className="camera-shot-empty">无机位</span>
              )}
            </div>
          </div>
        </div>
        <div className="settings-actions">
          <button className="primary-button" onClick={onApply}>
            <CheckCircle2 size={14} />
            应用修复
          </button>
          <button className="secondary-button" onClick={onReject}>
            忽略
          </button>
        </div>
      </div>
    </div>
  );
}
