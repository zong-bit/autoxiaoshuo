// 各阶段的交接验收门配置：验收标准 / 原始材料 / 被验收物 / 可追责角色。
//
// 为什么单独放一张表：**每个环节要盯的东西都不一样**——A2 盯"该有的人一个不能少、外貌要合原文"，
// A3 盯"只注册原文里真出现的道具"，A4 盯"骨架每个地点都有场景卡且细节合原文"……
// 此前只有 A8 分段与开拍前会签两道门，其余环节的下游发现问题也没有打回通道；
// 集中成表后，新增/调整环节只改这一个文件，打回链路（重跑 + 带缺陷清单）由 _runGatedAgentStage 统一处理。
import {
  applySkeletonPatches,
  renderSkeletonNumbered,
  skeletonDefectsRemaining,
  skeletonSceneOrder,
  skeletonSceneVisits,
} from "../agents/skeleton.js";
import { applyScriptPatches, defectsRemainingAfterPatches, renderScriptNumbered, TIME_OF_DAY } from "../agents/script.js";
// 与 A7 共用「非具名临时声源」判定：门与交付方必须用同一口径（见 isUnnamedVoiceSource 注释）
import { isUnnamedVoiceSource } from "../agents/sound.js";
import { nameAppears } from "./assets.js";
import { collectPropNames } from "../agents/props.js";
import { applyRegistryPatches } from "../agentRegistryPatch.js";

const cap = (text, n) => String(text || "").slice(0, n);

// A7 声线覆盖校验：每个有台词的说话人，必须能在「音色绑定」或「声线描述」里找到一项。
// 为什么要在程序里算：验收员只能读文字交付物，看不到绑定表/描述表就会一口咬定"某某未绑定音色或声线描述"，
// 而 A7 根本无法反驳——实测 A7 就因为这个假象被反复打回，最后升级投资人停了整条流水线。
// 能程序断言的绝不用 LLM 判：这里直接算出覆盖情况，再作为「已由程序校验」交给验收员。
// 认名走 nameAppears（包含关系）而不是逐字相等：同一个说话对象在本片里有一串称呼
// （「观澜」/「神秘声音」、「女孩」/「小女孩」），逐字比会把同一个声音判成"没有声线"，
// 于是门一直报、A7 一直补不出来 —— 这正是本片把 sound 阶段卡死的那条死循环。
// 导出供冒烟测试（纯逻辑，不碰 LLM）：门"只核有台词的说话人是否都有声线"这条判据必须能被单测锁住。
export function soundVoiceCoverage(job) {
  const sr = job.registries?.soundRegistry || {};
  const bound = (Array.isArray(sr.bindings) ? sr.bindings : []).map((b) => String(b.speaker || "").trim()).filter(Boolean);
  const described = Object.keys(
    sr.voiceDescriptions && typeof sr.voiceDescriptions === "object" ? sr.voiceDescriptions : {},
  ).map((k) => String(k).trim()).filter(Boolean);
  const speakers = new Set();
  for (const segment of job.segments || []) {
    for (const line of segment?.dialogueDetails || []) {
      if (line?.text && line?.speaker) speakers.add(String(line.speaker).trim());
    }
  }
  const all = [...speakers].filter(Boolean);
  // 只对**有具名人物身份**的说话人核声线覆盖：非具名临时声源（神秘声音/祂/那声/伴随骂声/桥洞安保/
  // 背景喊声）不做声线锚定、也不参与"声线是否确定"的检查（用户定稿 2026-09-15 口径③：不锚定、
  // 不校验、绝不因此阻断任务——音色由 H3 按提示词现场生成）。
  // 判定与 A7 共用同一个函数（isUnnamedVoiceSource，内部复用群体泛指/声音标签/群像称呼三条既有口径），
  // 保证两端口径一致：门按一套要求、A7 按另一套交付 = 永远对不上（本片把 sound 阶段卡死的那条死循环）。
  return {
    speakers: all,
    anchored: all.filter((n) => !isUnnamedVoiceSource(n, job)),
    unnamed: all.filter((n) => isUnnamedVoiceSource(n, job)),
    missing: all.filter((n) => !isUnnamedVoiceSource(n, job) && !nameAppears(n, bound) && !nameAppears(n, described)),
  };
}

// 台词归属（由「A12 台词归属」环节定稿）：A7 的声线描述必须与它对得上，但**归属本身不归 A7 管**。
// 把它当原始依据交给验收员，是为了避免验收员拿自己认定的归属去否 A7——那会把上游归属环节的问题
// 算到 A7 头上，而 A7 无权改归属，于是同一个缺陷反复报、永远修不完（实测正是这样停拍的）。
function dialogueAttributionBlock(job) {
  const out = [];
  let budget = 2600;
  for (let i = 0; i < (job.segments || []).length; i += 1) {
    const details = (job.segments[i]?.dialogueDetails || []).filter((d) => d?.text);
    if (!details.length) continue;
    const line = `第${i + 1}段：${details
      .map((d) => `${d.speaker || "?"}${d.voiceover || d.mode === "off" ? "[画外]" : ""}「${cap(d.text, 24)}」`)
      .join("；")}`;
    if (line.length > budget) {
      out.push("（其余段落的台词归属略）");
      break;
    }
    budget -= line.length + 1;
    out.push(line);
  }
  return out.length ? `【台词归属（原始依据：由「A12 台词归属」环节定稿）】\n${out.join("\n")}` : "";
}

// A0 风格圣经由**导演**（总负责人）亲自审定，而不是通用交接验收员：
// 风格圣经是全片视觉总纲，一旦跑偏整片都跑偏，所以要站在全片角度判断。
// 输出契约必须与通用验收员一致（accepted/defects/summary），否则 reviewHandoff 解析不到。
const DIRECTOR_SYSTEM = `你是这部短片的**导演**（总负责人）。现在由你亲自审定 A0 风格指导提交的「风格圣经」——它是全片视觉总纲，下游的角色、道具、场景、转场、位置图、视频提示词全部由它派生，跑偏等于整片跑偏。
审定角度：
1. 基调是否忠于原文：色调、光线必须对得上原文的时代、天气、地点（原文写连日阴雨、霓虹湿地，就不能给出明亮晴日基调）；材质、质感必须对得上原文的科技与时代设定（义体、旧工业、锈蚀等），不得凭空换成不相干的风格。
2. 基调是否能覆盖全片：本片所有地点、段落都应能套用同一套基调，不能只贴合其中某一个场景。
3. 氛围后缀与风格禁区必须是可直接拼进生图提示词的短语，且不得含与原文冲突的元素。
判定规则：
- 只依据【原始材料】（小说原文）判断，不要因文风、措辞、排版差异挑刺，也不得提出超出验收标准的要求。
- 每个缺陷必须能追溯到**具体责任角色**：只能从【可追责角色清单】里选一个，写清"要对方怎么做"（可执行的动作）。
- 验收标准里明确要求的东西缺了、错了、被合并/省略了，一律算不通过。
- 全部达标才 accepted=true；有任何一条不达标就 accepted=false 并逐条列出 defects。
只输出 JSON，不要解释文字：
{
  "accepted": true|false,
  "defects": [{"item": "缺陷（一句话）", "evidence": "依据（原文里的原话，或明确缺失项）", "owner": "责任角色名（必须来自清单）", "fix": "要求对方怎么改"}],
  "summary": "一句话结论"
}`;

// 叙事骨架：分段/角色/道具/场景/声音各环节共同的"原始依据"
function skeletonBlock(job) {
  const chapters = job.registries?.narrativeSkeleton?.chapters || [];
  if (!chapters.length) return "";
  const order = skeletonSceneOrder(job.registries?.narrativeSkeleton);
  const lines = chapters.map(
    (c, i) =>
      `${i + 1}. [${c.location || "-"}] 出场：${(c.characters || []).join("、") || "-"}；道具：${(c.props || []).join("、") || "-"}；${cap(c.summary, 80)}`,
  );
  return `【叙事骨架（原始依据）】\n地点顺序：${order.join(" → ")}\n${lines.join("\n")}`;
}

// 小说原文：第一手事实源（外貌/空间/道具描写都以此为准）
function storyBlock(job, n = 4000) {
  return `【小说原文节选（唯一事实源）】\n${cap(job.story, n)}`;
}

function sceneEntries(job) {
  return job.registries?.sceneRegistry?.scenes || [];
}

// 按阶段 id 取验收门配置；未配置的阶段返回 null（不挂门）
export function stageGateConfig(stageId, job) {
  switch (stageId) {
    // A1 叙事骨架＝下游一切的结构依据（分段边界/角色/道具/场景/剧本全由它派生）。
    // 它此前是唯一一个**连验收门都没有**的创作环节：漏掉地点或者顺序排错，没人打回，
    // 只能一路传导到 A8 分段才炸（实测骨架地点「西区下水道」被吞 → 没有场景卡/场景图/转场）。
    case "skeleton":
      return {
        title: "A1 叙事骨架交付",
        owners: ["A1 故事分析师"],
        criteria: [
          "必须严格覆盖原文的全部情节、按原文时间顺序排列：不得跳段、不得把关键转折合并掉、不得新增原文没有的人物/道具/事件。",
          "时间跳跃、地点切换、蒙太奇段落必须切成独立节拍，并在 location 上体现变化。注意「地点切换」指换到**另一个物理空间**：同一空间的方位/高度/观察角度变化不算地点切换，那种情况 location 必须沿用同一个名字（变化写在 summary 里）。",
          "回忆/闪回/梦境/幻象凡是要拍出来给观众看的画面必须独立成节拍，location 用「回忆·XX」「梦境·XX」这类前缀与现实同地点区分开；且必须给出 memoryMode（insert＝闪一下、回忆前后状态接得上；narrative＝在讲一段、回忆期间现实时间在走）。",
          "同一物理空间在所有节拍里 location 的字面必须完全一致；location 里不得带时间、镜头、人物或修饰语（下游靠它判断场景边界，名字不一致会被误判成换场）。",
          // 与 skeleton.txt 的 location 规则同口径（2026-09-18 定稿）：方位/高度/观察角度不是新地点。
          // 实测 87b4f7aa：原文的「云层之上」只是天空城的位置描述，却被当成了第 6 个地点，把天空城挤成第七处，
          // 下游因此又多生成/认错一张地点参考图。
          "**同一物理空间只允许一个名字：方位、高度、观察角度不算新地点。**判据是「把描述去掉之后是不是同一个可以站立的物理空间」，是就必须用同一个 location（如「巷子深处」「屋顶上空」「广场东侧」这类写法＝同一地点的位置描述）；同一处既有**正式名**又有描述式名字时一律用正式名，只有正式名不存在时才用描述式名字。不得把这类位置描述当成一个新地点另起名字。",
          "每一拍出场的**全部**可辨识人物都要列出（含只闻其声的画外音人物）；同一人物在所有节拍里的称呼字面必须完全一致（否则会变成两个角色、各生成一张参考图）。",
          // 这条必须与 A1 的 agent 提示词（prompts/agents/skeleton.txt）**逐字一致**，否则又是"两端口径打架"。
          // 实测事故：验收员按"全部可辨识人物"判"三个安保没拆成可辨识人物"，而 A1 当时连用户角色表都没拿到，
          // 只能写群体代称「安保」→ 反复打回、修不完，最后升级投资人把任务停了。
          "人物称呼**以【用户角色表】为准**：角色表里已经给了具体个体（如「安保甲（抬棍者）」「安保乙（踩人者）」「安保丙（望风者）」）的，必须逐字用角色表里的称呼、**不得**合并成「安保」这类群体代称；角色表没给、原文也只写群体的，用统一群体称呼即可，**不要凭空拆成几个人**。",
          "原文没有细说个体做了什么时（例如只写「三个安保围着一个瘦小影子」），骨架只需要给出角色表里对应的个体即可，**不得要求补写原文没有的具体动作**；只要求各人的动作/状态之间不自相矛盾（别把「踩住女孩」安到「抬棍」那个人头上）。",
        ].join("\n"),
        materials: [
          `【小说原文（唯一事实源）】\n${cap(job.story, 9000)}`,
          job.notes ? `【用户全局创作说明】\n${cap(job.notes, 800)}` : "",
          // 人物称呼的权威来源：验收员要按它判"该用安保甲还是用群体代称"
          job.castText ? `【用户角色表（人物称呼以此为准）】\n${cap(job.castText, 2000)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        // 这些已经由程序（validateSkeleton）挡住过了——缺了会让 A1 重填，不会交到这里。
        // 告诉验收员"别再报这些"，是把它有限的注意力从"能算的"挪到"只能靠人看的"上面。
        verifiedNotes: () => ["节拍非空、每一拍都有 location 与 summary（缺了会被 A1 重填，不会交到验收）"],
        // 带拍号的骨架正文：验收员要能指认"第几拍"，才给得出定点修补值
        deliverable: () => renderSkeletonNumbered(job.registries?.narrativeSkeleton?.chapters || []) || "（空）",
        patchGuide: [
          "本环节支持字段级定点修补。格式（index＝第几拍，从 1 开始，见被验收物正文里的编号）：",
          `- 改该拍地点：{"index": 3, "field": "location", "value": "桥洞"}`,
          `- 改该拍小标题：{"index": 3, "field": "title", "value": "对峙"}`,
          `- 改该拍情绪基调：{"index": 3, "field": "mood", "value": "压抑"}`,
          `- 改该拍剧情梗概：{"index": 3, "field": "summary", "value": "40—120 字的中文梗概"}`,
          "适用：地点名漏字/写错、情绪或梗概写偏这一类**校对级**问题。",
          "不适用（不要给 patch，把要求写进 fix）：整拍缺失、节拍顺序错乱、人物漏列、需要新增/删除节拍——这些必须由 A1 重写。",
        ].join("\n"),
        applyPatches: async (job, defects, ctx = {}) => {
          const list = defects || [];
          const patches = list.flatMap((d) => d.patch || []);
          if (!patches.length) return { applied: [], remaining: list };
          const res = await applySkeletonPatches({ job, patches, persist: ctx.persist });
          for (const r of res.rejected) {
            console.error(`[stageGates] 骨架补丁被拒（第${r.index}拍 ${r.field}）：${r.error}`);
          }
          return { applied: res.applied, remaining: skeletonDefectsRemaining(list, res.results) };
        },
      };
    // A0 是全片总视觉设计：下游角色/道具/场景/转场/位置图/视频提示词全部由它派生，
    // 它跑偏等于整片跑偏，所以这道门按"是否忠实于原文的全片基调"核对。
    case "style":
      return {
        title: "A0 风格圣经交付",
        owners: ["A0 风格指导"],
        // 由导演审定（而不是通用验收员）
        systemOverride: DIRECTOR_SYSTEM,
        // 对话线发言角色：审 A0 打回的、放行的都是**导演**本人（不是制片主任）
        reviewer: "DIR",
        criteria: [
          "色调/光线必须与原文的时代、天气、地点描写一致（原文是连日阴雨、霓虹湿地，就不能给出明亮晴日基调）。",
          "材质/质感必须与原文的科技与时代设定一致（义体/旧工业/锈蚀等），不得凭空换成不相干的风格。",
          // **口径分界（2026-09-18 定稿）**：tone/palette/lighting/materials/eraTexture 是**全片通用**字段，
          // 地点之间的差异**一律由 locationMoods 承载**。必须把这条写进判据，否则验收员会要求"把中环单独
          // 写进 tone"——而 tone 只有一个，无论 A0 怎么改都不满足，缺陷永远修不掉。实测任务 c54f65aa：
          // 连续三轮判"色调未区分中环"→ 判定停滞 → 任务被取消（用户："又他妈停了，简直离谱"）。
          "整体基调（tone/palette/lighting/materials/eraTexture）必须是**全片通用**的，要能套住所有地点。**不要要求把一个地点单独写进 tone 或 materials**——地点差异是 locationMoods 的职责。",
          "**locationMoods 必须逐一覆盖地点清单里的每个地点**：缺哪个地点就为哪个地点补一条（用 locationMoods 补丁，见补丁格式），每条要写出该地点与整体基调的辨识度差异（光线/色彩偏移/空气感/主导材质）。",
          "氛围后缀（atmosphereSuffix）必须是**跨场景通用**、可直接拼进生图提示词的气质短语，**且不得包含任何具体地点/人物/道具**——不要要求它写进某个地点的专属短语（那是 locationMoods 的职责）。风格禁区同理，只写禁止的视觉倾向。",
        ].join("\n"),
        materials: [
          `【小说原文节选（唯一事实源）】\n${cap(job.story, 6000)}`,
          `【全片地点清单（基调必须覆盖这些地点）】\n${skeletonSceneOrder(job.registries?.narrativeSkeleton).join(" → ") || "（无骨架，按原文地点）"}`,
        ].join("\n\n"),
        deliverable: () => {
          const b = job.registries?.visualBible || {};
          const moods = Array.isArray(b.locationMoods) ? b.locationMoods : [];
          const places = skeletonSceneOrder(job.registries?.narrativeSkeleton);
          // **必须把 locationMoods 摆给验收员看**：地点差异就靠这个字段承载，看不到它就只会去要求改 tone
          // （实测 c54f65aa 的"永远修不掉"就是这么来的）。
          return [
            `风格总类：${cap(b.genre, 60) || "（缺）"}`,
            `色调（全片通用）：${cap(b.tone, 200) || "（缺）"}`,
            `色彩板：${cap(b.palette, 300) || "（缺）"}`,
            `光线：${cap(b.lighting, 200) || "（缺）"}`,
            `材质（全片通用）：${cap(b.materials, 200) || "（缺）"}`,
            `时代/科技质感：${cap(b.eraTexture, 200) || "（缺）"}`,
            `镜头语言：${cap(b.cameraLanguage, 300) || "（缺）"}`,
            `角色造型总则：${cap(b.characterStyling, 300) || "（缺）"}`,
            `氛围后缀（必须跨场景通用、不得含具体地点）：${cap(b.atmosphereSuffix, 300) || "（缺）"}`,
            `风格禁区：${cap(b.negativeStyle, 200) || "（缺）"}`,
            `各地点氛围基调（locationMoods，应逐一覆盖地点清单）：\n${
              moods.length
                ? moods.map((m) => `- ${String(m?.scene || "?").trim()}：${String(m?.mood || "（缺）").trim()}`).join("\n")
                : "（空）"
            }${places.length ? `\n地点清单（应全部覆盖）：${places.join(" → ")}` : ""}`,
          ].join("\n");
        },
        // 风格圣经是**顶层字段**（没有"条目"），所以补丁格式就是「字段 + 新值」，
        // 不需要回显内部 id。此前 A0 有验收门却**没接补丁通道**：一句氛围后缀写偏，也只能整条重跑。
        patchGuide: [
          "本环节支持字段级定点修补。格式（只给 field 和新值）：",
          `- 改风格总类：{"field": "genre", "value": "赛博朋克"}`,
          `- 改色调：{"field": "tone", "value": "冷调、霓虹青紫为主"}`,
          `- 改光线：{"field": "lighting", "value": "连日阴雨、散射光"}`,
          `- 改材质：{"field": "materials", "value": "锈蚀金属、做旧塑料"}`,
          `- 改镜头语言：{"field": "cameraLanguage", "value": "手持跟拍、浅景深"}`,
          `- 改氛围后缀：{"field": "atmosphereSuffix", "value": "…（可直接拼进生图提示词的短语）"}`,
          `- 改风格禁区：{"field": "negativeStyle", "value": "不得出现阳光明媚、干净明亮的现代感"}`,
          `- 补/改**某个地点**的氛围基调（地点差异只能走这一条，**不要改 tone**）：{"field": "locationMoods", "scene": "中环", "value": "低云灰白、人工白光克制洁净，明度略高于下环"}`,
          "适用：以上字段「写偏了/写漏了」这类**校对级**问题；locationMoods 缺某个地点、或某地点的氛围不够有辨识度，也用 locationMoods 补丁补。",
          "不适用（不要给 patch，把要求写进 fix）：整条基调与原文时代设定完全不符、基调无法覆盖全片地点——那要重做整份风格圣经。",
        ].join("\n"),
        applyPatches: async (job, defects, ctx = {}) => {
          const list = defects || [];
          const patches = list.flatMap((d) =>
            (d.patch || []).map((p) => ({
              kind: "visualBible",
              entryId: null,
              field: p.field,
              value: p.value,
              // scene 必须带着走：locationMoods 是按地点 upsert 的，丢了 scene 就只会整体替换（或整条被拒）
              scene: p.scene,
            })),
          );
          if (!patches.length) return { applied: [], remaining: list };
          const res = await applyRegistryPatches({ job, patches, persist: ctx.persist });
          for (const r of res.rejected) {
            console.error(`[stageGates] 风格圣经补丁被拒（${r.field}）：${r.error}`);
          }
          // 一条缺陷的补丁必须**全部**落地才算修好（字段级没有"部分成功"这回事）
          const appliedFields = new Set(res.applied.map((a) => String(a.field)));
          const remaining = list.filter((d) => {
            const own = Array.isArray(d.patch) ? d.patch : [];
            if (!own.length) return true;
            return !own.every((p) => appliedFields.has(String(p.field || "")));
          });
          return { applied: res.applied, remaining };
        },
      };
    case "characters":
      return {
        title: "A2 选角交付",
        owners: ["A2 选角指导"],
        criteria: [
          "骨架与原文里**需要实体形象**的角色必须一个不少；仅声音出场的角色不得给实体形象（voiceOnly 必须为 true）。",
          "同一角色不得注册成两条；不得自造原文/骨架里没有的角色。",
          "每个有实体形象的角色都必须有 appearanceAnchor，且其色调/质感与原文描写一致。",
        ].join("\n"),
        materials: [skeletonBlock(job), storyBlock(job)].filter(Boolean).join("\n\n"),
        deliverable: () =>
          (job.registries?.characterRegistry?.characters || [])
            .map((c) => `${c.name}｜声线出场：${c.voiceOnly === true ? "是" : "否"}｜外貌锚点：${cap(c.appearanceAnchor, 120) || "（缺）"}`)
            .join("\n") || "（空）",
      };
    case "props":
      return {
        title: "A3 道具交付",
        owners: ["A3 道具师"],
        criteria: [
          "只注册原文/骨架里真实出现的道具；不得把场景、角色或抽象概念当道具注册。",
          "注册范围＝**需要锚定**的道具：骨架 props 清单里的，以及跨 ≥2 个分段反复出现的。只在单个分段出现的一次性道具（临时取用的消耗品、现场捡到的东西）**不要求注册、也不出单品图**——它们由视频模型按该段提示词现场生成（用户 2026-09-15 定稿）。因此**不得以「漏注册 XXX」判不通过**，除非该道具确实跨多个分段反复出现、需要保持跨段外观一致。",
          "同一道具不得重复注册（近义名要归并）。",
          "每个道具都必须有 appearanceAnchor，且材质/色调与原文描写及风格圣经一致。",
        ].join("\n"),
        materials: [skeletonBlock(job), storyBlock(job)].filter(Boolean).join("\n\n"),
        // 注册范围由程序算出（骨架 props ∪ 跨段反复出现），直接告诉验收员：
        // 不这么做它会拿"原文里出现过一次"的物件（实测「半截发光条」，全片只在第20段出现一次）
        // 反复报"漏注册"，而 A3 的输入清单里根本没有这个名字、返工多少次都补不出来 → 空转到停拍。
        verifiedNotes: (job) => {
          const scope = collectPropNames(job);
          return [
            `本环节的注册范围已由程序按定稿核算＝${scope.join("、") || "（空）"}（＋跨 ≥2 段反复出现的道具）。清单之外的物品不注册、不出单品图，**不要报「漏注册 XXX」**。`,
          ];
        },
        deliverable: () =>
          (job.registries?.propRegistry?.props || [])
            .map((p) => `${p.name}｜反复出现：${p.recurring === true ? "是" : "否"}｜外观锚点：${cap(p.appearanceAnchor, 120) || "（缺）"}`)
            .join("\n") || "（空）",
      };
    case "scenes":
      return {
        title: "A4 场景交付",
        owners: ["A4 场景设计师"],
        criteria: [
          "骨架里出现的每个地点都必须在场景卡里有落点，且 name 与骨架地点名逐字一致；不得自造地点。",
          "不得把骨架里两个不同地点合并成一张场景卡（合并会让新地点没有场景图、整段剧情落不了地）。",
          "每张场景卡的空间/视觉锚点/光照必须与原文描写一致，且 baseImagePrompt 不含风格禁区里的元素。",
        ].join("\n"),
        materials: [skeletonBlock(job), storyBlock(job)].filter(Boolean).join("\n\n"),
        deliverable: () => {
          const list = sceneEntries(job);
          if (!list.length) return "（空）";
          return list
            .map((s) => `${s.name}｜空间：${cap(s.space, 60) || "（缺）"}｜锚点：${cap(s.visualAnchor, 80) || "（缺）"}｜光照：${cap(s.lighting, 40) || "（缺）"}｜底图提示词：${cap(s.baseImagePrompt, 80) || "（缺）"}`)
            .join("\n");
        },
      };
    case "sound":
      return {
        title: "A7 声音交付",
        owners: ["A7 声音设计师"],
        criteria: [
          // 判据只留"声线"：环境音/声景方案已取消（用户定稿 2026-09-15：声音只需要锚定人物说话音色，
          // 场景音用 H3 提示词代替）。此前这里挂着「每个分段都必须有声景方案（环境声/事件声/情绪音
          // 至少一项）」+「声景不得与场景环境矛盾」，等于把一份已经被取消的交付物当验收标准——
          // 验收员照着它报"缺声景"，A7 又产不出来，正是本片把 sound 阶段钉死的那条死循环。
          "每个**有具名人物身份**的说话人都必须有以下之一：音色绑定（本片注册了音色资产时）或声线描述（无注册音色时的文字绑定）；注册为「仅声音出场」的具名角色同样要有声线文字描述。绑定表为空但声线描述表覆盖了全部具名说话人的，算达标。",
          "没有具名人物身份的临时声源（神秘声音/祂/那声/伴随骂声/桥洞安保/背景喊声这类）不要求声线，也不得按「缺声线」判不通过：它们的音色由 H3 按提示词现场生成。具名角色一时拿不到声线描述时同样只警告、不阻断（系统已按性别兜底并记入已知风险）。",
          "同一说话对象在本片里的多个称呼（本名、代称、「神秘声音」这类描述性称呼）必须归到同一条声线，不得拆成多条，也不得给出互相冲突的性别/年龄。",
          "说话人的归属一律以【台词归属（原始依据）】为准——那是上游「A12 台词归属」环节定稿并已在它自己的验收门核对过的结果，A7 只是照着它给声线。不得因为「这句该由另一个角色说」判 A7 不通过（A7 无权改归属）；确有归属疑问就写进 summary 交给上游，不要算缺陷。",
          "不得要求 A7 产出环境音/底噪/事件音/配乐方案：这些由 A10 视频提示词负责，A7 不设计声景。",
        ].join("\n"),
        materials: () =>
          [
            `【分段清单（原始依据）】\n${(job.segments || []).map((s, i) => `${i + 1}. [${s.scene || "?"}] ${cap(s.storyText || s.title, 80)}`).join("\n")}`,
            dialogueAttributionBlock(job),
          ]
            .filter(Boolean)
            .join("\n\n"),
        // 绑定表/描述表**必须**出现在被验收物里：它们是 A7 的产出，验收标准第 1 条正是核对它们。
        // 此前只列了声景，验收员看不到这两张表，只能报"未绑定音色/无声线描述"——一个无解的假缺陷。
        deliverable: () => {
          const sr = job.registries?.soundRegistry || {};
          const bindings = Array.isArray(sr.bindings) ? sr.bindings : [];
          const descs = sr.voiceDescriptions && typeof sr.voiceDescriptions === "object" ? sr.voiceDescriptions : {};
          const bindLines = bindings.map(
            (b) => `第${Number(b.segmentIndex) + 1}段｜${b.speaker}→${b.label}（通道${b.channel}）`,
          );
          const descLines = Object.entries(descs).map(([name, desc]) => `${name}：${cap(desc, 80)}`);
          return [
            `【声线绑定表】${bindLines.length ? `共 ${bindLines.length} 条\n${bindLines.join("\n")}` : "（空：本片未注册音色资产，改用下面的声线描述表做文字绑定）"}`,
            `【声线描述表】${descLines.length ? `共 ${descLines.length} 条\n${descLines.join("\n")}` : "（空）"}`,
          ].join("\n\n");
        },
        // 已由程序算过的：声线覆盖是否齐全、绑定表为空的原因 —— 把验收员的注意力留给"只能靠人看的"。
        verifiedNotes: () => {
          const { speakers, anchored, unnamed, missing } = soundVoiceCoverage(job);
          const sr = job.registries?.soundRegistry || {};
          const noAsset = !(Array.isArray(sr.bindings) && sr.bindings.length);
          const notes = [
            missing.length
              ? `程序校验：以下有台词的说话人**确实**既无音色绑定也无声线描述，这才是要报的：${missing.join("、")}`
              : `程序校验：全片 ${anchored.length} 个有具名人物身份的说话人都已覆盖（音色绑定或声线描述至少一项，同一说话对象的别名按包含关系认名）——不要再报"某某未绑定音色或声线描述"`,
            unnamed.length
              ? `程序校验：${unnamed.join("、")} 属没有具名人物身份的临时声源（共 ${unnamed.length} 个，全片有台词的说话人共 ${speakers.length} 个），A7 不为其锚定声线、音色由 H3 按提示词现场生成——不得按「缺声线」判不通过`
              : "",
            "A7 **不再产出环境音/底噪/事件音/配乐方案**（用户定稿：场景音由 H3 视频提示词负责）——交付物里没有声景方案属正常，不得据此判不通过。",
          ].filter(Boolean);
          if (noAsset) {
            notes.push("本片未注册任何音色资产，声线绑定表为空属正常（下游按声线描述自动配音）——不得因为绑定表为空判不通过");
          }
          return notes;
        },
      };
    case "imagePrompts":
      return {
        title: "A9 图片提示词交付",
        owners: ["A9 图片提示词师"],
        criteria: [
          "缺参考图清单里的每个条目都必须写出提示词；name 必须与清单逐字一致（不得改写或简写）。",
          "每条提示词的人物外貌必须与角色注册表锚点一致，且不含风格禁区元素。",
          "不得为**已有参考图的条目**重复产出提示词（那会覆盖已有图）；同一 name 被多个分段需要时只需一条提示词、由各分段共用，不算重复。",
          // 段分归属从验收里摘出去（2026-09-16 停拍事故）：它是**确定性推导**，由系统按"本段原文与出场人物
          // 里是否出现该名字（含注册表 aliases）"算好并直接写进交付物。此前让验收员拿骨架的人物/道具字段
          // 逐段反推，骨架（节拍级概括）与分段（逐段事实）本来就会不一致，于是反复判"覆盖段不符"直到停拍。
          "段分（每个条目在哪几段需要）以交付物给出的数字为准，那是系统按本段原文/出场人物程序推导的结果：**不要**再拿骨架的人物/道具字段逐段反推，骨架提到过某名字而某些段没标、或段分与骨架不同，都不算缺陷。你要核对的是**条目本身**：name 与缺图清单一字一致、提示词外貌与角色注册表锚点一致、不把两个不同角色混写成一条、不遗漏清单里的条目。",
        ].join("\n"),
        materials: [skeletonBlock(job), storyBlock(job)].filter(Boolean).join("\n\n"),
        // 同一条目（type/name）会在它出场的每个分段里各存一份（下游逐段取图要用），
        // 逐段罗列会让验收员把"同一角色被 3 个分段需要"看成"重复产出三条相同提示词"，
        // 要求 A9 删掉多余两条——删了那些段落就取不到该角色的参考图。故按条目归并后再呈现。
        deliverable: () => {
          // 段分优先用**程序推导留档**（job.imagePromptCoverage，见 imagePrompts.js 的 mergeImagePromptsIntoSegments）：
          // 段上还留着导演细化时代的雏形条目，它们的段分是模型写的、与真实出场经常不符——实测同一个磨刀人
          // 被写成「磨刀人甲」和「磨刀的男人」两个名字时，验收员照段上数据核对，必然判"标注的段与该角色
          // 真正出场的段不符"，反复打回直到停拍（2026-09-16 事故）。
          const coverage = job.imagePromptCoverage && typeof job.imagePromptCoverage === "object"
            ? job.imagePromptCoverage
            : null;
          const byKey = new Map();
          if (coverage && Object.keys(coverage).length) {
            for (const [key, segments] of Object.entries(coverage)) {
              const cut = key.indexOf("/");
              byKey.set(key, {
                type: key.slice(0, cut),
                name: key.slice(cut + 1),
                prompt: "",
                segments: Array.isArray(segments) ? segments : [],
              });
            }
            // 提示词正文仍取段上那份（A9 刚写进去的）
            for (const segment of job.segments || []) {
              for (const item of segment.imagePrompts || []) {
                const entry = byKey.get(`${item.type}/${item.name}`);
                if (entry && !entry.prompt && String(item.prompt || "").trim()) entry.prompt = item.prompt;
              }
            }
          } else {
            // 兜底：没有留档（老任务 / A9 未跑）时退回"从段上收集"
            for (let i = 0; i < (job.segments || []).length; i += 1) {
              for (const item of job.segments[i].imagePrompts || []) {
                if (!String(item.prompt || "").trim()) continue;
                const key = `${item.type}/${item.name}`;
                const entry = byKey.get(key);
                if (entry) {
                  entry.segments.push(i + 1);
                  continue;
                }
                byKey.set(key, { type: item.type, name: item.name, prompt: item.prompt, segments: [i + 1] });
              }
            }
          }
          // 展示截断必须**明确标注**：此前这里用 cap(prompt, 80) 把提示词硬切在"脖"字上，
          // 验收员看不到后半段，就一口咬定"提示词在'脖'处截断、服装与体态没写全"，
          // 连打两轮 + 一次会诊，最后靠"停滞带风险放行"才过关 —— 三轮全是展示截断造成的假缺陷。
          const shownPrompt = (value) => {
            const text = String(value || "");
            return text.length > 300 ? `${text.slice(0, 300)}…（此处只是展示截断，提示词本身是完整的）` : text;
          };
          const lines = [...byKey.values()].map(
            (e) => `${e.type}/${e.name}（第${e.segments.join("/")}段）：${shownPrompt(e.prompt)}`,
          );
          return lines.slice(0, 40).join("\n") || "（空）";
        },
      };
    // A5 剧本＝**全片内容定稿层**（用户 2026-09-13 定稿：这是最要紧的一环，必须有 LLM 验收）。
    // 它此前是唯一一个"没人看内容"的创作环节，只有逐字命中率的程序校验 → 剧本漏了节拍/写错场次
    // 只能一路传导到分段，再由分段门去骂 A8（而 A8 又不敢违背剧本自己补）→ 反复打回修不完。
    case "script":
      return {
        title: "A5 剧本交付",
        owners: ["A5 编剧", "A1 故事分析师"],
        criteria: [
          "场次必须与骨架一致：location 逐字取自地点清单；同一地点在闪回后再次出现要按场次顺序排开，不得合并成一场、也不得漏掉整场。",
          // 时间点是 A4 场景设计判断光线条件的依据（"日夜/光线条件比摘要更可靠"），标错=夜景被设计成白天。
          "场次时间（timeOfDay）必须与原文一致，且全片时间线自洽：顺着剧情推进时间只能往前进（原文明确写了闪回/时间跳跃的除外），紧接发生的场次不能从夜里跳回白天、也不能从白天直接跳到深夜。原文没明说时间时要按上下文推断出具体时段，不能含糊了事。",
          "骨架的每个叙事节拍都必须落到动作行或对白行，不得整拍丢失；不得新增骨架/原文里没有的事件。",
          "台词铁律：必须逐字来自原文（不得改写、润色、补全、编造）；谁说的不能错。",
          // 口型判定口径必须与编剧端**逐字一致**（server/prompts/agents/script.txt 同一套）。
          // 两边口径不一致时，验收员会拿原文的"她说"当证据判案，把情境上根本不可能出声的句子判成口播
          // （实测：她埋在垃圾堆里、杀手就站在头顶，一句「数完了。」被判成口播）。
          "口型三分类必须正确（口径与编剧端一致）：speech＝画面里的角色当众开口、声音从画面里传出来；inner＝画面里的角色没有出声（在心里想/在心里回应/默念/咬牙没喊出来），正在躲藏、屏息、被追杀、敌人就在近处、隔墙/隔街/水下、嘴被堵住、昏迷时绝不可能出声，原文即便写「他说/她说」也判 inner；off＝声音不来自画面里的任何角色（脑中或耳边响起的外来声音：脑机接口、AI、已死之人的声音、幻听；电话另一端、广播、旁白、回忆里的声音、信件朗读），这类声音没有人开口，原文即便写「祂说/那声音说」也是 off。",
          "**不要拿「原文写的是他说/她说」当依据要求把 inner 改成 speech**：那是作者的转述方式，不是出声的证据；判断只能看这一段的情境。口型有异议时，在 fix 里写清情境依据交「A5 编剧」定稿，**不要用 patch 强改口型**。",
          "动作行必须是把心理描写外化后的**可拍摄具体动作**（「他很紧张」要写成「反复摩挲打火机盖子」），不能把抽象叙述原样搬。",
          "不得越界：不许写分段与时长、镜头机位与景别、画面风格色调、声音设计——这些不属于剧本。",
          "追责到根：若问题根源在骨架（地点缺失/节拍顺序错），判给「A1 故事分析师」；剧本自身漏写/写错判「A5 编剧」。",
        ].join("\n"),
        materials: [
          skeletonBlock(job),
          `【场次顺序（同一地点多次出现各算一场）】\n${skeletonSceneVisits(job.registries?.narrativeSkeleton).map((v) => v.scene).join(" → ")}`,
          // 剧本要用全长原文（台词逐字的唯一事实源），别把台词部分截掉
          `【小说原文（台词逐字以此为准）】\n${cap(job.story, 9000)}`,
          job.castText ? `【用户角色表（说话人称呼以此为准）】\n${cap(job.castText, 1200)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        // 带场号/行号的正文：验收员必须能指认到「第几场第几行」，才给得出定点修补值。
        // 没有编号它只能说"某处台词不对" → 只能整篇重写，正是要避免的。
        deliverable: () => renderScriptNumbered(job.registries?.scriptRegistry?.scenes || []) || "（空）",
        // 以下由 validateScript 程序化挡住过（不合格会被编剧重填，不会交到验收）：
        // ①场次/字段齐全 ②timeOfDay 必须在固定词表内 ③speech 台词逐字命中率过阈值。
        // 明确告诉验收员"这些别再报"，免得它把程序已经管住的字段又当缺陷提一遍。
        verifiedNotes: () => [
          "场次非空、每场都有 location 与 beats",
          `timeOfDay 都在固定词表内（${TIME_OF_DAY.join("/")}）——不要因为「这个时间点不合适」报字段错误，那是内容判断，写进 fix 就好`,
          "speech 类台词与原文的逐字命中率已过阈值（低于阈值会被编剧重填，不会交到验收）",
        ],
        // 剧本的定点修补词汇表：场号 + 行号 + 字段 + 正确值。
        // 台词/动作行绝大多数缺陷是"某个词写错了、归属错了、口型标错了"，改一处即可，不必重写整篇。
        patchGuide: [
          "本环节支持字段级定点修补。格式（index＝第几场，beat＝第几行，均从 1 开始；行号见被验收物正文里的编号）：",
          `- 改台词/动作行内容：{"index": 3, "beat": 2, "field": "text", "value": "正确的原文台词（必须逐字摘自原文）"}`,
          `- 改台词的说话人：{"index": 3, "beat": 2, "field": "speaker", "value": "正确的角色名"}`,
          `- 改台词前的语气提示：{"index": 3, "beat": 2, "field": "parenthetical", "value": "（低声）"}`,
          `- 改场次地点（不带 beat）：{"index": 3, "field": "location", "value": "桥洞"}`,
          `- 改场次时间（不带 beat；value **只能**取自这张表）：{"index": 3, "field": "timeOfDay", "value": "夜"} —— ${TIME_OF_DAY.join("/")}`,
          `- 改场次内外景（不带 beat）：{"index": 3, "field": "intExt", "value": "内"}`,
          "适用：台词写错一个字/说话人写错/场次地点名漏字写错/时间点标错这一类**校对级**问题。",
          "两条硬约束（违反会被程序直接丢弃，等于白报）：",
          "① 改台词（field=text）时的 value **必须是原文里能逐字找到的原话**——不得凭印象复述、不得自己改写。程序会拿 value 回原文比对，找不到就不落地。",
          "② **不要用 patch 改口型分类（mode）**：口播/心声/画外是内容解释，程序不接受这里的 mode 补丁。有异议请写成给「A5 编剧」的文字要求，由编剧定稿；编剧定不了再交导演拍板。",
          "不适用（不要给 patch，把要求写进 fix）：整场缺失、节拍整拍丢失、场次顺序错乱、需要新增/删除行——这些必须由编剧重写对应场次。",
        ].join("\n"),
        // 补丁落地器：把验收员给的"场号/行号/字段/正确值"就地写进剧本注册表（不重写整篇）。
        // remaining＝补丁没能全部落地的缺陷（越界/字段不支持），必须继续按老路打回，不能被静默吞掉。
        applyPatches: async (job, defects, ctx = {}) => {
          const list = defects || [];
          const patches = list.flatMap((d) => d.patch || []);
          if (!patches.length) return { applied: [], remaining: list };
          const res = await applyScriptPatches({ job, patches, persist: ctx.persist });
          for (const r of res.rejected) {
            console.error(`[stageGates] 剧本补丁被拒（第${r.index}场${r.beat ? `第${r.beat}行` : ""} ${r.field}）：${r.error}`);
          }
          return { applied: res.applied, remaining: defectsRemainingAfterPatches(list, res.results) };
        },
      };
    default:
      return null;
  }
}
