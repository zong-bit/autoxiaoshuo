import { useMemo, useState } from "react";
import { api } from "../api.js";
import Block3DEditor from "./Block3DEditor.jsx";

// 独立 3D 运镜预演面板：选一张环境图（或已有 report）→ 导入成房间骨架(墙+物)+白模OBJ →
// Block3DEditor 里摆人物、定朝向、拖相机运镜。整根 img2scene→工作台 管线的落地入口。
const SAMPLE_REPORT = "W:/data/generated/img2scene/alchemy_dav2_report.json";
const SAMPLE_OBJ = "W:/data/generated/img2scene/alchemy_dav2.obj";

function defaultCharacter() {
  return {
    name: "角色1",
    x: 50,
    y: 50,
    floorX: 50,
    floorY: 50,
    rotation: 0,
    h: 0,
  };
}

export default function ScenePrevizPanel({ onClose }) {
  const [reportPath, setReportPath] = useState(SAMPLE_REPORT);
  const [objPath, setObjPath] = useState(SAMPLE_OBJ);
  const [imagePath, setImagePath] = useState("");
  const [roomL, setRoomL] = useState("");
  const [roomW, setRoomW] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [building, setBuilding] = useState(false);
  const [scene, setScene] = useState(null);
  const [characters, setCharacters] = useState([]);

  const bodyFor = (mode) => {
    const body = {};
    if (mode === "report") {
      body.reportPath = reportPath.trim();
      if (objPath.trim()) body.objPath = objPath.trim();
    } else {
      body.imagePath = imagePath.trim();
      if (roomL.trim()) body.roomL = Number(roomL);
      if (roomW.trim()) body.roomW = Number(roomW);
      body.objPath = null; // 交给服务端现跑生成的 obj
    }
    return body;
  };

  const doImport = async (mode) => {
    setError("");
    setBusy(true);
    try {
      const result = await api.sceneImport(bodyFor(mode));
      setBuilding({ anchors: result.anchors || [], room: result.room || null });
      setScene((prev) => ({
        ...(prev || {}),
        result,
      }));
      setCharacters((prev) => (prev.length ? prev : [defaultCharacter()]));
    } catch (importError) {
      setError(importError.message);
    } finally {
      setBusy(false);
    }
  };

  // objUrl 取法：服务端已把 W:\data 下的路径转成 /media 可访问 URL；OBJ 放置参数由 report 算出。
  const objUrl = scene?.result?.objUrl || null;
  const objPlacement = useMemo(() => {
    const report = scene?.result?.report;
    if (!report?.room) return null;
    // 前端共用 shared/sceneImport 的同款换算（避免重复实现）：这里直接复用一个轻量展开。
    return sceneObjPlacementLocal(report);
  }, [scene?.result?.report]);

  const updateCharacter = (index, patch) => {
    setCharacters((prev) =>
      prev.map((c, i) => (i === index ? { ...c, ...patch } : c)),
    );
  };

  const addCharacter = () => {
    const n = characters.length + 1;
    const base = defaultCharacter();
    setCharacters((prev) => [
      ...prev,
      { ...base, name: `角色${n}`, x: 50 + ((n % 5) - 2) * 8, y: 50 + ((n % 4) - 2) * 8 },
    ]);
  };

  const roomSummary = scene?.result?.room
    ? `${scene.result.room.roomL}x${scene.result.room.roomW}m · ${(scene.result.anchors || []).length} 锚点`
    : "未导入";

  return (
    <div className="settings-modal scene-previz-modal">
      <div className="settings-modal-head">
        <div className="settings-modal-title">
          <strong>3D 运镜预演</strong>
          <span className="muted">环境图 → 房间骨架 + 白模 + 人物朝向</span>
        </div>
        <button className="icon-button" title="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="scene-previz-body">
        <div className="scene-previz-inputs">
          <label>
            环境图 report.json 路径
            <input
              value={reportPath}
              onChange={(e) => setReportPath(e.target.value)}
              placeholder="如 W:/data/generated/img2scene/alchemy_dav2_report.json"
            />
          </label>
          <label>
            白模 OBJ 路径（可空，report 目录通常同名）
            <input
              value={objPath}
              onChange={(e) => setObjPath(e.target.value)}
              placeholder="如 W:/data/generated/img2scene/alchemy_dav2.obj"
            />
          </label>
          <div className="scene-previz-sep">或</div>
          <label>
            环境图路径（直接跑 img2scene，需本机 Python+深度权重）
            <input
              value={imagePath}
              onChange={(e) => setImagePath(e.target.value)}
              placeholder="如 W:/data/uploads/xxx.png"
            />
          </label>
          <div className="scene-previz-row">
            <label>
              房间长（可空）
              <input type="number" value={roomL} onChange={(e) => setRoomL(e.target.value)} />
            </label>
            <label>
              房间宽（可空）
              <input type="number" value={roomW} onChange={(e) => setRoomW(e.target.value)} />
            </label>
          </div>
          <div className="scene-previz-actions">
            <button className="primary-button" disabled={busy} onClick={() => doImport("report")}>
              {busy ? "解析中…" : "解析已有 report"}
            </button>
            <button className="secondary-button" disabled={busy || !imagePath.trim()} onClick={() => doImport("image")}>
              {busy ? "跑 img2scene…" : "现场跑明模"}
            </button>
            <button className="ghost-button" onClick={() => addCharacter()} disabled={!building}>
              ＋角色
            </button>
          </div>
          {error && <div className="error-text">{error}</div>}
          <div className="scene-previz-meta">房间：{roomSummary} · 角色：{characters.length}</div>
        </div>

        <div className="scene-previz-stage">
          <Block3DEditor
            characters={characters}
            anchors={building?.anchors || []}
            showBackdrop={false}
            objUrl={objUrl}
            objPlacement={objPlacement}
            objOpacity={0.82}
            onSelect={() => {}}
            onMove={(index, x, y, floorX, floorY) =>
              updateCharacter(index, { x, y, floorX, floorY })
            }
            onRotate={(index, rotation) => updateCharacter(index, { rotation })}
            onAnchorMove={() => {}}
            onAnchorRotate={() => {}}
          />
          <div className="scene-previz-tip">
            拖地面转视角 · 拖人物身体移动 · 拖人物头部/Shift拖转朝向 · 白色半透明＝房间白模壳
          </div>
        </div>
      </div>
    </div>
  );
}

// 与 shared/sceneImport.sceneObjPlacement 保持一致的前端展开（免跨层 import 更新频率高的共用计算）。
function sceneObjPlacementLocal(report) {
  const PROJ_GROUND = 10;
  const room = report.room || {};
  const roomL = Number(room.sizeMeters?.[0]) || 10;
  const roomW = Number(room.sizeMeters?.[1]) || 6;
  const cx = Number(room.center?.[0]) || 0;
  const cz = Number(room.center?.[1]) || 0;
  const scale = Math.min(PROJ_GROUND / roomL, PROJ_GROUND / roomW);
  const padX = (PROJ_GROUND - roomL * scale) / 2;
  return {
    scale,
    preTranslate: [cx - roomL / 2, 0, cz - roomW / 2],
    postTranslate: [-PROJ_GROUND / 2 + padX, 0, -(roomW * scale) / 2],
  };
}