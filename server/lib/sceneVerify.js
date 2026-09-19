// 场景图验收（看图对账）
// 生图成功 ≠ 画对：AI 经常漏掉场景卡里明确要求的关键元素。实测（2026-09-11 用户报障）
// 黑市铺子场景卡写明「深处右侧宽大工作台正对入口」，提示词也写了，但成图里没有中央工作台，
// 而这一步此前**没有任何复检**（位置图有布局↔底图审计，场景图是裸的），只能靠用户肉眼发现。
// 这里用视觉模型拿场景卡锚点（+该场景首段原文）逐项核对成图：缺项列出，调用方回炉重画。
import { chatJsonLogic } from "./llm.js";

const SCENE_VERIFY_SYSTEM = `你是影视场景美术的验收员。第 1 张图是 AI 生成的场景环境底图（按场景卡提示词生成；画面里按剧情可以有背景人群——人群是环境的一部分，**有或没有都不算违规**，用户 2026-09-18 定稿）。
你的唯一任务：拿【场景卡要求】逐项核对这张图，判断它是否画对了这个场景。
要求：
1. 只核对【场景卡要求】里明确写出的空间结构、大件家具/道具、门窗/通道、光源与色调。
2. 逐项判定：图上能找到＝通过；找不到、位置明显不符、或画成了别的东西＝不通过并写进 missing。
3. 严格按图说话，不得因为"提示词里写了"就判通过；也不要因为构图画法差异（机位角度、景别）判不通过——只看元素在不在、位置关系对不对。
4. 人群**有或没有都不算违规**：不要因为画面里有人就判不通过，也不要因为画面里没有人就判不通过（人群按剧情来、不是必须有）。只有两种情况写进 issues：①**畸形人物**（残缺肢体、无主躯体、漂浮人影、躺卧轮廓、假人模特）；②人群占满画面、或挡住了场景卡明确要求的结构与家具——按"结构被遮挡"判不通过。
5. **题材/风格一致性**（实测漏判过：总类是赛博朋克，成图画成了 19 世纪码头＋木头帆船，却因为"锚点元素都在"被判通过）：
   按【风格总类】与【风格禁区】判断整张图的题材是否跑偏。跑偏就判不通过，并在 missing 里写一条可重画的具体要求，
   例如「题材跑偏：画面是历史港口/木帆船，必须改成赛博朋克未来工业城市（金属、霓虹、全息招牌，禁止木质帆船与蒸汽机械）」。
6. **合规红线**：画面里若出现血肉残肢、暴露的内脏/肌肉、血浆、尸体特写这类**血肉被拆解**的内容 → 判不通过并写进 issues
   （这类镜头画得出来也过不了审）；纯机械的义体、金属构件、机械断层**不算**违规。
只输出 JSON：
{
  "ok": true|false,
  "missing": ["图上缺失或位置不符的元素名（含题材跑偏时那条可重画要求）"],
  "issues": "一句话说明不通过的原因（通过时留空）"
}`;

// { settings, signal, imagePath, sceneName, anchor, prompt, brief, genre, negativeStyle } → { ok, missing[], issues } | null（不可用）
export async function verifySceneImage({ settings, signal, imagePath, sceneName, anchor = "", prompt = "", brief = "", genre = "", negativeStyle = "" }) {
  if (!imagePath) return null;
  const user = [
    `【场景名】${sceneName || "-"}`,
    genre ? `【风格总类（题材必须一致）】${String(genre).slice(0, 60)}` : "",
    negativeStyle ? `【风格禁区（出现即不通过）】${String(negativeStyle).slice(0, 200)}` : "",
    anchor ? `【场景卡·视觉锚点（必须逐项对上）】\n${String(anchor).slice(0, 600)}` : "",
    prompt ? `【场景卡·生图提示词】\n${String(prompt).slice(0, 800)}` : "",
    brief ? `【该场景剧情原文节选（判断场景是否画对时作依据）】\n${String(brief).slice(0, 600)}` : "",
    "请对照第 1 张成图逐项核对（含题材一致性与合规红线），只输出 JSON。",
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    const parsed = await chatJsonLogic({ system: SCENE_VERIFY_SYSTEM, user, settings, images: [imagePath], signal });
    if (!parsed || typeof parsed !== "object") return null;
    const missing = Array.isArray(parsed.missing) ? parsed.missing.map((m) => String(m).trim()).filter(Boolean) : [];
    return {
      ok: parsed.ok === true && !missing.length,
      missing: missing.slice(0, 8),
      issues: String(parsed.issues || "").trim().slice(0, 400),
    };
  } catch {
    // 校验链路不可用（模型/服务异常）返回 null，由调用方决定如何提示，不在这里假装通过
    return null;
  }
}
