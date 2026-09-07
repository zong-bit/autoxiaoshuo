import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import multer from "multer";
import { loadSettings, saveSettings, publicSettings, DATA_DIR, UPLOADS_DIR, JOBS_DIR, loadSettingsProfiles, saveSettingsProfile, applySettingsProfile, deleteSettingsProfile } from "./lib/settings.js";
import { SERVER_INFO } from "./lib/serverInfo.js";
import { listImages, addImage, updateImage, removeImage } from "./lib/store.js";
import {
  listAudioAssets,
  addAudioAsset,
  updateAudioAsset,
  removeAudioAsset,
  migrateLegacyVoiceRef,
} from "./lib/audioStore.js";
import { checkLlm, withLlmAbort } from "./lib/llm.js";
import { ComfyClient } from "./lib/comfy.js";
import { requiredVideoModels } from "./lib/workflow.js";
import { gpuQueueStats } from "./lib/gpuQueue.js";
import { JobManager } from "./lib/jobs.js";
import { demoSegmentStoryWithDelay } from "./lib/demo.js";
import { listDirectories, createDirectory } from "./lib/dirs.js";
import { listProjects, saveProject, getProject, deleteProject } from "./lib/projects.js";
import { expandSegments } from "./lib/expansion.js";
import { checkSegmentsLogic, checkSegmentsCameras, applyOriginalFixes } from "./lib/logicCheck.js";
import { auditScript } from "./lib/scriptAudit.js";
import { runImageWorkflow, imageWorkflowBaseUrl } from "./lib/imageWorkflows.js";
import { extractGlobalNotes, isFreeCameraMode } from "./lib/notes.js";
import { extractDialogueLines } from "./lib/text.js";
import {
  normalizeBlockingLayout,
  blockingFingerprint,
  layoutToText,
  renderAnnotatedBase,
  ensureTempDir,
  tempAnnotatedPath,
  constrainDoorLayout,
} from "./lib/blocking.js";
import { describeCameraPlan, CAMERA_REF_FILE_PREFIX } from "./lib/cameraPreview.js";
import { importSceneFromReport, runImg2Scene } from "./lib/sceneImport.js";
import { runTrellisScene, runTrellisCharacter, runTrellisMultiview, runCharacterRig, ensureCharacterRig, listTrellisModels, listImageTrellisAssets, deleteTrellisAsset } from "./lib/trellis.js";
import { probeVideo } from "./lib/qc.js";
import { listAssetSets, saveAssetSet, applyAssetSet, deleteAssetSet } from "./lib/assetSets.js";
import { listVideoTemplates } from "./lib/workflow.js";
import * as agent from "./lib/agent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const manager = new JobManager();
const PORT = Number(process.env.PORT || 8787);

app.use(cors());
app.use(express.json({ limit: "12mb" }));
app.use("/media", express.static(DATA_DIR, { maxAge: "1h", index: false }));

// 访问鉴权：access.adminKey 非空时，写操作需 X-Admin-Key 头匹配（实现「操作/浏览模式」）。
// 未配置密钥时全放行（单机行为不变）。GET/HEAD/OPTIONS 与只读查询（/status /health）放行。
const READ_ONLY_API_PATH = new Set(["/status", "/health"]);
app.use("/api", async (req, res, next) => {
  try {
    const adminKey = String((await loadSettings()).access?.adminKey || "");
    if (!adminKey) return next();
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    if (req.method === "POST" && READ_ONLY_API_PATH.has(req.path)) return next();
    if (String(req.headers["x-admin-key"] || "") === adminKey) return next();
    return res.status(401).json({ error: "需要管理密钥（操作模式）" });
  } catch {
    // 鉴权读取异常不阻断服务，放行到下游
    return next();
  }
});

function runHandler(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      console.error(error);
      res.status(400).json({ error: error.message });
    }
  };
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), ...SERVER_INFO });
});

app.get(
  "/api/settings",
  runHandler(async (req, res) => {
    res.json(publicSettings(await loadSettings()));
  }),
);

app.put(
  "/api/settings",
  runHandler(async (req, res) => {
    const settings = await saveSettings(req.body || {});
    res.json(publicSettings(settings));
  }),
);

app.get(
  "/api/settings-profiles",
  runHandler(async (req, res) => {
    const profiles = await loadSettingsProfiles();
    res.json({
      profiles: profiles.map((item) => ({
        name: item.name,
        savedAt: item.savedAt,
        summary: item.summary,
      })),
    });
  }),
);

app.post(
  "/api/settings-profiles",
  runHandler(async (req, res) => {
    const { saved, profiles } = await saveSettingsProfile(req.body?.name || "");
    res.json({ ok: true, saved: { name: saved.name, savedAt: saved.savedAt, summary: saved.summary }, profiles: profiles.map((item) => ({ name: item.name, savedAt: item.savedAt, summary: item.summary })) });
  }),
);

app.post(
  "/api/settings-profiles/:name/apply",
  runHandler(async (req, res) => {
    const result = await applySettingsProfile(req.params.name);
    res.json({ ok: true, applied: result.profile, settings: publicSettings(result.settings) });
  }),
);

app.delete(
  "/api/settings-profiles/:name",
  runHandler(async (req, res) => {
    const profiles = await deleteSettingsProfile(req.params.name);
    res.json({ ok: true, profiles: profiles.map((item) => ({ name: item.name, savedAt: item.savedAt, summary: item.summary })) });
  }),
);

// 环境图 → 3D 运镜预演骨架导入：
// 传 reportPath 直接解析已生成的 report.json；传 imagePath 则调用 img2scene(Python) 现跑。
// 产出 anchors(墙+物) 交 Block3DEditor 渲染，作为人物落点/朝向的空间骨架。
function serverPathToUrl(filePath) {
  if (!filePath) return null;
  const norm = filePath.split("\\").join("/");
  const dataNorm = DATA_DIR.split("\\").join("/");
  if (norm.toLowerCase().startsWith(dataNorm.toLowerCase())) {
    return "/media/" + norm.slice(dataNorm.length).replace(/^\//, "");
  }
  return null;
}
app.post(
  "/api/scene/import",
  runHandler(async (req, res) => {
    const body = req.body || {};
    if (body.reportPath) {
      const data = await importSceneFromReport(body.reportPath, body);
      res.json({
        ok: true,
        mode: "report",
        ...data,
        objUrl: serverPathToUrl(body.objPath),
      });
      return;
    }
    if (body.imagePath) {
      const data = await runImg2Scene(body.imagePath, body);
      res.json({
        ok: true,
        mode: "image",
        ...data,
        objUrl: serverPathToUrl(data.objPath),
        depthUrl: serverPathToUrl(data.depthPath),
      });
      return;
    }
    throw new Error("需要 reportPath 或 imagePath");
  }),
);

// TRELLIS.2 3D 资产管线：场景单图/人物角色表 → 白膜+烘焙贴图 GLB，产物入 data/generated/。
// ComfyUI 地址取 settings.trellis.baseUrl（指向 3080Ti 的 TRELLIS ComfyUI，Tailscale 直连；
// 脚本产物经 ComfyUI /view API 下载，3080Ti 上无需跑工作台）。
app.post(
  "/api/trellis/scene",
  runHandler(async (req, res) => {
    const body = req.body || {};
    const settings = await loadSettings();
    const data = await runTrellisScene(body.imagePath, { ...body, comfyUrl: settings.trellis?.baseUrl });
    res.json({ ok: true, ...data, glbUrl: serverPathToUrl(data.glbPath), objUrl: serverPathToUrl(data.objPath) });
  }),
);
app.post(
  "/api/trellis/character",
  runHandler(async (req, res) => {
    const body = req.body || {};
    const settings = await loadSettings();
    const data = await runTrellisCharacter(body, { ...body, comfyUrl: settings.trellis?.baseUrl });
    res.json({ ok: true, ...data, glbUrl: serverPathToUrl(data.glbPath), objUrl: serverPathToUrl(data.objPath) });
  }),
);
// 房间建模：双视角(前/后)联合重建，含内间；与人物建模(character)严格区分。
app.post(
  "/api/trellis/multiview",
  runHandler(async (req, res) => {
    const body = req.body || {};
    const settings = await loadSettings();
    const data = await runTrellisMultiview(body.frontImagePath, body.backImagePath, { ...body, comfyUrl: settings.trellis?.baseUrl });
    res.json({ ok: true, ...data, glbUrl: serverPathToUrl(data.glbPath), objUrl: serverPathToUrl(data.objPath) });
  }),
);
app.get(
  "/api/trellis/models",
  runHandler(async (_req, res) => {
    res.json({ ok: true, models: await listTrellisModels() });
  }),
);
// 人物动作绑定：静态角色 GLB → 带骨骼+46动作的 GLB（Blender 权重转移，4080 本地执行）。
// 与房间建模/人物建模独立：输入是已重建的角色 GLB，输出保留骨骼可换姿势。
app.post(
  "/api/trellis/rig",
  runHandler(async (req, res) => {
    const body = req.body || {};
    const data = await runCharacterRig(body.inputGlb, body);
    res.json({ ok: true, ...data, glbUrl: serverPathToUrl(data.glbPath) });
  }),
);
app.post(
  "/api/trellis/rig/ensure",
  runHandler(async (req, res) => {
    const body = req.body || {};
    const data = await ensureCharacterRig(body.inputGlb, body);
    res.json({ ok: true, ...data, glbUrl: serverPathToUrl(data.glbPath) });
  }),
);

// 图库图片 ↔ TRELLIS 3D 资产关联：参考图卡片 3D 标记的查询/删除。
app.get(
  "/api/trellis/image-assets",
  runHandler(async (_req, res) => {
    const images = await listImages();
    res.json({ ok: true, assets: await listImageTrellisAssets(images) });
  }),
);

app.delete(
  "/api/trellis/image-assets",
  runHandler(async (req, res) => {
    const { key, kind } = req.body || {};
    const result = await deleteTrellisAsset({ key, kind });
    res.json({ ok: true, ...result });
  }),
);

app.post(
  "/api/status",
  runHandler(async (req, res) => {
    const settings = await loadSettings();
    const client = new ComfyClient(settings.comfyui.baseUrl);
    const imageClient = new ComfyClient(imageWorkflowBaseUrl(settings));
    const primaryUrl = String(settings.comfyui?.baseUrl || "").replace(/\/+$/, "");
    const extraNodes = (settings.comfyui?.nodes || [])
      .filter((node) => node?.baseUrl && node.enabled !== false)
      .map((node) => ({
        id: node.id,
        name: String(node.name || "").trim() || "渲染节点",
        baseUrl: String(node.baseUrl).trim().replace(/\/+$/, ""),
      }))
      .filter((node) => node.baseUrl && node.baseUrl !== primaryUrl);
    const [comfy, imageComfy, llm, ...nodeStatuses] = await Promise.all([
      client.status(),
      imageClient.status(),
      checkLlm(settings),
      ...extraNodes.map(async (node) => {
        const status = await new ComfyClient(node.baseUrl).status();
        if (!status.ok) return { ...node, ok: false, error: status.error, identity: null, models: null };
        const required = await requiredVideoModels(settings);
        const check = await new ComfyClient(node.baseUrl).checkVideoModels(required);
        const argv = (status.stats?.system?.argv || []).map(String);
        const mainArg = argv.find((arg) => arg.endsWith("main.py"));
        const baseIndex = argv.indexOf("--base-directory");
        const installDir = path.isAbsolute(String(mainArg || ""))
          ? path.dirname(path.dirname(mainArg))
          : baseIndex >= 0 && argv[baseIndex + 1]
            ? argv[baseIndex + 1]
            : "";
        const device = status.stats?.devices?.[0] || null;
        return {
          ...node,
          ok: true,
          error: null,
          identity: {
            installDir,
            comfyuiVersion: status.stats?.system?.comfyui_version || "",
            device: device?.name || "",
            vramGB: device ? Math.round((device.vram_total / 1073741824) * 10) / 10 : 0,
          },
          models: { ok: check.ok, missing: check.missing },
        };
      }),
    ]);
    res.json({
      comfy,
      imageComfy,
      llm,
      demoMode: settings.app.demoMode,
      parallelScenes: settings.comfyui?.parallelScenes !== false,
      gpuQueues: gpuQueueStats(),
      comfyNodes: [
        { id: "primary", name: "主渲染节点", baseUrl: primaryUrl, ok: comfy.ok, error: comfy.ok ? null : comfy.error },
        ...nodeStatuses,
      ],
    });
  }),
);

app.get(
  "/api/images",
  runHandler(async (req, res) => {
    res.json(await listImages());
  }),
);

app.get(
  "/api/dirs/list",
  runHandler(async (req, res) => {
    res.json(await listDirectories(req.query.path || ""));
  }),
);

app.post(
  "/api/dirs/create",
  runHandler(async (req, res) => {
    res.status(201).json(await createDirectory(req.body.parentPath, req.body.name));
  }),
);

app.get(
  "/api/projects",
  runHandler(async (req, res) => {
    res.json(await listProjects());
  }),
);

app.post(
  "/api/projects",
  runHandler(async (req, res) => {
    res.status(201).json(await saveProject(req.body || {}));
  }),
);

app.get(
  "/api/projects/:id",
  runHandler(async (req, res) => {
    const project = await getProject(req.params.id);
    if (!project) return res.status(404).json({ error: "剧本不存在" });
    res.json(project);
  }),
);

app.delete(
  "/api/projects/:id",
  runHandler(async (req, res) => {
    res.json({ ok: await deleteProject(req.params.id) });
  }),
);

// 整套资产集：图库＋3D 缓存快照，一键切换。
app.get(
  "/api/asset-sets",
  runHandler(async (_req, res) => {
    res.json({ ok: true, sets: await listAssetSets() });
  }),
);

app.post(
  "/api/asset-sets",
  runHandler(async (req, res) => {
    const result = await saveAssetSet(req.body?.name);
    res.status(201).json({ ok: true, ...result, sets: await listAssetSets() });
  }),
);

app.post(
  "/api/asset-sets/:name/apply",
  runHandler(async (req, res) => {
    const result = await applyAssetSet(req.params.name);
    res.json({ ok: true, ...result });
  }),
);

app.delete(
  "/api/asset-sets/:name",
  runHandler(async (req, res) => {
    await deleteAssetSet(req.params.name);
    res.json({ ok: true, sets: await listAssetSets() });
  }),
);

// H3 视频工作流模板列表：正式模板 minimax_h3_hybrid + 用户放入的极速验证模板候选
app.get(
  "/api/templates",
  runHandler(async (_req, res) => {
    res.json({ ok: true, templates: await listVideoTemplates() });
  }),
);

const tmpDir = path.join(DATA_DIR, "tmp");
const upload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, callback) => {
      await fs.mkdir(tmpDir, { recursive: true });
      callback(null, tmpDir);
    },
    filename: (req, file, callback) => {
      const safeName = file.originalname.replace(/[^\w.\u4e00-\u9fff-]/g, "_");
      callback(null, `${Date.now()}_${safeName}`);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

app.post(
  "/api/images",
  upload.single("file"),
  runHandler(async (req, res) => {
    if (!req.file) throw new Error("没有收到图片文件");
    const image = await addImage({
      filePath: req.file.path,
      originalName: req.file.originalname,
      label: req.body.label,
      kind: req.body.kind,
    });
    await fs.unlink(req.file.path).catch(() => {});
    res.status(201).json(image);
  }),
);

app.patch(
  "/api/images/:id",
  runHandler(async (req, res) => {
    const allowed = {};
    if (typeof req.body.label === "string") allowed.label = req.body.label;
    if (typeof req.body.kind === "string") allowed.kind = req.body.kind;
    res.json(await updateImage(req.params.id, allowed));
  }),
);

app.delete(
  "/api/images/:id",
  runHandler(async (req, res) => {
    res.json({ ok: await removeImage(req.params.id) });
  }),
);

app.post(
  "/api/images/:id/reblock",
  runHandler(async (req, res) => {
    const images = await listImages();
    const source = images.find((image) => image.id === req.params.id);
    if (!source || source.kind !== "position") throw new Error("位置关系图不存在");
    if (!source.blockingLayout) {
      throw new Error("该位置图由旧版流程生成（无布局数据），无法编辑——请删除后重跑任务，新版会带可编辑布局");
    }
    const settings = await loadSettings();
    const sceneImage = source.blockingSceneImageId
      ? images.find((image) => image.id === source.blockingSceneImageId)
      : null;
    if (!sceneImage) throw new Error("找不到该位置图关联的场景底图，无法重新合成");
    const placedRefs = String(source.blockingRefLabels || "")
      .split(";")
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq <= 0) return null;
        const name = pair.slice(0, eq).trim();
        const label = pair.slice(eq + 1).trim();
        const image = images.find(
          (item) => item.kind === "character" && String(item.label || "").trim() === label,
        );
        return image ? { name, image } : null;
      })
      .filter(Boolean);
    const layout = constrainDoorLayout(
      normalizeBlockingLayout(req.body?.layout, placedRefs.map((item) => item.name)),
    );
    if (!layout) throw new Error("布局数据无效：需要至少一个人物及其坐标");
    if (layout.missing.length) {
      throw new Error(`布局缺少人物：${layout.missing.join("、")}（开场人物必须全部在场）`);
    }
    const fingerprint = blockingFingerprint(layout, sceneImage.id);
    const tmpDir = await ensureTempDir(path.join(DATA_DIR, "tmp"));
    const annotatedPath = tempAnnotatedPath(tmpDir, fingerprint);
    await renderAnnotatedBase({
      scenePath: path.join(UPLOADS_DIR, sceneImage.filename),
      layout,
      outputPath: annotatedPath,
      minimal: true,
    });
    const visionReady = Boolean(settings.llm?.visionEnabled);
    const labelBase = String(source.label || "").replace(/（校验未过）$/, "").trim();
    const pseudoJob = {
      id: `reblock_${Date.now().toString(36)}`,
      settings,
      images: [],
      options: { engine: "real" },
      controller: { signal: null },
      events: [],
      listeners: new Set(),
    };
    const waitingJob = manager.findPositionConfirmJob(labelBase);
    const onEvent = waitingJob
      ? (message) => manager.addEvent(waitingJob, "opening_frame", `[布局重合成] ${message}`)
      : () => {};
    if (waitingJob) {
      manager.addEvent(
        waitingJob,
        "opening_frame",
        "已收到布局编辑，开始重新合成位置图（双轨：图片编辑+H3抽帧，约 10-30 分钟），期间任务日志会实时显示进度",
      );
    }
    const synthesis = await manager.runPositionPipeline(pseudoJob, {
      settings,
      sceneName: labelBase.replace(/^位置关系·/, ""),
      sceneImage,
      placedRefs,
      layoutBrief: layoutToText(layout),
      layoutChecks: [],
      layout,
      visionReady,
      onEvent,
    });
    const annotatedImage = await addImage({
      filePath: annotatedPath,
      originalName: `blocking_${Date.now()}.png`,
      label: `站位标注·${labelBase.replace(/^位置关系·/, "")}`,
      kind: "blocking",
      extra: { note: "合成位置图的标注底图：人物站位/朝向标记画在场景底图上，仅供查看，不作为生成参考" },
    });
    const image = await addImage({
      filePath: synthesis.imagePath,
      originalName: `position_${Date.now()}.png`,
      label: synthesis.passed ? labelBase : `${labelBase}（校验未过）`,
      kind: "position",
      extra: {
        blockingLayout: layout,
        blockingFingerprint: fingerprint,
        blockingSceneImageId: sceneImage.id,
        blockingRefLabels: source.blockingRefLabels,
        blockingAnnotatedImageId: annotatedImage.id,
        blockingLayoutV: 2,
      },
    });
    await removeImage(source.id);
    if (waitingJob) {
      manager.refreshPositionConfirmContext(waitingJob, {
        image,
        passed: synthesis.passed,
        issues: synthesis.verify?.issues || "",
        attempts: 1,
      });
    }
    res.json({ image, blockingAnnotatedImage: annotatedImage, passed: synthesis.passed, issues: synthesis.verify?.issues || "" });
  }),
);

const AUDIO_EXTENSIONS = [".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac", ".webm"];
const audioUpload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, callback) => {
      await fs.mkdir(UPLOADS_DIR, { recursive: true });
      callback(null, UPLOADS_DIR);
    },
    filename: (req, file, callback) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".wav";
      callback(null, `voiceref_${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (AUDIO_EXTENSIONS.includes(ext)) callback(null, true);
    else callback(new Error(`仅支持音频文件：${AUDIO_EXTENSIONS.join(" ")}`));
  },
});

app.get(
  "/api/audio-assets",
  runHandler(async (req, res) => {
    res.json({ assets: await listAudioAssets() });
  }),
);

app.post(
  "/api/audio-assets",
  audioUpload.single("file"),
  runHandler(async (req, res) => {
    if (!req.file) throw new Error("没有收到音频文件");
    const label = String(req.body?.label || "").trim();
    const asset = await addAudioAsset({
      filePath: req.file.path,
      originalName: req.file.originalname,
      label,
    });
    await fs.unlink(req.file.path).catch(() => {});
    res.status(201).json(asset);
  }),
);

app.patch(
  "/api/audio-assets/:id",
  runHandler(async (req, res) => {
    if (typeof req.body?.label !== "string") throw new Error("缺少 label");
    res.json(await updateAudioAsset(req.params.id, { label: req.body.label }));
  }),
);

app.delete(
  "/api/audio-assets/:id",
  runHandler(async (req, res) => {
    res.json({ ok: await removeAudioAsset(req.params.id) });
  }),
);

app.post(
  "/api/image-jobs",
  runHandler(async (req, res) => {
    const {
      type,
      prompt,
      inputImageId,
      inputImagePath,
      saveToImages = false,
      label,
      kind,
    } = req.body || {};
    if (!["character", "scene", "tailFix"].includes(type)) {
      throw new Error("生图工作流类型必须是 character、scene 或 tailFix");
    }
    const settings = await loadSettings();
    let inputPath = typeof inputImagePath === "string" ? inputImagePath : null;
    if (!inputPath && inputImageId) {
      const images = await listImages();
      const image = images.find((item) => item.id === inputImageId);
      if (image) inputPath = path.join(UPLOADS_DIR, image.filename);
    }
    const result = await runImageWorkflow({
      type,
      prompt,
      inputPath,
      settings,
      label,
    });
    let image = null;
    if (saveToImages) {
      const safeLabel = String(label || result.label || type);
      const imageKind = kind || (type === "character" ? "character" : type === "scene" ? "scene" : "lastFrame");
      const ext = path.extname(result.path).toLowerCase() || ".png";
      image = await addImage({
        filePath: result.path,
        originalName: `${type}_${Date.now()}${ext}`,
        label: safeLabel,
        kind: imageKind,
      });
    }
    res.status(201).json({ ...result, image });
  }),
);

// 预览类接口的客户端断开取消：前端「停止」会断开连接，req 一 close 就 abort，
// 通过 withLlmAbort 注入当前请求作用域，中断所有在途/排队中的 LLM 调用。
function clientAbortController(req) {
  const controller = new AbortController();
  req.on("close", () => controller.abort());
  return controller;
}

app.post(
  "/api/segment",
  runHandler(async (req, res) => {
    const { story, notes = "", defaultDuration = 10, demoMode = false, images, inputMode } = req.body;
    if (!story || !String(story).trim()) throw new Error("请先输入小说或剧情内容");
    const settings = await loadSettings();
    const resolvedImages = images || (await listImages());
    const engine = demoMode ? "demo" : "comfy";
    const tempJob = {
      story: String(story),
      notes: String(notes || ""),
      images: resolvedImages,
      settings,
      options: {
        defaultDuration: Number(defaultDuration),
        engine,
        ...(inputMode === "screenplay" ? { inputMode: "screenplay" } : {}),
      },
    };
    const segments = demoMode
      ? (await demoSegmentStoryWithDelay(story, Number(defaultDuration))).map((segment) => ({
          ...segment,
          globalNotes: String(notes || ""),
        }))
      : await withLlmAbort(clientAbortController(req), () => manager.segmentStory(tempJob));
    res.json({ segments, count: segments.length, notes: tempJob.notes });
  }),
);

app.post(
  "/api/reenrich",
  runHandler(async (req, res) => {
    const {
      story = "",
      notes = "",
      segments,
      images,
      demoMode = false,
      defaultDuration = 10,
    } = req.body;
    if (!Array.isArray(segments) || !segments.length) throw new Error("请先生成分段");
    const settings = await loadSettings();
    const resolvedImages = images || (await listImages());
    const extractedStory = extractGlobalNotes(String(story || ""));
    const cleanStory = extractedStory.cleanStory;
    const resolvedSegments = Array.isArray(segments)
      ? segments.map((segment) => ({
          ...segment,
          globalNotes: segment.globalNotes || String(notes || ""),
          dialogueLines: segment.dialogueLines || extractDialogueLines(segment.storyText || ""),
        }))
      : segments;
    if (demoMode) {
      res.json({ segments: resolvedSegments, count: resolvedSegments.length, notes: extractedStory.notes });
      return;
    }
    const enriched = await manager.enrichSegments({
      segments: resolvedSegments,
      story: cleanStory,
      globalNotes: extractedStory.notes || String(notes || ""),
      images: resolvedImages,
      settings,
      duration: Number(defaultDuration) || 10,
    });
    res.json({ segments: enriched, count: enriched.length, notes: extractedStory.notes });
  }),
);

app.post(
  "/api/expand",
  runHandler(async (req, res) => {
    const { story, notes = "", segments, images, demoMode = false, defaultDuration = 10 } = req.body;
    if (!Array.isArray(segments) || !segments.length) throw new Error("请先生成分段");
    if (!story || !String(story).trim()) throw new Error("请先输入小说或剧情内容");
    const controller = clientAbortController(req);
    const settings = await loadSettings();
    const extractedStory = extractGlobalNotes(String(story));
    const cleanStory = extractedStory.cleanStory;
    const resolvedSegments = Array.isArray(segments)
      ? segments.map((segment) => ({
          ...segment,
          globalNotes: segment.globalNotes || String(notes || ""),
          dialogueLines: segment.dialogueLines || extractDialogueLines(segment.storyText || ""),
        }))
      : segments;
    const hasUnitRanges = resolvedSegments.every(
      (segment) => Number(segment.startUnit) > 0,
    );
    let repairedSegments = hasUnitRanges
      ? manager.repairSegmentCoverage(resolvedSegments, cleanStory)
      : resolvedSegments;
    const fillSegments = repairedSegments.filter(
      (segment) => {
        const freeCamera = isFreeCameraMode(
          segment.globalNotes || notes || extractedStory.notes,
        );
        return (
          segment.needsReenrich ||
          (!freeCamera &&
            (!segment.shots?.length ||
              segment.shots.every(
                (shot) =>
                  !shot.cameraDesc &&
                  !shot.action &&
                  !shot.performance &&
                  !shot.dialogue,
              ))) ||
          segment.fitCheck == null ||
          !segment.tailFramePrediction
        );
      },
    );
    if (fillSegments.length) {
      const enrichedFills = await withLlmAbort(controller, async () =>
        manager.enrichSegments({
          segments: fillSegments,
          story: cleanStory,
          globalNotes: String(notes || "") || extractedStory.notes,
          images: images || (await listImages()),
          settings,
          duration: Number(defaultDuration),
          checkContentFit: false,
        }),
      );
      const enrichedById = new Map(enrichedFills.map((segment) => [segment.id, segment]));
      repairedSegments = repairedSegments.map(
        (segment) => enrichedById.get(segment.id) || segment,
      );
    }
    const expanded = await withLlmAbort(controller, async () =>
      expandSegments({
        segments: repairedSegments,
        story: cleanStory,
        images: images || (await listImages()),
        settings,
        demoMode: Boolean(demoMode),
        duration: Number(defaultDuration),
        force: true,
      }),
    );
    const missingSplit = expanded.filter(
      (segment) => {
        const freeCamera = isFreeCameraMode(
          segment.globalNotes || notes || extractedStory.notes,
        );
        return (
          (!freeCamera &&
            (!segment.shots?.length ||
              segment.shots.every(
                (shot) =>
                  !shot.cameraDesc &&
                  !shot.action &&
                  !shot.performance &&
                  !shot.dialogue,
              ))) ||
          segment.fitCheck == null ||
          !segment.tailFramePrediction
        );
      },
    );
    let finalSegments = expanded;
    if (missingSplit.length) {
      const enrichedSplit = await withLlmAbort(controller, async () =>
        manager.enrichSegments({
          segments: missingSplit,
          story: cleanStory,
          globalNotes: String(notes || "") || extractedStory.notes,
          images: images || (await listImages()),
          settings,
          duration: Number(defaultDuration),
        }),
      );
      const enrichedById = new Map(enrichedSplit.map((segment) => [segment.id, segment]));
      finalSegments = expanded.map(
        (segment) => enrichedById.get(segment.id) || segment,
      );
    }
    res.json({ segments: finalSegments, count: finalSegments.length });
  }),
);

app.post(
  "/api/script-audit",
  runHandler(async (req, res) => {
    const { story, notes = "", images, demoMode = false } = req.body;
    if (!String(story || "").trim()) throw new Error("请先输入小说或剧情内容");
    const settings = await loadSettings();
    const result = await withLlmAbort(clientAbortController(req), () =>
      auditScript({
        story,
        notes,
        images: images || [],
        settings,
        demoMode: Boolean(demoMode),
      }),
    );
    res.json(result);
  }),
);

app.post(
  "/api/logic-check",
  runHandler(async (req, res) => {
    const {
      story,
      notes = "",
      segments,
      images,
      demoMode = false,
      defaultDuration = 10,
      onlyFailed = false,
      segmentIds,
      originalFixes,
    } = req.body;
    if (!Array.isArray(segments) || !segments.length) throw new Error("请先生成分段");
    const controller = clientAbortController(req);
    const settings = await loadSettings();
    let rawStory = String(story || "");
    let resolvedSegments = segments.map((segment) => ({
      ...segment,
      dialogueLines:
        segment.dialogueLines || extractDialogueLines(segment.storyText || ""),
    }));
    if (Array.isArray(originalFixes) && originalFixes.length) {
      const applied = applyOriginalFixes(rawStory, resolvedSegments, originalFixes);
      rawStory = applied.story;
      resolvedSegments = applied.segments;
    }
    const extractedStory = extractGlobalNotes(rawStory);
    const cleanNotes = String(notes || "") || extractedStory.notes;
    resolvedSegments = resolvedSegments.map((segment) => ({
      ...segment,
      globalNotes: segment.globalNotes || cleanNotes,
    }));
    const sequential = true;
    const result = await withLlmAbort(controller, () =>
      checkSegmentsLogic({
        segments: resolvedSegments,
        story: rawStory,
        notes: cleanNotes,
        settings,
        demoMode: Boolean(demoMode),
        sequential,
        onlyFailed: Boolean(onlyFailed),
        segmentIds,
        images: images || [],
      }),
    );
    res.json({
      segments: result.segments,
      issues: result.issues,
      story: rawStory,
      count: result.segments.length,
    });
  }),
);

app.post(
  "/api/camera-check",
  runHandler(async (req, res) => {
    const {
      story,
      notes = "",
      segments,
      images,
      demoMode = false,
      segmentIds,
    } = req.body;
    if (!Array.isArray(segments) || !segments.length) throw new Error("请先生成分段");
    const controller = clientAbortController(req);
    const settings = await loadSettings();
    const extractedStory = extractGlobalNotes(String(story || ""));
    const cleanNotes = String(notes || "") || extractedStory.notes;
    const resolvedSegments = segments.map((segment) => ({
      ...segment,
      globalNotes: segment.globalNotes || cleanNotes,
      dialogueLines:
        segment.dialogueLines || extractDialogueLines(segment.storyText || ""),
    }));
    const result = await withLlmAbort(controller, () =>
      checkSegmentsCameras({
        segments: resolvedSegments,
        story: extractedStory.cleanStory,
        notes: cleanNotes,
        settings,
        demoMode: Boolean(demoMode),
        images: images || [],
        segmentIds,
      }),
    );
    const cameraPositions = result.cameraPositions || [];
    const updatedNotes = cameraPositions.length
      ? `${cleanNotes}\n\n## 机位补充（自检生成）\n${cameraPositions.join("\n")}`
      : cleanNotes;
    res.json({
      segments: result.segments,
      issues: result.issues,
      notes: updatedNotes,
      count: result.segments.length,
    });
  }),
);

app.post(
  "/api/prompt",
  runHandler(async (req, res) => {
    const {
      story,
      notes = "",
      segment,
      images,
      useLastFrame = false,
      demoMode = false,
      defaultDuration = 10,
      lastFramePath,
      lastFrameFileUrl,
      lastVideoPath,
      lastVideoFileUrl,
      continuityMode = null,
    } = req.body;
    if (!segment?.storyText) throw new Error("请先选择一个分段");
    const settings = await loadSettings();
    const resolvedImages = images || (await listImages());
    const extracted = extractGlobalNotes(String(story || ""));
    segment.globalNotes =
      segment.globalNotes || String(notes || "") || extracted.notes;
    segment.dialogueLines = segment.dialogueLines || extractDialogueLines(segment.storyText || "");
    const tempJob = {
      story: String(story || ""),
      images: resolvedImages,
      settings,
      options: {
        defaultDuration: Number(defaultDuration),
        useLastFrame,
        maxRefImages: Number(settings.generation?.maxRefImages ?? 9),
        engine: demoMode ? "demo" : "comfy",
      },
      initialStartFramePath: null,
      initialStartFrameUrl: null,
      lastFramePath: typeof lastFramePath === "string" ? lastFramePath : null,
      lastFrameFileUrl: typeof lastFrameFileUrl === "string" ? lastFrameFileUrl : null,
      lastVideoPath: typeof lastVideoPath === "string" ? lastVideoPath : null,
      lastVideoFileUrl: typeof lastVideoFileUrl === "string" ? lastVideoFileUrl : null,
    };
    const previous = req.body.previous || null;
    const next = req.body.next || null;
    const result = await manager.generateScenePrompt(
      tempJob,
      segment,
      previous,
      next,
      continuityMode,
    );
    res.json(result);
  }),
);

app.post(
  "/api/jobs",
  runHandler(async (req, res) => {
    const {
      hqFrom,
      story,
      segments,
      notes,
      engine,
      defaultDuration,
      useLastFrame,
      startIndex,
      images,
      lastFramePath,
      lastFrameFileUrl,
      lastVideoPath,
      lastVideoFileUrl,
      pipeline,
      useRefVideo,
      singleSegment,
      fullAuto,
    } = req.body;
    if (hqFrom) {
      const hqJob = await manager.createHqJob(hqFrom);
      res.status(202).json({ id: hqJob.id, status: "queued" });
      manager.run(hqJob);
      return;
    }
    if (!story || !String(story).trim()) throw new Error("请先输入小说或剧情内容");
    const job = await manager.createJob({
      story: String(story),
      segments: Array.isArray(segments) ? segments : null,
      engine,
      defaultDuration,
      useLastFrame,
      startIndex,
      images,
      lastFramePath,
      lastFrameFileUrl,
      lastVideoPath,
      lastVideoFileUrl,
      pipeline,
      useRefVideo,
      singleSegment,
      fullAuto,
    });
    res.status(202).json({ id: job.id, status: "queued" });
    manager.run(job);
  }),
);

app.get(
  "/api/jobs",
  runHandler(async (req, res) => {
    res.json(manager.list());
  }),
);

app.get(
  "/api/jobs/:id",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    res.json(manager.publicJob(job));
  }),
);

app.post(
  "/api/jobs/:id/cancel",
  runHandler(async (req, res) => {
    res.json({ ok: manager.cancel(req.params.id) });
  }),
);

app.post(
  "/api/jobs/:id/position-confirm",
  runHandler(async (req, res) => {
    res.json(await manager.resolvePositionConfirm(req.params.id, req.body || {}));
  }),
);

app.post(
  "/api/jobs/:id/white-membrane-confirm",
  runHandler(async (req, res) => {
    res.json(await manager.resolveWhiteMembraneConfirm(req.params.id, req.body || {}));
  }),
);

app.post(
  "/api/jobs/:id/reattribute-dialogues",
  runHandler(async (req, res) => {
    res.json(await manager.reattributeDialogues(req.params.id));
  }),
);

app.post(
  "/api/dialogue-attribute",
  runHandler(async (req, res) => {
    const settings = await loadSettings();
    const result = await manager.attributeStandaloneSegments(
      Array.isArray(req.body?.segments) ? req.body.segments : [],
      settings,
    );
    res.json({ ok: true, segments: result.segments, summary: result.summary });
  }),
);

app.post(
  "/api/camera-preview",
  runHandler(async (req, res) => {
    const segment = req.body?.segment;
    if (!segment || typeof segment !== "object") throw new Error("缺少分段数据");
    const settings = await loadSettings();
    const plan = await describeCameraPlan({
      settings,
      segment,
      layout: req.body?.layout || null,
      signal: null,
    });
    res.json({ ok: true, plan });
  }),
);

const cameraVideoUpload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, callback) => {
      await fs.mkdir(tmpDir, { recursive: true });
      callback(null, tmpDir);
    },
    filename: (req, file, callback) => {
      const safeName = file.originalname.replace(/[^\w.\u4e00-\u9fff-]/g, "_");
      callback(null, `${Date.now()}_${safeName}`);
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});

function cameraRefSegIndex(value) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index > 199) throw new Error("分段序号无效");
  return index;
}

app.post(
  "/api/jobs/:id/camera-ref/:segIndex",
  cameraVideoUpload.single("video"),
  runHandler(async (req, res) => {
    const segIndex = cameraRefSegIndex(req.params.segIndex);
    const jobDir = path.join(JOBS_DIR, req.params.id);
    await fs.access(path.join(jobDir, "job.json")).catch(() => {
      throw new Error("任务不存在或已删除");
    });
    let saved = null;
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      if (![".mp4", ".webm", ".mov", ".avi", ".mkv"].includes(ext)) {
        throw new Error(`不支持的预演视频格式：${ext || "(无扩展名)"}`);
      }
      const fileName = `${CAMERA_REF_FILE_PREFIX}_${String(segIndex + 1).padStart(2, "0")}${ext}`;
      await fs.mkdir(jobDir, { recursive: true });
      await fs.copyFile(req.file.path, path.join(jobDir, fileName));
      await fs.unlink(req.file.path).catch(() => {});
      // 清掉其它扩展名的旧预演文件，保证高清直出只拿到最新一份。
      for (const other of [".mp4", ".webm", ".mov", ".avi", ".mkv"]) {
        if (other === ext) continue;
        await fs.unlink(path.join(jobDir, `${CAMERA_REF_FILE_PREFIX}_${String(segIndex + 1).padStart(2, "0")}${other}`)).catch(() => {});
      }
      saved = fileName;
    }
    if (req.body?.plan) {
      try {
        const plan = JSON.parse(req.body.plan);
        if (plan && typeof plan === "object") {
          await fs.mkdir(jobDir, { recursive: true });
          await fs.writeFile(
            path.join(jobDir, `camera_plan_${String(segIndex + 1).padStart(2, "0")}.json`),
            JSON.stringify(plan, null, 2),
            "utf8",
          );
        }
      } catch {
        // plan 不是合法 JSON 时只保存视频，不阻断。
      }
    }
    res.json({ ok: true, fileName: saved });
  }),
);

// 动作迁移模式：上传整段原始参考视频，后端按各段时长自动切割、提取音轨
const actionRefUpload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, callback) => {
      await fs.mkdir(tmpDir, { recursive: true });
      callback(null, tmpDir);
    },
    filename: (_req, file, callback) => {
      const safeName = file.originalname.replace(/[^\w.\u4e00-\u9fff-]/g, "_");
      callback(null, `${Date.now()}_${safeName}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB：原始参考视频可能较长
});

const ACTION_REF_EXTENSIONS = [".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v"];
const ACTION_REF_FILE_NAME = "action_ref_video";

app.post(
  "/api/jobs/:id/action-ref",
  actionRefUpload.single("video"),
  runHandler(async (req, res) => {
    const jobDir = path.join(JOBS_DIR, req.params.id);
    await fs.access(path.join(jobDir, "job.json")).catch(() => {
      throw new Error("任务不存在或已删除");
    });
    if (!req.file) throw new Error("未上传视频文件");
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!ACTION_REF_EXTENSIONS.includes(ext)) {
      await fs.unlink(req.file.path).catch(() => {});
      throw new Error(`不支持的视频格式：${ext || "(无扩展名)"}`);
    }
    // 清掉旧的 action_ref 文件
    for (const other of ACTION_REF_EXTENSIONS) {
      await fs.unlink(path.join(jobDir, `${ACTION_REF_FILE_NAME}${other}`)).catch(() => {});
    }
    const savedName = `${ACTION_REF_FILE_NAME}${ext}`;
    const savedPath = path.join(jobDir, savedName);
    await fs.copyFile(req.file.path, savedPath);
    await fs.unlink(req.file.path).catch(() => {});
    // ffprobe 获取视频总时长
    const probe = await probeVideo(savedPath);
    res.json({
      ok: true,
      fileName: savedName,
      durationSeconds: probe.durationSeconds,
      hasAudio: probe.hasAudio,
    });
  }),
);

// 动作迁移独立入口：不走剧本分段/台词归属/导演细化那套 LLM 链路。
// 前端传参考图 ID 列表 + 整段原始参考视频（multipart），后端探测视频时长自动切段后直接进入渲染。
app.post(
  "/api/action-migrate",
  actionRefUpload.single("actionVideo"),
  runHandler(async (req, res) => {
    if (!req.file) throw new Error("缺少原始参考视频");
    const ext = path.extname(req.file.originalname || "").toLowerCase();
    if (!ACTION_REF_EXTENSIONS.includes(ext)) {
      await fs.unlink(req.file.path).catch(() => {});
      throw new Error(`不支持的视频格式：${ext || "(无扩展名)"}`);
    }
    const segDur = Math.max(2, Math.min(60, Number(req.body?.defaultDuration) || 10));
    const engine = req.body?.engine === "demo" ? "demo" : "comfy";
    let imageIds = [];
    try {
      imageIds = JSON.parse(req.body?.imageIds || "[]");
    } catch {
      imageIds = [];
    }

    // 先探测视频时长（在创建 job 之前，失败直接报错，不留半成品任务）
    const probe = await probeVideo(req.file.path);
    const totalSec = Number(probe.durationSeconds) || 0;

    const libraryImages = await listImages();
    const images = Array.isArray(imageIds) && imageIds.length
      ? libraryImages.filter((img) => imageIds.includes(img.id))
      : libraryImages;

    const job = await manager.createJob({
      story: "",
      notes: "",
      segments: null,
      engine,
      defaultDuration: segDur,
      pipeline: "actionMigrate",
      // 动作迁移必须开启跨段连续性：尾帧→下一段首帧锚定 + lastVideo 运动上下文 +
      // 潜空间接续（wantsLatentChain 依赖 useRefVideo 注入的 lastVideo 参考视频）
      useLastFrame: true,
      useRefVideo: true,
      images,
    });

    // 把上传的视频挪到 jobs/{id}/action_ref_video.*
    const jobDir = path.join(JOBS_DIR, job.id);
    await fs.mkdir(jobDir, { recursive: true });
    const savedName = `${ACTION_REF_FILE_NAME}${ext}`;
    const savedPath = path.join(jobDir, savedName);
    await fs.copyFile(req.file.path, savedPath);
    await fs.unlink(req.file.path).catch(() => {});

    // 探测成功才切段；探测失败则按单段兜底
    job.segments = totalSec > 0
      ? Array.from({ length: Math.max(1, Math.round(totalSec / segDur)) }, (_, i) => ({
          durationSeconds: segDur,
          summary: `动作迁移段 ${i + 1}（参考视频 ${(i * segDur).toFixed(1)}–${Math.min((i + 1) * segDur, totalSec).toFixed(1)}s）`,
          storyText: "",
        }))
      : [{ durationSeconds: segDur, summary: "动作迁移段 1", storyText: "" }];

    // 标记 actionMigrate 专属跳过逻辑，让 runNow 知道不用跑 LLM
    job.options.actionMigrate = true;

    manager.addEvent(
      job,
      "status",
      `[动作迁移] 参考视频已接收：${totalSec.toFixed(1)}s${probe.hasAudio !== false ? "（含音轨）" : "（无音轨）"}，按每段 ${segDur}s 自动切 ${job.segments.length} 段`,
    );

    manager.run(job);
    res.status(202).json({
      id: job.id,
      segmentCount: job.segments.length,
      totalSeconds: totalSec,
      hasAudio: probe.hasAudio !== false,
    });
  }),
);

app.get(
  "/api/jobs/:id/camera-plan/:segIndex",
  runHandler(async (req, res) => {
    const segIndex = cameraRefSegIndex(req.params.segIndex);
    const jobDir = path.join(JOBS_DIR, req.params.id);
    const planFile = path.join(jobDir, `camera_plan_${String(segIndex + 1).padStart(2, "0")}.json`);
    let plan = null;
    try {
      plan = JSON.parse(await fs.readFile(planFile, "utf8"));
    } catch {
      plan = null;
    }
    let refFile = null;
    for (const ext of [".mp4", ".webm", ".mov", ".avi", ".mkv"]) {
      const candidate = path.join(jobDir, `${CAMERA_REF_FILE_PREFIX}_${String(segIndex + 1).padStart(2, "0")}${ext}`);
      try {
        await fs.access(candidate);
        refFile = path.basename(candidate);
        break;
      } catch {
        // 该扩展名无预演视频。
      }
    }
    res.json({ ok: true, plan, refFile });
  }),
);

app.delete(
  "/api/jobs/:id",
  runHandler(async (req, res) => {
    const result = await manager.deleteJob(req.params.id, {
      deleteExports: req.query.exports !== "0",
    });
    res.json({ ok: true, ...result });
  }),
);

app.get("/api/jobs/:id/events", (req, res) => {
  const ok = manager.subscribe(req.params.id, res);
  if (!ok) res.status(404).json({ error: "任务不存在" });
});

// 总控 Agent：读取任务级对话/指令/求助记录（惰性——无记录时返回空状态）
app.get(
  "/api/jobs/:id/agent",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    const settings = await loadSettings();
    const state = agent.initAgentState(job, settings);
    res.json({ ok: true, agentState: agent.publicAgentState(job), configured: agent.isAgentConfigured(settings) });
  }),
);

// 总控 Agent：用户主动对话（带图可选）→ 写入对话/指令/系统反馈，返回回复与最新状态
app.post(
  "/api/jobs/:id/agent/chat",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    const settings = await loadSettings();
    const userText = String(req.body?.text || "").trim();
    if (!userText) return res.status(400).json({ error: "请输入要发给总控的内容" });
    // 前端传 /media/uploads/... URL，转成本地路径供视觉模型读取
    const images = (Array.isArray(req.body?.images) ? req.body.images : [])
      .filter((p) => typeof p === "string")
      .map((p) =>
        p.startsWith("/media/uploads/")
          ? path.join(UPLOADS_DIR, p.replace("/media/uploads/", ""))
          : p,
      )
      .filter(Boolean);
    const result = await agent.agentChat({
      job,
      settings,
      userText,
      images,
      materials: {
        kind: "chat",
        segmentIndex: req.body?.segmentIndex != null ? Number(req.body.segmentIndex) : job.currentSegmentIndex ?? null,
        promptBody: job.currentPrompt || "",
      },
      onEvent: (m) => manager.addEvent(job, "agent", `【总控】${m}`),
    });
    res.json({ ok: true, ...result });
  }),
);

// 总控 Agent：手动压缩上下文（立即把更早的对话压进滚动摘要，原文只留最近 2 轮）
app.post(
  "/api/jobs/:id/agent/compress",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    const settings = await loadSettings();
    if (!agent.isAgentConfigured(settings)) {
      return res.status(400).json({ error: "总控 Agent 未配置，无法压缩上下文" });
    }
    const result = await agent.compressAgentContext({
      job,
      settings,
      onEvent: (m) => manager.addEvent(job, "agent", `【总控】${m}`),
    });
    res.json({ ok: true, ...result });
  }),
);

// 总控 Agent：停用某条已下发指令（不再注入下游，但保留记录）
app.post(
  "/api/jobs/:id/agent/directives/:directiveId/deactivate",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    const list = job.agentState?.directives || [];
    const target = list.find((item) => item.id === req.params.directiveId);
    if (!target) return res.status(404).json({ error: "指令不存在" });
    target.active = false;
    await manager.persistJob(job).catch(() => {});
    res.json({ ok: true, agentState: agent.publicAgentState(job) });
  }),
);

// 总控 Agent：将系统反馈标记为已读
app.post(
  "/api/jobs/:id/agent/notes/:noteId/read",
  runHandler(async (req, res) => {
    const job = manager.get(req.params.id);
    if (!job) return res.status(404).json({ error: "任务不存在" });
    const list = job.agentState?.systemNotes || [];
    const target = list.find((item) => item.id === req.params.noteId);
    if (!target) return res.status(404).json({ error: "反馈不存在" });
    target.read = true;
    await manager.persistJob(job).catch(() => {});
    res.json({ ok: true, agentState: agent.publicAgentState(job) });
  }),
);

const distDir = path.join(__dirname, "..", "dist");
try {
  await fs.access(distDir);
  // 网页工作台仅限本机访问：Tauri 客户端自带打包界面（frontendDist 已内嵌），不依赖后端网页；
  // 远端浏览器一律 403。/api 与 /media 保持对外——远端 Tauri 客户端走 /api（写操作仍需管理密钥），
  // 远端机器浏览视频/模型拉图走 /media。
  app.use((req, res, next) => {
    const isApi = req.path === "/api" || req.path.startsWith("/api/");
    const isMedia = req.path === "/media" || req.path.startsWith("/media/");
    if (isApi || isMedia) return next();
    const host = req.socket.remoteAddress || "";
    const isLoopback = host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1";
    if (!isLoopback) {
      return res.status(403).type("text/plain; charset=utf-8").send("网页工作台仅限本机访问，请使用 Tauri 客户端");
    }
    next();
  });
  // HTML 必须每次重校验（no-cache=带 ETag 重新验证，未变走 304）：
  // 默认启发式缓存会把旧 index.html 连同旧指纹包一起钉在浏览器里，重建后页面跑的还是几轮前的旧代码。
  app.use(
    express.static(distDir, {
      setHeaders: (res, filePath) => {
        if (/\.html$/i.test(filePath)) res.setHeader("Cache-Control", "no-cache");
      },
    }),
  );
  app.get(/^(?!\/api|\/media).*/, (req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(distDir, "index.html"));
  });
} catch {
  // Dev mode: Vite serves the frontend.
}

manager.loadPersisted().then((count) => {
  if (count) console.log(`已从磁盘恢复 ${count} 个历史任务`);
}).catch((error) => {
  console.error("恢复历史任务失败:", error.message);
});

loadSettings()
  .then((settings) => migrateLegacyVoiceRef(settings))
  .then((migrated) => {
    if (migrated) console.log("已把旧的全局人声参考迁移为角色音色库的一条记录");
  })
  .catch((error) => {
    console.error("人声参考迁移失败:", error.message);
  });

const httpServer = app.listen(PORT, () => {
  console.log(`MiniMax H3 workbench API listening on http://127.0.0.1:${PORT}`);
});
// Node 默认 requestTimeout=5min，会掐断 TRELLIS 白膜生成（约 8-10 分钟）的长请求。
httpServer.requestTimeout = 0;
httpServer.headersTimeout = 60 * 60 * 1000;
