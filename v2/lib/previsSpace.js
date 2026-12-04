// 3D 预演的**内容步**（用户 2026-10-14 定"3D 运镜这条路继续走"）：
//   把"这个场景的空间 + 谁站哪 + 机位在哪一侧"从**模型凭想象**，变成一份**结构化契约**（白模规格 + 位置注册表）。
//
// 分工（沿用铁律）：
//   · **agent（本文件）＝内容判断**：这个场景长什么样、几个人物站在哪、哪几个机位能拍到本场景要演的东西。
//   · **程序＝搬运 + 结构校验 + 落盘**：只校验形状（坐标是三元组、id 唯一…），**不替它摆位、不替它编空间**。
//   · 产物两份（都落盘，供下游 + 供人确认）：
//       ① `scene3d/<场景>/space.json`：白模规格（boxes：位置/尺寸/颜色）——给 Blender 渲染用；
//       ② 位置注册表 `positions.json`（cameras/slots）——**同一份位置契约**（见 positions.js，不新造第二套）。
//   · 白模图出完后走闸门给人确认"谁站哪、机位在哪一侧对不对"（用户 2026-10-10 定）。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { readState, readTextState, writeState } from "./state.js";
import { PROMPTS_DIR, DATA_DIR, V2_ROOT, safeName, stateFile, parseSegIndex, isSegIndex } from "./paths.js";
// 只重渲也起 Blender：走同一道本机闸门，和预演视频/白模渲染串行（用户 2026-11-12）。
import { withBlenderSlot } from "./localGpu.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
// 截断补救（少一个 `}`/`]` 这类**模型确实常犯、且可以机械修**的错）：能补就补，不为了一个括号重跑 4–5 分钟。
import { repairTruncatedJson } from "./extractJson.js";
// 容错归一：字段别名/类型错误由程序修，不计入"模型能力"判定（2026-11-02）。
import { normalizeSpec } from "./specNormalize.js";
import { logEvent } from "./log.js";
import { saveSceneRegistry, getSceneRegistry, registrySummary } from "./positions.js";
import { applyJsonOps } from "./jsonOps.js";
import { segmentAnchorFacts } from "./materials.js";
import { agentSkillNotes } from "./skills.js";
import { listAssets, listPeople, listAllPoses } from "./previs/blenderLocal.js";
// 机位遮挡预检（渲染前，纯盒子射线）：见 previsFrustum.js 末尾（2026-11-03）。
import { cameraOcclusionWarnings } from "./previsFrustum.js";
// 问题台账：姿势被重排改掉时自动记一条（用户 2026-11-09：躺姿被改成蹲姿、程序静默接受）。
import { logIssue } from "./issues.js";
import { listUserRefFacts } from "./userRefFacts.js";

export const PREVIS_SPACE_AGENT = "previs:space";
// 「两步走」的**第一步**（用户 2026-10-16 定）：先单独让模型**看图、把看见的写成清单落盘**，
//   第二步再**照它自己写的这份清单**逐条重建白模体量。
// 为什么非要拆成两步、且清单要**落盘**：只把"先列东西再决定怎么建"写进同一段提示词里，模型只是"在脑子里过一遍"，
//   并不会真的逐条落地——实测（场景「老桥断桥洞下」）20 个体量全是普通盒子/圆柱、配方一个没用；
//   另一场（「旧居民楼院子」）图上显眼的木托盘/三轮车早期全漏。清单物化成盘上的 `inventory.json` 后，
//   第二步有"名单"可对、第三步程序能**拿清单对账**，漏建就藏不住了。
export const PREVIS_INVENTORY_AGENT = "previs:inventory";
const PREVIS_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.space.txt");
// **机位 + 站位合成一步**（用户 2026-10-27：「系统太复杂了，能合的步骤合掉」）：
//   两者都只读 space.json 的 boxes、都写进同一份位置注册表，而且互不依赖（机位不用围站位摆，站位也不用迁就机位）；
//   原来分两个 agent 各问一次，只是把它们各自问了一遍同一份材料。合成一次调用、一次落盘。
export const PREVIS_PLACEMENT_AGENT = "previs:placement";
const PREVIS_PLACEMENT_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.placement.txt");
// **本轮看图自检合成一步**（同一理由）：体量/机位/站位三个方向看的是**同一批渲染图 + 同一张参考图**，
//   原来三个 agent 各看一遍、还各自触发一次「复核后重渲」。现在一次核完，只重渲一次。
export const PREVIS_REVIEW_AGENT = "previs:review";
const PREVIS_REVIEW_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.review.txt");
// **体量再拆一步「布局」**（用户 2026-10-25 定：以"空间里有什么 / 位置在哪 / 多大什么颜色"三个单独的拆分项为准）：
//   ① 有什么＝previs:inventory（已有，看图列清单）
//   ② 位置在哪＝previs:space.layout（本文件新增：只出 center/rotZ，不出 size/color）
//   ③ 多大什么颜色＝previs:space（只填 size/color/preset/asset，位置逐字沿用布局）
//   为什么这么拆：一个 agent 同时管"摆哪 + 多大 + 什么颜色"时，改颜色/补漏会把已经摆对的位置一起改掉
//   （实测：粗排两侧货架各一排，补漏变成从两边向中间延伸、还多砌一面墙）。
export const PREVIS_SPACE_LAYOUT_AGENT = "previs:space.layout";
const PREVIS_SPACE_LAYOUT_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.space.layout.txt");
// **朝向轮专用提示词**（用户 2026-10-23 定）：单独一轮只修朝向，别的轮次不碰这个问题。
const PREVIS_ORIENT_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.orient.txt");
const PREVIS_INVENTORY_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.inventory.txt");

function num3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
}

// 两个名字的**最长公共子串长度**（对账用的"宽松对应"判据，见 reconcileInventory）。
// 为什么用"最长公共子串 ≥ 2"这条**宽松**规则，而不是"逐字相同"：清单名与盒子名不会（也不该）逐字一样——
//   实测：清单「电动三轮货车」↔ 盒子「电动三轮车-车身」的公共子串"电动三轮车"≥2，**应该算对上**；
//   苛刻匹配会把"其实建了"的项误报成漏建。代价是极小概率把"三轮车"配到"车位"这类巧合上——
//   对账只是**给人看的提示**，宁可多提示、也别静默漏掉（宽松配上的还会单独进 `unmatched` 供复核）。
function longestCommonSubstringLen(a, b) {
  const A = [...String(a || "")];
  const B = [...String(b || "")];
  if (!A.length || !B.length) return 0;
  let best = 0;
  let prev = new Array(B.length + 1).fill(0);
  for (let i = 1; i <= A.length; i += 1) {
    const cur = new Array(B.length + 1).fill(0);
    for (let j = 1; j <= B.length; j += 1) {
      if (A[i - 1] === B[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j]; }
    }
    prev = cur;
  }
  return best;
}

// 用户给该场景参考图写的备注（硬事实；程序只搬运）。例：「停尸床 3列×3层=9 张」。
//   为什么要：模型按图数会数错（3×3 数成 11），备注是唯一确定性的口径——用户 2026-10-23。
async function sceneUserNote(jobId, scene) {
  try {
    const { refs } = await listUserRefFacts(jobId);
    const name = String(scene || "").trim();
    if (!name) return "";
    const hits = (refs || []).filter((r) => {
      const n = String(r.name || "").trim();
      const kind = String(r.kind || "").trim();
      return String(r.note || "").trim() && kind === "scene" && (n.includes(name) || name.includes(n));
    });
    if (!hits.length) return "";
    return "【用户给这张图写的备注（**硬事实，优先于你从图里数的**）】\n" + hits.map((r) => `- ${r.name}：${r.note}`).join("\n");
  } catch {
    return "";
  }
}

// 第一步：**看这张场景参考图**，让模型把图里看得见的东西逐条写下来 → 落 `inventory.json`。
// 材料**只带图 + 一句通用问题**（可以带场景名，但**不塞**原文/角色表/模型清单）——这一步**只看图**：
//   一旦掺了文字材料，它就会"照着文字想"，而不是"照着图看"。
async function buildInventory(jobId, scene, imageAbsList, sourceImage, ctx) {
  const list = Array.isArray(imageAbsList) ? imageAbsList.filter(Boolean) : [];
  if (!list.length) {
    return { ok: false, items: [], reason: "没有可直接看的参考图（scenes.json 里该场景没有可看的 image.file）" };
  }
  const system = await fs.readFile(PREVIS_INVENTORY_PROMPT, "utf8");
  // 用户给这张图的**备注**（硬事实）：例如「停尸床 3列×3层=9 张」。
  //   用户 2026-10-23：模型按图数会数错（3×3 数成 11），备注是唯一确定性的口径，优先于"你从图里数的"。
  const userNote = await sceneUserNote(jobId, scene);
  const facts = [
    `【场景名】${scene}`,
    ...(userNote ? [userNote] : []),
    list.length > 1
      ? `【问题】看这 ${list.length} 张场景参考图（第 1 张是整体/全景，后面是同一场景的局部近景），把图里**看得见的东西**合并成一份清单——只输出一个 JSON 数组（形状见系统提示词）。同一件东西在多张图里都出现就只列一次；局部图里才看得见的细节也要列。`
      : "【问题】看这张场景参考图，把图里**看得见的东西**逐条写下来——只输出一个 JSON 数组（形状见系统提示词）。",
  ];
  await logEvent(jobId, { type: "previs", agent: PREVIS_INVENTORY_AGENT, scene, phase: "start", images: list.length });
  const out = await askAgent(jobId, PREVIS_INVENTORY_AGENT, {
    newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: list,
    sessionKey: `${PREVIS_INVENTORY_AGENT}:${scene}`,
  });
  if (!out.ok) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_INVENTORY_AGENT, scene, phase: "fail", ok: false, error: out.error || "看图列清单调用失败" });
    return { ok: false, items: [], reason: out.error || "看图列清单调用失败" };
  }
  let raw = null;
  try {
    raw = extractJson(out.data?.text);
  } catch (error) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_INVENTORY_AGENT, scene, phase: "fail", ok: false, error: `输出无法解析为 JSON：${error.message}` });
    return { ok: false, items: [], reason: `清单输出不是合法 JSON（${error.message}）` };
  }
  // 形状：**顶层就该是数组**；模型偶尔会包一层对象（`{"items":[…]}`），这里**宽容认一下**（纯结构判定，不改内容）。
  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : null);
  if (!arr) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_INVENTORY_AGENT, scene, phase: "fail", ok: false, error: "清单输出不是 JSON 数组" });
    return { ok: false, items: [], reason: "清单输出不是 JSON 数组" };
  }
  // **逐项校验形状**（只要 `name` 是非空字符串）——坏项**如实剔除并记数**（不猜、不补，`badItems` 落盘可核）。
  const items = [];
  let badItems = 0;
  for (const it of arr) {
    if (!it || typeof it !== "object" || Array.isArray(it)) { badItems += 1; continue; }
    const name = String(it.name ?? "").trim();
    if (!name) { badItems += 1; continue; }
    items.push({
      name,
      what: String(it.what ?? "").trim(),
      where: String(it.where ?? "").trim(),
      size: String(it.size ?? "").trim(),
      prominent: it.prominent === true,
      // count / arrangement（用户 2026-10-23）：成排成列的东西**必须数清楚**——上一轮只写"各排成行"，
      //   白模就只摆了 5 张床，房间纵深直接变浅。这里照抄模型给的数量与摆法（非法就退回 1）。
      count: Number.isFinite(Number(it.count)) && Number(it.count) >= 1 ? Math.round(Number(it.count)) : 1,
      arrangement: String(it.arrangement ?? "").trim(),
    });
  }
  const key = safeName(scene, "scene");
  const rel = `scene3d/${key}/inventory.json`;
  await writeState(jobId, rel, {
    scene, at: new Date().toISOString(), agent: PREVIS_INVENTORY_AGENT,
    sourceImage: Array.isArray(sourceImage) ? sourceImage.join(" | ") : String(sourceImage || ""),
    sourceImages: Array.isArray(sourceImage) ? sourceImage : [], items, badItems,
  });
  await logEvent(jobId, {
    type: "previs", agent: PREVIS_INVENTORY_AGENT, scene, phase: "done", ok: true,
    items: items.length, prominent: items.filter((i) => i.prominent).length, badItems, file: rel,
  });
  return { ok: true, items, badItems, rel };
}

// 第三步：**结构对账**（程序**只做结构**：拿清单去 boxes 里点名，不判"建得像不像"）。
// 口径（写清，免得含糊）：
//   · 只对清单里 `prominent===true` 的项对账（显眼物才有"必须交代"的义务；背景杂物不勉强）。
//   · "对上"＝boxes 的 `name` 里存在**同名或明显对应**的项：用上面 `longestCommonSubstringLen ≥ 2` 的**宽松**规则。
//   · 只靠宽松规则（不同名）配上的 → 进 `unmatched`（`[清单名, 盒子名]`），**单独列出来供人复核**（不是错、是"疑似"）。
//   · 对不上的，**再去**第二步输出的 `skipped` 里找有没有交代理由：写了＝有交代（进 `skipped`）。
//   · 连 skipped 也没交代的：**再看它像不像某个已建体量**——只在**一个字都没重合**时才当硬缺漏（`missing`）；
//     只要与某个体量名**共享 ≥1 个字**（如「高架桥面」↔「歪斜桥顶」共享"桥"、「黄色路灯」↔「旧黄灯」共享"黄/灯"），
//     就降级成 `suspect`（疑似对上，供人复核），不占用 `missing`。
//     为什么加这一档（而不是继续只判"LCS≥2 对上/否则 missing"）：实测"已建成、只是名字不同"的项会被假报成缺漏
//     （`高架桥面`/`黄色路灯` 就是），而"漏建"是这一步最该被人看见的病——假报会稀释真报警的可信度。
//     又**不引入同义词表**这种大改：只用"共享汉字"这一条**纯字面**的弱判据把"疑似"分离出来，边缘情况交给人复核。
export function reconcileInventory(items, boxes, skipped) {
  const list = Array.isArray(items) ? items : [];
  const boxList = (Array.isArray(boxes) ? boxes : []);
  const boxNames = boxList.map((b) => String(b?.name ?? "").trim()).filter(Boolean);
  const skippedList = (Array.isArray(skipped) ? skipped : [])
    .map((s) => ({ name: String(s?.name ?? "").trim(), reason: String(s?.reason ?? "").trim() }))
    .filter((s) => s.name);
  const built = [];
  const skippedOut = [];
  const missing = [];
  const unmatched = [];
  const suspect = [];
  const short = [];          // 数量不足：清单说 N 个，白模只建了 M 个（用户 2026-10-23）
  const sparse = [];         // 纵深覆盖不足：成排家具只占了房间前段（用户 2026-10-23「房间不够深」）
  const unaligned = [];      // 排列不整齐：成排成列的坐标参差、没落在同一组行/列值上（用户 2026-10-23）
  const GROUP_PRESETS = new Set(["row", "array", "stack"]);
  const floorBox = boxList.find((b) => /(地面|地板|floor)/i.test(String(b?.name ?? "")));
  for (const it of list) {
    const name = String(it?.name ?? "").trim();
    if (!name || it?.prominent !== true) continue;      // 只点显眼物的名
    let hitName = "";
    for (const bn of boxNames) {
      if (longestCommonSubstringLen(name, bn) >= 2) { hitName = bn; break; }
    }
    if (hitName) {
      built.push(name);
      if (hitName !== name) unmatched.push([name, hitName]);   // 宽松配上的：不算缺，但列出来供人复核
      // 数量对账（结构）：清单数了 N 个，白模里同名/近名的体量有几个？
      //   用 preset（row/array/stack）一个体量铺一整排的，视为"成组建"，不按个数算（否则会误报）。
      //   只对**成排成列**的物件查（arrangement 里写了 排/列/层）；散落的、连续长条家具（架/柜/墙/灯/顶）不查——
      //   否则"左右架各层密集排列 120 条断肢""12 单元储物架"这类会被当成少摆（实测误报）。
      const arr = String(it?.arrangement ?? "");
      // 散落类（桶/瓶/杂物、"床脚边/各处/随手"）不算"成排成列"——它们本来就不该对齐，别误报。
      const SCATTER_TEXT = /(散落|随处|各处|随手|脚边|通道边|附近|旁边|零散|点缀)/;
      const countCheckable = /(排|列|层)/.test(arr) && !SCATTER_TEXT.test(arr) && !SCATTER_TEXT.test(name)
        && !/(架|柜|墙|顶|灯|天花|地面|管|线)/.test(name);
      const expected = Number(it?.count) || 1;
      const matched = boxList.filter((b) => longestCommonSubstringLen(name, String(b?.name ?? "").trim()) >= 2);
      const grouped = matched.some((b) => GROUP_PRESETS.has(String(b?.preset || "").trim().toLowerCase()));
      if (countCheckable && expected >= 2 && !grouped && matched.length < expected) {
        short.push({ name, expected, built: matched.length });
      }
      // 纵深覆盖：成排成列的家具**只铺在房间前段**、后半段空着 → 房间再长，画面也显得浅。
      if (countCheckable && expected >= 3 && matched.length >= 2) {
        const ys = matched.map((b) => Number(b?.center?.[1])).filter(Number.isFinite);
        const depth = Number(floorBox?.size?.[1]);
        if (ys.length >= 2 && Number.isFinite(depth) && depth > 0) {
          const span = Math.max(...ys) - Math.min(...ys);
          if (span < depth * 0.5) {
            sparse.push({ name, span: Number(span.toFixed(1)), depth: Number(depth.toFixed(1)) });
          }
        }
      }
      // 排列规整度（用户 2026-10-23：「停尸床的大小和排列都不整齐，至少要一样大小、排得整齐」）：
      //   成排成列的东西，坐标应当落在**少数几个行值 × 列值**上（±0.35m 算同一行/列）；
      //   件数 ≠ 行数×列数 → 说明有一列/一排错位了（例：三列床里中间那列整体偏了 1m）。
      //   程序只比坐标，不动布局；这一条只查清单里明确写了"排/列/层"的物件。
      if (countCheckable && expected >= 3 && matched.length >= 3 && !grouped) {
        const clusterCount = (vals) => {
          const sorted = [...vals].sort((a, b) => a - b);
          let n = 0;
          let last = Number.NEGATIVE_INFINITY;
          for (const v of sorted) { if (v - last > 0.35) { n += 1; last = v; } }
          return n;
        };
        const xs = matched.map((b) => Number(b?.center?.[0])).filter(Number.isFinite);
        const ys2 = matched.map((b) => Number(b?.center?.[1])).filter(Number.isFinite);
        if (xs.length === matched.length && ys2.length === matched.length) {
          const cols = clusterCount(xs);
          const rows = clusterCount(ys2);
          if (cols * rows !== matched.length) {
            // **缺的格子被"别的类体量"占住就不算参差**（实测 job-1ea7f1：3×3 停尸床的"中前"格放的是不锈钢解剖台，
            //   只按件数 8≠3×3 就报"排得不整齐"，是假报）。占格要够大（占地 ≥0.8m），小桶不算。
            const clusterVals = (vals) => {
              const sorted = [...vals].sort((a, b) => a - b);
              const out = [];
              for (const v of sorted) if (!out.length || v - out[out.length - 1] > 0.35) out.push(v);
              return out;
            };
            let emptyCells = 0;
            for (const cx of clusterVals(xs)) {
              for (const cy of clusterVals(ys2)) {
                if (matched.some((b) => Math.abs(Number(b.center[0]) - cx) <= 0.35 && Math.abs(Number(b.center[1]) - cy) <= 0.35)) continue;
                const occupied = boxList.some((b) => {
                  if (matched.includes(b)) return false;
                  const c = b?.center; const s = b?.size;
                  if (!Array.isArray(c) || !Array.isArray(s)) return false;
                  if (Math.max(Number(s[0]) || 0, Number(s[1]) || 0) < 0.8) return false;
                  return Math.abs(Number(c[0]) - cx) <= 0.9 && Math.abs(Number(c[1]) - cy) <= 0.9;
                });
                if (!occupied) emptyCells += 1;
              }
            }
            if (emptyCells > 0) unaligned.push({ name, n: matched.length, cols, rows });
          }
        }
      }
      continue;
    }
    const sk = skippedList.find((s) => longestCommonSubstringLen(name, s.name) >= 2);
    if (sk) { skippedOut.push({ name, reason: sk.reason || "（写了名字但没写理由）" }); continue; }
    // 弱相似（与某体量名共享 ≥1 个字）→ 疑似，供人复核；一个字都不重合才算硬缺漏（missing）。
    // 这里用 `find`（首个共享字的体量）当"疑似对应"的提示——**它只是字面提示、不保证语义正确**
    //   （实测「黄色路灯」会先撞上「蓝色荧光灯管」：两者共享"色/灯"两字）；要语义对上得靠同义词表，
    //   那正是本步刻意不做的（对账只做结构，语义判断留给人/agent）。
    const weak = boxNames.find((bn) => longestCommonSubstringLen(name, bn) >= 1);
    if (weak) suspect.push([name, weak]);
    else missing.push(name);
  }
  return {
    total: list.length,
    prominent: list.filter((it) => it?.prominent === true && String(it?.name ?? "").trim()).length,
    built, skipped: skippedOut, missing, unmatched, suspect, short, sparse, unaligned,
  };
}

// 空间完整性（纯结构，不判内容）：墙/楼板这类"大面"要真的建出来，门口不能只砌两根柱子。
// 为什么（用户 2026-10-21）：「之前应该是面的墙，现在都是只用一个柱子之类的替代」——
//   门洞只剩一个漂浮的门框，人根本看不出还原度。这里只量尺寸/位置，不改内容。
export function structureWarnings(boxes = [], slots = []) {
  const list = Array.isArray(boxes) ? boxes : [];
  if (!list.length) return [];
  const sizeOf = (b) => (Array.isArray(b?.size) ? b.size.map(Number) : []);
  const centerOf = (b) => (Array.isArray(b?.center) ? b.center.map(Number) : [0, 0, 0]);
  const out = [];
  // 墙面/楼板：有一维很薄（≤0.4m）、另外两维够大（≥1.0 / ≥1.5）＝一块"面"。
  const panels = list.filter((b) => {
    const s = sizeOf(b);
    return s.length === 3 && fileSane(s) && s.some((v) => v <= 0.4) && s.filter((v) => v >= 1.0).length >= 2;
  });
  if (!panels.length) {
    out.push("空间里**没有任何墙面/楼板**（全是零碎体量）——白模会像漂浮的物件，看不出空间关系与还原度；参考图里的墙、地面、顶面必须建成大面积薄体量");
    return out;
  }
  // 门口/入口：必须有**与门框同一平面**的墙段（左右墙），不能只有柱子 + 门楣。
  // 注意（2026-10-21）：`preset:"wall"` 的体量本身就是"带洞的墙"，**不能**当成门框来算平面——
  //   实测它会把「门洞左墙段/门洞右墙段/门洞内后墙」一起平均 Y，反而误报"没有同平面墙段"。
  const doorBoxes = list.filter((b) => String(b?.preset || "").trim() !== "wall"
    && /门洞|门框|门口|入口|门厅|通道/.test(String(b?.name || "")));
  if (doorBoxes.length) {
    const doorY = doorBoxes.reduce((sum, b) => sum + (Number(centerOf(b)[1]) || 0), 0) / doorBoxes.length;
    const samePlaneWalls = panels.filter((b) => {
      const s = sizeOf(b);
      const c = centerOf(b);
      return Math.abs((Number(c[1]) || 0) - doorY) <= 0.6 && s[0] >= 1.0 && s[2] >= 1.5;
    });
    if (!samePlaneWalls.length) {
      out.push("门口/入口**只有门框或柱子，没有与它同一平面的墙面**——参考图里门洞是「整面墙上开洞」：门洞两侧各要有墙段（薄墙），不能单独砌两根柱子了事；否则白模只剩一个漂浮的门框，无法判断还原度");
    }
  }
  // 墙的**走向放错轴**（用户 2026-10-21 报障："重启任务后那个门/通道马上被封死"）：
  //   实测 job-0d54a2 走廊：两侧墙写成 size=[18,0.3,2.6]、又没给 rotZ ⇒ 18m 长边落在 X 上，
  //   而地面是 [1.5,18]（走廊沿 Y 走）→ 程序建出两道**横穿走廊**的大墙，通道从中间封死。
  //   判据只看几何（不判内容）：拿"地面"的占地当参照，墙的横向占地若**从地面两侧都伸出去 ≥1.5m**，
  //   多半就是长边放错了轴（伸出去的那一头根本不在场景里）。
  const floor = list.find((b) => {
    const s = sizeOf(b);
    return s.length === 3 && fileSane(s) && s[2] <= 0.4 && s[0] >= 1 && s[1] >= 1
      && /地面|地板|floor|ground/i.test(String(b?.name || ""));
  }) || list.filter((b) => {
    const s = sizeOf(b);
    return s.length === 3 && fileSane(s) && s[2] <= 0.4 && s[0] >= 1 && s[1] >= 1;
  }).sort((a, b) => sizeOf(b)[0] * sizeOf(b)[1] - sizeOf(a)[0] * sizeOf(a)[1])[0];
  if (floor) {
    const fs_ = sizeOf(floor);
    const fc = centerOf(floor);
    const fx0 = fc[0] - fs_[0] / 2, fx1 = fc[0] + fs_[0] / 2;
    const fy0 = fc[1] - fs_[1] / 2, fy1 = fc[1] + fs_[1] / 2;
    for (const b of list) {
      if (String(b?.preset || "").trim() !== "wall") continue;
      const s = sizeOf(b);
      if (s.length !== 3 || !fileSane(s)) continue;
      const c = centerOf(b);
      const a = ((Number(b?.rotZ) || 0) % 180 + 180) % 180 * Math.PI / 180;
      // 90° 时局部 X 落到世界 Y（与 whitemodel.py 的 wall 配方同口径）。
      const alongX = Math.abs(Math.abs(a - Math.PI / 2) < 1e-6 ? s[1] : s[0]);
      const alongY = Math.abs(Math.abs(a - Math.PI / 2) < 1e-6 ? s[0] : s[1]);
      const x0 = c[0] - alongX / 2, x1 = c[0] + alongX / 2;
      const y0 = c[1] - alongY / 2, y1 = c[1] + alongY / 2;
      const outX = Math.min(fx0 - x0, x1 - fx1);   // 两侧各伸出去多少（两头都伸出去才算数，取小的那头）
      const outY = Math.min(fy0 - y0, y1 - fy1);
      const name = String(b?.name || "墙");
      if (outX >= 1.5 && outX >= outY) {
        out.push(`墙「${name}」的**长边放错轴了**：它沿 X 占 ${alongX.toFixed(1)}m，而地面只有 ${fs_[0].toFixed(1)}m 宽（墙从地面两侧各伸出去 ${outX.toFixed(1)}m）——这会变成一堵**横穿场景/封死通道**的大墙。走廊/巷子沿 Y 走时，两侧墙请写 size=[墙厚, 走廊长, 墙高]（或 size[0]=长度 + rotZ:90）`);
      } else if (outY >= 1.5 && outY > outX) {
        out.push(`墙「${name}」的**长边放错轴了**：它沿 Y 占 ${alongY.toFixed(1)}m，而地面只有 ${fs_[1].toFixed(1)}m 深（墙从地面两侧各伸出去 ${outY.toFixed(1)}m）——这会变成一堵**横穿场景/封死通道**的大墙。沿 X 走的墙请写 size=[墙长, 墙厚, 墙高]（不要给 rotZ:90）`);
      }
    }
  }
  // 门洞尺寸 / 门框对不上（用户 2026-10-21 报障："这个门的大小就不对"）：
  //   实测 job-0d54a2：参考图是 3.5–4m 宽的楼道大门洞，agent 一路写 1.2×2.2（单开门），
  //   而它自己又摆了一个 1.56m 宽的门框——**六轮都没人发现**，因为以前没有任何一条检查管门的大小。
  //   这里只量几何：① 门洞过窄（<1.6m）提示"像单开门，按参考图分量"；② 门框比门洞宽/窄 0.4m 以上提示对不上。
  const frameBoxes = list.filter((b) => String(b?.preset || "").trim() !== "wall"
    && /门框|门洞|door/i.test(String(b?.name || "")));
  for (const b of list) {
    if (String(b?.preset || "").trim() !== "wall") continue;
    const s = sizeOf(b);
    if (s.length !== 3 || !fileSane(s)) continue;
    const c = centerOf(b);
    const a = ((Number(b?.rotZ) || 0) % 180 + 180) % 180 * Math.PI / 180;
    const alongX = Math.abs(Math.abs(a - Math.PI / 2) < 1e-6 ? s[1] : s[0]);
    const name = String(b?.name || "墙");
    for (const o of (Array.isArray(b?.openings) ? b.openings : [])) {
      if (!o || String(o?.type || "") !== "door") continue;
      const ow = Number(o?.width) || 0;
      if (!(ow > 0)) continue;
      if (ow < 1.6) {
        out.push(`墙「${name}」的门洞只有 **${ow.toFixed(1)}m 宽**——这是单开门的尺寸；参考图里若是楼道口/院门（人能并排、里面还摆沙发/家具），通常 3–4m 宽、3m 左右高。请按参考图重新量洞口宽高，不要默认套 1.2×2.2`);
      }
      // 同平面的门框（门柱/门楣）：宽高与门洞差 0.4m 以上，说明两个尺寸不是同一套。
      const samePlane = frameBoxes.filter((f) => {
        const fs_ = sizeOf(f);
        const fc = centerOf(f);
        return fs_.length === 3 && Math.abs((Number(fc[1]) || 0) - (Number(c[1]) || 0)) <= 0.8
          && Math.abs((Number(fc[2]) || 0) - (Number(c[2]) || 0)) <= (s[2] / 2 + 0.8);
      });
      if (samePlane.length) {
        const frameW = Math.max(...samePlane.map((f) => Number(sizeOf(f)[0]) || 0).filter((v) => v > 0), 0);
        if (frameW > 0 && Math.abs(frameW - ow) > Math.max(0.4, ow * 0.25)) {
          out.push(`墙「${name}」的**门洞与门框对不上**：门洞宽 ${ow.toFixed(1)}m，同平面的门框却有 ${frameW.toFixed(1)}m——两边尺寸要么按参考图统一（门框贴着洞口），要么门洞会被门框挡成"封死"的样子`);
        }
      }
    }
  }
  // 家具朝向与坐着的人相反（用户 2026-10-21 报障："两个人坐的沙发也是反方向的"）：
  //   人和椅子的朝向是同一套口径（rotZ/heading：0＝朝 +Y、180＝朝 -Y）。
  //   坐着的人 heading 与最近那把椅/沙发的 rotZ 差 ≈180° ⇒ 人朝外、椅背朝外（椅子反了）。
  const seatBoxes = list.filter((b) => /沙发|椅|凳|长椅|sofa|chair|bench|seat|lounge/i.test(String(b?.name || "")));
  for (const slot of (Array.isArray(slots) ? slots : [])) {
    if (!slot || !/sitting|sit|crouch/i.test(String(slot?.pose || ""))) continue;
    const p = Array.isArray(slot?.pos) ? slot.pos.map(Number) : null;
    if (!p || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const seat = seatBoxes
      .map((b) => {
        const c = centerOf(b);
        return { b, d: Math.hypot((Number(c[0]) || 0) - p[0], (Number(c[1]) || 0) - p[1]) };
      })
      .filter((x) => x.d <= 1.2)
      .sort((x, y) => x.d - y.d)[0];
    if (!seat) continue;
    const heading = Number(slot?.heading);
    const rot = Number(seat.b?.rotZ) || 0;
    if (!Number.isFinite(heading)) continue;
    const diff = Math.abs((((heading - rot) % 360) + 360) % 360);
    if (Math.min(diff, 360 - diff) >= 135) {
      out.push(`角色「${slot?.occupant || slot?.id || "?"}」坐在「${seat.b?.name || "椅子"}」上，但**人和椅子的朝向相反**（人 heading=${heading}、椅子 rotZ=${rot}）——椅子多半反了，给这把椅子补上 rotZ:${(heading % 360 + 360) % 360}，让椅面朝外/朝镜头`);
    }
  }
  // **同类台位＝网格格位，盖布不是多一件**（用户 2026-11-05，原话：「有没有白布都不影响这个停尸台是 3×3 的事实…
  //   不要在这个场景上反复绕了」）：实测停尸场拆解间——参考图是 3×3＝9 个台位（8 张盖白布、1 张空着＝主角那张），
  //   模型却建了 9 张盖布 + 1 张钢台（共 10 件，钢台还落在网格外），因为把"有没有白布"当成了两种东西。
  //   白布不单独建模，它只是台面的表面状态，不是多一件。判据只看几何：
  //   同一占地尺寸的台面类体量，若每行每列都 ≥3 件、能构成完整规则网格，而网格外还剩 1 件同尺寸的 → 报。
  const worldFootprint = (b) => {
    const s = sizeOf(b);
    if (s.length !== 3) return null;
    const rz = Number(b?.rotZ) || 0;
    const quarter = Math.abs((((rz % 180) + 180) % 180)) === 90;
    return quarter ? [s[1], s[0], s[2]] : s;
  };
  const tableGroups = new Map();
  for (const b of list) {
    const s = worldFootprint(b);
    if (!s || !fileSane(s)) continue;
    if (s[2] < 0.3 || s[2] > 1.6) continue;      // 台面/床/桌这一类高度（排除灯、梁）
    if (s[0] * s[1] < 0.6) continue;              // 占地太小（桶/凳）不算
    const sig = `${s[0].toFixed(1)}×${s[1].toFixed(1)}`;
    if (!tableGroups.has(sig)) tableGroups.set(sig, []);
    tableGroups.get(sig).push(b);
  }
  for (const [sig, arr] of tableGroups) {
    if (arr.length < 6) continue;
    const xs = new Map(); const ys = new Map();
    for (const b of arr) {
      const c = centerOf(b);
      const kx = Number(c[0]).toFixed(1); const ky = Number(c[1]).toFixed(1);
      xs.set(kx, (xs.get(kx) || 0) + 1); ys.set(ky, (ys.get(ky) || 0) + 1);
    }
    const gx = [...xs.entries()].filter(([, n]) => n >= 3).map(([k]) => k);
    const gy = [...ys.entries()].filter(([, n]) => n >= 3).map(([k]) => k);
    const cells = gx.length * gy.length;
    if (cells < 6) continue;
    const inGrid = arr.filter((b) => {
      const c = centerOf(b);
      return gx.includes(Number(c[0]).toFixed(1)) && gy.includes(Number(c[1]).toFixed(1));
    });
    const extra = arr.filter((b) => !inGrid.includes(b));
    if (inGrid.length === cells && extra.length === 1) {
      out.push(`台位类体量排成 **${gx.length}×${gy.length}＝${cells} 个格位**（占地 ${sig}m），却比格位多 1 件「${extra[0]?.name || "?"}」落在网格外——`
        + `**有没有白布不是多一件的理由**（白布只是台面的表面状态，不单独建模）；没盖布的那张就是主角用的那张，应该占网格里的一个格位。`
        + `请把它放进该占的格位（或删掉多出的那件），不要在网格外另立一张。`);
    }
  }
  return out;
}

// **同类台位＝网格格位：把"网格外多出来的那一件"放回它该占的格位**（用户 2026-11-05 定：
//   「有没有白布都不影响这个停尸台是 3×3 的事实…没有白布的那个显然就是为主角提供的停尸台」）。
//   实测停尸场拆解间：参考图是 3×3＝9 个台位（8 张盖白布 + 1 张空着＝主角那张），
//   模型却建了 9 张盖布 + 1 张钢台在网格外（共 10 件）。钢台其实就是中央最前那一格，只是没盖布。
//   这里只做**结构修正**：完整网格 + 恰好 1 件同尺寸在外 + 该件正对某一列 → 把它放回最近的格位，
//   并去掉那一格原来的重复件。名字/材质/颜色一律不动；放回后总数＝格位数。改了什么如实记日志。
export function repairTableGrid(boxes = []) {
  const list = Array.isArray(boxes) ? boxes : [];
  const worldSize = (b) => {
    const s = Array.isArray(b?.size) ? b.size.map(Number) : [];
    if (s.length !== 3) return null;
    const rz = Number(b?.rotZ) || 0;
    const quarter = Math.abs((((rz % 180) + 180) % 180)) === 90;
    return quarter ? [s[1], s[0], s[2]] : s;
  };
  const center = (b) => (Array.isArray(b?.center) ? b.center.map(Number) : [0, 0, 0]);
  const groups = new Map();
  for (const b of list) {
    const s = worldSize(b);
    if (!s || !s.every((v) => Number.isFinite(v) && v > 0)) continue;
    if (s[2] < 0.3 || s[2] > 1.6) continue;
    if (s[0] * s[1] < 0.6) continue;
    const sig = `${s[0].toFixed(1)}×${s[1].toFixed(1)}`;
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(b);
  }
  const repairs = [];
  for (const [sig, arr] of groups) {
    if (arr.length < 7) continue;
    const xs = new Map(); const ys = new Map();
    for (const b of arr) {
      const c = center(b);
      const kx = Number(c[0]).toFixed(1); const ky = Number(c[1]).toFixed(1);
      xs.set(kx, (xs.get(kx) || 0) + 1); ys.set(ky, (ys.get(ky) || 0) + 1);
    }
    const gx = [...xs.entries()].filter(([, n]) => n >= 3).map(([k]) => Number(k));
    const gy = [...ys.entries()].filter(([, n]) => n >= 3).map(([k]) => Number(k));
    const cells = gx.length * gy.length;
    if (cells < 6) continue;
    const inGrid = arr.filter((b) => gx.includes(Number(center(b)[0].toFixed(1))) && gy.includes(Number(center(b)[1].toFixed(1))));
    const extra = arr.filter((b) => !inGrid.includes(b));
    if (inGrid.length !== cells || extra.length !== 1) continue;
    const e = extra[0];
    const ec = center(e);
    const sortedY = [...gy].sort((a, b) => a - b);
    const gaps = sortedY.slice(1).map((v, i) => v - sortedY[i]).filter((v) => v > 0);
    const pitch = gaps.length ? gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 3;
    // 找最近的格位（要求正对某一列：横向偏差 ≤0.8m，纵向 ≤1.6 个行距）
    let best = null;
    for (const x of gx) {
      for (const y of gy) {
        const d = Math.hypot(ec[0] - x, ec[1] - y);
        if (!best || d < best.d) best = { x, y, d };
      }
    }
    if (!best || Math.abs(ec[0] - best.x) > 0.8 || best.d > pitch * 1.6) continue;
    const occupied = inGrid.find((b) => Math.abs(center(b)[0] - best.x) < 0.05 && Math.abs(center(b)[1] - best.y) < 0.05);
    if (!occupied) continue;
    list.splice(list.indexOf(occupied), 1);
    e.center = [best.x, best.y, Number.isFinite(ec[2]) ? ec[2] : occupied.center?.[2] ?? 0];
    repairs.push({ moved: String(e?.name || ""), removed: String(occupied?.name || ""), cell: [best.x, best.y], footprint: sig });
  }
  return repairs;
}

// ── 体量穿透 + 角色净距（用户 2026-11-03 定：程序只检测、只提醒，**不改坐标**）─────────
//   对标 StoryBlender 的 `SceneLayoutVerifier`：
//     · 任意两件体量的包围盒相交、且**三轴穿透都 > 0.1m** 才报（贴面/纸厚度的接触不算穿模）；
//     · 报的时候给**最省力的分离方向**（X/Y 里挪得少的那一轴），模型才知道往哪改；
//     · 角色之间要求 ≥1.0m 的净距（各自足迹 0.6m + 活动余量 0.2m×2），躺着的两人按 0.4m 算。
//   以前只有"整场全是同一个坐标就拒收"——拒收把整场布局都丢了，模型也学不到该改哪一件。
const LAYOUT_PENETRATION_TOL = 0.1;
const LAYOUT_STRUCTURE = /墙|地面|地板|天花|顶面|上人平台|门框|门洞|门柱|门楣|窗|ceiling|floor|wall/i;
const LAYOUT_SKIP_SOLID = /地面|地板|天花|顶面|上人平台|ceiling|floor/i;
// 气氛/软体体量（雨雪雾烟、窗帘帷幕…）不是硬实体，和别的东西叠在一起是正常的，不参与穿模判定。
const LAYOUT_SOFT = /雨|雪|雾|烟|光柱|光晕|辉光|粒子|窗帘|帷幔|窗纱|纱帘|布幔|幕布|rain|snow|fog|smoke|mist|curtain/i;

export function layoutWarnings(boxes = [], slots = []) {
  const list = (Array.isArray(boxes) ? boxes : []).map((b) => {
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!c || !s || c.length !== 3 || s.length !== 3 || ![...c, ...s].every(Number.isFinite)) return null;
    let hx = Math.abs(s[0]) / 2; let hy = Math.abs(s[1]) / 2;
    const rz = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
    return { name: String(b?.name || "").trim() || "(未命名体量)", c, h: [hx, hy, Math.abs(s[2]) / 2] };
  }).filter(Boolean);
  const solids = list.filter((b) => !LAYOUT_SKIP_SOLID.test(b.name) && !LAYOUT_SOFT.test(b.name) && b.h[2] > 0.03);
  // 互穿只在**硬体**之间比：墙/门框这类结构（本身就和大件家具贴着，门洞里还可能套着门）由 structureWarnings 管。
  const pairSolids = solids.filter((b) => !LAYOUT_STRUCTURE.test(b.name));
  const out = [];
  // 「小件整个装在大件里」＝收纳关系（书在书架上、工具在托盘里），不是穿模；
  //   但**面积相当**（两张台子摆同一处）不算收纳，必须报——所以要求占地严格小于 70%。
  const nestedIn = (A, B) => (A.h[0] * A.h[1]) < (B.h[0] * B.h[1]) * 0.7
    && Math.abs(A.c[0] - B.c[0]) + A.h[0] <= B.h[0] + 0.05
    && Math.abs(A.c[1] - B.c[1]) + A.h[1] <= B.h[1] + 0.05;
  // ① 体量互穿
  let shown = 0;
  for (let i = 0; i < pairSolids.length; i += 1) {
    for (let j = i + 1; j < pairSolids.length; j += 1) {
      const A = pairSolids[i]; const B = pairSolids[j];
      if (nestedIn(A, B) || nestedIn(B, A)) continue;
      const ox = A.h[0] + B.h[0] - Math.abs(A.c[0] - B.c[0]);
      const oy = A.h[1] + B.h[1] - Math.abs(A.c[1] - B.c[1]);
      const oz = A.h[2] + B.h[2] - Math.abs(A.c[2] - B.c[2]);
      if (!(ox > 0.1 && oy > 0.1 && oz > LAYOUT_PENETRATION_TOL)) continue;
      shown += 1;
      if (shown > 8) continue;
      const axes = [
        { axis: "X", amount: ox, d: A.c[0] - B.c[0] },
        { axis: "Y", amount: oy, d: A.c[1] - B.c[1] },
      ].sort((a, b) => a.amount - b.amount);
      const best = axes[0];
      const sign = best.d >= 0 ? "+" : "-";
      out.push(`「${A.name}」×「${B.name}」**穿模**：XY 重叠 ${ox.toFixed(2)}×${oy.toFixed(2)}m、Z 重叠 ${oz.toFixed(2)}m`
        + `——把「${A.name}」沿 ${sign}${best.axis} 挪开至少 ${(best.amount + 0.02).toFixed(2)}m（或把「${B.name}」往反方向挪）`);
    }
  }
  if (shown > 8) out.push(`另有 ${shown - 8} 处体量互穿未逐条列出（先修上面这些，改完这一轮再看）`);
  // ② 角色之间的净距（两个圆柱站在一起，就是这里没查）
  const people = (Array.isArray(slots) ? slots : []).map((s) => {
    const p = Array.isArray(s?.pos) ? s.pos.map(Number) : null;
    if (!p || p.length !== 3 || !p.every(Number.isFinite)) return null;
    return {
      who: String(s?.occupant || s?.id || "?"),
      on: String(s?.on || "").trim(),
      p,
      lying: /lie|lying|sleep|躺/i.test(String(s?.pose || "")),
    };
  }).filter(Boolean);
  let shownPeople = 0;
  for (let i = 0; i < people.length; i += 1) {
    for (let j = i + 1; j < people.length; j += 1) {
      const A = people[i]; const B = people[j];
      // 高差 >1.5m 的人不算"贴在一起"（一个在台上、一个在台下）。
      if (Math.abs(A.p[2] - B.p[2]) > 1.5) continue;
      const need = A.lying && B.lying ? 0.4 : 1.0;
      const d = Math.hypot(A.p[0] - B.p[0], A.p[1] - B.p[1]);
      if (d >= need) continue;
      shownPeople += 1;
      if (shownPeople > 6) continue;
      out.push(`角色「${A.who}」和「${B.who}」**只隔 ${d.toFixed(2)}m**（要求 ≥ ${need.toFixed(2)}m：各自占 0.6m + 活动余量 0.2m×2）`
        + `——两人会贴在一起/互相穿模，把其中一个挪开或改到另一侧`);
    }
  }
  // ③ 站位埋进体量里（站着/躺着的位置落在某件家具内部；`on` 指定的那件除外，那是故意坐/躺上去）
  let shownInside = 0;
  for (const s of people) {
    for (const b of solids) {
      if (s.on && s.on === b.name) continue;
      const inside = Math.abs(s.p[0] - b.c[0]) < b.h[0] - 0.02
        && Math.abs(s.p[1] - b.c[1]) < b.h[1] - 0.02
        && s.p[2] > b.c[2] - b.h[2] + 0.02 && s.p[2] < b.c[2] + b.h[2] - 0.02;
      if (!inside) continue;
      shownInside += 1;
      if (shownInside <= 4) {
        out.push(`角色「${s.who}」的站位 [${s.p.join(", ")}] **落在「${b.name}」内部**——人会被埋进体量里（预演里只剩一截或完全看不见），挪到它外面或改成站在它顶面`);
      }
      break;
    }
  }
  if (shownInside > 4) out.push(`另有 ${shownInside - 4} 个站位埋在体量里未逐条列出`);
  return out;
}


// ───────── 尺度契约 + 外壳（2026-10-27 用户："按参考图算精确尺寸"要真的落地）─────────
// 程序**不能看图量像素**（那要靠模型），但可以把"量出来的数"变成**可校验的契约**：
//   布局步必须交 `scale`（标尺/像素/1px≈多少米/净宽净深净高），程序只做算术：
//     ① 标尺自洽：rulerPx × mPerPx ≈ rulerMeters（差 >15% 就报）；
//     ② 建出来的体量占地/高度 vs 报的净尺寸（差 >15% 就报）——"说 12m、实际铺了 15m"藏不住；
//     ③ 没交 scale → 如实说"这场的尺度是估的"。
// 读参考图的像素尺寸（只读文件头；PNG/JPEG）。用途：校验 agent 报的像素跨度不可能大于图本身。
async function imagePixelSize(abs) {
  try {
    const b = await fs.readFile(abs);
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i += 1; continue; }
        const m = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* 读不到就当没有图尺寸（只少一条校验，不影响落盘） */ }
  return null;
}

// **尺度必须是"量出来的"**（2026-10-28 用户："换个场景就算不出来是吧？"）：
//   所以契约里只收**像素**（标尺像素、房间宽/深/高的像素跨度），米数一律由程序按 1px=mPerPx 算出来；
//   `mPerPx` 若模型给了，只用来核对它自己算得对不对（必须 ≈ rulerMeters/rulerPx），不直接采信。
//   这样换任何场景都成立：没有写死的示例数字、没有"某个场景才认"的名字匹配。
export function normalizeScale(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : NaN);
  const rulerMeters = num(raw.rulerMeters);
  const rulerPx = num(raw.rulerPx);
  if (!Number.isFinite(rulerMeters) || !Number.isFinite(rulerPx)) return null;
  const rp = raw.roomPx && typeof raw.roomPx === "object" ? raw.roomPx : {};
  const pick = (...keys) => {
    for (const k of keys) {
      const v = num(rp[k]);
      if (Number.isFinite(v)) return v;
    }
    return NaN;
  };
  const widthPx = pick("widthPx", "width");
  const depthPx = pick("depthPx", "depth");
  const heightPx = pick("heightPx", "height");
  const mPerPxRaw = num(raw.mPerPx);
  const mPerPx = Number.isFinite(mPerPxRaw) ? mPerPxRaw : rulerMeters / rulerPx;
  // 进深**不再强制像素跨度**（透视图里纵深被压缩，量出来必然偏大）：允许按排布反推。
  //   depthFrom = rows×rowMeters + (rows−1)×gap + front + back（LLM 交"排数/每排进深/通道"，程序做算术）。
  const df = raw.depthFrom && typeof raw.depthFrom === "object" ? raw.depthFrom : {};
  const rowsN = num(df.rows);
  const rowM = num(df.rowMeters);
  const depthFromMeters = Number.isFinite(rowsN) && Number.isFinite(rowM)
    ? rowsN * rowM + Math.max(0, rowsN - 1) * Math.max(0, Number(df.gapMeters) || 0)
      + Math.max(0, Number(df.frontMeters) || 0) + Math.max(0, Number(df.backMeters) || 0)
    : NaN;
  // 净尺寸：宽/高优先由像素算；进深优先像素（老数据），没有就用 depthFrom；再没有才退回老米数。
  const roomOld = raw.room && typeof raw.room === "object" ? raw.room : {};
  const widthM = Number.isFinite(widthPx) ? widthPx * mPerPx : num(roomOld.width);
  const heightM = Number.isFinite(heightPx) ? heightPx * mPerPx : num(roomOld.height);
  const depthM = Number.isFinite(depthPx) ? depthPx * mPerPx : depthFromMeters;
  const room = [widthM, depthM, heightM].every((v) => Number.isFinite(v) && v > 0)
    ? { width: widthM, depth: depthM, height: heightM } : null;
  if (!room) return null;
  return {
    ruler: String(raw.ruler || "").slice(0, 60),
    rulerMeters, rulerPx, mPerPx,
    roomPx: Number.isFinite(widthPx) && Number.isFinite(heightPx)
      ? { width: widthPx, ...(Number.isFinite(depthPx) ? { depth: depthPx } : {}), height: heightPx }
      : null,
    depthFrom: Number.isFinite(depthFromMeters)
      ? {
        rows: rowsN, rowMeters: rowM,
        gapMeters: Math.max(0, Number(df.gapMeters) || 0),
        frontMeters: Math.max(0, Number(df.frontMeters) || 0),
        backMeters: Math.max(0, Number(df.backMeters) || 0),
        meters: depthFromMeters,
      } : null,
    roomMetersFromPx: Number.isFinite(widthPx) && Number.isFinite(depthPx) && Number.isFinite(heightPx),
    room,
    at: new Date().toISOString(),
  };
}

export function scaleWarnings(boxes = [], scale = null, imageSize = null) {
  const list = Array.isArray(boxes) ? boxes : [];
  if (!scale) {
    return ["本场没有交【尺度算式】`scale`（标尺/像素/1px≈多少米/净宽净深净高）：房间尺度只能算估的——布局步必须按参考图量一遍并写进 scale"];
  }
  const out = [];
  // ⓪ **像素跨度不可能大于图本身**（2026-10-29 实障：图 1696×960，agent 报 roomPx.width=1875 → 房间 12.5m，
  //    比实际宽了约 40%）。这条是纯算术，不判内容：房间宽 ≤ 图宽、深 ≤ 图高、标尺 ≤ 图的长边。
  if (imageSize && scale.roomPx) {
    const iw = Number(imageSize.width);
    const ih = Number(imageSize.height);
    if (Number.isFinite(iw) && Number.isFinite(ih)) {
      const over = [];
      if (scale.roomPx.width > iw + 0.5) over.push(`房间宽 ${scale.roomPx.width}px > 图宽 ${iw}px`);
      if (Number.isFinite(scale.roomPx.depth) && scale.roomPx.depth > ih + 0.5) over.push(`房间深 ${scale.roomPx.depth}px > 图高 ${ih}px`);
      if (scale.rulerPx > Math.max(iw, ih) + 0.5) over.push(`标尺 ${scale.rulerPx}px > 图的长边 ${Math.max(iw, ih)}px`);
      if (over.length) {
        out.push(`量出来的像素跨度**超出参考图本身**（${over.join("；")}）——像素不可能比图大，说明量错了；`
          + `请在图上重新量（房间宽 ≤ 图宽、深 ≤ 图高），米数由程序按 1px=mPerPx 重算`);
      }
    }
  }
  // ① **宽/高必须是从像素算出来的**；进深允许按排布反推（透视图里纵向量不准）。
  if (!scale.roomPx || !Number.isFinite(scale.roomPx.width) || !Number.isFinite(scale.roomPx.height)) {
    out.push("没有交 `roomPx.widthPx / heightPx`（房间净宽/净高在参考图上各占多少像素）：这两项不是量出来的，无法核对——请在近端地面量宽、在中部竖线量高。");
  }
  if (!Number.isFinite(scale.roomPx?.depth) && !scale.depthFrom) {
    out.push("**进深没有依据**：要么交 `roomPx.depthPx`，要么交 `depthFrom`（排数 × 每排进深 + 行距 ×（排数−1）+ 前景/后景通道）——后者更稳，透视图里纵向量不准。");
  }
  // ①-b **进深参数不是"越大越深"**（用户 2026-11-14 报障「空间又拉开了」）：
  //   depthFrom 的行距/前景/后景是照参考图量出来的**空隙**，不是"想让房间显深"就加大的旋钮。
  //   实测 job-376f70：3 排 2m 的床，agent 填了行距 1.5 + 前景 3 + 后景 2 → 房间 14m，
  //   渲出来两排床之间能再塞下一张床，整场显得被拉开。这里只告警（程序不改坐标），让布局步自己收紧。
  if (scale.depthFrom && Number.isFinite(scale.depthFrom.meters)) {
    const d = scale.depthFrom;
    const big = [];
    if (d.gapMeters > 1.2) big.push(`行距 ${d.gapMeters}m（参考图相邻两排通常只空 ≈ 一张床宽，0.6~1.0m）`);
    if (d.frontMeters > 2.5) big.push(`前景通道 ${d.frontMeters}m（1.5~2.5m 足够）`);
    if (d.backMeters > 1.5) big.push(`后景通道 ${d.backMeters}m（0.8~1.5m 足够）`);
    if (big.length) {
      out.push(`进深参数偏大（${big.join("；")}）→ 房间算出来 ${d.meters.toFixed(1)}m，**整场会被拉开**；`
        + `按参考图的空隙重填（行距一张床宽、前景≤2.5m、后景≤1.5m），不要为了"显得深"再加码。`);
    }
  }
  // ② 他自己填的 mPerPx 必须等于 rulerMeters / rulerPx（两处口径不许互相矛盾）。
  {
    const expect = scale.rulerMeters / scale.rulerPx;
    const diff = Math.abs(scale.mPerPx - expect) / expect;
    if (diff > 0.02) {
      out.push(`比例自相矛盾：mPerPx 写 ${scale.mPerPx.toFixed(5)}，但 ${scale.rulerMeters}m ÷ ${scale.rulerPx}px = ${expect.toFixed(5)}（差 ${(diff * 100).toFixed(1)}%）——只能有一个算法。`);
    }
  }
  // **标尺要和白模里那件东西对得上**：ruler 写「解剖台长＝2m」，白模里的解剖台长边就该≈2m。
  //   这条是程序侧的硬校验：模型可以编数字，但编完必须与它自己建的体量自洽。
  {
    const key = String(scale.ruler || "").replace(/[长宽高深尺寸约]/g, "").trim().slice(0, 4);
    if (key.length >= 2) {
      const hit = list.find((b) => String(b?.name || "").includes(key) && Array.isArray(b?.size) && b.size.length === 3);
      if (hit) {
        const s = hit.size.map(Number);
        const horiz = Math.max(s[0], s[1]);
        const d = Math.abs(horiz - scale.rulerMeters) / scale.rulerMeters;
        if (Number.isFinite(horiz) && d > 0.25) {
          out.push(`标尺对不上白模：scale 说「${scale.ruler}」= ${scale.rulerMeters}m，但白模里「${hit.name}」的长边是 ${horiz.toFixed(2)}m（差 ${(d * 100).toFixed(0)}%）——尺寸是估的，重量重填。`);
        }
      }
    }
  }
  const fromPx = scale.rulerPx * scale.mPerPx;
  const err = Math.abs(fromPx - scale.rulerMeters) / scale.rulerMeters;
  if (err > 0.15) {
    out.push(`尺度算式**不自洽**：${scale.rulerPx}px × ${scale.mPerPx.toFixed(4)}m/px = ${fromPx.toFixed(2)}m，但标尺「${scale.ruler || "?"}」写的是 ${scale.rulerMeters}m（差 ${(err * 100).toFixed(0)}%）——像素和每像素米数只能对上一个`);
  }
  if (!list.length) return out;
  const ext = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z1: -Infinity };
  for (const b of list) {
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    if (!s || !c || s.length !== 3 || c.length !== 3 || !fileSane(s) || !c.every(Number.isFinite)) continue;
    // 旋转 90/270 时把局部 X/Y 换到世界（只影响占地，不影响高度）。
    const rot = ((Number(b?.rotZ) || 0) % 180 + 180) % 180;
    const sx = Math.abs(rot - 90) < 1e-6 ? s[1] : s[0];
    const sy = Math.abs(rot - 90) < 1e-6 ? s[0] : s[1];
    ext.x0 = Math.min(ext.x0, c[0] - sx / 2); ext.x1 = Math.max(ext.x1, c[0] + sx / 2);
    ext.y0 = Math.min(ext.y0, c[1] - sy / 2); ext.y1 = Math.max(ext.y1, c[1] + sy / 2);
    ext.z1 = Math.max(ext.z1, c[2] + s[2] / 2);
  }
  const check = (label, actual, declared) => {
    if (!Number.isFinite(actual) || !(declared > 0)) return;
    const d = Math.abs(actual - declared) / declared;
    if (d > 0.15) out.push(`体量实际${label} **${actual.toFixed(1)}m**，但 scale 报的是 **${declared.toFixed(1)}m**（差 ${(d * 100).toFixed(0)}%）——要么房间尺度估错，要么体量铺出了房间`);
  };
  check("净宽（X）", ext.x1 - ext.x0, scale.room.width);
  check("进深（Y）", ext.y1 - ext.y0, scale.room.depth);
  check("净高（Z）", ext.z1, scale.room.height);
  // **地面＝房间的地面**：它的占地必须就是 scale.room 的 净宽(X) × 净深(Y)。
  //   实测 job-1ea7f1（2026-10-29）：模型把地面写成 [9.8,6]（把进深写进了 X），家具却全按 Y 当进深摆 →
  //   程序报"7 件落在房间外"、参考机位被挤到墙外、渲出来一排巨床。这里只做算术对账。
  const floor = floorFootprint(list);
  if (floor) {
    const near = (a, b) => Math.abs(a - b) <= Math.max(0.25, Math.abs(b) * 0.05);
    if (!(near(floor.fx, scale.room.width) && near(floor.fy, scale.room.depth))) {
      out.push(`「${floor.name}」占地 X=${floor.fx.toFixed(1)}m × Y=${floor.fy.toFixed(1)}m，但 scale 算出的房间是 净宽(X)=${scale.room.width.toFixed(1)}m × 进深(Y)=${scale.room.depth.toFixed(1)}m —— 地面必须铺满净宽×净深（size:[${scale.room.width.toFixed(1)}, ${scale.room.depth.toFixed(1)}, 0.1]、rotZ:0）`);
    }
  }
  return out;
}

// 找出「地面」并算它的**世界占地**（rotZ 90/270 时 X/Y 互换）。name/thin/footprint 三重判据，只认最像的那一件。
export function floorFootprint(boxes = []) {
  const list = Array.isArray(boxes) ? boxes : [];
  const cands = list.filter((b) => {
    const name = String(b?.name || "");
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    if (!s || !c || s.length !== 3 || c.length !== 3 || !s.every(Number.isFinite) || !c.every(Number.isFinite)) return false;
    if (!/地面|地板|地坪|floor/i.test(name)) return false;
    return s[2] <= 0.4 && s[0] >= 2 && s[1] >= 2;
  }).sort((a, b) => (b.size[0] * b.size[1]) - (a.size[0] * a.size[1]));
  const floor = cands[0];
  if (!floor) return null;
  const s = floor.size.map(Number);
  const rot = ((Number(floor.rotZ) || 0) % 180 + 180) % 180;
  return {
    name: String(floor.name || "地面"),
    box: floor,
    fx: Math.abs(rot - 90) < 1e-6 ? s[1] : s[0],
    fy: Math.abs(rot - 90) < 1e-6 ? s[0] : s[1],
  };
}

// 地面占地 vs scale.room：**有矛盾就返回一句人话**（空串＝没问题）。
//   只用于"把它退回给模型改"——不是程序替它排版。
export function roomFrameError(boxes = [], scale = null) {
  const room = scale?.room;
  if (!room || !Number.isFinite(Number(room.width)) || !Number.isFinite(Number(room.depth))) return "";
  const floor = floorFootprint(boxes);
  if (!floor) return "";
  const W = Number(room.width);
  const D = Number(room.depth);
  const near = (a, b) => Math.abs(a - b) <= Math.max(0.25, Math.abs(b) * 0.05);
  if (near(floor.fx, W) && near(floor.fy, D)) return "";
  const swapped = near(floor.fx, D) && near(floor.fy, W);
  const head = `地面「${floor.name}」写成 X=${floor.fx.toFixed(1)}m × Y=${floor.fy.toFixed(1)}m，`
    + `但程序按参考图算出的房间是 净宽(X)=${W.toFixed(1)}m × 进深(Y)=${D.toFixed(1)}m`;
  if (swapped) {
    return `${head}——**X/Y 写反了**：地面必须是 \`"size":[${W.toFixed(1)}, ${D.toFixed(1)}, 0.1]\`、\`rotZ:0\`（X=净宽、Y=进深）；`
      + `同时把每件 center 按 ｜x｜≤${(W / 2).toFixed(1)}、｜y｜≤${(D / 2).toFixed(1)} 核一遍（现在家具是按 Y 当进深摆的，所以只改地面即可，别把家具也转 90°）`;
  }
  return `${head}——地面要铺满净宽×净深：\`"size":[${W.toFixed(1)}, ${D.toFixed(1)}, 0.1]\`、\`rotZ:0\`；`
    + `体量的 center 也必须在 ｜x｜≤${(W / 2).toFixed(1)}、｜y｜≤${(D / 2).toFixed(1)} 之内`;
}

// 兜底（两次都没改对时）：**只处理"纯 X/Y 写反"**——把地面换成 [净宽, 净深, 厚度]、rotZ 0、center 归零。
//   长度/厚度一个数都不改，其他体量一个都不动（它们的坐标本来就按这句话的框架摆）。
export function fixFloorFrame(boxes = [], scale = null) {
  const room = scale?.room;
  if (!room || !Number.isFinite(Number(room.width)) || !Number.isFinite(Number(room.depth))) return null;
  const floor = floorFootprint(boxes);
  if (!floor) return null;
  const W = Number(room.width);
  const D = Number(room.depth);
  const near = (a, b) => Math.abs(a - b) <= Math.max(0.25, Math.abs(b) * 0.05);
  if (near(floor.fx, W) && near(floor.fy, D)) return null;
  if (!(near(floor.fx, D) && near(floor.fy, W))) return null;
  const b = floor.box;
  const thickness = Math.abs(Number(b.size[2])) || 0.1;
  b.size = [Number(W.toFixed(2)), Number(D.toFixed(2)), Number(thickness)];
  b.center = [0, 0, Number(b.center?.[2] ?? -0.05)];
  b.rotZ = 0;
  return { name: floor.name, before: [floor.fx, floor.fy], after: [W, D] };
}

// 外壳：**地面 + 四面墙 + 天花**。实测 job-75a25b：agent 用一块 12×14 的大板顶在 z=3.15 代替"四面通顶瓷砖墙+瓷砖天花"，
//   渲出来房间只有天花板、没有墙。这里只量几何：有大平板、却找不到贴四边的墙 → 如实报。
export function shellWarnings(boxes = []) {
  const list = Array.isArray(boxes) ? boxes : [];
  if (!list.length) return [];
  const dims = (b) => (Array.isArray(b?.size) ? b.size.map(Number) : null);
  const ctr = (b) => (Array.isArray(b?.center) ? b.center.map(Number) : [0, 0, 0]);
  const sane = (b) => {
    const s = dims(b);
    return s && s.length === 3 && fileSane(s);
  };
  const floor = list.filter((b) => sane(b) && dims(b)[2] <= 0.4 && dims(b)[0] >= 2 && dims(b)[1] >= 2)
    .sort((a, b) => dims(b)[0] * dims(b)[1] - dims(a)[0] * dims(a)[1])[0];
  const slabs = list.filter((b) => {
    if (!sane(b)) return false;
    const s = dims(b);
    return s[2] <= 0.5 && s[0] >= 4 && s[1] >= 4 && ctr(b)[2] >= 1.5;
  });
  if (!slabs.length) return [];
  // 贴四边的"墙"：某一维薄（≤0.5m）、够高（≥1.8m）、够长（≥1.5m），且中心落在房间边界附近。
  const bounds = floor
    ? { x0: ctr(floor)[0] - dims(floor)[0] / 2, x1: ctr(floor)[0] + dims(floor)[0] / 2, y0: ctr(floor)[1] - dims(floor)[1] / 2, y1: ctr(floor)[1] + dims(floor)[1] / 2 }
    : null;
  const walls = list.filter((b) => {
    if (!sane(b)) return false;
    const s = dims(b);
    if (s[2] < 1.8) return false;
    // **按世界口径判薄/长**（rotZ 90/270 时局部 X 落到世界 Y）——否则贴左右墙的墙会被当成"没贴边"，误报"只有 1 面"。
    const rot = ((Number(b?.rotZ) || 0) % 180 + 180) % 180;
    const wx = Math.abs(rot - 90) < 1e-6 ? s[1] : s[0];
    const wy = Math.abs(rot - 90) < 1e-6 ? s[0] : s[1];
    const thinX = wx <= 0.5 && wy >= 1.5;
    const thinY = wy <= 0.5 && wx >= 1.5;
    if (!thinX && !thinY) return false;
    if (!bounds) return true;
    const c = ctr(b);
    const nearEdge = (thinX && Math.min(Math.abs(c[0] - bounds.x0), Math.abs(c[0] - bounds.x1)) <= 0.8)
      || (thinY && Math.min(Math.abs(c[1] - bounds.y0), Math.abs(c[1] - bounds.y1)) <= 0.8);
    return nearEdge;
  });
  if (walls.length >= 2) return [];
  return [`「${String(slabs[0]?.name || "平板")}」这类**一整块大平板**（${dims(slabs[0]).map((v) => v.toFixed(1)).join("×")}）顶在 ${ctr(slabs[0])[2].toFixed(1)}m —— 这只能算天花，**不能代表"四面墙"**；贴四边的薄墙一件都没建（或只有 ${walls.length} 面）。房间要分别建四面墙（薄的一维 0.2–0.3m、贴着地面四边），否则渲出来只有一块悬空的天花板`];
}

function fileSane(s) {
  return s.every((v) => Number.isFinite(v) && v > 0 && v < 200);
}

// 把对账的 `missing`（硬缺漏）与 `suspect`（疑似）拼成 warning 文案（**跟现有 warnings 一个路子**：进日志、进返回摘要）。
// 为什么分两档写：硬缺漏＝"既没建、也没交代理由"，要当"病"看；疑似＝纯字面相近、**只提示供人复核**，
//   不能跟真缺漏用同一句（否则又变成"假报"——用户会以为真漏了）。
export function inventoryWarnings(check) {
  const hard = (check?.missing || []).map((name) =>
    `物件清单里显眼的「${name}」在 boxes 里找不到对应体量，也没在 skipped 里交代理由`);
  const soft = (check?.suspect || []).map(([name, box]) =>
    `物件清单里显眼的「${name}」没直接对上，但与体量「${box}」字面相近——**疑似已建**（供人复核，不计入缺漏）`);
  // 数量不足（用户 2026-10-23）：清单数了 N 个、白模同名体量 M 个。
  //   2026-11-03 实障（停尸场拆解间）：清单写"左右各 5 张"（10），白模建了 8 张白布床 + 1 张空台 = 9 件，
  //   与参考图一致（3 列×3 排、正中前景是空台）。**8 只是"同名体量"的数，不是这场的实际总数**——
  //   所以措辞不再断言"少摆了"，改成把两个数摆出来、让人按参考图核总数。
  const short = (check?.short || []).map((s) =>
    `物件清单里「${s.name}」数出 **${s.expected} 个**，白模里**同名**体量 **${s.built} 个**——两个数对不上；`
    + `先按参考图核**总数**（空台/裸台/变体常常另起名字，例：「不锈钢解剖台」），确实少建就补，别靠改名绕过`);
  // 纵深覆盖不足：家具只铺了房间前段（用户 2026-10-23「房间不够深」）。
  const sparse = (check?.sparse || []).map((s) =>
    `「${s.name}」沿纵深只铺了 **${s.span}m**（房间进深 ${s.depth}m）——后半段是空的，**纵深会明显显得不够**；`
    + `按参考图把行距拉开/把房间进深加大（进深 ≥ 层数 ×(家具长 + 行距) + 前景与后景通道）`);
  // 排列不整齐（用户 2026-10-23）：坐标参差 = 同一批家具没落在同一组行/列上。
  const unaligned = (check?.unaligned || []).map((s) =>
    `「${s.name}」有 ${s.n} 件，但坐标落在 **${s.cols} 个横向值 × ${s.rows} 个纵深值**上（${s.cols}×${s.rows}≠${s.n}）——`
    + `**排得不整齐**；同一批家具要共用同一组行/列坐标（同一列 x 相同、同一排 y 相同），别让某一列整体错位`);
  return [...hard, ...soft, ...short, ...sparse, ...unaligned];
}

// **坐标吸附**（程序只做结构对齐，不改内容；用户 2026-10-23：「排列得整齐」）：
//   同一批家具（名字去掉方位后缀后相同）里，坐标应当落在共同的"列 x / 排 y"上。实测 job-d24963：
//   9 张床里有 3 张（中间那列）整体偏了 1m，白模看着就"参差"。这里按 ±0.35m 归簇，把每件吸附到**同簇均值**；
//   散落的小物件（桶/瓶/罐/袋、名字里写着散落/随手/各处）**不动**——它们本来就不该排成行。
//   返回被调整的件数（0＝本来就整齐）。
const SCATTER_LIKE = /(桶|瓶|罐|袋|散落|随处|各处|随手|杂物)/;
export function snapGroupGrid(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const groups = new Map();
  for (const b of list) {
    const name = String(b?.name || "").trim();
    if (!name || SCATTER_LIKE.test(name) || String(b?.preset || "").trim()) continue;
    if (!Array.isArray(b?.center) || b.center.length !== 3) continue;
    if (!b.center.every((v) => Number.isFinite(Number(v)))) continue;
    const base = name.replace(/[-_—]?(左|右|中|前|后|内|外|上|下|一二三四五六七八九十|\d)+(?=$|[-_—])/gu, "").replace(/[-_—]+$/, "").trim() || name;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(b);
  }
  let changed = 0;
  for (const arr of groups.values()) {
    if (arr.length < 3) continue;
    for (const axis of [0, 1]) {
      // 归簇容差**按这一组自己的间距自适应**：容差 = clamp(0.35, 同组相邻间距中位数×0.25, 1.5)。
      //   为什么：3 列床的"排"间距是 5.5m，中间那列偏 1m 也该算"同一排"；而正常相邻的 2.5m 列不会被并掉。
      const raw = arr.map((b) => Number(b.center[axis])).sort((a, b) => a - b);
      const gaps = [];
      for (let i = 1; i < raw.length; i += 1) if (raw[i] - raw[i - 1] > 0.01) gaps.push(raw[i] - raw[i - 1]);
      gaps.sort((a, b) => a - b);
      const med = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
      const tol = Math.max(0.35, Math.min(1.5, med * 0.25));
      const idx = arr.map((b, i) => ({ i, v: Number(b.center[axis]) })).sort((a, b) => a.v - b.v);
      let start = 0;
      for (let k = 1; k <= idx.length; k += 1) {
        if (k < idx.length && idx[k].v - idx[k - 1].v <= tol) continue;
        const seg = idx.slice(start, k);
        if (seg.length > 1) {
          // 吸附到**众数**（出现次数最多的那个坐标），并列时取均值——保住多数件的原位，只把"跑偏的那一列"拉回来。
          const freq = new Map();
          for (const s of seg) freq.set(s.v.toFixed(2), (freq.get(s.v.toFixed(2)) || 0) + 1);
          const best = [...freq.entries()].sort((a, b) => b[1] - a[1]);
          const top = best.filter((x) => x[1] === best[0][1]).map((x) => Number(x[0]));
          const mean = top.reduce((s, v) => s + v, 0) / top.length;
          const target = Number(mean.toFixed(2));
          for (const s of seg) {
            const b = arr[s.i];
            if (Number(b.center[axis]) !== target) {
              const c = [...b.center];
              c[axis] = target;
              b.center = c;
              changed += 1;
            }
          }
        }
        start = k;
      }
    }
  }
  return changed;
}

// **把伸出家具的成排小件收回家具范围内**（控制无 2026-10-23：「断肢已经超出了货架的范围」）：
//   只处理 `preset:array`；找到平面重叠面积最大的那件实体家具当承载物，若阵列超出它 >0.15m，
//   就把阵列**居中到那件家具、长宽收缩到家具范围内**（格数不变，仍是同一批小件）。返回调整件数。
export function fitArraysToSupport(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  // 注意：`space.json` 里的 `size` 是**世界坐标**（渲染时才按 rotZ 折成局部）——
  //   这里**不能再按 rotZ 换轴**，否则货架（0.5×1.8）会被当成 1.8×0.5，阵列就被压扁了（实测踩过）。
  const span = (b) => {
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    if (!c || c.length !== 3 || !c.every(Number.isFinite)) return null;
    const hx = Math.abs(Number(b?.size?.[0]) || 0) / 2;
    const hy = Math.abs(Number(b?.size?.[1]) || 0) / 2;
    return { x: [c[0] - hx, c[0] + hx], y: [c[1] - hy, c[1] + hy], z: [c[2] - Math.abs(Number(b?.size?.[2]) || 0) / 2, c[2] + Math.abs(Number(b?.size?.[2]) || 0) / 2], hx, hy };
  };
  let fixed = 0;
  for (const b of list) {
    if (String(b?.preset || "").trim() !== "array") continue;
    const A = span(b);
    if (!A) continue;
    // 承载物＝**平面中心最近**、且竖向有重叠的实体家具（不用"重叠面积最大"：阵列横过来时会误判到旁边的床上）。
    let best = null;
    let bestDist = Infinity;
    for (const o of list) {
      if (o === b || String(o?.preset || "").trim()) continue;
      // 按"名字结尾"判建筑（"…墙边…架"是家具，不是墙）。
      if (/(墙|楼|地面|地板|天花|吊顶|顶棚|屋顶)([-_—]?(左|右|中|前|后|内|外|段|面|\d)+)?$/.test(String(o?.name || ""))) continue;
      const S = span(o);
      if (!S) continue;
      const oz = Math.min(A.z[1], S.z[1]) - Math.max(A.z[0], S.z[0]);
      if (oz <= 0) continue;
      const cx = (S.x[0] + S.x[1]) / 2;
      const cy = (S.y[0] + S.y[1]) / 2;
      const dist = Math.hypot(cx - (A.x[0] + A.x[1]) / 2, cy - (A.y[0] + A.y[1]) / 2);
      if (dist < bestDist) { bestDist = dist; best = S; }
    }
    if (!best || bestDist > 2.0) continue;
    const sw = best.x[1] - best.x[0];
    const sd = best.y[1] - best.y[0];
    const arrLongSize = Math.max(A.x[1] - A.x[0], A.y[1] - A.y[0]);
    // **阵列本身就是一件家具**（例："墙边摆满断肢的金属架"整排 12m）→ 不按"小件收进家具"处理，
    //   否则会被就近塞进旁边的床上（实测风险）。
    if (arrLongSize > Math.max(sw, sd) * 1.5) continue;
    // 阵列沿**承载家具的长轴**摆：长边 ≤ 家具长边−0.2，短边 ≤ 家具短边−0.1（都是世界尺寸）。
    const long = Math.max(sw, sd);
    const short = Math.min(sw, sd);
    const arrLong = Math.max(A.x[1] - A.x[0], A.y[1] - A.y[0]);
    const arrShort = Math.min(A.x[1] - A.x[0], A.y[1] - A.y[0]);
    const wantLong = Math.min(arrLong, Math.max(0.2, long - 0.2));
    const wantShort = Math.min(arrShort, Math.max(0.1, short - 0.1));
    const alongX = sw >= sd;
    const cx = Number(((best.x[0] + best.x[1]) / 2).toFixed(2));
    const cy = Number(((best.y[0] + best.y[1]) / 2).toFixed(2));
    const nx = alongX ? wantLong : wantShort;
    const ny = alongX ? wantShort : wantLong;
    const changedHere = Math.abs(Number(b.size[0]) - nx) > 0.01 || Math.abs(Number(b.size[1]) - ny) > 0.01
      || Math.abs(Number(b.center[0]) - cx) > 0.01 || Math.abs(Number(b.center[1]) - cy) > 0.01;
    const sz = Math.abs(Number(b.size?.[2]) || 0);
    b.center = [cx, cy, Number(b.center[2])];
    b.size = [Number(nx.toFixed(2)), Number(ny.toFixed(2)), sz];
    if (changedHere) fixed += 1;
  }
  return fixed;
}

// **skipped 里交代过"不建"的东西，就不许再出现在 boxes 里**（用户 2026-10-23：「这不还是多了一个吗」）：
//   模型常一边在 skipped 写理由、一边又把它建出来 —— 这自相矛盾。程序按"交代不建"为准，把它去掉并记一条。
export function dropSkippedBoxes(boxes, skipped) {
  const list = Array.isArray(boxes) ? boxes : [];
  const noBuild = (Array.isArray(skipped) ? skipped : []).map((s) => String(s?.name || "").trim()).filter(Boolean);
  const dropped = [];
  const kept = list.filter((b) => {
    const name = String(b?.name || "").trim();
    const hit = noBuild.find((n) => n === name);
    if (hit) { dropped.push(name); return false; }
    return true;
  });
  return { boxes: kept, dropped };
}

// **贴墙的长条必须顺着墙**（用户 2026-10-23：「义体架还是横出来的」）：
//   在 space.json 里 `size` 就是**世界足迹**（渲染时按 rotZ 折成局部再转回来，足迹不变），
//   所以"贴着左/右墙却写成 12×0.5（长在左右）"就是真的横在屋里。这里直接把 X/Y 换过来——
//   只动尺寸、不动中心与朝向（rotZ 保留，正面仍朝室内）。贴在前后墙的长条同理要"长在左右"。
//   判据纯几何：长宽比 ≥1.8、且中心离某面墙 ≤0.8m。返回调整件数。
export function alignWallRuns(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const floor = list.find((b) => /(地面|地板|floor)/i.test(String(b?.name || "")));
  const fc = Array.isArray(floor?.center) ? floor.center.map(Number) : null;
  const fs = Array.isArray(floor?.size) ? floor.size.map(Number) : null;
  if (!fc || !fs) return 0;
  const x0 = fc[0] - Math.abs(fs[0]) / 2;
  const x1 = fc[0] + Math.abs(fs[0]) / 2;
  const y0 = fc[1] - Math.abs(fs[1]) / 2;
  const y1 = fc[1] + Math.abs(fs[1]) / 2;
  let fixed = 0;
  for (const b of list) {
    const name = String(b?.name || "");
    if (/(墙|楼|地面|地板|天花|吊顶|顶棚|屋顶)([-_—]?(左|右|中|前|后|内|外|段|面|\d)+)?$/.test(name)) continue;
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map((v) => Math.abs(Number(v))) : null;
    if (!c || c.length !== 3 || !s || s.length !== 3 || !s.every(Number.isFinite)) continue;
    if (s[0] < 0.05 || s[1] < 0.05) continue;
    const longX = s[0] / s[1] >= 1.8;
    const longY = s[1] / s[0] >= 1.8;
    if (!longX && !longY) continue;
    const gaps = [
      { gap: c[0] - s[0] / 2 - x0, side: "L" },
      { gap: x1 - c[0] - s[0] / 2, side: "R" },
      { gap: c[1] - s[1] / 2 - y0, side: "F" },
      { gap: y1 - c[1] - s[1] / 2, side: "B" },
    ].sort((a, b2) => a.gap - b2.gap)[0];
    if (!(gaps.gap <= 0.8)) continue;
    const wantLongAlongY = gaps.side === "L" || gaps.side === "R";
    const wrong = (wantLongAlongY && longX) || (!wantLongAlongY && longY);
    if (!wrong) continue;
    b.size = [s[1], s[0], s[2]];
    fixed += 1;
  }
  return fixed;
}

// **把"一整面墙的阵列"拆成沿墙排列的单元**（用户 2026-10-23：「这不是横着一排吗…应该是两侧贴墙成列」）：
//   `array` 的语义是"一面格子墙"（每格向室内凸），拿它当整面货架只会渲成一排横板。
//   这里按几何拆分：世界长边 > 5m 且贴墙的阵列 → 拆成 k 个单元（每个 ~2m），沿墙排开、名字加 -1/-2…
//   只改结构（个数/尺寸/位置），不新建别的东西。返回拆出来的单元总数（0＝没动）。
export function splitLongArrays(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const floor = list.find((b) => /(地面|地板|floor)/i.test(String(b?.name || "")));
  const fc = Array.isArray(floor?.center) ? floor.center.map(Number) : null;
  const fs = Array.isArray(floor?.size) ? floor.size.map(Number) : null;
  if (!fc || !fs) return 0;
  const x0 = fc[0] - Math.abs(fs[0]) / 2;
  const x1 = fc[0] + Math.abs(fs[0]) / 2;
  const y0 = fc[1] - Math.abs(fs[1]) / 2;
  const y1 = fc[1] + Math.abs(fs[1]) / 2;
  const out = [];
  let made = 0;
  for (const b of list) {
    if (String(b?.preset || "").trim() !== "array") { out.push(b); continue; }
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map((v) => Math.abs(Number(v))) : null;
    if (!c || c.length !== 3 || !s || s.length !== 3 || !s.every(Number.isFinite)) { out.push(b); continue; }
    const along = s[0] >= s[1] ? "x" : "y";
    const long = Math.max(s[0], s[1]);
    if (long <= 5) { out.push(b); continue; }
    // 只在贴墙时拆（房间中间的长条阵列不动）
    const gapL = c[0] - s[0] / 2 - x0;
    const gapR = x1 - c[0] - s[0] / 2;
    const gapF = c[1] - s[1] / 2 - y0;
    const gapB = y1 - c[1] - s[1] / 2;
    if (Math.min(gapL, gapR, gapF, gapB) > 0.9) { out.push(b); continue; }
    const unit = 2.0;
    const k = Math.max(2, Math.round(long / unit));
    const seg = long / k;
    for (let i = 0; i < k; i += 1) {
      const off = -long / 2 + seg * (i + 0.5);
      const nb = JSON.parse(JSON.stringify(b));
      nb.name = `${String(b.name)}-${i + 1}`;
      nb.center = [c[0] + (along === "x" ? off : 0), c[1] + (along === "y" ? off : 0), c[2]];
      nb.size = [along === "x" ? seg : s[0], along === "y" ? seg : s[1], s[2]];
      nb.cols = Math.max(2, Math.round((Number(b.cols) || 6) / k));
      out.push(nb);
      made += 1;
    }
  }
  if (made) {
    boxes.length = 0;
    boxes.push(...out);
  }
  return made;
}

// **长货架/柜必须按单元拆开**（用户 2026-10-27：「两边货架直接变成了横着的墙」）：
//   实测 previs:space 把"两侧各一整排货架"写成**一个 12m 长、带 asset 的盒子**；
//   模型按整段长度做非等比拉伸 → 渲染出来就是一整面横墙，层板被拉成横条。
//   这里只做结构：世界长边 > 4m、另一条水平边 ≤1.2m（像货架/柜）、且有 asset 或名字是架/柜 →
//   沿长边拆成 k 个单元（每约 1.8m），尺寸/颜色/asset/rotZ 原样保留，名字加 -1/-2…
//   不改"有什么、在哪、什么颜色"——只把一整条拆成能看出层格的几件。
export function splitLongRacks(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const out = [];
  let made = 0;
  for (const b of list) {
    const preset = String(b?.preset || "").trim();
    const name = String(b?.name || "");
    const asset = String(b?.asset || "");
    const looksRack = /bookcase|shelf|rack|cabinet/i.test(asset) || /货架|标本架|置物架|书架|储物架|架子|货柜|衣柜|书柜/.test(name);
    if (preset || !looksRack) { out.push(b); continue; }
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map((v) => Math.abs(Number(v))) : null;
    if (!c || c.length !== 3 || !s || s.length !== 3 || !s.every(Number.isFinite)) { out.push(b); continue; }
    // 世界长边：rotZ 是 90°/270° 时，局部 X 落到世界 Y。
    const rot = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    const swap = Math.abs(rot - 90) < 1e-6 || Math.abs(rot - 270) < 1e-6;
    const along = swap ? (s[1] >= s[0] ? 1 : 0) : (s[0] >= s[1] ? 0 : 1);
    const long = s[along];
    const thin = s[along === 0 ? 1 : 0];
    // 货架/柜**不在这里拆碎**：白模侧对货架类 asset 改成「等比缩放 + 复制拼接」（whitemodel._is_rack_asset），
    //   一个 3.33m 的盒子会在渲染时变成一排 3 格货架，而不是被拉成一面墙。盒子保持 agent 给的整段尺寸。
    if (long <= 4 || thin > 1.2 || s[2] < 1.0) { out.push(b); continue; }
    const unit = 1.8;
    const k = Math.max(2, Math.round(long / unit));
    const seg = long / k;
    // **拆的是局部轴，偏移要走世界轴**（实障 job-75a25b 2026-10-27）：rotZ=90/270 时局部 X 落到世界 Y，
    //   如果还沿世界 X 偏移，两排标本架会被拆成一串横穿房间的薄片——渲染出来就是"一面横墙"。
    const worldAxis = along === 0 ? (swap ? 1 : 0) : (swap ? 0 : 1);
    for (let i = 0; i < k; i += 1) {
      const off = -long / 2 + seg * (i + 0.5);
      const nb = JSON.parse(JSON.stringify(b));
      nb.name = `${name}-${i + 1}`;
      nb.center = [c[0] + (worldAxis === 0 ? off : 0), c[1] + (worldAxis === 1 ? off : 0), c[2]];
      nb.size = along === 0 ? [seg, s[1], s[2]] : [s[0], seg, s[2]];
      out.push(nb);
      made += 1;
    }
  }
  if (made) {
    boxes.length = 0;
    boxes.push(...out);
  }
  return made;
}

// 给**朝向轮**用的"问题清单"（世界语义，跟 space.json 一致）：只列朝向/越界类问题，不碰内容。
export function orientationIssues(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const floor = list.find((b) => /(地面|地板|floor)/i.test(String(b?.name || "")));
  const fc = Array.isArray(floor?.center) ? floor.center.map(Number) : null;
  const fs = Array.isArray(floor?.size) ? floor.size.map(Number) : null;
  if (!fc || !fs) return [];
  const x0 = fc[0] - Math.abs(fs[0]) / 2;
  const x1 = fc[0] + Math.abs(fs[0]) / 2;
  const y0 = fc[1] - Math.abs(fs[1]) / 2;
  const y1 = fc[1] + Math.abs(fs[1]) / 2;
  const out = [];
  for (const b of list) {
    const name = String(b?.name || "?");
    if (/(墙|楼|地面|地板|天花|吊顶|顶棚|屋顶)([-_—]?(左|右|中|前|后|内|外|段|面|\d)+)?$/.test(name)) continue;
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map((v) => Math.abs(Number(v))) : null;
    if (!c || c.length !== 3 || !s || s.length !== 3 || !s.every(Number.isFinite)) continue;
    if (s[0] < 0.05 || s[1] < 0.05) continue;
    const gaps = [
      { gap: c[0] - s[0] / 2 - x0, n: [1, 0], side: "左墙", par: "Y", want: 90 },
      { gap: x1 - c[0] - s[0] / 2, n: [-1, 0], side: "右墙", par: "Y", want: 270 },
      { gap: c[1] - s[1] / 2 - y0, n: [0, 1], side: "前墙", par: "X", want: 0 },
      { gap: y1 - c[1] - s[1] / 2, n: [0, -1], side: "后墙", par: "X", want: 180 },
    ].sort((a, b2) => a.gap - b2.gap)[0];
    const outside = Math.max(0, x0 - c[0], c[0] - x1, y0 - c[1], c[1] - y1);
    if (outside > 0.5) out.push(`「${name}」中心 [${c[0]},${c[1]}] 在房间地面之外（X ${x0.toFixed(1)}~${x1.toFixed(1)}、Y ${y0.toFixed(1)}~${y1.toFixed(1)}）`);
    if (gaps.gap > 0.8) continue;
    // **世界长边**要看 rotZ：rotZ 90/270 时局部 X 落到世界 Y（以前只看 s[0]/s[1]，
    //   把"沿墙摆好的货架"误报成"横过来了"，agent 会照这条去改，越改越像一面墙——2026-10-28 实障）。
    const rz0 = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    const swap = rz0 === 90 || rz0 === 270;
    const wx = swap ? s[1] : s[0];
    const wy = swap ? s[0] : s[1];
    const ratio = wx / wy;
    const longX = ratio >= 1.8;
    const longY = 1 / ratio >= 1.8;
    if ((gaps.par === "Y" && longX) || (gaps.par === "X" && longY)) {
      out.push(`「${name}」贴${gaps.side}，但长边是${longX ? "左右 X" : "纵深 Y"}向（应沿墙、平行于 ${gaps.par}）`);
    }
    const rz = rz0;
    const rad = (rz * Math.PI) / 180;
    const dot = Math.sin(rad) * gaps.n[0] + Math.cos(rad) * gaps.n[1];
    if (dot < 0.5) out.push(`「${name}」贴${gaps.side}，但 rotZ=${rz} 的正面没朝室内（应 rotZ=${gaps.want}）`);
  }
  return out;
}

// **躺/坐的人必须有"承载面"**（用户 2026-10-23：「角色还在地上躺着呢」）：
//   槽位 pos[2]=0 但脚下正好有家具（床/台/凳）时，把承载面抬到那件家具的顶面；
//   已经写了非 0 高度就尊重 agent 的值。程序只做几何吸附，不猜"他该躺在哪"。
const LYING_OR_SIT = /(lie|躺|趴|sit|坐)/i;
export function snapSlotsToSupport(boxes, slots) {
  const list = Array.isArray(boxes) ? boxes : [];
  let fixed = 0;
  for (const s of (Array.isArray(slots) ? slots : [])) {
    if (!LYING_OR_SIT.test(String(s?.pose || ""))) continue;
    const p = Array.isArray(s?.pos) ? s.pos.map(Number) : null;
    if (!p || p.length !== 3 || !p.every(Number.isFinite)) continue;
    if (Math.abs(p[2]) > 0.05) continue;             // 已经给了承载面高度 → 不动
    let top = null;
    for (const b of list) {
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!c || c.length !== 3) continue;
      const hx = Math.abs(Number(b?.size?.[0]) || 0) / 2;
      const hy = Math.abs(Number(b?.size?.[1]) || 0) / 2;
      const topZ = c[2] + Math.abs(Number(b?.size?.[2]) || 0) / 2;
      if (Math.abs(p[0] - c[0]) > hx || Math.abs(p[1] - c[1]) > hy) continue;
      if (topZ <= 0.15 || topZ > 1.2) continue;      // 地面/天花板/高柜不算承载面
      top = top == null ? topZ : Math.max(top, topZ);
    }
    if (top == null) {
      // 脚下什么都没有（人会躺在地上）→ 放到**最近的、顶面在 0.15~1.2m、面积够站人/躺人**的那件家具上。
      let best = null;
      let bestD = Infinity;
      for (const b of list) {
        const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
        if (!c || c.length !== 3) continue;
        const hx = Math.abs(Number(b?.size?.[0]) || 0) / 2;
        const hy = Math.abs(Number(b?.size?.[1]) || 0) / 2;
        const topZ = c[2] + Math.abs(Number(b?.size?.[2]) || 0) / 2;
        if (topZ <= 0.15 || topZ > 1.2) continue;
        if (hx * hy * 4 < 0.6) continue;            // 太小的东西（桶/盒）不算能躺
        const d = Math.hypot(c[0] - p[0], c[1] - p[1]);
        if (d < bestD) { bestD = d; best = { c, topZ, hx, hy }; }
      }
      if (!best || bestD > 4.0) continue;
      s.pos = [Number(best.c[0].toFixed(2)), Number(best.c[1].toFixed(2)), Number(best.topZ.toFixed(2))];
      fixed += 1;
      continue;
    }
    s.pos = [p[0], p[1], Number(top.toFixed(2))];
    fixed += 1;
  }
  return fixed;
}

// **机位锚点**（用户 2026-10-30：「机位能不能锁定某个物体，然后拉远/靠近、抬高/降低」）。
//   模型不再自由填 pos/lookAt（那只能猜，实障 8mm 超广角、机位贴墙、对着空地拍出"白屏"），
//   而是给「锁定哪件体量 + 距离 / 高度 / 方位角 / 焦段」，**由程序按体量中心算出 pos/lookAt**，并卡死范围：
//     距离 1.5–8m、高度 0.6–2.2m、焦段 18–35mm（室内）。name 对不上就如实记，不猜、不吸附到别的物体。
//   没写 target 的机位保持原样（老口径仍可用），只把焦段夹到 12–50mm 并记一条修正。
export function resolveCameraAnchors(boxes, cameras) {
  const list = Array.isArray(boxes) ? boxes : [];
  const byName = new Map();
  for (const b of list) {
    const name = String(b?.name || b?.label || "").trim();
    if (name && !byName.has(name)) byName.set(name, b);
  }
  const fixed = [];
  const unknown = [];
  const clamped = [];
  const out = (Array.isArray(cameras) ? cameras : []).map((c) => {
    const target = String(c?.target ?? c?.anchor ?? "").trim();
    const lensNum = Number(c?.lens);
    if (!target) {
      const lens = Number.isFinite(lensNum) ? Math.min(50, Math.max(12, lensNum)) : 24;
      if (Number.isFinite(lensNum) && lens !== lensNum) clamped.push({ id: c?.id, from: lensNum, to: lens });
      return { ...c, lens };
    }
    const box = byName.get(target) || list.find((b) => String(b?.name || b?.label || "").includes(target));
    if (!box) { unknown.push({ id: c?.id, target }); return { ...c, lens: Number.isFinite(lensNum) ? lensNum : 24 }; }
    const center = Array.isArray(box.center) ? box.center.map(Number) : [0, 0, 0];
    const dist = Math.min(8, Math.max(1.5, Number(c?.dist) || 3.5));
    const height = Math.min(2.2, Math.max(0.6, Number(c?.height) || 1.6));
    const lens = Math.min(35, Math.max(18, Number.isFinite(lensNum) ? lensNum : 24));
    const yawDeg = Number(c?.yaw) || 0;
    const yaw = (yawDeg * Math.PI) / 180;
    // 约定：yaw=0 时相机在物体**前方**（-Y 侧，与"前墙在 y=-净深/2"一致），绕物体顺时针转。
    const pos = [
      Number((center[0] + Math.sin(yaw) * dist).toFixed(3)),
      Number((center[1] - Math.cos(yaw) * dist).toFixed(3)),
      Number(height.toFixed(3)),
    ];
    const aimZ = Math.min(2.2, Math.max(0.3, center[2] + (Number(c?.aimZ) || 0.9)));
    const lookAt = [center[0], center[1], Number(aimZ.toFixed(3))];
    fixed.push({ id: c?.id, target, dist, height, yaw: yawDeg, lens });
    return { ...c, pos, lookAt, lens, anchor: { target, dist, height, yaw: yawDeg } };
  });
  return { cameras: out, fixed, unknown, clamped };
}

// **机位 / 站位的落点几何修正**（2026-11-02 实障，用户："深挖原因，不要盲目改"）：
//   锚点换算只夹 dist/height/lens，**不检查算出来的点落在什么里面**。仓库实测：
//   · cam-C 锁「右侧义体堆」dist=1.5 yaw=180 → 相机正落在「前墙」实体里，渲出整幅白屏；
//   · 女主站位 [2.2,-0.8,1.1] 落在「右侧义体堆」内部（人埋在堆里、脚还悬空 1.1m）。
//   这里只做几何：机位沿"目标←机位"方向退到第一个空点；站位抬到所在体量的顶面（太高就落地）。
//   不改 target / 焦段 / 表演判断，修了哪些逐条记日志。
function boxInfo(b) {
  const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
  const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
  if (!c || !s || c.length !== 3 || s.length !== 3 || !c.every(Number.isFinite) || !s.every(Number.isFinite)) return null;
  let hx = Math.abs(s[0]) / 2;
  let hy = Math.abs(s[1]) / 2;
  const rz = (((Number(b.rotZ) || 0) % 360) + 360) % 360;
  if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
  return { name: String(b?.name || ""), c, hx, hy, hz: Math.abs(s[2]) / 2, top: c[2] + Math.abs(s[2]) / 2 };
}

function pointInsideBox(p, bi, pad = 0.05) {
  return Math.abs(p[0] - bi.c[0]) <= bi.hx + pad
    && Math.abs(p[1] - bi.c[1]) <= bi.hy + pad
    && p[2] >= bi.c[2] - bi.hz - pad && p[2] <= bi.c[2] + bi.hz + pad;
}

export function fixPlacementGeometry(boxes, cameras, slots) {
  const list = (Array.isArray(boxes) ? boxes : []).map(boxInfo).filter(Boolean);
  const solids = list.filter((b) => !/地面|天花/.test(b.name));
  const floor = list.find((b) => /地面/.test(b.name))
    || list.reduce((a, b) => (b.hx * b.hy > (a ? a.hx * a.hy : 0) ? b : a), null);
  const fixed = [];
  // 机的"在室内"要卡高度（离地 ≥0.15）；人的"在室内"只卡 X/Y 平面（站地面时 z=0）。
  const inRoomXZ = (p) => {
    if (!floor) return true;
    return p[0] >= floor.c[0] - floor.hx + 0.15 && p[0] <= floor.c[0] + floor.hx - 0.15
      && p[1] >= floor.c[1] - floor.hy + 0.15 && p[1] <= floor.c[1] + floor.hy - 0.15;
  };
  const inRoom = (p) => inRoomXZ(p) && p[2] >= 0.15 && p[2] <= floor.top + 2.6;
  const blocked = (p) => solids.some((b) => pointInsideBox(p, b));
  // 最近的可站空地（网格搜）：堆贴着墙、四个候选点全被挡时，兜底把人放到通道里。
  const nearestFree = (p, step = 0.25) => {
    if (!floor) return null;
    let best = null;
    let bestD = Infinity;
    for (let x = floor.c[0] - floor.hx + 0.35; x <= floor.c[0] + floor.hx - 0.35; x += step) {
      for (let y = floor.c[1] - floor.hy + 0.35; y <= floor.c[1] + floor.hy - 0.35; y += step) {
        const q = [Number(x.toFixed(2)), Number(y.toFixed(2)), 0];
        if (blocked(q) || !inRoomXZ(q)) continue;
        const d = Math.hypot(x - p[0], y - p[1]);
        if (d < bestD) { bestD = d; best = q; }
      }
    }
    return best;
  };

  for (const cam of (Array.isArray(cameras) ? cameras : [])) {
    const p = Array.isArray(cam?.pos) ? cam.pos.map(Number) : null;
    const t = Array.isArray(cam?.lookAt) ? cam.lookAt.map(Number) : null;
    if (!p || !t || !p.every(Number.isFinite) || !t.every(Number.isFinite)) continue;
    if (!blocked(p) && inRoom(p)) continue;
    const dx = p[0] - t[0]; const dy = p[1] - t[1]; const dz = p[2] - t[2];
    const len = Math.hypot(dx, dy, dz) || 1;
    let placed = null;
    for (let d = Math.min(len, 7); d >= 0.8; d -= 0.2) {
      const q = [t[0] + (dx / len) * d, t[1] + (dy / len) * d, t[2] + (dz / len) * d];
      if (!blocked(q) && inRoom(q)) { placed = q; break; }
    }
    if (!placed) {
      const q = [t[0], t[1] - 0.8, Math.max(1.2, Math.min(2.0, t[2] + 0.4))];
      if (!blocked(q) && inRoom(q)) placed = q;
    }
    if (!placed) continue;
    cam.pos = placed.map((v) => Number(v.toFixed(2)));
    fixed.push({ kind: "camera", id: String(cam.id || ""), from: p, to: cam.pos, why: "机位落进体量或出界 → 沿视线退到空间内的点" });
  }

  for (const s of (Array.isArray(slots) ? slots : [])) {
    const p = Array.isArray(s?.pos) ? s.pos.map(Number) : null;
    if (!p || !p.every(Number.isFinite)) continue;
    const hit = solids.find((b) => pointInsideBox(p, b, 0));
    if (hit) {
      // 落在"堆/垛/堆体"里：人不是要站到堆顶上，而是挪到堆旁边的地面。
      //   方向要**朝房间中心**那一侧找空位（实障：堆贴着右墙时，往"远离堆中心"一侧挪会直接挪到墙外）。
      if (/堆|垛/.test(hit.name)) {
        const cx = floor ? floor.c[0] : 0;
        const cy = floor ? floor.c[1] : 0;
        const cands = [
          [hit.c[0] + Math.sign(cx - hit.c[0] || -1) * (hit.hx + 0.45), p[1], 0],
          [p[0], hit.c[1] + Math.sign(cy - hit.c[1] || -1) * (hit.hy + 0.45), 0],
          [hit.c[0] - Math.sign(cx - hit.c[0] || -1) * (hit.hx + 0.45), p[1], 0],
          [p[0], hit.c[1] - Math.sign(cy - hit.c[1] || -1) * (hit.hy + 0.45), 0],
        ].map((q) => q.map((v) => Number(v.toFixed(2))));
        const ok = cands.find((q) => inRoomXZ(q) && !blocked(q));
        s.pos = ok || nearestFree(p) || [p[0], p[1], 0];
      } else if (hit.top <= 1.5) {
        s.pos = [p[0], p[1], Number((hit.top + 0.02).toFixed(2))];
      } else {
        s.pos = [p[0], p[1], 0];
      }
      fixed.push({ kind: "slot", id: String(s.id || ""), who: String(s.occupant || ""), from: p, to: s.pos, why: `站位落在「${hit.name}」内` });
      continue;
    }
    if (p[2] > 0.05) {
      const support = list.find((b) => Math.abs(b.top - p[2]) <= 0.12
        && Math.abs(p[0] - b.c[0]) <= b.hx + 0.05 && Math.abs(p[1] - b.c[1]) <= b.hy + 0.05);
      if (!support) {
        s.pos = [p[0], p[1], 0];
        fixed.push({ kind: "slot", id: String(s.id || ""), who: String(s.occupant || ""), from: p, to: s.pos, why: "站位悬空（脚下没有承载面）→ 落地" });
      }
    }
  }
  return { fixed };
}


// **角色 ↔ 体量的结构绑定**（用户 2026-10-28 B8-3：角色躺在"中中床"上，剧本指的却是"前中那张解剖台"）。
//   slots 可以写 `on`＝体量名（逐字取 space.json）。程序只做几何核对与吸附：
//     ① 名字在 boxes 里找不到 → 如实记一条（不静默放行，让复核/人看到）；
//     ② 找到了但 pos 的 x/y 不在这件体量的占地内 → 吸到体量中心；z 抬到顶面（人踩/躺/坐在上面）。
//   "该在哪张台"仍是内容判断（原文/参考图），程序不替它选；它只保证"写了哪件，就真的在哪件上"。
export function bindSlotsToAnchors(boxes, slots) {
  const list = Array.isArray(boxes) ? boxes : [];
  const byName = new Map();
  for (const b of list) {
    const name = String(b?.name || "").trim();
    if (name && !byName.has(name)) byName.set(name, b);
  }
  let fixed = 0;
  const unknown = [];
  for (const s of (Array.isArray(slots) ? slots : [])) {
    const on = String(s?.on || "").trim();
    if (!on) continue;
    const b = byName.get(on);
    if (!b) { unknown.push({ id: String(s?.id || ""), on }); continue; }
    const c = Array.isArray(b.center) ? b.center.map(Number) : null;
    const sz = Array.isArray(b.size) ? b.size.map(Number) : null;
    if (!c || !sz || c.length !== 3 || sz.length !== 3 || !c.every(Number.isFinite) || !sz.every(Number.isFinite)) continue;
    let hx = Math.abs(sz[0]) / 2;
    let hy = Math.abs(sz[1]) / 2;
    const rz = (((Number(b.rotZ) || 0) % 360) + 360) % 360;
    if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
    const top = c[2] + Math.abs(sz[2]) / 2;
    const p = Array.isArray(s.pos) ? s.pos.map(Number) : null;
    if (!p || p.length !== 3 || !p.every(Number.isFinite)) continue;
    const nextX = Math.abs(p[0] - c[0]) <= hx + 0.05 ? p[0] : c[0];
    const nextY = Math.abs(p[1] - c[1]) <= hy + 0.05 ? p[1] : c[1];
    const nextZ = Math.max(p[2], top);
    if (Math.abs(nextX - p[0]) > 1e-6 || Math.abs(nextY - p[1]) > 1e-6 || Math.abs(nextZ - p[2]) > 0.02) {
      s.pos = [Number(nextX.toFixed(2)), Number(nextY.toFixed(2)), Number(nextZ.toFixed(2))];
      fixed += 1;
    }
  }
  return { fixed, unknown };
}

// 结构校验（**只判形状**）：白模盒子 + 机位/站位。返回 { ok, errors }。
export function validatePrevisSpace(data) {
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, errors: ["必须是一个 JSON 对象"] };
  const boxes = Array.isArray(data.boxes) ? data.boxes : null;
  if (!boxes) errors.push("boxes 必须是数组（白模的空间体：地面/墙/屏…）");
  else if (!boxes.length) errors.push("boxes 是空的（至少要有一个地面）");
  else boxes.forEach((b, i) => {
    if (!String(b?.name || "").trim()) errors.push(`boxes[${i}] 缺 name`);
    if (!num3(b?.center)) errors.push(`boxes[${i}]（${b?.name || "?"}）的 center 必须是 3 个数字 [x,y,z]`);
    if (!num3(b?.size)) errors.push(`boxes[${i}]（${b?.name || "?"}）的 size 必须是 3 个数字 [X,Y,Z]（全尺寸，不是半尺寸）`);
    if (b?.rotZ != null && !Number.isFinite(Number(b.rotZ))) errors.push(`boxes[${i}]（${b?.name || "?"}）的 rotZ 必须是数字（绕竖轴旋转的角度，单位度；不转就留空）`);
    if (b?.rotX != null && !Number.isFinite(Number(b.rotX))) errors.push(`boxes[${i}]（${b?.name || "?"}）的 rotX 必须是数字（绕横轴倾斜的角度，单位度；不斜就留空）`);
    if (b?.shape != null && !["box", "cylinder"].includes(String(b.shape))) errors.push(`boxes[${i}]（${b?.name || "?"}）的 shape 只能是 box / cylinder（实际「${b.shape}」）`);
    if (b?.asset != null && !String(b.asset).trim()) errors.push(`boxes[${i}]（${b?.name || "?"}）的 asset 要么不写、要么写材料里给的模型名（不许留空）`);
    if (b?.emit != null && !Number.isFinite(Number(b.emit))) errors.push(`boxes[${i}]（${b?.name || "?"}）的 emit 必须是数字（自发光强度；不发光就不写）`);
    // 可动件（2026-11-03）：pivot 是世界坐标合页点；spin 每条要有秒(t)与度(deg)。写错不静默——否则门会"焊死"。
    if (b?.pivot != null && !num3(b.pivot)) errors.push(`boxes[${i}]（${b?.name || "?"}）的 pivot 必须是 3 个数字 [x,y,z]（合页/转轴的世界坐标点）`);
    if (b?.spin != null) {
      if (!Array.isArray(b.spin) || !b.spin.length) {
        errors.push(`boxes[${i}]（${b?.name || "?"}）的 spin 必须是非空数组 [{t,deg}]（秒/度）`);
      } else if (b.spin.some((k) => !Number.isFinite(Number(k?.t)) || !Number.isFinite(Number(k?.deg)))) {
        errors.push(`boxes[${i}]（${b?.name || "?"}）的 spin 每条都要有数字 t（秒）和 deg（度）`);
      }
    }
  });
  // 机位/站位由各自的 agent 单独产出、单独校验（用户 2026-10-24 拆分），体量校验不再要求它们非空。
  return { ok: errors.length === 0, errors };
}

// 上一轮的**白模渲染图**：优先取归档目录 `render.round<上一轮号>/`，找不到才回退当前 `render/`。
// 为什么要专门取归档（这是"让 agent 看得见自己上一轮做成什么样"的关键）：
//   `render/` **每轮都会被覆盖**——只读 `render/` 的话，第 3 轮拿到的"上一轮图"其实已经被第 2 轮顶掉；
//   只有 tools/previs-run.mjs 加 `--rounds` 后归档的 `render.round<N>/` 才**真的是那一轮**的图。
//   实测踩过的坑：不给图时，三轮只是换说法重复（`cam-B` 每轮都被「波纹铁皮墙面」挡住、角色「阿萤」每轮都嵌在「废品堆」里）。
// 为什么张数封顶 4：图比文字贵得多，机位一多全塞进去会把上下文顶爆；按机位 id 排序取前 4 张，
//   足够 agent 判"机位有没有被挡/糊满、每块体量能不能认出是什么"。
async function prevRoundRenders(jobId, key, round) {
  const camPngs = async (dirRel) => {
    let files = [];
    try { files = await fs.readdir(stateFile(jobId, dirRel)); } catch { return []; }
    // 只要机位白模图，不要同目录的 `-depth.png`（深度图是给下游合成当结构条件用的，喂给 agent 只会白占额度）。
    return files.filter((f) => /\.png$/i.test(f) && !/-depth\.png$/i.test(f)).sort();
  };
  // 归档目录按**轮号数字**排序（"render.round2" 必须排在 "render.round10" 前面——纯字符串序会排反）。
  let archives = [];
  try {
    archives = (await fs.readdir(stateFile(jobId, `scene3d/${key}`)))
      .filter((d) => /^render\.round\d+$/.test(d))
      .map((d) => ({ d, n: Number(d.slice("render.round".length)) }))
      .sort((a, b) => a.n - b.n);
  } catch { archives = []; }

  // 轮号从调用链拿（ctx.round）。有可靠轮号 → 精确锁 `render.round<上一轮号>`；
  //   没有可靠轮号 → 按目录名排序取**最新的那个归档**（并把这个选择如实写进材料、记进日志）。
  const reliable = Number.isInteger(round) && round >= 1;
  let dirRel = "";
  let source = "";
  if (reliable && round >= 2) {
    const want = `scene3d/${key}/render.round${round - 1}`;
    if ((await camPngs(want)).length) {
      dirRel = want;
      source = `归档目录 render.round${round - 1}/（＝上一轮，即第 ${round - 1} 轮；未被本轮覆盖）`;
    }
  } else if (!reliable && archives.length) {
    const last = archives[archives.length - 1];
    const want = `scene3d/${key}/${last.d}`;
    if ((await camPngs(want)).length) {
      dirRel = want;
      source = `归档目录 ${last.d}/（调用链没带可靠轮号，按目录名排序取**最新那个归档**）`;
    }
  }
  let fellBack = false;
  if (!dirRel) {
    // 回退：当前 `render/` 目录。**必须如实说明它可能已被覆盖**——不说明的话，agent 会把"本轮的旧图/别轮的图"当成确凿的上一轮。
    dirRel = `scene3d/${key}/render`;
    fellBack = true;
    source = !reliable
      ? "当前 render/ 目录（没找到任何归档 render.round*/）"
      : round >= 2
        ? `当前 render/ 目录（没找到上一轮的归档 render.round${round - 1}/）`
        : "当前 render/ 目录（这是第 1 轮、本无上一轮；render/ 里若还有图，是上一次运行留下的）";
  }
  const files = await camPngs(dirRel);
  const picked = files.slice(0, 4);
  const attached = [];
  for (const f of picked) {
    const a = stateFile(jobId, `${dirRel}/${f}`);
    try { await fs.access(a); attached.push({ name: f, abs: a }); } catch { /* 文件不在就跳过（不假装附了） */ }
  }
  return { dirRel, source, fellBack, picked: attached, more: Math.max(0, files.length - picked.length) };
}

// 材料（程序只搬事实）：场景条目 + **本场景的原文（按段切片，唯一口径）** + 角色表 + 已给的场景图。
// 分阶段建模（用户 2026-10-21）：一轮只做一件事，5–6 轮把"框架 → 墙面 → 颜色 → 细节 → 对照修正 → 收尾"做扎实。
//   为什么不能一轮到位：实测 3 轮里 agent 会反复"整体重刷"，墙面/颜色永远轮不到；分阶段后每轮只改本阶段该改的。
export const SPACE_STAGES = [
  { key: "frame", label: "框架", focus: "只搭结构骨架：地面、四面墙/楼体面、门洞（在整面墙上开洞：左右墙段 + 门楣）、层高与主要间距。先把空间立住，不纠结颜色和小物件。" },
  { key: "walls", label: "墙面", focus: "把参考图里的墙面做成可辨认的体量：门洞两侧墙段、门楣、墙面分格/踢脚/瓷砖/水渍/墙漆色带（用薄体量 + 颜色表达），不要新增无关物件。" },
  { key: "color", label: "颜色", focus: "逐件对照参考图取色：墙漆、地面、门框、楼体、霓虹/灯牌。颜色要接近参考图，**不要整场一个灰**；同一件东西的上下色差（墙裙/污渍）也用体量分色。" },
  { key: "props", label: "细节件", focus: "补参考图上显眼的家具/管线/招牌/门窗/堆放物：每件单独体量、颜色能区分、位置按图摆。" },
  { key: "fidelity", label: "对照修正", focus: "把参考图和上一轮白模逐项对照：位置不对、大小不对、朝向不对的改掉，缺的补上；**不要推倒重来**，只改不对的。" },
  { key: "final", label: "收尾", focus: "做可辨识度检查：从每台机位看，能不能一眼认出这是参考图里的场景。不能，就只改最影响识别的 1–3 处（通常是缺一面墙、门洞比例、主色不对）。" },
];

export function stageForRound(round, rounds) {
  if (!rounds || rounds <= 1) return null;
  const index = Math.min(Math.max(0, round - 1), SPACE_STAGES.length - 1);
  return { ...SPACE_STAGES[index], round, rounds };
}

async function buildFacts(jobId, scene, round, rounds = 0) {
  const facts = [];
  // **左右约定（用户 2026-11-10 实障：第一场的绿色门建反了）**：
  //   参考图是按参考机位（cam-ref）拍的，它朝 **+y** 看：**画面左侧 = 世界 -x，画面右侧 = 世界 +x**。
  //   门/门洞、窗、柜子/货架这类左右不对称的东西必须先按这条核对，再写 center.x
  //   （例：门在参考图画面左侧 → x 必须是负数）。门放反了，整场走位/镜头都会跟着错。
  facts.push("【左右约定（硬事实）】参考图 = 参考机位（cam-ref）朝 **+y** 拍的：**画面左侧 = 世界 -x，画面右侧 = 世界 +x**。"
    + "门/门洞、窗、柜子/货架这类左右不对称的物件，写 `center.x` 前先按这条对一遍（门在画面左侧 → x 必须是负数）；"
    + "写完用参考机位反算一次：x<0 的物件必须落在画面左半边，x>0 落在右半边。");
  const images = [];

  const scenesRes = await readState(jobId, "scenes.json");
  const entries = scenesRes.ok && Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [];
  const norm = (v) => String(v ?? "").trim();
  let entry = entries.find((s) => norm(s?.name) === norm(scene)) || null;
  // **别名兜底**（用户 2026-11-04：「同一场景内的戏份起了好几个名字，那是戏份的名字，不是场景的名字」）：
  //   段表/调用方若写的是场景表收录的**戏份名/别名**，按别名解析到正式场景，别让"名字没逐字对上"把整条流水线卡死。
  //   只解析"取哪条场景条目"，目录/键名仍用调用方给的名字（与产物的落盘口径保持一致）。
  if (!entry) {
    entry = entries.find((s) => (Array.isArray(s?.aliases) ? s.aliases : []).some((a) => norm(a) === norm(scene))) || null;
    if (entry) {
      await logEvent(jobId, { type: "previs", phase: "scene-alias-resolved", from: scene, to: entry.name, note: "段表写的是戏份名/别名，按场景表解析到正式场景" }).catch(() => {});
    }
  }
  if (!entry) {
    return { ok: false, error: `scenes.json 里没有场景「${scene}」，它也不是任何场景的别名（戏份名）——先补场景表，或把段表的 scene 改成正式场景名` };
  }
  facts.push("【场景条目（scenes.json，唯一空间事实来源）】\n" + JSON.stringify({
    name: entry.name, space: entry.space ?? null, visualAnchor: entry.visualAnchor ?? null,
    materials: entry.materials ?? null, palette: entry.palette ?? null, lighting: entry.lighting ?? null,
    layout: entry.layout ?? null,
  }, null, 2));

  // 本场景的原文（＝这一段/这几段要演的东西）。**不另造切片口径**：复用 materials.segmentAnchorFacts。
  const segRes = await readState(jobId, "segments.json");
  const segments = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const mine = segments.filter((s) => String(s?.scene ?? "").trim() === scene).map((s) => parseSegIndex(s.index)).filter((n) => isSegIndex(n));
  const slices = [];
  // **整场原文都要给，不再只给前 6 段**（2026-11-02 实障）：停尸间有 16 段，以前只给前 6 段，
  //   预演 agent 根本看不到第 78 句之后「两个人走进来、女主躲到台下」，
  //   于是站位只建了女主一个、走位也只排她一个人。上下文改按**字符预算**控制，不按段数硬砍。
  const SLICE_BUDGET = 24000;
  let sliceChars = 0;
  let omitted = 0;
  for (const n of mine) {
    const a = await segmentAnchorFacts(jobId, n);
    if (!a.ok || !String(a.slicedText || "").trim()) continue;
    const block = `— 第 ${n} 段（场景=${scene}，标题=${segments.find((s) => Number(s.index) === n)?.title || ""}）\n${a.slicedText}`;
    if (slices.length && sliceChars + block.length > SLICE_BUDGET) { omitted += 1; continue; }
    slices.push(block);
    sliceChars += block.length;
  }
  facts.push(slices.length
    ? `【本场景的原文（程序按段切片，共 ${mine.length} 段${omitted ? `，其中 ${omitted} 段因体量省略` : ""}）】\n${slices.join("\n\n")}`
    : "【本场景的原文】分段表里没有标注为该场景的段（可能分段未标场景）——空间仍按【场景条目】来拆，**人物站位只能依据场景条目里写明的东西**，不要编。");

  // 下载好的开源模型（**程序只列清单**；"用哪个/用不用"是 agent 的判断）。人物不用 agent 管——程序按角色名自动挑人形模型。
  const assets = await listAssets();
  const people = await listPeople();
  const bldIds = assets.filter((id) => /^(building-|low-detail-building-)/.test(id));
  const detailIds = assets.filter((id) => /^detail-/.test(id));
  const envIds = assets.filter((id) => /^(tree-|fence|path-|planter|driveway)/.test(id));
  // 家具（2026-10-21 导入 Kenney Furniture Kit 后新增）：沙发/桌椅/床/柜/灯…优先用真实模型，
  //   比"配方盒子"更像；名字逐字照抄。清单可能上百个，这里截断展示（程序仍能索引全部）。
  const furnitureIds = assets.filter((id) =>
    /^(bed|bench|chair|cabinet|desk|lounge|sofa|table|stool|lamp|kitchen|bathroom|bookcase|shelf|wardrobe|tv|toilet|shower|bathtub|rug|plant|coat|nightstand|drawer|mirror|sink)/i.test(id));
  const furnitureShown = furnitureIds.slice(0, 90);
  facts.push([
    "【可用的开源 3D 模型（已经下载好；在 boxes 里写 \"asset\":\"<名字>\" 就直接用它）】",
    people.length
      ? `· 人物：${people.join(" / ")}（**你不用填**——站位上的角色，程序会自己挑一个真人比例的人形模型站上去，并给不同角色配不同颜色）`
      : "· 人物：（没下载到人形模型）",
    bldIds.length ? `· 建筑：${bldIds.join(" / ")}` : "",
    detailIds.length ? `· 配件/棚架：${detailIds.join(" / ")}` : "",
    envIds.length ? `· 环境（树/篱笆/小路）：${envIds.join(" / ")}` : "",
    furnitureIds.length
      ? `· 家具（共 ${furnitureIds.length} 个，这里列前 ${furnitureShown.length} 个）：${furnitureShown.join(" / ")}`
        + "（**沙发/桌椅/床/柜/灯这类家具，图上有的优先用它，不要再用光盒子**；名字逐字照抄）"
      : "",
    "用法：图上是一栋**楼/店面**，就把对应名字写进那个体量的 `asset`（一个体量只写一个名字，**逐字照抄**）；",
    "没写、或写了清单里没有的名字 → 该体量按**参数化白模**（盒子/圆柱）出。**对不上就别硬塞**，别为了用模型把形状凑错。",
  ].filter(Boolean).join("\n"));

  // 姿势/站位不归体量步管（站位由 previs:placement 一起定），这里不再给姿势清单。

  const rolesRes = await readState(jobId, "roles.json");
  const roles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  facts.push(roles.length
    ? "【角色表（名字要逐字用这里的；身高/体型用来估方块尺寸）】\n" + roles.map((r) => `- ${r.name}${r.voiceOnly ? "（无实体，只出声——**不要给它站位**）" : ""}｜身高=${r.height || "未写"}｜体型=${r.build || "未写"}｜着装=${r.wardrobe || "未写"}`).join("\n")
    : "【角色表】读不到 roles.json（站位就只写原文里明确的角色名）。");

  // 本场原文里**实际出现过**的角色（程序按角色表逐字匹配，只做事实摘取；给不给站位仍由模型判断）。
  //   2026-11-02 实障：停尸间后 10 段「壮硕男人/高个子女人走进来」就在原文里，站位却只给了女主——
  //   模型把过场人物整个漏掉了。把"原文出现过谁"摆到材料里，不写成命令。
  const sceneText = slices.join("\n");
  const appeared = roles
    .filter((r) => !r.voiceOnly)
    .map((r) => String(r.name || "").trim())
    .filter((n) => n && sceneText.includes(n));
  if (appeared.length) {
    facts.push(`【本场原文里出现的人物（程序按角色表逐字匹配；谁需要站位由你判断）】\n${appeared.map((n) => `- ${n}`).join("\n")}`);
  }
  // 按段的人物（`segments.json` 的 `characters` 是标注师按原文填的结构事实，比"原文里出现过"更硬）：
  //   2026-11-02 实障：停尸间第 12 段起「壮硕男人/高个子女人」有实体出场，站位仍只给女主，
  //   预演里那两个人根本没进过画面。这里只摆事实，是否给站位仍由站位 agent 判断（不写成命令）。
  const bySeg = mine
    .map((n) => {
      const s = segments.find((x) => Number(x.index) === n);
      const chars = Array.isArray(s?.characters) ? s.characters.map((c) => String(c).trim()).filter(Boolean) : [];
      return chars.length ? `- 第 ${n} 段（${String(s?.title || "").trim()}）：${chars.join("、")}` : "";
    })
    .filter(Boolean);
  if (bySeg.length) {
    facts.push(`【本场各段出场人物（segments.json 原始事实，逐字照抄）】\n${bySeg.join("\n")}\n（有实体出场的人要有站位，预演才拍得到；具体给谁站位由你判断）`);
  }

  // **本场与外部的连通要求（结构事实）**（用户 2026-11-19：角色"从哪进来"必须先有门/开口）。
  //   以前只给"本场原文"，模型不知道这场跟谁相邻、谁要从哪边进 → 参考图上没画门就真的没有门，
  //   走位只能在房间中间凭空放人。这里按 segments + transitions 把"谁从哪个场景进/出"摆成事实。
  const txRes = await readState(jobId, "transitions.json").catch(() => ({ ok: false }));
  const boundaries = txRes.ok && Array.isArray(txRes.data?.transitions) ? txRes.data.transitions : [];
  const firstSeg = mine.length ? Math.min(...mine) : 0;
  const lastSeg = mine.length ? Math.max(...mine) : 0;
  const charsOf = (n) => {
    const s = segments.find((x) => Number(x.index) === n);
    return Array.isArray(s?.characters) ? s.characters.map((c) => String(c).trim()).filter(Boolean) : [];
  };
  const links = [];
  const inB = boundaries.find((b) => Number(b.toSegment) === firstSeg);
  if (inB && String(inB.fromScene || "") !== scene) {
    links.push(`- **入口**：从「${inB.fromScene}」进入本场（第 ${inB.fromSegment}→${firstSeg} 段，${inB.technique || "硬切"}）——`
      + `${charsOf(firstSeg).join("、") || "本场角色"}需要有可通行的门/门洞/通道口；`
      + `转场描述：${String(inB.description || "").trim() || "（无）"}`);
  }
  const outB = boundaries.find((b) => Number(b.fromSegment) === lastSeg);
  if (outB && String(outB.toScene || "") !== scene) {
    links.push(`- **出口**：本场末（第 ${lastSeg}→${outB.toSegment} 段，${outB.technique || "硬切"}）要通往「${outB.toScene}」——`
      + `${charsOf(lastSeg).join("、") || "本场角色"}离开本场的地方要有可通行的门/通道；`
      + `转场描述：${String(outB.description || "").trim() || "（无）"}`);
  }
  if (links.length) {
    facts.push(`【本场与外部的连通要求（结构事实；按它核对/补开口）】\n${links.join("\n")}\n`
      + "参考图上没有画那扇门时，**也要在合理的那面墙补一个开口**（墙段 + 门楣 / 门洞 + 门框；"
      + "名字用「连通门-A」这类，note 里注明「参考图无门，按连通要求补」）；"
      + "否则走位只能把人凭空放在房间中间。");
  }

  // 已给的场景图（**只看事实**：有就附给人/agent 看；没有就如实说没有）。
  // 2026-10-18：一个场景可以给**多张**参考图（典型：全景定整体 + 门口近景定局部）。
  //   主图＝image.file；补充图＝image.extraFiles[]（用户给了哪张就只用哪张，不生成、不猜）。
  const sceneImg = String(entry.image?.file || "").trim();
  const isViewable = (rel) => rel.startsWith("uploads/") || rel.startsWith("segments/") || rel.startsWith("images/");
  const imageAbsList = [];   // 该场景所有参考图的**绝对路径**（第一步"看图列清单"与空间拆解都要用）
  const imageNoteList = [];
  const relMain = isViewable(sceneImg) ? sceneImg : null;
  if (relMain) {
    const abs = stateFile(jobId, relMain);
    try {
      await fs.access(abs);
      const usage = String(entry.image?.usage || "").trim();
      facts.push(`【场景参考图 1（主图/整体环境）】${relMain}${usage ? `；用途：${usage}` : ""}`);
      images.push(abs); imageAbsList.push(abs); imageNoteList.push({ rel: relMain, usage: usage || "整体空间与布局" });
    } catch {
      facts.push(`【场景参考图】scenes.json 写着 ${relMain}，但文件不在（如实说：没有图可看）`);
    }
  } else {
    facts.push(`【场景参考图】没有可直接看的图（scenes.json 里记的是「${sceneImg || "空"}」）——按上面的空间文字来拆。`);
  }
  const extras = Array.isArray(entry.image?.extraFiles) ? entry.image.extraFiles : [];
  let extraNo = 1;
  for (const extra of extras) {
    const rel = String(extra?.file || "").trim();
    if (!isViewable(rel)) continue;
    const abs = stateFile(jobId, rel);
    try {
      await fs.access(abs);
      extraNo += 1;
      const usage = String(extra?.usage || "").trim() || "局部细节（近景/另一侧立面）";
      facts.push(`【场景参考图 ${extraNo}（补充图/局部）】${rel}；用途：${usage}`);
      images.push(abs); imageAbsList.push(abs); imageNoteList.push({ rel, usage });
    } catch {
      facts.push(`【场景补充参考图】scenes.json 写着 ${rel}，但文件不在（如实说：这一张没有图可看）`);
    }
  }
  if (imageAbsList.length > 1) {
    facts.push("【多张参考图怎么用（硬要求）】同一场景给了多张图时：**整体空间结构、两侧楼体关系、通道走向与尺度以主图（第 1 张）为准**；"
      + "**补充图（第 2 张起）里看清的实物一律算真实存在、必须建**（沙发/台阶/门洞/墙皮/门牌…）——"
      + "**「主图里没拍到/看不清」不等于「没有」**（可能被遮挡或在取景外），不许因为主图没有就把补充图里的陈设删掉；"
      + "只有**同一处结构明确互相矛盾**（同一位置一图是实墙、另一图是门洞）才按主图建，并在 `note` 里写清哪一处对不上。"
      + "补充图只补它那一处细节，不许改写整体布局。");
  }
  const imageAbs = imageAbsList[0] || "";
  // **多轮迭代的入口**：把上一轮的视觉图（白模 → 上色）附给 agent，让它**对着图**判断空间对不对；
  //   同时把上一版规格给它，要求"在同一套坐标上改"，而不是每轮推倒重来。
  const key = safeName(scene, "scene");
  const prev = await readState(jobId, `scene3d/${key}/space.json`);
  const hasPrev = prev.ok && Array.isArray(prev.data?.boxes) && prev.data.boxes.length > 0;
  if (hasPrev) {
    const brief = prev.data.boxes.map((b) => ({
      name: b?.name, center: b?.center, size: b?.size,
      ...(b?.shape ? { shape: b.shape } : {}), ...(b?.rotZ ? { rotZ: b.rotZ } : {}),
      ...(b?.rotX ? { rotX: b.rotX } : {}), ...(b?.asset ? { asset: b.asset } : {}),
      ...(b?.emit ? { emit: b.emit } : {}),
    }));
    facts.push("【上一版空间规格（**在同一套坐标上改它**：保留对的、只改不对的；别推倒重来、别换原点）】\n"
      + `原点/约定：${String(prev.data.note || "")}\n坐标系：${String(prev.data.axes || "")}\n`
      + `boxes（尽量保持同样的名字，我按名字对）：\n${JSON.stringify(brief)}`);
  }

  // ①附**上一轮的白模渲染图**（多轮打磨的关键：agent 得**看得见自己上一轮做成什么样**，否则它只是在"没图"的情况下改文字、
  //   三轮都在换说法重复）。**只在这一份材料里附图，不改别的口径**——"只改不对的"那条口径见上面的【上一版空间规格】。
  if (hasPrev) {
    const pr = await prevRoundRenders(jobId, key, round);
    if (pr.picked.length) {
      const names = pr.picked.map((p) => p.name);
      facts.push([
        "【上一轮的白模渲染图（同一批机位）】",
        `（图来源：${pr.source}。这是程序从上**一轮**已渲好的产物里挑的——**本轮的白模图要等本轮渲完才有**，所以这批发的是上一轮的结果。）`,
        `附了 ${names.length} 张：${names.join(" / ")}${pr.more ? `（机位多于 4 台，按机位 id 排序只附前 4 张，另有 ${pr.more} 张没附）` : ""}`,
        pr.fellBack ? "⚠ 这批图取自当前 render/ 目录（没找到归档），**可能已被覆盖、不保证是干净的一轮**——只当参考，别当成确凿的上一轮结果。" : "",
        "**对着这些图核**（这是本轮最该干的事）：",
        "· 图上**该有的东西**，上一轮建了没有——图上有、boxes 里没有的，这一轮补上；",
        "· **机位是不是被挡 / 被糊满**（画面里只剩一面墙、一块屏，看不出「这是哪儿」的），这一轮必须改机位；",
        "· 每块体量**单独看能不能认出是什么**（认不出的，回去拆形状 / 套配方）。",
        "**只改不对的，别把对的推翻**——整体口径（保留对的、别推倒重来）见上面【上一版空间规格】那条。",
      ].filter(Boolean).join("\n"));
      for (const p of pr.picked) images.push(p.abs);
      await logEvent(jobId, {
        type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "prev-render-images",
        round: Number.isInteger(round) ? round : null, dir: pr.dirRel, fellBack: pr.fellBack, images: names,
      });
    } else {
      // 找不到图（第一次跑 / 上一轮渲失败 / 产物被清）——**如实说"没有图可看"**，别让 agent 以为"给了图自己没看"。
      facts.push(`【上一轮的白模渲染图】没找到可用的上一轮白模图（找过 ${pr.dirRel}/cam-*.png）——这一轮**没有图可看**，只能按【上一版空间规格】与下面的自检结果改。`);
    }
  }

  // ②附**上一轮的自检结果**（纯结构事实：上一轮渲完后程序量出来的问题，让 agent **逐条改**，而不是泛泛再润色一遍）。
  //   注意口径：这些结论全部来自**上一轮**；**本轮渲染还没发生**，所以这里**只读旧产物、绝不触发任何渲染**（也就不该在本轮渲染前生成任何新警告）。
  if (hasPrev) {
    const prevPrevis = await readState(jobId, `scene3d/${key}/previs.json`);
    const prevWarnings = prevPrevis.ok && Array.isArray(prevPrevis.data?.warnings)
      ? prevPrevis.data.warnings.map((w) => String(w)).filter(Boolean) : [];
    // 空间结构自检（墙/门洞/清单缺漏）在 space.json 里（2026-10-21）：不并进来的话，agent 只会看到渲染期的机位告警，
    //   "门口只有柱子没有墙"这种结构问题永远没人改。
    const prevStructural = Array.isArray(prev.data?.warnings)
      ? prev.data.warnings.map((w) => String(w)).filter(Boolean) : [];
    const allWarnings = [...prevStructural, ...prevWarnings];
    const chk = prev.data?.inventoryCheck && typeof prev.data.inventoryCheck === "object" ? prev.data.inventoryCheck : null;
    const presetCount = prev.data.boxes.filter((b) => String(b?.preset || "").trim()).length;
    // 逐条列对账项（数组项可能是字符串，也可能是 [清单名, 盒子名] 的"对子"——两种都照实打印）。
    const listLine = (title, arr, fmt) => `    — ${title}：${Array.isArray(arr) && arr.length ? "\n" + arr.map(fmt).join("\n") : "（无）"}`;
    const lines = [
      "【上一轮的自检结果（这些是**程序实测**出来的问题，逐条修）】",
      "下面这些是**程序**从上一轮产物里量出来的**事实**（**不是让你复述**，也不是本轮新产生的——本轮的渲染还没发生）："
        + "**逐条改掉**；确实改不了的（配方表里没有的形状…）在 `note` 里写明原因。",
      `· 上一轮 warnings（共 ${allWarnings.length} 条）：` + (allWarnings.length
        ? "\n" + allWarnings.map((w) => `    — ${/机位/.test(w) ? "【机位】" : /角色|站位|嵌/.test(w) ? "【角色】" : ""}${w}`).join("\n")
        : "（无）"),
    ];
    if (chk) {
      lines.push("· 上一轮清单对账（inventoryCheck）：");
      lines.push(listLine("missing／既没建、也没交代理由的**硬缺漏**", chk.missing, (n) => `        ✗ ${n}`));
      lines.push(listLine("unmatched／宽松配上的（供复核）", chk.unmatched, (p) => `        ？ ${Array.isArray(p) ? p.join(" ↔ ") : p}`));
      lines.push(listLine("suspect／疑似对上（供复核）", chk.suspect, (p) => `        ？ ${Array.isArray(p) ? p.join(" ↔ ") : p}`));
    } else {
      lines.push("· 上一轮清单对账：无（上一轮没写 inventoryCheck）。");
    }
    lines.push(`· 结构事实：上一轮 boxes 里用到的 **preset（形状配方）个数 = ${presetCount}**`
      + (presetCount === 0
        ? "——**上一轮一个形状配方都没用**：能套配方的要套上（见提示词的配方表），这一轮至少把最显眼的那几件套上配方，别再全用兜底盒子。"
        : "。"));
    facts.push(lines.join("\n"));
  }
  // ③ 质控（对着参考图做视觉比对）发现的问题：作为"这一轮必须改"的清单，补在自检结果之后。
  //   只放**质控写出来的**具体项（期望/实际/怎么改），不替它扩写；改完再看别的，别整场推倒。
  {
    const qcRes = await readState(jobId, `scene3d/${key}/qc.json`).catch(() => ({ ok: false }));
    const qcIssues = qcRes.ok && Array.isArray(qcRes.data?.issues) ? qcRes.data.issues : [];
    if (qcIssues.length) {
      const q = qcRes.data;
      facts.push([
        `【质控发现的问题（相似度 ${Number(q.score) || 0}/100；对着参考图比出来的，逐条改）】`,
        ...qcIssues.slice(0, 8).map((it, i) =>
          `  ${i + 1}. ${String(it?.item || "")}：期望「${String(it?.expected || "")}」，实际「${String(it?.actual || "")}」→ ${String(it?.fix || "")}`),
        "先改这些；**改完这些再动别的**，不要整场推倒重来。",
      ].join("\n"));
    }
  }
  const boardDir = stateFile(jobId, `scene3d/${key}/storyboard`);
  let boardFiles = [];
  try { boardFiles = (await fs.readdir(boardDir)).filter((f) => f.toLowerCase().endsWith(".png")).sort(); } catch { boardFiles = []; }
  const shown = [];
  for (const f of boardFiles) {
    const abs = path.join(boardDir, f);
    try { await fs.access(abs); shown.push(f); images.push(abs); } catch { /* 文件不在就跳过 */ }
  }
  if (shown.length) {
    facts.push("【上一版的**成片分镜图**（同一批机位；由白模分镜图 + 环境图 + 角色图合成）】\n"
      + shown.map((f) => `— ${f}`).join("\n")
      + "\n用法：**先看参考图、再看这些分镜图**，逐张找空间上的错（谁该在前/后、左/右、大小、朝向对不对），"
      + "在下面的「上一版空间规格」上改——**只改不对的，别把对的也改掉**。"
      + "\n（机位本身不归你改：机位师会单独复核；你只管把它挡住的体量挪开/改小。）");
  }
  // 本轮只做一件事（分阶段）：不写清楚的话，agent 每轮都试图"整体重刷"，墙和颜色永远轮不到。
  const stage = stageForRound(round, rounds);
  if (stage) {
    facts.push(`【本轮重点（第 ${stage.round}/${stage.rounds} 轮 · ${stage.label}）】\n${stage.focus}\n`
      + `本轮**只做这个阶段的事**；上一轮已经对的地方**保持不动**，不要推倒重来。`);
  }

  return { ok: true, facts, images, entry, sourceImage: relMain || "", sourceImages: imageNoteList.map((x) => x.rel), imageAbs, imageAbsList, segments: mine };
}

// 布局步（位置/朝向）与尺寸步（size/color/preset/asset）的**结构合并**（用户 2026-10-25 定）：
//   · 以布局表为准：名字、center 的 x/y、rotZ 一律用布局的值（尺寸步改不动位置）；
//   · center 的 z 由尺寸步算（它知道 height）；
//   · 尺寸步**少件**＝拒收（位置定稿后不许偷偷删东西）；**多件**＝丢掉并如实记（尤其"凭空加的墙"）。
function mergeLayoutAndLook(lookBoxes, items) {
  const list = Array.isArray(lookBoxes) ? lookBoxes : [];
  const layout = Array.isArray(items) ? items : [];
  if (!layout.length) return { ok: false, error: "布局步没有 items" };
  const byName = new Map();
  for (const b of list) {
    const n = String(b?.name || "").trim();
    if (n) byName.set(n, b);
  }
  const boxes = [];
  const missing = [];
  for (const it of layout) {
    const name = String(it?.name || "").trim();
    if (!name) continue;
    const b = byName.get(name);
    if (!b) { missing.push(name); continue; }
    const c = Array.isArray(b?.center) ? b.center.map(Number) : [];
    const x = Number(it?.center?.[0]);
    const y = Number(it?.center?.[1]);
    const z = Number.isFinite(c[2]) ? c[2] : 0;
    const next = {
      ...b, name,
      center: [Number.isFinite(x) ? x : (Number(c[0]) || 0), Number.isFinite(y) ? y : (Number(c[1]) || 0), z],
    };
    if (it?.rotZ != null && Number.isFinite(Number(it.rotZ))) next.rotZ = Number(it.rotZ);
    // 布局声明的"长边沿哪根轴"要带下来：尺寸步可能把长边填错轴（→ 渲染成一面墙/横贯房间），
    //   下面 alignLongAxisSizes() 会按这个声明做几何校正。
    if (it?.longAxis) next.longAxis = String(it.longAxis).toLowerCase();
    boxes.push(next);
  }
  if (missing.length) {
    return { ok: false, error: `尺寸/颜色步少了布局里 ${missing.length} 件：${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}（位置已定稿，这一步不许删件）` };
  }
  const names = new Set(layout.map((it) => String(it?.name || "").trim()).filter(Boolean));
  const dropped = list.map((b) => String(b?.name || "").trim()).filter((n) => n && !names.has(n));
  return { ok: true, boxes, dropped };
}

// **尺寸轴向校正**（结构，不判内容）：布局步声明了 `longAxis`（长边沿世界的哪根轴），
//   尺寸步却把长边填到了另一根轴 → 交换 size 的 X/Y（长度不变，只纠正轴向）。
// 实测 job-75a25b：左墙货架 rotZ=90 + size=[0.55,12,2.6] ⇒ 世界占地 12m 沿 X（横穿房间），
//   被拆段后铺到 x=-10.7…-0.5，看起来就是"两边的货架被拉成一面墙"。
export function alignLongAxisSizes(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  // **地面/天花是"房间板"，不按长轴摆**：它们的 X/Y 由房间净宽×净深决定。
  //   实测 2026-10-29 job-1ea7f1：布局步给地面/天花标了 longAxis:"x"，尺寸步写对成 [6,8]，
  //   这一步又把它们转成 [8,6]（净宽/净深对调）→ 天花板横着穿出墙外、地面报"净宽 8m"。
  const ROOM_SLAB = /地面|地板|地坪|floor|天花|顶棚|屋顶|吊顶|ceiling/i;
  let fixed = 0;
  for (const b of list) {
    if (ROOM_SLAB.test(String(b?.name || ""))) continue;
    const axis = String(b?.longAxis || "").trim().toLowerCase();
    if (axis !== "x" && axis !== "y") continue;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!s || s.length !== 3 || !s.every((v) => Number.isFinite(v) && v > 0)) continue;
    // size 是**局部**口径（长 × 厚），rotZ 负责朝向：rot90/270 时局部 X 落到世界 Y。
    const rot = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    const rot90 = Math.abs(rot - 90) < 1e-6 || Math.abs(rot - 270) < 1e-6;
    const localXWorldAxis = rot90 ? "y" : "x";
    const longShouldBeLocalX = axis === localXWorldAxis;
    const longIsLocalX = s[0] >= s[1];
    if (longShouldBeLocalX !== longIsLocalX && Math.abs(s[0] - s[1]) > 0.05) {
      b.size = [s[1], s[0], s[2]];
      b.sizeAxisFixed = true;
      fixed += 1;
    }
  }
  return fixed;
}

// rotZ 兜底校正（没有 longAxis 的体量）：口径是 `size=[长边,厚,高]`，rotZ 0/180 长边沿 X、90/270 沿 Y；
//   若 rotZ 是 90/270 却把长边写在第 2 位（size[1] 远大于 size[0]），旋转后会横穿房间 → 换回来。
export function fixRotatedLongAxis(boxes) {
  let n = 0;
  for (const b of Array.isArray(boxes) ? boxes : []) {
    if (b?.sizeAxisFixed) continue;                       // 已被 alignLongAxisSizes 处理过
    if (String(b?.longAxis || "").trim()) continue;       // 有 longAxis 的交给 alignLongAxisSizes
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!s || s.length !== 3 || !s.every((v) => Number.isFinite(v) && v > 0)) continue;
    const rot = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    const rot90 = Math.abs(rot - 90) < 1e-6 || Math.abs(rot - 270) < 1e-6;
    if (rot90 && s[1] > s[0] * 1.5) { b.size = [s[1], s[0], s[2]]; n += 1; }
  }
  return n;
}

// 跑一次：agent 出规格 → 结构校验 → 落 space.json + 位置注册表。
export async function runPrevisSpace(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: PREVIS_SPACE_AGENT, error: "缺 scene（要给哪个场景做 3D 预演）" };

  // 把轮次信息透传给 buildFacts：它靠 `ctx.round` 精确定位"上一轮"的归档白模图（render.round<round-1>/）；
  //   调用链没带轮号时它会退"按目录名取最新归档"并**如实写明**（见 prevRoundRenders）。
  const built = await buildFacts(ctx.jobId, scene, ctx.round, ctx.rounds);
  if (!built.ok) return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: built.error };

  // ① 第一步：**看图列清单**（只带图）→ 落 inventory.json。
  //   失败**不阻断**主流程（如实记一条，继续按图/文字拆）——列清单是"加分项"，不该把整个预演卡死。
  //   **朝向轮不做这一步**：那一轮只修朝向，不重新看图、不谈内容（用户 2026-10-23 定）。
  const orientMode = String(ctx.mode || "").trim() === "orient";
  const inv = orientMode
    ? { ok: false, items: [], rel: "", reason: "朝向轮不列清单" }
    : await buildInventory(ctx.jobId, scene, built.imageAbsList, built.sourceImages, ctx);

  // 技能：预演这一步要用的两份（机位/镜头术语 + 场景美术）——正文内联进 system（本环节没有 read_skill 入口）。
  const system = orientMode
    ? await fs.readFile(PREVIS_ORIENT_PROMPT, "utf8")
    : [await fs.readFile(PREVIS_PROMPT, "utf8"), agentSkillNotes(PREVIS_SPACE_AGENT)].filter(Boolean).join("\n\n");
  const facts = orientMode ? [] : [...built.facts];
  if (orientMode) {
    // 只给两样：**程序检出的朝向问题** + **现有规格（name/center/size/rotZ）**；不带清单、不带备注、不谈内容。
    const curRes = await readState(ctx.jobId, `scene3d/${safeName(scene, "scene")}/space.json`).catch(() => ({ ok: false }));
    const curBoxes = curRes.ok && Array.isArray(curRes.data?.boxes) ? curRes.data.boxes : [];
    const issues = orientationIssues(curBoxes);
    facts.push([
      "【这一步只修朝向：不增删体量、不改名字/数量/颜色；只允许 size 的 X/Y 互换、rotZ、以及 ≤0.5m 的 center 微调】",
      `【程序检出的朝向问题（${issues.length} 条）】`,
      issues.length ? issues.map((t, i) => `${i + 1}. ${t}`).join("\n") : "（几何上没检出问题——只按参考图核「正面朝哪、长边顺不顺墙」，拿不准就原样抄回）",
      "【当前空间规格（boxes 的 name/center/size/rotZ；原样抄回、只改朝向）】",
      JSON.stringify(curBoxes.map((b) => ({ name: b.name, center: b.center, size: b.size, rotZ: b.rotZ || 0 }))),
    ].join("\n"));
  }
  if (!orientMode) {
    // **本轮只做一件事**（用户 2026-10-23 定）：粗排 / 补漏 / 精修 各占一轮，别的维度这轮先别动。
    if (ctx.phase?.instruction) {
      facts.unshift(`【本轮只做：${String(ctx.phase.title || "")}】${String(ctx.phase.instruction)}`
        + "\n（这一轮**只改这一件事**；上一轮已经对的地方保持不动，别推倒重来。）");
    }
    // 用户给这张图的备注（硬事实）：行列数/网格这类"数不清"的东西以用户写的为准（用户 2026-10-23）。
    const userNote = await sceneUserNote(ctx.jobId, scene);
    if (userNote) facts.push(userNote);
    // ② 第二步：把**它自己刚写的清单**作为材料附给空间拆解，并把清单文件路径也给它（万一它想 read_file）。
    if (inv.ok && inv.items.length) {
      facts.push([
        "【场景物件清单（你自己刚照图列出来的；**逐条交代**）】",
        `（这份清单是你上一步**看图**写的、已落盘：${inv.rel}；需要可 read_file 取原文。`
        + "**每条都看了 `count` 与 `arrangement`：成排成列的东西必须按数量一个个建，少摆房间就会变浅**）"
        + "下面的每一项，要么在 boxes 里落成体量、要么在 skipped 里写明理由——**不许静默漏掉**。）",
        JSON.stringify(inv.items),
      ].join("\n"));
    } else if (!inv.ok) {
      facts.push(`【场景物件清单】这一步没能拿到清单（${inv.reason}）——仍按参考图与空间文字拆，但**尤其别漏建图上显眼的东西**。`);
    }
    if (String(args.note || "").trim()) facts.push(`【用户/总控的额外要求】${String(args.note).trim()}`);
  }

  // ② **布局步**（只决定"在哪、朝哪"）：清单 → boxes（name/center/rotZ）→ 落 layout.json。
  //   与下一步（尺寸/颜色）严格分开：这一步不许给 size/color，下一步不许改 center/rotZ。
  let layout = null;
  if (!orientMode) {
    const layoutSystem = [await fs.readFile(PREVIS_SPACE_LAYOUT_PROMPT, "utf8"), agentSkillNotes(PREVIS_SPACE_LAYOUT_AGENT)].filter(Boolean).join("\n\n");
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "start", images: built.images.length });
    // **解析失败自动重出一次**（2026-10-27 实障：模型偶发只回了 `{` → 一整场建模被判失败、退回旧白模）：
    //   只重试一次，并在第二次明确要求"只输出一个 JSON 对象"；仍失败才如实报错。
    let lRaw = null;
    let layoutErr = "";
    let lastText = "";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const askFacts = attempt === 1
        ? facts
        : [...facts, "【重出】上一次输出不是合法 JSON（只有 `{` 或被截断）。这次**只输出一个 JSON 对象**：不要解释、不要 ``` 代码块，字段写齐、括号闭合。"];
      const lOut = await askAgent(ctx.jobId, PREVIS_SPACE_LAYOUT_AGENT, {
        newFacts: askFacts, system: layoutSystem, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
        sessionKey: `${PREVIS_SPACE_LAYOUT_AGENT}:${scene}`,
      });
      if (!lOut.ok) { layoutErr = lOut.error || "布局步调用失败"; continue; }
      lastText = String(lOut.data?.text || "");
      try {
        lRaw = extractJson(lastText);
        layoutErr = "";
        break;
      } catch (error) {
        // **先试截断补救**（2026-11-03）：只补括号、丢尾部那个不完整的成员，不改已写出的内容。
        const repaired = repairTruncatedJson(lastText);
        if (repaired && Array.isArray(repaired.boxes || repaired.items || repaired.objects)) {
          lRaw = repaired;
          layoutErr = "";
          await logEvent(ctx.jobId, {
            type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "json-repair",
            note: "输出被截断，已补齐括号后收下（内容未改；尾部不完整的那条不算）",
          }).catch(() => {});
          break;
        }
        layoutErr = `布局步输出不是合法 JSON（${error.message}）`;
        await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "json-retry", attempt, error: layoutErr });
      }
    }
    if (!lRaw) {
      // 失败必须留痕（2026-11-02 实障：停尸间这步两次都没出 JSON，日志里一条都没有，
      //   只能看到"场景直接跳到下一个、exit=0 沿用旧白模"，事后无法归因）。
      // 2026-11-03：这里原来引用的是循环外的 `lOut`（未定义）→ 失败分支自己抛 ReferenceError、整个进程崩掉；
      //   改成把**最后一次原文**留进日志，既不再崩，也让"为什么没产出"事后可查。
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "fail", ok: false,
        error: layoutErr || "布局步没有产出合法 JSON", output: lastText.slice(0, 400),
      });
      return { ok: false, tool: PREVIS_SPACE_LAYOUT_AGENT, scene, error: layoutErr || "布局步没有产出合法 JSON" };
    }
    // **一个概念只有一个名字**（2026-11-03 用户定：不要一个参数两套命名）：
    //   这一步的产物和 space.json / orient / review / add 一样，统一叫 `boxes`。
    //   以前这里叫 `items`，而模型在别处看到的全是 `boxes` → 15 次里有 6 次回成 `boxes`，我们还怪模型。
    //   现在只认 `boxes`；`items/objects` 仅用于**读旧数据**，读到会记一条 legacy 日志（不是常态）。
    const itemAlias = Array.isArray(lRaw?.boxes) ? "boxes"
      : Array.isArray(lRaw?.items) ? "items"
        : Array.isArray(lRaw?.objects) ? "objects" : "";
    const items = itemAlias ? lRaw[itemAlias] : null;
    if (!items || !items.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "fail", ok: false,
        error: "布局步没有产出 boxes", output: lastText.slice(0, 400),
      });
      return { ok: false, tool: PREVIS_SPACE_LAYOUT_AGENT, scene, error: "布局步没有产出 boxes" };
    }
    if (itemAlias !== "boxes") {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "legacy-field",
        alias: itemAlias, count: items.length,
        note: `布局步回的是旧字段名「${itemAlias}」，按 boxes 收下（只用于兼容旧数据）`,
      }).catch(() => {});
    }
    // **尺度契约**（2026-10-27）：布局步必须把"按参考图量出来的数"交成结构化 scale——
    //   缺了不算失败（老数据/模型漏了照样往下走），但会作为 warning 一路带到白模确认包，人一眼能看到"这场的尺度是估的"。
    const scale = normalizeScale(lRaw?.scale);
    layout = { boxes: items, note: String(lRaw?.note || ""), scale };
    await writeState(ctx.jobId, `scene3d/${safeName(scene, "scene")}/layout.json`, {
      scene, at: new Date().toISOString(), axes: String(lRaw?.axes || ""), note: layout.note, boxes: items,
      scale: scale || null,
    });
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SPACE_LAYOUT_AGENT, scene, phase: "done", count: items.length, note: layout.note,
      scale: scale ? { ruler: scale.ruler, rulerMeters: scale.rulerMeters, rulerPx: scale.rulerPx, mPerPx: scale.mPerPx, room: scale.room } : null,
    });
    facts.push([
      "【布局已定稿（**位置/朝向以它为准**）】",
      `房间口径：${layout.note || "（见场景条目）"}`,
      ...(scale ? [`房间净尺寸（布局步按参考图量的）：净宽 ${scale.room.width}m × 进深 ${scale.room.depth}m × 净高 ${scale.room.height}m（1px≈${scale.mPerPx}m）——你填 size 时必须落在这个尺度里`] : []),
      JSON.stringify(layout.boxes),
      "**你这一步只填 size / color / preset / asset**：`name`、`center` 的 x/y、`rotZ` 必须**逐字沿用**上面这张表；",
      "`center` 的 **z 由你按尺寸算**（底面贴地 → z = size.z / 2；地面薄板 z ≈ -0.05；吊挂/招牌按实际高度）。",
      "布局里没有的东西，一件都不要加（尤其不许凭空加墙）。",
    ].join("\n"));
  }

  await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: orientMode ? "orient-start" : "start", images: built.images.length });
  // 同布局步：解析失败自动重出一次（模型偶发只回 `{` 或被截断）。
  let raw = null;
  let spaceErr = "";
  let frameErr = "";
  // 尺寸/颜色步"少件"的退回理由（用户 2026-11-08 实障 job-bbadf3：第 3 轮漏了布局里 40 件，
  //   含地面/左右后墙/天花板 —— 模型把"只填外观"当成了"重新列一遍显眼物"）。漏件时退回重出一次，
  //   并把**漏掉的名字原样告诉它**（ACI：只说事实，不替它写尺寸）。
  let lookErr = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const askFacts = attempt === 1
      ? facts
      : [...facts, lookErr
        ? `【重出】**上一版漏掉了布局里已定稿的体量，必须补齐**：${lookErr}`
          + "\n（名字逐字沿用布局表；位置/朝向不动；只补缺失的那些，其余保持原样；输出完整 JSON：不要解释、不要 ``` 代码块）"
        : frameErr
          ? `【重出】**上一版的坐标框架自相矛盾，必须改掉**：${frameErr}`
            + "\n（只改地面这一处尺寸/朝向，其余件原样保留；输出完整 JSON：不要解释、不要 ``` 代码块）"
          : "【重出】上一次输出不是合法 JSON（只有 `{` 或被截断）。这次**只输出一个 JSON 对象**：不要解释、不要 ``` 代码块，字段写齐、括号闭合。"];
    const out = await askAgent(ctx.jobId, PREVIS_SPACE_AGENT, {
      newFacts: askFacts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
      sessionKey: `${PREVIS_SPACE_AGENT}:${scene}`,
    });
    if (!out.ok) { spaceErr = out.error || "预演 agent 调用失败"; continue; }
    const outText = String(out.data?.text || "");
    let parsed = null;
    let parseErr = "";
    try {
      parsed = extractJson(outText);
    } catch (error) {
      // **先试截断补救**（2026-11-03）：只补括号、丢尾部那个不完整的成员，不改已写出的内容；
      //   补不出来才算解析失败、退回重出一次。
      parsed = repairTruncatedJson(outText);
      if (parsed && Array.isArray(parsed.boxes)) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "json-repair",
          note: "输出被截断，已补齐括号后收下（内容未改；尾部不完整的那条不算）",
        }).catch(() => {});
      } else {
        parsed = null;
        parseErr = error.message;
      }
    }
    if (!parsed) {
      spaceErr = `预演 agent 的输出不是合法 JSON（${parseErr}）`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "json-retry", attempt, error: spaceErr });
      continue;
    }
    raw = parsed;
    try {
      // **拼写/类型问题不算模型能力问题**（用户 2026-11-02）：先机械归一（字段别名、数字字符串），
      //   修了哪些如实记账；归不动的才由下面的结构校验报错。
      const norm = normalizeSpec(raw);
      raw = norm.data;
      if (norm.repairs.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "spec-normalized",
          repairs: norm.repairs.slice(0, 12), count: norm.repairs.length,
          note: "字段别名/类型已机械归一（程序侧修复，不计入模型能力判定）",
        });
      }
      spaceErr = "";
      frameErr = "";
      // **地面占地必须等于程序算出的房间**（净宽 X × 净深 Y）：写反了整场坐标框架就错（家具/机位/射线全跟着错）。
      //   第一次命中 → 退回让它改（把矛盾数字原样告诉它）；第二次还错 → 收下，下面按"纯轴互换"机械纠正并记日志。
      if (!orientMode && layout?.scale && Array.isArray(raw?.boxes)) {
        const cand = mergeLayoutAndLook(raw.boxes, layout?.boxes);
        if (cand.ok) {
          const err = roomFrameError(cand.boxes, layout.scale);
          if (err) {
            frameErr = err;
            await logEvent(ctx.jobId, {
              type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "room-frame-reject",
              attempt, error: err,
              note: attempt === 1 ? "地面 X/Y 与 scale.room 矛盾 → 退回让它改（不静默继续）" : "两次都写反 → 本轮收下并按纯轴互换纠正",
            });
            if (attempt === 1) { raw = null; continue; }
          }
        }
      }
      // **尺寸/颜色步漏件 → 退回重出一次**（把漏掉的名字原样告诉它）；第二次仍缺 → 交给下面的 merge 如实失败。
      if (!orientMode && Array.isArray(layout?.boxes) && layout.boxes.length && Array.isArray(raw?.boxes)) {
        const missing = mergeLayoutAndLook(raw.boxes, layout.boxes);
        if (!missing.ok) {
          lookErr = missing.error;
          await logEvent(ctx.jobId, {
            type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "look-retry",
            attempt, layoutBoxes: layout.boxes.length, gotBoxes: raw.boxes.length,
            note: attempt === 1
              ? "尺寸/颜色步漏掉了布局里已定稿的体量 → 退回重出（只补缺失的名字，位置/朝向不动）"
              : "重出后仍然漏件 → 本轮如实失败",
          });
          if (attempt === 1) { raw = null; continue; }
        }
      }
      break;
    } catch (error) {
      raw = null;
      spaceErr = `预演 agent 的输出结构处理失败（${error.message}）`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "json-retry", attempt, error: spaceErr });
    }
  }
  if (!raw) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "fail", ok: false, error: spaceErr });
    return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: `${spaceErr}——让它重出，别硬猜` };
  }
  let data = null;
  if (orientMode) {
    // **朝向轮只合并"朝向字段"**：以盘上的 space.json 为准，只把 size/rotZ/center 抄回来；
    //   名字集合必须一一对应（多一个少一个都作废）——不许借这一轮增删内容。
    const curRes = await readState(ctx.jobId, `scene3d/${safeName(scene, "scene")}/space.json`).catch(() => ({ ok: false }));
    if (!curRes.ok) return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: "朝向轮需要已有的 space.json（先跑建模轮）" };
    data = curRes.data;
    // space.json 里**没有**机位/站位（它们在位置注册表里）——校验与下游都要用，这里补回来。
    const regCur = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
    data.cameras = Array.isArray(regCur?.cameras) ? regCur.cameras : [];
    data.slots = Array.isArray(regCur?.slots) ? regCur.slots : [];
    const base = Array.isArray(data.boxes) ? data.boxes : [];
    const incoming = Array.isArray(raw?.boxes) ? raw.boxes : [];
    const byName = new Map(incoming.map((b) => [String(b?.name || "").trim(), b]));
    const missing = base.filter((b) => !byName.has(String(b?.name || "").trim()));
    if (missing.length) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "orient-reject", missing: missing.length });
      return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: `朝向轮不许增删体量：回来少了 ${missing.length} 个（${missing.slice(0, 3).map((b) => b.name).join("、")}…）` };
    }
    let changed = 0;
    for (const b of base) {
      const o = byName.get(String(b?.name || "").trim());
      if (!o) continue;
      const oc = Array.isArray(o.center) ? o.center.map(Number) : null;
      if (oc && oc.length === 3 && oc.every(Number.isFinite)) {
        const shift = Math.hypot(oc[0] - Number(b.center?.[0] || 0), oc[1] - Number(b.center?.[1] || 0));
        if (shift <= 0.5) { b.center = [oc[0], oc[1], Number(b.center?.[2] || 0)]; changed += 1; }
      }
      const os = Array.isArray(o.size) ? o.size.map(Number) : null;
      if (os && os.length === 3 && os.every((v) => Number.isFinite(v) && v > 0)) {
        // **只接受"纯互换"**：朝向轮只许把 X/Y 换过来，不许顺手改厚度/长度（实测模型把 0.5m 厚的货架改成 0.1m）。
        const cur = [Number(b.size?.[0]) || 0, Number(b.size?.[1]) || 0, Number(b.size?.[2]) || 0];
        const near = (x, y) => Math.abs(x - y) <= Math.max(0.1, Math.abs(y) * 0.2);
        const same = near(os[0], cur[0]) && near(os[1], cur[1]) && near(os[2], cur[2]);
        const swapped = near(os[0], cur[1]) && near(os[1], cur[0]) && near(os[2], cur[2]);
        if (same || swapped) b.size = os;
      }
      if (o.rotZ != null && Number.isFinite(Number(o.rotZ))) b.rotZ = Number(o.rotZ);
    }
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "orient-merge", boxes: base.length, moved: changed });
  } else {
    // **尺寸/颜色步只填外观**（用户 2026-10-25 定）：位置/朝向以布局步为准，程序按结构合并。
    const merged = mergeLayoutAndLook(raw?.boxes, layout?.boxes);
    if (!merged.ok) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "fail", ok: false, error: merged.error });
      return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: merged.error };
    }
    if (merged.dropped.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "drop-unplanned",
        dropped: merged.dropped,
        note: `尺寸/颜色步多出了布局里没有的 ${merged.dropped.length} 件，已丢弃（位置定稿后不许凭空加东西）`,
      });
    }
    data = { ...raw, scene, boxes: merged.boxes };
    // 兜底：两次重出后地面仍是 X/Y 写反 → 按 scale.room 机械纠正（**只换地面这一块**，长度/厚度不改、别件不动）。
    const floorFix = fixFloorFrame(data.boxes, layout?.scale);
    if (floorFix) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "room-frame-fixed",
        item: floorFix.name, before: floorFix.before, after: floorFix.after,
        note: `地面 X/Y 与 scale.room 两次都没改对 → 程序按净宽×净深机械纠正（纯轴互换，其他体量一律不动）`,
      });
    }
    delete data.cameras;
    delete data.slots;
  }
  // **尺寸轴向校正：所有轮次都做**（用户 2026-11-02 实障 job-50a48e：左右货架又变成"横贯房间的棕色墙"）。
  //   根因：朝向轮的合并把"长边填在第 2 位"当成"纯互换"收下（见上面 `swapped`），把尺寸步已校正的
  //   [9.3,0.25,2] 又换回 [0.25,9.3,2]，再被 rotZ90 转一次 → 长边落到世界 X，横穿房间。
  //   布局的 `longAxis` 是定稿：每一轮落盘前都按它摆正；没有 longAxis 的用 rotZ 兜底（90/270＝长边该在局部 X）。
  const axisFixed = alignLongAxisSizes(data.boxes) + fixRotatedLongAxis(data.boxes);
  if (axisFixed) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "size-axis-fixed", fixed: axisFixed,
      note: `尺寸轴向校正：${axisFixed} 件的长边与布局声明的 longAxis/rotZ 不符，已交换 X/Y（长度不变）——避免长条件横贯房间/看起来像一面墙`,
    });
  }
  // 朝向轮：机位/站位是从注册表补的，不走完整校验（那只校验 agent 的整份契约）。
  const v = orientMode
    ? { ok: Array.isArray(data.boxes) && data.boxes.length > 0, errors: (Array.isArray(data.boxes) && data.boxes.length) ? [] : ["boxes 为空"] }
    : validatePrevisSpace(data);
  if (!v.ok) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "fail", ok: false, errors: v.errors });
    return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: `预演规格结构校验未过：${v.errors.join("；")}`, issues: v.errors };
  }

  const key = safeName(scene, "scene");
  const skipped = (Array.isArray(data.skipped) ? data.skipped : [])
    .map((s) => ({ name: String(s?.name ?? "").trim(), reason: String(s?.reason ?? "").trim() }))
    .filter((s) => s.name);
  // ① 交代了"不建"的东西**不许再建出来**（模型常一边写 skipped、一边又建，自相矛盾）。
  const dropped = dropSkippedBoxes(data.boxes, skipped);
  if (dropped.dropped.length) {
    data.boxes = dropped.boxes;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "drop-skipped", dropped: dropped.dropped, note: "skipped 里已交代不建的体量，从 boxes 里去掉" });
  }
  // ② 贴墙的长条"顺着墙" + 成排小件收进家具 —— **只在朝向轮做**（用户 2026-10-23：其他轮次不要考虑朝向问题）。
  if (orientMode) {
    const aligned = alignWallRuns(data.boxes);
    if (aligned > 0) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "wall-align", adjusted: aligned, note: "贴墙的长条体量按墙的方向摆正（只交换 X/Y 尺寸）" });
    }
  }
  // **坐标吸附**（纯结构对齐，不改"有什么/在哪排"）：把成排家具的 x/y 吸到共同的行/列上，
  //   这样"中间那列偏了 1m"这种参差不会再流到白模里（用户 2026-10-23：「排列得整齐」）。
  const snapped = snapGroupGrid(data.boxes);
  if (snapped > 0) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "grid-snap", adjusted: snapped, note: "成排家具的坐标吸附到共同的行/列（只对齐，不改数量与位置关系）" });
  }
  // ③ 成排小件（array）伸出家具 → 居中并收缩到家具范围内。**只在朝向轮做**，且**必须在拆单元之前**：
  //   拆出来的 2m 单元如果再跑一次"收进家具"，会被一起吸到同一件家具上（实测：6 个单元全堆到 y=8）。
  const fitted = orientMode ? fitArraysToSupport(data.boxes) : 0;
  if (fitted > 0) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "fit-arrays", adjusted: fitted, note: "成排小件收回家具范围内（居中 + 长宽不超过承载家具）" });
  }
  if (orientMode) {
    const units = splitLongArrays(data.boxes);
    if (units > 0) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "split-arrays", units, note: "整面墙的阵列拆成沿墙排列的单元（每约 2m 一个）" });
    }
  }
  // **长货架/柜按单元拆开**（用户 2026-10-27）：一轮就拆，不等朝向轮——否则 12m 的 asset 会被拉成一面横墙。
  {
    const racks = splitLongRacks(data.boxes);
    if (racks > 0) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "split-racks", units: racks, note: "长货架/柜拆成沿墙的单元（每约 1.8m 一个），避免整条被拉成横墙" });
    }
  }
  // **同类台位按格位对账**（用户 2026-11-05）：把网格外多出来的那张同尺寸台子放回它该占的格位。
  {
    const repairs = repairTableGrid(data.boxes);
    if (repairs.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "grid-repair", repairs,
        note: "同类台位按格位对账：把网格外那张放回该占的格位（有没有白布不是多一件的理由）",
      });
    }
  }
  // **机位/站位不再由体量步产出**（用户 2026-10-24 拆分）：沿用注册表里已有的，
  //   第一次建体量时它们是空的，由 previs-run 紧接着调 previs:placement 一起补上。
  const prevReg = orientMode ? null : await getSceneRegistry(ctx.jobId, scene).catch(() => null);
  const regCameras = orientMode ? (data.cameras || []) : (Array.isArray(prevReg?.cameras) ? prevReg.cameras : []);
  const regSlots = orientMode ? (data.slots || []) : (Array.isArray(prevReg?.slots) ? prevReg.slots : []);
  // ⑤ 躺/坐的人必须有承载面（否则会"躺在地上"）。
  const slotFixed = snapSlotsToSupport(data.boxes, regSlots);
  if (slotFixed > 0) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "slot-support", adjusted: slotFixed, note: "躺/坐槽位的承载面吸附到脚下的家具顶面（没家具就放到最近能躺的家具上）" });
  }
  // ④ 第三步：**结构对账**（程序只做结构）——取清单里显眼物，去 boxes 里点名；对不上的看它有没有在 skipped 里交代。
  //   朝向轮没有清单 → 沿用盘上原有的对账结果，别把它清空。
  const inventoryCheck = orientMode && data.inventoryCheck
    ? data.inventoryCheck
    : reconcileInventory(inv.items, data.boxes, skipped);
  // 尺度契约：朝向轮沿用盘上那份（它只改朝向，不该凭空改尺度）；其它轮用布局步刚量的。
  const spaceScale = orientMode ? (data.scale || null) : (layout?.scale || null);
  const imageSize = built?.imageAbs ? await imagePixelSize(built.imageAbs).catch(() => null) : null;
  const warnings = [
    ...inventoryWarnings(inventoryCheck),
    // 空间完整性（墙/门洞）——纯结构自检，随 space.json 落盘，下一轮会作为"上一轮自检结果"喂回给 agent。
    ...structureWarnings(data.boxes, regSlots),
    // 体量互穿 + 角色净距 + 站位埋进体量（2026-11-03）：只报事实和分离方向，**不改坐标**。
    ...layoutWarnings(data.boxes, regSlots),
    // 「按参考图算精确尺寸」的可校验部分：标尺算式是否自洽、体量有没有铺出报出来的房间。
    ...scaleWarnings(data.boxes, spaceScale, imageSize),
    // 外壳：拿一块大板当天花/四面墙 → 渲出来只有天花板。
    ...shellWarnings(data.boxes),
  ];
  // **「门」不能一刀切**（用户 2026-11-05 指出）：参考机位本身就可能架在门口，门在镜头背后/画外——
  //   这时白模里没有门是**对的**，强制建门反而会造在错墙上、甚至挡住机位。
  //   所以判据改成**以读图清单为准**：
  //     ① 清单里点到了门/门洞/通道口 → 白模必须有对应开口；缺了就拒收（图上有、模型没建＝漏建）。
  //     ② 清单里没提到门 → 不强制（可能画外/参考机位就在门口），只在剧本有人进出时记一条提醒。
  {
    const factsText = (Array.isArray(built.facts) ? built.facts : []).join("\n");
    const boxes = Array.isArray(data.boxes) ? data.boxes : [];
    const hasOpening = boxes.some((b) => (Array.isArray(b?.openings) && b.openings.length)
      || /门|窗洞|通道口|入口/.test(String(b?.name || "")));
    const invDoors = (Array.isArray(inv?.items) ? inv.items : [])
      .filter((it) => /门|门洞|入口|通道口|卷帘|闸门/.test(String(it?.name || "")))
      .map((it) => String(it?.name || "").trim())
      .filter(Boolean);
    if (boxes.length && invDoors.length && !hasOpening) {
      const error = `读图清单里点到了门/通道（${invDoors.slice(0, 3).join("、")}），但白模里**没有任何门或开口**——`
        + `这是漏建，不是"门在画外"：请按参考图把门开在对应的那面墙上（preset:"wall" + openings，或门板 + 门框）后再交付。`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "no-door-fail", ok: false, invDoors, error });
      return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error, issues: [error] };
    }
    const enterMention = /走进来|走了进来|推门|撞门|冲进门|从门口|门口进来|迈进门|推车[^。]{0,8}(进|来)|从外面进来/.test(factsText);
    if (boxes.length && !hasOpening && !invDoors.length && enterMention) {
      warnings.push("剧本里有人进出，但白模里没有门/开口。**如果入口就在参考机位这一侧（门在镜头背后/画外）可以接受**——"
        + "但要在 space.json 的 note 里写明入口在哪一侧；否则请按参考图补门洞，别让人凭空出现在房间中间");
    }
  }

  await writeState(ctx.jobId, `scene3d/${key}/space.json`, {
    scene, at: new Date().toISOString(),
    // **溯源（结构登记，程序填）**：这份空间是照**哪张参考图**、**哪几段原文**、由哪个 agent 建的——
    //   用户验收时第一句话就是"这白模是按哪张图建的"，所以必须落盘（不给它留想象空间）。
    agent: PREVIS_SPACE_AGENT,
    sourceImage: built.sourceImage || "",
    sourceImages: built.sourceImages || [],
    sourceSegments: built.segments || [],
    inventoryFile: inv.ok ? inv.rel : "",   // 第一步"看图列清单"的产物（没拿到就留空）
    unit: "m", axes: "X=左右、Y=纵深、Z=高；地面 z=0",
    boxes: data.boxes, note: String(data.note || ""),
    // **尺度契约**（标尺/像素/1px 米数/净宽净深净高）：由布局步按参考图量出，程序只做算术校验。
    scale: spaceScale,
    skipped,           // agent 自己交代的"没建 + 理由"（对账的第二步依据）
    inventoryCheck,    // 程序对账结果（结构）：显眼物建了哪些 / 跳了哪些 / 还漏了哪些 / 疑似对上的对子
    warnings,          // 结构自检（清单缺漏 + 空间完整性）：下一轮"上一轮自检结果"直接读这里
  });
  const saved = await saveSceneRegistry(ctx.jobId, scene, { cameras: regCameras, slots: regSlots, space: { note: String(data.note || "") } });
  if (!saved.ok) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "fail", ok: false, errors: saved.errors });
    return { ok: false, tool: PREVIS_SPACE_AGENT, scene, error: `位置注册表结构校验未过：${saved.errors.join("；")}`, issues: saved.errors };
  }
  const summary = registrySummary(saved.registry);
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SPACE_AGENT, scene, phase: "done", ok: true,
    sourceImage: built.sourceImage || "", boxes: data.boxes.length, cameras: regCameras.length, slots: regSlots.length, summary,
    inventory: { total: inventoryCheck.total, prominent: inventoryCheck.prominent, built: inventoryCheck.built.length, skipped: inventoryCheck.skipped.length, missing: inventoryCheck.missing },
    warnings,
  });
  return {
    ok: true, tool: PREVIS_SPACE_AGENT, scene,
    space: `scene3d/${key}/space.json`,
    inventory: inv.ok ? inv.rel : "",
    sourceImage: built.sourceImage || "",
    boxes: data.boxes.length, cameras: regCameras.map((c) => c.id), slots: regSlots.map((s) => s.id),
    inventoryCheck, warnings,
    summary,
    note: "空间体量已落盘（机位/站位由 previs:placement 一起产出）。下一步：`run_previs` 出白模渲染图，再把图给人确认。",
  };
}

// —— 检查机位 + 人物站位（2026-10-27 合成一步：两者读同一份体量、写同一份注册表，互不依赖）——
// 两者都**只读**已建好的体量（space.json 的 boxes），各出一份结构；程序按注册表合并，互不覆盖。
function boxesDigest(boxes) {
  return (Array.isArray(boxes) ? boxes : []).map((b) => {
    const c = Array.isArray(b?.center) ? b.center.map((n) => Math.round(Number(n) * 100) / 100) : null;
    const s = Array.isArray(b?.size) ? b.size.map((n) => Math.round(Number(n) * 100) / 100) : null;
    return `- ${String(b?.name || "?")}｜center=${JSON.stringify(c)}｜size=${JSON.stringify(s)}`
      + (b?.asset ? `｜asset=${b.asset}` : "") + (b?.preset ? `｜preset=${b.preset}` : "");
  }).join("\n");
}

// 机位/站位共用材料：场景条目 + 已建体量摘要 + 本场原文（＋角色表/姿势库，按需）。
async function buildPlacementFacts(jobId, scene, { roles = false, poses = false } = {}) {
  const built = await buildFacts(jobId, scene, null, 0);
  if (!built.ok) return built;
  const entry = built.entry || {};
  const facts = [
    "【场景条目（scenes.json，唯一空间事实来源）】\n" + JSON.stringify({
      name: entry.name, space: entry.space ?? null, visualAnchor: entry.visualAnchor ?? null,
      materials: entry.materials ?? null, palette: entry.palette ?? null, lighting: entry.lighting ?? null,
      layout: entry.layout ?? null,
    }, null, 2),
  ];
  const key = safeName(scene, "scene");
  const spaceRes = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
  if (!boxes.length) return { ok: false, error: `读不到 scene3d/${key}/space.json 的 boxes——先跑 run_previs_space 建体量` };
  facts.push(`【已建体量（space.json，共 ${boxes.length} 件；坐标单位米，地面 z=0）】\n${boxesDigest(boxes)}`);
  facts.push(`【本场景的体量备注（建造者写的布局）】\n${String(spaceRes.data?.note || "（无）")}`);
  const slices = [];
  // **整场原文都要给**（2026-11-02 实障，用户追问的根因）：这里以前只给前 6 段，
  //   停尸间第 10 段起才进场的「壮硕男人/高个子女人」站位 agent 根本没看到 →
  //   站位只给女主、走位也只有女主，预演里那两个人永远不出现。按字符预算控制，不按段数硬砍。
  const SLICE_BUDGET = 24000;
  let sliceChars = 0;
  let omitted = 0;
  for (const n of (Array.isArray(built.segments) ? built.segments : [])) {
    const a = await segmentAnchorFacts(jobId, n);
    if (!a.ok || !String(a.slicedText || "").trim()) continue;
    const block = `— 第 ${n} 段\n${a.slicedText}`;
    if (slices.length && sliceChars + block.length > SLICE_BUDGET) { omitted += 1; continue; }
    slices.push(block);
    sliceChars += block.length;
  }
  facts.push(slices.length
    ? `【本场原文（程序按段切片，共 ${(Array.isArray(built.segments) ? built.segments : []).length} 段${omitted ? `，其中 ${omitted} 段因体量省略` : ""}）】\n${slices.join("\n\n")}`
    : "【本场原文】分段表里没有标注为该场景的段——只按【场景条目】与体量摆，不要编原文没有的人或动作。");
  // 每段出场人物（`segments.json` 的 `characters` 是标注师按原文填的结构事实）：
  //   站位 agent 必须能看到"后面哪几段有人进场"，否则它只按前几段摆一个主角就收工。
  const segRes = await readState(jobId, "segments.json");
  const allSegs = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const bySeg = allSegs
    .filter((s) => String(s?.scene || "").trim() === scene)
    .map((s) => {
      const chars = Array.isArray(s?.characters) ? s.characters.map((c) => String(c).trim()).filter(Boolean) : [];
      return chars.length ? `- 第 ${s.index} 段（${String(s.title || "").trim()}）：${chars.join("、")}` : "";
    })
    .filter(Boolean);
  if (bySeg.length) {
    facts.push(`【本场各段出场人物（segments.json 原始事实，逐字照抄）】\n${bySeg.join("\n")}\n（有实体出场的人要有站位，预演才拍得到；具体给谁站位由你判断）`);
  }
  if (roles) {
    const rolesRes = await readState(jobId, "roles.json");
    const list = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
    facts.push(list.length
      ? "【角色表（名字逐字用这里的；voiceOnly=true 的人不给站位）】\n"
        + list.map((r) => `- ${r.name}${r.voiceOnly ? "（无实体，只出声）" : ""}｜身高=${r.height || "未写"}｜体型=${r.build || "未写"}`).join("\n")
      : "【角色表】读不到 roles.json（只给原文里点名的角色）。");
  }
  if (poses) {
    const list = await listAllPoses();
    if (list.length) {
      facts.push("【可选姿势（`pose` 只能逐字取这里）】\n" + list.join(" / ")
        + "\n躺/趴用 `Lie_Supine` / `Lie_Prone`（程序自带姿态）；其余照原文挑。");
    }
  }
  return { ok: true, facts, images: Array.isArray(built.imageAbsList) ? built.imageAbsList : [] };
}

// 机位朝向预检：**cam-ref 必须是"从 -Y 往 +Y 看"**（我们全域约定的参考图视点，前墙在 y=-净深/2）。
//   2026-11-03 实障：中途一轮 cam-ref 被排成了从后往前看（反 180°），渲出来跟参考图左右前后全反，
//   复核拿它逐项比就会得出"全都不对"的假结论。这里只报警、交给模型改，不替它翻机位。
function cameraFacingWarnings(cameras) {
  const out = [];
  for (const c of Array.isArray(cameras) ? cameras : []) {
    const id = String(c?.id || "");
    if (!/ref/i.test(id)) continue;
    const pos = Array.isArray(c?.pos) ? c.pos.map(Number) : null;
    const look = Array.isArray(c?.lookAt) ? c.lookAt.map(Number) : null;
    if (!pos || !look || pos.length !== 3 || look.length !== 3) continue;
    if (![pos[1], look[1]].every(Number.isFinite)) continue;
    if (pos[1] >= look[1] - 0.01) {
      out.push(`机位「${id}」是**从后往前看**（pos.y=${pos[1]} ≥ lookAt.y=${look[1]}）——参考图视点约定是**从 -Y 往 +Y 看**，这台反了 180°；把 yaw 改成 180，或把机位挪到目标的 -Y 侧`);
    }
  }
  return out;
}

// 机位遮挡预检：把"这一台机位里谁被谁挡住 / 机位是不是插进墙里"变成**可回灌的事实行**。
//   渲染前算（盒子射线），和 Blender 渲完的射线实测同口径，但能提前一轮暴露。
//   只报事实，不动机位、不改站位（用户 2026-11-02：「程序只检测、不兜底」）。
function placementOcclusions(cameras, slots, boxes) {
  const subjects = (Array.isArray(slots) ? slots : []).map((s) => {
    const p = Array.isArray(s?.pos) ? s.pos.map(Number) : null;
    if (!p || p.length !== 3 || !p.every(Number.isFinite)) return null;
    const pose = String(s?.pose || "");
    const height = /lie|lying|sleep|躺/i.test(pose) ? 0.5 : (/sit|crouch|kneel|跪|坐/i.test(pose) ? 1.05 : 1.7);
    return { name: String(s?.occupant || s?.id || "?"), pos: p, height };
  }).filter(Boolean);
  const out = [];
  for (const c of Array.isArray(cameras) ? cameras : []) {
    out.push(...cameraOcclusionWarnings(c, boxes, subjects));
  }
  return out;
}

// 机位 + 站位一次问完：材料取并集（角色表/姿势清单只有站位要用），两个字段各自校验、一次落盘。
//   机位是硬要求（没有机位渲不出白模图）；站位可缺（缺了就沿用注册表里已有的，白模照渲）。
async function runPlacementAgent({ jobId, scene, ctx }) {
  const agent = PREVIS_PLACEMENT_AGENT;
  const built = await buildPlacementFacts(jobId, scene, { roles: true, poses: true });
  if (!built.ok) return { ok: false, tool: agent, scene, error: built.error };
  const system = [await fs.readFile(PREVIS_PLACEMENT_PROMPT, "utf8"), agentSkillNotes(agent)].filter(Boolean).join("\n\n");
  await logEvent(jobId, { type: "previs", agent, scene, phase: "start", images: built.images.length });
  const out = await askAgent(jobId, agent, {
    newFacts: built.facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
    sessionKey: `${agent}:${scene}`,
  });
  if (!out.ok) return { ok: false, tool: agent, scene, error: out.error || `${agent} 调用失败` };
  let parsed = null;
  try {
    parsed = extractJson(out.data?.text);
  } catch (error) {
    await logEvent(jobId, { type: "previs", agent, scene, phase: "fail", error: `输出无法解析为 JSON：${error.message}` });
    return { ok: false, tool: agent, scene, error: `${agent} 的输出不是合法 JSON（${error.message}）——让它重出，别硬猜` };
  }
  const cameras = Array.isArray(parsed?.cameras) ? parsed.cameras : null;
  if (!cameras || !cameras.length) {
    await logEvent(jobId, { type: "previs", agent, scene, phase: "fail", error: "cameras 为空" });
    return { ok: false, tool: agent, scene, error: `${agent} 没产出 cameras（没有机位就渲不出来）` };
  }
  const prev = await getSceneRegistry(jobId, scene).catch(() => null);
  const prevSlots = Array.isArray(prev?.slots) ? prev.slots : [];
  // **站位只给角色表里的人**（用户 2026-11-05 实障）：排位把「台子上蒙白布的人形物体」当成角色建了站位，
  //   白模里就多出一个蓝色人体模型（不是任何角色）。occupant 不在 roles.json 的 name/aliases 里 → 直接剔除。
  const rolesRes = await readState(jobId, "roles.json").catch(() => ({ ok: false }));
  const roleChars = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  const roleNames = new Set();
  for (const r of roleChars) {
    const n = String(r?.name || "").trim();
    if (n) roleNames.add(n);
    for (const a of (Array.isArray(r?.aliases) ? r.aliases : [])) {
      const s = String(a || "").trim();
      if (s) roleNames.add(s);
    }
  }
  const isRoleOccupant = (occ) => {
    const s = String(occ || "").trim();
    if (!s) return true;                       // 空 occupant＝"没人"的槽位，保留
    if (!roleNames.size) return true;          // 没有角色表就不敢乱删（避免把整场清空）
    return roleNames.has(s);
  };
  // 一次「模型输出 → 可落盘位置」的完整换算：站位合并旧值 / `on` 绑定 / 机位锚点 / 落点几何修正。
  //   机位遮挡回灌要用**同一套**换算，所以抽成闭包——两份逻辑各写一遍迟早漂移。
  //   **重排站位不能把已调好的姿势/朝向冲掉**（用户 2026-10-25 实障 job-071402）：
  //   站位 agent 重排时常常只写 id/occupant/pos，`pose`/`heading`/`facing` 留空 → 整表覆盖后
  //   人从"躺着"变回"站着"、朝向也回到 0。口径：**新值有就用新的，缺的沿用同 id 的旧值**。
  const applyPlacement = async (doc) => {
    const newSlots = Array.isArray(doc?.slots) ? doc.slots : null;
    // **姿势锁定/回归校验**（用户 2026-11-09 实障）：排位 agent 整表重写时把 slot-1 从「Lie_Supine（躺台面）」
    //   改成了「Crouch_Idle_Loop（地面蹲）」并一路沿用；白模按蹲姿烘焙 → 渲染里躺姿动作缺失、退化成蹲姿。
    //   口径：**躺/坐这类"承载面上的姿势"不被排位轮静默改掉**——保留上一版姿势，并记一条问题（复发计数）。
    const LYING_POSE = /lie|lying|supine|prone|sleep|躺/i;
    const SEATED_POSE = /sit|sitting|kneel|坐|跪/i;
    const poseRegressions = [];
    const rawSlots = newSlots && newSlots.length
      ? newSlots.map((s) => {
        const old = prevSlots.find((o) => String(o?.id) === String(s?.id));
        if (!old) return s;
        const blank = (v) => v == null || String(v).trim() === "";
        const oldPose = String(old?.pose || "").trim();
        const newPose = String(s?.pose || "").trim();
        let locked = null;
        if (oldPose && newPose && oldPose !== newPose) {
          const oldSpecial = LYING_POSE.test(oldPose) || SEATED_POSE.test(oldPose);
          const sameKind = (LYING_POSE.test(newPose) && LYING_POSE.test(oldPose))
            || (SEATED_POSE.test(newPose) && SEATED_POSE.test(oldPose));
          if (oldSpecial && !sameKind) locked = { id: String(s?.id || ""), occupant: String(s?.occupant || ""), oldPose, newPose };
        }
        if (locked) poseRegressions.push(locked);
        return {
          ...s,
          ...(blank(s?.pose) && !blank(old.pose) ? { pose: old.pose } : {}),
          ...(locked ? { pose: oldPose, poseLockedFrom: newPose } : {}),
          ...(blank(s?.heading) && old.heading != null ? { heading: old.heading } : {}),
          ...(blank(s?.facing) && !blank(old.facing) ? { facing: old.facing } : {}),
          ...(blank(s?.on) && !blank(old.on) ? { on: old.on } : {}),
        };
      })
      : prevSlots;
    if (poseRegressions.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "pose-regression",
        locked: poseRegressions,
        note: `排位把 ${poseRegressions.length} 个"躺/坐"姿势改成了别的姿势 → 已保留上一版（姿势锁定），并记进问题台账`,
      }).catch(() => {});
      for (const r of poseRegressions) {
        await logIssue(jobId, {
          kind: "agent",
          what: `站位「${r.id}${r.occupant ? `·${r.occupant}` : ""}」的姿势被排位从「${r.oldPose}」改成「${r.newPose}」——程序已保留原姿势（姿势锁定）`,
          evidence: `场景「${scene}」：排位输出与上一版注册表不一致；白模按错误姿势重建会让渲染里的躺/坐动作缺失（实测会退化成蹲姿）`,
          by: "previs:placement", scene, phase: "pose-regression",
          fingerprint: `pose-regression|${scene}|${r.id}|${r.oldPose}->${r.newPose}`,
        }).catch(() => {});
      }
    }
    // **非角色站位剔除**（用户 2026-11-05）：白模里那个蓝色人体就是「台子上蒙白布的人形物体」——
    //   它不是角色，不该有站位/不该渲成人形。剔掉并如实记账。
    const droppedSlots = rawSlots.filter((s) => !isRoleOccupant(s?.occupant));
    if (droppedSlots.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "slot-non-role",
        dropped: droppedSlots.map((s) => `${s?.id || "?"}→「${s?.occupant || ""}」`),
        note: "剔除不是角色的站位（occupant 不在 roles.json 的 name/aliases 里）——白模不会再多出一个人体",
      }).catch(() => {});
    }
    const merged = rawSlots.filter((s) => isRoleOccupant(s?.occupant));
    let camerasResolved = Array.isArray(doc?.cameras) ? doc.cameras : [];
    // **角色 ↔ 台子的结构绑定**：`on` 指向哪件体量，就把 pos 吸到那件体量的顶面/占地内（名字对不上如实记）。
    const spaceRes = await readState(jobId, `scene3d/${safeName(scene, "scene")}/space.json`).catch(() => ({ ok: false }));
    const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
    const anchor = bindSlotsToAnchors(boxes, merged);
    if (anchor.fixed || anchor.unknown.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "slot-anchor",
        fixed: anchor.fixed, unknown: anchor.unknown,
        note: anchor.unknown.length
          ? `有 ${anchor.unknown.length} 个站位的 on 名字不在体量清单里（${anchor.unknown.map((u) => `${u.id}→「${u.on}」`).join("、")}）——未做吸附，请核对`
          : `按 on 把 ${anchor.fixed} 个站位吸到对应体量的顶面/占地内`,
      }).catch(() => {});
    }
    // **机位锚点 → pos/lookAt**（程序算，不再让模型猜）：锁定体量名 + 距离/高度/方位角/焦段。
    const camRes = resolveCameraAnchors(boxes, camerasResolved);
    camerasResolved = camRes.cameras;
    if (camRes.fixed.length || camRes.unknown.length || camRes.clamped.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "cam-anchor",
        anchored: camRes.fixed, unknown: camRes.unknown, lensClamped: camRes.clamped,
        note: camRes.unknown.length
          ? `有 ${camRes.unknown.length} 个机位的 target 不在体量清单里（${camRes.unknown.map((u) => `${u.id}→「${u.target}」`).join("、")}）——未换算，仍用自由 pos/lookAt，请核对`
          : `按 target 把 ${camRes.fixed.length} 个机位换算成 pos/lookAt（距离/高度/焦段已卡范围）`,
      }).catch(() => {});
    }
    // **落点几何修正**：机位进墙 / 站位埋进体量 / 站位悬空 —— 必须在锚点换算之后、落盘之前。
    const geo = fixPlacementGeometry(boxes, camerasResolved, merged);
    if (geo.fixed.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "placement-geometry",
        fixed: geo.fixed,
        note: `几何修正 ${geo.fixed.length} 处（机位/站位落进体量或悬空）`,
      }).catch(() => {});
    }
    return { camerasResolved, slots: merged, boxes };
  };
  let applied = await applyPlacement(parsed);
  // **渲染前的机位遮挡预检**（用户 2026-11-03）：先算"谁被挡住"，把事实退回模型改一次；
  //   程序不动机位、不兜底；只接受**冲突变少**的那一版，改坏了就退回原来那版。
  let occlusions = [
    ...placementOcclusions(applied.camerasResolved, applied.slots, applied.boxes),
    ...cameraFacingWarnings(applied.camerasResolved),
  ];
  if (occlusions.length) {
    const outFix = await askAgent(jobId, agent, {
      newFacts: [...built.facts, `【程序机位遮挡预检（纯几何事实；请改机位或站位，不要改场景内容）】\n${occlusions.map((x) => `- ${x}`).join("\n")}`],
      system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: built.images,
      sessionKey: `${agent}:${scene}`,
    });
    let fixed = null;
    if (outFix.ok) {
      try {
        const doc2 = extractJson(outFix.data?.text);
        if (Array.isArray(doc2?.cameras) && doc2.cameras.length) {
          const cand = await applyPlacement(doc2);
          const left = [
            ...placementOcclusions(cand.camerasResolved, cand.slots, cand.boxes),
            ...cameraFacingWarnings(cand.camerasResolved),
          ];
          if (left.length < occlusions.length) fixed = { ...cand, occlusions: left };
        }
      } catch { /* 改不出来 → 保留第一版，如实记 */ }
    }
    if (fixed) {
      applied = fixed;
      occlusions = fixed.occlusions;
    }
    await logEvent(jobId, {
      type: "previs", agent, scene, phase: "placement-occlusion",
      remaining: occlusions.length,
      note: fixed
        ? `机位遮挡预检：退回模型改过一版，冲突降到 ${occlusions.length} 条`
        : `机位遮挡预检：冲突 ${occlusions.length} 条（模型改后没有变好，保留原机位，未兜底）`,
    }).catch(() => {});
  }
  const { camerasResolved, slots } = applied;
  if (!(Array.isArray(parsed?.slots) && parsed.slots.length)) {
    await logEvent(jobId, {
      type: "previs", agent, scene, phase: "warn",
      note: parsed?.slots == null
        ? `本场没有产出 slots：沿用注册表里已有的 ${prevSlots.length} 个站位（白模照渲）`
        : `slots 是空数组：沿用注册表里已有的 ${prevSlots.length} 个站位`,
    });
  }
  const saved = await saveSceneRegistry(jobId, scene, { cameras: camerasResolved, slots, space: prev?.space || null });
  if (!saved.ok) {
    await logEvent(jobId, { type: "previs", agent, scene, phase: "fail", errors: saved.errors });
    return { ok: false, tool: agent, scene, error: `机位/站位结构校验未过：${saved.errors.join("；")}`, issues: saved.errors };
  }
  await logEvent(jobId, {
    type: "previs", agent, scene, phase: "done", ok: true,
    cameras: cameras.map((c) => c?.id), slots: slots.map((s) => s?.id),
  });
  return { ok: true, tool: agent, scene, cameras, slots, occlusions, summary: registrySummary(saved.registry) };
}

export async function runPrevisPlacement(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: PREVIS_PLACEMENT_AGENT, error: "缺 scene（要给哪个场景排机位/站位）" };
  return runPlacementAgent({ jobId: ctx.jobId, scene, ctx });
}

// —— 本轮看图自检（用户 2026-10-24 定）——
//   "先照参考图排一轮 → 立刻渲 → 把**参考图 + 本轮渲染图 + 当前规格**交回复核 agent
//    → **由模型自己判定需不需要第二轮**：不需要就 pass，需要就当场改、程序再渲一次"。
//   判据只认模型给的 `needFix`（用户明确：不要拿"字段是否一致"当判据，那不可能完全一致）。
//   三个方向一次核完（用户 2026-10-27）：模型只给"要改的那个方向"的完整列表，程序按方向逐份校验、逐份落盘。
async function currentRenderImages(jobId, scene, limit = 6) {
  const key = safeName(scene, "scene");
  const dir = stateFile(jobId, `scene3d/${key}/render`);
  let files = [];
  try { files = await fs.readdir(dir); } catch { return []; }
  return files
    .filter((f) => /\.png$/i.test(f) && !/-depth\.png$/i.test(f))
    .sort()
    .slice(0, limit)
    .map((f) => path.join(dir, f));
}

async function runDirectionReview({ jobId, scene, ctx }) {
  const agent = PREVIS_REVIEW_AGENT;
  const built = await buildPlacementFacts(jobId, scene, { roles: true, poses: true });
  if (!built.ok) return { ok: false, error: built.error };
  const key = safeName(scene, "scene");
  const renders = await currentRenderImages(jobId, scene);
  if (!renders.length) {
    // 没有渲染图＝没有可复核的依据（不猜、不空转）。
    return { ok: true, changed: false, skipped: "没有本轮白模渲染图可看" };
  }
  const spaceRes = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const spec = spaceRes.ok ? spaceRes.data : null;
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  const facts = [
    ...built.facts,
    `【当前空间规格（要改就是这份）】\n${JSON.stringify({
      note: String(spec?.note || ""), skipped: Array.isArray(spec?.skipped) ? spec.skipped : [], boxes: Array.isArray(spec?.boxes) ? spec.boxes : [],
    }, null, 2)}`,
    `【当前机位表（要改就是这份）】\n${JSON.stringify(Array.isArray(reg?.cameras) ? reg.cameras : [], null, 2)}`,
    `【当前站位表（要改就是这份）】\n${JSON.stringify(Array.isArray(reg?.slots) ? reg.slots : [], null, 2)}`,
  ];
  facts.push(`【图序（先参考图、后本轮渲染图）】前 ${built.images.length} 张是这个场景的参考图；`
    + `后面 ${renders.length} 张是**本轮白模渲染图**（${renders.map((p) => path.basename(p)).join(" / ")}）。`
    + "**参考图＝目标长相，渲染图＝这一版实际长相，对着比。**");
  // **同视点对照**（用户 2026-10-25 定）：机位表第一台是 cam-ref（复刻参考图视点）。
  //   只拿 cam-ref 那张和参考图逐项比左右/前后/大小；其他机位只用来核遮挡与人物，**不要跨视点比布局**。
  const refRender = renders.find((p) => /(^|[\\/])cam-ref(?:-depth)?\.png$/i.test(p));
  facts.push(refRender
    ? `【同视点对照（硬要求）】**${path.basename(refRender)} 是与参考图同视点的渲染图**——`
      + "先拿它和参考图逐项比（左右/前后/大小/朝向）；**其它机位的图只用来核遮挡、人物、穿模，不要拿它们比布局**"
      + "（视点不同，左右/前后本来就会变，比了只会越改越乱）。"
    : "【同视点对照】这一轮机位表里**没有 cam-ref**（无法与参考图同视点比对）——"
      + "只核能在当前机位里确认的事实（缺失、穿模、比例明显失真、人物被挡）；**不要**凭不同视点推断左右/前后。");
  const system = [await fs.readFile(PREVIS_REVIEW_PROMPT, "utf8"), agentSkillNotes(agent)].filter(Boolean).join("\n\n");
  await logEvent(jobId, { type: "previs", agent, scene, phase: "start", images: renders.length });
  const out = await askAgent(jobId, agent, {
    newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    images: [...built.images, ...renders],
    sessionKey: `${agent}:${scene}`,
  });
  if (!out.ok) return { ok: false, error: out.error || `${agent} 调用失败` };
  let parsed = null;
  try {
    parsed = extractJson(out.data?.text);
  } catch (error) {
    return { ok: false, error: `${agent} 的输出不是合法 JSON（${error.message}）` };
  }
  // **模型自己的判定**：needFix=false（或老写法 pass=true）＝这一版不用第二轮。
  const needFix = parsed?.needFix === true || parsed?.pass === false;
  const why = String(parsed?.why || "").slice(0, 400);
  if (!needFix) {
    await logEvent(jobId, { type: "previs", agent, scene, phase: "pass", why });
    return { ok: true, changed: false, why };
  }

  const changes = { boxes: 0, cameras: 0, slots: 0 };
  const issues = [];
  // ① 体量：整表替换（含 skipped 过滤 + 网格吸附），warnings 用当前站位重算。
  const boxList = Array.isArray(parsed?.boxes) && parsed.boxes.length ? parsed.boxes : null;
  if (boxList) {
    const v = validatePrevisSpace({ scene, boxes: boxList, cameras: [], slots: [] });
    if (!v.ok) {
      issues.push(`boxes 结构不合格：${v.errors.join("；")}`);
    } else {
      const skipped = Array.isArray(spec?.skipped) ? spec.skipped : [];
      const boxes = dropSkippedBoxes(boxList, skipped).boxes;
      const snapped = snapGroupGrid(boxes);
      const regSlots = Array.isArray(reg?.slots) ? reg.slots : [];
      await writeState(jobId, `scene3d/${key}/space.json`, {
        ...(spec || {}), scene, at: new Date().toISOString(),
        boxes,
        note: String(parsed?.note || spec?.note || ""),
        skipped,
        inventoryCheck: spec?.inventoryCheck || null,
        warnings: [
          ...inventoryWarnings(spec?.inventoryCheck),
          ...structureWarnings(boxes, regSlots),
          ...layoutWarnings(boxes, regSlots),
          ...scaleWarnings(boxes, spec?.scale || null),
          ...shellWarnings(boxes),
        ],
      });
      changes.boxes = boxes.length;
      await logEvent(jobId, { type: "previs", agent, scene, phase: "fixed", kind: "boxes", boxes: boxes.length, gridSnapped: snapped, why });
    }
  }
  // ② 机位 / ③ 站位：位置注册表是「读-改-写」，两份**一次**写（避免先后覆盖）。
  const camList = Array.isArray(parsed?.cameras) && parsed.cameras.length ? parsed.cameras : null;
  const slotList = Array.isArray(parsed?.slots) && parsed.slots.length ? parsed.slots : null;
  // 复核改站位时同样按 `on` 做结构绑定（不然"改完还是不在那张台上"）。
  if (slotList) {
    const boxesNow = boxList || (Array.isArray(spec?.boxes) ? spec.boxes : []);
    const anchor = bindSlotsToAnchors(boxesNow, slotList);
    if (anchor.fixed || anchor.unknown.length) {
      await logEvent(jobId, {
        type: "previs", agent, scene, phase: "slot-anchor", fixed: anchor.fixed, unknown: anchor.unknown,
        note: anchor.unknown.length
          ? `${anchor.unknown.length} 个站位的 on 不在体量清单里（${anchor.unknown.map((u) => `${u.id}→「${u.on}」`).join("、")}）`
          : `复核后按 on 把 ${anchor.fixed} 个站位吸到对应体量上`,
      }).catch(() => {});
    }
  }
  if (camList || slotList) {
    const saved = await saveSceneRegistry(jobId, scene, {
      cameras: camList || (Array.isArray(reg?.cameras) ? reg.cameras : []),
      slots: slotList || (Array.isArray(reg?.slots) ? reg.slots : []),
      space: reg?.space || null,
    });
    if (!saved.ok) {
      issues.push(`机位/站位结构不合格：${saved.errors.join("；")}`);
    } else {
      if (camList) {
        changes.cameras = camList.length;
        await logEvent(jobId, { type: "previs", agent, scene, phase: "fixed", kind: "cameras", cameras: camList.map((c) => c?.id), why });
      }
      if (slotList) {
        changes.slots = slotList.length;
        await logEvent(jobId, { type: "previs", agent, scene, phase: "fixed", kind: "slots", slots: slotList.map((s) => s?.id), why });
      }
    }
  }
  const changed = changes.boxes + changes.cameras + changes.slots > 0;
  if (!changed) {
    const detail = issues.length ? issues.join("；") : `${agent} 说需要改、但没给 boxes/cameras/slots 任何一份列表（程序不猜）`;
    return { ok: false, error: detail, why, issues };
  }
  return { ok: true, changed: true, count: changes.boxes + changes.cameras + changes.slots, changes, why, issues };
}

export async function runPrevisReview(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: PREVIS_REVIEW_AGENT, error: "缺 scene" };
  return runDirectionReview({ jobId: ctx.jobId, scene, ctx });
}


// —— 只重渲（不跑 agent）——
// 用户 2026-10-25：「如果我说最里面的墙壁左侧、图片中颜色不同的部分是门，需要添加，那么现在是在现有白模的基础上添加吗」
//   以前不是：改完 space.json 只能再跑 `run_previs_model`，那会把体量/机位/站位 agent 全部重新拉起来＝整体重做。
//   白模的渲染输入就是 space.json + 位置契约，所以**改完规格直接重渲**就够了（`previs-run.mjs --no-agent`）。
async function rerenderOnly(jobId, scene, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const script = path.join(V2_ROOT, "tools", "previs-run.mjs");
  const run = await withBlenderSlot(() => new Promise((resolve) => {
    execFile(process.execPath, [script, jobId, String(scene), "--no-agent"], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, V2_DATA_DIR: DATA_DIR },
    }, (error, stdout, stderr) => resolve({
      ok: !error,
      error: error ? String(error.message || error) : "",
      stdout: String(stdout || ""),
      stderr: String(stderr || ""),
    }));
  }), { jobId });
  if (!run.ok) return { ok: false, error: run.error || "重渲失败", stderrTail: run.stderr.slice(-600) };
  const key = safeName(scene, "scene");
  const previsRes = await readState(jobId, `scene3d/${key}/previs.json`).catch(() => ({ ok: false }));
  const renders = (previsRes.ok && Array.isArray(previsRes.data?.renders) ? previsRes.data.renders : [])
    .map((r) => r.rel || r).filter(Boolean);
  return { ok: true, renders, stdoutTail: run.stdout.slice(-400) };
}

// —— 路径级原子编辑（P6，2026-10-20）——
// 只改 space.json 里**点名的字段**（如挪一个盒子 / 改尺寸），整批全成全败，改完全文再校验一次。
// 为什么：让"只挪一个体量"不必整篇重写——整篇重写最容易顺手丢字段、改坏别的体量。
// 只认 space.json 的字段（boxes/note/skipped…）；机位/站位在 positions.json，走它自己的入口改。
export async function patchPrevisSpace(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: "patch_previs_space", error: "缺 scene（改哪个场景的 space.json）" };
  const operations = Array.isArray(args.operations) ? args.operations : null;
  if (!operations || !operations.length) {
    return { ok: false, tool: "patch_previs_space", error: "缺 operations（[{path,op,value?}]，op=add/replace/remove；路径相对 space.json）" };
  }
  const key = safeName(scene, "scene");
  const rel = `scene3d/${key}/space.json`;
  const cur = await readState(ctx.jobId, rel);
  if (!cur.ok) {
    return { ok: false, tool: "patch_previs_space", scene, error: `读不到 ${rel}：${cur.error}——先用 run_previs_space 建好白模规格再改` };
  }
  const applied = applyJsonOps(cur.data, operations);
  if (!applied.ok) {
    await logEvent(ctx.jobId, { type: "previs", phase: "patch-fail", scene, issues: applied.errors });
    return {
      ok: false, tool: "patch_previs_space", scene,
      error: `路径编辑未生效（**整批回滚，原文未改**）：${applied.errors.join("；")}`,
      issues: applied.errors,
    };
  }
  // 整体校验：cameras/slots 不在 space.json 里，用现有位置注册表补齐后再校验（形状与 run_previs_space 同一口径）。
  const reg = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
  const next = { ...applied.doc, scene };
  const check = validatePrevisSpace({
    ...next,
    cameras: Array.isArray(next.cameras) ? next.cameras : (reg?.cameras || []),
    slots: Array.isArray(next.slots) ? next.slots : (reg?.slots || []),
  });
  if (!check.ok) {
    await logEvent(ctx.jobId, { type: "previs", phase: "patch-fail", scene, issues: check.errors });
    return {
      ok: false, tool: "patch_previs_space", scene,
      error: `改完后结构校验未过（**未落盘**）：${check.errors.join("；")}`,
      issues: check.errors,
    };
  }
  const at = new Date().toISOString();
  await writeState(ctx.jobId, rel, { ...next, at, patchedAt: at, patchOps: operations.length });
  await logEvent(ctx.jobId, {
    type: "previs", phase: "patched", scene, ops: operations.length,
    boxes: Array.isArray(next.boxes) ? next.boxes.length : 0,
  });
  // 默认**只重渲**（用户 2026-10-25：改一处不该整场重做）。`render:false` 可只改不渲（连续多次微调时用）。
  let renders = [];
  let renderError = "";
  if (args.render !== false) {
    const re = await rerenderOnly(ctx.jobId, scene);
    if (re.ok) {
      renders = re.renders;
      await logEvent(ctx.jobId, { type: "previs", phase: "space-rerendered", scene, renders, note: "改完规格已只重渲白模（没跑 agent、没重排体量）" });
    } else {
      renderError = `改动已落盘，但重渲失败：${re.error}`;
      await logEvent(ctx.jobId, { type: "previs", phase: "space-render-fail", scene, error: renderError, stderrTail: re.stderrTail });
    }
  }
  return {
    ok: true, tool: "patch_previs_space", scene, space: rel,
    applied: operations.length,
    boxes: Array.isArray(next.boxes) ? next.boxes.length : 0,
    renders,
    rendered: Boolean(renders.length),
    ...(renderError ? { renderError } : {}),
    note: args.render === false
      ? "已按路径改 space.json（整批成功）；按要求没重渲——要看到改动要调本工具并允许 render（或 run_previs_model）。"
      : renderError
        ? "已按路径改 space.json（整批成功）；**重渲失败**（改动已在盘上，图还是旧的，见 renderError）。"
        : `已按路径改 space.json（整批成功）并**只重渲**了白模（${renders.length} 张图）——没有重跑 agent、没有重排体量/机位。`,
  };
}

// —— 看图"就地追加"（用户 2026-10-25）——
//   场景：用户指着参考图说「最里面那面墙左侧、颜色不同的那块是门，要加上」。
//   分工：**agent 看图 → 只输出"往 boxes 里追加什么"（ops）**；**程序只做原子追加 + 只重渲**。
//   为什么不让复核 agent 干：它要求模型**整表重写 boxes**（几十个体量）——为加一扇门重写全表，
//   最容易顺手改坏别处（用户 2026-10-25 的担心就是"改一处变整体重做"）。
export const PREVIS_SPACE_ADD_AGENT = "previs:space.add";
const PREVIS_ADD_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.space.add.txt");

export async function addPrevisDetail(args = {}, ctx = {}) {
  const tool = "add_previs_detail";
  const jobId = ctx.jobId;
  const scene = String(args.scene || "").trim();
  const request = String(args.request || "").trim();
  if (!scene) return { ok: false, tool, error: "缺 scene（给哪个场景加）" };
  if (!request) {
    return { ok: false, tool, scene, error: "缺 request（要加什么、在哪：如「最里面那面墙的左侧，参考图里颜色不同的那块是门，加上门洞」）" };
  }
  const key = safeName(scene, "scene");
  const rel = `scene3d/${key}/space.json`;
  const cur = await readState(jobId, rel);
  if (!cur.ok) return { ok: false, tool, scene, error: `读不到 ${rel}——先让这个场景建好白模规格` };
  const boxes = Array.isArray(cur.data?.boxes) ? cur.data.boxes : [];
  if (!boxes.length) return { ok: false, tool, scene, error: `${rel} 里没有 boxes（没有可追加的底子）` };

  const built = await buildPlacementFacts(jobId, scene, {});
  if (!built.ok) return { ok: false, tool, scene, error: built.error };
  const renders = await currentRenderImages(jobId, scene);
  const numbered = boxes.map((b, i) => ({ index: i, ...b }));
  const facts = [
    ...built.facts,
    `【当前空间规格（**只许追加，不许重写**）】每条前面是它在 boxes 里的下标：\n${JSON.stringify(numbered, null, 2)}`,
    `【用户要加的东西】${request}`,
    `【图序】前 ${built.images.length} 张是这个场景的参考图；后面 ${renders.length} 张是**本轮白模渲染图**`
      + `（${renders.map((p) => path.basename(p)).join(" / ")}）。用参考图确认"那块是什么"，用渲染图找到它对应 boxes 里的哪一条。`,
  ];
  const system = [await fs.readFile(PREVIS_ADD_PROMPT, "utf8"), agentSkillNotes(PREVIS_SPACE_ADD_AGENT)].filter(Boolean).join("\n\n");
  await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "start", request, boxes: boxes.length, images: renders.length });
  const out = await askAgent(jobId, PREVIS_SPACE_ADD_AGENT, {
    newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    images: [...built.images, ...renders],
    sessionKey: `${PREVIS_SPACE_ADD_AGENT}:${scene}`,
  });
  if (!out.ok) return { ok: false, tool, scene, error: out.error || `${PREVIS_SPACE_ADD_AGENT} 调用失败` };
  let parsed = null;
  try { parsed = extractJson(out.data?.text); } catch (error) {
    return { ok: false, tool, scene, error: `${PREVIS_SPACE_ADD_AGENT} 的输出不是合法 JSON（${error.message}）` };
  }
  const why = String(parsed?.why || "").slice(0, 400);
  const ops = Array.isArray(parsed?.ops) ? parsed.ops : [];
  if (!ops.length) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "empty", why });
    return { ok: false, tool, scene, error: `模型没给出可追加的东西${why ? `：${why}` : "（也没说原因）"}`, why };
  }
  // **只允许往 boxes 里追加**（结构闸门：这是"增量"，不是重写）。
  const bad = ops.filter((o) => String(o?.op) !== "add" || !Array.isArray(o?.path) || String(o.path[0]) !== "boxes");
  if (bad.length) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "reject", ops: bad.length, why });
    return { ok: false, tool, scene, error: `只接受往 boxes 里追加（add）；收到 ${bad.length} 条别的操作 → 已整批拒收（程序不猜）`, issues: bad.map((o) => `${o?.op} ${(o?.path || []).join(".")}`) };
  }
  // 墙还没有 `openings` 时，模型只写一条 append 会"路径不存在"——程序补一个空数组（结构补全，不判内容）。
  const pre = [];
  for (const o of ops) {
    const p = Array.isArray(o?.path) ? o.path : [];
    if (p.length === 4 && String(p[2]) === "openings" && String(p[3]) === "-") {
      const bi = Number(p[1]);
      if (Number.isInteger(bi) && boxes[bi] && boxes[bi].openings == null) {
        pre.push({ path: ["boxes", bi, "openings"], op: "add", value: [] });
      }
    }
  }
  const applied = applyJsonOps(cur.data, [...pre, ...ops]);
  if (!applied.ok) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "patch-fail", issues: applied.errors });
    return { ok: false, tool, scene, error: `追加未生效（**原文未改**）：${applied.errors.join("；")}`, issues: applied.errors, why };
  }
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  const next = { ...applied.doc, scene };
  const check = validatePrevisSpace({
    ...next,
    cameras: Array.isArray(next.cameras) ? next.cameras : (reg?.cameras || []),
    slots: Array.isArray(next.slots) ? next.slots : (reg?.slots || []),
  });
  if (!check.ok) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "invalid", issues: check.errors });
    return { ok: false, tool, scene, error: `追加后结构校验未过（**未落盘**）：${check.errors.join("；")}`, issues: check.errors, why };
  }
  const at = new Date().toISOString();
  await writeState(jobId, rel, { ...next, at, addedAt: at, addOps: ops.length });
  const boxesAfter = Array.isArray(next.boxes) ? next.boxes.length : 0;
  const addedNames = ops.map((o) => {
    const v = o?.value;
    if (v && typeof v === "object" && v.name) return String(v.name);
    if (v && typeof v === "object" && v.type) return String(v.type);
    return "（未命名）";
  });
  await logEvent(jobId, {
    type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "added",
    ops: ops.length, boxes: boxesAfter, added: addedNames, why,
  });
  const re = args.render === false ? { ok: true, renders: [], skipped: true } : await rerenderOnly(jobId, scene);
  if (!re.ok) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "render-fail", error: re.error });
    // 追加已成功落盘 → `ok:true`（渲染是附带动作，失败单独报 `rendered:false` + `renderError`）。
    return {
      ok: true, tool, scene, added: addedNames, boxes: boxesAfter, ops: ops.length, renders: [],
      rendered: false, renderError: `追加已落盘，但重渲失败：${re.error}`, why,
      note: "改动已在盘上，但白模图还是旧的——看 renderError 处理重渲。",
    };
  }
  if (!re.skipped) {
    await logEvent(jobId, { type: "previs", agent: PREVIS_SPACE_ADD_AGENT, scene, phase: "add-rerendered", renders: re.renders });
  }
  return {
    ok: true, tool, scene,
    added: addedNames, boxes: boxesAfter, ops: ops.length,
    renders: re.renders || [], why,
    summary: `「${scene}」已在现有白模上追加 ${ops.length} 处（${addedNames.join("、")}），boxes ${boxes.length} → ${boxesAfter}`
      + (re.skipped ? "；按要求没重渲" : `；已只重渲白模（${(re.renders || []).length} 张图）`),
    note: "这是**增量**：原有体量一条没动、没有重跑 agent、没有重排机位/站位。",
  };
}

