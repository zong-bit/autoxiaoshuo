# 13 角色一致性（角色表与段内细化共用）

> 合并来源：char-consistency `README.md`（Reference Sheet + 逐镜重复特征 + 常见失败）、
> cinematic-prompts `character-bible-template.md`（角色圣经模板）、lanshu `20` §1/§2（Character Sheet / 写实人像 5 段公式）。
> 去重说明：与 06-一致性锁重叠的"单一职责/身份锚点"规则不重复；本文件只补**跨镜一致性做法与失败清单**。

## 一、角色圣经（先做一次，之后每镜引用它）
- 角色定妆图（多角度转面：正脸/四分之三/侧/背，中性姿势）**只生成一次**，作为之后**所有镜头**的视觉锚点。
- 用一段可复用的"角色 DNA"文字记下：年龄段、性别呈现、发型发色、面部显著特征（痣/疤/骨相）、体型、标志性配饰/义体、服装面料与配色。
- **一次生成"一张"就够**（V1 同款 Krea2 设定图，实测可用）：**不需要**"先出定妆照、再出三视图"那种两步。v2 的角色图工作流就是 Krea2（`templates/image_role_sheet.json`），提示词由角色 agent 写。
- **多视角设定图可以用**（用户 2026-10-11 更正）：一张图里分格放**脸部特写 ＋ 正面／侧面／背身站立**是允许的。旧口径"**禁止用人物三视图/多视图当参考素材**"（理由：模型会认成多个主体、加剧双胞胎）**已过时**——**H3 直接引用多视角设定图没有问题**。要防"双胞胎"，靠**主体定义写清 + 谁对应哪张参考图**，不靠禁用多视角。
- **站立视角不画脸（默认，用户 2026-10-11 定）**：**只有"脸部特写"那一格带面部特征**；正面／侧面／背身站立**只出身材、服装、体型体态**（不画五官、可省头部）。为什么：**远景镜头里脸最容易被画崩**——参考图里少给一张脸，出片时模型就少了"照着一张不对的脸去崩"的机会。**配角有无头都无所谓**（本来就是远景带过）。V1 走的是相反做法（站立面板保留完整头部，其提示词里明写 `no cropped head or feet`），**以本条为默认**；若某片实测"带完整头部"更稳，再由角色 agent 按当次效果改，选定后同一片保持一致。
- **推荐的默认句式（V1 实测可用，Krea2 直出，照抄不必现编）**：
  `Adopt a side-by-side split-screen composition of a character concept design sheet, with the frame strictly divided from left to right into four independent panels: the first panel is a refined close-up portrait of the character's face, the second panel is a front-view full-body standing pose, the third panel is a side-view full-body standing pose, and the fourth panel is a back-view full-body standing pose with the back clearly visible.`
  ＋**本片默认（站立格不画脸）**：在第 1 句后面补一句 —— `However, only the first panel shows facial features: the second, third and fourth panels show the body, outfit and physique only, with no face and no head visible.`（理由见上一条：远景镜头靠这张图时，少一张脸就少一次"把脸画崩"的机会。）
  ＋一致性约束：`All four panels show the SAME character with the same outfit, same hairstyle, same color palette and consistent proportions; equal-width panels with clear separation; clean neutral light-grey studio background; no text, no logo, no watermark, no labels, no distorted anatomy, no extra limbs, no inconsistent clothing between panels, no clutter.`
  ＋**干净背景硬约束**（V1 教训：风格圣经里的霓虹/招牌锚点会把招牌画进定妆图）：干净的浅灰纯色影棚背景；画面里不出现任何场景元素（街道/摊子/灯箱/招牌/霓虹/家具/人群）。

## 二、每镜都要守住
- **逐镜重复 2–3 个关键识别特征**（不靠"同一个角色"这种空话），把显著特征（面具/义体/纹身/标志配饰）写出来。
- 参考图权重尽量高；**参考图里的显著特征一样都不能少**（少了就是明确可辨的差异，不是"轻微画风差异"）。
- 服装/发型/配饰**不许在镜与镜之间自由漂移**；要变必须有**本段剧情要求的变更**（换装/受伤/换义体），没要求就保持一致。
- 多主体同场：每个角色**编号并明确对应参考图**（`角色甲（对应图片1）… 角色乙（对应图片2）…`），避免互换特征。

## 三、常见失败（对照自查）
- 头发长度/颜色在镜头间变化。
- 面部形变（尤其侧脸 vs 正脸之间）。
- 服装细节漂移（纽扣、花纹）。
- 同一画面出现两个完全相同的人（双胞胎）→ 见 14-提示词诊断。

## 四、写实人像 5 段公式（lanshu 20 §2，供角色/场景生图提示词组织）
`主体描述（谁）+ 姿势与取景（在做什么）+ 相机与风格（真实感）+ 皮肤/面部细节（反塑料感）+ 美学定调（氛围）`。
- 例：主体＝"20 岁东亚女性、淡妆、现代街头装"；取景＝"坐在咖啡馆桌旁、侧望、浅笑、抓拍"；相机＝"35mm 胶片、浅景深、背景虚化、未滤镜"；细节＝"真实皮肤纹理、自然瑕疵、毛孔可见、不过度磨皮"；定调＝"暖调、自然光、城市背景、专业构图"。

## 五、反同质化：把长相**故意拉开**（用户 2026-10-11 定）
> 来源：promptdexter《Authentic Human Realism》（不主动要求瑕疵，模型会自动"数字化磨皮"）、
> versely《Every face comes back too symmetrical》（把特征**只放一侧**）、
> dynamicduniya《Prompting for Portraits》（不对称特征是"AI 脸"的解药；**别拿 "beautiful" 当关键词**）。

**为什么**：模型有一个"默认好看脸"（对称、无痣无疤、磨皮）——不主动要瑕疵，它就把所有人画成同一张脸；
多角色同片必然**同质化/双胞胎**。**管"用户没给参考图"的角色**（给了图的逐字照用用户的图）。

**怎么写出"不一样"——写具体，不写评价**（正向写"要什么"）：
1. **五官比例**：小眼睛／眯缝眼、眼距宽、塌鼻梁／蒜头鼻／鹰钩鼻、大嘴薄唇／厚唇、下颌宽方／下巴后缩、颧骨高、额头窄或高、招风耳。
2. **脸型**：方脸／长脸／圆脸／腮帮子大／瘦削凹陷。
3. **单侧标记（最有效）**："左唇上方一颗黑痣"、"右眉一道旧疤"、"左脸晒斑更重"、"一只眼眼皮下垂"——**特征只放一边**，逼出不对称。
4. **牙／发／皮肤**：龅牙／缺牙／黄牙；发际线高／秃顶／分缝偏左／头顶一撮翘发；皮肤粗糙／坑洼／痘印／油光／皱纹深。
5. **体型体态**：胖／壮／瘦／驼背／脖子短粗／溜肩／大肚子／罗圈腿——**比脸更难被"平均化"**。
6. **年龄感靠"垮"**：眼袋、法令纹、双下巴、皮肤松弛。

**口径**
- **配角**（功能性、出场少的：赏金猎人／报信人／看守／摊主）**刻意往糙、胖、其貌不扬写**；**主角**按剧情可保留美感。
- 每个角色至少 **2 个"单侧或比例偏离"特征 + 1 个体型特征**；**同一片里各角色的区分点必须不同**（不许共用同一组特征）。
- 与"五段公式"配合：把上面这些放进**第 4 段「皮肤/面部细节（反塑料感）」**，别放进"美学定调"。

## 六、无实体说话者（与角色表口径一致）
- 只有声音、不占画面空间的存在（脑机接口/AI/幻听/电话/广播）在角色表里是**独立角色**（`voiceOnly=true`）；给它独立声线与画外音，**不与实体角色的声线/身份混同**。
