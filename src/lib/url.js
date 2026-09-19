// 后端服务器地址解析。
// 现有 Web 模式：前端与后端同源，相对路径即可（base 为空）。
// Tauri / 远程连接：用户在设置里填写后端地址（localStorage），所有 /api、/media 请求都拼上该地址。

const STORAGE_KEY = "serverBaseUrl";
const ADMIN_KEY = "adminKey";

// 用户常省略协议头直接填 "100.126.7.11:8787"——不补 http:// 会被 WebView 当相对路径，
// fetch 打到 tauri://localhost 永远连不上且无报错（启动屏卡死根因）。
function normalizeBase(raw) {
  let v = String(raw || "").trim().replace(/\/+$/, "");
  if (v && !/^https?:\/\//i.test(v)) v = `http://${v}`;
  return v;
}

export function getServerBase() {
  try {
    const saved = normalizeBase(localStorage.getItem(STORAGE_KEY) || "");
    if (saved) return saved;
  } catch {
    // 忽略
  }
  // Tauri 客户端没有同源 origin（相对路径会打到 tauri://localhost 而非后端），
  // 未填地址时默认连本机后端，避免首次启动卡在 boot screen。
  if (typeof window !== "undefined" && (window.__TAURI__ || window.__TAURI_INTERNALS__)) {
    return "http://127.0.0.1:8787";
  }
  return "";
}

export function setServerBase(value) {
  const v = normalizeBase(value);
  try {
    if (v) localStorage.setItem(STORAGE_KEY, v);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存储失败不影响本次使用
  }
  return v;
}

// 管理密钥（本机）：填了＝操作模式，请求自动带 X-Admin-Key；不填＝浏览模式（只读）。
export function getAdminKey() {
  try {
    return (localStorage.getItem(ADMIN_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function setAdminKey(value) {
  const v = String(value || "").trim();
  try {
    if (v) localStorage.setItem(ADMIN_KEY, v);
    else localStorage.removeItem(ADMIN_KEY);
  } catch {
    // 存储失败不影响本次使用
  }
  return v;
}

// 后端 API 路径 → 绝对地址
export function apiUrl(path) {
  const base = getServerBase();
  return base ? base + path : path;
}

// media 相对路径（/media/...）→ 拼 base；已是绝对 URL / data / blob 则原样返回。
export function mediaUrl(p) {
  if (!p) return p;
  const base = getServerBase();
  if (!base) return p;
  if (/^https?:\/\//i.test(p) || p.startsWith("data:") || p.startsWith("blob:")) return p;
  return base + p;
}