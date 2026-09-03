import { useEffect, useState } from "react";
import {
  Folder,
  FolderUp,
  RefreshCw,
  Plus,
  Check,
  X,
  HardDrive,
  Loader2,
  CornerUpLeft,
} from "lucide-react";
import { api } from "../api.js";

export default function DirectoryPickerModal({ initialPath = "", onSelect, onClose }) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [pathInput, setPathInput] = useState(initialPath);
  const [directories, setDirectories] = useState([]);
  const [parentPath, setParentPath] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creating, setCreating] = useState(false);

  const open = async (target) => {
    setLoading(true);
    setError("");
    try {
      const result = await api.listDirectory(target);
      setCurrentPath(result.current);
      setPathInput(result.current || target || "");
      setDirectories(result.directories);
      setParentPath(result.parent);
    } catch (openError) {
      setError(openError.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    open(initialPath);
  }, []);

  const createFolder = async () => {
    if (!newFolderName.trim()) return;
    setCreating(true);
    setError("");
    try {
      const created = await api.createDirectory(currentPath, newFolderName);
      setNewFolderOpen(false);
      setNewFolderName("");
      await open(created.path);
    } catch (createError) {
      setError(createError.message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="dir-modal" onMouseDown={(event) => event.stopPropagation()}>
        <div className="dir-modal-head">
          <div className="panel-title">
            <HardDrive size={17} />
            <h2>选择保存目录</h2>
          </div>
          <button className="icon-button" onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="dir-modal-body">
          <div className="dir-path-row">
            <input
              className="text-input"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") open(pathInput);
              }}
            />
            <button className="secondary-button" onClick={() => open(pathInput)}>
              <CornerUpLeft size={14} />
              前往
            </button>
          </div>

          <div className="dir-actions">
            <button
              className="secondary-button"
              disabled={!parentPath}
              onClick={() => open(parentPath)}
            >
              <FolderUp size={14} />
              上级目录
            </button>
            <button className="secondary-button" onClick={() => open(currentPath)} disabled={loading}>
              <RefreshCw size={14} />
              刷新
            </button>
          </div>

          {error && <div className="dir-error">{error}</div>}

          <div className="dir-list">
            {loading ? (
              <div className="dir-loading">
                <Loader2 size={18} className="spin" />
                正在读取目录…
              </div>
            ) : directories.length === 0 ? (
              <div className="empty-state">这个目录下没有子文件夹</div>
            ) : (
              directories.map((entry) => (
                <button
                  className="dir-row"
                  key={entry.path}
                  onClick={() => open(entry.path)}
                  title={entry.path}
                >
                  <Folder size={15} />
                  <span className="dir-name">{entry.name}</span>
                  <span className="dir-path">{entry.path}</span>
                </button>
              ))
            )}
          </div>

          {newFolderOpen && (
            <div className="new-folder-row">
              <input
                className="text-input"
                value={newFolderName}
                placeholder="新文件夹名称"
                autoFocus
                onChange={(event) => setNewFolderName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") createFolder();
                }}
              />
              <button className="primary-button" onClick={createFolder} disabled={creating || !newFolderName.trim()}>
                <Check size={14} />
                {creating ? "创建中…" : "创建"}
              </button>
            </div>
          )}
        </div>

        <div className="dir-modal-foot">
          <span className="current-dir">{currentPath || "请选择磁盘或文件夹"}</span>
          <div className="dir-modal-actions">
            <button className="secondary-button" onClick={() => setNewFolderOpen((value) => !value)}>
              <Plus size={14} />
              新建文件夹
            </button>
            <button
              className="primary-button"
              disabled={!currentPath}
              onClick={() => onSelect(currentPath)}
            >
              <Check size={14} />
              选择此文件夹
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
