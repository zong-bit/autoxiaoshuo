// 0.6.1 六块改动的真跑验证（真调 LLM / 真出图 / 真提交出片 / 真探测节点）。
// **默认干跑**：不向 ComfyUI 提交任何任务；只有加 --submit 才真出图/真提交出片。
// 用法：node test/verify_v061.mjs                  （默认干跑：只打 LLM + 探测节点，零提交）
//       node test/verify_v061.mjs --submit         （才真出图 + 真提交出片）
//       node test/verify_v061.mjs --skip-image     （已弃用，默认即不出图；保留兼容）
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { DATA_DIR, REAL_DATA_DIR } from "../lib/paths.js";
import { callLlm } from "../lib/llm.js";
import { askAgent, readSession } from "../lib/agentSession.js";
import { listComputeNodes, selectNode, nodesFactText } from "../lib/nodes.js";
import { runImage, runVideo, resolveTier } from "../lib/media.js";
import { writeState } from "../lib/state.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(HERE, "..");
const args = process.argv.slice(2);
const submit = args.includes("--submit"); // **默认干跑**：只有 --submit 才真提交 ComfyUI
const skipImage = args.includes("--skip-image");
const onlyImage = args.includes("--only-image");

const hr = (t) => console.log(`\n==================== ${t} ====================`);
const pngSize = async (file) => {
  const fh = await fs.open(file, "r");
  const buf = Buffer.alloc(24);
  await fh.read(buf, 0, 24, 0);
  await fh.close();
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
};

async function main() {
  const settings = await loadSettings({ force: true });
  const llm = settings.llm;

  // ───────────────── ① 多模态传图 ─────────────────
  if (!onlyImage) {
  hr("① 传图（真调 LLM，带本地图片）");
  const img = path.join(REAL_DATA_DIR, "t5-live", "images", "character-年轻女人.png");
  console.log("本地图片：", img, "（", (await fs.stat(img)).size, "字节）");
  const visionJob = "v061-vision";
  await fs.mkdir(path.join(DATA_DIR, visionJob, "uploads"), { recursive: true });
  await fs.copyFile(img, path.join(DATA_DIR, visionJob, "uploads", "ref.png"));
  const ask = await askAgent(visionJob, "vision-check", {
    system: "你是看图助手，只根据你实际看到的图片内容回答，用中文一句话。",
    newFacts: ["这张图里是什么？只答一句。"],
    images: [path.join(DATA_DIR, visionJob, "uploads", "ref.png")],
    settings,
  });
  console.log("askAgent ok =", ask.ok, "，模型回答：\n  ", String(ask.data?.text || ask.error).trim().slice(0, 400));
  const sess = await readSession(visionJob, "vision-check");
  const turn = sess.entries.filter((e) => e.role === "assistant");
  console.log("会话 assistant 条数 =", turn.length, "（证明走的仍是 agentSession 唯一入口）");
  // 日志里的 images 元信息
  const logText = await fs.readFile(path.join(DATA_DIR, visionJob, "log.ndjson"), "utf8").catch(() => "");
  const turnEvent = logText.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "session-turn").pop();
  console.log("本轮实际发出的图片元信息：", JSON.stringify(turnEvent?.images || []));

  // 负例：图片读不到 → 如实报错
  try {
    await callLlm({ system: "x", messages: [{ role: "user", content: "看图" }], images: [path.join(DATA_DIR, "does-not-exist.png")], settings: llm });
    console.log("负例：竟然没报错（不符合预期）");
  } catch (error) {
    console.log("负例（图片不存在）如实报错：", String(error?.message || error));
  }
  } // end ①

  // ───────────────── ② 出图步数 + 出片两档取值 ─────────────────
  hr("② 出图步数 / 出片草稿·正片档分辨率与步数");
  if (!skipImage && submit) {
    const imageJob = "v061-image";
    await writeState(imageJob, "roles.json", {
      characters: [{ name: "测试角色", image: { id: "", kind: "角色参考图", usage: "验证用", prompt: "一个红色立方体放在木桌上，柔和正面光" } }],
    });
    const imageSettings = {
      ...publicSettings(settings),
      image: { ...settings.image, steps: 5, upscale: false, sizes: { ...settings.image.sizes, character: { width: 768, height: 512 } } },
    };
    console.log("设定：image.steps=5，尺寸 768×512，关放大（成图尺寸应＝设定尺寸）");
    const imgRes = await runImage({ jobId: imageJob, type: "character", name: "测试角色", settings: imageSettings });
    if (imgRes.ok) {
      const dims = await pngSize(imgRes.path);
      console.log("真出图成功：", JSON.stringify({
        width: imgRes.width, height: imgRes.height, steps: imgRes.steps, stepsApplied: imgRes.stepsApplied,
        upscale: imgRes.upscale, bytes: imgRes.bytes, elapsedMs: imgRes.elapsedMs, node: imgRes.nodeName, template: imgRes.template, seedNode: imgRes.seedNode,
      }));
      console.log("成图真实像素（PNG IHDR）=", `${dims.width}×${dims.height}`, "（== 设定值？", dims.width === 768 && dims.height === 512, "）");
    } else {
      console.log("真出图失败（如实）：", imgRes.error);
    }
  } else {
    console.log("（默认干跑：跳过真出图；加 --submit 才真出图）");
  }
  console.log("出片两档取值（设置 → 模板）：", JSON.stringify({ draft: resolveTier(settings, "draft"), final: resolveTier(settings, "final"), renderPlan: settings.generation.renderPlan }));

  // ───────────────── ③ 算力节点：在线/离线 ─────────────────
  if (!onlyImage) {
  hr("③ 算力节点在线/离线实测");
  const nodes = await listComputeNodes(settings, { probe: true });
  console.log("实时探测结果：");
  for (const n of nodes) {
    console.log(`  - ${n.name} ${n.baseUrl} 角色=${n.roles.join("/")} 在线=${n.online} 空闲=${n.idle} 队列=${n.queueLength} ${n.error ? "错误=" + n.error : ""}`);
  }
  // 负例：加一个不可达节点（合成设置，不污染真实配置）
  const synth = { ...publicSettings(settings), compute: { nodes: [...nodes.map((n) => ({ id: n.id, name: n.name, baseUrl: n.baseUrl, roles: n.roles, enabled: n.enabled, maxConcurrency: n.maxConcurrency })), { id: "dead-1", name: "离线测试机", baseUrl: "http://127.0.0.1:8199", roles: ["final"], enabled: true, maxConcurrency: 1 }] } };
  const synthNodes = await listComputeNodes(synth, { probe: true });
  const dead = synthNodes.find((n) => n.id === "dead-1");
  console.log("负例节点实测：", JSON.stringify({ id: dead.id, online: dead.online, error: dead.error }));
  const finalSel = await selectNode({ role: "final", settings: synth, status: synthNodes });
  console.log("正片档选点（组里有离线节点）→", JSON.stringify({ ok: finalSel.ok, node: finalSel.node?.name, idle: finalSel.idle, note: finalSel.note }));
  const onlyDead = { ...publicSettings(settings), compute: { nodes: [{ id: "dead-1", name: "离线测试机", baseUrl: "http://127.0.0.1:8199", roles: ["final"], enabled: true, maxConcurrency: 1 }] } };
  const onlyDeadNodes = await listComputeNodes(onlyDead, { probe: true });
  const deadSel = await selectNode({ role: "final", settings: onlyDead, status: onlyDeadNodes });
  console.log("正片档选点（组里只有离线节点）→ ok =", deadSel.ok, "，如实报错：", deadSel.error);
  const emptySel = await selectNode({ role: "image", settings: { ...publicSettings(settings), compute: { nodes: synthNodes.filter((n) => n.id !== "image-1").map((n) => ({ id: n.id, name: n.name, baseUrl: n.baseUrl, roles: n.roles, enabled: n.enabled, maxConcurrency: n.maxConcurrency })) } }, status: synthNodes.filter((n) => n.id !== "image-1") });
  console.log("出图档选点（组为空）→ 回退说明：", emptySel.note);

  // ───────────────── ④ 草稿/正片各提交到各自节点 ─────────────────
  hr("④ 出片路由：草稿档 → 草稿机；正片档 → 正片机（只提交拿 promptId，随后取消）" + (submit ? "" : " —— 本次零提交"));
  console.log("总控每轮会收到的事实原文（同一函数 nodesFactText 生成）：\n" + nodesFactText(nodes));
  if (submit) {
    for (const tier of ["draft", "final"]) {
      const res = await runVideo({ jobId: "t5-live", segment: 1, settings, tier, submitOnly: true });
      console.log(`tier=${tier} →`, JSON.stringify({ ok: res.ok, promptId: res.promptId, nodeId: res.nodeId, nodeName: res.nodeName, submittedOnly: res.submittedOnly, note: res.error || "", tierInfo: res.tierInfo }));
    }
  } else {
    console.log("（默认干跑：跳过真提交；路由由 selectNode 决定，上面已打印节点事实）");
  }
  } // end ③④
  console.log("\n[完成] 真跑验证结束。");
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exit(1);
});
