import { useEffect, useState } from "react";
import { Settings2, Save, Plug, Bot, Radio, Cpu, FolderOpen, Mic, Trash2, Timer, Upload, Crop, Server, Plus, Image, Layers } from "lucide-react";
import DirectoryPickerModal from "./DirectoryPickerModal.jsx";
import { api } from "../api.js";
import { mediaUrl, getServerBase, setServerBase, getAdminKey, setAdminKey } from "../lib/url.js";

const DURATION_PRESETS = [5, 8, 10, 12, 15];

const ASPECT_OPTIONS = [
  { value: "16:9 (Widescreen)", label: "16:9 横屏" },
  { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
  { value: "4:3 (Standard)", label: "4:3 传统" },
  { value: "3:4 (Portrait Standard)", label: "3:4 竖构图" },
  { value: "1:1 (Square)", label: "1:1 方形" },
  { value: "3:2 (Photo)", label: "3:2 摄影" },
  { value: "2:3 (Portrait Photo)", label: "2:3 竖摄影" },
  { value: "21:9 (Ultrawide)", label: "21:9 超宽" },
];

const DRAFT_MP_OPTIONS = [
  { value: 0.4, label: "0.4MP 最快" },
  { value: 0.6, label: "0.6MP 清晰" },
];

const FINAL_MP_OPTIONS = [
  { value: 0.6, label: "0.6MP 快" },
  { value: 0.9, label: "0.9MP 标准" },
  { value: 1.2, label: "1.2MP 高清" },
];

const POSITION_MODE_OPTIONS = [
  { value: "draftFrame", label: "H3 抽帧", hint: "视频模型渲染定场草稿后抽帧（推荐）：人物站位最可靠" },
  { value: "compare", label: "双轨对比", hint: "图片编辑与 H3 抽帧并行各出一版，视觉模型评审选优：耗时约两倍" },
  { value: "imageEdit", label: "图片编辑", hint: "旧版图片编辑链（已弃用）：摆放位置偏差大" },
];

// 白膜/TRELLIS 相关设置区总开关（与 App.jsx 顶栏入口一致，默认隐藏）
const SHOW_TRELLIS_UI = false;

export default function SettingsPanel({ settings, status, onSave, onCheck, saving }) {
  const [draft, setDraft] = useState(settings);
  const [checkedAt, setCheckedAt] = useState(null);
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [audioAssets, setAudioAssets] = useState([]);
  const [newAudioLabel, setNewAudioLabel] = useState("");
  const [profiles, setProfiles] = useState([]);
  const [profileBusy, setProfileBusy] = useState("");
  const [profileMsg, setProfileMsg] = useState("");
  // H3 视频工作流模板列表（正式模板＋极速验证模板候选）
  const [videoTemplates, setVideoTemplates] = useState([]);
  // 设置分类 Tab
  const [activeTab, setActiveTab] = useState("core");
  // 后端服务器地址（Tauri/远程连接用，存 localStorage，留空＝同源）
  const [serverBase, setServerBaseInput] = useState(() => getServerBase());
  // 管理密钥（本机）：填了＝操作模式，不填＝浏览模式（只读）
  const [adminKey, setAdminKeyInput] = useState(() => getAdminKey());

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  useEffect(() => {
    api
      .listAudioAssets()
      .then((payload) => setAudioAssets(payload.assets || []))
      .catch(() => setAudioAssets([]));
    api
      .listSettingsProfiles()
      .then((payload) => setProfiles(payload.profiles || []))
      .catch(() => setProfiles([]));
    api
      .listVideoTemplates()
      .then((payload) => setVideoTemplates(payload.templates || []))
      .catch(() => setVideoTemplates([]));
  }, []);

  const refreshProfiles = (list) =>
    setProfiles((list || []).map((item) => ({ name: item.name, savedAt: item.savedAt, summary: item.summary })));

  const saveProfile = async () => {
    const name = window.prompt("保存当前设置为档位（同名覆盖）。档位名称：", "");
    if (!name || !name.trim()) return;
    setProfileBusy("save");
    setProfileMsg("");
    try {
      const payload = await api.saveSettingsProfile(name.trim());
      refreshProfiles(payload.profiles);
      setProfileMsg(`已保存档位「${payload.saved.name}」`);
    } catch (error) {
      setProfileMsg(`保存失败：${error.message}`);
    } finally {
      setProfileBusy("");
    }
  };

  const applyProfile = async (name) => {
    if (!name) return;
    if (!window.confirm(`切换到档位「${name}」？当前未保存的修改将丢失。`)) return;
    setProfileBusy("apply");
    setProfileMsg("");
    try {
      const payload = await api.applySettingsProfile(name);
      setDraft(payload.settings);
      onSave?.(payload.settings, { silent: true });
      setProfileMsg(`已切换到档位「${payload.applied.name}」（${payload.applied.summary || ""}）`);
    } catch (error) {
      setProfileMsg(`切换失败：${error.message}`);
    } finally {
      setProfileBusy("");
    }
  };

  const deleteProfile = async (name) => {
    if (!name) return;
    if (!window.confirm(`删除档位「${name}」？不影响当前设置。`)) return;
    setProfileBusy("delete");
    setProfileMsg("");
    try {
      const payload = await api.deleteSettingsProfile(name);
      refreshProfiles(payload.profiles);
      setProfileMsg(`已删除档位「${name}」`);
    } catch (error) {
      setProfileMsg(`删除失败：${error.message}`);
    } finally {
      setProfileBusy("");
    }
  };

  const set = (section, key, value) => {
    setDraft((prev) => ({
      ...prev,
      [section]: { ...prev[section], [key]: value },
    }));
  };

  const setVision = (key, value) => {
    setDraft((prev) => ({
      ...prev,
      llm: { ...prev.llm, vision: { ...(prev.llm?.vision || {}), [key]: value } },
    }));
  };

  const save = async () => {
    await onSave(draft);
    setCheckedAt(new Date().toISOString());
  };

  const pickDirectory = async (selectedPath) => {
    setDirPickerOpen(false);
    const nextDraft = {
      ...draft,
      generation: { ...draft.generation, outputDir: selectedPath },
    };
    setDraft(nextDraft);
    await onSave(nextDraft);
  };

  const uploadAudioAsset = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setVoiceBusy(true);
    setVoiceError("");
    try {
      const asset = await api.uploadAudioAsset(file, newAudioLabel.trim());
      setAudioAssets((prev) => [...prev, asset]);
      setNewAudioLabel("");
    } catch (error) {
      setVoiceError(error.message);
    } finally {
      setVoiceBusy(false);
    }
  };

  const durationValue = Math.round(Number(draft.generation?.defaultDuration) || 10);
  const setDuration = (value) => {
    const clamped = Math.min(15, Math.max(4, Math.round(Number(value) || 10)));
    set("generation", "defaultDuration", clamped);
  };

  // 统一并发节点清单（视频/生图/未来类型通吃）：一条带 type 的列表，替代旧的
  // 两个单值 baseUrl + 两组 nodes[]。"设为主"节点即该类主地址，其余在线节点并发。
  const computeNodes = Array.isArray(draft.computeNodes) ? draft.computeNodes : [];
  const setComputeNodes = (nodes) => setDraft((prev) => ({ ...prev, computeNodes: nodes }));
  const updateComputeNode = (index, patch) => {
    setComputeNodes(computeNodes.map((n, i) => (i === index ? { ...n, ...patch } : n)));
  };
  const addComputeNode = (type = "video") => {
    setComputeNodes([
      ...computeNodes,
      { id: `node_${Date.now()}`, name: "", type, baseUrl: "", enabled: true, primary: false, kinds: [] },
    ]);
  };
  const removeComputeNode = (index) => {
    setComputeNodes(computeNodes.filter((_, i) => i !== index));
  };
  const setComputePrimary = (index) => {
    const node = computeNodes[index];
    if (!node) return;
    // 同一类型仅保留一个设为主：切换时清掉同类型其他节点的 primary。
    setComputeNodes(
      computeNodes.map((n, i) => (n.type === node.type ? { ...n, primary: i === index } : n)),
    );
  };
  const toggleComputeKind = (index, kind) => {
    const node = computeNodes[index];
    const kinds = Array.isArray(node?.kinds) ? node.kinds.map((k) => (k === "roleSheet" ? "character" : k)) : [];
    updateComputeNode(index, { kinds: kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind] });
  };
  const nodeStatusMap = new Map(
    (status?.comfyNodes || [])
      .filter((node) => node?.baseUrl)
      .map((node) => [node.baseUrl.replace(/\/+$/, ""), node]),
  );
  const videoCount = computeNodes.filter((n) => n.type === "video" && n.enabled).length;
  const imageCount = computeNodes.filter((n) => n.type === "image" && n.enabled).length;
  const NODE_TYPES = [
    { value: "video", label: "视频" },
    { value: "image", label: "生图" },
  ];

  const aspectValue = draft.generation?.aspectRatio || "16:9 (Widescreen)";
  const positionModeValue = draft.generation?.positionMode || "draftFrame";
  const draftMpValue = Number(draft.generation?.draftMegapixels) || 0.4;
  const finalMpValue = Number(draft.generation?.finalMegapixels) || 0.9;
  const relationAnchorOn = Boolean(draft.generation?.relationAnchor);

  const SETTINGS_TABS = [
    { key: "core", label: "核心" },
    { key: "llm", label: "大模型" },
    { key: "compute", label: "算力节点" },
    { key: "strategy", label: "生成策略" },
    { key: "agent", label: "总控Agent" },
  ];

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title">
          <Settings2 size={17} />
          <h2>运行设置</h2>
        </div>
        <span className="count-badge">{draft.app?.demoMode ? "演示" : "实跑"}</span>
      </div>

      <div className="panel-body settings-body">
        <div className="settings-tabs" role="tablist">
          {SETTINGS_TABS.map((tab) => (
            <button
              type="button"
              key={tab.key}
              className={`settings-tab${activeTab === tab.key ? " active" : ""}`}
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="settings-profiles-bar">
          <label className="profile-label">配置档</label>
          <select
            className="profile-select"
            defaultValue=""
            onChange={(event) => {
              if (event.target.value) applyProfile(event.target.value);
              event.target.value = "";
            }}
            disabled={Boolean(profileBusy)}
            title="切换整套设置（如 token 便宜时切到高档模型配置）"
          >
            <option value="">切换到档位…</option>
            {profiles.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
                {item.summary ? `（${item.summary}）` : ""}
              </option>
            ))}
          </select>
          <button
            className="secondary-button compact-action"
            onClick={saveProfile}
            disabled={Boolean(profileBusy)}
            title="把当前已保存的设置存为命名档位，随时一键切回"
          >
            <Save size={13} />
            {profileBusy === "save" ? "保存中…" : "存为档位"}
          </button>
          {profiles.length > 0 && (
            <button
              className="secondary-button compact-action"
              onClick={() => {
                const name = window.prompt(
                  `要删除哪个档位？\n${profiles.map((item) => `· ${item.name}`).join("\n")}`,
                  profiles[0].name,
                );
                deleteProfile((name || "").trim());
              }}
              disabled={Boolean(profileBusy)}
            >
              <Trash2 size={13} />
              删除档位
            </button>
          )}
          {profileMsg && <span className="profile-msg">{profileMsg}</span>}
        </div>

        {activeTab === "core" && (
          <div className="settings-tab-content">
        <div className="toggle-row">
          <div>
            <strong>演示模式</strong>
            <span>不调用 LLM 和 ComfyUI，用本地规则模拟全流程</span>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              checked={Boolean(draft.app?.demoMode)}
              onChange={(event) => set("app", "demoMode", event.target.checked)}
            />
            <span />
          </label>
        </div>

        <fieldset className="settings-group core-group">
          <legend>
            <Server size={14} />
            后端连接（Tauri / 远程）
          </legend>
          <label className="field-row">
            <span>服务器地址</span>
            <input
              className="text-input"
              type="text"
              placeholder="留空＝当前页面同源；远程填 http://IP:8787"
              value={serverBase}
              onChange={(event) => {
                const value = event.target.value;
                setServerBaseInput(value);
                setServerBase(value);
              }}
            />
          </label>
          <label className="field-row">
            <span>管理密钥</span>
            <input
              className="text-input"
              type="password"
              placeholder="填了＝操作模式；留空＝浏览模式（只读）"
              value={adminKey}
              onChange={(event) => {
                const value = event.target.value;
                setAdminKeyInput(value);
                setAdminKey(value);
              }}
            />
          </label>
          <span className="nested-hint">
            服务器地址与管理密钥都保存在本机。密钥需与后端 data/settings.json 里 access.adminKey 一致：
            填对＝操作模式（可建/删/跑任务）；留空或不匹配＝浏览模式（只能看已生成视频与下载）。
            改动后刷新页面生效。
          </span>
        </fieldset>

        <fieldset className="settings-group core-group">
          <legend>
            <Timer size={14} />
            视频生成核心参数
          </legend>

          <div className="quality-mode">
            <div className="toggle-row">
              <div>
                <strong>精修二采</strong>
                <span>草稿 + 精修双采样（慢，画质最佳）；关闭时为草稿直出（快）</span>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={draft.generation?.quality === "final"}
                  onChange={(event) => set("generation", "quality", event.target.checked ? "final" : "fast")}
                />
                <span />
              </label>
            </div>
            <div className="toggle-row">
              <div>
                <strong>高清放大</strong>
                <span>潜空间 3D 放大 1.5x（独立于二采）；二采开启时精修前放大，关闭时草稿放大直出</span>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={Boolean(draft.generation?.upscale)}
                  onChange={(event) => set("generation", "upscale", event.target.checked)}
                />
                <span />
              </label>
            </div>
          </div>

          <div className="aspect-control">
            <div className="aspect-head">
              <Crop size={14} />
              <strong>画面比例</strong>
            </div>
            <div className="aspect-options">
              {ASPECT_OPTIONS.map((option) => (
                <button
                  type="button"
                  key={option.value}
                  className={`aspect-option${aspectValue === option.value ? " active" : ""}`}
                  onClick={() => set("generation", "aspectRatio", option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="aspect-control">
            <div className="aspect-head">
              <Image size={14} />
              <strong>位置图生成方式</strong>
            </div>
            <div className="aspect-options">
              {POSITION_MODE_OPTIONS.map((option) => (
                <button
                  type="button"
                  key={option.value}
                  className={`aspect-option${positionModeValue === option.value ? " active" : ""}`}
                  onClick={() => set("generation", "positionMode", option.value)}
                  title={option.hint}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <span className="field-hint">
              {POSITION_MODE_OPTIONS.find((option) => option.value === positionModeValue)?.hint}
            </span>
          </div>

          <div className="resolution-control">
            <div className="resolution-row">
              <div className="resolution-label">
                <strong>草稿分辨率</strong>
                <span className="field-hint">融合模型草稿采样分辨率（文戏 0.5MP / 武戏 0.6MP 起步，潜空间 1.5x 放大）</span>
              </div>
              <div className="mp-options">
                {DRAFT_MP_OPTIONS.map((option) => (
                  <button
                    type="button"
                    key={option.value}
                    className={`mp-option${draftMpValue === option.value ? " active" : ""}`}
                    onClick={() => set("generation", "draftMegapixels", option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="resolution-row">
              <div className="resolution-label">
                <strong>精修分辨率</strong>
                <span className="field-hint">兼容保留；精修分辨率由潜空间 3D 放大 1.5x 控制</span>
              </div>
              <div className="mp-options">
                {FINAL_MP_OPTIONS.map((option) => (
                  <button
                    type="button"
                    key={option.value}
                    className={`mp-option${finalMpValue === option.value ? " active" : ""}`}
                    onClick={() => set("generation", "finalMegapixels", option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="duration-control">
            <div className="duration-head">
              <div className="duration-title">
                <strong>每段视频时长</strong>
                <span className="field-hint">
                  LLM 按此时长分段并检测容量；正片约 {Math.max(2, Math.round(durationValue * 2.6))} 分钟/段
                </span>
              </div>
              <span className="duration-value">
                <strong>{durationValue}</strong>
                <em>秒</em>
              </span>
            </div>
            <div className="duration-presets">
              {DURATION_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset}
                  className={`duration-preset${durationValue === preset ? " active" : ""}`}
                  onClick={() => setDuration(preset)}
                >
                  {preset} 秒
                </button>
              ))}
            </div>
            <input
              className="duration-slider"
              type="range"
              min={4}
              max={15}
              step={1}
              value={durationValue}
              onChange={(event) => setDuration(event.target.value)}
            />
            <div className="duration-scale">
              <span>4 秒</span>
              <span>15 秒</span>
            </div>
          </div>

          <div className={`voice-ref-block${audioAssets.length ? " active" : ""}`}>
            <div className="voice-ref-head">
              <Mic size={16} />
              <strong>角色音色库</strong>
              <span className="voice-ref-tag">可选</span>
              <span className={`voice-ref-mode ${audioAssets.length ? "on" : "off"}`}>
                {audioAssets.length ? `${audioAssets.length} 个角色音色` : "模型自动生成"}
              </span>
            </div>
            <span className="field-hint">
              每条音色对应一个角色：生成时由 AI 按本段台词自动决定用谁的声音，没台词的角色不会参考；不上传则全部由模型自动配音
            </span>
            {audioAssets.length > 0 && (
              <div className="voice-ref-list">
                {audioAssets.map((asset) => (
                  <div className="voice-ref-row" key={asset.id}>
                    <input
                      className="text-input voice-ref-role"
                      value={asset.draftLabel ?? asset.label}
                      placeholder="角色名，如：女一"
                      onChange={(event) => {
                        const value = event.target.value;
                        setAudioAssets((prev) =>
                          prev.map((item) =>
                            item.id === asset.id ? { ...item, draftLabel: value } : item,
                          ),
                        );
                      }}
                      onBlur={async (event) => {
                        const label = event.target.value.trim();
                        if (!label || label === asset.label) {
                          setAudioAssets((prev) =>
                            prev.map((item) =>
                              item.id === asset.id ? { ...item, draftLabel: undefined } : item,
                            ),
                          );
                          return;
                        }
                        try {
                          const updated = await api.renameAudioAsset(asset.id, label);
                          setAudioAssets((prev) =>
                            prev.map((item) =>
                              item.id === asset.id ? { ...updated, draftLabel: undefined } : item,
                            ),
                          );
                        } catch (error) {
                          setVoiceError(error.message);
                        }
                      }}
                    />
                    <audio className="voice-ref-audio" controls preload="none" src={mediaUrl(asset.url)} />
                    <button
                      type="button"
                      className="danger-button"
                      onClick={async () => {
                        setVoiceBusy(true);
                        setVoiceError("");
                        try {
                          await api.deleteAudioAsset(asset.id);
                          setAudioAssets((prev) => prev.filter((item) => item.id !== asset.id));
                        } catch (error) {
                          setVoiceError(error.message);
                        } finally {
                          setVoiceBusy(false);
                        }
                      }}
                      disabled={voiceBusy}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="voice-ref-add">
              <input
                className="text-input voice-ref-add-name"
                placeholder="角色名，如：女一"
                value={newAudioLabel}
                onChange={(event) => setNewAudioLabel(event.target.value)}
              />
              <label className={`voice-ref-upload${voiceBusy ? " busy" : ""}`}>
                <Upload size={15} />
                <span>{voiceBusy ? "处理中…" : "上传该角色的人声（5—15 秒干净人声，wav / mp3 / m4a 等）"}</span>
                <input
                  type="file"
                  accept="audio/*"
                  hidden
                  onChange={uploadAudioAsset}
                  disabled={voiceBusy}
                />
              </label>
            </div>
            {voiceError && <span className="field-hint voice-ref-error">{voiceError}</span>}
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>
            <Layers size={14} />
            位置关系与渲染流程
          </legend>
          {SHOW_TRELLIS_UI && (
          <div className="toggle-row">
            <div>
              <strong>位置关系方案（二选一）</strong>
              <span>
                图片记忆开启时自动跳过整条 TRELLIS 3D 白膜链（场景重建＋人物模型＋确认门）；关闭时走 3D 白膜建模
              </span>
            </div>
            <div className="mode-toggle" role="tablist">
              <button
                type="button"
                className={`mode-toggle-btn${relationAnchorOn ? "" : " active"}`}
                onClick={() => set("generation", "relationAnchor", false)}
              >
                3D 白膜
              </button>
              <button
                type="button"
                className={`mode-toggle-btn${relationAnchorOn ? " active" : ""}`}
                onClick={() => set("generation", "relationAnchor", true)}
              >
                图片记忆
              </button>
            </div>
          </div>
          )}
          <div className="toggle-row">
            <div>
              <strong>极速验证 + 正片</strong>
              <span>每段先用极速工作流渲染验证版，vLLM 校验通过后再按正式档位生成正片；校验不通过只重试极速验证，不浪费正式渲染。验证链与正式链独立</span>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.fastValidate)}
                onChange={(event) => set("generation", "fastValidate", event.target.checked)}
              />
              <span />
            </label>
          </div>
          {draft.generation?.fastValidate && (
            <div className="nested-options">
              <label className="field-row">
                <span>验证模板</span>
                <select
                  className="select"
                  value={draft.generation?.validateTemplate || ""}
                  onChange={(event) => set("generation", "validateTemplate", event.target.value)}
                >
                  <option value="">默认（正式模板＋极速参数）</option>
                  {videoTemplates
                    .filter((name) => name !== "minimax_h3_hybrid")
                    .map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                </select>
              </label>
              <span className="nested-hint">验证模板需与正式模板同节点结构（基于 minimax_h3_hybrid.json 改参数/LoRA 的快模板），放入 server/templates/ 后刷新本页生效</span>
              <label className="field-row">
                <span>验证节点</span>
                <select
                  className="select"
                  value={draft.generation?.validateWorker || ""}
                  onChange={(event) => set("generation", "validateWorker", event.target.value)}
                >
                  <option value="">跟随当前链节点（与正片同机）</option>
                  <option value="主渲染节点">主渲染节点</option>
                  {(settings?.comfyui?.nodes || [])
                    .filter((node) => node?.baseUrl && node.enabled !== false)
                    .map((node) => (
                      <option key={node.baseUrl} value={String(node.name || "").trim() || node.baseUrl}>
                        {String(node.name || "").trim() || node.baseUrl}
                      </option>
                    ))}
                </select>
              </label>
              <span className="nested-hint">两台机器分工：验证渲染固定提交到「验证节点」，正片仍走场景链节点池；验证机空闲后会自动被池子选中跑新场景正片。多链并发需把两台机器都加入「并发渲染节点」</span>
              <label className="field-row">
                <span>验证步数</span>
                <input
                  className="text-input"
                  type="number"
                  min={1}
                  max={30}
                  step={1}
                  value={draft.generation?.validateSteps ?? 2}
                  onChange={(event) => set("generation", "validateSteps", Number(event.target.value))}
                />
              </label>
              <label className="field-row">
                <span>验证分辨率</span>
                <input
                  className="text-input"
                  type="number"
                  min={0.25}
                  max={1.6}
                  step={0.05}
                  value={draft.generation?.validateMegapixels ?? 0.25}
                  onChange={(event) => set("generation", "validateMegapixels", Number(event.target.value))}
                />
              </label>
              <span className="nested-hint">步数越低越快但动作可能不完整；分辨率越低越快但视觉校验（抽帧 960px）识别变弱，建议不低于 0.25</span>
            </div>
          )}
        </fieldset>
          </div>
        )}

        {activeTab === "llm" && (
          <div className="settings-tab-content">
        <fieldset disabled={draft.app?.demoMode} className="settings-group">
          <legend>
            <Bot size={14} />
            大模型
          </legend>
          <label className="field-label">
            Base URL
            <input
              className="text-input"
              value={draft.llm?.baseUrl || ""}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => set("llm", "baseUrl", event.target.value)}
            />
          </label>
          <label className="field-label">
            模型
            <input
              className="text-input"
              value={draft.llm?.model || ""}
              placeholder="gpt-4.1-mini"
              onChange={(event) => set("llm", "model", event.target.value)}
            />
          </label>
          <label className="field-label">
            逻辑审查模型
            <input
              className="text-input"
              value={draft.llm?.logicModel || ""}
              placeholder="留空则与主模型相同"
              onChange={(event) => set("llm", "logicModel", event.target.value)}
            />
            <span className="field-hint">提示词逻辑、尾帧校验、台词合理性等审查环节使用，可以填更强/更慢的模型</span>
          </label>
          <label className="field-label">
            逻辑审查备用模型
            <input
              className="text-input"
              value={draft.llm?.logicBackupModel || ""}
              placeholder="留空则主模型失败时不切换"
              onChange={(event) => set("llm", "logicBackupModel", event.target.value)}
            />
            <span className="field-hint">逻辑审查主模型失败（拒答/超时/JSON 错误）时自动切换；备用模型单并发串行</span>
          </label>
          <label className="field-label">
            API Key
            <input
              className="text-input"
              type="password"
              value={draft.llm?.apiKey === "••••••••" ? "" : draft.llm?.apiKey || ""}
              placeholder={draft.llm?.apiKey ? "已保存，输入新值可覆盖" : "sk-…"}
              onChange={(event) => set("llm", "apiKey", event.target.value)}
            />
          </label>
          <label className="field-label">
            Temperature
            <input
              className="number-input wide"
              type="number"
              min={0}
              max={1.5}
              step={0.1}
              value={draft.llm?.temperature ?? 0.7}
              onChange={(event) => set("llm", "temperature", Number(event.target.value))}
            />
          </label>
          <label className="field-label">
            LLM 并发数
            <input
              className="number-input wide"
              type="number"
              min={1}
              max={10}
              step={1}
              value={draft.llm?.maxConcurrency ?? 4}
              onChange={(event) => set("llm", "maxConcurrency", Number(event.target.value))}
            />
            <span className="field-hint">时长检测等独立任务会同时调用，建议按模型服务线程数设置</span>
          </label>
          <label className="field-label">
            最大输出 Token
            <input
              className="number-input wide"
              type="number"
              min={256}
              max={32768}
              step={256}
              value={draft.llm?.maxTokens ?? 8192}
              onChange={(event) => set("llm", "maxTokens", Number(event.target.value))}
            />
          </label>
          <label className="field-label">
            请求超时（秒）
            <input
              className="number-input wide"
              type="number"
              min={30}
              max={1800}
              step={30}
              value={draft.llm?.timeoutMs ? Math.round(draft.llm.timeoutMs / 1000) : 300}
              onChange={(event) => set("llm", "timeoutMs", Number(event.target.value) * 1000)}
            />
          </label>
          <div className="toggle-group">
            <span className="toggle-group-title">各模型推理开关</span>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.llm?.mainReasoning !== false}
                onChange={(event) => set("llm", "mainReasoning", event.target.checked)}
              />
              <span>主模型（{draft.llm?.model || "未填写"}）开启推理</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.llm?.logicReasoning !== false}
                onChange={(event) => set("llm", "logicReasoning", event.target.checked)}
              />
              <span>逻辑审查模型（{draft.llm?.logicModel || "未填写"}）开启推理</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.llm?.logicBackupReasoning !== false}
                onChange={(event) =>
                  set("llm", "logicBackupReasoning", event.target.checked)
                }
              />
              <span>逻辑审查备用模型（{draft.llm?.logicBackupModel || "未填写"}）开启推理</span>
            </label>
            <span className="field-hint">开关按填写位置生效：主模型、逻辑审查模型、逻辑审查备用模型分别独立控制，与模型名称无关</span>
          </div>
          <label className="check-row">
            <input
              type="checkbox"
              checked={Boolean(draft.llm?.visionEnabled)}
              onChange={(event) => set("llm", "visionEnabled", event.target.checked)}
            />
            <span>视觉辅助生成提示词（发送参考图给模型，更慢）</span>
          </label>
          <div className="toggle-group">
            <span className="toggle-group-title">独立视觉模型（可选）</span>
            <label className="field-label">
              视觉模型名称
              <input
                className="text-input"
                value={draft.llm?.vision?.model || ""}
                placeholder="如 deepseek-v4-flash-vision-exp；留空则用主模型"
                onChange={(event) => setVision("model", event.target.value)}
              />
            </label>
            <label className="field-label">
              视觉服务地址（可选）
              <input
                className="text-input"
                value={draft.llm?.vision?.baseUrl || ""}
                placeholder="留空则用主模型地址"
                onChange={(event) => setVision("baseUrl", event.target.value)}
              />
            </label>
            <label className="field-label">
              视觉模型 API Key（可选）
              <input
                className="text-input"
                type="password"
                value={
                  draft.llm?.vision?.apiKey === "••••••••" ? "" : draft.llm?.vision?.apiKey || ""
                }
                placeholder={draft.llm?.vision?.apiKey ? "已保存，输入新值可覆盖" : "留空则用主模型 Key"}
                onChange={(event) => setVision("apiKey", event.target.value)}
              />
            </label>
            <label className="field-label">
              图片精度（DeepSeek 视觉模型专用）
              <select
                className="text-input"
                value={draft.llm?.vision?.detail || ""}
                onChange={(event) => setVision("detail", event.target.value)}
              >
                <option value="">默认（原图）</option>
                <option value="original">original（保持原图）</option>
                <option value="low">low（缩到 512×512，更快更省）</option>
                <option value="high">high（等同 original）</option>
                <option value="auto">auto（自动）</option>
              </select>
            </label>
            <span className="field-hint">
              主模型不支持图片输入时（如 DeepSeek 官方 API 的文本模型）填写视觉模型名，所有带图请求（提示词生成、逻辑审查、尾帧/过程校验）自动改走该模型；本地 vLLM 多模态（qwen3vl 等）主模型本身收图，全部留空即可
            </span>
          </div>
        </fieldset>
          </div>
        )}

        {activeTab === "compute" && (
          <div className="settings-tab-content">
        <fieldset disabled={draft.app?.demoMode} className="settings-group">
          <legend>
            <Cpu size={14} />
            ComfyUI
          </legend>
          <div className={`render-nodes-block${computeNodes.length ? " active" : ""}`}>
            <div className="render-nodes-head">
              <Server size={16} />
              <strong>统一渲染/生图节点</strong>
              <span className="render-nodes-tag">可增删</span>
              <span className={`render-nodes-mode ${computeNodes.length ? "on" : "off"}`}>
                {computeNodes.length ? `视频${videoCount}台 · 生图${imageCount}台` : "未配置（不并发）"}
              </span>
            </div>
            <span className="field-hint">
              一个清单统一管理所有生成节点：视频（出视频）与生图（位置图/角色表/场景图/尾帧修复）。每类勾选「设为主」的节点作为该类主地址，其余在线节点参与并发、自动挑最空闲的派活。往后的新生成环境类型，在节点类型里加一项即可，无需改代码
            </span>
            {computeNodes.length > 0 && (
              <div className="render-nodes-list">
                {computeNodes.map((node, index) => {
                  const seen = nodeStatusMap.get(String(node.baseUrl || "").trim().replace(/\/+$/, ""));
                  const identity = seen?.identity || null;
                  const models = seen?.models || null;
                  const missingText =
                    models && !models.ok
                      ? `缺模型：${models.missing.slice(0, 2).join("、")}${models.missing.length > 2 ? ` 等${models.missing.length}项` : ""}`
                      : "";
                  const kinds = Array.isArray(node.kinds)
                    ? node.kinds.map((k) => (k === "roleSheet" ? "character" : k))
                    : [];
                  return (
                    <div className="render-node-item" key={node.id || index}>
                      <div className="render-node-row">
                        <input
                          className="text-input render-node-name"
                          value={node.name || ""}
                          placeholder="机器名，如：本机3080/4080"
                          onChange={(event) => updateComputeNode(index, { name: event.target.value })}
                        />
                        <select
                          className="text-input render-node-type"
                          value={node.type || "video"}
                          onChange={(event) => updateComputeNode(index, { type: event.target.value })}
                        >
                          {NODE_TYPES.map(({ value, label }) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                        <input
                          className="text-input render-node-url"
                          value={node.baseUrl || ""}
                          placeholder="http://127.0.0.1:8188"
                          onChange={(event) => updateComputeNode(index, { baseUrl: event.target.value })}
                        />
                        <label className="switch" title={node.primary ? "已设为主" : "设为主（该类主地址）"}>
                          <input
                            type="checkbox"
                            checked={node.primary === true}
                            onChange={() => setComputePrimary(index)}
                          />
                        </label>
                        <label className="switch">
                          <input
                            type="checkbox"
                            checked={node.enabled !== false}
                            onChange={(event) => updateComputeNode(index, { enabled: event.target.checked })}
                          />
                        </label>
                        <button type="button" className="danger-button" onClick={() => removeComputeNode(index)}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                      {node.type === "video" ? (
                        <div className="render-node-status">
                          {seen?.ok && identity && (
                            <span className="render-node-id-line" title={identity.installDir || ""}>
                              {identity.device || "未知设备"}
                              {identity.vramGB ? ` · ${identity.vramGB}GB 显存` : ""}
                              {identity.installDir ? ` · ${identity.installDir}` : ""}
                            </span>
                          )}
                          {models?.ok && <span className="render-node-models-ok">视频模型齐全</span>}
                          {missingText && (
                            <span className="render-node-models-bad" title={models.missing.join("\n")}>
                              {missingText}（该节点将被跳过，不参与本次并发）
                            </span>
                          )}
                          {seen && !seen.ok && seen.error && (
                            <span className="render-node-models-bad" title={seen.error}>
                              连接失败：{String(seen.error).slice(0, 80)}
                            </span>
                          )}
                          {!seen && <span className="render-node-models-bad">未探测（状态页刷新后显示）</span>}
                        </div>
                      ) : (
                        <div className="render-node-status image-node-kinds">
                          <span className="image-node-kinds-label">可跑任务（不选=全部）：</span>
                          {[
                            { key: "openingFrame", label: "位置图" },
                            { key: "character", label: "角色表" },
                            { key: "scene", label: "场景图" },
                            { key: "tailFix", label: "尾帧修复" },
                          ].map((kind) => (
                            <label key={kind.key} className="check-row image-node-kind">
                              <input
                                type="checkbox"
                                checked={kinds.includes(kind.key)}
                                onChange={() => toggleComputeKind(index, kind.key)}
                              />
                              <span>{kind.label}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="render-nodes-add">
              <button type="button" className="secondary-button" onClick={() => addComputeNode("video")}>
                <Plus size={15} />
                添加视频节点
              </button>
              <button type="button" className="secondary-button" onClick={() => addComputeNode("image")}>
                <Plus size={15} />
                添加生图节点
              </button>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.comfyui?.parallelScenes !== false}
                onChange={(event) => set("comfyui", "parallelScenes", event.target.checked)}
              />
              <span>启用场景级并发（关闭后所有片段都在主节点排队）</span>
            </label>
            {SHOW_TRELLIS_UI && (
            <>
            <label className="field-label" style={{ marginTop: 10 }}>
              TRELLIS 白膜重建服务地址
              <input
                className="text-input"
                value={draft.trellis?.baseUrl || ""}
                placeholder="http://127.0.0.1:8288"
                onChange={(event) => set("trellis", "baseUrl", event.target.value)}
              />
            </label>
            <span className="field-hint">
              场景白膜（TRELLIS.2）ComfyUI 地址；在 4080 上跑时填 3080Ti 的 Tailscale IP（如 http://100.122.43.2:8288，需 ComfyUI --listen 0.0.0.0）
            </span>
            </>
            )}
          </div>
        </fieldset>
          </div>
        )}

        {activeTab === "strategy" && (
          <div className="settings-tab-content">
        <fieldset className="settings-group">
          <legend>
            <Radio size={14} />
            生成策略
          </legend>
          <div className="settings-subgroup">
            <span className="settings-subgroup-title">资源与输出</span>
            <div className="two-col">
              <label className="field-label">
                生成时参考图上限
                <input
                  className="number-input wide"
                  type="number"
                  min={1}
                  max={9}
                  value={draft.generation?.maxRefImages ?? 9}
                  onChange={(event) => set("generation", "maxRefImages", Number(event.target.value))}
                />
              </label>
              <label className="field-label">
                单段渲染超时（分钟）
                <input
                  className="number-input wide"
                  type="number"
                  min={0}
                  max={180}
                  value={draft.generation?.renderTimeoutMinutes ?? 0}
                  onChange={(event) => set("generation", "renderTimeoutMinutes", Math.max(0, Number(event.target.value) || 0))}
                />
              </label>
            </div>
            <span className="field-hint">0 = 自动（按渲染档位自动估算超时时间）；手动调大可避免长镜头被误判超时重试</span>
            <label className="field-label">
              输出目录
              <div className="output-dir-row">
                <input
                  className="text-input"
                  value={draft.generation?.outputDir || ""}
                  placeholder="留空则保存到 data/output"
                  onChange={(event) => set("generation", "outputDir", event.target.value)}
                />
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDirPickerOpen(true)}
                >
                  <FolderOpen size={14} />
                  选择…
                </button>
              </div>
            </label>
          </div>

          <div className="settings-subgroup">
            <span className="settings-subgroup-title">画面连续性与尾帧</span>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.useLastFrame)}
                onChange={(event) => set("generation", "useLastFrame", event.target.checked)}
              />
              <span>自动回传尾帧，作为下一段连续性参考（不是结尾帧）</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.hqCameraRef)}
                onChange={(event) => set("generation", "hqCameraRef", event.target.checked)}
              />
              <span>高清直出时，把已通过验证的极速草稿视频作为运镜参考传入（跟随草稿机位与运镜，画质仍按正片渲染；在源任务目录放 camera_seg_NN.mp4 可手动指定运镜参考）</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.autoRepairTailFrame)}
                onChange={(event) => set("generation", "autoRepairTailFrame", event.target.checked)}
              />
              <span>每段生成后自动修复并高清放大尾帧</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.validateTailFrame)}
                onChange={(event) => set("generation", "validateTailFrame", event.target.checked)}
              />
              <span>生成后校验尾帧逻辑，通过后再修复并传给下一段</span>
            </label>
          </div>

          <div className="settings-subgroup">
            <span className="settings-subgroup-title">自动生成与人工介入</span>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.autoGenerateMissingAssets)}
                onChange={(event) => set("generation", "autoGenerateMissingAssets", event.target.checked)}
              />
              <span>分段后自动生成缺失角色/场景，并加入参考图</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.autoOpeningFrame)}
                onChange={(event) => set("generation", "autoOpeningFrame", event.target.checked)}
              />
              <span>第一段无上传起始帧时，自动用场景+人物参考图合成开局首帧（定死人物位置，避免首段位置漂移）</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.generation?.positionManualConfirm !== false}
                onChange={(event) => set("generation", "positionManualConfirm", event.target.checked)}
              />
              <span>位置图人工确认：合成后暂停任务等你确认（可编辑布局重新合成），确认前不生成视频；确认过的图下次同布局直接复用</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.generation?.dialogueLLMAttribution !== false}
                onChange={(event) => set("generation", "dialogueLLMAttribution", event.target.checked)}
              />
              <span>台词归属 LLM 整体校验：分段后用大模型结合上下文确认每句台词的说话人（识别神秘声音/电话/画外音，剔除落款招牌等非台词），正则识别仅作兜底</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(draft.generation?.technicalQc ?? true)}
                onChange={(event) => set("generation", "technicalQc", event.target.checked)}
              />
              <span>技术质检：每段成片自动检查时长、音轨、首中末帧黑屏/纯色死画面，不通过自动重试（草稿与高清直出都生效，纯本地检测不消耗视觉模型）</span>
            </label>
          </div>
        </fieldset>
          </div>
        )}

        {activeTab === "agent" && (
          <div className="settings-tab-content">
        <fieldset className="settings-fieldset">
          <legend>总控 Agent（总导演）</legend>
          <span className="nested-hint">
            任务级长上下文助手：平时零消耗（惰性），只在「你主动对话」或「位置图连做多版不过 / 极速验证反复不过」
            两个卡壳点自动求助时激活。模型走独立云端入口（OpenAI 兼容），与本地 vLLM 完全隔离。它只能修改作品内容
            （H3 提示词 / 剧本原文 / 分段 / 布局 / 校验方向）；发现系统提示词或系统规则有问题时只报告给你，不会自动改动。
            总控也解决不了时任务会停止并播放警报音。
          </span>
          <label className="check-row">
            <input
              type="checkbox"
              checked={Boolean(draft.agent?.enabled)}
              onChange={(event) => set("agent", "enabled", event.target.checked)}
            />
            <span>启用总控 Agent</span>
          </label>
          {draft.agent?.enabled && (
            <div className="nested-options">
              <label className="field-row">
                <span>云端模型地址</span>
                <input
                  className="text-input"
                  type="text"
                  placeholder="https://api.openai.com/v1"
                  value={draft.agent?.baseUrl || ""}
                  onChange={(event) => set("agent", "baseUrl", event.target.value)}
                />
              </label>
              <label className="field-row">
                <span>模型名</span>
                <input
                  className="text-input"
                  type="text"
                  placeholder="gpt-4.1"
                  value={draft.agent?.model || ""}
                  onChange={(event) => set("agent", "model", event.target.value)}
                />
              </label>
              <label className="field-row">
                <span>API Key</span>
                <input
                  className="text-input"
                  type="password"
                  placeholder="sk-..."
                  value={draft.agent?.apiKey || ""}
                  onChange={(event) => set("agent", "apiKey", event.target.value)}
                />
              </label>
              <label className="field-row">
                <span>单次回复上限（token）</span>
                <input
                  className="text-input"
                  type="number"
                  min={256}
                  max={8192}
                  step={128}
                  value={draft.agent?.maxTokens ?? 2048}
                  onChange={(event) => set("agent", "maxTokens", Number(event.target.value))}
                />
              </label>
              <label className="field-row">
                <span>对话原文保留轮数</span>
                <input
                  className="text-input"
                  type="number"
                  min={2}
                  max={30}
                  step={1}
                  value={draft.agent?.dialogueRetention ?? 6}
                  onChange={(event) => set("agent", "dialogueRetention", Number(event.target.value))}
                />
              </label>
              <span className="nested-hint">
                1 轮＝你问一句＋总导演答一句。对话超过这个轮数后自动压缩：最早的几轮压成滚动摘要（上限见下），
                原文只保留最近 2 轮——任务上下文总量可配置、可预期
              </span>
              <label className="field-row">
                <span>最大上下文窗口（K 字）</span>
                <input
                  className="text-input"
                  type="number"
                  min={2}
                  max={100}
                  step={1}
                  value={Math.round((draft.agent?.maxContextChars ?? 12000) / 1000)}
                  onChange={(event) => set("agent", "maxContextChars", Math.round(Number(event.target.value)) * 1000)}
                />
              </label>
              <span className="nested-hint">
                摘要＋原文＋附图估算总字数超过这个值时强制压缩（优先于轮数触发）。单位是字符，1K＝1000 字；
                模型标称的 128k/256k 是 token 窗口，中文约 1 字≈1 token，两者大致对应。附图按每张约 2K 字当量计入
              </span>
              <label className="field-row">
                <span>滚动摘要字数上限</span>
                <input
                  className="text-input"
                  type="number"
                  min={500}
                  max={20000}
                  step={500}
                  value={draft.agent?.summaryMaxChars ?? 4000}
                  onChange={(event) => set("agent", "summaryMaxChars", Number(event.target.value))}
                />
              </label>
              <label className="field-row">
                <span>注入下游指令块字数上限</span>
                <input
                  className="text-input"
                  type="number"
                  min={200}
                  max={8000}
                  step={200}
                  value={draft.agent?.directivesMaxChars ?? 1200}
                  onChange={(event) => set("agent", "directivesMaxChars", Number(event.target.value))}
                />
              </label>
              <label className="field-row">
                <span>每次对话最多带图数</span>
                <input
                  className="text-input"
                  type="number"
                  min={0}
                  max={9}
                  step={1}
                  value={draft.agent?.maxImages ?? 4}
                  onChange={(event) => set("agent", "maxImages", Number(event.target.value))}
                />
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={Boolean(draft.agent?.consultOnFallback ?? true)}
                  onChange={(event) => set("agent", "consultOnFallback", event.target.checked)}
                />
                <span>两个卡壳点自动求助总控（关闭后仅手动对话）</span>
              </label>
            </div>
          )}
        </fieldset>
          </div>
        )}

        <div className="settings-actions">
          <button className="primary-button" onClick={save} disabled={saving}>
            <Save size={15} />
            {saving ? "保存中…" : "保存设置"}
          </button>
          <button className="secondary-button" onClick={onCheck}>
            <Plug size={14} />
            检查连接
          </button>
        </div>

        {status && (
          <div className="status-box">
            <div className={`status-dot ${status.comfy?.ok ? "ok" : "bad"}`} />
            <span>
              ComfyUI：{status.comfy?.ok ? "已连接" : status.comfy?.error || "未连接"}
            </span>
            <div className={`status-dot ${status.llm?.ok ? "ok" : "bad"}`} />
            <span>
              LLM：{status.llm?.demo ? "演示模式" : status.llm?.ok ? "已配置" : status.llm?.error || "未配置"}
            </span>
            <div className={`status-dot ${status.imageComfy?.ok ? "ok" : "bad"}`} />
            <span>
              生图 ComfyUI：{status.imageComfy?.ok ? "已连接" : status.imageComfy?.error || "未连接"}
            </span>
            {(status.comfyNodes || [])
              .filter((node) => node?.id !== "primary" && node?.baseUrl)
              .map((node) => (
                <span className="status-node" key={node.id || node.baseUrl}>
                  <div className={`status-dot ${node.ok ? "ok" : "bad"}`} />
                  {node.name || "渲染节点"}：{node.ok ? "已连接" : node.error || "未连接"}
                </span>
              ))}
          </div>
        )}
      </div>
      {dirPickerOpen && (
        <DirectoryPickerModal
          initialPath={draft.generation?.outputDir || ""}
          onSelect={pickDirectory}
          onClose={() => setDirPickerOpen(false)}
        />
      )}
    </section>
  );
}
