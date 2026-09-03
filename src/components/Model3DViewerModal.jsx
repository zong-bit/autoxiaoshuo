import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { Loader2, RotateCcw, Trash2, X } from "lucide-react";

// 轻量 3D 资产查看器：加载 TRELLIS 烘焙贴图 GLB（人物 1.75m / 场景 10m 已归一化），
// 自动取景，网格 1 格＝1m。上下文丢失（GPU 被占/驱动重置/浏览器上下文耗尽）会显式提示。
//
// 关键约束：stage 里的 canvas 是命令式挂载（appendChild），不是 React 管理的子节点。
// 因此 stage 的 React children 必须永远是「元素或 null」，绝不能是字符串（包括空串 ""）——
// React 会把字符串 children 当直接文本节点处理，一旦 children 从元素变成 ""
// （例如 `(loading || error) && <div/>` 在两者皆 falsy 时求值为 ""），
// 提交阶段就会执行 stage.textContent = ""，把 canvas 一并清空（表现为模型一闪而过变黑屏）。
export default function Model3DViewerModal({ title, glbUrl, kind, meta, onClose, onDelete }) {
  const mountRef = useRef(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [stats, setStats] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return undefined;
    setLoading(true);
    setError("");
    setStats("");
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (err) {
      setError(`WebGL 初始化失败：${err?.message || err}（浏览器可能禁用了硬件加速）`);
      setLoading(false);
      return undefined;
    }
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const width = mount.clientWidth || 640;
    const height = mount.clientHeight || 420;
    renderer.setSize(width, height);
    mount.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x20262d);
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 500);
    camera.position.set(3, 2.4, 4.2);
    camera.lookAt(0, 1, 0);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x33404d, 1.9));
    const dir = new THREE.DirectionalLight(0xffffff, 1.5);
    dir.position.set(4, 8, 5);
    scene.add(dir);
    const gridSpan = kind === "scene" ? 24 : 6;
    scene.add(new THREE.GridHelper(gridSpan, gridSpan, 0x4a5560, 0x363f49));
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    // 上下文丢失：canvas 变黑前拦下来给用户明确原因，而不是无提示黑屏。
    const onContextLost = (event) => {
      event.preventDefault();
      setError(
        "WebGL 上下文丢失：显卡被其他程序占用、显存不足或浏览器 3D 上下文耗尽。关闭弹窗稍等几秒再开，或关闭其他占显卡的页面/程序后点「重新加载」。",
      );
      setLoading(false);
    };
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      controls.update();
      renderer.render(scene, camera);
    };
    loop();
    let disposed = false;
    new GLTFLoader().load(
      glbUrl,
      (gltf) => {
        if (disposed) return;
        scene.add(gltf.scene);
        let meshCount = 0;
        let triCount = 0;
        gltf.scene.traverse((child) => {
          if (child.isMesh) {
            meshCount += 1;
            const g = child.geometry;
            if (g?.index) triCount += g.index.count / 3;
            else if (g?.attributes?.position) triCount += g.attributes.position.count / 3;
          }
        });
        if (!meshCount) {
          setError("模型加载成功但不包含可渲染网格（空 GLB）");
          setLoading(false);
          return;
        }
        setStats(`${meshCount} 网格 · ${Math.round(triCount)} 三角面`);
        const box = new THREE.Box3().setFromObject(gltf.scene);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z) || 1;
        const dist = ((maxDim / 2) / Math.tan((camera.fov * Math.PI) / 360)) * 1.45;
        camera.position.set(
          center.x + dist * 0.55,
          center.y + maxDim * 0.35,
          center.z + dist * 0.85,
        );
        controls.target.copy(center);
        controls.update();
        setLoading(false);
      },
      undefined,
      (err) => {
        if (disposed) return;
        setError(`GLB 加载失败：${err?.message || err}`);
        setLoading(false);
      },
    );
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      controls.dispose();
      renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
      renderer.dispose();
      // 归还 WebGL 上下文：浏览器全局上限约 16 个，不释放的话反复开关会把额度耗尽，之后新开的全部黑屏。
      renderer.forceContextLoss();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [glbUrl, kind, reloadKey]);

  const handleDelete = async () => {
    if (!window.confirm("确定删除这个 3D 资产缓存？重跑任务时会重新生成（首次约 8 分钟）。")) return;
    setDeleting(true);
    try {
      await onDelete();
      onClose();
    } catch (err) {
      window.alert(`删除失败：${err.message}`);
      setDeleting(false);
    }
  };

  const metaStats =
    kind === "character"
      ? `${meta?.heightMeters ?? "?"}m 身高 · ${meta?.faces ?? "?"} 面`
      : `${meta?.spanMeters ?? "?"}m 跨度 · ${meta?.heightMeters ?? "?"}m 高 · ${meta?.faces ?? "?"} 面`;

  return (
    <div
      className="model-viewer-modal"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="model-viewer-card">
        <div className="model-viewer-head">
          <strong>{title}</strong>
          <button className="icon-button" title="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="model-viewer-stage" ref={mountRef}>
          {/* 三元 + null：children 只能是元素或 null，绝不能是字符串（见文件头注释） */}
          {loading || error ? (
            <div className="model-viewer-loading">
              {loading ? (
                <>
                  <Loader2 size={22} className="spin" />
                  <span>正在加载 3D 模型…</span>
                </>
              ) : (
                <span className="model-viewer-error">{error}</span>
              )}
            </div>
          ) : null}
        </div>
        <div className="model-viewer-foot">
          <span className="model-viewer-meta">
            {error
              ? "模型未显示"
              : `${kind === "character" ? "人物白膜（TRELLIS 多视图重建）" : "场景白膜（TRELLIS 单图重建）"} · ${metaStats}${stats ? ` · ${stats}` : ""} · 拖动旋转 / 滚轮缩放`}
          </span>
          <span className="model-viewer-actions">
            {error ? (
              <button className="btn compact ghost" onClick={() => setReloadKey((k) => k + 1)}>
                <RotateCcw size={13} />
                重新加载
              </button>
            ) : null}
            <button
              className="btn compact danger"
              title="删除该 3D 资产缓存（不影响参考图本身）"
              onClick={handleDelete}
              disabled={deleting}
            >
              <Trash2 size={13} />
              {deleting ? "删除中…" : "删除 3D 资产"}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
