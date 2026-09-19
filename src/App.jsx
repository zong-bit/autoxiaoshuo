import { useEffect, useRef, useState } from "react";
import { Clapperboard, Radio, Bot, Cpu, CircleAlert, CheckCircle2, Settings2, X, Timer, Mic, ChevronUp, Play } from "lucide-react";
import { api } from "./api.js";
import { assetAvailable } from "./lib/assets.js";
import { apiUrl, mediaUrl, getAdminKey, setServerBase, getServerBase } from "./lib/url.js";
import ReferencePanel from "./components/ReferencePanel.jsx";
import StoryPanel from "./components/StoryPanel.jsx";
import SegmentsPanel from "./components/SegmentsPanel.jsx";
import AutoPreviewRunner from "./components/AutoPreviewRunner.jsx";
import SettingsPanel from "./components/SettingsPanel.jsx";
import RunPanel from "./components/RunPanel.jsx";
import GeneratedMediaPanel from "./components/GeneratedMediaPanel.jsx";
import OriginalFixModal from "./components/OriginalFixModal.jsx";
import CameraRepairModal from "./components/CameraRepairModal.jsx";
import ScriptAuditModal from "./components/ScriptAuditModal.jsx";
import PositionConfirmModal from "./components/PositionConfirmModal.jsx";
import WhiteMembraneConfirmModal from "./components/WhiteMembraneConfirmModal.jsx";
import ScenePrevizPanel from "./components/ScenePrevizPanel.jsx";
import RoomModelPanel from "./components/RoomModelPanel.jsx";
import CharacterRigPanel from "./components/CharacterRigPanel.jsx";
import AgentPanel from "./components/AgentPanel.jsx";
import { Boxes } from "lucide-react";

const RUNNING_STATUS = new Set(["queued", "running", "segmenting", "generating"]);
// 前端构建版本：每次重新 vite build 都更新此值，顶栏徽章用于确认浏览器是否已加载最新产物
const BUILD_VERSION = "2026-09-08 08:40";

// 白膜/TRELLIS/3D 摆位相关 UI 入口总开关：正式生产走图片记忆模式，默认隐藏（代码保留，置 true 可恢复）
const SHOW_TRELLIS_UI = false;

let soundContext = null;

function beep(context, startAt, frequency, duration, volume) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(frequency, startAt);
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.exponentialRampToValueAtTime(volume, startAt + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + duration + 0.05);
}

function playCompleteSound() {
  try {
    soundContext =
      soundContext ||
      new (window.AudioContext || window.webkitAudioContext)();
    const context = soundContext;
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, now);
    oscillator.frequency.exponentialRampToValueAtTime(1320, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.22, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.45);
  } catch {
    // Sound is optional.
  }
}

// 总控判定无解：任务停止时播放警报音（三声急促警报）
function playAlarmSound() {
  try {
    soundContext =
      soundContext ||
      new (window.AudioContext || window.webkitAudioContext)();
    const context = soundContext;
    const now = context.currentTime;
    beep(context, now, 660, 0.22, 0.3);
    beep(context, now + 0.3, 660, 0.22, 0.3);
    beep(context, now + 0.6, 660, 0.22, 0.3);
    beep(context, now + 0.95, 440, 0.5, 0.28);
  } catch {
    // Sound is optional.
  }
}

function collectLogicIssues(segments) {
  const issues = [];
  for (const segment of segments || []) {
    const reason = String(segment.fitCheck?.reason || "");
    if (/逻辑|机位|矛盾|朝向|关系|原文/.test(reason)) {
      issues.push({ title: segment.title || "分段", reason });
    }
  }
  return issues.slice(0, 5);
}

function formatTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function timeToSeconds(value) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

function reindexSegments(segments) {
  let cursor = 0;
  return segments.map((segment, index) => {
    const duration = Math.max(1, Number(segment.durationSeconds) || 10);
    const startTime = formatTime(cursor);
    cursor += duration;
    const endTime = formatTime(cursor);
    return {
      ...segment,
      order: index + 1,
      startTime,
      endTime,
    };
  });
}

export default function App() {
  const [settings, setSettings] = useState(null);
  const [images, setImages] = useState([]);
  const [projects, setProjects] = useState([]);
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [story, setStory] = useState("");
  const [inputMode, setInputMode] = useState(
    () => localStorage.getItem("workbench-input-mode") || "novel",
  );
  const [notes, setNotes] = useState("");
  const [duration, setDuration] = useState(10);
  const [segments, setSegments] = useState([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [segmentPrompts, setSegmentPrompts] = useState({});
  const [regeneratingIndex, setRegeneratingIndex] = useState(null);
  const [segmenting, setSegmenting] = useState(false);
  const [expanding, setExpanding] = useState(false);
  const [reenriching, setReenriching] = useState(false);
  const [logicChecking, setLogicChecking] = useState(false);
  const [cameraChecking, setCameraChecking] = useState(false);
  const [selfChecking, setSelfChecking] = useState(false);
  const [reattributing, setReattributing] = useState(false);
  const [hqExporting, setHqExporting] = useState(false);
  const [deletingJobIds, setDeletingJobIds] = useState([]);
  const [originalFixModal, setOriginalFixModal] = useState(null);
  const [cameraProposal, setCameraProposal] = useState(null);
  const [scriptAuditResult, setScriptAuditResult] = useState(null);
  const [auditingScript, setAuditingScript] = useState(false);
  const [status, setStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [engine, setEngine] = useState("comfy");
  const [jobId, setJobId] = useState(null);
  const [job, setJob] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [manualPrompt, setManualPrompt] = useState("");
  const [manualPromptConstraintsLength, setManualPromptConstraintsLength] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [imageJobType, setImageJobType] = useState(null);
  const [generatingMissing, setGeneratingMissing] = useState(false);
  const [scriptIssue, setScriptIssue] = useState(null);
  const [storyEditOpen, setStoryEditOpen] = useState(false);
  const [storyDraft, setStoryDraft] = useState("");
  const refreshTimer = useRef(null);
  const workbenchRef = useRef(null);
  const lastJobStatusRef = useRef(null);
  const imagesCountRef = useRef(0);
  const imageSaveTimers = useRef(new Map());
  const segmentingRef = useRef(false);
  const expandingRef = useRef(false);
  const reenrichingRef = useRef(false);
  const logicCheckingRef = useRef(false);
  const cameraCheckingRef = useRef(false);
  const selfCheckingRef = useRef(false);
  const cameraProposalResolver = useRef(null);
  const auditingScriptRef = useRef(false);
  // 分段解析/剧本预审/时长检测/逻辑机位检测 的取消控制器（供停止按钮 abort 当前请求）
  const segmentCtrlRef = useRef(null);
  const auditCtrlRef = useRef(null);
  const expandCtrlRef = useRef(null);
  const logicCheckCtrlRef = useRef(null);
  const logicCheckManualAbortRef = useRef(false);
  const [leftWidth, setLeftWidth] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-left-width"));
    return saved >= 260 && saved <= 620 ? saved : 300;
  });
  const [rightWidth, setRightWidth] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-right-width"));
    return saved >= 260 && saved <= 560 ? saved : 320;
  });
  const [bottomHeight, setBottomHeight] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-bottom-height"));
    return saved >= 180 && saved <= 480 ? saved : 280;
  });
  const [centerTopHeight, setCenterTopHeight] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-center-top-height"));
    return saved >= 180 && saved <= 520 ? saved : 300;
  });
  // 成片大播放窗尺寸：宽度 0＝占满列宽，拖动右缘后为像素宽；高度拖下缘调整
  const [playerWidth, setPlayerWidth] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-player-width"));
    return saved >= 320 && saved <= 2400 ? saved : 0;
  });
  const [playerHeight, setPlayerHeight] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-player-height"));
    return saved >= 160 && saved <= 900 ? saved : 300;
  });
  const playerRef = useRef(null);
  // 分段卡统一宽度（拖任意一张卡的右缘把手，所有卡片同步变宽）
  const [segmentCardWidth, setSegmentCardWidth] = useState(() => {
    const saved = Number(localStorage.getItem("workbench-segment-card-width"));
    return saved >= 240 && saved <= 720 ? saved : 360;
  });
  const [mediaPanelCollapsed, setMediaPanelCollapsed] = useState(() => {
    try {
      return localStorage.getItem("mediaPanelCollapsed") === "1";
    } catch {
      return false;
    }
  });
  // 中间大播放框：分段卡/成片缩略图点「播放」后在此集中播放，避免每段内嵌 video 卡顿
  const [activeMedia, setActiveMedia] = useState(null);
  // 剧情原文折叠：折叠后分段区占满中间列
  const [storyCollapsed, setStoryCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem("story-panel-collapsed");
      if (saved !== null) return saved === "1";
    } catch {
      // ignore
    }
    return false;
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioAssetCount, setAudioAssetCount] = useState(0);
  const [scenePrevizOpen, setScenePrevizOpen] = useState(false);
  const [roomModelOpen, setRoomModelOpen] = useState(false);
  const [charRigOpen, setCharRigOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  // 操作模式判定：本机填了管理密钥＝操作模式；否则浏览模式（只读）。
  const isOperator = Boolean(getAdminKey());
  // Tauri 首次启动：后端地址输入（本地默认 127.0.0.1:8787，远端填 Tailscale 地址）
  const [bootServer, setBootServer] = useState(() => getServerBase());

  useEffect(() => {
    const refresh = () => {
      api
        .listAudioAssets()
        .then((payload) => setAudioAssetCount((payload.assets || []).length))
        .catch(() => setAudioAssetCount(0));
    };
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [settingsOpen]);

  const parallelNodeCount = (status?.comfyNodes || []).filter(
    (node) => node?.id !== "primary" && node?.baseUrl && node.ok,
  ).length;
  const parallelScenesOn = status?.parallelScenes !== false;

  const refreshJob = async (id = jobId) => {
    if (!id) return;
    try {
      const next = await api.getJob(id);
      if (
        next.status === "completed" &&
        lastJobStatusRef.current &&
        lastJobStatusRef.current !== "completed"
      ) {
        playCompleteSound();
      }
      lastJobStatusRef.current = next.status;
      setJob(next);
      if (Array.isArray(next.segments) && next.segments.some((segment) => segment.fitCheck || segment.expandedText)) {
        setSegments(next.segments);
      }
      const jobImageCount = Array.isArray(next.images) ? next.images.length : 0;
      if (jobImageCount > imagesCountRef.current) {
        api
          .listImages()
          .then((list) => setImages(list))
          .catch(() => {});
      }
      setJobs((prev) => {
        const exists = prev.some((item) => item.id === next.id);
        return exists ? prev.map((item) => (item.id === next.id ? next : item)) : [next, ...prev];
      });
      setGenerating(RUNNING_STATUS.has(next.status));
    } catch {
      // The job may have disappeared during a server restart.
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const [nextSettings, nextImages, jobs, nextProjects] = await Promise.all([
          api.getSettings(),
          api.listImages(),
          api.listJobs(),
          api.listProjects(),
        ]);
        setSettings(nextSettings);
        setDuration(nextSettings.generation?.defaultDuration ?? 10);
        setEngine(nextSettings.app?.demoMode ? "demo" : "comfy");
        setImages(nextImages);
        setJobs(jobs);
        setProjects(nextProjects);
        if (jobs.length) {
          setJobId(jobs[0].id);
          setJob(jobs[0]);
          setGenerating(RUNNING_STATUS.has(jobs[0].status));
        }
        checkStatus();
      } catch (loadError) {
        setError(loadError.message);
      }
    })();
  }, []);

  useEffect(() => {
    imagesCountRef.current = images.length;
  }, [images]);

  useEffect(() => {
    if (!jobId) return undefined;
    const source = new EventSource(apiUrl(`/api/jobs/${jobId}/events`));
    source.addEventListener("snapshot", (event) => {
      const payload = JSON.parse(event.data);
      if (
        payload.job.status === "completed" &&
        lastJobStatusRef.current &&
        lastJobStatusRef.current !== "completed"
      ) {
        playCompleteSound();
      }
      lastJobStatusRef.current = payload.job.status;
      setJob(payload.job);
      if (Array.isArray(payload.job.segments) && payload.job.segments.some((segment) => segment.fitCheck || segment.expandedText)) {
        setSegments(payload.job.segments);
      }
      setJobs((prev) => {
        const exists = prev.some((item) => item.id === payload.job.id);
        return exists ? prev.map((item) => (item.id === payload.job.id ? payload.job : item)) : [payload.job, ...prev];
      });
      setGenerating(RUNNING_STATUS.has(payload.job.status));
      const jobImageCount = Array.isArray(payload.job.images) ? payload.job.images.length : 0;
      if (jobImageCount > imagesCountRef.current) {
        api
          .listImages()
          .then((list) => setImages(list))
          .catch(() => {});
      }
    });
    source.addEventListener("message", (event) => {
      // 总控判定无解 → 播放警报音提醒
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "event" && payload.event?.type === "agent_unsolved" && payload.event?.data?.alarm) {
          playAlarmSound();
        }
      } catch {
        // Ignore malformed events.
      }
      clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => refreshJob(jobId), 120);
    });
    source.onerror = () => {
      // EventSource retries automatically; the REST refresh keeps state current.
    };
    return () => {
      clearTimeout(refreshTimer.current);
      source.close();
    };
  }, [jobId]);

  useEffect(() => {
    localStorage.setItem("workbench-left-width", String(leftWidth));
  }, [leftWidth]);

  useEffect(() => {
    localStorage.setItem("workbench-right-width", String(rightWidth));
  }, [rightWidth]);

  useEffect(() => {
    localStorage.setItem("workbench-bottom-height", String(bottomHeight));
  }, [bottomHeight]);

  useEffect(() => {
    localStorage.setItem("workbench-center-top-height", String(centerTopHeight));
  }, [centerTopHeight]);

  useEffect(() => {
    localStorage.setItem("workbench-player-width", String(playerWidth));
  }, [playerWidth]);

  useEffect(() => {
    localStorage.setItem("workbench-player-height", String(playerHeight));
  }, [playerHeight]);

  useEffect(() => {
    localStorage.setItem("workbench-segment-card-width", String(segmentCardWidth));
  }, [segmentCardWidth]);

  useEffect(() => {
    try {
      localStorage.setItem("mediaPanelCollapsed", mediaPanelCollapsed ? "1" : "0");
    } catch {
      // localStorage 不可用时忽略。
    }
  }, [mediaPanelCollapsed]);

  // 丝滑拖拽核心：拖动全程零 React 渲染——startResize 首尾都不 setState（setResizeMode
  // 会触发 31 卡全树重渲染，正是"起拖瞬间下拉顿"的来源），is-resizing 高亮直接 classList
  // 操作 DOM；mousemove 里改 CSS 变量/尺寸（rAF 合帧）；松手才 setState 提交一次持久化。
  const startResize = (mode, event, getStart) => {
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startValue = getStart();
    const wb = workbenchRef.current;
    const player = playerRef.current;
    wb?.classList.add("is-resizing");
    let current = startValue;
    let raf = 0;
    let lastEvent = null;
    const apply = () => {
      raf = 0;
      const e = lastEvent;
      if (!e) return;
      if (mode === "left") {
        current = Math.min(620, Math.max(260, startValue + e.clientX - startX));
        wb?.style.setProperty("--left-width", `${current}px`);
      } else if (mode === "right") {
        current = Math.min(560, Math.max(260, startValue - (e.clientX - startX)));
        wb?.style.setProperty("--right-width", `${current}px`);
      } else if (mode === "bottom") {
        current = Math.min(480, Math.max(180, startValue - (e.clientY - startY)));
        wb?.style.setProperty("--bottom-height", `${current}px`);
      } else if (mode === "center") {
        current = Math.min(520, Math.max(180, startValue + (e.clientY - startY)));
        wb?.style.setProperty("--center-top-height", `${current}px`);
      } else if (mode === "card-w") {
        current = Math.min(720, Math.max(240, startValue + (e.clientX - startX)));
        wb?.style.setProperty("--segment-card-width", `${current}px`);
      } else if (mode === "player-w") {
        current = Math.min(2400, Math.max(320, startValue + (e.clientX - startX)));
        if (player) {
          player.style.width = `${current}px`;
          player.style.alignSelf = "flex-start";
        }
      } else if (mode === "player-h") {
        current = Math.min(900, Math.max(120, startValue + (e.clientY - startY)));
        const media = player?.querySelector("video, .center-player-empty");
        if (media) media.style.height = `${current}px`;
      }
    };
    const onMove = (e) => {
      lastEvent = e;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onUp = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        apply();
      }
      wb?.classList.remove("is-resizing");
      if (mode === "left") setLeftWidth(current);
      else if (mode === "right") setRightWidth(current);
      else if (mode === "bottom") setBottomHeight(current);
      else if (mode === "center") setCenterTopHeight(current);
      else if (mode === "card-w") setSegmentCardWidth(current);
      else if (mode === "player-w") setPlayerWidth(current);
      else if (mode === "player-h") setPlayerHeight(current);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const checkStatus = async () => {
    setStatus(await api.status());
  };

  const saveSettings = async (nextSettings) => {
    setSaving(true);
    try {
      const saved = await api.saveSettings(nextSettings);
      setSettings(saved);
      setDuration(saved.generation?.defaultDuration ?? duration);
      setEngine(saved.app?.demoMode ? "demo" : "comfy");
      await checkStatus();
    } finally {
      setSaving(false);
    }
  };

  const uploadFiles = async (files) => {
    const accepted = Array.from(files || []);
    if (!accepted.length) return;
    setUploading(true);
    setError("");
    try {
      for (const file of accepted) {
        await api.uploadImage(file, "", "character");
      }
      setImages(await api.listImages());
    } catch (uploadError) {
      setError(uploadError.message);
    } finally {
      setUploading(false);
    }
  };

  const updateImage = (id, patch) => {
    setImages((prev) => prev.map((image) => (image.id === id ? { ...image, ...patch } : image)));
    clearTimeout(imageSaveTimers.current.get(id));
    const timer = setTimeout(async () => {
      imageSaveTimers.current.delete(id);
      try {
        const saved = await api.updateImage(id, patch);
        setImages((prev) => prev.map((image) => (image.id === id ? { ...image, ...saved } : image)));
      } catch (updateError) {
        setError(updateError.message);
      }
    }, 450);
    imageSaveTimers.current.set(id, timer);
  };

  const flushImageSaves = () => new Promise((resolve) => setTimeout(resolve, 500));

  const makeProjectTitle = (storyText) => {
    const firstLine = String(storyText || "")
      .trim()
      .split(/\r?\n/)[0]
      .replace(/\s+/g, " ")
      .slice(0, 30);
    return firstLine || "未命名剧本";
  };

  const persistSegments = async (
    segmentsToSave,
    notesOverride = notes,
    storyOverride = story,
  ) => {
    const existing = activeProjectId
      ? projects.find((project) => project.id === activeProjectId)
      : projects.find((project) => project.story === story);
    const saved = await api.saveProject({
      id: existing?.id,
      title: existing?.title || makeProjectTitle(storyOverride),
      story: storyOverride,
      notes: notesOverride,
      segments: segmentsToSave,
      images,
    });
    setActiveProjectId(saved.id);
    setProjects(await api.listProjects());
    return saved.id;
  };

  const saveCurrentProject = async () => {
    if (!story.trim()) return;
    try {
      await flushImageSaves();
      await persistSegments(segments);
    } catch (saveError) {
      setError(saveError.message);
    }
  };

  const loadProject = async (id) => {
    try {
      const project = await api.getProject(id);
      setStory(project.story || "");
      setNotes(project.notes || "");
      setSegments(reindexSegments(project.segments || []));
      setSelectedIndex(0);
      setActiveProjectId(id);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const deleteCurrentProject = async () => {
    if (!activeProjectId) return;
    await api.deleteProject(activeProjectId);
    setActiveProjectId(null);
    setSegments([]);
    setSelectedIndex(0);
    setProjects(await api.listProjects());
  };

  const deleteImage = async (id) => {
    clearTimeout(imageSaveTimers.current.get(id));
    imageSaveTimers.current.delete(id);
    await api.deleteImage(id);
    setImages((prev) => prev.filter((image) => image.id !== id));
  };

  const runScriptAudit = async () => {
    if (!story.trim() || auditingScriptRef.current) return;
    auditingScriptRef.current = true;
    setAuditingScript(true);
    setError("");
    setNotice("");
    const controller = new AbortController();
    auditCtrlRef.current = controller;
    try {
      const result = await api.scriptAudit(
        {
          story,
          notes,
          images,
          demoMode: engine === "demo",
        },
        controller.signal,
      );
      if (result.story) setStory(result.story);
      if (result.notes !== undefined) setNotes(result.notes);
      const nextSegments = segments.map((segment) => {
        let text = String(segment.storyText || "");
        for (const fix of result.appliedFixes || []) {
          if (fix.sentence) {
            text = text
              .split(fix.sentence)
              .join(fix.replacement || fix.sentence);
          }
        }
        return { ...segment, storyText: text };
      });
      setSegments(nextSegments);
      setScriptAuditResult(result);
      playCompleteSound();
      try {
        const savedId = await persistSegments(
          nextSegments,
          result.notes || notes,
          result.story || story,
        );
        if (savedId) {
          const reloaded = await api.getProject(savedId);
          if (reloaded) {
            setStory(reloaded.story || "");
            setNotes(reloaded.notes || "");
            setSegments(reloaded.segments || []);
          }
        }
      } catch (saveError) {
        setError(`剧本预审完成，但自动保存失败：${saveError.message}`);
      }
    } catch (auditError) {
      if (auditError.name === "AbortError") {
        setError("已停止剧本预审");
      } else {
        setError(auditError.message);
      }
    } finally {
      auditingScriptRef.current = false;
      setAuditingScript(false);
      auditCtrlRef.current = null;
    }
  };

  const nextAuditRound = () => {
    setScriptAuditResult(null);
    runScriptAudit();
  };

  const generateSegments = async () => {
    if (segmentingRef.current) return;
    segmentingRef.current = true;
    setSegmenting(true);
    setError("");
    setManualPrompt("");
    const controller = new AbortController();
    segmentCtrlRef.current = controller;
    try {
      await flushImageSaves();
      const result = await api.segment(
        {
          story,
          notes,
          defaultDuration: duration,
          demoMode: engine === "demo",
          images,
          ...(inputMode === "screenplay" ? { inputMode: "screenplay" } : {}),
        },
        controller.signal,
      );
      const nextNotes = result.notes || notes;
      setNotes(nextNotes);
      setSegments(reindexSegments(result.segments));
      setSelectedIndex(0);
      playCompleteSound();
      const logicIssues = collectLogicIssues(result.segments);
      if (logicIssues.length) {
        setScriptIssue({ source: "分段", issues: logicIssues });
      }
      try {
        await persistSegments(result.segments, nextNotes);
      } catch (saveError) {
        setError(`分段完成，但自动保存失败：${saveError.message}`);
      }
    } catch (segmentError) {
      if (segmentError.name === "AbortError") {
        setError("已停止分段");
      } else {
        setError(segmentError.message);
      }
    } finally {
      segmentingRef.current = false;
      setSegmenting(false);
      segmentCtrlRef.current = null;
    }
  };

  const expandAllSegments = async () => {
    if (!segments.length || expandingRef.current) return;
    expandingRef.current = true;
    setExpanding(true);
    setError("");
    setManualPrompt("");
    const controller = new AbortController();
    expandCtrlRef.current = controller;
    try {
      await flushImageSaves();
      const result = await api.expand(
        {
          story,
          notes,
          segments,
          images,
          demoMode: engine === "demo",
          defaultDuration: duration,
        },
        controller.signal,
      );
      setSegments(reindexSegments(result.segments));
      setSelectedIndex(0);
      playCompleteSound();
      const logicIssues = collectLogicIssues(result.segments);
      if (logicIssues.length) {
        setScriptIssue({ source: "时长检测", issues: logicIssues });
      }
      try {
        await persistSegments(result.segments);
      } catch (saveError) {
        setError(`时长检测完成，但自动保存失败：${saveError.message}`);
      }
    } catch (expandError) {
      if (expandError.name === "AbortError") {
        setError("已停止时长检测");
      } else {
        setError(expandError.message);
      }
    } finally {
      expandingRef.current = false;
      setExpanding(false);
      expandCtrlRef.current = null;
    }
  };

  const reenrichSegments = async () => {
    if (!segments.length || reenrichingRef.current) return;
    reenrichingRef.current = true;
    setReenriching(true);
    setError("");
    setManualPrompt("");
    try {
      await flushImageSaves();
      const result = await api.reenrich({
        story,
        notes,
        segments,
        images,
        demoMode: engine === "demo",
        defaultDuration: duration,
      });
      setSegments(reindexSegments(result.segments));
      setSelectedIndex(0);
      playCompleteSound();
      setNotice(`导演细化完成，共 ${result.count || result.segments.length} 段`);
      try {
        await persistSegments(result.segments);
      } catch (saveError) {
        setError(`导演细化完成，但自动保存失败：${saveError.message}`);
      }
    } catch (reenrichError) {
      setError(reenrichError.message);
    } finally {
      reenrichingRef.current = false;
      setReenriching(false);
    }
  };

  const runLogicCheckFlow = async ({
    initialSegments,
    initialNotes,
    initialStory,
    signal,
    onStatus,
    onlyFailed = false,
    segmentIds = null,
    originalFixes = null,
  }) => {
    let working = initialSegments;
    let nextNotes = initialNotes;
    let nextStory = initialStory;
    let fixed = 0;
    let unresolved = 0;
    let skipped = 0;
    const idSet =
      Array.isArray(segmentIds) && segmentIds.length
        ? new Set(segmentIds.map(String))
        : null;
    const targets = working
      .map((segment, index) => ({ segment, index }))
      .filter(({ segment }) =>
        idSet
          ? idSet.has(String(segment.id))
          : onlyFailed
            ? segment.logicCheck?.passed === false
            : true,
      );
    for (let i = 0; i < targets.length; i += 1) {
      const { segment, index } = targets[i];
      if (signal?.aborted) {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        throw error;
      }
      onStatus?.(`逻辑/机位检测：${i + 1}/${targets.length}…`);
      let result;
      try {
        result = await api.logicCheck({
          story: nextStory,
          notes: nextNotes,
          segments: working,
          images,
          demoMode: engine === "demo",
          defaultDuration: duration,
          sequential: true,
          segmentIds: [segment.id],
          originalFixes,
        }, signal);
      } catch (error) {
        skipped += 1;
        onStatus?.(`逻辑/机位检测：${i + 1}/${targets.length} 检测失败，已跳过…`);
        continue;
      }
      working = reindexSegments(result.segments);
      if (result.story) nextStory = result.story;
      const targetId = String(segment.id || "");
      const issueForTarget = result.issues.find(
        (item) => String(item.segmentId || "") === targetId,
      );
      if (targetId && !issueForTarget) {
        working = working.map((item) => {
          if (String(item.id || "") !== targetId) return item;
          return {
            ...item,
            logicCheck: {
              passed: true,
              issues: "",
              fixedBy: null,
              error: false,
              originalFixes: [],
            },
            cameraCheck: {
              passed: true,
              issues: "",
              fixedBy: null,
              error: false,
            },
          };
        });
      }
      setSegments(working);
      if (nextStory !== initialStory) setStory(nextStory);
      const issue = result.issues.find(
        (item) => item.segmentId === segment.id,
      );
      if (issue?.resolved === true) fixed += 1;
      else if (issue) unresolved += 1;
      try {
        await persistSegments(working, nextNotes, nextStory);
      } catch (saveError) {
        setError(`第 ${index + 1} 段检测完成，但自动保存失败：${saveError.message}`);
      }
      const originalIssues = result.issues.filter(
        (item) => Array.isArray(item.originalFixes) && item.originalFixes.length,
      );
      if (originalIssues.length) {
        setOriginalFixModal({
          items: originalIssues.map((issue) => ({
            segmentId: issue.segmentId,
            title: issue.title,
            fixes: issue.originalFixes,
          })),
        });
        onStatus?.(`第 ${index + 1} 段检测到原文冲突，等待确认…`);
        return {
          segments: working,
          notes: nextNotes,
          story: nextStory,
          fixed,
          unresolved,
          skipped,
          stoppedByOriginal: true,
        };
      }
    }
    return {
      segments: working,
      notes: nextNotes,
      story: nextStory,
      fixed,
      unresolved,
      skipped,
      stoppedByOriginal: false,
    };
  };

  const runLogicCheck = async ({ onlyFailed = false, segmentIds, originalFixes } = {}) => {
    if (!segments.length || logicCheckingRef.current) return;
    logicCheckingRef.current = true;
    setLogicChecking(true);
    setOriginalFixModal(null);
    setError("");
    setNotice("");
    const controller = new AbortController();
    logicCheckCtrlRef.current = controller;
    logicCheckManualAbortRef.current = false;
    const timeout = setTimeout(() => controller.abort(), 60 * 60 * 1000);
    try {
      const result = await runLogicCheckFlow({
        initialSegments: segments,
        initialNotes: notes,
        initialStory: story,
        signal: controller.signal,
        onStatus: (message) => setNotice(message),
        onlyFailed,
        segmentIds,
        originalFixes,
      });
      playCompleteSound();
      if (result.stoppedByOriginal) return;
      if (result.fixed + result.unresolved + result.skipped > 0) {
        setNotice(
          `逻辑/机位检测完成：修复 ${result.fixed} 段，未通过 ${result.unresolved} 段${
            result.skipped ? `，检测失败跳过 ${result.skipped} 段` : ""
          }`,
        );
      } else {
        setNotice("逻辑/机位检测完成，未发现逻辑问题");
      }
    } catch (logicError) {
      if (logicError.name === "AbortError") {
        setError(
          logicCheckManualAbortRef.current
            ? "已停止逻辑/机位检测"
            : "逻辑/机位检测超过 60 分钟已自动停止，已完成片段已保存",
        );
      } else {
        setError(logicError.message);
      }
    } finally {
      clearTimeout(timeout);
      logicCheckingRef.current = false;
      setLogicChecking(false);
      logicCheckCtrlRef.current = null;
    }
  };

  const repairFailedSegments = () => runLogicCheck({ onlyFailed: true });

  const repairSegment = (index) => {
    const segment = segments[index];
    if (segment) runLogicCheck({ segmentIds: [segment.id] });
  };

  // 停止按钮：abort 对应请求，前端立即恢复可操作状态（后端在途请求的结果会被丢弃）
  const stopSegmenting = () => segmentCtrlRef.current?.abort();
  const stopAuditing = () => auditCtrlRef.current?.abort();
  const stopExpanding = () => expandCtrlRef.current?.abort();
  const stopLogicCheck = () => {
    logicCheckManualAbortRef.current = true;
    logicCheckCtrlRef.current?.abort();
  };

  const applyOriginalFixes = async (items) => {
    setOriginalFixModal(null);
    const fixes = items.flatMap((item) =>
      (item.fixes || []).map((fix) => ({
        segmentId: item.segmentId,
        sentence: fix.sentence,
        replacement: fix.replacement,
      })),
    );
    const segmentIds = [...new Set(items.map((item) => item.segmentId))];
    await runLogicCheck({ segmentIds, originalFixes: fixes });
  };

  const applyCameraProposal = () => {
    const resolve = cameraProposalResolver.current;
    cameraProposalResolver.current = null;
    setCameraProposal(null);
    if (resolve) resolve(true);
  };

  const rejectCameraProposal = () => {
    const resolve = cameraProposalResolver.current;
    cameraProposalResolver.current = null;
    setCameraProposal(null);
    if (resolve) resolve(false);
  };

  const runCameraFlow = async ({
    segments: initialSegments,
    notes: initialNotes,
    signal,
    onStatus,
  }) => {
    let working = initialSegments;
    let nextNotes = initialNotes;
    let fixed = 0;
    let unresolved = 0;
    let skipped = 0;
    const targets = working
      .map((segment, index) => ({ segment, index }))
      .filter(
        ({ segment }) =>
          segment.cameraCheck?.passed !== true &&
          Array.isArray(segment.shots) &&
          segment.shots.length > 0 &&
          segment.manualCameras !== true,
      );
    for (let i = 0; i < targets.length; i += 1) {
      const { segment, index } = targets[i];
      if (signal?.aborted) {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        throw error;
      }
      onStatus?.(`机位检测：${i + 1}/${targets.length}…`);
      let result;
      try {
        result = await api.cameraCheck(
          {
            story,
            notes: nextNotes,
            segments: working,
            segmentIds: [segment.id],
            images,
            demoMode: engine === "demo",
            defaultDuration: duration,
          },
          signal,
        );
      } catch (error) {
        skipped += 1;
        onStatus?.(`机位检测：${i + 1}/${targets.length} 检测失败，已跳过…`);
        continue;
      }
      const issue = result.issues.find(
        (item) => item.segmentId === segment.id,
      );
      working = reindexSegments(result.segments);
      if (result.notes) nextNotes = result.notes;
      const saveProgress = async () => {
        try {
          await persistSegments(working, nextNotes, story);
          setSegments(working);
          setNotes(nextNotes);
        } catch (saveError) {
          setError(`机位检测：片段 ${i + 1} 自动保存失败：${saveError.message}`);
        }
      };
      if (!issue) {
        onStatus?.(`机位检测：${i + 1}/${targets.length} 已通过，保存后继续…`);
        await saveProgress();
        continue;
      }
      if (issue.resolved === true) {
        fixed += 1;
        onStatus?.(`机位检测：${i + 1}/${targets.length} 已自动修复，继续下一段…`);
      } else if (issue.error) {
        skipped += 1;
        onStatus?.(`机位检测：${i + 1}/${targets.length} 检测异常，已自动通过…`);
      } else {
        unresolved += 1;
        onStatus?.(`机位检测：${i + 1}/${targets.length} 已自动应用修复，继续下一段…`);
      }
      await saveProgress();
    }
    return { segments: working, notes: nextNotes, fixed, unresolved, skipped };
  };

  const runCameraCheck = async () => {
    if (!segments.length || cameraCheckingRef.current) return;
    cameraCheckingRef.current = true;
    setCameraChecking(true);
    setError("");
    setNotice("");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60 * 60 * 1000);
    try {
      const result = await runCameraFlow({
        segments,
        notes,
        signal: controller.signal,
        onStatus: (message) => setNotice(message),
      });
      setSegments(reindexSegments(result.segments));
      if (result.notes !== notes) setNotes(result.notes);
      playCompleteSound();
      if (result.fixed + result.unresolved + result.skipped > 0) {
        setNotice(
          `机位检测完成：修复 ${result.fixed} 段，未通过 ${result.unresolved} 段${
            result.skipped ? `，检测失败跳过 ${result.skipped} 段` : ""
          }`,
        );
      } else {
        setNotice("机位检测完成，未发现机位问题");
      }
      try {
        await persistSegments(result.segments, result.notes);
      } catch (saveError) {
        setError(`机位检测完成，但自动保存失败：${saveError.message}`);
      }
    } catch (cameraError) {
      setError(cameraError.message);
    } finally {
      clearTimeout(timeout);
      cameraCheckingRef.current = false;
      setCameraChecking(false);
    }
  };

  const reattributeDialogue = async () => {
    if (reattributing) return;
    if (job && ["running", "queued", "segmenting", "generating"].includes(job.status)) {
      setError("任务运行中，请先取消任务再重新校验台词归属");
      return;
    }
    if (!job && !segments.length) {
      setError("当前没有分段数据：先载入剧本并分段，或从任务列表选择历史任务");
      return;
    }
    setReattributing(true);
    setError("");
    setNotice("");
    try {
      if (job) {
        const result = await api.reattributeDialogues(job.id);
        setNotice(`台词归属已重新校验：${result.attributed} 段完成归属`);
        await refreshJob(job.id);
      } else {
        const result = await api.attributeStandaloneSegments(segments);
        setSegments(result.segments || []);
        setNotice(result.summary || "台词归属已重新校验");
      }
    } catch (error_) {
      setError(error_.message);
    } finally {
      setReattributing(false);
    }
  };

  const runSelfCheck = async () => {
    if (!segments.length || selfCheckingRef.current) return;
    selfCheckingRef.current = true;
    setSelfChecking(true);
    setError("");
    setNotice("");
    let currentSegments = segments;
    let currentNotes = notes;
    let currentStory = story;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60 * 60 * 1000);
    try {
      await flushImageSaves();
      const needsExpand = currentSegments.some(
        (segment) =>
          !segment.fitCheck ||
          !segment.shots?.length ||
          !segment.tailFramePrediction,
      );
      if (needsExpand) {
        setNotice("一键自检：正在检测各段时长容量并拆分…");
        const expanded = await api.expand({
          story: currentStory,
          notes: currentNotes,
          segments: currentSegments,
          images,
          demoMode: engine === "demo",
          defaultDuration: duration,
          sequential: true,
        }, controller.signal);
        currentSegments = reindexSegments(expanded.segments);
        setSegments(currentSegments);
      }
      const maxRounds = 3;
      let round = 0;
      let allClean = false;
      let lastUnresolved = Infinity;
      while (round < maxRounds) {
        round += 1;
        setNotice(`一键自检：第 ${round}/${maxRounds} 轮逻辑/机位检测…`);
        const logicOutcome = await runLogicCheckFlow({
          initialSegments: currentSegments,
          initialNotes: currentNotes,
          initialStory: currentStory,
          signal: controller.signal,
          onStatus: (message) =>
            setNotice(`一键自检：第 ${round}/${maxRounds} 轮${message}`),
        });
        currentSegments = logicOutcome.segments;
        currentNotes = logicOutcome.notes;
        currentStory = logicOutcome.story || currentStory;
        if (logicOutcome.stoppedByOriginal) {
          await persistSegments(currentSegments, currentNotes, currentStory);
          return;
        }
        const unresolved = logicOutcome.unresolved;
        if (unresolved === 0) {
          allClean = true;
          break;
        }
        if (unresolved >= lastUnresolved) break;
        lastUnresolved = unresolved;
      }
      await persistSegments(currentSegments, currentNotes, currentStory);
      playCompleteSound();
      setNotice(
        allClean
          ? "一键自检完成，全部通过"
          : `一键自检完成，仍有 ${lastUnresolved === Infinity ? "若干" : lastUnresolved} 个问题未通过`,
      );
    } catch (selfError) {
      if (selfError.name === "AbortError") {
        setError("一键自检超过 60 分钟已自动停止，请分阶段运行或调整模型配置");
        try {
          await persistSegments(currentSegments, currentNotes, currentStory);
        } catch (saveError) {
          setError(`一键自检超时，自动保存失败：${saveError.message}`);
        }
      } else {
        setError(selfError.message);
      }
    } finally {
      clearTimeout(timeout);
      selfCheckingRef.current = false;
      setSelfChecking(false);
    }
  };

  const addCamera = (index, shot) => {
    if (!segments[index]) return;
    const next = [...segments];
    const current = next[index];
    const shots = [...(current.shots || []), shot].sort(
      (a, b) => timeToSeconds(a.startTime) - timeToSeconds(b.startTime),
    );
    next[index] = {
      ...current,
      shots,
      manualCameras: true,
      logicCheck: { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
      cameraCheck: { passed: true, issues: "", fixedBy: null, error: false },
    };
    const reindexed = reindexSegments(next);
    setSegments(reindexed);
    persistSegments(reindexed).catch((saveError) => {
      setError(`新增机位保存失败：${saveError.message}`);
    });
  };

  const toggleCameraExempt = (index) => {
    if (!segments[index]) return;
    const next = [...segments];
    next[index] = {
      ...next[index],
      manualCameras: !next[index].manualCameras,
      logicCheck: { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
      cameraCheck: { passed: true, issues: "", fixedBy: null, error: false },
    };
    const reindexed = reindexSegments(next);
    setSegments(reindexed);
    persistSegments(reindexed).catch((saveError) => {
      setError(`机位免检保存失败：${saveError.message}`);
    });
  };

  const updateSegmentDialogue = (index, rows, opts = {}) => {
    if (!segments[index]) return;
    const current = segments[index];
    let patched;
    if (opts.reset) {
      patched = {
        ...current,
        dialogueManual: false,
        dialogueDetails: [],
        dialogueLines: Array.isArray(opts.fallbackLines) ? opts.fallbackLines : [],
      };
    } else {
      const details = (rows || [])
        .map((item) => {
          const mode =
            item?.mode === "inner" || item?.mode === "off" || item?.mode === "speech"
            ? item.mode
            : item?.voiceover === true
              ? "off"
              : "speech";
          return {
            text: String(item?.text || "").trim(),
            speaker: String(item?.speaker || "").trim(),
            mode,
            voiceover: mode !== "speech",
          };
        })
        .filter((item) => item.text);
      patched = {
        ...current,
        dialogueDetails: details,
        dialogueLines: details.map((item) =>
          item.mode === "inner"
            ? `（心声）${item.text}`
            : item.voiceover
              ? `（画外音）${item.text}`
              : item.text,
        ),
        dialogueManual: true,
      };
    }
    const next = [...segments];
    next[index] = patched;
    const reindexed = reindexSegments(next);
    setSegments(reindexed);
    persistSegments(reindexed).catch((saveError) => {
      setError(`台词校准保存失败：${saveError.message}`);
    });
  };

  const updateSegmentText = (index, patch) => {
    if (!segments[index]) return;
    const next = [...segments];
    next[index] = { ...next[index], ...patch };
    const reindexed = reindexSegments(next);
    setSegments(reindexed);
    persistSegments(reindexed).catch((saveError) => {
      setError(`片段原文保存失败：${saveError.message}`);
    });
  };

  const regenerateSegmentPrompt = async (index) => {
    const segment = segments[index];
    if (!segment || regeneratingIndex !== null) return;
    setError("");
    setRegeneratingIndex(index);
    try {
      await flushImageSaves();
      const previous = index > 0 ? segments[index - 1] : null;
      const next = index + 1 < segments.length ? segments[index + 1] : null;
      // 抽卡必须带上一段真实尾帧/运动上下文（results.segmentIndex 是 1 基，当前段 index 的上一段 = segmentIndex 为 index 的结果）
      const prevResult = (job?.results || []).find(
        (item) => item.segmentIndex === index,
      );
      const useLastFrame = job?.options?.useLastFrame !== false;
      const continuityMode =
        index === 0 && job?.options?.startIndex === 0 && job?.initialStartFrameUrl
          ? "start"
          : index > 0 && useLastFrame && prevResult?.lastFrameUrl
            ? "continuation"
            : null;
      const result = await api.prompt({
        story,
        notes,
        segment,
        images,
        demoMode: engine === "demo",
        defaultDuration: duration,
        previous,
        next,
        useLastFrame,
        continuityMode,
        lastFramePath: prevResult?.lastFramePath || null,
        lastFrameFileUrl: prevResult?.lastFrameUrl || null,
        lastVideoPath: prevResult?.videoPath || null,
        lastVideoFileUrl: prevResult?.videoUrl || null,
      });
      setSegmentPrompts((prev) => ({
        ...prev,
        [index]: {
          prompt: result.finalPrompt || result.promptBody || "",
          mode: result.mode || segment.mode || "",
          constraintsLength: result.constraintsLength || 0,
          time: new Date().toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
          }),
        },
      }));
    } catch (promptError) {
      setError(`第 ${index + 1} 段提示词生成失败：${promptError.message}`);
    } finally {
      setRegeneratingIndex(null);
    }
  };

  const clearSegmentStatuses = async () => {
    if (!segments.length) return;
    const next = segments.map((segment) => ({
      ...segment,
      logicCheck: { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
      cameraCheck: { passed: true, issues: "", fixedBy: null, error: false },
    }));
    setSegments(next);
    setNotice("已清除所有逻辑/机位标记");
    await persistSegments(next);
  };

  const reorderTimeline = async () => {
    if (!segments.length) return;
    const next = reindexSegments(segments);
    setSegments(next);
    setNotice("已按当前顺序重新生成连续时间轴");
    await persistSegments(next);
  };

  const splitSegment = (index, mode) => {
    if (generating || !segments[index]) return;
    const segment = segments[index];
    let next = [...segments];
    if (mode === "shots") {
      const shots = Array.isArray(segment.shots) ? segment.shots : [];
      if (shots.length < 2) return;
      const children = shots.map((shot, shotIndex) => {
        const storyText = [
          shot.cameraDesc,
          shot.performance,
          shot.dialogue,
          shot.action,
        ]
          .filter(Boolean)
          .join("\n");
        return {
          ...segment,
          id: `${segment.id}-m${shotIndex + 1}`,
          title: `${segment.title} · ${shot.camera || `机位${shotIndex + 1}`}`,
          shots: [shot],
          storyText: storyText || segment.storyText || "",
          dialogueLines: shot.dialogue ? [shot.dialogue] : [],
          durationSeconds: Number(segment.durationSeconds) || 10,
          fitCheck: null,
          needsReenrich: true,
          logicCheck: { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
          cameraCheck: { passed: true, issues: "", fixedBy: null, error: false },
        };
      });
      next.splice(index, 1, ...children);
    } else if (mode === "extend") {
      next[index] = {
        ...segment,
        // 手动延长标记：续跑时长同步时跳过该段，保留手动调整的时长
        manualDuration: true,
        durationSeconds: Math.min(15, (Number(segment.durationSeconds) || 10) + 2),
        fitCheck: null,
        logicCheck: { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
        cameraCheck: { passed: true, issues: "", fixedBy: null, error: false },
      };
    } else {
      return;
    }
    const reindexed = reindexSegments(next);
    setSegments(reindexed);
    persistSegments(reindexed).catch((saveError) => {
      setError(`手动拆分保存失败：${saveError.message}`);
    });
  };

  const generatePrompt = async () => {
    const segment =
      segments[selectedIndex] || {
        id: "manual",
        title: "手动片段",
        storyText: story,
        summary: story.slice(0, 60),
        mode: "",
        durationSeconds: duration,
        imageIds: [],
        imageUsage: {},
        needsLastFrame: false,
      };
    setError("");
    try {
      await flushImageSaves();
      const result = await api.prompt({
        story,
        notes,
        segment,
        images,
        demoMode: engine === "demo",
        defaultDuration: duration,
      });
      setManualPrompt(result.finalPrompt || result.promptBody || "");
      setManualPromptConstraintsLength(result.finalPrompt ? result.constraintsLength || 0 : 0);
    } catch (promptError) {
      setError(promptError.message);
    }
  };

  const startAll = async ({
    engine,
    useLastFrame,
    startIndex,
    lastFramePath = null,
    lastFrameFileUrl = null,
    lastVideoPath = null,
    lastVideoFileUrl = null,
    pipeline = null,
    useRefVideo = false,
    singleSegment = false,
    fullAuto = false,
    initialSegments = null,
    actionRefFile = null,
  }) => {
    setError("");
    setManualPrompt("");
    try {
      await flushImageSaves();
      const pipelineMode = pipeline || localStorage.getItem("workbench-pipeline") || "minimal";
      const result = await api.createJob({
        story,
        notes,
        segments:
          initialSegments && initialSegments.length
            ? initialSegments
            : segments.length
              ? segments
              : undefined,
        engine,
        defaultDuration: duration,
        useLastFrame,
        startIndex,
        images,
        lastFramePath,
        lastFrameFileUrl,
        lastVideoPath,
        lastVideoFileUrl,
        pipeline: pipelineMode,
        useRefVideo,
        singleSegment,
        fullAuto,
      });
      // 动作迁移模式：createJob 后立即上传原始参考视频
      if (actionRefFile && pipelineMode === "actionMigrate") {
        try {
          await api.uploadActionRef(result.id, actionRefFile);
        } catch (uploadErr) {
          // 上传失败不阻断任务创建，但在任务事件里报警
          console.error("[动作迁移] 上传原始参考视频失败:", uploadErr);
        }
      }
      setJobId(result.id);
      const nextJob = await api.getJob(result.id);
      setJob(nextJob);
      setJobs((prev) => [nextJob, ...prev.filter((item) => item.id !== nextJob.id)]);
      setGenerating(true);
    } catch (runError) {
      setError(runError.message);
    }
  };

  // 动作迁移独立入口：只传参考图 + 原始参考视频，后端自动切段、跳过所有 LLM 环节
  const startActionMigration = async ({ engine, actionRefFile, defaultDuration = 10 }) => {
    if (!actionRefFile) {
      setError("请先选择原始参考视频");
      return;
    }
    setError("");
    setManualPrompt("");
    try {
      await flushImageSaves();
      const imageIds = (images || []).map((img) => img.id);
      const result = await api.startActionMigrate({
        imageIds,
        actionVideo: actionRefFile,
        defaultDuration,
        engine,
      });
      setJobId(result.id);
      const nextJob = await api.getJob(result.id);
      setJob(nextJob);
      setJobs((prev) => [nextJob, ...prev.filter((item) => item.id !== nextJob.id)]);
      setGenerating(true);
    } catch (runError) {
      setError(runError.message);
    }
  };

  const startFrom = (index) => {
    if (!segments.length) return;
    const previousResult =
      index > 0
        ? job?.results?.find((result) => result.segmentIndex === index) ||
          jobs
            .flatMap((item) => (item.results || []).filter((result) => result.segmentIndex === index))
            .find(Boolean) ||
          null
        : null;
    startAll({
      engine,
      useLastFrame: true,
      startIndex: index,
      lastFramePath: previousResult?.lastFramePath || null,
      lastFrameFileUrl: previousResult?.lastFrameUrl || null,
      lastVideoPath: previousResult?.videoPath || null,
      lastVideoFileUrl: previousResult?.videoUrl || null,
    });
  };

  const handleHqExport = async (sourceJob) => {
    if (!sourceJob?.id) return;
    setError("");
    setHqExporting(true);
    try {
      const result = await api.createHqJob(sourceJob.id);
      setJobId(result.id);
      const nextJob = await api.getJob(result.id);
      setJob(nextJob);
      setJobs((prev) => [nextJob, ...prev.filter((item) => item.id !== nextJob.id)]);
      setGenerating(true);
    } catch (hqError) {
      setError(hqError.message);
    } finally {
      setHqExporting(false);
    }
  };

  const handleDeleteJob = async (targetJob) => {
    if (!targetJob?.id || deletingJobIds.includes(targetJob.id)) return;
    const count = (targetJob.results || []).length;
    const confirmed = window.confirm(
      `删除任务 ${targetJob.id}？\n\n将删除：${count} 段视频与尾帧、提示词与复用数据、任务记录，以及导出目录中该任务的成片副本。\n\n此操作不可恢复。`,
    );
    if (!confirmed) return;
    setError("");
    setDeletingJobIds((prev) => [...prev, targetJob.id]);
    try {
      await api.deleteJob(targetJob.id, true);
      setJobs((prev) => prev.filter((item) => item.id !== targetJob.id));
      if (jobId === targetJob.id) {
        setJobId(null);
        setJob(null);
      }
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setDeletingJobIds((prev) => prev.filter((id) => id !== targetJob.id));
    }
  };

  const runSingleSegment = (index) => {
    if (!segments[index]) return;
    const previousResult =
      index > 0
        ? job?.results?.find((result) => result.segmentIndex === index) ||
          jobs
            .flatMap((item) => (item.results || []).filter((result) => result.segmentIndex === index))
            .find(Boolean) ||
          null
        : null;
    startAll({
      engine,
      useLastFrame: true,
      startIndex: index,
      lastFramePath: previousResult?.lastFramePath || null,
      lastFrameFileUrl: previousResult?.lastFrameUrl || null,
      lastVideoPath: previousResult?.videoPath || null,
      lastVideoFileUrl: previousResult?.videoUrl || null,
      singleSegment: true,
    });
  };

  const cancelJob = async () => {
    if (!jobId) return;
    await api.cancelJob(jobId);
    await refreshJob(jobId);
  };

  const generateImage = async ({
    type,
    prompt,
    name,
    inputImageId,
    inputImagePath,
    saveToImages = true,
    kind,
  }) => {
    if (imageJobType) return;
    setImageJobType(type);
    setError("");
    setNotice("");
    try {
      const result = await api.createImageJob({
        type,
        prompt,
        inputImageId,
        inputImagePath,
        saveToImages,
        label: name || type,
        kind,
      });
      if (result.image) {
        setImages(await api.listImages());
        setNotice(`生图完成并已保存到参考图：${result.image.label}`);
        playCompleteSound();
        return result.image;
      } else {
        setNotice(`生图完成：${result.url}`);
        playCompleteSound();
        return true;
      }
    } catch (imageError) {
      setError(imageError.message);
      return false;
    } finally {
      setImageJobType(null);
    }
  };

  const generateMissingAssets = async () => {
    if (generatingMissing) return;
    const missing = segments
      .flatMap((segment) =>
        (segment.imagePrompts || [])
          .filter(
            (item) =>
              item.needsGeneration === true &&
              (item.type === "character" || item.type === "scene"),
          )
          .map((item) => ({ ...item, segmentTitle: segment.title || "" })),
      )
      .filter((item) => !assetAvailable(item, images))
      .filter(
        (item, index, all) =>
          all.findIndex(
            (other) => other.type === item.type && other.name === item.name,
          ) === index,
      );
    if (!missing.length) return;
    setGeneratingMissing(true);
    setError("");
    setNotice("");
    let failed = false;
    const generatedById = new Map();
    for (const item of missing) {
      const image = await generateImage({
        type: item.type,
        prompt: item.prompt,
        name: item.name,
        saveToImages: true,
        kind: item.type,
      });
      if (image === false || image == null) {
        failed = true;
        break;
      }
      if (image?.id) generatedById.set(`${item.type}:${item.name}`, image);
    }
    if (!failed) {
      setNotice(
        `缺失资产生成完成：${missing.map((item) => item.name).join("、")}`,
      );
      setSegments((prev) =>
        prev.map((segment) => ({
          ...segment,
          imagePrompts: (segment.imagePrompts || []).map((prompt) => {
            const generated = generatedById.get(`${prompt.type}:${prompt.name}`);
            return generated
              ? { ...prompt, needsGeneration: false, generatedAsset: generated }
              : prompt;
          }),
        })),
      );
    }
    setGeneratingMissing(false);
  };

  if (!settings) {
    return (
      <div className="boot-screen">
        <Clapperboard size={30} />
        <span>正在启动工作台…</span>
        <div className="boot-server">
          <input
            className="text-input"
            type="text"
            value={bootServer}
            placeholder="后端地址（本机留空=127.0.0.1:8787，远端填 Tailscale IP:8787）"
            onChange={(event) => setBootServer(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                setServerBase(bootServer || "http://127.0.0.1:8787");
                window.location.reload();
              }
            }}
          />
          <button
            className="primary-button"
            onClick={() => {
              setServerBase(bootServer || "http://127.0.0.1:8787");
              window.location.reload();
            }}
          >
            连接
          </button>
        </div>
      </div>
    );
  }

  const generatedMediaCount = (jobs || []).reduce(
    (total, entry) => total + (entry.results || []).length,
    0,
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <Clapperboard size={22} />
          <div>
            <h1>MiniMax H3 连续剧情工作台</h1>
            <span>参考图不限 · 起始帧只用于首段 · 尾帧连续性参考</span>
          </div>
          <span className="status-pill build-tag" title="前端产物构建版本：看到 23:45 说明已加载最新代码（非最新请 Ctrl+F5 强刷）">
            <Timer size={13} />
            v{BUILD_VERSION}
          </span>
        </div>
        <div className="topbar-status">
          <span className="status-pill live" title="正片模式：草稿 + Sigma 精修双采样">
            <Clapperboard size={13} />
            正片模式
          </span>
          <span
            className={`status-pill ${isOperator ? "ok" : "muted"}`}
            title={isOperator ? "本机已填管理密钥，可操作" : "本机未填管理密钥，仅能浏览与下载视频"}
          >
            <Settings2 size={13} />
            {isOperator ? "操作模式" : "浏览模式"}
          </span>
          <button
            className="status-pill topbar-pill-button"
            title="调整每段视频时长"
            onClick={() => setSettingsOpen(true)}
          >
            <Timer size={13} />
            每段 {duration} 秒
          </button>
          <button
            className={`status-pill topbar-pill-button ${audioAssetCount ? "ok" : "muted"}`}
            title="角色音色库：为角色上传人声参考后由 AI 按台词选用，未上传时模型自动配音"
            onClick={() => setSettingsOpen(true)}
          >
            <Mic size={13} />
            {audioAssetCount ? `${audioAssetCount} 个角色音色` : "人声自动"}
          </button>
          <button className="topbar-settings" onClick={() => setSettingsOpen(true)}>
            <Settings2 size={15} />
            运行设置
          </button>
          {isOperator && (
            <>
              {SHOW_TRELLIS_UI && (
                <>
                  <button className="topbar-settings" onClick={() => setScenePrevizOpen(true)}>
                    <Boxes size={15} />
                    3D 运镜预演
                  </button>
                  <button className="topbar-settings" onClick={() => setRoomModelOpen(true)}>
                    <Boxes size={15} />
                    房间建模
                  </button>
                  <button className="topbar-settings" onClick={() => setCharRigOpen(true)}>
                    <Boxes size={15} />
                    角色动作
                  </button>
                </>
              )}
              <button className="topbar-settings" onClick={() => setAgentOpen(true)}>
                <Bot size={15} />
                总控导演
              </button>
            </>
          )}
          <span className={`status-pill ${engine === "demo" ? "demo" : "live"}`}>
            <Radio size={13} />
            {engine === "demo" ? "演示模式" : "真实工作流"}
          </span>
          <span
            className={`status-pill ${status?.comfy?.ok ? "ok" : "muted"}`}
            title={
              parallelNodeCount && parallelScenesOn
                ? `场景级并发已启用：主节点 + ${parallelNodeCount} 个附加节点同时渲染不同场景`
                : "视频渲染节点状态"
            }
          >
            <Cpu size={13} />
            ComfyUI {status?.comfy?.ok ? "在线" : "待连接"}
            {parallelNodeCount && parallelScenesOn ? ` · 并发×${parallelNodeCount + 1}` : ""}
          </span>
          <span className={`status-pill ${status?.llm?.ok || settings.app?.demoMode ? "ok" : "muted"}`}>
            <Bot size={13} />
            LLM {engine === "demo" ? "演示" : status?.llm?.ok ? "已配置" : "待配置"}
          </span>
        </div>
      </header>

      {error && (
        <div className="error-banner">
          <CircleAlert size={15} />
          <span>{error}</span>
          <button onClick={() => setError("")}>×</button>
        </div>
      )}

      {notice && (
        <div className="notice-banner">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
          <button onClick={() => setNotice("")}>×</button>
        </div>
      )}

      <main
        ref={workbenchRef}
        className={`workbench ${mediaPanelCollapsed ? "media-collapsed" : ""} ${storyCollapsed ? "story-collapsed" : ""}`}
        style={{
          "--left-width": `${leftWidth}px`,
          "--right-width": `${rightWidth}px`,
          "--bottom-height": `${bottomHeight}px`,
          "--center-top-height": `${centerTopHeight}px`,
          "--segment-card-width": `${segmentCardWidth}px`,
        }}
      >
        <ReferencePanel
          images={images}
          uploading={uploading}
          onUpload={uploadFiles}
          onUpdate={updateImage}
          onDelete={deleteImage}
          onRefresh={async () => setImages(await api.listImages())}
        />
        <div
          className="resize-handle left-resize"
          onMouseDown={(event) => startResize("left", event, () => leftWidth)}
          title="拖动调整参考图宽度"
        />
        <div className="center-column">
          {!storyCollapsed && (
            <div
              className="resize-handle center-resize"
              onMouseDown={(event) => startResize("center", event, () => centerTopHeight)}
              title="拖动调整剧情模块高度"
            />
          )}
          <StoryPanel
            collapsed={storyCollapsed}
            onToggleCollapse={(next) => {
              setStoryCollapsed(next);
              try {
                localStorage.setItem("story-panel-collapsed", next ? "1" : "0");
              } catch {
                // ignore
              }
            }}
            hasSegments={segments.length > 0}
            story={story}
            notes={notes}
            duration={duration}
            inputMode={inputMode}
            onInputModeChange={(mode) => {
              setInputMode(mode);
              localStorage.setItem("workbench-input-mode", mode);
            }}
            onStoryChange={setStory}
            onNotesChange={setNotes}
            onDurationChange={setDuration}
            onGenerateSegments={generateSegments}
            segmenting={segmenting}
            onStopSegmenting={stopSegmenting}
            onAuditScript={runScriptAudit}
            auditing={auditingScript}
            onStopAuditing={stopAuditing}
            projects={projects}
            activeProjectId={activeProjectId}
            onSaveProject={saveCurrentProject}
            onLoadProject={loadProject}
            onDeleteProject={deleteCurrentProject}
          />
          <div
            ref={playerRef}
            className={`center-player ${activeMedia ? "" : "is-empty"}`}
            style={
              playerWidth
                ? { width: playerWidth, alignSelf: "flex-start" }
                : undefined
            }
          >
            <div className="center-player-head">
              <Play size={14} />
              <strong>{activeMedia ? activeMedia.title : "成片预览"}</strong>
              {activeMedia && (
                <button
                  className="icon-button"
                  title="停止播放"
                  onClick={() => setActiveMedia(null)}
                >
                  <X size={15} />
                </button>
              )}
            </div>
            {activeMedia ? (
              <video
                key={activeMedia.videoUrl}
                src={mediaUrl(activeMedia.videoUrl)}
                controls
                autoPlay
                playsInline
                style={{ height: playerHeight }}
              />
            ) : (
              <div className="center-player-empty">
                点击分段卡上的播放键，成片在这里大屏播放
              </div>
            )}
            <div
              className="player-resize player-resize-h"
              onMouseDown={(event) =>
                startResize(
                  "player-h",
                  event,
                  () =>
                    playerRef.current?.querySelector("video, .center-player-empty")
                      ?.offsetHeight || playerHeight,
                )
              }
              title="拖动调整播放窗高度"
            />
            <div
              className="player-resize player-resize-w"
              onMouseDown={(event) =>
                startResize("player-w", event, () => playerRef.current?.offsetWidth || 800)
              }
              title="拖动调整播放窗宽度（双击恢复占满）"
              onDoubleClick={() => setPlayerWidth(0)}
            />
          </div>
          <SegmentsPanel
            segments={segments}
            images={images}
            selectedIndex={selectedIndex}
            results={job?.results || []}
            onRunFrom={startFrom}
            onRunSingle={runSingleSegment}
            generating={generating}
            currentSegmentIndex={job?.currentSegmentIndex}
            onExpandAll={expandAllSegments}
            expanding={expanding}
            onStopExpanding={stopExpanding}
            onReenrich={reenrichSegments}
            reenriching={reenriching}
            onLogicCheck={runLogicCheck}
            logicChecking={logicChecking}
            onStopLogicCheck={stopLogicCheck}
            onRepairFailed={repairFailedSegments}
            onRepairSegment={repairSegment}
            onClearStatuses={clearSegmentStatuses}
            onReorderTimeline={reorderTimeline}
            onSelfCheck={runSelfCheck}
            selfChecking={selfChecking}
            onAddCamera={addCamera}
            onToggleCameraExempt={toggleCameraExempt}
            failedCount={
              segments.filter(
                (segment) =>
                  segment.logicCheck && segment.logicCheck.passed === false,
              ).length
            }
            onGenerateImage={generateImage}
            onGenerateMissing={generateMissingAssets}
            generatingMissing={generatingMissing}
            onSplitSegment={splitSegment}
            imageJobType={imageJobType}
            onUpdateDialogue={updateSegmentDialogue}
            onUpdateSegmentText={updateSegmentText}
            onRegeneratePrompt={regenerateSegmentPrompt}
            segmentPrompts={segmentPrompts}
            regeneratingIndex={regeneratingIndex}
            onReattribute={reattributeDialogue}
            reattributing={reattributing}
            jobId={jobId}
            onPlaySegment={(result) =>
              setActiveMedia({
                videoUrl: result.videoUrl,
                title: result.title || `片段 ${result.segmentIndex}`,
                segmentIndex: result.segmentIndex,
              })
            }
            onStartCardResize={(event) =>
              startResize("card-w", event, () => segmentCardWidth)
            }
          />
        </div>
        <div
          className="resize-handle right-resize"
          onMouseDown={(event) => startResize("right", event, () => rightWidth)}
          title="拖动调整连续生成宽度"
        />
        <div className="right-column">
          <RunPanel
            job={job}
            jobId={jobId}
            jobs={jobs}
            segments={segments}
            story={story}
            generating={generating}
            engine={engine}
            settings={settings}
            onEngineChange={setEngine}
            onStartAll={startAll}
            onActionMigrate={startActionMigration}
            onStartFrom={startFrom}
            onCancel={cancelJob}
            onPrompt={generatePrompt}
            onHqExport={handleHqExport}
            hqExporting={hqExporting}
            manualPrompt={manualPrompt}
            readOnly={!isOperator}
            manualPromptConstraintsLength={manualPromptConstraintsLength}
          />
        </div>
        {!mediaPanelCollapsed && (
          <div
            className="resize-handle bottom-resize"
            onMouseDown={(event) => startResize("bottom", event, () => bottomHeight)}
            title="拖动调整成片预览高度"
          />
        )}
        {mediaPanelCollapsed ? (
          <button
            className="media-expand-tab"
            title="展开已生成视频面板"
            onClick={() => setMediaPanelCollapsed(false)}
          >
            <ChevronUp size={13} />
            已生成视频{generatedMediaCount > 0 ? ` · ${generatedMediaCount} 段` : ""}
          </button>
        ) : (
          <GeneratedMediaPanel
            jobs={jobs}
            currentJobId={jobId}
            onToggleCollapse={() => setMediaPanelCollapsed(true)}
            onPlayMedia={(result) =>
              setActiveMedia({
                videoUrl: result.videoUrl,
                title: result.title || `片段 ${result.segmentIndex}`,
                segmentIndex: result.segmentIndex,
              })
            }
            onRepairTailFrame={(result) =>
              generateImage({
                type: "tailFix",
                name: `片段${result.segmentIndex}修复尾帧`,
                inputImagePath: result.lastFramePath,
                saveToImages: true,
                kind: "lastFrame",
              })
            }
            repairingTail={imageJobType === "tailFix"}
            onDeleteJob={handleDeleteJob}
            deletingJobIds={deletingJobIds}
            readOnly={!isOperator}
          />
        )}
      </main>
      {scenePrevizOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setScenePrevizOpen(false);
        }}>
          <ScenePrevizPanel onClose={() => setScenePrevizOpen(false)} />
        </div>
      )}
      {roomModelOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setRoomModelOpen(false);
        }}>
          <RoomModelPanel onClose={() => setRoomModelOpen(false)} />
        </div>
      )}
      {charRigOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setCharRigOpen(false);
        }}>
          <CharacterRigPanel onClose={() => setCharRigOpen(false)} />
        </div>
      )}
      {agentOpen && (
        <AgentPanel jobId={jobId} job={job} onClose={() => setAgentOpen(false)} />
      )}
      {settingsOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSettingsOpen(false);
        }}>
          <div className="settings-modal">
            <div className="settings-modal-head">
              <div className="settings-modal-title">
                <Settings2 size={16} />
                <strong>运行设置</strong>
              </div>
              <button className="icon-button" title="关闭设置" onClick={() => setSettingsOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <SettingsPanel
              settings={settings}
              status={status}
              onSave={saveSettings}
              onCheck={checkStatus}
              saving={saving}
            />
          </div>
          </div>
        )}
      {scriptIssue && !storyEditOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setScriptIssue(null);
          }}
        >
          <div className="settings-modal">
            <div className="settings-modal-head">
              <div className="settings-modal-title">
                <CircleAlert size={16} />
                <strong>原文可能存在问题</strong>
              </div>
              <button className="icon-button" title="忽略" onClick={() => setScriptIssue(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="settings-modal-body">
              <p>
                在“{scriptIssue.source}”中检测到可能的原文逻辑问题，是否打开原文修改？
              </p>
              <ul className="issue-list">
                {scriptIssue.issues.map((issue, index) => (
                  <li key={`${issue.title}-${index}`}>
                    <strong>{issue.title}</strong>
                    <span>{issue.reason}</span>
                  </li>
                ))}
              </ul>
              <div className="settings-actions">
                <button
                  className="primary-button"
                  onClick={() => {
                    setStoryDraft(story);
                    setStoryEditOpen(true);
                  }}
                >
                  修改原文
                </button>
                <button className="secondary-button" onClick={() => setScriptIssue(null)}>
                  忽略
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {originalFixModal && (
        <OriginalFixModal
          items={originalFixModal.items}
          onApply={applyOriginalFixes}
          onClose={() => setOriginalFixModal(null)}
        />
      )}
      {cameraProposal && (
        <CameraRepairModal
          proposal={cameraProposal}
          onApply={applyCameraProposal}
          onReject={rejectCameraProposal}
        />
      )}
      {scriptAuditResult && (
        <ScriptAuditModal
          result={scriptAuditResult}
          onNext={nextAuditRound}
          onClose={() => setScriptAuditResult(null)}
        />
      )}
      {(job?.awaitingPositionConfirms?.length || job?.awaitingPositionConfirm) && (
        <PositionConfirmModal
          job={job}
          images={images}
          onDone={(nextImages) => {
            if (Array.isArray(nextImages)) setImages(nextImages);
            refreshJob(job.id);
          }}
        />
      )}
      {job?.awaitingWhiteMembraneConfirms?.length > 0 && (
        <WhiteMembraneConfirmModal
          job={job}
          onDone={() => refreshJob(job.id)}
        />
      )}
      <AutoPreviewRunner jobId={jobId} job={job} generating={generating} images={images} />
      {storyEditOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setStoryEditOpen(false);
          }}
        >
          <div className="settings-modal">
            <div className="settings-modal-head">
              <div className="settings-modal-title">
                <CircleAlert size={16} />
                <strong>修改原文</strong>
              </div>
              <button className="icon-button" title="取消" onClick={() => setStoryEditOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="settings-modal-body">
              <textarea
                className="story-input"
                value={storyDraft}
                onChange={(event) => setStoryDraft(event.target.value)}
              />
              <div className="settings-actions">
                <button
                  className="primary-button"
                  onClick={() => {
                    setStory(storyDraft);
                    setStoryEditOpen(false);
                    setScriptIssue(null);
                    setNotice("原文已修改，请重新分段");
                  }}
                >
                  保存修改
                </button>
                <button className="secondary-button" onClick={() => setStoryEditOpen(false)}>
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>
  );
}
