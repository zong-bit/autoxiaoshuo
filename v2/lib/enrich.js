// 段内细化 agent（enrich）的结构实现：组织材料 → 交给带独立会话的 enrich agent → 落盘两种产物。
//   产物 1：segments/<n>/prompt.h3.txt  —— H3 分镜提示词（**最终产物之一**，人可读、可直接送视频模型）
//   产物 2：segments/<n>/refs.json       —— 该段参考图清单（name+type+usage；程序按 name 解析成表里的图）
//                                           另收**直接文件引用** `type:"file"`+`file`（用户未归类图 / 上一章尾帧这类不挂表的图）
// 铁律：程序只判结构（文件生成、非空、含关键小节、引用能否对上表）；**内容好坏不判**。
//       agent 若报"表里缺东西"，如实带回总控；程序不补、不编、不造占位。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, stateFile, segmentDir, segmentRel, SEG, safeName, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { readState, readTextState, writeState, updateState, listUploadedImages } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { splitSentences, dialogueBudgetText, extractH3Utterances } from "./sentences.js";
import { segmentSlice } from "./unitStructure.js";

const roleAliasesOf = (r) => [r?.name, ...(Array.isArray(r?.aliases) ? r.aliases : [])]
  .map((s) => String(s || "").trim()).filter(Boolean);
import { logEvent } from "./log.js";
import { TABLES, REF_TYPES, tableImage, isUserUploadRef } from "./tables.js";
import { buildContinuityFacts, writeSegmentRefs, previousEndStateFacts } from "./continuity.js";
import { agentSkillNotes, agentSkillDirectives, enrichModeSkillNotes } from "./skills.js";
import { subAgentToolRunner, subAgentToolsDoc, resolveSubAgentToolRounds } from "./subAgentTools.js";
import { TRANSITIONS_FILE } from "./transitions.js";
import { listUserRefFacts, userRefFactsText } from "./userRefFacts.js";
import { scriptFact, styleFact, soundFact, dialogueFact, reconcileDialogue } from "./pipelineFacts.js";
import { loadJobSettings, storyStartTimeFactText, audioRefsBindingFactText, resolveAudioRefs } from "./jobSettings.js";
import { castSheetFact } from "./castSheet.js";
import { readCharacters, audioBindingFactText, audioCharacterBindings } from "./characters.js";
import { styleGuideFact } from "./styleGuide.js";
import { guardSegmentWrite, assertDialogueScope } from "./segmentIdentity.js";
import { assertSegmentWritable } from "./segmentLock.js";
import { previsShotPlanFact } from "./shotPlanFacts.js";
import { spatialBaseFact } from "./spatialFacts.js";
import { getSceneRegistry } from "./positions.js";
import { listLocks, locksFactText, checkLockedTexts } from "./directorLocks.js";
import { unlistedStageCharacters } from "./materials.js";
import { bindProgramRefsInPrompt } from "./programRefs.js";

const ENRICH_ID = "enrich";
const ENRICH_PROMPT = path.join(PROMPTS_DIR, "agents", "enrich.txt");
// **选图独立成一个 agent**（用户 2026-10-24 定：内容与结构分开）：先定稿"这一段用哪几张图、按什么顺序编号"，
//   分镜写手只按编号写正文。为什么拆：原来同一个输出里既要挑图又要写六段正文，模型经常在图单上偷懒
//   （漏用户图/多引用没出场的人），而正文又已经按错的编号写死了——错一次整份重来。
const REFS_ID = "enrich:refs";
const REFS_PROMPT = path.join(PROMPTS_DIR, "agents", "enrich.refs.txt");
// H3 官方六段顺序（**唯一一份**）：enrich 装配 prompt.h3.txt 用它，质检（qc.js）按它校验/重写某一节也用它。
export const SECTION_ORDER = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
// 官方要求的固定合规声明（H3 格式的一部分，逐字附加；不是 agent 内容）
export const CLOSING_LINE = "画面禁字幕/文字/水印/Logo；禁止可读文字（指画面字幕文字，不含人声台词）";

// 只保留 agent 该看到的字段（结构裁剪，不解读内容）。
const pick = (obj, keys) => keys.reduce((acc, key) => { if (obj && obj[key] !== undefined) acc[key] = obj[key]; return acc; }, {});

// 本段的 3D 预演视频（与 media.js 同一套命名口径）：优先 `seg<N>-<estSeconds>s.mp4`，
// 找不到再在 video/ 里按 `seg<N>-<秒数>s.mp4` 取最新的一份。
async function findPrevisVideoRel(jobId, scene, segment, estSeconds) {
  const sceneName = String(scene || "").trim();
  if (!sceneName) return "";
  const segmentNo = parseSegIndex(segment);
  if (!isSegIndex(segmentNo)) return "";
  const dirRel = `scene3d/${safeName(sceneName, "scene")}/video`;
  const dirAbs = stateFile(jobId, dirRel);
  const rawSec = Number.isFinite(Number(estSeconds)) && Number(estSeconds) > 0 ? String(Number(estSeconds)) : "10";
  const preferred = `${dirRel}/seg${segmentNo}-${rawSec}s.mp4`;
  if (await fs.stat(stateFile(jobId, preferred)).then((s) => s.isFile()).catch(() => false)) return preferred;
  const entries = await fs.readdir(dirAbs).catch(() => []);
  const hits = entries.filter((f) => new RegExp(`^seg${segmentNo}-[\\d.]+s\\.mp4$`).test(f));
  if (!hits.length) return "";
  let best = "";
  let bestTime = 0;
  for (const f of hits) {
    const st = await fs.stat(path.join(dirAbs, f)).catch(() => null);
    const t = st?.mtimeMs || 0;
    if (t >= bestTime) { bestTime = t; best = f; }
  }
  return best ? `${dirRel}/${best}` : "";
}

// 段内细化要看的材料（程序只做结构：取区间句子、附上三张表）。
export async function buildEnrichFacts(jobId, segmentIndex, settings) {
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, error: `读不到 segments.json：${segRes.error}` };
  const segments = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const seg = segments.find((item) => Number(item?.index) === segmentIndex);
  // 相邻段按**排序后的段序**取：拆段后是 12-1/12-2，不能再拿 `index-1` 当上一段。
  const orderedSegments = [...segments].sort((a, b) => Number(a?.index) - Number(b?.index));
  const segPos = orderedSegments.findIndex((item) => Number(item?.index) === segmentIndex);
  const prevSeg = segPos > 0 ? orderedSegments[segPos - 1] : null;
  if (!seg) return { ok: false, error: `segments.json 里没有第 ${segmentIndex} 段` };

  // 段被标失效后，acting 可能还是**旧句区间**的产物（2026-10-20 事故 job-4125ab 段19：
  //   patch_segment_bounds 把 154–158 改成 154–159，acting 没重做 → 少一句台词，enrich 被拦；
  //   总控改发 qc:segment，而 qc 面对没有 prompt 的段无物可检 → 空转一整夜 47 轮）。
  // 判据只看结构：失效标记比 acting 新 → 先 enrich:acting，再 enrich。重做后 acting 的 mtime 变新，自然放行。
  {
    const invalidAbs = stateFile(jobId, `segments/${segmentIndex}/_invalid.json`);
    const actingAbs = stateFile(jobId, `segments/${segmentIndex}/acting.md`);
    const invalidStat = await fs.stat(invalidAbs).catch(() => null);
    if (invalidStat) {
      const actingStat = await fs.stat(actingAbs).catch(() => null);
      if (!actingStat || actingStat.mtimeMs <= invalidStat.mtimeMs) {
        return {
          ok: false,
          blockedSegment: segmentIndex,
          error: `第 ${segmentIndex} 段已标失效（${invalidStat.mtime.toISOString()}），acting.md ${actingStat ? "早于失效标记、仍是旧句区间的" : "缺失"}——先用 enrich:acting 重做表演，再跑 enrich；qc:segment 对没有 prompt 的段无物可检`,
        };
      }
    }
  }

  const storyRes = await readTextState(jobId, "story.txt");
  const units = storyRes.ok ? splitSentences(storyRes.text) : [];
  // 本段原文一律走 segmentSlice（唯一口径，见 lib/unitStructure.js）：**结构行（场次分隔/场次头/人物行）不进正文**。
  // 事故 job-0d54a2：段区间吃到下一场的「人物：宗馨薇，阿萤，中年女人」，细化就把这两个人写进了本段参考图与提示词。
  const slice = segmentSlice(units, seg.startUnit, seg.endUnit);
  const unitText = slice.text;

  const facts = [];
  // 用户角色表（**权威**，2026-10-08 用户定）：**放最前**，后面所有材料都在它之下读——
  // 性别呈现/年龄段/声线这类"原文给不出、只有作者知道"的信息只能从这里来（实测：观澜声线无性别 → 出片女声）。
  // 本段出场角色：**分段 agent 已按原文判断并写进 segments.json 的 characters**（内容判断归模型）。
  //   程序只按这份清单取角色条目，不再把整张角色资产表全量塞给细化——
  //   根因修复（2026-10-19 事故 job-ed4254）：全表注入会让细化把 8 个角色全写成 <Subject N>、全塞进参考图。
  const segCharacters = Array.isArray(seg.characters)
    ? seg.characters.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  facts.push(await castSheetFact(jobId, segCharacters));
  facts.push(`【本段】第 ${seg.index} 段；句子区间 ${seg.startUnit}–${seg.endUnit}；场景=${seg.scene}；标题=${seg.title}；段模式=${seg.mode || "（分段未标）"}；摘要=${seg.summary}；目标时长=${seg.estSeconds} 秒`);
  // 导演锁定（用户 2026-10-18 定）：用户中途拍板的内容是**硬锚点**——本段重做时必须照它写，
  //   不许把旧内容（例：已被改掉的「矮凳」）从表格/剧本里又写回来。落盘前还有程序硬校验（见下）。
  const lockFact = locksFactText(await listLocks(jobId).catch(() => []), segmentIndex);
  if (lockFact) facts.push(lockFact);
  // **上一版成片质检的结构性修正要求**（用户 2026-11-18：第 4 段草稿被判 escalated 后没人改提示词）。
  //   qc:video 判"提示词缺陷"时会把面向本段提示词的修正要求写进 segments/<n>/rerender.json；
  //   以前没有任何读端 → 提示词 agent 看不到上一版错在哪，只有总控"口头"知道要改。
  //   这里把它当成重写提示词的**硬事实**喂进去（内容仍由 agent 写，程序不代改）；
  //   提示词真的被改写后标 consumedAt，避免同一份意见被无限重复喂。
  const rerenderRes = await readState(jobId, segmentRel(segmentIndex, "rerender.json")).catch(() => ({ ok: false }));
  const rerenderDoc = rerenderRes.ok && rerenderRes.data && typeof rerenderRes.data === "object" ? rerenderRes.data : null;
  // 草稿档与正片档的修正要求都喂进来（用户 2026-11-19：正片档被判要重出时也要走同一条恢复路径：
  //   重写提示词 → 重出草稿 → 通过后重出正片；不再"红着没人动"）。
  // 意见必须**不比当前提示词旧**：提示词后来改过，旧意见已经作废。
  const rrStat = await fs.stat(stateFile(jobId, segmentRel(segmentIndex, "rerender.json"))).catch(() => null);
  const promptStat = await fs.stat(stateFile(jobId, segmentRel(segmentIndex, SEG.prompt))).catch(() => null);
  const rrFresh = !(promptStat && rrStat && promptStat.mtimeMs > rrStat.mtimeMs + 1000);
  const rerenderApplies = Boolean(rerenderDoc && rerenderDoc.needed === true && !rerenderDoc.consumedAt && rrFresh
    && (rerenderDoc.videoOk === false || rerenderDoc.blocking === true));
  if (rerenderApplies) {
    const feedback = String(rerenderDoc.promptFeedback || "").trim();
    const issuesText = String(rerenderDoc.issues || "").trim();
    if (feedback || issuesText) {
      facts.push(`【上一版成片质检要求修正本段提示词（${String(rerenderDoc.tier || "draft") === "final" ? "正片档" : "草稿档"}）】\n`
        + (feedback ? `修正要求：\n${feedback}\n` : "")
        + (issuesText ? `质检看到的事实：\n${issuesText.slice(0, 1600)}\n` : "")
        + "**这一版重写必须把上面每一条写进对应的镜（动作路径/开场状态/台词归属），不能原样重出**。");
    }
  }
  // 按段条件**点名**该读哪个技能（渐进式加载）：程序**只按结构化枚举 seg.mode 判断**"这一段该读哪个"，
  // **内容的判断仍由 enrich 自己做**（它自己决定缺不缺这一手、怎么用）。走 facts（user 侧）而不是 system：
  // system 只在会话首条写一次、跨段复用，按段变化的点名放 system 会被首段写死、污染其余段。
  const modeSkill = enrichModeSkillNotes(seg.mode);
  if (modeSkill) facts.push(modeSkill);
  // 本环节**常驻**技能点名（AGENT_SKILLS.enrich：15-image-edit.md＝写图提示词、07-acting.md＝表演外化）。
  // 为什么在 enrich.js 里调用：enrich 走 runEnrich 专属入口、**不经 callAgent**，所以 tools.js 的
  //   agentSkillDirectives 调用点轮不到它——不在这里补，登记进 AGENT_SKILLS 也不会有人读（＝登记≠加载的旧坑）。
  const skillDirective = agentSkillDirectives(ENRICH_ID);
  if (skillDirective) facts.push(skillDirective);
  // 正文起始时间（任务级事实，唯一口径在 jobSettings.js）：指定就照用；未指定如实标「未指定」，**绝不默认昼夜**；
  // 此后每段的昼夜/天气以本段原文为准，原文没依据就如实标「原文未写明」。
  const jobSet = await loadJobSettings(jobId).catch(() => ({ settings: { storyStartTime: "" } }));
  facts.push(storyStartTimeFactText(jobSet.settings));
  facts.push(unitText ? `【本段剧本（编号句子；用户剧本，编号＝分段的 startUnit/endUnit 口径）】\n${unitText}` : "【本段剧本】state 里没有可用的 story.txt（用户剧本），无法提供本段编号句子；请如实说缺，不要凭空编。");
  // 区间吃到结构行 → 如实点名（**不进正文**）：告诉它"这些是场次标记，不是本段剧情"，
  //   否则它会照着编号去原文里找、把下一场的人物当成本段在场角色（job-0d54a2）。
  if (slice.dropped.length) {
    facts.push(`【已剔除的结构行（**不是本段剧情，不算在场、不进参考图**）】\n`
      + slice.dropped.map((d) => `第 ${d.n} 句（${d.kind === "cast" ? "下一场的人物行" : d.kind === "sceneHeader" ? "下一场的场次头" : d.kind === "separator" ? "场次分隔线" : "剧本头部信息"}）：${String(d.text).slice(0, 60)}`).join("\n")
      + `\n本段剧情到第 ${slice.dropped[0].n - 1} 句为止；上面这些只是排版/场次标记，**不得据此判断出场角色、也不得写进参考图或提示词**。`);
  }

  const readTable = async (rel, key) => {
    const res = await readState(jobId, rel);
    return res.ok && Array.isArray(res.data?.[key]) ? res.data[key] : [];
  };
  const scenes = await readTable("scenes.json", "scenes");
  const roles = await readTable("roles.json", "characters");
  const props = await readTable("props.json", "props");
  // 【本段出场角色·结构自检】（用户 2026-10-21：「第一段宗馨薇又没有了」）：
  //   原文里被点到、却没进 characters 的角色 → 参考图/主体编号只按 characters 取，**会真的漏掉这个人**。
  //   空名单（历史任务"不限制"口径）不判——见 materials.unlistedStageCharacters 里的同一条。
  const unlistedCharacters = unlistedStageCharacters(unitText, segCharacters, roles);

  // 本段场景：给出**分段给的场景名** + **完整场景表**，由 enrich 按内容判断是否对齐到表里某个场景
  //（段表与场景表可能因并行而用词不同，如「西区巷子」vs「酸雨下的巷子」）。**程序不替它做名字匹配**。
  facts.push(`【本段的场景】分段给的场景名＝「${seg.scene}」。\n场景表（完整）：\n${JSON.stringify(scenes.map((s) => pick(s, ["name", "aliases", "space", "lighting", "palette", "materials", "visualAnchor", "image", "layout"])), null, 2)}\n`
    + "判断规则（内容判断在你）：若这个场景名与表中某一场景**按内容明显是同一处**（含 aliases）→ 以**表里的名字**为准，refImages 用表里的名字（别沿用段表的写法、别另造）；"
    + "若表里确实没有对应场景（真是一处新场景）→ 不要硬凑表里的名字，如实写进 missing（kind=scene）。\n"
    + "**摆人/分镜图的底图怎么挑（硬优先级，别搞反）**："
    + "⓪ 若本段 `refImages` 里有用户给的**本章起始帧 / 上一章尾帧**（那条 `type:\"file\"` + 指向 `uploads/…` 的用户图）→ **它就是这个段的构图权威**："
    + "分镜画布**优先用它**（它已是\"人+景+光\"的完整开场构图，别拿空场景图重排）；**人物在画面里的位置 / 朝向 / 景别一律以它为准**（与场景表或文字冲突时按它改，见 usage_instructions「画面方向以图片为准」）；它必须排在 `refImages` **最前**（＝ `<Picture 1>`）。"
    + "（实测事故 job-fc77c9 段1：用户给了起始帧——人物站在人群中、并未靠墙；分镜却拿空场景图当底、把人物摆到墙边，与用户给的起始帧直接矛盾。）"
    + "① 该场景**有用户给的场景图**（`image.source=\"user\"`）→ **必须用用户那张当 `<image1>` 画布**"
    + "（项目铁律：用户给的图就是这一段要用的图，不许另造、不许换一张去重画）；"
    + "② 没有用户图、但有已生成的场景底图 → 用场景底图 `{\"name\":\"<场景名>\",\"type\":\"scene\"}`；"
    + "③ 两者都没有，才轮到 `layout`（位置关系图）当画布。"
    + "**`layout`（位置关系图）默认是「补充空间事实的附加参考」、不是画布**——把它放进 `refs`（一般排在角色图之后）；只有 ①② 都不存在时，它才当画布。"
    + "（实测事故 job-2e8e6a 段1：用户给了场景实拍图，却拿一张生成的俯视布局图当画布 → 成片只剩用户图的影子、机位全变。）\n"
    + "**同一场景的多张参考图（硬要求）**：场景表里 `image.extraFiles` 是用户给的**周围环境图**（全景/侧面，`usage` 写了各自用途）。"
    + "**只要它非空，就必须一张不落地引用**：每张都写一条 `{\"name\":\"<图名>\",\"type\":\"file\",\"file\":\"<它的 file 路径>\",\"usage\":\"<它的 usage>\"}`，"
    + "**排在场景主图之后、角色之前**；并把它们**写进场景那一行**：`<Subject 1>是<场景名>，参考 <Picture 1>（场景结构参考，只提供结构/材质，不提供机位与构图）与 <Picture N>（同一地点的<usage>，只补这一侧/这一角，不提供机位与构图，不是另一处场景、不作为本段背景）`。"
    + "**不要为辅助环境图另起一个 `<Subject N>`**——另起一个同名环境主体，视频模型会把它当成**另一处地点/背景**（实测 job-0d54a2：第 1 段把「院子内」那张补图定义成 `<Subject 2>是十七号楼门口`，成片背景就变成了门后的院子）。**一个地点只有一个环境主体**。"
    + "**不许用\"主图已覆盖\"当理由跳过它**——出片时侧面/反打镜头没有环境依据，视频模型就会照着空白瞎编（用户 2026-10-21 明确要求：辅助环境图最后生成视频时也是要的）。"
    + "**补充图里看清的陈设（沙发/台阶/门洞等）就是这段画面里真实存在的东西**——即使主图没拍到也要按原文写进正文，不许当成\"主图里没有所以不存在\"。补充图**只补细节，不改变整体布局**。");
  // —— 位置契约（人物×机位注册表，用户 2026-10-10）：**本段场景已有契约**就作为事实交给 enrich ——
  // 分镜图（`storyboards`）**按契约里的 cam-*/slot-* id 引用**（"本镜用 cam-A 从巷口往桥洞看；主角甲在 slot-1 朝桥洞"），
  // 让"这一段内的人物关系"有同一个坐标（VLM 想不出空间，靠人/预演给的契约兜住）。程序只搬事实，不替它定站位。
  const registry = await getSceneRegistry(jobId, seg.scene).catch(() => null);
  if (registry) {
    facts.push(`【位置契约（人物×机位注册表；本段场景「${registry.scene}」）】\n${JSON.stringify({ cameras: registry.cameras, slots: registry.slots }, null, 2)}\n`
      + "分镜图（`storyboards`）里**凡涉及本场景的机位/站位，一律用上面的 `cam-*` / `slot-*` id 引用**（例如“用 cam-A 从巷口往桥洞看；主角甲在 slot-1 朝桥洞”）——"
      + "这样同一段里的多个视角共用同一份空间事实。**不许你改契约里的站位/机位**；契约里没有的机位/站位就如实写进 notes，**别自己造 id**。");
  }
  // 【本段 3D 预演视频】：媒体层会把它作为 <Video 1> 上传；提示词里不点名 <Video 1>，模型就不知道有这段参考视频
  //   （2026-10-19 job-ed4254 事故：预演里人物转身走向镜头，成片却朝反方向走——因为提示词通篇没有 <Video 1>）。
  //   程序只报"有没有、在哪、必须怎么写"；镜数/走位的内容仍由 enrich 按预演与镜头方案写。
  const previsRel = await findPrevisVideoRel(jobId, seg.scene, segmentIndex, seg.estSeconds);
  if (previsRel) {
    facts.push(`【本段 3D 预演视频（已渲好）】${previsRel}——媒体层会把它作为 <Video 1> 附上。**提示词里必须点名它**，否则模型不知道有这段参考视频：
· subject_definitions 里**单独一行**（排在场景/角色之后）：<Subject N>是本段 3D 运镜预演，参考 <Video 1>，只定义机位顺序、景别变化、运镜轨迹、人物走位与节奏；场景以 <Picture 1> 为准，人物造型以角色参考图为准，不取白模的材质、颜色与灯光
· retention_analysis 里**单独一行**：<Video 1>：fully_preserved —— 机位顺序、景别变化、人物走位与节奏按预演执行；不取白模的材质、颜色与灯光。
· detailed_description 的**镜数、镜序、人物走位与节奏**必须与预演一致（预演几镜就写几镜），不许另拆镜、另改走位；
  **正文本子不写景别/焦段/机位/运镜**——这些全部按 <Video 1> 执行（用户 2026-10-19：预演路线不在提示词里描述中景/近景）。`);
  } else {
    facts.push("【本段 3D 预演视频】没有（这一段还没渲预演视频）——subject_definitions / retention_analysis 里不要写 <Video 1>，也不要编造预演内容。");
  }
  // 【本段出场角色清单】（来自 segments.json 的 characters，由分段 agent 按原文判断）。
  //   程序只按清单取角色条目；不再做名字猜测，也不再把整张表塞给细化。
  const scopedRoles = segCharacters.length
    ? roles.filter((r) => roleAliasesOf(r).some((n) => segCharacters.includes(n)))
    : roles;
  const roleTable = scopedRoles.length ? scopedRoles : roles;
  const roleScope = segCharacters.length
    ? `（本段出场角色：${segCharacters.join("、")}。**只允许这些角色进 subject_definitions / refImages**；表里其余角色即使有图也不许引用）`
    : "（segments.json 里没有本段出场角色清单：只允许把**本段正文真正写到或说话**的角色写进 subject_definitions / refImages，表里其余角色不许引用）";
  facts.push(`【角色表（只能引用这些角色；image 说明每张角色参考图有没有图、用来干什么）】${roleScope}\n${JSON.stringify(roleTable.map((r) => pick(r, ["name", "aliases", "appearanceAnchor", "wardrobe", "age", "height", "build", "voiceOnly", "image"])), null, 2)}`);
  // 缺人时也写进事实（别的调用方如 shots 能看到；enrich 本体下面会硬拦，不许照缺人的名单落盘）。
  if (unlistedCharacters.length) {
    facts.push(`【本段出场角色缺人（结构事实）】原文的**舞台说明**里点名了「${unlistedCharacters.join("、")}」，但 segments.json 的 characters 里没有——参考图与 <Subject N> 是按 characters 生成的，**这一段会真的没有她/他**。这不是细化能补的：要总控先用 patch_segment_field 把 characters 补齐，再重跑本段。`);
  }
  // 程序口径（2026-10-18 事故 job-692f0c：矮凳 image.id 非空但 file 为空 → enrich 误当有图 → refs 引用空图 → 出片被卡 6 次）：
  //   **image.id 非空 ≠ 有参考图**；只有 image.file 非空才算。道具没有 file 时一律不进 refImages、不占 <Picture N>。
  const propFacts = props.map((p) => {
    const img = p?.image || {};
    const referenceFile = String(img.file || "").trim();
    return {
      ...pick(p, ["name", "aliases", "kind", "anchor", "scene", "owner", "appearanceAnchor", "trajectory", "interactive", "states"]),
      hasReferenceImage: Boolean(referenceFile),
      ...(referenceFile ? { referenceFile } : {}),
    };
  });
  facts.push(`【道具表（hasReferenceImage=false 的一律不得放进 refImages、不得占用 <Picture N>；用文字写外形。注意：image.id 非空不代表有图，只有 referenceFile/hasReferenceImage=true 才算）】\n${JSON.stringify(propFacts, null, 2)}`);

  // —— 上游定稿产物作为**事实**注入（唯一一份见 pipelineFacts.js；缺＝不推，不造）——
  const stf = await styleFact(jobId); if (stf) facts.push(stf);
  // 总体风格指导（用户手写、任务级权威）：视觉描述必须与它一致（建筑风格/角色设计/材质色彩）。
  const sgf = await styleGuideFact(jobId); if (sgf) facts.push(sgf);
  const scrf = await scriptFact(jobId); if (scrf) facts.push(scrf);
  const sdf = await soundFact(jobId); if (sdf) facts.push(sdf);
  const dlf = await dialogueFact(jobId, segmentIndex); if (dlf) facts.push(dlf);
  // 台词硬要求（结构）：把 dialogue.json 里本段**未弃用**的原句逐条列出来，要求逐字进提示词。
  //   2026-10-20 事故 job-4125ab 段19：短句「没知觉。」被反复漏掉，台词覆盖自检永远过不了 → 整夜空转。
  //   程序只列"必须出现的原句"，不判断语气/停顿/放哪个镜——内容怎么写仍归 agent。
  {
    const dlRes = await readState(jobId, "dialogue.json");
    const segDl = (dlRes.ok && Array.isArray(dlRes.data?.segments) ? dlRes.data.segments : [])
      .find((s) => Number(s?.index ?? s?.segment) === segmentIndex);
    const must = (Array.isArray(segDl?.lines) ? segDl.lines : [])
      .filter((l) => l && l.drop !== true && String(l.text || "").trim());
    if (must.length) {
      facts.push(`【台词硬要求】本段以下台词必须**逐字**出现在 detailed_description 的对应镜头里（不省略、不改字；说话人按标注；可拆到相邻镜头但内容不删改）：\n${must.map((l) => `- ${String(l.speaker || "").trim()}：「${String(l.text).trim()}」`).join("\n")}`);
    }
  }

  // 参考音频（人声固定，最多 3 条）：把「第 N 条＝<Audio N>（用户给的文件名）」当**事实**交给 enrich——
  // 挂上音频不等于绑上音色：**提示词里不写 `<Audio N>`，模型不知道哪条音频是谁**（用户 2026-10-07 报障：
  // 观澜的台词用了别的音色）。哪条对应哪个角色**由 enrich 按内容判断**（程序不做名字匹配、不替它配对）。
  facts.push(audioRefsBindingFactText(jobSet.raw || jobSet.settings || {}));
  // 用户角色资产表里**已经写明**的「音频↔角色」（voice 字段里点到文件名）→ 变成硬事实：
  //   以前只有"你来判断"一句，enrich 反复只写文字声线、不写 <Audio N>（用户 2026-12-02：观澜的参考音从没接对）；
  //   这里把用户写明的对应关系原样交给它，并在程序侧做结构检查（见 runEnrich 的 evaluate）。
  const { characters: assetCharacters } = await readCharacters().catch(() => ({ characters: [] }));
  const audioBindingFact = audioBindingFactText(assetCharacters, resolveAudioRefs(jobSet.raw || jobSet.settings || {}));
  if (audioBindingFact) facts.push(audioBindingFact);

  const duration = Number(seg.estSeconds) || Number((settings?.generation || {}).defaultDuration) || 15;
  facts.push(`【台词容量（口径唯一在 sentences.js 的 dialogueBudget；软目标＝模型侧、硬标准＝程序侧）】${dialogueBudgetText(duration)}原文没有对白就不许编台词；装不下时按语义在自然停顿处拆到相邻镜头，**台词内容不删改**。`);

  // 跨段连续性（2026-10-17 用户定）：不抽尾帧、不用尾帧图——只把上一段成片/提示词交给 agent，按文字承接。
  let continuity = null;
  if (segmentIndex > 1) {
    const cont = await buildContinuityFacts(jobId, segmentIndex);
    facts.push(...cont.facts);
    continuity = {
      prevSegment: cont.prev,
      prevVideoFile: videoRelSafe(cont.prev),
    };
    facts.push("【本段起始状态】按上一段提示词的末镜承接（谁在哪、什么姿态、手里拿着什么），不要写\"延续前面的动作/保持原样\"这种无法核对的词。程序不提供尾帧图。");
    // 上一段末镜**已经演完**的动作（用户 2026-10-23）：本段不许重演（实测：两段都在演"睁眼"→ 成片看着严重重复）。
    facts.push(...(await previousEndStateFacts(jobId, segmentIndex)));
    // **跨场景**（2026-11-01）：上一段与这一段不是同一处空间时，**不能**沿用上一段的空间/站位/背景。
    //   实障：走廊段把上一段的"台子边/拆件工"带进来，画面里女主像当着两个工人的面蹲着。
    if (prevSeg && String(prevSeg.scene || "").trim() && String(seg.scene || "").trim()
      && String(prevSeg.scene).trim() !== String(seg.scene).trim()) {
      facts.push(`【本段**跨场景**】上一段（第 ${segLabel(prevSeg.index)} 段）在「${String(prevSeg.scene).trim()}」结束，本段在「${String(seg.scene).trim()}」开始——这是**两处空间**：`
        + `不要沿用上一段的空间、站位、背景物件；本段第 1 镜要**交代新空间**（谁在哪、周围是什么），`
        + `入场按材料里的转场设计接（没有转场图就硬切），别让观众丢掉方位。`);
    }
  }

  // 转场（本段的**入场换场**：上一段 → 本段）——设计由 transitions 子 agent 产出；这里把该处设计交给 enrich，
  // 让它把"怎么从上一段过渡进本段"写进正文，并在转场图已出图时把它当作一张类型为 transition 的参考图引用。
  // 采用与否由下面的纯函数按**引用一致性**判（详见 entryTransitionFact 头注）。
  const txRes = await readState(jobId, TRANSITIONS_FILE);
  if (txRes.ok && segmentIndex > 1) {
    const fact = entryTransitionFact({ txData: txRes.data, segmentIndex, seg, prevSeg });
    if (fact?.text) facts.push(fact.text);
  }

  // 本段**镜头方案**（唯一权威＝3D 预演实际渲 <Video 1> 用的镜头表；见 lib/shotPlanFacts.js）：
  //   用户 2026-10-22：「3D 预演那个机位的选择等等还是要最终告诉 H3 的提示词吧，这样机位才能统一」。
  //   有预演镜头表 → 它就是**唯一来源**（镜数/机位/景别/运镜/切点照它写，不许另造）；
  //   没有 → 退回 design_shots 的 `segments/<n>/shots.md`（旧的候选/定稿镜头方案）；
  //   两者都没有 → 不推、不报错（enrich 按现有规则自己拆镜）。
  const previsPlan = await previsShotPlanFact(jobId, seg.scene, segmentIndex).catch(() => ({ ok: false, text: "" }));
  // 空间基准（程序按位置契约坐标算的"每个机位下谁在画面左/中/右、谁在前景"）：
  //   用户 2026-10-22「3D 预演的和草稿不是一个站位」——只给机位 desc 文字不够，模型会把
  //   「相机在 <Subject 2> 的右前方」理解成另一侧；这里给坐标换算出来的几何事实，让它照抄。
  const space = await spatialBaseFact(jobId, seg.scene).catch(() => ({ ok: false, text: "" }));
  if (space.ok) facts.push(space.text);
  if (previsPlan.ok) {
    facts.push(previsPlan.text);
    facts.push("（本段如另有 `segments/<n>/shots.md` 候选镜头方案：**以这份 3D 预演镜头表为准**——预演视频就是按它渲的，两份冲突时不要折中、按预演写。）");
  } else {
    const shotsRes = await readTextState(jobId, segmentRel(segmentIndex, "shots.md"));
    if (shotsRes.ok && String(shotsRes.text || "").trim()) {
      facts.push(`【本段镜头方案（**已定稿**：本段的镜头与运镜就按它写——机位/景别/运镜/切点/镜数**照它**，不许另拆、另改；你只把它编译成 H3 六段）】\n${shotsRes.text}`);
    }
  }

  // 本段**已定稿的表演方案**（由 `enrich:acting` 环节按段产出，落 `segments/<n>/acting.md`；用户 2026-10-12 定：
  //   把"表演/情绪表达"从 enrich 拆出去——每轮只读一个技能、只做一方面）。
  //   有 → 作为**事实**交给 enrich：`detailed_description` 里"本镜演什么"**照它写**（动作/情绪外化/视线落点）；
  //   没有 → 如实说缺（enrich **只按原文写动作，不自编表演**）。
  const actingRes = await readTextState(jobId, segmentRel(segmentIndex, "acting.md"));
  if (actingRes.ok && String(actingRes.text || "").trim()) {
    facts.push(`【本段表演方案（**已定稿**：detailed_description 里"本镜演什么"——人物动作 / 情绪外化 / 视线落点——**照它写**，不要另编表演）】\n${actingRes.text}`);
  } else {
    facts.push("【本段表演方案】**缺**（这一段还没跑 `enrich:acting`）：detailed_description 里只能按【本段剧本】原文写动作，**不要自编表演细节 / 情绪外化**；并把「缺表演方案」如实写进 notes。");
  }

  const audioRefsAll = resolveAudioRefs(jobSet.raw || jobSet.settings || {});
  const audioBindings = audioCharacterBindings(assetCharacters, audioRefsAll);
  facts.push("【本轮任务】只做上面这一段（产物形状以你的 system 提示词为准；材料只提供事实）。");
  return { ok: true, facts, seg, unitsTotal: units.length, continuity, unlistedCharacters, roleTable, audioBindings, audioRefFiles: audioRefsAll };
}

// —— 本段入场转场事实（**唯一一处**、纯函数、可测）——
// **结构护栏（2026-10-08 定稿）**：转场表每条都写着"第 X 段 → 第 Y 段"＋两侧场景名；段结构一变
// （split/merge/add/delete）段号就变，旧条目会指向**错的段**，直接采用就会让 enrich 按过时事实把"下一段的内容"
// 提前演。实测 job-0b8161：02:35 出转场表、03:42 把段 4 split 成两段（旧段 5 起全部 +1），转场表没动 →
// 段 5 被要求"从市场口开场"，而它原文范围（句 34–37）只到"她贴着墙根往外挪" → qc:video 每轮判"进度越原文"、
// 总控只会回炉 enrich、enrich 拿同一份过时事实再写一遍 → **7 轮死循环、每轮烧一次视频**（用户："草稿一直原地打转"）。
// 所以这里只做**引用一致性核对**（段号 + 两侧场景名与当前段表是否逐字一致；属"引用完整性"，不解读内容）：
// 对不上就**不采用**，并如实报"转场设计已失效、需重做"。宁可不用（正文按本段原文写），也不用过时事实把下一段演掉。
// 返回 { usable, text }；text 为 null 表示本段无入场换场（第一段/表里没有该条且无可报内容）。
export function entryTransitionFact({ txData, segmentIndex, seg, prevSeg }) {
  const data = txData && typeof txData === "object" ? txData : {};
  const list = Array.isArray(data.transitions) ? data.transitions : [];
  const tx = list.find((item) => Number(item?.toSegment) === segmentIndex);
  const isStale = data.stale === true;
  const staleText = `transitions.json 已被程序标为**失效**：${String(data.staleReason || "").trim() || "段结构变更"}`;
  const boundaryOk = Boolean(tx) && Number(tx.fromSegment) === Number(prevSeg?.index ?? segmentIndex - 1);
  const nameOk = boundaryOk
    && String(tx.toScene ?? "") === String(seg?.scene ?? "")
    && (!prevSeg || String(tx.fromScene ?? "") === String(prevSeg.scene ?? ""));
  if (tx && boundaryOk && nameOk) {
    const imgReady = Boolean(String(tx.image?.file || "").trim());
    const imgText = imgReady
      ? `已出图，可作参考图引用：{"name":"${tx.name}","type":"transition","usage":"作为本段入场过渡的参考图"}; 文件=${tx.image.file}`
      : "尚未出图（本轮【不要】引用转场图，改在正文里用文字写清过渡；缺图如实写进 missing）";
    return {
      usable: true,
      text: `【本段入场转场设计（第 ${segLabel(tx.fromSegment)} 段「${tx.fromScene}」→ 第 ${segLabel(seg.index)} 段「${tx.toScene}」；由 transitions 子 agent 产出）】\n`
        + `手法=${tx.technique}；衔接设计=${tx.description}；转场指导=${tx.directing}；是否需转场图=${tx.bridgeNeed}；转场图=${imgText}`
        + (isStale ? `\n（注：${staleText}——本条与当前段边界逐字对得上、可以用；但整套转场设计需要重做，若你发现它与本段原文冲突，**以本段原文为准**并把差异写进 notes。）` : ""),
    };
  }
  const readAs = tx
    ? `表里指向本段的那条写的是「第 ${segLabel(tx.fromSegment)} 段「${tx.fromScene}」→ 第 ${segLabel(tx.toSegment)} 段「${tx.toScene}」」，`
      + `而当前是第 ${segLabel(segmentIndex)} 段（场景「${seg?.scene}」）${prevSeg ? `、上一段是第 ${segLabel(prevSeg.index)} 段（场景「${prevSeg.scene}」）` : ""}`
    : "表里没有指向本段的条目";
  return {
    usable: false,
    text: `【本段入场转场设计】**不可用（已失效）**：${readAs}；原因=${isStale ? staleText : "转场表的段号/场景与当前段表不一致（多半是段结构变更之后没重做转场）"}。\n`
      + `→ 本轮**不要**按任何"入场转场设计"写正文：**尤其不要把下一段（或更后面）的场景、事件提前演掉**——本段只演【本段剧本】写的事，场景按【本段】的 scene 与场景表来。\n`
      + `→ 与上一段同场景的延续就直接写延续（按上一段尾帧承接），**不要**自己编过渡空间。\n`
      + `→ 如实把「入场转场设计已失效、需重做转场」写进 notes，并在 missing 里记一条；**不要**引用任何转场图。`,
  };
}
// 上一段成片的相对路径（只用于日志/清单展示；与 continuity.js 的 videoRel 同口径）
function videoRelSafe(prev) {
  return path.posix.join("segments", String(prev), SEG.video);
}

// 把 agent 给的 refImages（只有 name/type/usage）按 name 解析成表里那条参考图（程序搬运 id/file，不解读内容）。
// 表条目 image 里已有什么就用什么（file/source 由上游提取 agent 写定，或出图回写）——程序**不替 agent 配对**。
// 导出供结构自检直接调（不真跑 LLM）。
const normRefName = (s) => String(s || "").trim().replace(/^[「『"“']+|[」』"”']+$/g, "").replace(/\s+/g, "");

// **名字归一**（用户 2026-11-12 实障）：第 6 段角色写成「宗馨薇-骨架义体」（图上的叫法），
//   roles.json 里只有「宗馨薇」→ 旧逻辑直接剔掉 → 正文要引用的角色图没了、只剩 1 张场景图。
//   口径：先精确、再别名；**只有角色**允许"名字-形态"前缀归并（场景名必须逐字，避免把两个不同地点并错）。
//   前缀命中必须**唯一**（两个表名都命中＝有歧义，不猜）。
export function resolveTableEntry(list, rawName, { fuzzy = false } = {}) {
  const name = normRefName(rawName);
  if (!name) return { entry: null, how: "" };
  const exact = list.find((it) => normRefName(it?.name) === name);
  if (exact) return { entry: exact, how: "exact" };
  const alias = list.find((it) => (Array.isArray(it?.aliases) ? it.aliases : []).some((a) => normRefName(a) === name));
  if (alias) return { entry: alias, how: "alias" };
  if (!fuzzy) return { entry: null, how: "" };
  const parts = [...new Set([name, ...String(name).split(/[-·_（）()／/]/).map(normRefName)].filter(Boolean))];
  const hits = list.filter((it) => {
    const n = normRefName(it?.name);
    return n && parts.some((p) => p === n || p.startsWith(n) || n.startsWith(p));
  });
  if (!hits.length) return { entry: null, how: "" };
  const longest = hits.reduce((a, b) => (normRefName(b?.name).length > normRefName(a?.name).length ? b : a));
  const sameLen = hits.filter((it) => normRefName(it?.name).length === normRefName(longest?.name).length);
  if (sameLen.length > 1) return { entry: null, how: "ambiguous" };
  return { entry: longest, how: "prefix" };
}

export async function resolveRefs(jobId, refImages, { segment = null } = {}) {
  const resolved = [];
  const issues = [];
  const missing = [];
  const segNo = parseSegIndex(segment);
  for (let i = 0; i < (refImages || []).length; i += 1) {
    const ref = refImages[i];
    const at = `refImages[${i}]`;
    const type = String(ref?.type || "").trim();
    const name = String(ref?.name || "").trim();
    const usage = String(ref?.usage || "").trim();
    // 直接文件引用（`type:"file"` + `file`）：**不挂四张表、直接给文件**的参考图。
    // 用户**未归类**的图（典型＝"上一章尾帧 / 本章起始帧"）就走这一种形状——与 media.resolveRefImages、
    // state.segmentStatus、程序自己追加的开场锚 `segments/<n>/frame.png` 完全同形状（唯一一份口径）。
    // 2026-10-08：以前 resolveRefs 只认四张表，未归类图根本没有能落地的引用形状 → 只能被静默忽略。
    if (type === "file") {
      let rel = String(ref?.file || "").trim().replace(/\\/g, "/");
      if (!rel) { issues.push({ at, field: "file", error: 'type:"file" 的参考图必须给 file（任务目录相对路径）' }); continue; }
      if (!/^(uploads|segments)\//.test(rel)) { issues.push({ at, field: "file", error: `file 必须落在 uploads/ 或 segments/ 下；收到「${rel}」` }); continue; }
      if (!usage) issues.push({ at, field: "usage", error: "必须写清这张参考图用来干什么" });
      let fileOk = await fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);
      // **人物位置关系图的路径归一**（用户 2026-11-12 实障）：agent 常写成 `uploads/layout-<场景>.png`（不存在），
      //   而程序实际产物是 `segments/<n>/position-map.png` → 文件在就替成真实路径（结构归一，不编图）。
      if (!fileOk && isSegIndex(segNo) && /^uploads\/layout[-_].*\.png$/i.test(rel)) {
        const cand = `segments/${segNo}/position-map.png`;
        if (await fs.access(stateFile(jobId, cand)).then(() => true).catch(() => false)) {
          issues.push({ at, field: "file", normalized: true, error: `文件「${rel}」不存在，已按程序产物归一到「${cand}」` });
          rel = cand;
          fileOk = true;
        }
      }
      if (!fileOk) {
        issues.push({ at, field: "file", error: `file 指向的文件不在任务目录里：${rel}` });
        missing.push({ kind: "file", name: name || rel, reason: `文件不存在：${rel}` });
        continue;
      }
      resolved.push({ name: name || rel, type: "file", file: rel, usage, source: String(ref?.source || "").trim() || (rel.startsWith("uploads/") ? "user" : "") });
      continue;
    }
    if (!REF_TYPES.includes(type)) issues.push({ at, field: "type", error: `必须是 ${REF_TYPES.join("/")}` });
    if (!name) issues.push({ at, field: "name", error: "不能为空" });
    if (!usage) issues.push({ at, field: "usage", error: "必须写清这张参考图用来干什么" });
    const table = TABLES[type];
    if (!table || !name) continue;
    const res = await readState(jobId, table.file);
    const list = res.ok && Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
    // 角色允许"名字-形态"前缀归并（宗馨薇-骨架义体 → 宗馨薇）；场景/道具必须逐字（避免把两个地点并错）。
    const hit = resolveTableEntry(list, name, { fuzzy: type === "character" });
    const entry = hit.entry;
    if (entry && hit.how !== "exact") {
      issues.push({
        at, field: "name", normalized: true,
        error: `名字「${name}」已按${hit.how === "alias" ? "别名" : "角色名前缀"}归一到表里的「${String(entry?.name || "")}」（原写法不在表里，但没有丢图）`,
      });
    }
    if (!entry) {
      issues.push({ at, field: "name", error: `表 ${table.file} 里没有「${name}」（agent 引用了一个表里不存在的名字）` });
      missing.push({ kind: type, name, reason: "表里没有这个名字" });
      continue;
    }
    // 图从"这条目在该 type 下对应的那一格"取（**唯一口径** tableImage）：普通＝image；位置关系图＝layout。
    const img = tableImage(entry, table) || {};
    // **无实体角色（voiceOnly）一律不许进参考图清单**（用户 2026-10-10 报障 job-2e8e6a）：
    // 观澜是"仅声音出场、不出参考图"，却被 enrich 写进了 refs → 出片时 media.resolveRefImages 解析到
    // 「观澜没有已生成的参考图（image.file 为空）」→ **整段出片直接失败**，总控为查这个原因空转到熔断。
    // 程序只判结构：表里明确 voiceOnly=true 的条目**不搬运**（如实记 issue+missing，交总控/qc 处置），
    // 它本来就不该被分配 <Picture N> 编号。
    if (type === "character" && entry.voiceOnly === true) {
      issues.push({ at, field: "name", error: `「${name}」是无实体角色（voiceOnly，仅声音出场、不出参考图），**不该被列进 refImages**、也不该占用 <Picture N> 编号` });
      missing.push({ kind: type, name, reason: "无实体角色（voiceOnly）：仅声音出场，不出参考图" });
      continue;
    }
    // **道具没有参考图文件 → 不得进 refImages**（2026-10-18 事故 job-692f0c）：
    //   props.json 里 image.id 非空（如 prop-矮凳）但 image.file 为空＝"有图位、还没出图"，
    //   模型常把 id 非空误当"有图"→ refs 引用空图 → 出片校验失败，反复重出 6 次。
    //   程序只判结构：file 为空就不搬进 refs，要求正文用文字写外形（不占 <Picture N> 编号）。
    if (type === "prop" && !String(img.file || "").trim()) {
      issues.push({ at, field: "name", error: `「${name}」是道具，但没有参考图文件（props.json 的 image.file 为空；image.id 非空不等于有图）——**不能放进 refImages、不能占用 <Picture N>**；请在正文用文字写外形` });
      missing.push({ kind: "prop", name, reason: "道具没有参考图文件（按文字描述写，不进参考图）" });
      continue;
    }
    const imageId = String(img.id || "").trim();
    const file = String(img.file || "").trim();
    const source = String(img.source || "").trim();
    if (!imageId && !file) {
      issues.push({ at, field: "name", error: `「${name}」在表里存在但没有参考图（${table.imageKey || "image"}.id 为空），不该被分配 <Picture ${i + 1}>` });
      missing.push({ kind: type, name, reason: "有名字但没有已生成的参考图" });
    }
    // refs.json 的 imageId/file 是**写这份文件那一刻（enrich 时刻）的快照**：此刻表里还没回写 image.file
    //   就如实留空，并显式 `missing:true` 标注"该条目还没有参考图"，避免下游把"还没出图"误读成"有图但加载失败"。
    //   下游一律**按 name 回表解析**（state.js 的 segmentStatus / media.js 的 resolveRefImages）——因为出图回写时
    //   `image.id` 可能被覆盖（实测 t5-live：`role-youngwoman` → `character-年轻女人`），id 不是稳定键。
    const hasImage = Boolean(file);
    resolved.push({
      // **落表里的规范名**（不是 agent 的原写法）：下游 media.resolveRefImages / segmentStatus 按 name 回表，
      //   用「宗馨薇-骨架义体」这种图上的叫法会再次对不上（用户 2026-11-12 实障）。
      name: String(entry?.name || name), type, usage, imageId, file, source,
      ...(hasImage ? {} : { missing: true, missingReason: "enrich 时该条目还没有参考图（表里 image.file 为空；出图后按 name 回表解析即可拿到）" }),
    });
  }
  return { resolved, issues, missing };
}

// 把 agent 产出的六段**正文**装配成官方固定格式的 prompt.h3.txt：
// 字段名、顺序、末尾固定声明都是官方格式（结构）；**六段正文全部由 agent 产出**，程序不生成任何描述内容。
// （导出：段结构变更执行器 segmentRestructure.js 复用这**同一份**装配，不另写一套。）
export function composePrompt(parsed) {
  const sections = parsed?.sections;
  if (sections && typeof sections === "object") {
    const issues = [];
    const lines = SECTION_ORDER.map((key) => {
      let text = String(sections[key] ?? "").trim();
      // agent 若在正文里重复写了小节名，去掉前缀（纯格式规范化，不改内容）
      text = text.replace(new RegExp(`^${key}\\s*[:：]\\s*`), "").trim();
      if (!text) issues.push({ at: "sections", field: key, error: `「${key}」正文为空` });
      return `${key}：${text}`;
    });
    lines.push(CLOSING_LINE);
    const composed = lines.join("\n");
    const silent = stripVoiceWhenSilent(composed);
    return { text: silent.text, issues, from: "sections", voiceStripped: silent.stripped };
  }
  // 兼容：agent 直接给了整段 promptH3
  const text = String(parsed?.promptH3 || "").trim();
  const issues = [];
  if (!text) issues.push({ at: "sections", error: "既没有 sections 也没有 promptH3" });
  else for (const key of SECTION_ORDER) if (!text.includes(key)) issues.push({ at: "promptH3", field: key, error: `缺少「${key}」小节` });
  const silent = stripVoiceWhenSilent(text);
  return { text: silent.text, issues, from: "promptH3", voiceStripped: silent.stripped };
}

// **本段没有台词，就不该出现"声线"**（2026-11-03 用户报障 job-c47d50 第 1 段）：
//   一场纯动作戏（水滴砸面具、睁眼），`subject_definitions` 里却给角色写了
//   `声线参考：<Audio 2>/女声，二十岁`——没有台词还要声线，等于凭空给 H3 一个"该出声"的暗示。
//   这是**结构**规则，不是内容判断：整段一条台词行（`says:` / `<d>`）都没有 → 把主体行里的
//   `声线参考：…` / `声线描述：…` 删掉（声线在主体行末尾，删到行尾）；有台词就一点都不动。
function stripVoiceWhenSilent(text) {
  const raw = String(text || "");
  const hasSpeech = /\bsays\s*[:：]|<d>/i.test(raw);
  if (hasSpeech) return { text: raw, stripped: 0 };
  let stripped = 0;
  const out = raw.split("\n").map((line) => {
    if (!/^\s*<Subject\s*\d+>/.test(line)) return line;
    const next = line.replace(/[，,]?\s*声线\s*(参考|描述)\s*[:：].*$/, "");
    if (next !== line) stripped += 1;
    return next;
  }).join("\n");
  return { text: out, stripped };
}

// 开场锚参考图清单的**结构校验**（唯一一处；纯函数、可单测）。**只报结构；不替 agent 挑图、不重排。**
//
// 为什么**不**由程序决定"哪张当画布"、**不**重排、**不**补图（用户 2026-10-10 明确否掉）：
//   ① 「哪张图当画布」是**内容判断**——换一个场景结论就不同；程序硬编一条优先级＝**程序在做内容创作**（违反铁律：
//      程序只做结构、内容判断归 agent）。用户原话：「你告诉我程序他妈怎么确定图片长什么样子？…我他妈换一个场景是不是又他妈废了？」
//   ② 程序一旦改了 refs 顺序，agent 在 `prompt` 里写的 `<Picture N>` **立刻全部错位**——等于把矛盾写进产物。
// 所以程序只做一件**纯结构**的事：这份清单里到底**有没有**"底图类"引用（`scene`/`layout`/`file`/`transition` 之一，
// 按**agent 自己声明的 type** 判）。一个都没有（例如只列了角色）→ 如实报，交 enrich 重写；**挑哪张、排第几，仍是 agent 的判断**。
const ANCHOR_BASE_TYPES = new Set(["scene", "layout", "file", "transition"]);
export function checkAnchorRefs(refs) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) return { ok: false, issue: "开场锚的 refs 为空（既没有画布、也没有角色）" };
  const hasBase = list.some((r) => ANCHOR_BASE_TYPES.has(String(r?.type || "").trim()));
  if (!hasBase) {
    const kinds = [...new Set(list.map((r) => String(r?.type || "?")))].join("、");
    return {
      ok: false,
      issue: `开场锚的 refs 里**没有底图**（只有 ${kinds}）——拿角色图当画布会换脸/丢掉场景；`
        + "请按口径补上底图引用（本段场景的用户图／场景底图优先，其次位置关系图），并让 prompt 里的 <Picture N> 与之一一对应",
    };
  }
  return { ok: true, issue: "" };
}

// 本段**开场锚**产物形状（**纯函数、可单测**；唯一口径）：把 agent 的 `frame` / `storyboards` 归一成要落盘的 JSON。
//   · 二选一（用户 2026-10-06）：两者角色相同（都相当于本段开场"首帧"），同时给会打架 → **优先分镜图**，另一份列进 `dropped`。
//   · 分镜图口径（用户 2026-10-09）：**逐镜多张**——一张＝一个视角（一镜一张），同视角复用时只在 `shots` 里多写镜号。
//   · 形状：`{storyboards:[{prompt, refs, shots}]}`；旧形状 `{prompt, refs}`（单张）仍兼容（原样落回单张形状）。
export function buildAnchorPlans(parsed) {
  const refIssues = []; // "开场锚没有底图"这类**结构**问题（只报，不替 agent 挑图/排序）
  const asPlan = (p) => {
    const refs = Array.isArray(p?.refs) ? p.refs : [];
    const chk = checkAnchorRefs(refs);
    if (!chk.ok) refIssues.push(chk.issue);
    return {
      prompt: String(p?.prompt || "").trim(),
      refs,
      shots: Array.isArray(p?.shots) ? p.shots.map(Number).filter((x) => Number.isInteger(x) && x > 0) : [],
      notes: String(p?.notes || ""),
    };
  };
  const storyRaw = parsed?.storyboards;
  const storyPlans = Array.isArray(storyRaw)
    ? storyRaw.map((p) => (p && typeof p === "object" && !Array.isArray(p) ? asPlan(p) : null)).filter((p) => p && p.prompt)
    : (parsed?.storyboard && typeof parsed.storyboard === "object" && !Array.isArray(parsed.storyboard) && String(parsed.storyboard.prompt || "").trim()
      ? [asPlan(parsed.storyboard)] : []);
  const framePlan = parsed?.frame && typeof parsed.frame === "object" && !Array.isArray(parsed.frame) && String(parsed.frame.prompt || "").trim()
    ? asPlan(parsed.frame) : null;
  const dropped = [];
  let frame = null;
  let storyboard = null;
  if (storyPlans.length) {
    if (framePlan) dropped.push("frame");
    storyboard = Array.isArray(storyRaw)
      ? { storyboards: storyPlans.map(({ prompt, refs, shots }) => ({ prompt, refs, shots })) }
      : { prompt: storyPlans[0].prompt, refs: storyPlans[0].refs, notes: storyPlans[0].notes };
  } else if (framePlan) {
    frame = { prompt: framePlan.prompt, refs: framePlan.refs, notes: framePlan.notes };
  }
  return { frame, storyboard, dropped, refIssues };
}

// ───────── 落盘前**结构自检**（2026-10-10 审计 P1-6/P1-7；全部只判结构、不判内容）─────────
// 为什么放在落盘前：这些错误（分镜写两遍、台词整句丢、无实体角色被写成画内口型）一旦落盘就会一路走到出片；
//   在写文件前拦下、如实报错交回重出，比事后补救干净。**判据全是结构**（镜号集合/文本包含/格式标记），
//   内容好坏仍归 agent 与 qc。
// 【[Shot N] 编号自检】镜号必须是从 1 起的连续整数、且**每个只出现一次**（实测事故 job-2e8e6a 段1：
//   [Shot 1][Shot 2][Shot 3] 整份分镜被写了两遍 → 出片模型看到两组重复镜头）。
export function checkShotNumbering(detailed) {
  const nums = [...String(detailed || "").matchAll(/\[Shot\s*(\d+)\s*\]/gi)].map((m) => Number(m[1]));
  const issues = [];
  if (!nums.length) return { ok: true, issues };
  const dup = nums.filter((x, i) => nums.indexOf(x) !== i);
  if (dup.length) issues.push(`detailed_description 里 [Shot ${[...new Set(dup)].join("、")}] 出现了不止一次（分镜重复，一组即可）`);
  const max = Math.max(...nums);
  const missingNums = [];
  for (let i = 1; i <= max; i += 1) if (!nums.includes(i)) missingNums.push(i);
  if (missingNums.length) issues.push(`detailed_description 的镜号缺 ${missingNums.join("、")}（应从 1 起连续编号）`);
  return { ok: issues.length === 0, issues };
}

// 【分镜的位置引用自检】（用户 2026-10-10）：storyboards 的 prompt 里若写了 `cam-*` / `slot-*` id，
//   这些 id 必须在**本段场景的位置契约**里存在——否则"提示词里的机位/站位"与"契约"对不上，出图/出片各画各的。
//   **只报不改**（程序不替 agent 改 id、不挑图）；本段场景没有契约 → 不检查（不误报）。
export function checkPositionRefs(plans, registry) {
  const issues = [];
  if (!registry) return { ok: true, issues };
  const ids = new Set([...(registry.cameras || []), ...(registry.slots || [])].map((x) => String(x?.id || "")).filter(Boolean));
  (Array.isArray(plans) ? plans : []).forEach((plan, i) => {
    const text = String(plan?.prompt || "");
    const found = [...text.matchAll(/(?:cam|slot)-[A-Za-z0-9_]+/g)].map((m) => m[0]);
    for (const id of new Set(found)) {
      if (!ids.has(id)) issues.push(`storyboards[${i}] 引用了位置契约里不存在的 ${id}（本段场景「${registry.scene}」的契约只有 ${[...ids].join("、") || "（空）"}）`);
    }
  });
  return { ok: issues.length === 0, issues };
}
// 【无实体角色（voiceOnly）出声自检】voiceOnly 角色（脑内音/通讯/广播）**不许以画内台词出现**：
//   它的每处 `says:` 声明行必须带画外音标记（画外音/OS/VO/内心/脑内），否则会被出片模型当成画内口型
//   （实测事故：桥洞段观澜的脑内音被当成出声台词）。只判"声明行有没有画外音标记"这一结构事实。
export function checkVoiceOnlyUtterances(detailed, voiceOnlyNames, subjectDefs) {
  const lines = String(detailed || "").split("\n");
  const nameToNum = new Map();
  for (const m of String(subjectDefs || "").matchAll(/<Subject\s*(\d+)\s*>/gi)) {
    const num = Number(m[1]);
    const after = String(subjectDefs || "").slice(m.index + m[0].length, m.index + m[0].length + 60);
    const name = (voiceOnlyNames || []).find((nm) => after.includes(nm));
    if (name && !nameToNum.has(name)) nameToNum.set(name, num);
  }
  const MARK = /画外音|OS|VO|内心|脑内|旁白|通讯|广播/i;
  const issues = [];
  for (const [name, num] of nameToNum) {
    lines.forEach((line, i) => {
      if (!new RegExp(`<Subject\\s*${num}\\s*>[^\\n]*says`, "i").test(line)) return;
      // 提示词规定的画外音是**三行格式**：`画外音` 单独一行、下一行才是 `<Subject N> says:`。
      //   所以标记要看**本行或紧挨着的上一行**（2026-10-31 job-9f9f28：模型按三行格式写，标记在上一行，
      //   这里只看本行 → 每轮必误报，第 17 段被同一个假问题挡了 3 轮直到停机）。
      const marked = MARK.test(line) || (i > 0 && MARK.test(lines[i - 1]));
      if (!marked) {
        issues.push(`无实体角色「${name}」（voiceOnly）在 detailed_description 第 ${i + 1} 行的 says 声明没有画外音标记（画外音/OS/内心…）——它不能以画内口型出声`);
      }
    });
  }
  return { ok: issues.length === 0, issues };
}

// 【角色外观锚点自检】（用户 2026-12-02 实障 job-fc7b90）：
//   角色表有 appearanceAnchor，subject 行却只写"参考 <Picture N>" → 实测后果：宗馨薇半脸硬壳面具在多数段落
//   直接消失；拆件工高个子女人（同为黑色短发＋机械义体）与她互换身份/服装。
//   程序只做结构检查：① 该角色 subject 行有没有 `关键识别特征：`；② 永久遮挡物（面具）角色的正文有没有写到
//   皮肤/嘴唇这类"面具下面才有的表面"（写了模型就会为了满足正文把面具去掉）。
const MASK_COVERED_WORDS = ["嘴唇", "面颊", "脸颊", "面部", "皮肤", "五官"];
export function checkCharacterAnchors(subjectDefs, detailed, roleTable) {
  const subjectLines = String(subjectDefs || "").split("\n").map((l) => l.trim()).filter((l) => /^<Subject\s*\d+>/.test(l));
  const issues = [];
  const structured = [];
  const roles = (Array.isArray(roleTable) ? roleTable : []).filter((r) => r && r.voiceOnly !== true);
  // 本段**定义在画面里的实体角色**（subject 行里按名字点名过的）：只有一个时才敢按"全局正文"判面具冲突，
  //   否则「嘴唇」可能写的是同场的另一个人（会误杀 → 反复返工）。
  const present = roles.filter((r) => {
    const names = [r?.name, ...(Array.isArray(r?.aliases) ? r.aliases : [])].map((s) => String(s || "").trim()).filter(Boolean);
    return subjectLines.some((l) => names.some((n) => l.includes(n)));
  });
  for (const r of roles) {
    const anchor = String(r?.appearanceAnchor || "").trim();
    if (!anchor) continue;
    const names = [r?.name, ...(Array.isArray(r?.aliases) ? r.aliases : [])].map((s) => String(s || "").trim()).filter(Boolean);
    const line = subjectLines.find((l) => names.some((n) => l.includes(n)));
    if (!line) continue; // 本段没定义这个角色（没出场）
    if (!/关键识别特征\s*[:：]/.test(line)) {
      const detail = `角色「${r.name}」的 subject 行缺「关键识别特征」——角色表有 appearanceAnchor，只写"参考 <Picture N>"等于没把识别特征交给模型`;
      issues.push(detail);
      structured.push({ kind: "appearance-anchor", field: "subject_definitions", detail, fix: "照角色表 appearanceAnchor 用 6–20 字写进该角色行：关键识别特征：…" });
    }
    if (anchor.includes("面具") && present.length === 1) {
      const hit = MASK_COVERED_WORDS.filter((w) => String(detailed || "").includes(w));
      if (hit.length) {
        const detail = `角色「${r.name}」永久戴着面具（appearanceAnchor），但 detailed_description 写到「${hit.join("、")}」——模型会为了满足正文把面具去掉`;
        issues.push(detail);
        structured.push({ kind: "mask-conflict", field: "detailed_description", detail, fix: "把落在面具下部位的描述改到面具表面（水滴砸在面具硬壳上/指节抵在面具下沿），表情只写眼睛、眉、呼吸、肩线" });
      }
    }
  }
  return { ok: issues.length === 0, issues, structured };
}

// 【参考音频绑定自检】（用户 2026-12-02 实障 job-fc7b90）：用户在角色资产表 voice 里写明「观澜.mp3 ↔ 脑海中的声音」，
//   本段该角色有台词却只写文字声线 → 整片观澜都在用别人的音色。只查结构：说话的角色有没有绑对应的 <Audio N>。
export function checkAudioBindings(subjectDefs, bindings, speakers, audioFiles) {
  const text = String(subjectDefs || "");
  const issues = [];
  const structured = [];
  for (const b of Array.isArray(bindings) ? bindings : []) {
    const names = [b?.character, ...(Array.isArray(b?.aliases) ? b.aliases : [])].map((s) => String(s || "").trim()).filter(Boolean);
    const speaks = names.some((n) => (speakers instanceof Set ? speakers.has(n) : Array.isArray(speakers) && speakers.includes(n)));
    if (!speaks) continue;
    const idx = (Array.isArray(audioFiles) ? audioFiles : []).indexOf(b.file) + 1;
    if (idx < 1) continue;
    if (!new RegExp(`<Audio\\s*${idx}\\s*>`, "i").test(text)) {
      const detail = `本段「${b.character}」有台词，但 subject_definitions 没有绑 <Audio ${idx}>（${b.file}）——用户角色表已写明这条音频就是该角色，不绑＝用别人的音色`;
      issues.push(detail);
      structured.push({ kind: "audio-binding", field: "subject_definitions", detail, fix: `在该角色行写 声线参考：<Audio ${idx}>/<性别呈现+年龄段+音色…>` });
    }
  }
  return { ok: issues.length === 0, issues, structured };
}

// 【台词覆盖自检】台词归属表（dialogue.json）里本段**每句未弃用**的台词，必须逐字出现在提示词里
//   （实测事故 job-2e8e6a 段1：原文 6–9 句台词整段丢失）。程序只比对"在不在"（结构），不判写得好不好。
//   归属表缺失/读不到 → 不拦（如实跳过）。
// 本段台词（未弃用、已去空白）。读不到归属表 → null（**如实跳过**，不当成"没有台词"）。
async function segmentDialogueLines(jobId, segmentIndex) {
  let data = null;
  try {
    const res = await readState(jobId, "dialogue.json");
    data = res.ok && res.data && typeof res.data === "object" ? res.data : null;
  } catch { data = null; }
  if (!data || !Array.isArray(data.segments)) return null;
  return data.segments.filter((s) => Number(s?.index) === segmentIndex)
    .flatMap((s) => (Array.isArray(s?.lines) ? s.lines : []))
    .filter((l) => l && l.drop !== true)
    .map((l) => ({ text: String(l?.text ?? "").trim(), speaker: String(l?.speaker ?? "").trim() }))
    .filter((l) => l.text);
}

// **台词只写一次·确定性兜底**（用户 2026-11-18 实障 job-a67671 第 8 段）：
//   同一句台词被 summary / retention_analysis / overall_soundscape 逐字复述一遍 → 提示词里出现两次，
//   出片模型会把同一句念两遍。结构自检（checkDialogueCoverage）只能报警、报完这一段就卡死重出。
//   这里在**落盘前**做纯文本修复：只删这三个区块里的逐字复述，`<d>` 一字不动。
//   只有在 `<d>…</d>` 里**确实还有这句台词**时才删（否则删完就变成"台词丢了"，那是另一种错）。
//   删完仍重复（例如同一句在两个不同镜头的 `<d>` 里各一次）→ 照旧由结构自检如实报错，不放宽判据。
export const DIALOGUE_ECHO_SECTIONS = ["summary", "retention_analysis", "overall_soundscape"];
const DIALOGUE_TAG_RE = /<d\b[^>]*>([\s\S]*?)<\/d\s*>/gi;
function tidyAfterEchoRemoval(text) {
  return String(text || "")
    .replace(/「\s*」/g, "").replace(/“\s*”/g, "")
    .replace(/[，,]\s*(?=[，,。；;．.])/g, "")
    .replace(/([。；;])\s*[，,]/g, "$1")
    .replace(/[：:]\s*(?=<)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[，,]\s*$/gm, "")
    .trim();
}
// 只在 `<d>…</d>` **之外**删整句：标签内的原句一个字都不动（保护起来整段跳过）。
function stripOutsideDialogueTags(text, line) {
  const src = String(text || "");
  const re = new RegExp(DIALOGUE_TAG_RE.source, "gi");
  let out = "";
  let count = 0;
  let last = 0;
  for (const m of src.matchAll(re)) {
    const before = src.slice(last, m.index);
    const n = before.split(line).length - 1;
    if (n) { count += n; out += before.split(line).join(""); } else out += before;
    out += m[0];
    last = m.index + m[0].length;
  }
  const tail = src.slice(last);
  const nTail = tail.split(line).length - 1;
  if (nTail) { count += nTail; out += tail.split(line).join(""); } else out += tail;
  return { text: out, count };
}
export function stripEchoedDialogue(sections, lineTexts, { keepIn = "" } = {}) {
  const src = sections && typeof sections === "object" ? sections : {};
  const kept = String(keepIn || "");
  // 判"这句台词还在"只看 `<d>` 里的内容：正文别处（镜头说明/主体定义）出现同名文字不算台词还在。
  const inDialogueTags = [...kept.matchAll(new RegExp(DIALOGUE_TAG_RE.source, "gi"))].map((m) => m[1] ?? "").join("\n");
  const targets = (Array.isArray(lineTexts) ? lineTexts : [])
    .map((t) => String(t || "").trim())
    .filter((t) => t.length >= 4 && inDialogueTags.includes(t));
  const removed = [];
  const out = { ...src };
  for (const key of DIALOGUE_ECHO_SECTIONS) {
    let text = String(out[key] ?? "");
    if (!text) continue;
    let changed = false;
    for (const t of targets) {
      const r = stripOutsideDialogueTags(text, t);
      if (!r.count) continue;
      text = r.text;
      changed = true;
      removed.push({ section: key, text: t.slice(0, 24), count: r.count });
    }
    // 只收拾"真的删过"的区块：没删的一字不动（不做任何改写/摘要）。
    if (changed) out[key] = tidyAfterEchoRemoval(text);
  }
  return { sections: out, removed };
}

// ───────── **定点修复轮**：把"哪一句 / 在哪个字段 / 错了几次"变成模型能直接执行的事实 ─────────
// 用户 2026-11-18 定：自检不过时只说"不合法"，模型只能猜（实测同一段连错 6 次）。这里把违规项做成
//   **结构化清单**（字段名 + 原句 + 次数 + 修改要求），作为新一轮 user 事实发回**同一个会话**（同一个
//   ENRICH_ID，前缀缓存还在），只让它改被点到的字段。一切从本轮自检结果生成：不写死段号/场景名/台词内容。
const ECHO_SCAN_SECTIONS = SECTION_ORDER.filter((key) => key !== "detailed_description");
function countOccurrences(text, needle) {
  const src = String(text ?? "");
  const n = String(needle ?? "");
  if (!n) return 0;
  return src.split(n).length - 1;
}
// 逐字段定位重复台词（只报"哪一句在哪个字段出现几次"这一结构事实；不判内容、不替它选删哪一处）。
export function collectEchoFieldIssues(sections, dupLines) {
  const src = sections && typeof sections === "object" ? sections : null;
  const detailed = String(src?.detailed_description ?? "");
  const insideTags = [...detailed.matchAll(new RegExp(DIALOGUE_TAG_RE.source, "gi"))].map((m) => m[1] ?? "").join("\n");
  const outsideTags = detailed.replace(new RegExp(DIALOGUE_TAG_RE.source, "gi"), "");
  const issues = [];
  for (const item of Array.isArray(dupLines) ? dupLines : []) {
    const text = String(item?.text ?? "").trim();
    if (!text) continue;
    const occurrences = [];
    if (src) {
      for (const key of ECHO_SCAN_SECTIONS) {
        const count = countOccurrences(src[key], text);
        if (count) occurrences.push({ field: key, count });
      }
      const outside = countOccurrences(outsideTags, text);
      if (outside) occurrences.push({ field: "detailed_description（<d> 之外）", count: outside });
      const inside = countOccurrences(insideTags, text);
      if (inside) occurrences.push({ field: "detailed_description（<d> 内）", count: inside });
    }
    const sum = occurrences.reduce((n, o) => n + o.count, 0);
    const total = Number(item?.count) || sum || 1;
    if (!occurrences.length) occurrences.push({ field: src ? "提示词正文" : "整份提示词", count: total });
    issues.push({ kind: "dialogue-echo", text, count: total, occurrences });
  }
  return issues;
}

// 结构化违规清单 → 发给模型的 user 事实。空清单返回 ""（**不乱发**：没有违规就不发起修复轮）。
export function buildRepairFacts(issues) {
  const list = (Array.isArray(issues) ? issues : []).filter((x) => x && typeof x === "object");
  const items = [];
  for (const it of list) {
    if (it.kind === "dialogue-echo") {
      const occurrences = (Array.isArray(it.occurrences) ? it.occurrences : [])
        .filter((o) => o && String(o.field || "").trim() && Number(o.count) > 0);
      for (const o of occurrences) {
        const field = String(o.field).trim();
        // `<d>` 内**一处**正是它该在的位置：不动它，也不要求模型删它。
        if (field.includes("<d> 内")) {
          if (Number(o.count) <= 1) continue;
          items.push(`字段 detailed_description 的 <d> 内：台词「${String(it.text || "")}」出现了 ${Number(o.count)} 次；`
            + "每句只能留在它所属那一镜的 <d> 里一次 → 请只保留一处，把其余镜头 <d> 里的同一句删掉");
          continue;
        }
        items.push(`字段 ${field}：台词「${String(it.text || "")}」在该字段里出现了 ${Number(o.count)} 次；`
          + `每句台词只能出现在它所属那一镜的 <d> 里一次 → 请删掉 ${field} 里的这一句（<d> 内原句一字不动）`);
      }
    } else if (it.kind === "dialogue-missing") {
      items.push(`字段 detailed_description：台词「${String(it.text || "")}」（说话人=${String(it.speaker || "?")}）整句缺失 → `
        + "请把它逐字写进它所属那一镜的 <d> 里（一句一行，不增删字）");
    } else {
      const detail = String(it.detail || "").trim();
      if (!detail) continue;
      items.push(`字段 ${String(it.field || "detailed_description").trim()}：${detail}${it.fix ? ` → ${it.fix}` : ""}`);
    }
  }
  if (!items.length) return "";
  return [
    "【上一版未通过的自检项（只改这些，其余逐字不动）】",
    ...items.map((text, i) => `${i + 1}) ${text}`),
    "",
    "【只输出修正后的完整 JSON】字段结构与上一次完全相同（同样的键、同样的层级、sections 六段齐全）；"
      + "未被点到的字段逐字不动；`<d>` 里的台词一字不动。不要解释、不要加 markdown 代码块。",
  ].join("\n");
}

// **最多 maxRepair 轮定点修复**（默认 1，避免无限循环）：
//   自检不过 → buildRepairFacts 生成结构化清单 → 发回同一会话重写 → 再跑同一套自检；通过就返回新产物。
//   produce(factsText) → { ok, parsed } | { ok:false, error }（factsText="" 表示首次产出）
//   evaluate(parsed)   → { ok, issues, structured, empty? }（issues＝给人看的字符串，structured＝机器可用的违规项）
//   仍不过：ok:false，error 里带**最后一次**的违规清单（不静默放宽判据）。
export async function runWithRepair({ produce, evaluate, buildFacts = buildRepairFacts, maxRepair = 1, onRepair = null } = {}) {
  const first = await produce("");
  if (!first?.ok) {
    return { ok: false, stage: "produce", parsed: null, result: null, repairs: 0, initialIssues: [], error: String(first?.error || "产出失败") };
  }
  let parsed = first.parsed;
  let result = await evaluate(parsed);
  const initialIssues = Array.isArray(result?.issues) ? result.issues : [];
  let repairs = 0;
  let repairError = "";
  while (!result?.ok && !result?.empty && repairs < maxRepair) {
    const facts = buildFacts(Array.isArray(result?.structured) ? result.structured : []);
    if (!facts) break;
    repairs += 1;
    if (onRepair) await onRepair({ attempt: repairs, facts, structured: result.structured || [], issues: result.issues || [] });
    const next = await produce(facts);
    if (!next?.ok) { repairError = String(next?.error || "修复轮产出失败"); break; }
    const nextResult = await evaluate(next.parsed);
    if (nextResult?.empty) { repairError = String((nextResult.issues || []).join("；") || "修复轮没有产出可用的 H3 六段正文"); break; }
    parsed = next.parsed;
    result = nextResult;
  }
  const tailIssues = Array.isArray(result?.issues) ? result.issues : [];
  return {
    ok: Boolean(result?.ok), stage: "evaluate", parsed, result, repairs, initialIssues,
    error: result?.ok ? "" : [...tailIssues, ...(repairError ? [repairError] : [])].join("；"),
  };
}

export async function checkDialogueCoverage(jobId, segmentIndex, promptText) {
  const lines = await segmentDialogueLines(jobId, segmentIndex);
  if (!lines) return { ok: true, issues: [], skipped: "dialogue.json 缺失，未做台词覆盖自检" };
  const text = String(promptText || "");
  const missingLines = lines.filter((l) => !text.includes(String(l?.text ?? "").trim()));
  // **台词只写一次**（用户 2026-11-14 实障：summary 引用一遍 + 镜头 `<d>` 一遍 → 模型把同一句念两遍）：
  //   同一句台词在整份提示词里只能出现一次（它所属那一镜的 `<d>` 里）；出现多次 → 报出来，交回重写。
  //   只查 ≥4 字的句子（更短的容易跟正文里的常用词撞上）。
  const dupLines = [...new Set(lines.map((l) => String(l?.text ?? "").trim()).filter((t) => t.length >= 4))]
    .map((t) => ({ text: t, count: text.split(t).length - 1 }))
    .filter((x) => x.count > 1);
  const issues = [
    ...missingLines.map((l) => `台词归属表里本段的「${String(l?.text || "").slice(0, 24)}…」（说话人=${l?.speaker || "?"}）没有出现在提示词里（台词丢了）`),
    ...dupLines.map((x) => `台词「${x.text.slice(0, 24)}…」在提示词里出现了 ${x.count} 次——每句只能写在它所属那一镜的 \`<d>\` 里一次；summary / retention_analysis / overall_soundscape 不得逐字复述台词（否则模型会把同一句念两遍）`),
  ];
  // missing / dups 是**结构化**版本（供定点修复轮生成"字段名 + 原句 + 次数"的清单；issues 保持原文案不变）。
  return {
    ok: issues.length === 0, issues,
    missing: missingLines.map((l) => ({ text: String(l?.text ?? "").trim(), speaker: String(l?.speaker ?? "").trim() })),
    dups: dupLines.map((x) => ({ text: x.text, count: x.count })),
  };
}

// 选图/正文共用的"用户给的图"材料（**只读事实**，见 userRefFacts.js）：用户参考图表 + 随轮上传的图片。
//   抽出来是为了让"只选图"（runRefsOnly）与主流程用**同一份 facts**、同一段文案——产物与日志一字不变。
async function attachUserImageFacts(jobId, built) {
  // 用户参考图：如实列出"用户给了哪些图（名字/类别/文件）"。
  // 程序**不**替 agent 配对、不匹配名字——本段该用哪张、有没有装束变化，由 agent 按内容判断（规则见提示词）。
  const userRefs = await listUserRefFacts(jobId).catch(() => ({ refs: [], missing: [] }));
  built.facts.push(userRefFactsText(userRefs.refs));
  // 多模态传图：用户上传的参考图作为视觉输入（唯一实现在 llm.js）
  const images = await listUploadedImages(jobId);
  if (images.length) built.facts.push(`【随本轮附上 ${images.length} 张用户上传的参考图（已作为视觉输入发给你；这里只列文件名供指认）】\n${images.map((p) => path.basename(p)).join("、")}`);
  return images;
}

// **选图师（可单跑）**（用户 2026-11-16）：只定稿"本段用哪几张参考图、按什么顺序编号"并解析成表里的真实文件；
//   不写提示词、不碰机位。为什么能单跑：白模/机位是**选完图之后**排镜头才用到的东西，而选图只吃
//   原文/三张表/用户给的图——所以白模在渲的十几分钟里可以先给后续段把图单定下来。
//   与主流程的关系：runEnrich 传 built（已算好的材料）+ writeRefs:false，保持原来"refs.json 与提示词同一次落盘"；
//   外部单独预取时 writeRefs 默认 true，把图单先写进 segments/<n>/refs.json。
//   失败语义与原来那段完全一致：agent 失败/解析失败都如实返回 ok:false（不代挑图、不编图）。
export async function runRefsOnly(jobId, segmentIndex, { settings = null, signal = null, round = 0, built = null, writeRefs = true } = {}) {
  let facts = built;
  if (!facts) {
    facts = await buildEnrichFacts(jobId, segmentIndex, settings);
    if (!facts.ok) {
      await logEvent(jobId, { type: "enrich", agent: REFS_ID, ok: false, segment: segmentIndex, error: facts.error });
      return { ok: false, tool: "call_agent", role: REFS_ID, segment: segmentIndex, error: facts.error, note: "材料不齐：程序不代挑图" };
    }
    await attachUserImageFacts(jobId, facts);
  }
  const images = await listUploadedImages(jobId);
  // 选图只需要材料（原文/三张表/用户图/转场是否出图），**不开工具循环**（产物是 JSON，由程序落盘）。
  const refsSystem = [await fs.readFile(REFS_PROMPT, "utf8"), agentSkillNotes(REFS_ID)].filter(Boolean).join("\n\n");
  const rOut = await askAgent(jobId, REFS_ID, {
    newFacts: facts.facts, system: refsSystem, settings, signal, round, images,
  });
  if (!rOut.ok) {
    const error = `选图子 agent 调用失败：${rOut.error}`;
    await logEvent(jobId, { type: "enrich", agent: REFS_ID, ok: false, segment: segmentIndex, error });
    return { ok: false, tool: "call_agent", role: REFS_ID, segment: segmentIndex, error, note: "选图未产出：程序不代挑图" };
  }
  let rParsed = null;
  try {
    rParsed = extractJson(rOut.data.text);
  } catch (error) {
    const message = `选图返回无法解析为 JSON：${error.message}`;
    await logEvent(jobId, { type: "enrich", agent: REFS_ID, ok: false, segment: segmentIndex, error: message });
    return { ok: false, tool: "call_agent", role: REFS_ID, segment: segmentIndex, error: message };
  }
  const refImages = Array.isArray(rParsed?.refImages) ? rParsed.refImages : [];
  const agentMissing = Array.isArray(rParsed?.missing) ? rParsed.missing : [];
  // 图单解析（结构）：名字走表→真实文件；编号顺序＝`<Picture N>`。解析失败如实报（不猜、不补）。
  const { resolved, issues, missing } = await resolveRefs(jobId, refImages, { segment: segmentIndex });
  if (issues.length) {
    await logEvent(jobId, { type: "enrich", agent: REFS_ID, segment: segmentIndex, phase: "refs-issues", issues });
  }
  let refsFile = "";
  if (writeRefs) {
    // 外部单跑会**先落盘**（主流程的落盘在最后一步，那里已有同一把锁）：段已被人确认就不许改写参考图。
    const lock = await assertSegmentWritable(jobId, segmentIndex, { what: "本段参考图" });
    if (!lock.ok) {
      await logEvent(jobId, { type: "enrich", agent: REFS_ID, phase: "segment-locked", segment: segmentIndex, error: lock.error });
      return { ok: false, tool: "call_agent", role: REFS_ID, segment: segmentIndex, error: lock.error, note: "段已人确认：程序拒绝改写参考图" };
    }
    // 走**写端唯一实现**（形状口径见 continuity.writeSegmentRefs → tables.canonicalRefsPayload）。
    refsFile = await writeSegmentRefs(jobId, segmentIndex, {
      scene: facts.seg?.scene,
      refs: resolved,
      missing: [...agentMissing, ...missing],
      notes: "",
      issues,
      continuity: facts.continuity || null,
    });
  }
  return { ok: true, tool: "call_agent", role: REFS_ID, segment: segmentIndex, refImages, resolved, issues, missing, agentMissing, refsFile };
}

export async function runEnrich(args = {}, ctx) {
  const startedAt = Date.now();
  const segmentIndex = parseSegIndex(args.segment ?? args.index);
  if (!isSegIndex(segmentIndex)) {
    const error = `段内细化需要 segment（段号，如 12 或 12-1）；实际 ${args.segment ?? args.index}`;
    await logEvent(ctx.jobId, { type: "enrich", ok: false, error });
    return { ok: false, tool: "call_agent", role: ENRICH_ID, error, note: "程序不代跑、不造结果" };
  }

  const built = await buildEnrichFacts(ctx.jobId, segmentIndex, ctx.settings);
  if (!built.ok) {
    await logEvent(ctx.jobId, { type: "enrich", ok: false, segment: segmentIndex, error: built.error, blocked: Boolean(built.blockedSegment) });
    return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, blockedSegment: built.blockedSegment, error: built.error, note: "程序不代跑、不造结果" };
  }
  // 【出场角色缺人 → 硬拦】（用户 2026-10-21：「第一段宗馨薇又没有了」）
  //   参考图/主体编号只按 segments.json 的 characters 生成；段表漏了人，细化写多少都补不回来。
  //   程序只报结构事实 + 可执行的修法（改哪一段哪个字段），**不替它判断该写谁**。
  if (Array.isArray(built.unlistedCharacters) && built.unlistedCharacters.length) {
    const listed = Array.isArray(built.seg?.characters) ? built.seg.characters.map((x) => String(x || "").trim()).filter(Boolean) : [];
    const next = [...listed, ...built.unlistedCharacters.filter((n) => !listed.includes(n))];
    const error = `第 ${segmentIndex} 段原文的舞台说明里点名了「${built.unlistedCharacters.join("、")}」，但 segments.json 的 characters 只有「${listed.join("、") || "（空）"}」——`
      + `参考图与 <Subject N> 都按 characters 生成，他/她会**真的不在画面里**。先用 patch_segment_field 补齐再重跑 enrich：`
      + `{"index":${segmentIndex},"set":{"characters":${JSON.stringify(next)}},"reason":"原文舞台说明点名"}`
      + `（该段已有成片时，patch_segment_field 会要求带 "confirmCost":true）。`;
    await logEvent(ctx.jobId, { type: "enrich", ok: false, segment: segmentIndex, error, note: "unlisted-characters" });
    return {
      ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex,
      unlistedCharacters: built.unlistedCharacters, error,
      note: "出场角色缺人：程序拒绝细化，不代改段表",
    };
  }

  // system（渐进式加载）：enrich 提示词 + **技能索引 + 硬条款**（技能/规范正文不再内联，enrich 按需 read_skill 自己读）+ 子 agent 工具协议。
  const system = [await fs.readFile(ENRICH_PROMPT, "utf8"), agentSkillNotes(ENRICH_ID), subAgentToolsDoc(ENRICH_ID)].filter(Boolean).join("\n\n");
  // 用户参考图（**只读事实**，见 userRefFacts.js）：如实列出"用户给了哪些图（名字/类别/文件）"。
  // 程序**不**替 agent 配对、不匹配名字——本段该用哪张、有没有装束变化，由你按内容判断（规则见提示词）。
  const images = await attachUserImageFacts(ctx.jobId, built);

  // ①-a **选图师**（独立会话；实现见 runRefsOnly）：先定稿本段图单（顺序即 `<Picture N>` 编号）。
  //   图单定稿后，正文只按编号写——挑图与写正文彻底分开（用户 2026-10-24 定）。
  //   writeRefs:false：refs.json 仍在**本函数末尾**与提示词同一次落盘（保持原来的落盘时机与失败语义）。
  const refsOut = await runRefsOnly(ctx.jobId, segmentIndex, {
    settings: ctx.settings, signal: ctx.signal, round: ctx.round, built, writeRefs: false,
  });
  if (!refsOut.ok) return refsOut;
  // ② 图单解析（结构）已在 runRefsOnly 内完成：名字走表→真实文件；编号顺序＝`<Picture N>`。
  const { resolved, issues: refIssues, missing: refMissing, agentMissing: refsAgentMissing } = refsOut;
  // ②-b **保留程序自己追加的参考图**（2026-12-04 用户实障：第 1 段白膜位置参考图又没了）：
  //   选图师只认四张表/用户图；**位置关系图、开场锚、分镜图是程序产物**，不在它的清单里。
  //   以前每次 enrich 重跑都用选图师清单覆盖 refs.json → 这些图被删掉，提示词里也就没有对应的 <Picture N>。
  //   这里在交给写手之前，按固定顺序把它们补回清单**末尾**（不动选图师的编号），落盘时自然一起写回。
  {
    const relOf = (file) => `segments/${segmentIndex}/${file}`;
    const norm = (rel) => String(rel || "").trim().replace(/\\/g, "/");
    const onDisk = (rel) => fs.access(stateFile(ctx.jobId, rel)).then(() => true).catch(() => false);
    const have = new Set(resolved.map((r) => norm(r?.file)).filter(Boolean));
    const programRefs = [];
    const pushProgram = (rel, name, usage) => {
      const file = norm(rel);
      if (!file || have.has(file)) return;
      have.add(file);
      programRefs.push({ type: "file", name, file, usage });
    };
    // ① 人物位置关系图（白膜位置参考图）：文件在就必须进清单。
    const mapRel = relOf("position-map.png");
    if (await onDisk(mapRel)) {
      pushProgram(mapRel, "人物位置关系图", "人物在场景中的位置与朝向（程序按本段走位渲的一帧白模图；只取位置关系，不取画风）");
    }
    // ② 开场锚 / 分镜图（mediaEdit 出图后追加；命名口径 frame.png / storyboard.png / storyboard-<k>.png）。
    if (await onDisk(relOf("frame.png"))) {
      pushProgram(relOf("frame.png"), "初始帧", "本段开场构图与起始动作（程序生成的开场锚）");
    }
    if (await onDisk(relOf("storyboard.png"))) {
      pushProgram(relOf("storyboard.png"), "分镜图", "本段分镜视角参考（程序生成）");
    }
    for (let k = 1; k <= 20; k += 1) {
      const rel = relOf(`storyboard-${k}.png`);
      if (await onDisk(rel)) pushProgram(rel, `分镜图${k}`, `本段分镜第 ${k} 张视角（程序生成）`);
    }
    // ③ 旧 refs.json 里其它**段目录内**的程序文件也保留（用户图/表图仍由选图师重新决定，不在这里兜底）。
    const prev = await readState(ctx.jobId, segmentRel(segmentIndex, SEG.refs)).catch(() => ({ ok: false }));
    const prevRefs = prev.ok && Array.isArray(prev.data?.refs) ? prev.data.refs : [];
    for (const r of prevRefs) {
      const file = norm(r?.file);
      if (!file.startsWith(`segments/${segmentIndex}/`)) continue;
      if (!(await onDisk(file))) continue;
      pushProgram(file, String(r?.name || file), String(r?.usage || "程序产物参考图"));
    }
    if (programRefs.length) {
      resolved.push(...programRefs);
      await logEvent(ctx.jobId, {
        type: "enrich", phase: "program-refs-preserved", segment: segmentIndex,
        files: programRefs.map((r) => r.file),
        note: "选图师清单之外的程序产物参考图（位置关系图/开场锚/分镜图）已补回清单末尾，避免 enrich 重跑把它们删掉",
      }).catch(() => {});
    }
  }
  // ③ 把**定稿图单**交给分镜写手：行号就是 `<Picture N>`，正文逐字照它编号。
  built.facts.push([
    "【本段参考图（已定稿；**行号＝<Picture N>**，正文逐字照此编号，不许增删/改序）】",
    resolved.length
      ? resolved.map((r, i) => `<Picture ${i + 1}>｜${r.type}｜${r.name}｜${r.usage}`).join("\n")
      : "（本段没有解析出任何参考图——正文按原文写，并在 missing 里如实报缺）",
  ].join("\n"));
  // ───────── 产出（含**最多 1 轮定点修复**）─────────
  //   自检不过 → 把结构化违规清单（字段名 + 原句 + 次数 + 改法）发回**同一会话**（同一个 ENRICH_ID），
  //   只让它改被点到的字段；修复轮返回后再解析、再跑同一套自检。仍不过 → 如实返回（错误里带最后一次清单）。
  //   现有兜底（dialogue-deduped / positions-clamped）仍留在自检之后，作为最后一道。
  let lastRaw = "";
  const produce = async (repairFacts) => {
    const o = await askAgent(ctx.jobId, ENRICH_ID, {
      newFacts: repairFacts ? [repairFacts] : built.facts,
      system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images,
      toolRunner: subAgentToolRunner(ctx, ENRICH_ID),
      toolRoundsMax: resolveSubAgentToolRounds(ctx.settings?.agent),
    });
    if (!o.ok) return { ok: false, error: `enrich 子 agent 调用失败：${o.error}` };
    lastRaw = String(o.data.text);
    try {
      return { ok: true, parsed: extractJson(o.data.text) };
    } catch (error) {
      return { ok: false, error: `enrich 返回无法解析为 JSON：${error.message}` };
    }
  };

  const rolesRes = await readState(ctx.jobId, "roles.json");
  const voiceOnlyNames = (rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [])
    .filter((c) => c?.voiceOnly === true).map((c) => String(c?.name || "").trim()).filter(Boolean);
  // 本段说话人（台词归属表；读不到＝null，音频绑定检查如实跳过）
  const segDialogue = await segmentDialogueLines(ctx.jobId, segmentIndex);
  const segSpeakers = segDialogue ? new Set(segDialogue.map((l) => l.speaker).filter(Boolean)) : null;

  // 【落盘前结构自检】（审计 P1-6/P1-7）：分镜重复 / 无实体角色画内出声 / 台词整句丢——三类**结构**错误
  // 在写文件前拦下（一旦落盘就会一路走到出片）。判据全是结构，内容好坏仍归 agent 与 qc。
  // 返回值里 issues 是给人看的字符串（文案不变），structured 是"字段名 + 原句 + 次数 + 改法"的机器清单。
  let coverageSkipLogged = false;
  const evaluate = async (candidate) => {
    const composedCandidate = composePrompt(candidate);
    const promptIssuesCandidate = composedCandidate.issues;
    if (!composedCandidate.text.trim()) {
      return {
        ok: false, empty: true, composed: composedCandidate, promptIssues: promptIssuesCandidate,
        issues: promptIssuesCandidate.map((i) => i.error), structured: [],
        coverage: { ok: false, issues: [], missing: [], dups: [] },
      };
    }
    const sections = candidate?.sections && typeof candidate.sections === "object" ? candidate.sections : null;
    const detailed = String(sections?.detailed_description || "");
    const subjectDefs = String(sections?.subject_definitions || "");
    const coverage = await checkDialogueCoverage(ctx.jobId, segmentIndex, composedCandidate.text);
    if (coverage.skipped && !coverageSkipLogged) {
      coverageSkipLogged = true;
      await logEvent(ctx.jobId, { type: "enrich", phase: "self-check-skip", segment: segmentIndex, note: coverage.skipped });
    }
    const shotIssues = checkShotNumbering(detailed).issues;
    const voiceIssues = checkVoiceOnlyUtterances(detailed, voiceOnlyNames, subjectDefs).issues;
    // 角色外观锚点（面具/服装识别特征）与"已确认音频↔角色"的绑定：两条都是**用户已声明的结构事实**，
    // 缺了就等于把识别信息丢掉（实测：面具消失、两个女角色互换、观澜用别人的音色）。
    const anchorCheck = checkCharacterAnchors(subjectDefs, detailed, built.roleTable);
    const audioCheck = segSpeakers
      ? checkAudioBindings(subjectDefs, built.audioBindings, segSpeakers, built.audioRefFiles)
      : { issues: [], structured: [] };
    const issues = [...shotIssues, ...voiceIssues, ...anchorCheck.issues, ...audioCheck.issues, ...coverage.issues];
    const structured = [
      ...shotIssues.map((detail) => ({
        kind: "shot-numbering", field: "detailed_description", detail,
        fix: "改成从 [Shot 1] 起、每个镜号只出现一次的连续编号（一组镜头即可）",
      })),
      ...voiceIssues.map((detail) => ({
        kind: "voice-only", field: "detailed_description", detail,
        fix: "给该 says 声明行补画外音标记（画外音/OS/VO/内心/脑内）——它不能以画内口型出声",
      })),
      ...anchorCheck.structured,
      ...audioCheck.structured,
      ...(coverage.missing || []).map((l) => ({ kind: "dialogue-missing", field: "detailed_description", text: l.text, speaker: l.speaker })),
      ...collectEchoFieldIssues(sections, coverage.dups || []),
    ];
    return { ok: issues.length === 0, empty: false, composed: composedCandidate, promptIssues: promptIssuesCandidate, coverage, issues, structured };
  };

  const repaired = await runWithRepair({
    produce, evaluate,
    onRepair: async ({ structured, issues }) => {
      await logEvent(ctx.jobId, {
        type: "enrich", phase: "repair-request", segment: segmentIndex,
        violations: structured.length, issues,
        note: "自检未通过：把结构化违规清单发回同一会话，只改被点到的字段（最多 1 轮）",
      });
    },
  });
  if (repaired.stage === "produce" && !repaired.parsed) {
    await logEvent(ctx.jobId, { type: "enrich", ok: false, segment: segmentIndex, error: repaired.error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: repaired.error, note: "子 agent 未产出结果；程序不代跑、不造结果" };
  }

  let parsed = repaired.parsed;
  let evaluated = repaired.result;
  if (evaluated.empty) {
    const message = `enrich 没有产出可用的 H3 六段正文（${(evaluated.issues || []).join("；")}）`;
    await logEvent(ctx.jobId, { type: "enrich", ok: false, segment: segmentIndex, error: message, raw: lastRaw.slice(0, 300) });
    return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: message, note: "程序不代跑：没有产物就不写文件" };
  }

  // 【台词只写一次·落盘前兜底】（用户 2026-11-18 实障 job-a67671 第 8 段；**最后一道**）：
  //   summary / retention_analysis / overall_soundscape 逐字复述了台词 → 提示词里同一句出现两次。
  //   定点修复轮之后仍留下的复述，这里只删这三个区块里的（`<d>` 一字不动），并记账；删完仍不通过就照旧报错。
  if (parsed?.sections && typeof parsed.sections === "object") {
    const lines = await segmentDialogueLines(ctx.jobId, segmentIndex);
    const dedupe = stripEchoedDialogue(
      parsed.sections,
      (lines || []).map((l) => l.text),
      { keepIn: String(parsed.sections.detailed_description || "") },
    );
    if (dedupe.removed.length) {
      parsed.sections = dedupe.sections;
      await logEvent(ctx.jobId, {
        type: "enrich", phase: "dialogue-deduped", segment: segmentIndex,
        removedCount: dedupe.removed.reduce((n, r) => n + Number(r.count || 0), 0),
        lines: [...new Set(dedupe.removed.map((r) => r.text))],
        details: dedupe.removed,
        note: "summary / retention_analysis / overall_soundscape 里逐字复述的台词已在落盘前删除（同一句只留在它所属那一镜的 <d> 里）",
      });
      evaluated = await evaluate(parsed);
    }
  }

  const composed = evaluated.composed;
  // **程序产物参考图必须被正文绑定**（2026-12-04 实障：第 1 段白膜位置参考图被 enrich 重跑覆盖、提示词也没引用）：
  //   位置关系图/开场锚/分镜图是选图师清单之外的程序产物；写手漏写 <Picture N> 时，这里只在 retention_analysis
  //   末尾补一行图片绑定（不写剧情内容），保证这张图真的被送进视频模型。
  {
    const bound = bindProgramRefsInPrompt(composed.text, resolved);
    if (bound.added.length) {
      composed.text = bound.text;
      await logEvent(ctx.jobId, {
        type: "enrich", phase: "program-refs-bound", segment: segmentIndex,
        files: bound.added.map((a) => a.file),
        note: "提示词缺少程序产物参考图（位置关系图/开场锚/分镜图）的 <Picture N> 绑定 → 已在 retention_analysis 末尾补行",
      }).catch(() => {});
    }
  }
  const promptIssues = evaluated.promptIssues;
  if (!evaluated.ok) {
    const selfIssues = evaluated.issues || [];
    const blocked = (evaluated.coverage?.issues || []).length ? segmentIndex : undefined;
    await logEvent(ctx.jobId, { type: "enrich", phase: "self-check-fail", segment: segmentIndex, issues: selfIssues, repairs: repaired.repairs });
    if (repaired.repairs > 0) {
      await logEvent(ctx.jobId, { type: "enrich", phase: "repair-fail", segment: segmentIndex, repairs: repaired.repairs, issues: selfIssues });
    }
    return {
      ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex,
      blockedSegment: blocked,
      error: `结构自检未通过：${selfIssues.join("；")}${(evaluated.coverage?.issues || []).length ? "（台词覆盖不过时：若 acting.md 里也缺这些台词，先 enrich:acting 重做表演，再 enrich）" : ""}`,
      note: "结构不对就不落盘（重出本段细化）；程序不代改内容",
    };
  }
  if (repaired.repairs > 0) {
    await logEvent(ctx.jobId, {
      type: "enrich", phase: "repair-ok", segment: segmentIndex,
      issues: repaired.initialIssues.length, repairs: repaired.repairs,
      note: "定点修复轮通过：只改了被点到的字段",
    });
  }

  // 【本段角色白名单·落盘前硬校验】（2026-10-19 事故 job-ed4254）：subject_definitions 里定义了角色，
  //   但正文（detailed_description）从头到尾没用过这个 `<Subject N>` → 该角色本段没出场，整份拒绝落盘、重出。
  //   判据只做结构匹配：主体定义的名字按角色表 name/aliases 匹配；正文里找 `<Subject N>`（台词行也算使用）。
  {
    const text = String(composed.text || "");
    const rolesRes = await readState(ctx.jobId, "roles.json");
    const allRoles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
    const segCharacters = Array.isArray(built?.seg?.characters)
      ? built.seg.characters.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    const defLines = text.split("\n").map((l) => l.trim()).filter((l) => /^<Subject \d+>是/.test(l));
    const bodyStart = text.indexOf("detailed_description：");
    const bodyEnd = text.indexOf("overall_soundscape：");
    const body = bodyStart >= 0 ? text.slice(bodyStart, bodyEnd > bodyStart ? bodyEnd : undefined) : text;
    const unused = new Set();
    for (const line of defLines) {
      const m = line.match(/^<Subject (\d+)>是(.+?)(?:（|，|,|。|$)/);
      if (!m) continue;
      const idx = Number(m[1]);
      const defName = String(m[2] || "").trim();
      if (!defName || /^(本段|.*运镜预演|.*起始帧|.*局部参考)/.test(defName)) continue;
      const hit = allRoles.find((r) => roleAliasesOf(r).some((n) => defName === n || defName.startsWith(n)));
      if (!hit) continue; // 场景 / 道具 / 其他主体，不在此校验
      if (!body.includes(`<Subject ${idx}>`)) unused.add(String(hit.name || "").trim());
    }
    if (unused.size) {
      const message = `subject_definitions 里定义了本段没出场的角色：${[...unused].join("、")}——正文从头到尾没有用过它们。只保留本段正文真正写到或说话的角色，删掉其余主体定义与对应参考图后重写。`;
      await logEvent(ctx.jobId, { type: "enrich", phase: "role-scope-fail", segment: segmentIndex, unused: [...unused], segCharacters, message });
      return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: message, note: "角色范围不符：程序拒绝落盘，不代改内容" };
    }
  }

  // 图单已经在①-a 由选图师定稿并解析过（resolved/refIssues/refMissing 在上文）；
  //   这里只收正文步自己报的缺料，合并成一份。
  const agentMissing = [...refsAgentMissing, ...(Array.isArray(parsed?.missing) ? parsed.missing : [])];
  const issues = [...promptIssues, ...refIssues];
  const missing = [...agentMissing, ...refMissing];
  const structure = { ok: issues.length === 0, issues, count: resolved.length };

  // 【辅助环境图·硬校验】（2026-10-21 用户点名；2026-10-22 收紧口径）：
  //   场景表里 `image.extraFiles` 声明的**周围环境图**（全景/侧面）必须进 refs——侧面/反打镜头没有环境依据会瞎编。
  //   但**不许为它另起一个同名环境主体**（用户 2026-10-22 报障：`<Subject 2>是十七号楼门口` 让成片背景变成门后的院子）。
  //   结构判据：① 文件已引用；② 该图的 `<Picture N>` 出现在**场景那一个主体行**里；③ 同一场景名只允许一个主体行。
  {
    const scenesRes = await readState(ctx.jobId, "scenes.json").catch(() => ({ ok: false }));
    const entry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
      ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === String(built.seg.scene).trim()) : null;
    const extras = (Array.isArray(entry?.image?.extraFiles) ? entry.image.extraFiles : [])
      .map((x) => String(x?.file || "").trim()).filter(Boolean);
    {
      const have = new Set(resolved.map((r) => String(r.file || "").trim()));
      const missingExtras = [];
      for (const rel of extras) {
        const st = await fs.stat(stateFile(ctx.jobId, rel)).catch(() => null);
        if (!st?.isFile()) continue;          // 文件本身不在 → 不要求引用（交给 missing/人工补图）
        if (!have.has(rel)) missingExtras.push(rel);
      }
      if (missingExtras.length) {
        const message = `场景「${built.seg.scene}」的辅助环境图没有进 refImages：${missingExtras.join("、")}——它是周围环境（全景/侧面）依据，出片时侧面/反打镜头要靠它，**必须**作为参考图排在场景主图之后、角色之前；重写后再交。`;
        await logEvent(ctx.jobId, { type: "enrich", phase: "scene-extra-missing", segment: segmentIndex, missing: missingExtras, message });
        return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: message, note: "辅助环境图缺引用：程序拒绝落盘，不代改内容" };
      }
      // ②③ 主体行口径（结构，**与 extraFiles 在不在无关**——用户自己多给一张同场景图时同样适用）：
      //   同一场景名只允许一个 `<Subject N>是…` 行；辅助环境图（或任何 type:"file" 的同场景补充图）
      //   必须写进场景那一行，不许另起主体。
      const defLines = String(composed.text || "").split("\n").map((l) => l.trim()).filter((l) => /^<Subject \d+>是/.test(l));
      const sceneName = String(built.seg.scene || "").trim();
      const sceneLines = defLines.filter((l) => {
        const m = l.match(/^<Subject \d+>是(.+?)(?:（|，|,|。|$)/);
        return m && String(m[1]).trim() === sceneName;
      });
      const picOf = new Map(resolved.map((r, i) => [String(r.file || "").trim(), i + 1]));
      const wantedPics = extras.map((f) => picOf.get(f)).filter((n) => Number.isInteger(n));
      const problems = [];
      if (sceneLines.length > 1) {
        problems.push(`同名场景「${sceneName}」被写成了 ${sceneLines.length} 个 \`<Subject N>\` 主体行——一个地点只能有一个环境主体；同场景的补充图要写进同一行：\`参考 <Picture 主图> 与 <Picture 补充图>（同一地点的<usage>，不是另一处场景、不作为本段背景）\``);
      }
      for (const n of wantedPics) {
        const holder = defLines.find((l) => l.includes(`<Picture ${n}>`));
        if (holder && !sceneLines.includes(holder)) {
          problems.push(`辅助环境图 \`<Picture ${n}>\` 被写在了另一个主体行「${holder.slice(0, 40)}…」里——它必须写进场景「${sceneName}」那一行，不许另起主体（另起会让模型把它当成另一处地点/背景）`);
        }
      }
      if (problems.length) {
        const message = `辅助环境图的写法不合口径：${problems.join("；")}。`;
        await logEvent(ctx.jobId, { type: "enrich", phase: "scene-extra-subject-fail", segment: segmentIndex, problems, message });
        return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: message, note: "辅助环境图主体写法不符：程序拒绝落盘，不代改内容" };
      }
    }
  }

  // 【导演锁定·落盘前硬校验】（用户 2026-10-18 定）：用户已拍板的修改是硬锚点——
  //   产物里只要还出现被禁的旧内容（例：已改掉的「矮凳」），这一份就**不许落盘**，
  //   不靠模型自觉，也不让它把旧内容重新写回提示词/参考图清单。
  const lockHits = await checkLockedTexts(ctx.jobId, segmentIndex, [
    { where: "提示词", text: composed.text },
    { where: "参考图清单", text: `${JSON.stringify(resolved)}\n${JSON.stringify(missing)}\n${JSON.stringify(issues)}` },
  ]).catch(() => []);
  if (lockHits.length) {
    const message = `违反导演锁定：${lockHits.map((h) => `${h.where}里仍有「${h.term}」`).join("；")}。这是用户已拍板改掉的内容，**不许写回**；按锁定值重写后再交。`
      + "（若材料原文里就是这么写的，不要自己另编——交总控用 rewrite_story 改剧本源头。）";
    await logEvent(ctx.jobId, { type: "enrich", phase: "director-lock-fail", segment: segmentIndex, hits: lockHits, message });
    return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: message, note: "导演锁定命中：程序拒绝落盘，不代改内容" };
  }

  // 【落盘前段号护栏】产物必须属于**它生成时的那一段**（2026-10-09 定，必修 #2/#4）。
  // 为什么：job-d10743 段1 的提示词里躺着**段5/6 的台词**（13 行 / 去标点 340 字），
  //   一路走到出片（段1 的正片就是拿它出的）；而段1 的编号历史上从没变过（四次重组的 fromTo 都是 1→1），
  //   说明问题不在"编号位移"，而在**此前没有任何一道校验**——写盘只看调用参数，内容是谁的没人问。
  // 判据**只看结构**（段身份 segId + 句子区间，来自 segments.json）：生成时的身份/区间 ≠ 此刻同一段的
  //   → 这一份产物是按**旧段/别段**写的 → **拒绝落盘**并如实报（不静默覆盖、不假装成功）。
  // 护栏唯一实现在 lib/segmentIdentity.js（与 qc/media/视频同口径）。
  {
    const guard = await guardSegmentWrite({ jobId: ctx.jobId, index: segmentIndex, expected: built.seg, logType: "enrich" });
    if (!guard.ok) {
      return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: guard.error, note: "程序不代跑：段身份/区间对不上就不落地（避免把别段内容挂到本段）" };
    }
  }
  // 【段确认锁】人已通过本段的准备/成片确认卡 → 提示词/参考图**不许再被 agent 覆盖**。
  //   解锁靠用户点「要求改」（卡状态变 revise）。事故 job-38d55b：通过后总控把 prompt 重写了一遍。
  {
    const lock = await assertSegmentWritable(ctx.jobId, segmentIndex, { what: "本段提示词/参考图" });
    if (!lock.ok) {
      await logEvent(ctx.jobId, { type: "enrich", phase: "segment-locked", segment: segmentIndex, gate: lock.state?.gate?.gateId || "", error: lock.error });
      return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: lock.error, note: "段已人确认：程序拒绝落盘（要改请先点『要求改』）" };
    }
  }

  // 【台词归属·硬校验】（用户 2026-10-26 实障）：本段提示词只能写**本段**的台词（归属见 dialogue.json）；
  //   把别的段的台词写进来 → 两段念同一句，而总控被确认锁挡着改不动，只能停下来问人。
  {
    const scope = await assertDialogueScope(ctx.jobId, segmentIndex, composed.text);
    if (!scope.ok) {
      await logEvent(ctx.jobId, { type: "enrich", phase: "dialogue-scope-fail", segment: segmentIndex, issues: scope.issues, error: scope.error });
      return { ok: false, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex, error: scope.error, note: "台词越界：程序拒绝落盘，不代改内容" };
    }
  }

  const relPrompt = segmentRel(segmentIndex, SEG.prompt);
  await fs.mkdir(segmentDir(ctx.jobId, segmentIndex), { recursive: true });
  // 改写前留一份旧文本：只有**内容真的变了**才算"质检意见已被采纳"（原样重出不能把它标成已处理）。
  const prevPromptText = await fs.readFile(stateFile(ctx.jobId, relPrompt), "utf8").catch(() => "");
  const nextPromptText = `${composed.text.trim()}\n`;
  await fs.writeFile(stateFile(ctx.jobId, relPrompt), nextPromptText, "utf8");
  if (prevPromptText !== nextPromptText) {
    // 提示词真的被改写 → 把这份质检意见标成已消费（原样重出则保留，继续喂下一轮）。
    const rrNow = await readState(ctx.jobId, segmentRel(segmentIndex, "rerender.json")).catch(() => ({ ok: false }));
    const rrDocNow = rrNow.ok && rrNow.data && typeof rrNow.data === "object" ? rrNow.data : null;
    if (rrDocNow && rrDocNow.needed === true && !rrDocNow.consumedAt) {
      await writeState(ctx.jobId, segmentRel(segmentIndex, "rerender.json"), {
        ...rrDocNow, consumedAt: new Date().toISOString(), consumedBy: "enrich",
      }).catch(() => {});
    }
  }
  // 重做成功 → 清掉失效标记与 stale（否则状态永远停在"失效"，下次又被拦、再空转一轮）
  await fs.rm(stateFile(ctx.jobId, `segments/${segmentIndex}/_invalid.json`), { force: true }).catch(() => {});
  await updateState(ctx.jobId, "segments.json", (data) => ({
    ...data,
    segments: (Array.isArray(data?.segments) ? data.segments : []).map((s) => (Number(s?.index) === segmentIndex ? { ...s, stale: false } : s)),
  })).catch(() => {});
  // refs.json 走**写端唯一实现**（形状口径见 continuity.writeSegmentRefs → tables.canonicalRefsPayload）。
  const relRefs = await writeSegmentRefs(ctx.jobId, segmentIndex, {
    scene: built.seg.scene,
    refs: resolved,
    missing,
    notes: String(parsed?.notes || ""),
    issues,
    continuity: built.continuity || null,
  });

  // 本段**开场锚**的方案（可选，**初始帧 `frame` 与 分镜图 `storyboards` 二选一**）：形状与取舍见 buildAnchorPlans。
  let relFrame = "";
  let relStoryboard = "";
  const anchor = buildAnchorPlans(parsed);
  // 位置契约：分镜（storyboards）引用的 cam/slot id 必须在**本段场景**的契约里存在（结构自检，只报不改）。
  const posRegistry = await getSceneRegistry(ctx.jobId, built.seg.scene).catch(() => null);
  const posCheck = checkPositionRefs(anchor.storyboard?.storyboards || [], posRegistry);
  if (!posCheck.ok) {
    issues.push(...posCheck.issues);
    await logEvent(ctx.jobId, {
      type: "enrich", phase: "position-ref-check", segment: segmentIndex, issues: posCheck.issues,
      note: "分镜引用的 cam/slot id 与位置契约对不上：只如实报（程序不替 agent 改 id、不挑图）",
    });
  }
  // 【不产 frame / storyboard 由**模型（enrich agent）自己决定**】（用户 2026-10-14 明确）：
  //   程序**不许**替它判断"该不该给开场锚"——用户要能跟模型对话（"你不用合成，你缺女主那张图"），
  //   程序一拦，对话就落不了地、导演（总控）也改不动。这里只按 agent 的产物落盘。
  for (const kind of ["frame", "storyboard"]) {
    const rel = `segments/${segmentIndex}/${kind}.json`;
    const body = kind === "frame" ? anchor.frame : anchor.storyboard;
    if (body) {
      await fs.writeFile(stateFile(ctx.jobId, rel), `${JSON.stringify({ segment: segmentIndex, ...body }, null, 2)}\n`, "utf8");
      if (kind === "frame") relFrame = rel; else relStoryboard = rel;
    } else {
      await fs.rm(stateFile(ctx.jobId, rel), { force: true }).catch(() => {});
    }
  }
  if (anchor.dropped.length) {
    await logEvent(ctx.jobId, {
      type: "enrich", phase: "frame-plan-conflict", segment: segmentIndex,
      kept: anchor.storyboard ? "storyboard" : "frame", dropped: anchor.dropped,
      note: "初始帧与分镜图**二选一**（角色相同：都相当于本段开场锚）：程序只保留一个，另一份已清掉",
    });
  }
  // 开场锚的参考图清单**没有底图** → 如实报（程序**不替 agent 挑图、不重排**：那是内容判断，且重排会让 prompt 的 <Picture N> 错位）。
  if (anchor.refIssues?.length) {
    await logEvent(ctx.jobId, {
      type: "enrich", phase: "anchor-ref-no-base", segment: segmentIndex, count: anchor.refIssues.length, issues: anchor.refIssues,
      note: "本段开场锚的参考图清单里**没有底图类引用**：程序只如实报（挑哪张、排第几是 agent 的判断；程序不代挑、不改顺序）",
    });
  }

  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "enrich", phase: "done", segment: segmentIndex, round: ctx.round || 0,
    promptFile: relPrompt, refsFile: relRefs, frameFile: relFrame, storyboardFile: relStoryboard, promptChars: composed.text.trim().length, sectionsFrom: composed.from,
    refCount: resolved.length, missingCount: missing.length, structureOk: structure.ok, issues, missing,
    continuity: built.continuity || null, elapsedMs,
  });

  const promptNote = structure.ok ? "" : `；结构提示 ${issues.length} 条（不拦截）`;
  const missingNote = missing.length ? `；missing ${missing.length} 条（已回给总控裁决）` : "";
  const continuityNote = "";
  const summary = `${relPrompt} 已写入：参考图 ${resolved.length} 张${missingNote}${continuityNote}${promptNote}`;
  return {
    ok: true, tool: "call_agent", role: ENRICH_ID, segment: segmentIndex,
    output: relPrompt, refsFile: relRefs, frameFile: relFrame, storyboardFile: relStoryboard, refCount: resolved.length, missing, missingCount: missing.length,
    structure, issues, summary, startedAt, elapsedMs, continuity: built.continuity || null,
  };
}
