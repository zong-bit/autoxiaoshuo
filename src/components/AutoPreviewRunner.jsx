import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { Video, Loader2, CircleStop } from "lucide-react";
import { api } from "../api.js";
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
import { findPositionImage, stateAtTime, applyCameraState, pickRecordMime } from "../three/cameraAnim.js";
import { migrateLayoutProjection } from "../../shared/layoutProjection.js";

const TOGGLE_KEY = "workbench-auto-camera-preview";

function recordPreview({ plan, layout, sceneImageUrl, duration, mime }) {
  return new Promise((resolve, reject) => {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x14181d);
    scene.fog = new THREE.Fog(0x14181d, 18, 34);
    addLights(scene);
    scene.add(buildGroundGroup());
    if (sceneImageUrl) loadBackdropSprite(scene, sceneImageUrl, { opacity: 0.22 });
    (layout.characters || []).forEach((char, index) => {
      const group = buildMannequin(PALETTE[index % PALETTE.length]);
      poseMannequin(group, char);
      const floor = charFloor(char);
      const pos = worldFromPercent(floor.x, floor.y, char.h || 0);
      group.position.set(pos.x, pos.y, pos.z);
      scene.add(group);
    });
    (layout.anchors || []).forEach((anchor) => {
      const group = buildAnchorGroup(anchor);
      const floor = anchorFloor(anchor);
      const pos = worldFromPercent(floor.x, floor.y, 0);
      group.position.set(pos.x, 0, pos.z);
      scene.add(group);
    });
    const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(1280, 720);
    renderer.setPixelRatio(1);
    let recorder;
    try {
      const stream = renderer.domElement.captureStream(30);
      recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
    } catch (err) {
      renderer.dispose();
      renderer.forceContextLoss();
      reject(err);
      return;
    }
    const chunks = [];
    let stopped = false;
    let raf = 0;
    let elapsed = 0;
    let last = performance.now();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(raf);
      try {
        recorder.stop();
      } catch {
        // 已停止。
      }
    };
    recorder.ondataavailable = (event) => {
      if (event.data?.size) chunks.push(event.data);
    };
    recorder.onstop = () => {
      renderer.dispose();
      renderer.forceContextLoss();
      resolve(new Blob(chunks, { type: mime }));
    };
    const loop = (now) => {
      if (stopped) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      elapsed += dt;
      const frame = stateAtTime(plan, Math.min(elapsed, duration));
      if (frame) applyCameraState(camera, frame.state, layout);
      renderer.render(scene, camera);
      if (elapsed >= duration) {
        stop();
        return;
      }
      raf = requestAnimationFrame(loop);
    };
    recorder.start(250);
    raf = requestAnimationFrame(loop);
    setTimeout(stop, (duration + 8) * 1000);
  });
}

export default function AutoPreviewRunner({ jobId, job, generating, images }) {
  const [enabled, setEnabled] = useState(() => localStorage.getItem(TOGGLE_KEY) !== "0");
  const [status, setStatus] = useState("");
  const [doneCount, setDoneCount] = useState(0);
  const [skippedCount, setSkippedCount] = useState(0);
  const busyRef = useRef(false);
  const handledRef = useRef(new Set());

  const running = Boolean(jobId) && (generating || job?.status === "running");

  useEffect(() => {
    handledRef.current = new Set();
    busyRef.current = false;
    setDoneCount(0);
    setSkippedCount(0);
    setStatus("");
  }, [jobId]);

  useEffect(() => {
    if (!enabled || !running || busyRef.current) return;
    if (typeof window.MediaRecorder === "undefined" || !pickRecordMime()) return;
    const segments = job?.segments || [];
    if (!segments.length) return;
    const startIndex = Math.max(0, Number(job?.options?.startIndex) || 0);
    const renderedIndexes = new Set(
      (job?.results || [])
        .filter((item) => item?.videoUrl && Number(item.segmentIndex))
        .map((item) => Number(item.segmentIndex) - 1),
    );
    let target = null;
    let layout = null;
    let sceneImage = null;
    const awaitingImageIds = new Set(
      (job?.awaitingPositionConfirms || (job?.awaitingPositionConfirm ? [job.awaitingPositionConfirm] : []))
        .map((item) => item?.imageId)
        .filter(Boolean),
    );
    for (let i = startIndex; i < segments.length; i += 1) {
      if (handledRef.current.has(i)) continue;
      if (renderedIndexes.has(i)) {
        handledRef.current.add(i);
        continue;
      }
      const pos = findPositionImage(images, segments[i].scene);
      if (!pos?.blockingLayout) continue;
      if (awaitingImageIds.has(pos.id)) continue;
      target = i;
      layout = migrateLayoutProjection(pos.blockingLayout);
      sceneImage = pos.blockingSceneImageId
        ? images.find((item) => item.id === pos.blockingSceneImageId) || null
        : null;
      break;
    }
    if (target == null) {
      setStatus((prev) => (/录制中/.test(prev) ? "" : prev));
      return;
    }
    busyRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        setStatus(`第 ${target + 1} 段运镜方案生成中…`);
        let plan = null;
        try {
          const saved = await api.getCameraPlan(jobId, target);
          if (saved?.plan?.shots?.length) plan = saved.plan;
        } catch {
          // 无已存方案则现场生成。
        }
        if (!plan) {
          const result = await api.generateCameraPlan({ segment: segments[target], layout });
          plan = result?.plan || null;
        }
        if (!plan?.shots?.length) throw new Error("未生成运镜方案");
        const mime = pickRecordMime();
        if (!mime) throw new Error("浏览器不支持录制");
        setStatus(`第 ${target + 1} 段预演录制中…（${Math.round(plan.duration)} 秒实时）`);
        const blob = await recordPreview({
          plan,
          layout,
          sceneImageUrl: sceneImage?.url || null,
          duration: plan.duration,
          mime,
        });
        const ext = mime.startsWith("video/mp4") ? ".mp4" : ".webm";
        const fileName = `camera_seg_${String(target + 1).padStart(2, "0")}${ext}`;
        await api.uploadCameraRef(
          jobId,
          target,
          new File([blob], fileName, { type: mime }),
          plan,
        );
        setStatus(`第 ${target + 1} 段预演已挂载（${fileName}）`);
      } catch (err) {
        setSkippedCount((prev) => prev + 1);
        setStatus(`第 ${target + 1} 段预演失败已跳过：${err.message}`);
      } finally {
        handledRef.current.add(target);
        setDoneCount(handledRef.current.size);
        busyRef.current = false;
        if (!cancelled) {
          setTimeout(() => setStatus((prev) => (/已挂载|已跳过/.test(prev) ? "" : prev)), 4000);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, running, jobId, images, job?.updatedAt, job?.awaitingPositionConfirms, job?.results?.length]);

  const toggle = () => {
    setEnabled((prev) => {
      const next = !prev;
      localStorage.setItem(TOGGLE_KEY, next ? "1" : "0");
      return next;
    });
  };

  if (!jobId || !job?.segments?.length) return null;

  return (
    <div className="auto-preview-chip">
      <button
        className={`auto-preview-toggle ${enabled ? "is-on" : ""}`}
        title="任务运行时自动为各段生成 3D 白膜运镜预演并挂为运镜参考（每段实时录制约等于段时长，比渲染快得多）"
        onClick={toggle}
      >
        {enabled ? <Video size={14} /> : <CircleStop size={14} />}
        自动3D预演 {enabled ? "开" : "关"}
      </button>
      {enabled && running && (
        <span className="auto-preview-status">
          {status || (doneCount ? `已处理 ${doneCount} 段` : "等待位置关系图…")}
          {skippedCount ? ` · 跳过 ${skippedCount}` : ""}
        </span>
      )}
    </div>
  );
}
