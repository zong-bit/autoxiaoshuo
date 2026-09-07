import { useState } from "react";
import { api } from "../api.js";
import Model3DViewerModal from "./Model3DViewerModal.jsx";

// 角色动作绑定：静态角色 GLB（TRELLIS2 人物建模产物）→ 带骨骼+46动作的 GLB。
// 用 Blender 权重转移把 Quaternius 动作库(53骨骼)套到角色上，保留骨骼可随时换姿势。
export default function CharacterRigPanel({ onClose }) {
  const [inputGlb, setInputGlb] = useState("");
  const [name, setName] = useState("");
  const [height, setHeight] = useState(1.75);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const doRig = async () => {
    setError("");
    setBusy(true);
    try {
      const data = await api.rigCharacter({
        inputGlb: inputGlb.trim(),
        name: name.trim() || undefined,
        height,
      });
      setResult(data);
    } catch (rigError) {
      setError(rigError.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-modal scene-previz-modal">
      <div className="settings-modal-head">
        <div className="settings-modal-title">
          <strong>角色动作绑定</strong>
          <span className="muted">静态角色 GLB → 带骨骼 + 46 动作，可换姿势</span>
        </div>
        <button className="icon-button" title="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="scene-previz-body">
        <div className="scene-previz-inputs">
          <label>
            角色 GLB 路径（人物建模产物）
            <input
              value={inputGlb}
              onChange={(e) => setInputGlb(e.target.value)}
              placeholder="如 W:/data/generated/trellis_character/xxx_tex.glb"
            />
          </label>
          <label>
            命名（可空，用于缓存复用）
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如 my_hero"
            />
          </label>
          <label>
            目标身高（米）
            <input type="number" step="0.01" value={height} onChange={(e) => setHeight(Number(e.target.value))} />
          </label>
          <div className="scene-previz-actions">
            <button
              className="primary-button"
              disabled={busy || !inputGlb.trim()}
              onClick={doRig}
            >
              {busy ? "绑定中（约 1-3 分钟）…" : "开始绑定动作"}
            </button>
          </div>
          {error && <div className="error-text">{error}</div>}
          <div className="scene-previz-meta">
            {result
              ? "完成：产物含骨骼，可在预览里切换全部动作"
              : "输入已重建的角色 GLB，输出带骨骼的 GLB（跑/坐/蹲/跪/攻击/持枪等 46 个动作）"}
          </div>
        </div>

        <div className="scene-previz-stage">
          <div className="scene-previz-tip">
            绑定在 4080 本地用 Blender 无头执行（权重转移），不占用 3080Ti 建模服务。
            <br />
            完成后弹出 3D 预览，下拉切换动作、可暂停/播放。
          </div>
        </div>
      </div>

      {result?.glbUrl && (
        <Model3DViewerModal
          title="角色动作绑定结果"
          glbUrl={result.glbUrl}
          kind="rig"
          meta={{}}
          onClose={() => setResult(null)}
        />
      )}
    </div>
  );
}
