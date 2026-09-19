// 交接验收（团队协作机制，不是"自查"）
// 真正的制作组里，每个角色只对自己那一环负责，但**交接**是有验收人的：
// 下游接手前必须判断"这份东西我能不能用"——能用才接手；不能用就把问题清单打回给**具体责任角色**
// 重做；反复打回还不行，上报总负责人（导演）停拍。
// 本模块只做一件事：拿"验收标准 + 原始材料"核对上游交付物，给出缺陷清单与**责任归属**。
// 关键点（此前架构缺的就是这个）：缺陷必须能追到具体角色，否则问题永远没人接。
import { chatJsonLogic } from "./llm.js";
import { sleep } from "./pipeline/retry.js";
import { appendFile } from "node:fs/promises";

// 缺陷严重度（只有 blocking 挡门）。
// 为什么必须有：此前规则是"有任何一条不达标就 accepted=false"，而验收标准全是**全称命题**
//（"必须严格覆盖原文的全部情节"、"不得新增原文没有的事件"）。全称命题放在一份几千字的交付物上
// 几乎必然为假 —— 这是逻辑必然性，不是模型能力问题：门必然不通过、任务永远跑不完。
// 人类质检不这么干：人会说"12 处，其中 2 处必须改，10 处可接受"。这里就是把这一点做进机制里。
export const SEVERITIES = ["blocking", "minor"];
export const isBlocking = (d) => d?.severity === "blocking";

const HANDOFF_SYSTEM = `你是影视制作组的**交接验收员**（制片主任角色）。团队里每个角色只负责自己那一环，你的职责是在交接时核对上游交付的成果，判定下游能不能接手。
判定规则：
1. 只依据【原始材料】（小说原文/叙事骨架等第一手依据）判断交付物是否忠实、完整、可用；不要因文风、措辞、排版差异挑刺，也不得提出超出验收标准的要求。
   **引用原文作依据时必须逐字摘抄**（照抄原句，不要凭印象复述、改写、补全或拼接）；如果原始材料里找不到这句原话，就不要报这条缺陷。实测出现过"凭印象引原文"把「不要你的命」当成「要你的命」来报，照着改会把本来正确的内容改坏。
2. 每个缺陷必须能追溯到**具体责任角色**：只能从【可追责角色清单】里选一个，写清"要对方怎么做"（可执行的动作）。
3. 验收标准里明确要求的东西缺了、错了、被合并/省略了，一律算不通过。
4. **必须给每条缺陷定严重度**（severity），这是硬要求：
   - "blocking"＝下游拿着这份东西会**做错事**，或内容真的错/真的缺。例：整场整拍丢失、台词说错了人、地点写错导致场景边界判错、人物漏列导致少生成角色图、事件顺序错乱。
   - "minor"＝**不影响下游使用**的瑕疵，可以更好但不挡路。例：动作写得不够具体、情绪基调偏一点、梗概不够精炼、措辞可优化。
   宁可少报 blocking：**只有你确信"不修就会让下游做错"才给 blocking**；拿不准的一律 minor。
5. 如果一条缺陷都没有 blocking 级别的，**必须**把 accepted 置为 true —— 有 minor 不等于不能交接（人类也是这么干的：带着备注上线）。
6. **能定点修的，就不要要求返工**：如果缺陷只是"某个字段写错了"这类改一处就好的问题，必须额外给出可直接落地的 patch 数组——格式与可用字段**严格按【定点修正写法】给出的示例**（不同环节可改的字段不一样）。
   这类缺陷**不要**写"重做整批/整篇/重新生成"这类要求，fix 里写清"改哪一处的某字段为某值"即可。
   只有"内容真的缺了/顺序真的错了/整段整场丢失"这类**必须重做**的问题，才不要给 patch，把 fix 写成对内容的要求。
   若【定点修正写法】写明本环节不支持定点修补，则一律不要输出 patch（留空数组）。
只输出 JSON，不要解释文字：
{
  "accepted": true|false,
  "defects": [{"item": "缺陷（一句话）", "severity": "blocking"|"minor", "evidence": "依据（逐字摘抄的原文/骨架原话，或明确缺失项）", "owner": "责任角色名（必须来自清单）", "fix": "要求对方怎么改", "patch": []}],
  "summary": "一句话结论"
}
patch 数组的具体格式见【定点修正写法】；该环节不支持定点修补时留空数组。`;

// 从文本里抽出"看起来是逐字引用"的片段（中文引号/直角引号/英文引号包裹的内容）。
export function quotedSpans(text) {
  const out = [];
  const re = /[「『“"]([^」』”"]{4,})[」』”"]/g;
  let m;
  while ((m = re.exec(String(text || "")))) out.push(m[1].trim());
  return out;
}

// 证据比对的归一化：去掉空白与常见标点差异。
// 为什么需要：模型"逐字摘抄"时常把逗号/引号/顿号打成别的样子、或多了个空格 —— 那不是编造。
// 归一化后再比，既挡得住真正的编造（把「不要你的命」说成「要你的命」，差的是实词），
// 又不会因为它把「，」打成「,」就误判成编造（实测第一版就误降了 2 条）。
const EVIDENCE_PUNCT = /[\s，。、；：？！「」『』“”‘’"'（）()《》〈〉—…·,.;:?!'"()<>-]/g;
export function stripForEvidence(text) {
  return String(text || "").replace(EVIDENCE_PUNCT, "");
}

// 证据核验：模型声称"原文是「…」"，但材料里根本没有这句话 → 这条判定是编的。
// 实测事故：它把原文「但诈骗电话不要你的命」引成「但诈骗电话要你的命」，还据此给出 patch，
// 照着改就把本来正确的内容改坏（而且下一轮它会基于被改坏的内容再报新问题 → 越修越坏）。
// 规则：引用核不实 → ①patch 一律作废（不许它动交付物）②降级为 minor（不挡门）③标记 unverified 暴露出来。
// 没有任何引用片段的（"某场缺失"这类）按缺失项声明处理，不算编造。
export function verifyDefectEvidence(defect, haystack) {
  const spans = quotedSpans(defect?.evidence);
  if (!spans.length) return { ok: true, reason: "", fabricate: false };
  const raw = String(haystack || "");
  const norm = stripForEvidence(raw);
  const missing = spans.filter((s) => !raw.includes(s) && !norm.includes(stripForEvidence(s)));
  if (!missing.length) return { ok: true, reason: "", fabricate: false };
  return {
    ok: false,
    fabricate: true,
    reason: `引用的原话在材料里找不到：${missing.map((s) => `「${s}」`).join("、")}`,
  };
}

// 验收判定 → 我们**自己**算出"过不过"。不再相信模型的 accepted：
// 它嘴上说 accepted=false，只要里面没有一条 blocking，就该放行（否则又是"全称命题必然为假"的老路）。
export function normalizeReview(parsed, { haystack = "" } = {}) {
  const raw = (Array.isArray(parsed?.defects) ? parsed.defects : [])
    .map((d) => {
      const evidence = String(d?.evidence || "").trim();
      const verdict = verifyDefectEvidence({ evidence }, haystack);
      // 模型漏定严重度时保守按 blocking 处理（宁可严格），但记下 assumed 以便发现"模型不听指令"。
      // 真正兜住"永远跑不完"的是停机准则（看缺陷数有没有下降），不是这里。
      const graded = SEVERITIES.includes(d?.severity);
      const severity = graded ? d.severity : "blocking";
      return {
        item: String(d?.item || "").trim().slice(0, 200),
        evidence: evidence.slice(0, 300),
        owner: String(d?.owner || "").trim().slice(0, 40),
        fix: String(d?.fix || "").trim().slice(0, 300),
        severity,
        severityAssumed: !graded,
        patch: verdict.fabricate
          ? []
          : (Array.isArray(d?.patch) ? d.patch : [])
              .map((p) => ({
                index: Number(p?.index),
                beat: p?.beat === undefined || p?.beat === null || String(p.beat).trim() === "" ? null : Number(p.beat),
                field: String(p?.field || "").trim(),
                value: p?.value,
              }))
              .filter((p) => Number.isFinite(p.index) && p.index >= 1 && p.field && p.value !== undefined && p.value !== null),
        // 引用核不实的：降级为 minor，且 patch 作废 —— 它没有资格"定点修"它其实看不懂的东西
        ...(verdict.fabricate ? { severity: "minor", unverified: verdict.reason } : {}),
      };
    })
    .filter((d) => d.item);
  const blocking = raw.filter(isBlocking);
  return {
    accepted: blocking.length === 0,
    defects: raw,
    blocking,
    summary: String(parsed?.summary || "").trim().slice(0, 300),
  };
}

// 有界返工的**停机准则**：看"有没有前进"，而不是只看轮数。
// 依据 Magentic-One（微软）的 progress ledger：连续 N 轮没有前进就改变策略/停下，而不是继续重试。
// 实测的恶性循环是"修了 2 轮缺陷数从 3 变 5 又变 4"——只看轮数永远停不下来。
export function madeProgress(prevBlockingCount, blockingCount) {
  return blockingCount < prevBlockingCount;
}

// 把验收判定落盘（JSONL）。这是**校准集**的原料：攒够样本后人工标一遍"可接受/不可接受"，
// 才能算出验收员的准确率、判断该调 rubric 还是该换模型（业界做法见 LLM-as-a-Judge 校准流程）。
export async function logGateReview(entry) {
  const file = process.env.GATE_REVIEW_LOG || "data/logs/gate_reviews.jsonl";
  try {
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch {
    // 落盘失败不影响主流程
  }
}

// { settings, signal, title, deliverable, criteria, materials, owners, systemOverride, patchGuide, history } → { accepted, defects[], summary } | null（不可用）
// patchGuide＝本环节的「定点修补写法」说明（含可改字段与示例）；不传＝声明本环节不支持定点修补。
// history＝本门前几轮的验收对话（验收员自己的判定 + 被验收物已返工的提示）——
// 没有它，每轮都是"重新开庭"：验收员看不到自己上轮报了什么，就会冒出新的、甚至互相矛盾的要求，
// 被打回的角色永远修不完（"修完这个又冒出那个"）。
export async function reviewHandoff({ settings, signal, title = "", deliverable = "", criteria = "", materials = "", owners = [], systemOverride = "", patchGuide = "", history = [], verifiedNotes = [] }) {
  const user = [
    title ? `【交接环节】${title}` : "",
    `【验收标准】\n${String(criteria || "").slice(0, 1500)}`,
    // 程序已经管住的字段：明确请它别再报。不是"放宽标准"，而是把注意力从"能算的"
    // 挪到"只能靠人看的"上面（能程序断言的绝不用 LLM 判 —— 这是共性的做法）。
    (Array.isArray(verifiedNotes) ? verifiedNotes : []).length
      ? `【已由程序校验通过——以下项目不要再报】\n${verifiedNotes.map((n) => `· ${n}`).join("\n")}`
      : "",
    `【原始材料（唯一事实源）】\n${String(materials || "").slice(0, 9000)}`,
    `【上游交付物（被验收对象）】\n${String(deliverable || "").slice(0, 9000)}`,
    owners.length ? `【可追责角色清单】\n${owners.join("、")}` : "",
    `【定点修正写法】\n${
      String(patchGuide || "").slice(0, 1200) || "本环节不支持定点修补：defects 里的 patch 一律留空数组。"
    }`,
    history.length ? "【本轮是复核】上面这份交付物已按你上一轮报的缺陷返工过。请对照你上一轮自己的判定逐条核对：已改好的不要再报（不要因为换了个说法就当成新问题），只报**仍然没改好**的和**这一轮新出现**的问题。" : "",
    "请按验收标准逐项核对，只输出 JSON。",
  ]
    .filter(Boolean)
    .join("\n\n");
  let lastErr = null;
  // 验收员输出的固定形状。开了约束解码（llm.structuredOutputs）时交给服务端在采样阶段强制，
  // 于是"返回数组/少个括号/包了层壳"这类格式失败从物理上不可能发生（不改提示词、不重问）。
  // patch 故意只声明成"对象数组"：value 的类型各环节不同（字符串/数字/数组），写死会把定点修补卡掉。
  const reviewSchema = {
    type: "object",
    properties: {
      accepted: { type: "boolean" },
      defects: {
        type: "array",
        items: {
          type: "object",
          properties: {
            item: { type: "string" },
            severity: { type: "string", enum: ["blocking", "minor"] },
            evidence: { type: "string" },
            owner: { type: "string" },
            fix: { type: "string" },
            patch: { type: "array", items: { type: "object" } },
          },
          required: ["item", "severity", "owner", "fix"],
        },
      },
      summary: { type: "string" },
    },
    required: ["accepted", "defects", "summary"],
  };
  // 证据核验的比对范围＝材料 + 交付物：验收员引的可能是原文，也可能是交付物里的原话，两边都算数
  const haystack = `${materials}\n\n${deliverable}`;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const parsed = await chatJsonLogic({
        system: systemOverride || HANDOFF_SYSTEM,
        user,
        settings,
        signal,
        history,
        jsonSchema: reviewSchema,
      });
      if (!parsed || typeof parsed !== "object") {
        lastErr = new Error("逻辑审查模型返回空或非对象");
      } else {
        // 过不过由**我们**算（只有 blocking 挡门），不再采信模型嘴上的 accepted
        const review = normalizeReview(parsed, { haystack });
        const fabricated = review.defects.filter((d) => d.unverified);
        if (fabricated.length) {
          console.error(
            `[handoffReview] ${title} 丢弃 ${fabricated.length} 条"引用不实"的缺陷（已降为 minor 且 patch 作废）：` +
              fabricated.map((d) => d.unverified).join("；"),
          );
        }
        const ungraded = review.defects.filter((d) => d.severityAssumed).length;
        if (ungraded) {
          console.error(`[handoffReview] ${title} 有 ${ungraded} 条缺陷没定严重度，已保守按 blocking 处理（提示词需再强调）`);
        }
        await logGateReview({
          title,
          accepted: review.accepted,
          blocking: review.blocking.length,
          minor: review.defects.length - review.blocking.length,
          unverified: fabricated.length,
          defects: review.defects.map((d) => ({ item: d.item, severity: d.severity, owner: d.owner })),
        });
        return review;
      }
    } catch (err) {
      lastErr = err;
    }
    if (attempt < 2) {
      console.error(`[handoffReview] 第 ${attempt} 次调用失败，2 秒后重试：${lastErr?.message || lastErr}`);
      await sleep(2000);
    }
  }
  // 验收链路不可用返回 null：由调用方决定是"未验收继续（并明确报警）"还是停下，不在这里假装通过
  console.error(`[handoffReview] 逻辑审查模型调用失败（已重试 1 次）：${lastErr?.message || lastErr}`);
  return null;
}

// 把某一轮验收员的判定压成一条 assistant 历史消息（下一轮复核时它能看到自己上轮报了什么）。
// 只留"缺陷要点 + 责任角色 + 要求"：evidence/patch 体量大，而下一轮真正要看的是"哪些还欠着"。
export function reviewTurnText(review) {
  return JSON.stringify({
    accepted: review?.accepted === true,
    defects: (review?.defects || []).map((d) => ({
      item: String(d?.item || "").slice(0, 200),
      severity: d?.severity || "",
      owner: String(d?.owner || "").slice(0, 40),
      fix: String(d?.fix || "").slice(0, 200),
    })),
    summary: String(review?.summary || "").slice(0, 200),
  });
}

// 缺陷按责任角色归并，供"打回 XX 重做"使用
export function groupDefectsByOwner(defects) {
  const byOwner = new Map();
  for (const d of defects || []) {
    const owner = d.owner || "未指定责任方";
    if (!byOwner.has(owner)) byOwner.set(owner, []);
    byOwner.get(owner).push(d);
  }
  return byOwner;
}

// 缺陷清单 → 打回反馈文本（塞回上游重做时的 user 尾部）。
// **verify-first**：先让上游逐条核对"这条缺陷是否真的存在、是否真的还没改"，再动手。
// 依据两篇实测研究：
//  · Contextual Drag（arXiv 2602.04288）——把失败的尝试放进上下文，会让后续生成**朝同构的错误偏移**，
//    实测 10–20% 下降，严重的模型在迭代精修里直接自我恶化。所以这里**不**回放上一版的产物。
//  · When Does LLM Self-Correction Help（arXiv 2604.22273）——"先核对再改"能把错误引入率从 2% 降到 0%，
//    把 −6.2pp 的退化扳成 +0.2pp。
export function defectsToFeedback(defects) {
  return [
    "【交接验收打回：以下问题必须修正】",
    ...(defects || []).map(
      (d, i) => `${i + 1}. ${d.item}${d.evidence ? `（依据：${d.evidence}）` : ""}${d.fix ? ` → 要求：${d.fix}` : ""}`,
    ),
    "",
    "【先核对，再动手】逐条核对上面每一条是否**真的存在**、是否**真的还没改**：",
    "· 如果你核对后确认某条其实不成立（依据与材料不符、或它已经是对的），**不要为了「听话」去改它**——在回复里说明理由即可。",
    "· 只改你**确认成立**的那些点，其余内容保持原样。",
  ].join("\n");
}
