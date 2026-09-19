import { useEffect, useRef } from "react";
import { BookOpen, FileText, WandSparkles, Save, Trash2, ScanSearch, StopCircle, ChevronDown, ChevronUp } from "lucide-react";

export default function StoryPanel({
  collapsed = false,
  onToggleCollapse,
  hasSegments = false,
  story,
  notes,
  duration,
  inputMode = "novel",
  onInputModeChange,
  onStoryChange,
  onNotesChange,
  onDurationChange,
  onGenerateSegments,
  segmenting,
  onStopSegmenting,
  onAuditScript,
  auditing,
  onStopAuditing,
  projects = [],
  activeProjectId,
  onSaveProject,
  onLoadProject,
  onDeleteProject,
}) {
  const fileRef = useRef(null);
  const autoCollapsedRef = useRef(false);
  // 首次出现分段且用户从未手动折叠/展开过：自动折叠，把空间让给分段区
  useEffect(() => {
    if (!hasSegments || autoCollapsedRef.current) return;
    let saved = null;
    try {
      saved = localStorage.getItem("story-panel-collapsed");
    } catch {
      saved = "1";
    }
    if (saved === null) {
      autoCollapsedRef.current = true;
      onToggleCollapse?.(true);
    }
  }, [hasSegments, onToggleCollapse]);
  const sentenceCount = story ? story.split(/[。！？!?；;\n]+/).filter((part) => part.trim()).length : 0;
  const charCount = story ? story.length : 0;
  const freeCameraMarker = "## 运镜模式：自由运镜";
  const freeCamera = Boolean(notes && notes.includes(freeCameraMarker));

  const toggleFreeCamera = (enabled) => {
    const lines = String(notes || "").split(/\r?\n/);
    const base = lines
      .filter((line) => !line.trim().startsWith(freeCameraMarker))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    onNotesChange(
      enabled
        ? `${base ? `${base}\n\n` : ""}${freeCameraMarker}（不写固定机位，机位参考与运镜手法由 LLM 按剧情自动选择）`
        : base,
    );
  };

  const loadNovelFile = (file) => {
    const reader = new FileReader();
    reader.onload = () => onStoryChange(String(reader.result || ""));
    reader.readAsText(file, "utf-8");
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <button
          className="panel-collapse-btn"
          title={collapsed ? "展开剧情原文" : "折叠剧情原文（分段后默认收起）"}
          onClick={() => onToggleCollapse?.(!collapsed)}
        >
          {collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
        <div className="panel-title">
          <BookOpen size={17} />
          <h2>{inputMode === "screenplay" ? "剧本直入" : "小说 / 剧情"}</h2>
        </div>
        <div className="head-actions">
          <div className="mode-toggle" role="tablist">
            <button
              type="button"
              className={`mode-toggle-btn ${inputMode !== "screenplay" ? "active" : ""}`}
              onClick={() => onInputModeChange?.("novel")}
            >
              小说
            </button>
            <button
              type="button"
              className={`mode-toggle-btn ${inputMode === "screenplay" ? "active" : ""}`}
              onClick={() => onInputModeChange?.("screenplay")}
            >
              剧本
            </button>
          </div>
          <button className="text-button" onClick={() => fileRef.current?.click()}>
            <FileText size={14} />
            导入 txt
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".txt,text/plain"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) loadNovelFile(file);
              event.target.value = "";
            }}
          />
          <span className="count-badge">{charCount} 字 · {sentenceCount} 句</span>
        </div>
      </div>

      {!collapsed && (
      <div className="panel-body">
        {inputMode === "screenplay" && (
          <div className="screenplay-hint">
            支持两种写法：① 完整分镜剧本（推荐）——开头放「## 全剧角色简表」表格（角色/性别/年龄/外貌），场景用「# 场景一：名称」+「&gt; 场景风格」，片段用「## 片段1：标题」（括号里的时间轴可写可不写，实际每段时长以设置里的默认时长为准），内含「镜头分解/站位关系/动作表现/台词/表情」小节——角色表和场景风格会自动生成设定图与环境图，站位直接进位置图；② 朴素剧本——场景标题单独一行，对白写「角色名：台词」，括号标注（画外音）（心声）。台词说话人一律按剧本直接归属。
          </div>
        )}
        <textarea
          className="story-input"
          value={story}
          onChange={(event) => onStoryChange(event.target.value)}
          placeholder={
            inputMode === "screenplay"
              ? "把剧本直接粘贴到这里。示例：\n\n场景一：黑市义体诊所 夜\n△ 宗馨薇躺在拆解台上，左腿外壳透出蓝光。\n宗馨薇（皱眉）：这是哪儿？\n神秘声音（画外音）：别动。先别管我是谁。"
              : "把整本小说、一段剧情或一句粗略故事粘贴到这里。大模型会自动按节拍分段、选择文戏/武戏模式，并逐段生成提示词。"
          }
        />

        <div className="notes-section">
          <div className="notes-label">
            <strong>剧本全局说明</strong>
            <span>导演笔记、术语表、机位布局、动作/姿势术语、时间线等。会随每个分段一起传给提示词模型，不计入分段正文。</span>
          </div>
          <label className="check-row">
            <input
              type="checkbox"
              checked={freeCamera}
              onChange={(event) => toggleFreeCamera(event.target.checked)}
            />
            <span>自由运镜模式（不写固定机位，LLM 自动选择机位与运镜）</span>
          </label>
          <textarea
            className="notes-input"
            value={notes || ""}
            onChange={(event) => onNotesChange(event.target.value)}
            placeholder="固定机位示例：A机=人物正面平视，中景；B机=人物侧面45°低角度，特写；C机=人物上方侧后方，近景；D机=过肩镜头，拍对方反应。自由运镜示例：参考机位=正面中景/侧面45°/过肩/特写；运镜手法=展示全身时镜头从脚缓慢上摇到脸，对话时过肩正反打…"
          />
        </div>

        <div className="project-bar">
          <select
            className="select project-select"
            value={activeProjectId || ""}
            onChange={(event) => {
              if (event.target.value) onLoadProject(event.target.value);
            }}
          >
            <option value="">复用分段</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.title} · {project.segments?.length || 0} 段
              </option>
            ))}
          </select>
          <button
            className="secondary-button"
            disabled={!story.trim()}
            onClick={onSaveProject}
          >
            <Save size={14} />
            保存分段
          </button>
          {activeProjectId && (
            <button
              className="icon-button danger"
              title="删除当前剧本"
              onClick={onDeleteProject}
            >
              <Trash2 size={14} />
            </button>
          )}
          <span className="auto-save-note">分段后会自动保存，可从下拉框复用</span>
        </div>

        <div className="story-toolbar">
          <label className="field-label">
            单段时长
            <input
              type="number"
              min={5}
              max={15}
              value={duration}
              onChange={(event) => onDurationChange(Number(event.target.value))}
              className="number-input"
            />
            <span className="unit">秒</span>
          </label>
          <button
            className="secondary-button"
            disabled={!story.trim() || auditing}
            onClick={onAuditScript}
          >
            <ScanSearch size={15} />
            {auditing ? "预审中…" : "审剧本"}
          </button>
          <button
            className="primary-button"
            disabled={!story.trim() || segmenting || auditing}
            onClick={onGenerateSegments}
          >
            <WandSparkles size={15} />
            {segmenting
              ? "正在分段…"
              : inputMode === "screenplay"
                ? "解析剧本并分段"
                : "首次自动分段"}
          </button>
        </div>
        {(segmenting || auditing) && (
          <div className="busy-row">
            <div className="indeterminate-progress">
              <div />
            </div>
            {segmenting && (
              <button className="danger-button stop-mini" onClick={onStopSegmenting}>
                <StopCircle size={13} />
                停止分段
              </button>
            )}
            {auditing && (
              <button className="danger-button stop-mini" onClick={onStopAuditing}>
                <StopCircle size={13} />
                停止预审
              </button>
            )}
          </div>
        )}
      </div>
      )}
    </section>
  );
}
