// 转场验收与过渡环境图
// 问题（用户 2026-09-11 报障）：转场表只有文字，没人拿**图**核对过"这两场能不能接上"；
// 「钻栅栏/掀铁栅」这类过渡空间既不是独立场景、也没有任何落点，成片根本看不出怎么转的。
// 做法：拿前后两张场景图 + 转场方案交给视觉模型判定；需要过渡空间时生成一张**过渡环境图**，
// 再挂人工确认门让投资人看图拍板（他只看画面，不看技术细节）。
import { chatJsonLogic } from "./llm.js";

const TRANSITION_SYSTEM = `你是影视美术与剪辑的联合验收员。前两张图分别是转场前、转场后两个场景的环境底图（人群按剧情来、可有可无），第三份文字是本案的转场设计。
判据（务必按剪辑常识判，不要按"两张图必须物理连通"判）：
- 转场是**剪辑手法**：硬切、动作承接、相似构图、遮挡转场、光影过渡、声音先行、视线引导——这些本来就不需要两张底图在空间上连通。切点两端只要有能对上的可见/可听元素（构图轮廓、光线方向、材质色彩、人物动线方向、视线指向、环境音），就算能接上，判 ok=true。
- **不要**用"两张底图之间缺一段通道/门不一样/门是关着的/物件位置对不上"这类理由判 ok=false：那属于需要补一张过渡空间图的情形，用 needsBridge 表达即可，不要同时给 ok=false。
- 只有"完全不可能是同一时空、观众看了会出戏"（例如室内密闭空间直接切到物理上不可能相邻的室外环境、昼夜光线互相矛盾）才判 ok=false。
任务：
1. 给出 ok 与 link（这两场具体靠什么元素接上，一句话，供剪辑与提示词参考）。
2. 判断是否需要一张**过渡环境图**来交代中间空间（例如"钻过铁栅""穿过洞口""下到管道"这类必须让观众看清的空间过渡）。若两个场景本身就能直接衔接（硬切、声音先行、视线引导等），则不需要。
3. 需要过渡图时，给出该过渡空间的中文生图提示词：画清环境（通道/栅栏/洞口/地面/光源），人群**按剧情来、不是必须有人**（转场中途本来就有人群/路人的就写进去，写成不遮挡结构的中远景；没有就保持空场）。**转场设计里依赖的环境结构要素（洞口／铁栅／卷帘门／通道／井盖／台阶等）必须写进这张图**，并写清它的形态与通不通过人——用户定稿（2026-09-15）：这类结构要素不该当道具去出白底单品图，它们的落点就是场景图与转场环境图，过渡图缺了它就等于转场落空。
只输出 JSON：
{
  "ok": true|false,
  "issues": "只在不可能是同一时空时才写不能接上的原因（其余情况留空）",
  "link": "这两个场景具体靠什么元素接上（一句话，供剪辑与提示词参考）",
  "needsBridge": true|false,
  "bridgeName": "过渡空间名（如 铁栅洞口）",
  "bridgePrompt": "过渡环境图的生图提示词（60—120字，环境为主；人群按剧情、非必需）"
}`;

// { settings, signal, fromName, toName, technique, description, fromImagePath, toImagePath }
// → { ok, issues, link, needsBridge, bridgeName, bridgePrompt } | null（不可用）
export async function verifyTransitionBridge({
  settings,
  signal,
  fromName,
  toName,
  technique = "",
  description = "",
  fromImagePath,
  toImagePath,
}) {
  const user = [
    `【转场】${fromName} → ${toName}（手法：${technique || "未指定"}）`,
    `【转场设计】\n${String(description || "（未写）").slice(0, 800)}`,
    "请对照前两张图判定，只输出 JSON。",
  ].join("\n\n");
  const images = [fromImagePath, toImagePath].filter(Boolean);
  if (images.length < 2) return null;
  try {
    const parsed = await chatJsonLogic({ system: TRANSITION_SYSTEM, user, settings, images, signal });
    if (!parsed || typeof parsed !== "object") return null;
    return {
      ok: parsed.ok === true,
      issues: String(parsed.issues || "").trim().slice(0, 400),
      link: String(parsed.link || "").trim().slice(0, 300),
      needsBridge: parsed.needsBridge === true,
      bridgeName: String(parsed.bridgeName || "").trim().slice(0, 40),
      bridgePrompt: String(parsed.bridgePrompt || "").trim().slice(0, 400),
    };
  } catch {
    return null;
  }
}
