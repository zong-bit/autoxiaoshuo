import { useState } from "react";
import { api } from "../api.js";
import Model3DViewerModal from "./Model3DViewerModal.jsx";

// 房间建模（TRELLIS2 多视角）：前/后双视角 → 含内间的房间白膜 OBJ + 烘焙贴图 GLB。
// 与人物建模(character)严格区分：人物走角色表四视图(身高归一)，房间走双视角(层高归一)。
export default function RoomModelPanel({ onClose }) {
  const [frontPath, setFrontPath] = useState("");
  const [backPath, setBackPath] = useState("");
  const [name, setName] = useState("");
  const [faces, setFaces] = useState(30000);
  const [texSize, setTexSize] = useState(2048);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const doBuild = async () => {
    setError("");
    setBusy(true);
    try {
      const data = await api.createMultiviewReconstruction({
        frontImagePath: frontPath.trim(),
        backImagePath: backPath.trim(),
        name: name.trim() || undefined,
        targetFaces: faces,
        textureSize: texSize,
      });
      setResult(data);
    } catch (buildError) {
      setError(buildError.message);
    } finally {
      setBusy(false);
    }
  };

  const meta = result?.meta || {};
  const metaStats = result
    ? `${meta.faces ?? result.faces ?? "?"} 面 · 跨度 ${meta.spanMeters ?? "?"}m · 高 ${meta.heightMeters ?? "?"}m`
    : "";

  return (
    <div className="settings-modal scene-previz-modal">
      <div className="settings-modal-head">
        <div className="settings-modal-title">
          <strong>房间建模（TRELLIS2 多视角）</strong>
          <span className="muted">前/后双视角 → 含内间的房间白膜 + 烘焙贴图</span>
        </div>
        <button className="icon-button" title="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="scene-previz-body">
        <div className="scene-previz-inputs">
          <label>
            前视角图路径（房间入口视角）
            <input
              value={frontPath}
              onChange={(e) => setFrontPath(e.target.value)}
              placeholder="如 W:/data/tmp/wm_room/frames2/g_01.jpg"
            />
          </label>
          <label>
            后视角图路径（内间反向视角）
            <input
              value={backPath}
              onChange={(e) => setBackPath(e.target.value)}
              placeholder="如 W:/data/tmp/wm_room/frames2/g_15.jpg"
            />
          </label>
          <label>
            命名（可空，用于缓存复用）
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如 my_room"
            />
          </label>
          <div className="scene-previz-row">
            <label>
              目标面数
              <input type="number" value={faces} onChange={(e) => setFaces(Number(e.target.value))} />
            </label>
            <label>
              纹理尺寸
              <input type="number" value={texSize} onChange={(e) => setTexSize(Number(e.target.value))} />
            </label>
          </div>
          <div className="scene-previz-actions">
            <button
              className="primary-button"
              disabled={busy || !frontPath.trim() || !backPath.trim()}
              onClick={doBuild}
            >
              {busy ? "重建中（约 6-10 分钟）…" : "开始房间建模"}
            </button>
          </div>
          {error && <div className="error-text">{error}</div>}
          <div className="scene-previz-meta">
            {result ? `完成：${metaStats}` : "房间建模（多视角）与人物建模（角色表四视图）相互独立"}
          </div>
        </div>

        <div className="scene-previz-stage">
          <div className="scene-previz-tip">
            提交后自动调用 3080Ti 的 TRELLIS2 重建（空闲自动启动），完成后弹出 3D 预览
          </div>
        </div>
      </div>

      {result?.glbUrl && (
        <Model3DViewerModal
          title="房间建模结果"
          glbUrl={result.glbUrl}
          kind="scene"
          meta={meta}
          onClose={() => setResult(null)}
        />
      )}
    </div>
  );
}
