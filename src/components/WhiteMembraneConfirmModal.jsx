import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { api } from "../api.js";
import Block3DEditor from "./Block3DEditor.jsx";
import { CHARACTER_ACTIONS } from "../../shared/characterActions.js";
import { migrateLayoutProjection } from "../../shared/layoutProjection.js";

// 白膜确认卡：真实白膜（TRELLIS 神经重建 GLB，几何＋烘焙贴图）生成后、H3 抽帧前暂停。
// 用 Block3DEditor 渲染重建白膜＋人物站位，可微调人物/锚点；确认后把微调布局提交回后端，
// 后端才放行该场景进入 H3 抽帧合成位置图。位置图的成品确认仍走 PositionConfirmModal。
function WhiteMembraneCard({ job, awaiting }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const layout = useMemo(
    () => (awaiting?.blockingLayout ? migrateLayoutProjection(awaiting.blockingLayout) : null),
    [awaiting],
  );
  // 由布局构建编辑器状态：人物的站/躺/坐姿态字段与家具锚点统一补全缺省值。
  const buildCharacters = (l) =>
    (l?.characters || []).map((item) => ({
      ...item,
      floorX: item.floorX ?? item.x ?? 50,
      floorY: item.floorY ?? (100 - (item.y ?? 50)),
      floorRotation: item.floorRotation ?? item.rotation ?? 0,
      headDirection: item.pose === "lying" ? (item.headDirection ?? item.rotation ?? 0) : (item.headDirection ?? null),
      floorHeadDirection:
        item.pose === "lying" ? (item.floorHeadDirection ?? item.headDirection ?? item.rotation ?? 0) : (item.floorHeadDirection ?? null),
      lyingFace: item.pose === "lying" ? (item.lyingFace || "up") : (item.lyingFace || null),
    }));
  const buildAnchors = (l) =>
    (l?.anchors || []).map((item) => ({
      ...item,
      floorX: item.floorX ?? item.x ?? 50,
      floorY: item.floorY ?? (100 - (item.y ?? 50)),
    }));
  const [characters, setCharacters] = useState(() => buildCharacters(layout));
  const [anchors, setAnchors] = useState(() => buildAnchors(layout));
  // 后端 blockingLayout 内容变化（重新提案/任务重跑等）时同步编辑器状态：
  // 只比较布局内容指纹，用户拖动的 characters state 不会触发，避免重置正在编辑的站位。
  const layoutFingerprint = useMemo(() => {
    if (!layout) return "";
    return JSON.stringify([layout.characters || [], layout.anchors || [], layout.cam || null]);
  }, [layout]);
  useEffect(() => {
    setCharacters(buildCharacters(layout));
    setAnchors(buildAnchors(layout));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutFingerprint]);
  const [selected, setSelected] = useState(0);
  const [showBackdrop, setShowBackdrop] = useState(true);
  const [hint, setHint] = useState("");
  const updateAction = (index, name) =>
    setCharacters((prev) => prev.map((item, i) => (i === index ? { ...item, action: name } : item)));

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__wmCard = {
      sceneName: awaiting.sceneName || "",
      characters: characters.map((c) => ({
        name: c.name || c.character || "",
        pose: c.pose ?? null,
        action: c.action ?? null,
        floorX: c.floorX,
        floorY: c.floorY,
        h: c.h,
        lyingFace: c.lyingFace ?? null,
      })),
      anchors: anchors.map((a) => ({ name: a.name, floorX: a.floorX, floorY: a.floorY })),
      hasCam: Boolean(layout?.cam),
      selected,
    };
  });

  if (!awaiting) return null;

  const act = async (action) => {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      const body = { sceneName: awaiting.sceneName || "" };
      if (action === "confirm") {
        // 俯视坐标为唯一事实源：画面坐标由后端 normalizeBlockingLayout 按投影重算，前端只回传 floor 值
        body.blockingLayout = {
          ...(layout || {}),
          characters: characters.map((c) => ({
            name: c.name || c.character,
            pose: c.pose,
            action: c.action || undefined,
            h: c.h || 0,
            floorX: c.floorX ?? c.x ?? 50,
            floorY: c.floorY ?? (100 - (c.y ?? 50)),
            floorRotation: c.floorRotation ?? c.rotation ?? 0,
            headDirection: c.pose === "lying" ? (c.floorHeadDirection ?? c.headDirection ?? c.rotation ?? 0) : null,
            lyingFace: c.pose === "lying" ? c.lyingFace || "up" : null,
          })),
          anchors: anchors.map((a) => ({
            name: a.name,
            type: a.type || "object",
            floorX: a.floorX ?? a.x ?? 50,
            floorY: a.floorY ?? (100 - (a.y ?? 50)),
            rotation: a.rotation ?? 0,
            size: Array.isArray(a.size) && a.size.length === 3 ? a.size : undefined,
          })),
        };
      }
      await api.confirmWhiteMembrane(job.id, action, body);
      onDone?.();
    } catch (actError) {
      setError(actError.message);
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="image-preview-card position-confirm-card white-membrane-card">
      <div className="image-preview-head">
        <strong>白膜待确认——{awaiting.sceneName}</strong>
      </div>
      <div className="white-membrane-body">
        <div className="white-membrane-3d">
          <Block3DEditor
            characters={characters}
            anchors={anchors}
            sceneImageUrl={awaiting.sceneImageUrl}
            showBackdrop={showBackdrop}
            objUrl={awaiting.whiteMembrane?.objUrl}
            objPlacement={awaiting.whiteMembrane?.objPlacement || null}
            objOpacity={0.82}
            glbUrl={awaiting.whiteMembrane?.glbUrl}
            characterModels={awaiting.characterModels || []}
            showAnchors={!(awaiting.whiteMembrane?.glbUrl || awaiting.whiteMembrane?.objUrl)}
            layoutCam={layout?.cam || null}
            selected={selected}
            onSelect={(index) => setSelected(index < 0 ? 0 : index)}
            onMove={(index, pos) =>
              setCharacters((prev) =>
                prev.map((item, i) =>
                  i === index ? { ...item, floorX: Math.round(pos.x), floorY: Math.round(pos.y), ...(pos.h !== undefined ? { h: pos.h } : {}) } : item,
                ),
              )
            }
            onAnchorMove={(index, pos) =>
              setAnchors((prev) =>
                prev.map((item, i) => (i === index ? { ...item, floorX: Math.round(pos.x), floorY: Math.round(pos.y) } : item)),
              )
            }
            onAnchorRotate={(index, deg) =>
              setAnchors((prev) => prev.map((item, i) => (i === index ? { ...item, rotation: deg } : item)))
            }
            onRotate={(index, deg, isLying) =>
              setCharacters((prev) =>
                prev.map((item, i) =>
                  i === index
                    ? isLying
                      ? { ...item, headDirection: deg, floorHeadDirection: deg, rotation: deg, floorRotation: deg }
                      : { ...item, rotation: deg, floorRotation: deg }
                    : item,
                ),
              )
            }
          />
        </div>
        <div className="position-confirm-side">
          <p className="position-confirm-meta">
            白膜 · {awaiting.sceneName} ·{" "}
            {awaiting.whiteMembrane?.glbUrl
              ? "TRELLIS 神经重建（几何＋烘焙贴图）"
              : awaiting.whiteMembrane?.objUrl
                ? "img2scene 2D→3D 真实扫描壳（旧任务）"
                : "视觉锚点摆位（无白膜资产）"}
          </p>
          {characters.length > 0 && (
            <div className="section-note char-action-editor">
              <p>人物及动作：</p>
              {characters.map((c, i) => {
                const isLying = c.pose === "lying";
                const cur = c.action || (c.pose === "sitting" ? "Sitting_Idle_Loop" : "Idle_Loop");
                return (
                  <div
                    key={i}
                    onClick={() => setSelected(i)}
                    className={`char-action-row${selected === i ? " is-selected" : ""}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      margin: "2px 0",
                      padding: "3px 6px",
                      borderRadius: 6,
                      cursor: "pointer",
                      background: selected === i ? "rgba(56,164,255,.16)" : "transparent",
                      border: selected === i ? "1px solid rgba(56,164,255,.75)" : "1px solid transparent",
                      transition: "background .12s, border-color .12s",
                    }}
                    title="点选此人 · 3D 里可拖身体移动、Shift 拖转向，选中后用 WASD 移动 / QE 旋转"
                  >
                    <input
                      type="radio"
                      checked={selected === i}
                      onChange={() => setSelected(i)}
                      onClick={(e) => e.stopPropagation()}
                      readOnly
                    />
                    <span style={{ minWidth: 88 }}>{i + 1}.{c.name || c.character || "人物"}</span>
                    {isLying ? (
                      <span style={{ color: "#8a95a6", fontSize: 12 }}>躺姿（无动作）</span>
                    ) : (
                      <select
                        className="char-action-select"
                        value={cur}
                        onChange={(e) => updateAction(i, e.target.value)}
                        style={{ flex: 1, maxWidth: 168, fontSize: 12, padding: "2px 4px" }}
                      >
                        {CHARACTER_ACTIONS.map((a) => (
                          <option key={a.name} value={a.name}>
                            {a.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {anchors.length > 0 && (
            <p className="section-note">家具/墙锚点：{anchors.map((a) => a.name).join("、")}</p>
          )}
          {hint && <p className="section-note">{hint}</p>}
          <div className="position-confirm-actions">
            <button
              className="primary-button"
              disabled={Boolean(busy)}
              onClick={() => act("confirm")}
            >
              {busy === "confirm" ? <Loader2 size={15} className="spin" /> : <CheckCircle2 size={15} />}
              确认白膜，进入 H3 抽帧
            </button>
            <button
              className="secondary-button"
              disabled={Boolean(busy)}
              onClick={() => act("skip")}
            >
              跳过白膜确认
            </button>
          </div>
          <p className="section-note">
            {awaiting.whiteMembrane?.glbUrl
              ? "实景白膜＝TRELLIS 从场景底图神经重建的 3D 场景（带烘焙贴图，地板/墙体/家具几何还原）；人物初始站位是视觉模型按底图读出的提案。"
              : awaiting.whiteMembrane?.objUrl
                ? "半透明壳＝img2scene 从场景底图扫描出的 3D 房间（旧任务）；人物初始站位是视觉模型按底图读出的提案。"
                : "方块＝视觉模型从场景底图读出的家具/墙锚点。"}
            拖人物身体摆位、拖头部/Shift 拖转朝向（人物可吸附家具顶面）；有拟合相机时可切「场景机位」对照底图透视。点击左侧人物行勾选选中，选中后 <b>WASD/方向键移动站位、Q/E 转朝向</b>（蓝色光柱+地面圆环＝当前选中）；请根据蓝色光柱确认每个站位都摆到目标。确认后按此布局进入 H3 抽帧，位置图成品生成后仍有一次人工确认。
          </p>
          {error && <p className="position-confirm-error">{error}</p>}
        </div>
      </div>
    </div>
  );
}

export default function WhiteMembraneConfirmModal({ job, onDone }) {
  const awaitingList = useMemo(
    () => Array.isArray(job?.awaitingWhiteMembraneConfirms) ? job.awaitingWhiteMembraneConfirms : [],
    [job],
  );
  if (!awaitingList.length) return null;
  return (
    <div className="image-preview-modal position-confirm-modal white-membrane-modal">
      <div className={`position-confirm-row${awaitingList.length > 1 ? " is-multi" : ""}`}>
        {awaitingList.map((awaiting) => (
          <WhiteMembraneCard
            key={awaiting.gateId || awaiting.sceneName}
            job={job}
            awaiting={awaiting}
            onDone={onDone}
          />
        ))}
      </div>
    </div>
  );
}