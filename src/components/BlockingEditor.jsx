import { useRef, useState } from "react";
import { X, Loader2, Move, RotateCw, Box, LayoutGrid } from "lucide-react";
import { api } from "../api.js";
import { mediaUrl } from "../lib/url.js";
import Block3DEditor from "./Block3DEditor.jsx";
import { floorToScreen, screenToFloor, migrateLayoutProjection } from "../../shared/layoutProjection.js";

const POSE_OPTIONS = [
  { value: "standing", label: "站姿" },
  { value: "lying", label: "躺姿" },
  { value: "sitting", label: "坐姿" },
];

const LYING_FACE_OPTIONS = [
  { value: "up", label: "仰卧（脸朝上）" },
  { value: "down", label: "俯卧（趴着）" },
  { value: "left", label: "侧躺（脸朝左）" },
  { value: "right", label: "侧躺（脸朝右）" },
];

const DEPTH_OPTIONS = [
  { value: "foreground", label: "前景（近处，人物大）" },
  { value: "midground", label: "中景" },
  { value: "background", label: "深处（人物小）" },
];

const PALETTE = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];

function directionLabel(rotation) {
  const dirs = ["上", "右上", "右", "右下", "下", "左下", "左", "左上"];
  return dirs[Math.round((rotation % 360) / 45) % 8];
}

export default function BlockingEditor({ image, images, onClose, onRefresh }) {
  // 旧投影布局先迁移到名义相机透视（画面坐标为锚反投影俯视坐标），保证 2D 标注落点与已生成位置图一致
  const baseLayout = migrateLayoutProjection(image?.blockingLayout);
  const sceneImage = images.find((item) => item.id === image?.blockingSceneImageId);
  const [characters, setCharacters] = useState(() =>
    (baseLayout?.characters || []).map((item) => ({
      ...item,
      // 画面 y 上=深处，俯视 y 近处=0：无俯视坐标的旧数据按 100-y 反推
      floorX: item.floorX ?? item.x ?? 50,
      floorY: item.floorY ?? (100 - (item.y ?? 50)),
      floorRotation: item.floorRotation ?? item.rotation ?? 0,
      headDirection: item.pose === "lying" ? (item.headDirection ?? item.rotation ?? 0) : (item.headDirection ?? null),
      floorHeadDirection:
        item.pose === "lying" ? (item.floorHeadDirection ?? item.headDirection ?? item.rotation ?? 0) : (item.floorHeadDirection ?? null),
      lyingFace: item.pose === "lying" ? (item.lyingFace || "up") : (item.lyingFace || null),
    })),
  );
  const [anchors, setAnchors] = useState(() =>
    (baseLayout?.anchors || []).map((item) => ({
      ...item,
      floorX: item.floorX ?? item.x ?? 50,
      floorY: item.floorY ?? (100 - (item.y ?? 50)),
    })),
  );
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [size, setSize] = useState({ w: 1600, h: 900 });
  const [viewMode, setViewMode] = useState("3d");
  const [showBackdrop, setShowBackdrop] = useState(true);
  const svgRef = useRef(null);
  const dragRef = useRef(null);

  if (!baseLayout) {
    return (
      <div className="image-preview-modal">
        <div className="image-preview-card blocking-editor-card">
          <div className="image-preview-head">
            <strong>编辑布局</strong>
            <button className="icon-button" title="关闭" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
          <div className="blocking-empty">
            该位置图由旧版流程生成（无布局数据）。请删除后在参考图面板重跑任务，新版位置图支持编辑。
          </div>
        </div>
      </div>
    );
  }
  if (!sceneImage) {
    return (
      <div className="image-preview-modal">
        <div className="image-preview-card blocking-editor-card">
          <div className="image-preview-head">
            <strong>编辑布局</strong>
            <button className="icon-button" title="关闭" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
          <div className="blocking-empty">找不到关联的场景底图，无法编辑。</div>
        </div>
      </div>
    );
  }

  const { w, h } = size;
  const px = (x) => (x / 100) * w;
  const py = (y) => (y / 100) * h;
  const markerR = w * 0.028;
  const fontSize = Math.max(14, w * 0.022);

  // 俯视坐标为唯一事实源：2D 标注位置 = 俯视坐标的名义相机透视投影（与场景图同机位），两视图永远一致
  const charScreen = (char) =>
    floorToScreen(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, char.h || 0);
  const anchorScreen = (anchor) =>
    floorToScreen(anchor.floorX ?? anchor.x ?? 50, anchor.floorY ?? anchor.y ?? 50);

  const posFromEvent = (event) => {
    const rect = svgRef.current.getBoundingClientRect();
    return {
      x: Math.round(Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100))),
      y: Math.round(Math.min(100, Math.max(0, ((event.clientY - rect.top) / rect.height) * 100))),
    };
  };

  const handlePointerDown = (type, index) => (event) => {
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = { type, index };
    if (type === "char" || type === "rot") setSelected(index);
    svgRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (drag.type === "rot") {
      const char = characters[drag.index];
      const screen = charScreen(char);
      const cx = px(screen.x);
      const cy = py(screen.y);
      const dx = ((event.clientX - rect.left) / rect.width) * w - cx;
      const dy = ((event.clientY - rect.top) / rect.height) * h - cy;
      const rotation = Math.round(((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360);
      setCharacters((prev) =>
        prev.map((item, i) =>
          i === drag.index
            ? item.pose === "lying"
              ? { ...item, headDirection: rotation, floorHeadDirection: rotation, floorRotation: rotation, rotation }
              : { ...item, rotation, floorRotation: rotation }
            : item,
        ),
      );
      return;
    }
    const pos = posFromEvent(event);
    if (drag.type === "char") {
      // 2D 拖动反解回俯视坐标（唯一事实源），画面坐标同步存投影值
      const floor = screenToFloor(pos.x, pos.y);
      if (!floor) return;
      setCharacters((prev) =>
        prev.map((item, i) => {
          if (i !== drag.index) return item;
          const screen = floorToScreen(floor.x, floor.y, item.h || 0);
          return { ...item, floorX: floor.x, floorY: floor.y, x: screen.x, y: screen.y };
        }),
      );
    } else if (drag.type === "anchor") {
      const floor = screenToFloor(pos.x, pos.y);
      if (!floor) return;
      setAnchors((prev) =>
        prev.map((item, i) => {
          if (i !== drag.index) return item;
          const screen = floorToScreen(floor.x, floor.y);
          return { ...item, floorX: floor.x, floorY: floor.y, x: screen.x, y: screen.y };
        }),
      );
    }
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      // 归一：画面坐标统一由俯视坐标投影重算，保证保存的数据两视图严格一致
      const payload = {
        characters: characters.map((item) => {
          const screen = floorToScreen(item.floorX ?? item.x ?? 50, item.floorY ?? item.y ?? 50, item.h || 0);
          return { ...item, x: screen.x, y: screen.y };
        }),
        anchors: anchors.map((item) => {
          const screen = floorToScreen(item.floorX ?? item.x ?? 50, item.floorY ?? item.y ?? 50);
          return { ...item, x: screen.x, y: screen.y };
        }),
      };
      // 后端立即返回（合成转后台跑），这里只等提交确认，不再阻塞到 10-30 分钟
      await api.reblockImage(image.id, payload);
      if (onRefresh) await onRefresh();
      onClose();
    } catch (saveError) {
      setError(saveError.message);
      setBusy(false);
    }
  };

  return (
    <div className="image-preview-modal" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="image-preview-card blocking-editor-card">
        <div className="image-preview-head">
          <strong>编辑人物布局 · {image.label}</strong>
          <div className="blocking-view-toggle">
            {viewMode === "3d" && (
              <button
                className={showBackdrop ? "chip active" : "chip"}
                onClick={() => setShowBackdrop((prev) => !prev)}
                title="场景图背景板开关：仅作对照参考（门窗道具的实际位置），不参与 3D 摆位计算"
              >
                背景图
              </button>
            )}
            <button
              className={viewMode === "3d" ? "chip active" : "chip"}
              onClick={() => setViewMode("3d")}
              title="3D 白膜：俯视平面图视角（运镜预演用）。拖动改俯视坐标，2D 标注自动跟随（同一份布局的两个视图）"
            >
              <Box size={13} /> 3D 白膜
            </button>
            <button
              className={viewMode === "2d" ? "chip active" : "chip"}
              onClick={() => setViewMode("2d")}
              title="2D 标注：俯视布局在名义相机（斜视角定场机位，与场景底图同视角）下的投影（位置图合成以此为准）。拖动会反解回俯视坐标，3D 白膜自动跟随"
            >
              <LayoutGrid size={13} /> 2D 标注
            </button>
          </div>
          <button className="icon-button" title="关闭" onClick={onClose} disabled={busy}>
            <X size={16} />
          </button>
        </div>
        <div className="blocking-body">
          {viewMode === "3d" ? (
            <div className="blocking-canvas blocking-canvas-3d">
              <Block3DEditor
                characters={characters}
                anchors={anchors}
                sceneImageUrl={sceneImage.url}
                showBackdrop={showBackdrop}
                selected={selected}
                onSelect={(index) => setSelected(index < 0 ? 0 : index)}
                onMove={(index, pos) =>
                  setCharacters((prev) =>
                    prev.map((item, i) => {
                      if (i !== index) return item;
                      const next = {
                        ...item,
                        floorX: Math.round(pos.x),
                        floorY: Math.round(pos.y),
                        ...(pos.h !== undefined ? { h: pos.h } : {}),
                      };
                      const screen = floorToScreen(next.floorX, next.floorY, next.h || 0);
                      return { ...next, x: screen.x, y: screen.y };
                    }),
                  )
                }
                onAnchorMove={(index, pos) =>
                  setAnchors((prev) =>
                    prev.map((item, i) => {
                      if (i !== index) return item;
                      const next = {
                        ...item,
                        floorX: Math.round(pos.x),
                        floorY: Math.round(pos.y),
                      };
                      const screen = floorToScreen(next.floorX, next.floorY);
                      return { ...next, x: screen.x, y: screen.y };
                    }),
                  )
                }
                onAnchorRotate={(index, deg) =>
                  setAnchors((prev) =>
                    prev.map((item, i) => (i === index ? { ...item, rotation: deg } : item)),
                  )
                }
                onRotate={(index, deg, isLying) =>
                  setCharacters((prev) =>
                    prev.map((item, i) =>
                      i === index
                        ? isLying
                          ? { ...item, headDirection: deg, floorHeadDirection: deg }
                          : { ...item, rotation: deg, floorRotation: deg }
                        : item,
                    ),
                  )
                }
              />
            </div>
          ) : (
          <div className="blocking-canvas" style={{ aspectRatio: `${w} / ${h}` }}>
            <img
              src={mediaUrl(sceneImage.url)}
              alt={sceneImage.label || "场景底图"}
              onLoad={(event) => {
                const natural = event.currentTarget;
                if (natural.naturalWidth && natural.naturalHeight) {
                  setSize({ w: natural.naturalWidth, h: natural.naturalHeight });
                }
              }}
              draggable={false}
            />
            <svg
              ref={svgRef}
              viewBox={`0 0 ${w} ${h}`}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={handlePointerUp}
            >
              {anchors.map((anchor, index) => {
                const anchorPos = anchorScreen(anchor);
                const cx = px(anchorPos.x);
                const cy = py(anchorPos.y);
                const rectW = w * 0.06;
                const rectH = w * 0.014;
                const doorW = Number(anchor.w);
                const doorHTop = Number(anchor.hTop);
                const isDoor =
                  (anchor.type === "door" || /门/.test(String(anchor.name || ""))) &&
                  Number.isFinite(doorW) &&
                  Number.isFinite(doorHTop) &&
                  doorW >= 3 &&
                  doorW <= 60 &&
                  anchorPos.y - doorHTop >= 3;
                const doorX0 = px(anchorPos.x - doorW / 2);
                const doorX1 = px(anchorPos.x + doorW / 2);
                const doorY0 = py(doorHTop);
                const doorY1 = py(anchorPos.y);
                return (
                  <g key={`anchor-${index}`} onPointerDown={handlePointerDown("anchor", index)} className="blocking-anchor">
                    {isDoor && (
                      <>
                        <rect
                          x={doorX0}
                          y={doorY0}
                          width={doorX1 - doorX0}
                          height={doorY1 - doorY0}
                          fill="rgba(52,199,89,0.10)"
                          stroke="#34c759"
                          strokeWidth={Math.max(2, w / 720)}
                          rx={Math.max(4, w / 400)}
                        />
                        <text
                          x={(doorX0 + doorX1) / 2}
                          y={doorY0 - fontSize * 0.3}
                          fontSize={fontSize * 0.82}
                          fill="#34c759"
                          textAnchor="middle"
                          stroke="#000"
                          strokeWidth={Math.max(2, fontSize / 14)}
                          paintOrder="stroke"
                          fontWeight="bold"
                        >
                          门洞（门内人物须在此框内偏上）
                        </text>
                      </>
                    )}
                    <rect
                      x={cx - rectW / 2}
                      y={cy - rectH / 2}
                      width={rectW}
                      height={rectH}
                      fill="none"
                      stroke="#ffffff"
                      strokeWidth={Math.max(2, w / 640)}
                      strokeDasharray={`${w / 160},${w / 240}`}
                      rx={rectH / 4}
                    />
                    <text
                      x={cx}
                      y={cy - rectH / 2 - fontSize * 0.4}
                      fontSize={fontSize}
                      fill="#ffffff"
                      textAnchor="middle"
                      stroke="#000"
                      strokeWidth={Math.max(2, fontSize / 12)}
                      paintOrder="stroke"
                      fontWeight="bold"
                    >
                      {anchor.name}
                    </text>
                  </g>
                );
              })}
              {characters.map((char, index) => {
                const color = PALETTE[index % PALETTE.length];
                const charPos = charScreen(char);
                const cx = px(charPos.x);
                const cy = py(charPos.y);
                const isActive = index === selected;
                const lying = char.pose === "lying";
                const sitting = char.pose === "sitting";
                const facing = lying ? (char.headDirection ?? char.rotation) : char.rotation;
                const rad = (facing * Math.PI) / 180;
                const fx = Math.sin(rad);
                const fy = -Math.cos(rad);
                const pxd = Math.cos(rad);
                const pyd = Math.sin(rad);
                const r = markerR * 0.78;
                const P = (d, s = 0) => [cx + fx * d + pxd * s, cy + fy * d + pyd * s];
                const pt = (arr) => arr.map((v) => Math.round(v)).join(",");
                const shoulderW = r * 1.7;
                const legOff = r * 0.52;
                const amber = "#ff9500";
                const headC = P(r * 1.9);
                const faceTag =
                  char.lyingFace === "down" ? "俯卧" : char.lyingFace === "left" ? "侧躺·脸朝左" : char.lyingFace === "right" ? "侧躺·脸朝右" : "仰卧";
                const mainOpacity = isActive ? 1 : 0.8;
                const bodyOpacity = isActive ? 0.65 : 0.45;
                return (
                  <g key={`char-${index}`}>
                    <line x1={P(r * 0.8, -shoulderW)[0]} y1={P(r * 0.8, -shoulderW)[1]} x2={P(r * 0.8, shoulderW)[0]} y2={P(r * 0.8, shoulderW)[1]} stroke={color} strokeWidth={r * 0.6} strokeLinecap="round" opacity={mainOpacity} />
                    <line x1={P(r * 0.8)[0]} y1={P(r * 0.8)[1]} x2={P(-r * 1.5)[0]} y2={P(-r * 1.5)[1]} stroke={color} strokeWidth={r * 1.35} strokeLinecap="round" opacity={bodyOpacity} />
                    <circle cx={P(r * 0.8, -shoulderW * 1.12)[0]} cy={P(r * 0.8, -shoulderW * 1.12)[1]} r={r * 0.34} fill={color} opacity={mainOpacity} />
                    <circle cx={P(r * 0.8, shoulderW * 1.12)[0]} cy={P(r * 0.8, shoulderW * 1.12)[1]} r={r * 0.34} fill={color} opacity={mainOpacity} />
                    {sitting ? (
                      <>
                        <line x1={P(-r * 1.2, -legOff)[0]} y1={P(-r * 1.2, -legOff)[1]} x2={P(r * 0.6, -legOff * 1.5)[0]} y2={P(r * 0.6, -legOff * 1.5)[1]} stroke={color} strokeWidth={r * 0.5} strokeLinecap="round" opacity={mainOpacity} />
                        <line x1={P(-r * 1.2, legOff)[0]} y1={P(-r * 1.2, legOff)[1]} x2={P(r * 0.6, legOff * 1.5)[0]} y2={P(r * 0.6, legOff * 1.5)[1]} stroke={color} strokeWidth={r * 0.5} strokeLinecap="round" opacity={mainOpacity} />
                        <circle cx={P(r * 0.9, -legOff * 1.6)[0]} cy={P(r * 0.9, -legOff * 1.6)[1]} r={r * 0.3} fill={color} opacity={mainOpacity} />
                        <circle cx={P(r * 0.9, legOff * 1.6)[0]} cy={P(r * 0.9, legOff * 1.6)[1]} r={r * 0.3} fill={color} opacity={mainOpacity} />
                      </>
                    ) : (
                      <>
                        <line x1={P(-r * 1.5, -legOff)[0]} y1={P(-r * 1.5, -legOff)[1]} x2={P(-r * 2.6, -legOff)[0]} y2={P(-r * 2.6, -legOff)[1]} stroke={color} strokeWidth={r * 0.5} strokeLinecap="round" opacity={mainOpacity} />
                        <line x1={P(-r * 1.5, legOff)[0]} y1={P(-r * 1.5, legOff)[1]} x2={P(-r * 2.6, legOff)[0]} y2={P(-r * 2.6, legOff)[1]} stroke={color} strokeWidth={r * 0.5} strokeLinecap="round" opacity={mainOpacity} />
                        <circle cx={P(-r * 2.7, -legOff)[0]} cy={P(-r * 2.7, -legOff)[1]} r={r * 0.3} fill={color} opacity={mainOpacity} />
                        <circle cx={P(-r * 2.7, legOff)[0]} cy={P(-r * 2.7, legOff)[1]} r={r * 0.3} fill={color} opacity={mainOpacity} />
                      </>
                    )}
                    <circle cx={headC[0]} cy={headC[1]} r={r * 0.8} fill={color} fillOpacity={0.9} stroke={color} strokeWidth={Math.max(2, w / 720)} />
                    {lying && char.lyingFace === "up" && (
                      <circle cx={headC[0]} cy={headC[1]} r={r * 0.42} fill={amber} stroke="#1c1c1e" strokeWidth={Math.max(1, w / 900)} />
                    )}
                    {lying && char.lyingFace === "down" && (
                      <path d={`M ${headC[0] - r * 0.5} ${headC[1] + r * 0.3} q ${r * 0.5} ${r * 0.55} ${r * 1.0} 0`} stroke="#1c1c1e" strokeWidth={Math.max(2, r * 0.18)} fill="none" strokeLinecap="round" />
                    )}
                    {lying && (char.lyingFace === "left" || char.lyingFace === "right") && (() => {
                      const side = char.lyingFace === "left" ? -1 : 1;
                      const tip = [headC[0] + pxd * side * r * 1.05, headC[1] + pyd * side * r * 1.05];
                      const b1 = [headC[0] + pxd * side * r * 0.3 + fx * r * 0.42, headC[1] + pyd * side * r * 0.3 + fy * r * 0.42];
                      const b2 = [headC[0] + pxd * side * r * 0.3 - fx * r * 0.42, headC[1] + pyd * side * r * 0.3 - fy * r * 0.42];
                      return <polygon points={`${pt(tip)} ${pt(b1)} ${pt(b2)}`} fill={amber} stroke="#1c1c1e" strokeWidth={Math.max(1, w / 900)} />;
                    })()}
                    {!lying && (() => {
                      const tip = [headC[0] + fx * r * 0.92, headC[1] + fy * r * 0.92];
                      const b1 = [headC[0] + pxd * r * 0.42, headC[1] + pyd * r * 0.42];
                      const b2 = [headC[0] - pxd * r * 0.42, headC[1] - pyd * r * 0.42];
                      return <polygon points={`${pt(tip)} ${pt(b1)} ${pt(b2)}`} fill={amber} stroke="#1c1c1e" strokeWidth={Math.max(1, w / 900)} />;
                    })()}
                    <g onPointerDown={handlePointerDown("char", index)} className="blocking-marker">
                      <circle
                        cx={cx}
                        cy={cy}
                        r={r * 2.2}
                        fill={color}
                        fillOpacity={isActive ? 0.18 : 0.08}
                        stroke="transparent"
                        strokeWidth={0}
                      />
                    </g>
                    <circle
                      cx={headC[0]}
                      cy={headC[1]}
                      r={r * 1.05}
                      fill="transparent"
                      stroke={isActive ? color : "transparent"}
                      strokeWidth={Math.max(2, w / 700)}
                      onPointerDown={handlePointerDown("rot", index)}
                      className="blocking-rot"
                    />
                    {lying && (
                      <text
                        x={headC[0]}
                        y={headC[1] - r * 1.5}
                        fontSize={fontSize * 0.85}
                        fill="#ffffff"
                        textAnchor="middle"
                        stroke="#000"
                        strokeWidth={Math.max(2, fontSize / 12)}
                        paintOrder="stroke"
                        fontWeight="bold"
                        pointerEvents="none"
                      >
                        {faceTag}
                      </text>
                    )}
                    <text
                      x={cx}
                      y={headC[1] + r * 2.6}
                      fontSize={fontSize}
                      fill={color}
                      textAnchor="middle"
                      stroke="#000"
                      strokeWidth={Math.max(2, fontSize / 12)}
                      paintOrder="stroke"
                      fontWeight="bold"
                      pointerEvents="none"
                    >
                      {char.name}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
          )}
          <div className="blocking-side">
            <div className="blocking-hint">
              <Move size={13} /> 拖身体＝移动站位 <RotateCw size={13} /> 拖头部黄标＝转朝向（躺姿＝转头朝方向）
              <div className="blocking-hint-sub">人形符号：圆头+黄色面标＝面朝方向；躺姿沿身体长轴摆，仰卧＝头上有黄圆、俯卧＝黑弧、侧躺＝黄三角指向脸侧；侧栏可调姿势/头向/面向</div>
            </div>
            {characters.map((char, index) => (
              <div
                key={`side-${index}`}
                className={`blocking-item ${index === selected ? "is-active" : ""}`}
                onClick={() => setSelected(index)}
              >
                <div className="blocking-item-head">
                  <span className="blocking-dot" style={{ background: PALETTE[index % PALETTE.length] }} />
                  <strong>{char.name}</strong>
                  <span className="blocking-pos">
                    画面 {char.x}%,{char.y}% · 平面 {char.floorX}%,{char.floorY}% ·{" "}
                    {char.pose === "lying"
                      ? `头朝${directionLabel(char.headDirection ?? char.rotation)} · ${
                          LYING_FACE_OPTIONS.find((o) => o.value === (char.lyingFace || "up"))?.label || "仰卧（脸朝上）"
                        }`
                      : `朝${directionLabel(char.rotation)}`}
                  </span>
                </div>
                <div className="blocking-item-row">
                  <select
                    className="select compact"
                    value={char.pose}
                    onChange={(event) =>
                      setCharacters((prev) =>
                        prev.map((item, i) => {
                          if (i !== index) return item;
                          const pose = event.target.value;
                          if (pose === "lying" && (item.headDirection === null || item.headDirection === undefined)) {
                            return {
                              ...item,
                              pose,
                              headDirection: item.rotation,
                              floorHeadDirection: item.floorRotation ?? item.rotation,
                              lyingFace: item.lyingFace || "up",
                            };
                          }
                          return { ...item, pose };
                        }),
                      )
                    }
                  >
                    {POSE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="select compact"
                    value={char.depth}
                    onChange={(event) =>
                      setCharacters((prev) =>
                        prev.map((item, i) => (i === index ? { ...item, depth: event.target.value } : item)),
                      )
                    }
                  >
                    {DEPTH_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="blocking-door-toggle" title="勾选后该人物必须画在门洞内偏深处（内间），保存时坐标会被几何约束进门洞区域">
                  <input
                    type="checkbox"
                    checked={Boolean(char.insideDoor)}
                    onChange={(event) =>
                      setCharacters((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, insideDoor: event.target.checked } : item,
                        ),
                      )
                    }
                  />
                  门内人物（内间深处，透过门洞看到的较小身影）
                </label>
                {char.pose === "lying" ? (
                  <>
                    <select
                      className="select compact blocking-face-select"
                      value={char.lyingFace || "up"}
                      onChange={(event) =>
                        setCharacters((prev) =>
                          prev.map((item, i) => (i === index ? { ...item, lyingFace: event.target.value } : item)),
                        )
                      }
                    >
                      {LYING_FACE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <div className="blocking-slider-row">
                      <span className="blocking-slider-label">头朝</span>
                      <input
                        type="range"
                        min="0"
                        max="359"
                        value={char.headDirection ?? char.rotation}
                        onChange={(event) => {
                          const value = Number(event.target.value);
                          setCharacters((prev) =>
                            prev.map((item, i) =>
                              i === index
                                ? { ...item, headDirection: value, floorHeadDirection: value, rotation: value, floorRotation: value }
                                : item,
                            ),
                          );
                        }}
                      />
                      <span className="blocking-slider-value">{directionLabel(char.headDirection ?? char.rotation)}</span>
                    </div>
                  </>
                ) : (
                  <div className="blocking-slider-row">
                    <span className="blocking-slider-label">面朝</span>
                    <input
                      type="range"
                      min="0"
                      max="359"
                      value={char.rotation}
                      onChange={(event) =>
                        setCharacters((prev) =>
                          prev.map((item, i) =>
                            i === index
                              ? { ...item, rotation: Number(event.target.value), floorRotation: Number(event.target.value) }
                              : item,
                          ),
                        )
                      }
                    />
                    <span className="blocking-slider-value">{directionLabel(char.rotation)}</span>
                  </div>
                )}
                <div className="blocking-slider-row">
                  <span className="blocking-slider-label">离地</span>
                  <input
                    type="range"
                    min="0"
                    max="3"
                    step="0.05"
                    value={char.h || 0}
                    onChange={(event) =>
                      setCharacters((prev) =>
                        prev.map((item, i) => (i === index ? { ...item, h: Number(event.target.value) } : item)),
                      )
                    }
                  />
                  <span className="blocking-slider-value">{(char.h || 0).toFixed(2)}米</span>
                </div>
              </div>
            ))}
            {anchors.length > 0 && (
              <>
                <div className="blocking-side-title">参照物（拖动＝移动 · Shift拖＝旋转 · 侧栏精调朝向）</div>
                {anchors.map((anchor, index) => (
                  <div
                    key={`anchor-${index}`}
                    className="blocking-item"
                    style={{ opacity: 0.92 }}
                  >
                    <div className="blocking-item-head">
                      <strong>{anchor.name}</strong>
                      <span className="blocking-pos">
                        {anchor.type || "自动识别"} ·{" "}
                        {Array.isArray(anchor.size) && anchor.size.length === 3
                          ? `${anchor.size[0]}×${anchor.size[1]}×${anchor.size[2]}m`
                          : "默认尺寸"}{" "}
                        · 平面 {anchor.floorX}%,{anchor.floorY}%
                      </span>
                      <button
                        className="icon-button blocking-anchor-delete"
                        title="删除该参照物（视觉模型误检、图中实际没有的物件删掉后不再参与合成与校验）"
                        onClick={() =>
                          setAnchors((prev) => prev.filter((_, i) => i !== index))
                        }
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="blocking-slider-row">
                      <span className="blocking-slider-label">朝向</span>
                      <input
                        type="range"
                        min="0"
                        max="359"
                        value={anchor.rotation ?? 0}
                        onChange={(event) =>
                          setAnchors((prev) =>
                            prev.map((item, i) => (i === index ? { ...item, rotation: Number(event.target.value) } : item)),
                          )
                        }
                      />
                      <span className="blocking-slider-value">{directionLabel(anchor.rotation ?? 0)}</span>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
        {error && <div className="blocking-error">{error}</div>}
        <div className="blocking-foot">
          <span className="blocking-foot-note">
            {busy
              ? "正在提交新布局…"
              : "保存后在后台按新站位重新合成位置图（约 10-30 分钟），可直接关闭本窗口，进度看任务日志，合完自动回到确认弹窗"}
          </span>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : null}
            {busy ? "提交中…" : "保存并重新合成"}
          </button>
        </div>
      </div>
    </div>
  );
}
