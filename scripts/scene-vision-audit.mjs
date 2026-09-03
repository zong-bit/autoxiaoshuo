// 用视觉模型核对场景图锚点实测（门洞、人影、台面、卧榻、零件堆、相机高度、隔墙性质）
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const settings = await loadSettings();
const system = `你是画面测量员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}。所有位置用画面百分比表述（x：最左0%、最右100%；y：最上0%、最下100%），能给数值就给数值。`;
const user = `这是黑市义体铺内景参考图。逐题回答：
1. 左侧通向内间的门洞（暗色开口）的矩形范围：x 从多少%到多少%，y 从多少%到多少%？开口上方是否有墙体（开口不顶到顶）？
2. 门洞里或门洞附近有没有深色人影？他的可见范围（x 从多少到多少，y 从多少到多少）？他站在门洞开口正中，还是偏左侧、左半身被墙挡住？
3. 中央金属拆解台：台面顶面的 x 范围和 y 范围？台面近侧前缘在 y 多少%？
4. 右侧卧榻/床的 x 范围和 y 范围？
5. 左前景旧义体零件堆的 x 范围和 y 范围？
6. 相机高度观感：A平视 B轻俯视（约1.6-2.2米） C高俯视（3米以上）？
7. 门洞左侧的隔墙是实心墙，还是板条拼的墙（板条间有缝隙、能隐约透出内间红光）？`;

const parsed = await chatJson({ system, user, settings, images: ["W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png"] });
const answers = parsed.answers || parsed;
const labels = ["门洞范围", "门洞人影", "拆解台", "卧榻", "零件堆", "相机高度", "隔墙性质"];
(Array.isArray(answers) ? answers : [answers]).forEach((a, i) => console.log(`[${labels[i] ?? i}] ${a}`));
