// 严格 JSON 视觉读数：内间开口精确边界 + 各候选区域内容确认
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const GRID_IMG = "W:/data/generated/previz-multiangle/scene_grid.png";
const settings = await loadSettings();
const system = `你是画面测量员。图上叠加了坐标网格（绿色数字为百分比刻度）。只输出一个 JSON 对象，字段全部必填，数值用百分比：{"innerOpeningLeft": 数, "innerOpeningRight": 数, "innerOpeningTop": 数, "innerOpeningBottom": 数, "narrowStripIs": "开口本身/开口内的深色通道/墙上的阴影/其他", "wideRegionIs": "内间房间内部/一堵墙/卷帘门门体/阴影", "figureVisible": "有/无", "figureBox": "x?,y?到x?,y?或null", "figureBlockedSide": "左/右/无遮挡", "wallBase": "x?到x?", "rollerShutter": "是/否"}。回答前先对照网格仔细看画面左侧区域。`;
const user = `黑色市场义体铺内景图。判断：通往内间（更暗的房间）的开口的精确矩形范围（在开口的垂直中部高度处读左右边界，在开口的水平中部处读上下边界）。画面里 x35~41、y39~57 有一条窄的深色竖带——它是什么？x12~36、y21~66 这一大片偏暗区域——它是什么？开口处有没有人形剪影？开口底部那条墙脚/隔墙从 x 多少到多少？开口是不是卷帘门（水平板条纹理）？`;

const parsed = await chatJson({ system, user, settings, images: [GRID_IMG] });
console.log(JSON.stringify(parsed, null, 2));
