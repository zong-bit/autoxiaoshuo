# 16 出图提示词写法（角色图 / 场景图 / 道具图 / 转场图）

> 来源：V1 `server/lib/imagePromptWriter.js`（用户 2026-09-13 定稿的"提示词完全由我们自己写"版，**逐条搬**）
> ＋ 2026-10-11 实测修正（中文 → 模型不照做；义体 → 出成肉身）。
> 给**写图提示词的环节**用：`roles`（角色图）/ `scenes`（场景图、位置关系图）/ `props`（道具图）/ `transitions`（转场图）。

## 零、三条铁律（都是实测踩出来的）

1. **用英文写**。模型对**中文的构图指令与专有术语不照做**——实测：中文写"四视图（2×2 网格：左上面部特写、右上正面站立、左下侧面站立、右下背面站立）"→ 出成**四个一模一样的正面站姿**，甚至**单幅半身肖像**；中文写"义体（外壳掉漆、关节外露）"→ 出成**普通肉身手**。
   · 人物/场景描述可以中英混写，但**布局句、姿势、部件、材质一律英文**。
2. **"不要出现 X"这种否定写法在正向提示词里基本无效**（渲染链 CFG=1，负面提示词不参与运算）→ 一律**正面写"要什么"**（这也是本项目既有铁律：正向描述而非否定式表达）。
3. **别把流程话写进提示词**（如"需要新出参考图、"）——那是给程序看的，模型会当成画面内容。

## 一、角色设定图（**一张**、四格、**从左到右一排**）

**照抄这一句**（V1 实测可用，不许自创网格）：

`Adopt a side-by-side split-screen composition of a character concept design sheet, with the frame strictly divided from left to right into four independent panels: the first panel is a refined close-up portrait of the character's face, the second panel is a front-view full-body standing pose, the third panel is a side-view full-body standing pose, and the fourth panel is a back-view full-body standing pose with the back clearly visible.`

- **不要写"2×2 网格 / 左上 / 右下"**：画布是宽幅，写 2×2 会让模型退化成"四个正面站姿"。
- **只有第 1 格（面部特写）带面部特征**；站立格只出身材、服装、体型体态（远景时脸不容易崩）。
- 一致性约束**照抄**：
  `All four panels show the SAME character with the same outfit, same hairstyle, same color palette and consistent proportions; equal-width panels with clear separation; clean neutral light-grey studio background; no text, no logo, no watermark, no labels, no distorted anatomy, no extra limbs, no inconsistent clothing between panels, no clutter.`
- **干净背景**：浅灰纯色影棚背景；画面里**不出现任何场景元素**（街道、摊子、灯箱、招牌、霓虹、家具、人群）。
- **不注入风格圣经**（V1 实测教训：注入了霓虹/招牌锚点后，定妆图上会糊满霓虹光晕、湿地面、招牌残影）。
  定妆图是**参考用的设定图**，不是最终画面；**风格由下游视频提示词在真实场景里套**。

## 二、"非人部件"必须给英文术语（否则模型画成肉身）

| 中文 | 英文写法 |
|---|---|
| 义体 / 义肢 | `cybernetic prosthetic arm` / `cybernetic prosthetic leg` |
| 义眼 | `cybernetic eye, glass lens, matte metal rim` |
| 关节 / 管线外露 | `exposed mechanical joints, hydraulic pistons, cables` |
| 外壳 / 掉漆 | `matte brushed metal casing, chipped paint, scratched alloy` |
| **兜底（必写）** | `bare metal surface, no skin, no flesh` |

- 写在**每个相关视图**里，并点名"**哪几格必须看得见**"（如：特写与正面站立都要能看到双手义体）。

## 三、场景底图

句式骨架：
`Create a photorealistic cinematic environment still featuring <场景名>. The composition uses a wide establishing view of the empty location. The visual style is cinematic live-action film still.`

再接：**内容描述 ＋ 风格块**（风格总类锚点、色调、色彩板、光照、材质、氛围后缀——这一档**要**注入风格圣经）。

- **人群是环境的一部分、按剧情来、不是必须有人**：剧情里本来有的人（路人、群众、店内客人、街边摊贩、远景行人）照常画进去；剧情里本来没人的场景（深夜空巷、封闭密室、无人管道）就保持没人，不要硬塞。
- 若要画人群：**一律中远景、自然分布、不摆拍、不给面部特写或正面肖像、不占满画面、不遮挡空间结构与主要家具**。
- **回忆 / 闪回 / 梦境**：不套当下时空的题材——不写霓虹招牌、全息广告、雨夜湿沥青、高饱和霓虹配色；改"整体低饱和、褪色、边缘柔化、颗粒加重、光线弥散柔和、构图安静"。
- 禁用（正面写"要干净完整"来避免）：残缺肢体、无主躯体、漂浮人影、躺卧轮廓、假人模特。

## 四、道具单品图

句式骨架：
`Create a clean product design sheet featuring <道具名> shown from multiple angles (front, side, and a detail close-up). The visual style is a neutral studio product still.`

- **中性均匀棚拍布光、纯白无缝背景、只有很淡的接触阴影**；不要任何环境元素、氛围光效、霓虹、雨雾、招牌、地面或墙面。
- **不注入风格圣经**（V1 实测教训：白底单品图会糊满霓虹光晕、湿地面、招牌残影，"杂音太多"）。
- 画面里**只有该道具本体**：不得出现人物、手、环境背景、文字或标牌。

## 五、通用（所有图）

- **角色设定图 / 道具单品图**：画面里**不出现文字 / 字幕 / 水印 / Logo**（用"干净背景、无文字、无标识"这类正面描述落实）——因为人身上/单品图上被糊字就是废图。
- **场景图**：**场景本来就该有的文字可以有**（招牌、广告屏/悬赏屏上的字、路牌、单据、屏幕 UI——那是**世界内容**，用户 2026-10-12 明确："全片禁文字"禁的是**成片生成出来的字幕/水印，不是画面里不能出现文字**）。但**别要求模型写出某个具体可读的词**（它会画成乱码）：要表达"有字的招牌/屏幕"就写"一块发光的电子屏 / 一块旧招牌，上面有模糊的字符"。
- 一律**不要**让画面出现**水印 / Logo / 乱码伪文字**。**"字幕"是成片（视频）的事、出图提示词不用管**——生图不会产字幕（用户 2026-10-12）。
- 需要多视角 / 多格时，**一律"从左到右一排"**，并**逐格写清"这一格画什么"**（第 1 格…第 2 格…）。
- 同类素材（多角色、多道具）之间要**显式写出区分点**（体型、身高、部件有无），避免模型把两张图画成同一个样子。
