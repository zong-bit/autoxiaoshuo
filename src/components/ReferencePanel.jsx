import { useEffect, useRef, useState } from "react";
import { ImagePlus, Trash2, UploadCloud, Frame, Tag, Type, X, LayoutGrid, Box, Layers } from "lucide-react";
import { api } from "../api.js";
import { mediaUrl } from "../lib/url.js";
import BlockingEditor from "./BlockingEditor.jsx";
import Model3DViewerModal from "./Model3DViewerModal.jsx";

const KIND_OPTIONS = [
  { value: "character", label: "角色" },
  { value: "scene", label: "场景" },
  { value: "position", label: "位置关系" },
  { value: "blocking", label: "站位标注（合成输入，仅查看）" },
  { value: "prop", label: "道具" },
  { value: "grid", label: "九宫格" },
  { value: "startFrame", label: "起始帧" },
  { value: "lastFrame", label: "尾帧/连续性（兼容旧图）" },
  { value: "other", label: "其他" },
];

// 资产分类 Tab：按 kind 过滤（blocking 归入位置图，relationAnchor/lastFrame 归入其他）
const KIND_TABS = [
  { value: "all", label: "全部", match: () => true },
  { value: "character", label: "角色", match: (kind) => kind === "character" },
  { value: "scene", label: "场景", match: (kind) => kind === "scene" },
  { value: "position", label: "位置图", match: (kind) => kind === "position" || kind === "blocking" },
  { value: "other", label: "其他", match: (kind) => !["character", "scene", "position", "blocking"].includes(kind) },
];

// 白膜/TRELLIS/3D 摆位相关 UI 入口总开关（与 App.jsx 一致，默认隐藏）
const SHOW_TRELLIS_UI = false;

export default function ReferencePanel({ images, uploading, onUpload, onUpdate, onDelete, onRefresh }) {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [kindTab, setKindTab] = useState(() => localStorage.getItem("ref-panel-kind-tab") || "all");
  const [previewImage, setPreviewImage] = useState(null);
  const [editingLayout, setEditingLayout] = useState(null);
  // 3D 资产关联（imageId → {key, kind, glbUrl, meta}）：卡片 3D 标记的来源
  const [assets, setAssets] = useState({});
  const [viewing, setViewing] = useState(null);
  // 打开查看器瞬间的资产快照：弹窗期间 assets 轮询刷新不再改变 glbUrl，
  // 避免 effect 反复 cleanup 重跑导致模型"闪现后变黑"
  const [viewingAsset, setViewingAsset] = useState(null);
  // 资产集（整套图库＋3D 缓存快照）：一键保存/切换
  const [assetSets, setAssetSets] = useState([]);
  const [selectedSet, setSelectedSet] = useState("");
  const [savingSet, setSavingSet] = useState(false);
  const [newSetName, setNewSetName] = useState("");
  const [setBusy, setSetBusy] = useState("");
  const [setMsg, setSetMsg] = useState("");

  const activeTab = KIND_TABS.find((tab) => tab.value === kindTab) || KIND_TABS[0];
  const visibleImages = images.filter((image) => activeTab.match(image.kind));

  const refreshAssets = async () => {
    try {
      const payload = await api.listImageTrellisAssets();
      setAssets(payload.assets || {});
    } catch {}
  };

  useEffect(() => {
    refreshAssets();
    api
      .listAssetSets()
      .then((payload) => setAssetSets(payload.sets || []))
      .catch(() => setAssetSets([]));
  }, []);

  // 图库变化（上传/改名/删除）后延迟重查 3D 标记，改名换键即时生效
  useEffect(() => {
    const timer = setTimeout(() => refreshAssets(), 800);
    return () => clearTimeout(timer);
  }, [images]);

  const handleFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length) onUpload(files);
  };

  const deleteAsset = async (asset) => {
    await api.deleteTrellisAsset(asset.key, asset.kind);
    setAssets((prev) => {
      const next = { ...prev };
      for (const [id, item] of Object.entries(next)) {
        if (item.key === asset.key && item.kind === asset.kind) delete next[id];
      }
      return next;
    });
  };

  const saveSet = async () => {
    const name = newSetName.trim();
    if (!name) return;
    setSetBusy("save");
    setSetMsg("");
    try {
      const payload = await api.saveAssetSet(name);
      setAssetSets(payload.sets || []);
      setSelectedSet(name);
      setSavingSet(false);
      setNewSetName("");
      setSetMsg(`已保存资产集「${name}」`);
    } catch (error) {
      setSetMsg(`保存失败：${error.message}`);
    }
    setSetBusy("");
  };

  const updateSet = async () => {
    if (!selectedSet) return;
    if (!window.confirm(`用当前图库更新资产集「${selectedSet}」？该集旧快照将被覆盖。`)) return;
    setSetBusy("update");
    setSetMsg("");
    try {
      const payload = await api.saveAssetSet(selectedSet);
      setAssetSets(payload.sets || []);
      setSetMsg(`已更新资产集「${selectedSet}」`);
    } catch (error) {
      setSetMsg(`更新失败：${error.message}`);
    }
    setSetBusy("");
  };

  const applySet = async () => {
    if (!selectedSet) return;
    if (
      !window.confirm(
        `切换到资产集「${selectedSet}」？当前图库会被覆盖（没存进资产集的改动将丢失）。`,
      )
    )
      return;
    setSetBusy("apply");
    setSetMsg("");
    try {
      const payload = await api.applyAssetSet(selectedSet);
      setSetMsg(
        `已切换到「${payload.applied.name}」，${payload.restoredFiles} 个 3D 缓存文件已恢复`,
      );
      await onRefresh?.();
      refreshAssets();
    } catch (error) {
      setSetMsg(`切换失败：${error.message}`);
    }
    setSetBusy("");
  };

  const removeSet = async () => {
    if (!selectedSet) return;
    if (!window.confirm(`删除资产集「${selectedSet}」？只删快照，不影响当前图库。`)) return;
    setSetBusy("delete");
    setSetMsg("");
    try {
      const payload = await api.deleteAssetSet(selectedSet);
      setAssetSets(payload.sets || []);
      setSelectedSet("");
      setSetMsg("资产集已删除");
    } catch (error) {
      setSetMsg(`删除失败：${error.message}`);
    }
    setSetBusy("");
  };

  return (
    <section className="panel ref-panel">
      <div className="panel-head">
        <div className="panel-title">
          <ImagePlus size={17} />
          <h2>参考图节点</h2>
        </div>
        <span className="count-badge">{images.length} 张</span>
      </div>

      <div className="panel-body">
        <div
          className={`drop-zone ${dragging ? "is-dragging" : ""} ${uploading ? "is-busy" : ""}`}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            handleFiles(event.dataTransfer.files);
          }}
          onClick={() => inputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") inputRef.current?.click();
          }}
        >
          <input
            ref={inputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(event) => handleFiles(event.target.files)}
          />
          <UploadCloud size={22} />
          <div>
            <strong>{uploading ? "正在上传…" : "添加图片节点"}</strong>
            <span>拖入或点击选择，已添加 {images.length} 张</span>
          </div>
        </div>

        <div className="hint-line">
          <Frame size={14} />
          <span>上传数量不限，生成视频时再由模型选择实际参考图，最多 9 张</span>
        </div>

        <div className="ref-kind-tabs mode-toggle" role="tablist">
          {KIND_TABS.map((tab) => {
            const count = images.filter((image) => tab.match(image.kind)).length;
            return (
              <button
                key={tab.value}
                type="button"
                className={`mode-toggle-btn${kindTab === tab.value ? " active" : ""}`}
                onClick={() => {
                  setKindTab(tab.value);
                  try {
                    localStorage.setItem("ref-panel-kind-tab", tab.value);
                  } catch {
                    // ignore
                  }
                }}
              >
                {tab.label} {count}
              </button>
            );
          })}
        </div>

        <div className="asset-set-bar">
          <span className="asset-set-title">
            <Layers size={13} />
            资产集
          </span>
          {savingSet ? (
            <>
              <input
                className="text-input compact asset-set-name"
                value={newSetName}
                placeholder="新资产集名称"
                autoFocus
                onChange={(event) => setNewSetName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveSet();
                  if (event.key === "Escape") {
                    setSavingSet(false);
                    setNewSetName("");
                  }
                }}
              />
              <button
                className="btn compact"
                disabled={setBusy === "save" || !newSetName.trim()}
                onClick={saveSet}
                title="把当前图库＋已生成的 3D 资产存为一套"
              >
                {setBusy === "save" ? "保存中…" : "确认保存"}
              </button>
              <button
                className="btn compact ghost"
                onClick={() => {
                  setSavingSet(false);
                  setNewSetName("");
                }}
              >
                取消
              </button>
            </>
          ) : (
            <>
              <select
                className="select compact asset-set-select"
                value={selectedSet}
                onChange={(event) => setSelectedSet(event.target.value)}
              >
                <option value="">— 选择资产集 —</option>
                {assetSets.map((set) => (
                  <option key={set.name} value={set.name}>
                    {set.name}（{set.summary}）
                  </option>
                ))}
              </select>
              <button
                className="btn compact"
                disabled={!selectedSet || setBusy === "apply"}
                onClick={applySet}
                title="用该资产集覆盖当前图库，并恢复其 3D 资产缓存（切换后重跑任务直接命中缓存）"
              >
                {setBusy === "apply" ? "切换中…" : "切换"}
              </button>
              <button
                className="btn compact ghost"
                disabled={!selectedSet || setBusy === "update"}
                onClick={updateSet}
                title="用当前图库＋已生成的 3D 资产覆盖保存到选中的资产集（不用重新输入名字）"
              >
                {setBusy === "update" ? "更新中…" : "更新集"}
              </button>
              <button
                className="btn compact ghost"
                disabled={setBusy}
                onClick={() => setSavingSet(true)}
                title="把当前图库＋已生成的 3D 资产存为一套"
              >
                存当前
              </button>
              <button
                className="btn compact ghost asset-set-delete"
                disabled={!selectedSet || setBusy === "delete"}
                onClick={removeSet}
              >
                {setBusy === "delete" ? "删除中…" : "删除集"}
              </button>
            </>
          )}
          {setMsg && <span className="asset-set-msg">{setMsg}</span>}
        </div>

        <div className="ref-list">
          {images.length === 0 && (
            <div className="empty-state">还没有参考图。第一张图会被模型作为默认视觉参考。</div>
          )}
          {images.length > 0 && visibleImages.length === 0 && (
            <div className="empty-state">当前分类下没有图片。</div>
          )}
          {visibleImages.map((image) => {
            const annotatedImage = image.blockingAnnotatedImageId
              ? images.find((item) => item.id === image.blockingAnnotatedImageId)
              : null;
            return (
            <div className="ref-card" key={image.id}>
              <button
                className="ref-thumb"
                title="点击放大预览"
                onClick={() => setPreviewImage(image)}
              >
                <img src={mediaUrl(image.url)} alt={image.label || "参考图"} />
                {SHOW_TRELLIS_UI && assets[image.id] && (
                  <span
                    className="ref-thumb-3d"
                    title={`已有 3D 资产（${assets[image.id].kind === "character" ? "人物白膜" : "场景白膜"}），点击查看 / 删除`}
                    onClick={(event) => {
                      // 必须拦截冒泡：角标在预览按钮内部，否则会同时打开 2D 图片预览
                      event.stopPropagation();
                      event.preventDefault();
                      setViewingAsset(assets[image.id] || null);
                      setViewing(image);
                    }}
                  >
                    <Box size={11} />
                    3D
                  </span>
                )}
              </button>
              <div className="ref-card-main">
                <label className="ref-field">
                  <span>
                    <Type size={12} />
                    名称
                  </span>
                  <input
                    className="text-input compact"
                    value={image.label || ""}
                    placeholder="女1 / 红酒杯 / 客厅"
                    onChange={(event) => onUpdate(image.id, { label: event.target.value })}
                  />
                </label>
                <label className="ref-field">
                  <span>
                    <Tag size={12} />
                    类型
                  </span>
                  <select
                    className="select compact"
                    value={image.kind}
                    onChange={(event) => onUpdate(image.id, { kind: event.target.value })}
                  >
                    {KIND_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {image.kind === "position" && (
                  <>
                    <span className="kind-note">人物位置关系图：开场段自动作为参考图传入，交代人物站位与空间布局</span>
                    {SHOW_TRELLIS_UI && image.blockingLayout && (
                      <button
                        className="btn compact ghost blocking-edit-btn"
                        title="3D 白膜编辑器：立体小人拖拽调整站位/朝向/姿势，保存后自动重新合成位置图"
                        onClick={() => setEditingLayout(image)}
                      >
                        <LayoutGrid size={13} />
                        3D 白膜摆位
                      </button>
                    )}
                    {annotatedImage && (
                      <button
                        className="btn compact ghost blocking-edit-btn"
                        title="查看系统理解的站位标注底图（合成位置图时的输入）"
                        onClick={() => setPreviewImage(annotatedImage)}
                      >
                        <Frame size={13} />
                        站位标注
                      </button>
                    )}
                  </>
                )}
                {image.kind === "blocking" && (
                  <span className="kind-note">站位标注底图：合成位置关系图时的输入，仅查看，不参与生成</span>
                )}
                {image.kind === "startFrame" && (
                  <span className="kind-note">将作为第一段起始帧，只在本段使用，不会反复引用</span>
                )}
                {image.kind === "lastFrame" && (
                  <span className="kind-note">兼容旧分类：也会作为第一段起始帧，只在本段使用</span>
                )}
              </div>
              <button
                className="icon-button danger"
                title="删除图片"
                onClick={() => onDelete(image.id)}
              >
                <Trash2 size={15} />
              </button>
            </div>
            );
          })}
        </div>
      </div>
      {previewImage && (
        <div
          className="image-preview-modal"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPreviewImage(null);
          }}
        >
          <div className="image-preview-card">
            <div className="image-preview-head">
              <strong>{previewImage.label || previewImage.originalName || "参考图"}</strong>
              <button
                className="icon-button"
                title="关闭"
                onClick={() => setPreviewImage(null)}
              >
                <X size={16} />
              </button>
            </div>
            <img src={mediaUrl(previewImage.url)} alt={previewImage.label || "参考图"} />
          </div>
        </div>
      )}
      {editingLayout && (
        <BlockingEditor
          image={editingLayout}
          images={images}
          onClose={() => setEditingLayout(null)}
          onRefresh={onRefresh}
        />
      )}
      {viewing && viewingAsset && (
        <Model3DViewerModal
          key={viewing.id}
          title={`${viewing.label || viewing.originalName || "未命名"} · 3D 资产`}
          glbUrl={viewingAsset.glbUrl}
          kind={viewingAsset.kind}
          meta={viewingAsset.meta}
          onClose={() => {
            setViewing(null);
            setViewingAsset(null);
          }}
          onDelete={() => deleteAsset(viewingAsset)}
        />
      )}
    </section>
  );
}
