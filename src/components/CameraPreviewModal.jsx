import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { X, Play, Pause, Loader2, Clapperboard, RotateCw, Video } from "lucide-react";
import { api } from "../api.js";
import { mediaUrl } from "../lib/url.js";
import {
  PALETTE,
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  worldFromPercent,
  charFloor,
  anchorFloor,
  buildGroundGroup,
  addLights,
  loadBackdropSprite,
} from "../three/sceneBuilder.js";
import {
  RECORD_MIME_CANDIDATES,
  findPositionImage,
  stateAtTime,
  applyCameraState,
} from "../three/cameraAnim.js";
import { migrateLayoutProjection } from "../../shared/layoutProjection.js";

const MOVE_OPTIONS = ["固定", "推近", "拉远", "左移", "右移", "上摇", "下摇", "环绕", "跟拍"];

export default function CameraPreviewModal({ jobId, segment, segmentIndex, images, onClose }) {
  const [plan, setPlan] = useState(null);
  const [generating, setGenerating] = useState(true);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(true);
  const [time, setTime] = useState(0);
  const [selectedShot, setSelectedShot] = useState(0);
  const [exportStage, setExportStage] = useState("");
  const [savedRef, setSavedRef] = useState(null);
  const mainMountRef = useRef(null);
  const miniMountRef = useRef(null);
  const engineRef = useRef(null);
  const planRef = useRef(null);
  const timeRef = useRef(0);
  const playingRef = useRef(true);
  const recordingRef = useRef(false);
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);

  const positionImage = findPositionImage(images, segment?.scene);
  // 旧透视投影布局迁移到线性映射（画面坐标为锚），3D 预演摆位才与位置图画面一致
  const layout = migrateLayoutProjection(positionImage?.blockingLayout) || null;
  const sceneImage = positionImage?.blockingSceneImageId
    ? images.find((item) => item.id === positionImage.blockingSceneImageId)
    : null;
  const duration = Math.min(60, Math.max(3, Number(segment?.durationSeconds) || 10));
  const targetNames = [
    ...(layout?.characters || []).map((item) => item.name),
    ...(layout?.anchors || []).map((item) => item.name),
    "场景中心",
  ];

  useEffect(() => {
    if (!layout) {
      setGenerating(false);
      setError("找不到带布局数据的位置关系图——请先跑一次任务生成位置图（或删除旧位置图重跑，新版才有布局数据）");
      return;
    }
    if (positionImage && positionImage.humanConfirmed !== true) {
      setGenerating(false);
      setError("位置关系图尚未人工确认——请先在位置图面板确认人物关系/场景站位后，再进行 3D 运镜预演");
      return;
    }
    const label = String(positionImage?.label || "");
    if (positionImage && label.includes("校验未过")) {
      setGenerating(false);
      setError("该位置关系图自动视觉校验未通过（站位/人数/朝向不可信），请删除后重新生成一张位置图再预演（或编辑布局确认无误）");
      return;
    }
    let disposed = false;
    (async () => {
      try {
        if (jobId) {
          const saved = await api.getCameraPlan(jobId, segmentIndex);
          if (disposed) return;
          if (saved?.refFile) setSavedRef(saved.refFile);
          if (saved?.plan?.shots?.length) {
            setPlan(saved.plan);
            planRef.current = saved.plan;
            setGenerating(false);
            return;
          }
        }
        const result = await api.generateCameraPlan({ segment, layout });
        if (disposed) return;
        setPlan(result.plan);
        planRef.current = result.plan;
      } catch (err) {
        if (!disposed) setError(`生成运镜方案失败：${err.message}`);
      } finally {
        if (!disposed) setGenerating(false);
      }
    })();
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    planRef.current = plan;
  }, [plan]);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);
  useEffect(() => {
    timeRef.current = time;
  }, [time]);

  useEffect(() => {
    if (!layout) return undefined;
    const mainMount = mainMountRef.current;
    const miniMount = miniMountRef.current;
    if (!mainMount || !miniMount) return undefined;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x14181d);
    scene.fog = new THREE.Fog(0x14181d, 18, 34);
    addLights(scene);
    scene.add(buildGroundGroup());
    if (sceneImage?.url) {
      loadBackdropSprite(scene, sceneImage.url, { opacity: 0.22 });
    }

    const mannequins = [];
    (layout.characters || []).forEach((char, index) => {
      const group = buildMannequin(PALETTE[index % PALETTE.length]);
      poseMannequin(group, char);
      const floor = charFloor(char);
      const pos = worldFromPercent(floor.x, floor.y, char.h || 0);
      group.position.set(pos.x, pos.y, pos.z);
      scene.add(group);
      mannequins.push(group);
    });
    (layout.anchors || []).forEach((anchor) => {
      const group = buildAnchorGroup(anchor);
      const floor = anchorFloor(anchor);
      const pos = worldFromPercent(floor.x, floor.y, 0);
      group.position.set(pos.x, 0, pos.z);
      scene.add(group);
    });

    const shotCamera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
    const indicator = new THREE.Group();
    const camBody = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.14, 0.32),
      new THREE.MeshBasicMaterial({ color: 0xffd60a }),
    );
    const camNose = new THREE.Mesh(
      new THREE.ConeGeometry(0.09, 0.22, 10),
      new THREE.MeshBasicMaterial({ color: 0xffd60a }),
    );
    camNose.rotation.x = -Math.PI / 2;
    camNose.position.z = -0.24;
    indicator.add(camBody, camNose);
    indicator.traverse((node) => node.layers.set(1));
    scene.add(indicator);

    const mainRenderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    mainRenderer.setSize(1280, 720);
    mainRenderer.setPixelRatio(1);
    mainRenderer.domElement.style.width = "100%";
    mainRenderer.domElement.style.height = "auto";
    mainRenderer.domElement.style.display = "block";
    mainMount.appendChild(mainRenderer.domElement);

    const miniRenderer = new THREE.WebGLRenderer({ antialias: true });
    miniRenderer.setSize(216, 122);
    miniRenderer.domElement.style.width = "100%";
    miniRenderer.domElement.style.height = "auto";
    miniRenderer.domElement.style.display = "block";
    miniMount.appendChild(miniRenderer.domElement);
    const directorCamera = new THREE.PerspectiveCamera(46, 216 / 122, 0.1, 100);
    // 导演全景＝正上方俯视：与俯视平面图/floor 坐标同向（上=深处、右=x大），零透视干扰；
    // 运镜小窗（主视图）仍按 camera plan 的方位角走，不受影响
    directorCamera.position.set(0, 10.5, 1.4);
    directorCamera.lookAt(0, 0, 0);
    directorCamera.layers.enable(1);
    const miniControls = new OrbitControls(directorCamera, miniRenderer.domElement);
    miniControls.target.set(0, 0, 0);
    miniControls.enableDamping = true;
    miniControls.dampingFactor = 0.1;
    miniControls.maxPolarAngle = Math.PI / 2.1;
    miniControls.minDistance = 3;
    miniControls.maxDistance = 18;

    const engine = { scene, shotCamera, indicator, mainRenderer, miniRenderer, directorCamera, miniControls, disposed: false };
    engineRef.current = engine;
    let lastStamp = performance.now();

    const finishRecording = () => {
      recordingRef.current = false;
      setPlaying(false);
      playingRef.current = false;
      try {
        recorderRef.current?.stop();
      } catch {
        // 录制器已停止。
      }
    };

    const loop = (stamp) => {
      if (engine.disposed) return;
      const dt = Math.min(0.1, (stamp - lastStamp) / 1000);
      lastStamp = stamp;
      const currentPlan = planRef.current;
      if (currentPlan) {
        const total = currentPlan.duration || duration;
        if (playingRef.current) {
          let next = timeRef.current + dt;
          if (next >= total) {
            if (recordingRef.current) {
              next = total;
              finishRecording();
            } else {
              next = 0;
            }
          }
          timeRef.current = next;
          setTime(next);
        }
        const frame = stateAtTime(currentPlan, timeRef.current);
        if (frame) {
          applyCameraState(shotCamera, frame.state, layout);
          shotCamera.updateMatrixWorld();
          indicator.position.copy(shotCamera.position);
          indicator.quaternion.copy(shotCamera.quaternion);
        }
      }
      miniControls.update();
      mainRenderer.render(scene, shotCamera);
      miniRenderer.render(scene, directorCamera);
      engine.raf = requestAnimationFrame(loop);
    };
    engine.raf = requestAnimationFrame(loop);

    return () => {
      engine.disposed = true;
      cancelAnimationFrame(engine.raf);
      miniControls.dispose();
      mainRenderer.dispose();
      miniRenderer.dispose();
      // 归还 WebGL 上下文，防反复开关面板耗尽上下文后黑屏（本组件每次开双份上下文）。
      mainRenderer.forceContextLoss();
      miniRenderer.forceContextLoss();
      if (mainRenderer.domElement.parentNode === mainMount) mainMount.removeChild(mainRenderer.domElement);
      if (miniRenderer.domElement.parentNode === miniMount) miniMount.removeChild(miniRenderer.domElement);
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(layout), sceneImage?.url]);

  const regenerate = async () => {
    setGenerating(true);
    setError("");
    try {
      const result = await api.generateCameraPlan({ segment, layout });
      setPlan(result.plan);
      planRef.current = result.plan;
      setTime(0);
      timeRef.current = 0;
      setPlaying(true);
      setSelectedShot(0);
    } catch (err) {
      setError(`重新生成失败：${err.message}`);
    } finally {
      setGenerating(false);
    }
  };

  const updateShot = (shotIndex, patch) => {
    setPlan((prev) => {
      if (!prev) return prev;
      const shots = prev.shots.map((shot, i) => {
        if (i !== shotIndex) return shot;
        const next = { ...shot, ...patch };
        if (next.move === "固定") next.to = { ...next.from };
        if (patch.from && next.move !== "固定") {
          next.to = { ...next.to, target: next.from.target };
        }
        return next;
      });
      return { ...prev, shots };
    });
  };

  const startExport = () => {
    if (!jobId || !plan) return;
    if (typeof window.MediaRecorder === "undefined") {
      setError("当前浏览器不支持 MediaRecorder 录制，请换 Chrome/Edge 最新版");
      return;
    }
    const mime = RECORD_MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type));
    if (!mime) {
      setError("当前浏览器不支持录制为 mp4/webm");
      return;
    }
    const ext = mime.startsWith("video/mp4") ? ".mp4" : ".webm";
    const canvas = engineRef.current?.mainRenderer?.domElement;
    if (!canvas) return;
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
    chunksRef.current = [];
    recorder.ondataavailable = (event) => {
      if (event.data?.size) chunksRef.current.push(event.data);
    };
    recorder.onstop = async () => {
      const blob = new Blob(chunksRef.current, { type: mime });
      setExportStage("上传中…");
      try {
        const fileName = `camera_seg_${String(segmentIndex + 1).padStart(2, "0")}${ext}`;
        await api.uploadCameraRef(jobId, segmentIndex, new File([blob], fileName, { type: mime }), plan);
        setSavedRef(fileName);
        setExportStage("");
      } catch (err) {
        setError(`预演视频上传失败：${err.message}`);
        setExportStage("");
      }
    };
    recorderRef.current = recorder;
    recordingRef.current = true;
    setTime(0);
    timeRef.current = 0;
    setPlaying(true);
    playingRef.current = true;
    setExportStage("录制中…");
    recorder.start(250);
  };

  const currentFrame = plan ? stateAtTime(plan, time) : null;
  const activeShotIndex = currentFrame
    ? plan.shots.findIndex((shot) => shot === currentFrame.shot)
    : selectedShot;
  const editShot = plan?.shots?.[Math.min(selectedShot, (plan?.shots?.length || 1) - 1)] || null;

  const jumpTo = (shotIndex, shot) => {
    setSelectedShot(shotIndex);
    setTime(shot.startSec);
    timeRef.current = shot.startSec;
  };

  return (
    <div className="image-preview-modal">
      <div className="image-preview-card camera-preview-card">
        <div className="image-preview-head">
          <strong>
            3D白膜预演
          </strong>
          <div className="camera-preview-head-actions">
            {savedRef && <span className="camera-saved-chip">已挂运镜参考：{savedRef}</span>}
            <button className="icon-button" title="关闭" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="camera-preview-segmentbar">
          <span className="camera-preview-seg-badge">正在预演 · 第 {segmentIndex + 1} 段</span>
          {segment?.title ? <span className="camera-preview-seg-title">{segment.title}</span> : null}
          {segment?.scene ? <span className="camera-preview-seg-scene">场景「{segment.scene}」</span> : null}
        </div>
        {error && <div className="camera-preview-error">{error}</div>}
        {!layout ? (
          <div className="blocking-empty">{error || "缺少布局数据"}</div>
        ) : (
          <>
            <div className="camera-preview-position-hint">
              {positionImage?.blockingSceneImageId
                ? (() => {
                    const sceneImg = images.find((item) => item.id === positionImage.blockingSceneImageId);
                    return `运镜参考位置图：「${positionImage?.label || "（未命名）"}」${sceneImg?.label ? `（场景：${sceneImg.label}）` : ""}`;
                  })()
                : `运镜参考位置图：「${positionImage?.label || "（未命名）"}」`}
            </div>
            <div className="camera-preview-layout">
            <div className="camera-preview-stage">
              <div ref={mainMountRef} className="camera-preview-main" />
              <div className="camera-preview-mini">
                <div className="camera-preview-mini-label">导演视角（可拖动）</div>
                <div ref={miniMountRef} />
              </div>
              <div className="camera-preview-hud">
                {currentFrame ? (
                  <>
                    <span>{currentFrame.shot.camera} · {currentFrame.shot.move}</span>
                    <span>
                      {time.toFixed(1)}s / {plan.duration.toFixed(1)}s
                    </span>
                  </>
                ) : (
                  <span>生成运镜方案中…</span>
                )}
              </div>
            </div>
            <div className="camera-preview-compare">
              {positionImage ? (
                <div className="camera-preview-compare-item">
                  <span className="camera-preview-compare-label">
                    2D 位置图成品（{positionImage.label || "位置关系图"}）
                  </span>
                  <img src={mediaUrl(positionImage.url)} alt={positionImage.label || "位置关系图"} />
                </div>
              ) : (
                <div className="camera-preview-compare-item is-empty">
                  <span className="camera-preview-compare-label">没有找到本场景的 2D 位置图成品</span>
                </div>
              )}
              {positionImage?.blockingAnnotatedImageId &&
                images.find((item) => item.id === positionImage.blockingAnnotatedImageId) && (
                  <details className="camera-preview-compare-item is-annotated">
                    <summary>站位标注底图（3D 白膜的摆放依据）</summary>
                    <img
                      src={mediaUrl(images.find((item) => item.id === positionImage.blockingAnnotatedImageId).url)}
                      alt="站位标注底图"
                    />
                  </details>
                )}
            </div>
            <div className="camera-preview-controls">
              <button
                className="secondary-button compact-action"
                disabled={!plan}
                onClick={() => setPlaying((prev) => !prev)}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
                {playing ? "暂停" : "播放"}
              </button>
              <input
                type="range"
                className="camera-preview-scrub"
                min={0}
                max={plan?.duration || duration}
                step={0.05}
                value={time}
                disabled={!plan}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setTime(next);
                  timeRef.current = next;
                }}
              />
              <button
                className="secondary-button compact-action"
                disabled={generating || !layout}
                title="把机位描述重新交给大模型生成相机关键帧"
                onClick={regenerate}
              >
                {generating ? <Loader2 size={14} className="spin" /> : <RotateCw size={14} />}
                重新生成运镜
              </button>
              <button
                className="secondary-button compact-action camera-export-button"
                disabled={!plan || !jobId || generating || Boolean(exportStage)}
                title={
                  jobId
                    ? "播放一遍并录制为视频，保存到任务目录（渲染时自动作为本段运镜参考）"
                    : "需要先创建任务才能把预演挂为运镜参考"
                }
                onClick={startExport}
              >
                {exportStage ? <Loader2 size={14} className="spin" /> : <Video size={14} />}
                {exportStage || "导出并设为运镜参考"}
              </button>
            </div>
            <div className="camera-preview-shots">
              {(plan?.shots || []).map((shot, index) => (
                <button
                  key={`${shot.camera}-${index}`}
                  className={`camera-shot-chip ${index === activeShotIndex ? "active" : ""} ${
                    index === selectedShot ? "selected" : ""
                  }`}
                  onClick={() => jumpTo(index, shot)}
                >
                  <strong>{shot.camera}</strong>
                  <span>
                    {shot.startSec.toFixed(1)}–{shot.endSec.toFixed(1)}s · {shot.move} · →{shot.from.target}
                  </span>
                </button>
              ))}
            </div>
            {editShot && (
              <div className="camera-shot-editor">
                <div className="camera-shot-editor-head">
                  <Clapperboard size={14} />
                  <strong>{editShot.camera}</strong>
                  <span className="detail-sub">
                    {editShot.startSec.toFixed(1)}–{editShot.endSec.toFixed(1)}s
                  </span>
                  <select
                    className="text-input compact camera-move-select"
                    value={editShot.move}
                    onChange={(event) => updateShot(selectedShot, { move: event.target.value })}
                  >
                    {MOVE_OPTIONS.map((move) => (
                      <option key={move} value={move}>
                        {move}
                      </option>
                    ))}
                  </select>
                  {editShot.note && <span className="camera-shot-note">{editShot.note}</span>}
                </div>
                <div className="camera-state-grid">
                  {["from", "to"].map((key) => {
                    const state = editShot[key] || editShot.from;
                    const locked = key === "to" && editShot.move === "固定";
                    return (
                      <div key={key} className={`camera-state-col ${locked ? "locked" : ""}`}>
                        <span className="camera-state-title">
                          {key === "from" ? "起始" : "结束"}
                          {locked ? "（固定镜头）" : ""}
                        </span>
                        <label className="camera-field">
                          <span>对准</span>
                          <select
                            disabled={locked}
                            value={state.target}
                            onChange={(event) =>
                              updateShot(selectedShot, {
                                [key]: { ...state, target: event.target.value },
                              })
                            }
                          >
                            {targetNames.map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </select>
                        </label>
                        {[
                          ["azimuth", "方位角", 0, 360, 5, "°"],
                          ["distance", "距离", 0.7, 14, 0.1, "m"],
                          ["height", "机高", 0.15, 8, 0.05, "m"],
                          ["fov", "视场", 18, 85, 1, "°"],
                        ].map(([field, label, min, max, step, unit]) => (
                          <label key={field} className="camera-field">
                            <span>{label}</span>
                            <input
                              type="range"
                              disabled={locked}
                              min={min}
                              max={max}
                              step={step}
                              value={state[field]}
                              onChange={(event) =>
                                updateShot(selectedShot, {
                                  [key]: { ...state, [field]: Number(event.target.value) },
                                })
                              }
                            />
                            <em>
                              {state[field]}
                              {unit}
                            </em>
                          </label>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            )} 
          </div>
          </>
        )}
      </div>
    </div>
  );
}
