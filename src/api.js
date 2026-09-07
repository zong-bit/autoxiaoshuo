import { apiUrl, getAdminKey } from "./lib/url.js";

async function request(url, options = {}) {
  const adminKey = getAdminKey();
  const headers = { ...(options.headers || {}) };
  if (adminKey) headers["X-Admin-Key"] = adminKey;
  const response = await fetch(apiUrl(url), { ...options, headers });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error || `请求失败：${response.status}`);
  }
  return payload;
}

function jsonOptions(method, body) {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const api = {
  getSettings: () => request("/api/settings"),
  saveSettings: (patch) => request("/api/settings", jsonOptions("PUT", patch)),
  status: () => request("/api/status", jsonOptions("POST", {})),

  listImages: () => request("/api/images"),
  listDirectory: (dirPath = "") => request(`/api/dirs/list?path=${encodeURIComponent(dirPath)}`),
  createDirectory: (parentPath, name) =>
    request("/api/dirs/create", jsonOptions("POST", { parentPath, name })),
  uploadImage: async (file, label = "", kind = "character") => {
    const form = new FormData();
    form.append("file", file);
    form.append("label", label);
    form.append("kind", kind);
    return request("/api/images", { method: "POST", body: form });
  },
  updateImage: (id, patch) => request(`/api/images/${id}`, jsonOptions("PATCH", patch)),
  deleteImage: (id) => request(`/api/images/${id}`, { method: "DELETE" }),
  reblockImage: (id, layout) =>
    request(`/api/images/${id}/reblock`, jsonOptions("POST", { layout })),
  sceneImport: (body) => request("/api/scene/import", jsonOptions("POST", body)),
  listAudioAssets: () => request("/api/audio-assets"),
  uploadAudioAsset: async (file, label = "") => {
    const form = new FormData();
    form.append("file", file);
    form.append("label", label);
    return request("/api/audio-assets", { method: "POST", body: form });
  },
  renameAudioAsset: (id, label) =>
    request(`/api/audio-assets/${id}`, jsonOptions("PATCH", { label })),
  deleteAudioAsset: (id) => request(`/api/audio-assets/${id}`, { method: "DELETE" }),
  createImageJob: (body) => request("/api/image-jobs", jsonOptions("POST", body)),

  segment: (body, signal) =>
    request("/api/segment", { ...jsonOptions("POST", body), signal }),
  reenrich: (body) => request("/api/reenrich", jsonOptions("POST", body)),
  scriptAudit: (body, signal) =>
    request("/api/script-audit", { ...jsonOptions("POST", body), signal }),
  expand: (body, signal) =>
    request("/api/expand", { ...jsonOptions("POST", body), signal }),
  logicCheck: (body, signal) =>
    request("/api/logic-check", { ...jsonOptions("POST", body), signal }),
  cameraCheck: (body, signal) =>
    request("/api/camera-check", { ...jsonOptions("POST", body), signal }),
  prompt: (body) => request("/api/prompt", jsonOptions("POST", body)),

  createJob: (body) => request("/api/jobs", jsonOptions("POST", body)),
  createHqJob: (sourceJobId) =>
    request("/api/jobs", jsonOptions("POST", { hqFrom: sourceJobId })),
  listJobs: () => request("/api/jobs"),
  getJob: (id) => request(`/api/jobs/${id}`),
  cancelJob: (id) => request(`/api/jobs/${id}/cancel`, jsonOptions("POST", {})),
  getAgentState: (id) => request(`/api/jobs/${id}/agent`),
  agentChat: (id, body) =>
    request(`/api/jobs/${id}/agent/chat`, jsonOptions("POST", body)),
  compressAgentContext: (id) =>
    request(`/api/jobs/${id}/agent/compress`, jsonOptions("POST", {})),
  deactivateAgentDirective: (id, directiveId) =>
    request(`/api/jobs/${id}/agent/directives/${directiveId}/deactivate`, jsonOptions("POST", {})),
  markAgentNoteRead: (id, noteId) =>
    request(`/api/jobs/${id}/agent/notes/${noteId}/read`, jsonOptions("POST", {})),
  confirmPosition: (id, action, extra = {}) =>
    request(`/api/jobs/${id}/position-confirm`, jsonOptions("POST", { action, ...extra })),
  confirmWhiteMembrane: (id, action, extra = {}) =>
    request(`/api/jobs/${id}/white-membrane-confirm`, jsonOptions("POST", { action, ...extra })),
  reattributeDialogues: (id) =>
    request(`/api/jobs/${id}/reattribute-dialogues`, jsonOptions("POST", {})),
  attributeStandaloneSegments: (segments) =>
    request("/api/dialogue-attribute", jsonOptions("POST", { segments })),
  generateCameraPlan: (body) =>
    request("/api/camera-preview", jsonOptions("POST", body)),
  getCameraPlan: (jobId, segmentIndex) =>
    request(`/api/jobs/${jobId}/camera-plan/${segmentIndex}`),
  uploadCameraRef: async (jobId, segmentIndex, file, plan) => {
    const form = new FormData();
    form.append("video", file);
    if (plan) form.append("plan", JSON.stringify(plan));
    return request(`/api/jobs/${jobId}/camera-ref/${segmentIndex}`, { method: "POST", body: form });
  },
  uploadActionRef: async (jobId, file) => {
    const form = new FormData();
    form.append("video", file);
    return request(`/api/jobs/${jobId}/action-ref`, { method: "POST", body: form });
  },
  startActionMigrate: async ({ imageIds, actionVideo, defaultDuration = 10, engine = "comfy" }) => {
    const form = new FormData();
    form.append("imageIds", JSON.stringify(imageIds || []));
    form.append("actionVideo", actionVideo);
    form.append("defaultDuration", String(defaultDuration));
    form.append("engine", engine);
    return request("/api/action-migrate", { method: "POST", body: form });
  },
  listSettingsProfiles: () => request("/api/settings-profiles"),
  saveSettingsProfile: (name) =>
    request("/api/settings-profiles", jsonOptions("POST", { name })),
  applySettingsProfile: (name) =>
    request(`/api/settings-profiles/${encodeURIComponent(name)}/apply`, jsonOptions("POST", {})),
  deleteSettingsProfile: (name) =>
    request(`/api/settings-profiles/${encodeURIComponent(name)}`, { method: "DELETE" }),

  listImageTrellisAssets: () => request("/api/trellis/image-assets"),
  deleteTrellisAsset: (key, kind) =>
    request("/api/trellis/image-assets", jsonOptions("DELETE", { key, kind })),
  createMultiviewReconstruction: (body) =>
    request("/api/trellis/multiview", jsonOptions("POST", body)),
  rigCharacter: (body) => request("/api/trellis/rig", jsonOptions("POST", body)),
  ensureCharacterRig: (body) => request("/api/trellis/rig/ensure", jsonOptions("POST", body)),
  listAssetSets: () => request("/api/asset-sets"),
  saveAssetSet: (name) => request("/api/asset-sets", jsonOptions("POST", { name })),
  applyAssetSet: (name) =>
    request(`/api/asset-sets/${encodeURIComponent(name)}/apply`, jsonOptions("POST", {})),
  deleteAssetSet: (name) =>
    request(`/api/asset-sets/${encodeURIComponent(name)}`, { method: "DELETE" }),
  listVideoTemplates: () => request("/api/templates"),
  deleteJob: (id, deleteExports = true) =>
    request(`/api/jobs/${id}?exports=${deleteExports ? "1" : "0"}`, { method: "DELETE" }),

  listProjects: () => request("/api/projects"),
  getProject: (id) => request(`/api/projects/${id}`),
  saveProject: (body) => request("/api/projects", jsonOptions("POST", body)),
  deleteProject: (id) => request(`/api/projects/${id}`, { method: "DELETE" }),
};
