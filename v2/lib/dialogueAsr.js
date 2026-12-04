// 台词验证（ASR）：从**本段成片**里抽出音轨 → 送 ComfyUI（MiniMax H3 Speech Verify 节点，faster-whisper）转写
// → 把「应说台词 + 实际转写」作为**程序实测事实**交给质检 agent 逐句核对。
//
// 为什么比对交给 agent、不是程序算相似度：faster-whisper 的中文常输出**繁体**（「剛才」vs「刚才」），
//   字符级相似度会把对的判成错的；agent 能理解字形差异，程序只负责把事实搬齐。
// 模型：已装在 3080ti 的 ComfyUI/models/TTS/faster-whisper-small（2026-10-21 实测 6 秒转写完一段对白）。
// 失败不阻断出片/质检：ASR 不可用（缺模型/节点忙/超时）就如实写一条"台词验证不可用：<原因>"。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { readState } from "./state.js";
import { logEvent } from "./log.js";

const ASR_MODEL_DIR = "faster-whisper-small";   // ComfyUI/models/TTS 下的目录名（T8 节点接受目录名或绝对路径）

function runFfmpeg(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, out, err) => (
      error ? reject(Object.assign(error, { stderr: String(err || "").slice(-400) })) : resolve(String(out || ""))
    ));
  });
}

async function pickVideo(jobId, segment, tier) {
  const candidates = tier === "draft"
    ? [segmentRel(segment, SEG.videoDraft), segmentRel(segment, SEG.video)]
    : [segmentRel(segment, SEG.video), segmentRel(segment, SEG.videoDraft)];
  for (const rel of candidates.filter(Boolean)) {
    const abs = stateFile(jobId, rel);
    const st = await fs.stat(abs).catch(() => null);
    if (st?.isFile() && st.size > 0) return { rel, abs, tier: /draft/.test(rel) ? "draft" : "final" };
  }
  return null;
}

// 选节点：**优先真的装了这个节点的那台**（2026-10-22 实障 job-0d54a2：草稿档出在"备用"节点，
//   那台没装 MiniMaxH3SpeechVerifyT8 → 提交直接 400，台词验证静默没跑）。
//   判据是结构（能力探测）：`GET /object_info/<节点名>` 返回 `{}`/404 ＝ 没装；返回带字段的 JSON ＝ 装了。
//   所有启用的节点都没有它 → 如实返回"跑不了"，不拿别台的报错糊弄。
async function pickAsrNode(nodes) {
  const list = (Array.isArray(nodes) ? nodes : [])
    .filter((n) => n?.enabled !== false && String(n?.baseUrl || "").trim())
    .map((n) => ({ node: n, baseUrl: String(n.baseUrl).replace(/\/+$/, "") }));
  const fallback = list[0] || { node: null, baseUrl: "http://127.0.0.1:8188" };
  let probed = 0;
  for (const cand of list) {
    try {
      const r = await fetch(`${cand.baseUrl}/object_info/MiniMaxH3SpeechVerifyT8`, { signal: AbortSignal.timeout(4000) });
      probed += 1;
      if (!r.ok) continue;
      const info = await r.json().catch(() => null);
      if (info && typeof info === "object" && Object.keys(info).length > 0) return cand;
    } catch {
      // 探不到（离线/超时）→ 试下一台
    }
  }
  // 有节点能应答、但都没有这个节点 → 明确"台词验证跑不了"（别拿第一台去撞 400）
  if (probed > 0) return { node: null, baseUrl: "", error: `启用的算力节点里没有一台装了 MiniMaxH3SpeechVerifyT8（台词验证跑不了；去那台 ComfyUI 装这个节点）` };
  return fallback;
}

async function asrComfy(baseUrl, wavPath, expectedText, timeoutMs) {
  const buf = await fs.readFile(wavPath);
  const form = new FormData();
  form.append("image", new Blob([buf]), `v2asr_${Date.now()}.wav`);
  form.append("type", "input");
  const up = await fetch(`${baseUrl}/upload/image`, { method: "POST", body: form, signal: AbortSignal.timeout(120000) });
  if (!up.ok) throw new Error(`上传音轨失败：HTTP ${up.status}`);
  const uploaded = await up.json();
  const filename = String(uploaded?.name || "");
  if (!filename) throw new Error("上传音轨后没拿到文件名");
  const workflow = {
    "1": { class_type: "LoadAudio", inputs: { audio: filename } },
    // expected_text 在 T8 节点里是 forceInput：必须由文本节点喂进去（verify_only 模式下它只用于算相似度，不裁切）。
    "4": { class_type: "CR Text", inputs: { text: String(expectedText || "台词").slice(0, 4000) } },
    "2": {
      class_type: "MiniMaxH3SpeechVerifyT8",
      inputs: {
        audio: ["1", 0],
        expected_text: ["4", 0],
        verify_mode: "verify_only",
        asr_model_directory: ASR_MODEL_DIR,
        language: "Chinese",
        min_similarity: 0.5,
        beam_size: 5,
        cpu_threads: 8,
        unload_after_verify: true,
        strict: false,
        pre_padding_seconds: 0.12,
        post_padding_seconds: 0.25,
        speaker_check_mode: "off",
        speaker_model_directory: "",
        min_speaker_similarity: 0.86,
        unload_speaker_after_verify: true,
        peak_limit_dbfs: -1,
      },
    },
    // T8 的第二个输出就是转写文本；用 ShowText 带出来（它不是 output 节点，history 里只有 ShowText 有结果）。
    "3": { class_type: "ShowText|pysssss", inputs: { text: ["2", 1] } },
  };
  const submit = await fetch(`${baseUrl}/prompt`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: "v2-dialogue-asr" }), signal: AbortSignal.timeout(30000),
  });
  const submitText = await submit.text();
  if (!submit.ok) throw new Error(`提交 ASR 失败：HTTP ${submit.status} ${submitText.slice(0, 300)}`);
  const promptId = JSON.parse(submitText)?.prompt_id;
  if (!promptId) throw new Error("ASR 提交后没有 prompt_id");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const h = await fetch(`${baseUrl}/history/${promptId}`, { signal: AbortSignal.timeout(20000) });
    const data = await h.json().catch(() => ({}));
    const entry = data?.[promptId];
    if (!entry) continue;
    const status = entry.status || {};
    if (status.status_str === "error") {
      const msg = JSON.stringify(status?.messages || status).slice(0, 400);
      throw new Error(`ASR 执行失败：${msg}`);
    }
    if (status.completed === true || status.status_str === "success") {
      const out = entry.outputs?.["3"] || {};
      const text = out?.text?.[0] ?? out?.widgets_text?.[0] ?? out?.string?.[0] ?? "";
      return String(text || "");
    }
  }
  throw new Error("ASR 超时（节点可能被别的任务占用）");
}

// 主入口：返回 { ok, tier, video, transcript, expected:[{speaker,text}] } 或 { ok:false, error }
export async function verifyDialogue(jobId, segment, { settings, tier = "" } = {}) {
  const seg = parseSegIndex(segment);
  if (!isSegIndex(seg)) return { ok: false, error: `段号必须存在（如 12 / 12-1；实际 ${segment}）` };
  const picked = await pickVideo(jobId, seg, tier);
  if (!picked) return { ok: false, error: `第 ${seg} 段还没有成片（video.draft.mp4 / video.final.mp4）` };
  const nodes = Array.isArray(settings?.compute?.nodes) ? settings.compute.nodes : [];
  // 选一台**真的装了 ASR 节点**的算力节点（不再"拿第一台硬撞"）。
  const asrNode = await pickAsrNode(nodes);
  if (!asrNode.baseUrl) {
    await logEvent(jobId, { type: "dialogue_asr", segment: seg, tier: picked.tier, ok: false, error: asrNode.error });
    return { ok: false, error: asrNode.error };
  }
  const baseUrl = asrNode.baseUrl;

  const dlRes = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
  const lines = (dlRes.ok && Array.isArray(dlRes.data?.segments) ? dlRes.data.segments : [])
    .find((s) => Number(s?.index ?? s?.segment) === seg)?.lines || [];
  const expected = lines.filter((l) => l && l.drop !== true && String(l.text || "").trim())
    .map((l) => ({ speaker: String(l.speaker || "").trim(), text: String(l.text).trim() }));

  // **本段没有应说台词 → 不做 ASR**（用户 2026-10-25 实障 job-071402 第 1 段）：
  //   纯环境音/音乐送 faster-whisper，最典型的输出就是幻觉——那段真实环境音被识别成「字幕by索兰娅」，
  //   质检据此报"音轨里冒出一句像字幕署名的声音"，可用户实际听下来**只有环境音**。
  //   没有台词就没有可核的内容，跑 ASR 只会制造一条假问题，直接在源头掐掉。
  if (!expected.length) {
    await logEvent(jobId, { type: "dialogue_asr", segment: seg, tier: picked.tier, ok: true, skipped: "no-lines", expected: 0 });
    return {
      ok: true, tier: picked.tier, video: picked.rel, transcript: "", expected: [],
      skipped: "本段没有应说台词（纯环境音）→ 不做 ASR（识别幻觉会被误当成「多出来的人声」）",
    };
  }

  const tmpDir = stateFile(jobId, `segments/${seg}/_asr`);
  await fs.mkdir(tmpDir, { recursive: true });
  const wav = path.join(tmpDir, `${picked.tier}.wav`);
  try {
    await runFfmpeg(["-y", "-i", picked.abs, "-vn", "-ac", "1", "-ar", "16000", wav]);
  } catch (error) {
    return { ok: false, error: `抽音轨失败：${String(error?.stderr || error?.message || error).slice(-300)}` };
  }
  let transcript = "";
  try {
    transcript = await asrComfy(baseUrl, wav, expected.map((l) => l.text).join(" "), 10 * 60 * 1000);
  } catch (error) {
    await logEvent(jobId, { type: "dialogue_asr", segment: seg, tier: picked.tier, ok: false, error: String(error?.message || error) });
    return { ok: false, error: String(error?.message || error) };
  }
  const result = { ok: true, tier: picked.tier, video: picked.rel, transcript: String(transcript || "").trim(), expected };
  await logEvent(jobId, { type: "dialogue_asr", segment: seg, tier: picked.tier, node: baseUrl, ok: true, expected: expected.length, transcript: result.transcript.slice(0, 300) });
  return result;
}

// 给质检 agent 的一段事实文本（程序实测；ASR 不可用就如实说，不阻断质检）。
export function dialogueAsrFactText(result) {
  if (!result) return "";
  if (!result.ok) return `【台词验证（ASR，程序实测）】不可用：${result.error}`;
  // **本段没有应说台词 → 没跑 ASR**（用户 2026-10-25）：如实说明，并明确"不要据此判音轨有问题"。
  if (!result.expected.length) {
    return [
      "【台词验证（ASR，程序实测）】本段 `dialogue.json` 里**没有应说台词**（纯环境音段）→ 程序**不做语音识别**。",
      "· 因此：**不要**因为「没识别到对白」或「听到疑似人声」写 issue——纯环境音里没有人声是正常的；",
      "· 画面里也不该出现成行字幕/署名（那是画面检查的事，见规则 4.7），与音轨无关。",
    ].join("\n");
  }
  const want = result.expected.map((l) => `  · ${l.speaker ? `${l.speaker}：` : ""}「${l.text}」`).join("\n");
  return [
    `【台词验证（ASR，程序实测；对象＝${result.tier === "draft" ? "草稿档" : "正片档"}）】`,
    "· 成片音轨里实际转写出来的：",
    `  「${result.transcript || "（没识别到人声）"}」`,
    "· 本段应说的台词（dialogue.json）：",
    want,
    "请**逐句核对**：意思/字句对上就算过；faster-whisper 的中文常输出**繁体**（「剛才」vs「刚才」），字形差异**不算错**。"
      + "真的漏说、说错、被音乐盖住才写成 issue（这条是事实，不是自动判失败；要不要重出由你按台词重要性决定）。",
    // **误报口径**（用户 2026-10-25）：ASR 在环境音/音乐上会凭空产出句子，典型是「字幕by…」「请点赞订阅」
    //   「谢谢观看」这类——那不是人声，不要写成 issue；只有"应说台词对不上/被盖住"才算问题。
    "· **`转写多出来的句子`（尤其带「字幕 / by / 点赞 / 订阅 / 谢谢观看 / 频道」这类）是 ASR 幻觉**，"
      + "环境音与音乐都会触发；**不要**据此写 issue，也不要在结论里写「音轨里多出一句人声」。",
  ].join("\n");
}
