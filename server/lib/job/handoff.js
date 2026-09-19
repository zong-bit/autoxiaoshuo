// 交接验收 + 打回责任方（团队协作机制）
// 与"自查"的区别：验收方是**下游**（接手方），依据是**原始材料**（原文/骨架），
// 不合格要打回给**具体责任角色**重做，而不是自己兜；反复打回还不行就上报总负责人停拍。
import { skeletonSceneOrder, skeletonSceneVisits } from "../agents/skeleton.js";
import { MAX_PLACES_PER_SEGMENT, MIN_PLACE_SECONDS, capacityCountBasisText, placeCapacity } from "./segmentation.js";
import { renderScriptScene } from "../agents/script.js";
import { chatJsonLogic } from "../llm.js";
import { reviewHandoff, reviewTurnText, madeProgress } from "../handoffReview.js";
import { roleIdOfLabel } from "../agentIdentity.js";
import { resolveEscalation, investorWhy } from "./escalation.js";
import { attributionMethods } from "./failureAttribution.js";

export const handoffMethods = {
  // 失败归因链路（attributeAndRework / runAttributionRework / …）与验收是同一条链上的两档：
  // 打回责任人重做（本文件）→ 还不行则**归因**是谁的问题 → 再打回重跑 → 内部大讨论 → 最后一档放行。
  // 放在同一个 mixin 里，是因为 smoke/其他调用方只 mixin handoffMethods 时也必须拿得到归因入口。
  ...attributionMethods,
  // 单次交接验收；验收链路不可用返回 { accepted:false, unverified:true }（调用方必须明确报警，不得静默当通过）
  async reviewHandoffSafe({ job, title, deliverable, criteria, materials, owners = [], systemOverride = "", patchGuide = "", history = [], verifiedNotes = [] }) {
    const review = await reviewHandoff({
      settings: job.settings,
      signal: job.controller?.signal,
      title,
      deliverable,
      criteria,
      materials,
      owners,
      systemOverride,
      patchGuide,
      history,
      verifiedNotes,
    });
    if (!review) {
      this.addEvent(
        job,
        "warning",
        `【交接验收】${title}：验收服务不可用（逻辑审查模型调用失败），本轮未经核对直接接手——请检查质检模型配置`,
      );
      return { accepted: false, unverified: true, defects: [], summary: "" };
    }
    return review;
  }
,
  // 交接验收 + 打回重做 + 会诊 + 升级投资人（团队协作完整链条）：
  //   1) 不合格 → 打回**责任角色**重做（带可执行的修改要求），最多 maxRounds 轮；
  //   2) 还是不合格 → 召集**内部会诊**（导演主持，相关角色一起商谈）出裁决：
  //      fix＝再按会诊结论改一轮 / accept＝带风险接受（遗留问题红标继续）/ escalate＝团队确实解决不了；
  //   3) escalate 也要过**集中判定**（escalation.js）：只有"必须由投资人提供的外部输入"
  //      （剧情/原文、重要角色设计、重要场景图、算力/服务）才停拍，并用**投资人听得懂的话**说明；
  //      其余内部的（内容不符等）一律带风险放行 + 登记 knownRisks + warning，绝不甩给投资人。
  // 原则：问题在团队内部消化，实在不行才惊动投资人（他只看结果，不看技术细节）。
  async runHandoffGate({ job, stageId = "", title, deliverable, criteria, materials, owners = [], maxRounds = 2, onRedo = null, systemOverride = "", patchGuide = "", verifiedNotes = [], reviewer = "REV" }) {
    let last = { accepted: false, defects: [], blocking: [], summary: "" };
    // 对话线用：验收方是谁（默认制片主任/验收员；A0 风格圣经由**导演**亲审，调用方传 reviewer="DIR"）。
    // 用户要求"谁发的消息、对方是什么身份，标注清楚"——所以打回/裁决都要带上发言角色。
    const reviewerRole = roleIdOfLabel(reviewer) || "REV";
    // 打回时要带**双方上一轮的原话**（用户点名："保留好上下文，好知道修改哪里"）
    let prevReviewQuote = "";
    // 本门的**验收对话历史**：每轮把"验收员自己的判定"记成 assistant、把"已提交并核对"记成 user。
    // 为什么必须有：此前每轮复核都是"重新开庭"，验收员看不到自己上轮报了什么，
    // 于是会冒出新的、甚至与上轮矛盾的要求 —— 责任方永远修不完（"修完这个又冒出那个"）。
    const gateHistory = [];
    // 跨运行的缺陷记忆：本门**上一次运行**（任务重启/恢复后重进本门）报过的阻断缺陷。
    // 单次运行内的多轮由 gateHistory 管得住，但重启后它归零 —— 验收员又"重新开庭"，
    // 把同一个缺陷换个说法再报一遍。实测第16段「观澜是无实体角色、应判 off」一夜之间
    // 被一字不差地报了三次（编排重启三次），每次都像新问题。
    const carried = stageId ? job.gateDefectMemory?.[stageId]?.blocking || [] : [];
    const mergedVerifiedNotes = [
      ...(Array.isArray(verifiedNotes) ? verifiedNotes : []),
      carried.length
        ? `本门上一轮已判过这些缺陷：${carried
            .map((d) => `${d.owner ? `${d.owner}｜` : ""}${d.item}`)
            .join("；")}。请逐条核对——**确实已修正的不要再报**（不要换个说法当成新问题），仍然没改好的才照报。`
        : "",
    ].filter(Boolean);
    // 记下/清除本门的缺陷记忆（跨运行用）：通过＝清掉，未通过＝留档。
    const rememberGateBlocking = (defects) => {
      if (!stageId) return;
      job.gateDefectMemory = { ...(job.gateDefectMemory || {}) };
      if (!defects?.length) {
        delete job.gateDefectMemory[stageId];
        return;
      }
      job.gateDefectMemory[stageId] = {
        at: new Date().toISOString(),
        title,
        blocking: defects.slice(0, 10).map((d) => ({
          item: String(d?.item || "").slice(0, 160),
          owner: String(d?.owner || "").slice(0, 40),
          fix: String(d?.fix || "").slice(0, 200),
        })),
      };
    };
    // 停滞检测（停机准则）：记上一轮的 blocking 数，看本轮有没有**下降**。
    // 只数轮数是不够的 —— 实测的恶性循环是"修 2 轮缺陷数 3 → 5 → 4"，永远停不下来。
    // 做法来自微软 Magentic-One 的 progress ledger：没前进就改变策略，而不是继续重试。
    let prevBlockingCount = null;
    for (let round = 1; round <= maxRounds; round += 1) {
      const payload = typeof deliverable === "function" ? await deliverable() : deliverable;
      // materials 也允许传函数：打回过程中上游可能被改（例如剧本被编剧定点重写了），
      // 静态字符串会让下一轮复核还在看旧材料 → 同一个缺陷反复报、永远通不过。
      const payloadMaterials = typeof materials === "function" ? await materials() : materials;
      const review = await this.reviewHandoffSafe({ job, title, deliverable: payload, criteria, materials: payloadMaterials, owners, systemOverride, patchGuide, history: gateHistory, verifiedNotes: mergedVerifiedNotes });
      if (review.unverified) return review;
      last = review;
      // 只有 blocking 挡门。minor 一律放行并登记为"已知风险"。
      // 为什么：验收标准全是全称命题（"必须严格覆盖原文的全部情节"），在几千字的交付物上几乎必然为假，
      // 只要有一条就算不通过，门就永远关上。人类质检是分级的，这里照做。
      const minors = review.defects.filter((d) => d.severity !== "blocking");
      if (review.accepted) {
        if (minors.length) {
          job.knownRisks = [
            ...(job.knownRisks || []),
            {
              stage: title,
              reason: `${minors.length} 处非阻断瑕疵（带备注放行）`,
              items: minors.map((d) => `${d.owner}｜${d.item}`),
              at: new Date().toISOString(),
            },
          ];
        }
        this.addEvent(
          job,
          "status",
          `【交接验收】${title}：通过${review.summary ? `——${review.summary}` : ""}${
            minors.length ? `（另有 ${minors.length} 处非阻断瑕疵，已登记已知风险）` : ""
          }`,
        );
        // 通过 → 对话线记一条**裁决**（谁批的、批的是哪一环、带没带瑕疵放行）
        await this.sayLine(job, {
          from: reviewerRole,
          to: "全体",
          kind: "裁决",
          text: `【交接验收】${title}：通过${review.summary ? `——${review.summary}` : ""}${
            minors.length ? `（另有 ${minors.length} 处非阻断瑕疵，登记已知风险后放行）` : ""
          }`,
          refs: { stage: stageId },
        });
        // 通过了：清掉本门的跨运行缺陷记忆，下一次重进本门不必再逐条核对老问题
        rememberGateBlocking([]);
        return { ...review, minors };
      }
      const lines = review.blocking.map((d) => `${d.owner}｜${d.item}${d.fix ? `（要求：${d.fix}）` : ""}`);
      this.addEvent(
        job,
        "warning",
        `【交接验收】${title} 第 ${round}/${maxRounds} 轮不通过（${review.blocking.length} 条阻断），按责任角色打回：\n${lines.join("\n")}${
          minors.length ? `\n（另有 ${minors.length} 处非阻断瑕疵，不改，直接放行）` : ""
        }`,
      );
      // 打回 → 对话线记一条**质疑**，to＝被点名的责任角色，并带上"你上次交的原话 + 我上轮说的原话"
      // （用户点名：打回要保留上下文，责任方才知道改哪里；refs 指向被点名的产物所在阶段）
      await this.sayRedoLine(job, {
        from: reviewerRole,
        to: review.blocking.map((d) => d.owner),
        defects: review.blocking,
        prevReview: prevReviewQuote,
        prevWorker: String(payload ?? ""),
        refs: { stage: stageId },
      });
      prevReviewQuote = reviewTurnText(review);
      if (round >= maxRounds || typeof onRedo !== "function") break;
      // —— 停机准则：上一轮也判了不通过，而这一轮的阻断数**没有下降** ——
      // 说明返工没让情况变好。继续重试只是白烧算力，而且每多跑一轮，
      // 模型在"上一版错误"上继续加工的风险就多一分。此处直接带风险放行 + 登记，不再打回。
      if (prevBlockingCount !== null && !madeProgress(prevBlockingCount, review.blocking.length)) {
        job.knownRisks = [
          ...(job.knownRisks || []),
          {
            stage: title,
            reason: `返工一轮后阻断缺陷数未下降（${prevBlockingCount} → ${review.blocking.length}），判定为停滞，带风险放行`,
            items: review.blocking.map((d) => `${d.owner}｜${d.item}`),
            at: new Date().toISOString(),
          },
        ];
        this.addEvent(
          job,
          "warning",
          `【交接验收】${title}：返工一轮后阻断缺陷数没有下降（${prevBlockingCount} → ${review.blocking.length}），判定为停滞——停止返工，带风险放行，问题已登记 knownRisks 供人工查看`,
        );
        rememberGateBlocking(review.blocking);
        return { ...review, accepted: true, acceptedWithRisk: true, stalled: true, minors };
      }
      prevBlockingCount = review.blocking.length;
      // 记录本轮（user 在前、assistant 在后，保证 messages 以 user 开头）：
      // user＝"这一轮交付物已提交核对"、assistant＝验收员自己的判定。下一轮它就记得自己报过什么。
      gateHistory.push({ role: "user", content: `【第 ${round} 轮交付物已提交并核对，你当轮的判定如下】` });
      gateHistory.push({ role: "assistant", content: reviewTurnText(review) });
      await onRedo(review.blocking, round);
    }
    // —— 打回无效 → 内部会诊 ——
    // 材料统一在这里解析一次（允许传函数：上游可能刚被改过）；下面会诊与复核都用它，
    // 否则函数会被当成字符串塞进提示词。
    const currentMaterials = typeof materials === "function" ? await materials() : materials;
    // 打回无效 → **申请导演主持内部会诊**。走集中函数（同一时刻只允许一条待导演回复的请求；
    // 两个人都有事时由序号靠后的那个接手合并），而不是各自直接去找导演——用户点名"避免两个同时去找导演"。
    // 这里只做排队与合并，不改停拍/放行判定（下面 consultHandoff 的结论照旧决定走向）。
    const mainOwner = roleIdOfLabel(last.blocking?.[0]?.owner) || "REV";
    await this.requestDirectorLine(
      job,
      mainOwner,
      `「${title}」连续多轮不通过，申请导演主持内部会诊：${(last.blocking || []).map((d) => d.item).slice(0, 3).join("；") || "（无缺陷清单）"}`,
      { stage: stageId },
    );
    const consult = await this.consultHandoff({ job, title, defects: last.blocking?.length ? last.blocking : last.defects, materials: currentMaterials, history: gateHistory, criteria });
    // 裁决结果落进对话线（与会诊日志同一句话，避免两套口径）
    await this.recordConsultVerdict(job, {
      title,
      resolution: consult.resolution,
      owner: consult.owner,
      action: consult.action,
      summary: consult.summary || last.summary || "",
      refs: { stage: stageId },
    });
    if (consult.resolution === "accept") {
      this.addEvent(
        job,
        "warning",
        `【内部会诊】${title}：判定带风险接手——${consult.summary || ""}${consult.action ? `（补救：${consult.action}）` : ""}`,
      );
      job.knownRisks = [
        ...(job.knownRisks || []),
        {
          stage: title,
          reason: consult.summary || last.summary || "",
          items: (last.blocking || []).map((d) => `${d.owner}｜${d.item}`),
          at: new Date().toISOString(),
        },
      ];
      // 会诊判"带风险接手"：缺陷没修掉，记忆留着 —— 下次重进本门仍要让它逐条核对
      rememberGateBlocking(last.blocking?.length ? last.blocking : last.defects);
      return { ...last, accepted: true, acceptedWithRisk: true, summary: consult.summary || last.summary };
    }
    if (consult.resolution === "fix" && typeof onRedo === "function" && consult.action) {
      this.addEvent(
        job,
        "warning",
        `【内部会诊】${title}：${consult.owner || "相关角色"} 按会诊结论再改一轮——${consult.action}`,
      );
      await onRedo(
        [{ item: consult.action, owner: consult.owner || "", evidence: consult.summary || "", fix: consult.action, severity: "blocking" }],
        maxRounds + 1,
      );
      const recheck = await this.reviewHandoffSafe({
        job,
        title,
        deliverable: typeof deliverable === "function" ? await deliverable() : deliverable,
        criteria,
        materials: currentMaterials,
        owners,
        systemOverride,
        patchGuide,
        history: gateHistory,
        verifiedNotes: mergedVerifiedNotes,
      });
      if (recheck.accepted || recheck.unverified) {
        this.addEvent(job, "status", `【交接验收】${title}：会诊整改后通过`);
        rememberGateBlocking([]);
        return recheck;
      }
      // 会诊整改后仍不过 —— 先看**有没有进步**，别让它直接停拍。
      // 实测：场景卡把原文的「倒下的废铁架」写成了「半扇倒下的帆布」，会诊又改了一轮还是写错，
      // 结果整条流水线冻在那里等投资人拍板一个细节差异。团队已经会诊过、责任人也改过，
      // 阻断数没下降＝确实修不动了：登记 knownRisks 带风险继续（人工可在注册表面板直接改），
      // 而不是把任务冻住。真要取舍的（会诊给 escalate）仍走下面的 stopForInvestor。
      const beforeCount = last.blocking?.length ?? last.defects?.length ?? 0;
      const afterCount = recheck.blocking?.length ?? recheck.defects?.length ?? 0;
      if (!madeProgress(beforeCount, afterCount)) {
        job.knownRisks = [
          ...(job.knownRisks || []),
          {
            stage: title,
            reason: `会诊整改后阻断缺陷数未下降（${beforeCount} → ${afterCount}），判定为停滞，带风险放行`,
            items: (recheck.blocking || []).map((d) => `${d.owner}｜${d.item}`),
            at: new Date().toISOString(),
          },
        ];
        this.addEvent(
          job,
          "warning",
          `【内部会诊】${title}：整改后阻断缺陷数没有下降（${beforeCount} → ${afterCount}），判定为停滞——不再停拍，带风险放行，问题已登记 knownRisks 供人工查看/在注册表面板直接修正`,
        );
        rememberGateBlocking(recheck.blocking);
        return { ...recheck, accepted: true, acceptedWithRisk: true, stalled: true };
      }
      last = recheck;
    }
    // —— 会诊判"团队解决不了" ≠ "必须投资人拍板" ——
    // 走集中判定（escalation.js，全项目唯一判据）：
    //   investor（剧情/原文、重要角色设计、重要场景图、算力/服务）才停拍请示他；
    //   internal（内容不符等团队自己能再改的）改为**带风险放行 + 登记 knownRisks + warning**。
    // 用户红线：不许把问题甩给投资人，也不许静默放行。
    const blockingLeft = last.blocking?.length ? last.blocking : [];
    rememberGateBlocking(blockingLeft);
    const wanted =
      consult.investorBrief ||
      `「${title}」这一环反复整改仍达不到要求：${last.summary || blockingLeft.map((d) => d.item).join("；")}`;
    const reason = `${wanted}${blockingLeft.length ? `\n需要你定夺的点：${blockingLeft.map((d) => d.item).join("；")}` : ""}`;
    const verdict = resolveEscalation(job, { reason, stage: stageId, category: consult.category });
    if (verdict.verdict === "investor") {
      await this.stopForInvestor(job, reason, { title, stage: stageId, category: verdict.category });
      return last;
    }
    await this.releaseInternalWithRisk(job, {
      title,
      stage: stageId,
      reason: `内部会诊判"团队解决不了"，但属于团队能再改/只能接受的范畴：${consult.summary || last.summary || ""}`,
      items: blockingLeft,
    });
    return { ...last, accepted: true, acceptedWithRisk: true, internalRelease: true };
  }
,
  // 内部会诊：单角色改不动的问题，召集相关角色（导演主持，编剧/美术/场记等在场）一起商谈，
  // 给出裁决与可执行的整改动作；只有团队确实解决不了才建议升级给投资人。
  async consultHandoff({ job, title, defects = [], materials = "", history = [], criteria = "" }) {
    const owners = [...new Set(defects.map((d) => d.owner).filter(Boolean))];
    const defectLines = defects.map((d, i) => `${i + 1}. [${d.owner || "未定位"}] ${d.item}${d.evidence ? `（依据：${d.evidence}）` : ""}`);
    // 会诊必须看到**本环节的验收标准**，否则它会凭自己的直觉给整改要求，甚至与定稿口径相反：
    // 实测 1d88fb34 的 A8 会诊裁决"以硬切作为分段边界、不得合并"，而验收标准本来要求"容量装得下就合段"。
    // 材料可能被截断（下面只摘要 1500 字），所以判据单独作为一段给出，不放进材料里。
    const criteriaBlock = String(criteria || "").trim()
      ? `【本环节验收标准（裁决必须与它同口径：不得提出与它相反、或超出它的整改要求）】\n${String(criteria).slice(0, 1400)}`
      : "";
    const system = `你是这部短片的**导演兼制片**，正在主持一次内部会诊。参会角色：导演（你）、编剧、美术指导、场记、声音设计（按需）。
规则：
1. 目标是**把片子做出来**，不是把问题往上推。优先在团队内部找可执行的整改办法：换做法、降要求到可接受、补素材、改设计。
2. 只有当问题在团队内部无论怎么改都无法解决、必须由投资方（出钱的人）拍板取舍时，才给 escalate。
3. 投资人**不懂技术细节、只看成片效果**，而且**只负责"团队拿不到的外部输入"**：给剧情/原文、重要角色设计（定妆/形象变更）、重要场景图、算力与硬件服务。凡是团队自己能再改的（内容不符、模型判不过、渲染/校验反复失败、场景图反复不符、细节差异），一律**不要**给 escalate——给 fix 或 accept。
4. 给 escalate 的话必须用他能判断的语言写——出了问题在哪个环节、成片会是什么后果、他需要在哪两个选择之间拍板（例如"接受这个场景和原文不一致" vs "重做这一段"）。
5. resolution 取值：fix（指定某个角色按 action 再改一轮）/ accept（带风险接手，action 写补救办法）/ escalate（升级投资人）。
只输出 JSON：
{
  "resolution": "fix|accept|escalate",
  "owner": "负责整改的角色名（fix 时必填）",
  "action": "可执行的整改动作（fix/accept 时必填）",
  "summary": "一句话说明问题本质（内部沟通用）",
  "category": "resolution=escalate 时必填，这次取舍属于哪一类（机器可读，取下列之一）：plot（剧情/原文：需要投资人提供剧情或定走向）/ cast（重要角色设计：定妆、形象变更、角色表）/ sceneAsset（重要场景图：需要他上传/确认）/ compute（算力/硬件/服务配置：模型服务不可用、换模型/换机器/调预算）",
  "investorBrief": "resolution=escalate 时必填：给投资人的话，说明后果与需要他拍板的选择"
}`;
    const user = [
      `【会诊议题】${title} 交接验收连续 ${defects.length ? "多轮" : ""}不通过`,
      `【缺陷清单（含责任角色）】\n${defectLines.join("\n") || "（无）"}`,
      criteriaBlock,
      materials ? `【原始材料摘要】\n${String(materials).slice(0, 1500)}` : "",
      // 会诊必须能看到本门前几轮到底报了什么、改了几轮 —— 否则会重复裁决同一个问题，
      // 也判断不出"是改不动"还是"反复提出新要求"。
      history.length ? "【本门前几轮验收记录见上方对话】重点判断：这些缺陷是同一个问题反复出现，还是每轮都在换新的？" : "",
      "请给出裁决，只输出 JSON。",
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      const parsed = await chatJsonLogic({ system, user, settings: job.settings, signal: job.controller?.signal, history });
      const resolution = ["fix", "accept", "escalate"].includes(parsed?.resolution) ? parsed.resolution : "escalate";
      // category 只认白名单：它是"这次到底卡在哪"的机器可读分类，交给集中判定（escalation.js）定夺
      const category = ["plot", "cast", "sceneAsset", "compute", "internal"].includes(parsed?.category)
        ? parsed.category
        : "";
      this.addEvent(
        job,
        "agent",
        `【内部会诊】议题：${title}（在场：导演、编剧、美术、场记；共 ${defects.length} 条缺陷）→ 裁决：${
          resolution === "fix" ? "指定角色整改" : resolution === "accept" ? "带风险接手" : "升级投资人"
        }${category ? `（类别：${category}）` : ""}`,
      );
      return {
        resolution,
        owner: String(parsed?.owner || "").trim().slice(0, 40),
        action: String(parsed?.action || "").trim().slice(0, 400),
        summary: String(parsed?.summary || "").trim().slice(0, 300),
        category,
        investorBrief: String(parsed?.investorBrief || "").trim().slice(0, 600),
      };
    } catch {
      // 会诊服务不可用：按"升级投资人"处理（绝不静默放行），并说明是团队内部沟通失败。
      // 注意：escalate 之后仍要过集中判定——"会诊服务不可用"本身是**内部**问题
      // （团队自己能再改/只能接受），不该因此把投资人叫来拍板。
      this.addEvent(job, "warning", `【内部会诊】${title}：会诊服务不可用（逻辑审查模型调用失败）`);
      return { resolution: "escalate", owner: "", action: "", summary: "内部会诊无法进行", category: "internal", investorBrief: "" };
    }
  }
,
  // —— 停拍 / 返工的**唯一出口**（判据集中在 escalation.js，调用点不要再自己拿主意）——
  //   investor → stopForInvestor（只有他能提供的外部输入）
  //   internal → attributeAndRework（**归因 → 打回责任人 → 重跑**；user 定稿："谁的问题找谁"）
  // 用户红线：不许把问题甩给投资人；也不许跳过、不许一上来就"带风险放行"。
  // 只有归因、打回、重跑、内部大讨论全部走完仍无解时，才由 releaseInternalWithRisk 收最后一档。
  // 归还值：可能带 { restartSegment: true }——调用方应据此**重跑当前段**（不跳过该段、也不跳过该链）。
  async escalateOrRework(job, { title = "", reason = "", stage = "", refs = {}, error = "", items = [], category = "", segmentIndex = null, issues = "", artifacts = "", prompt = "", onRework = null } = {}) {
    const verdict = resolveEscalation(job, { reason, stage, refs, error, category });
    if (verdict.verdict === "investor") {
      return this.stopForInvestor(job, reason, { title, stage, refs, error, category: verdict.category });
    }
    return this.attributeAndRework(job, { title, reason, stage, items, segmentIndex, issues, artifacts, prompt, onRework });
  }
,
  // internal 类的**最后一档**：归因、打回责任人、重跑、内部大讨论都做过了，仍不达标才走到这里。
  // 带风险放行＝不停拍、不请示投资人，但**必须留痕**：登记 knownRisks + 写一条说清原因的 warning，
  // 并把"归因结论 + 已返工次数 + 为什么无解 + 缺的是什么"一并写进去（投资人要能核对这轮到底谁的问题）。
  // **守卫**：没走完归因链路就调用它的（含历史调用点/stopForInvestor 的兜底），一律先转归因——
  // 用户定稿："又他妈开始略过了吗？"，「直接放行」不许出现在第一步。
  async releaseInternalWithRisk(job, { title = "", reason = "", stage = "", items = [], ladderComplete = false, attribution = null, reworkRounds = 0, discussion = null, depthGuard = false } = {}) {
    if (!ladderComplete) {
      const blocked = `${title || stage || "未达标环节"}：收到"直接放行"请求，但归因链路尚未走完`;
      this.addEvent(job, "warning", `【失败归因·拦截放行】${blocked}——先归因（谁的问题）→ 打回责任人重跑 → 内部大讨论，都走完才允许带风险放行`);
      return this.attributeAndRework(job, { title, reason, stage, items });
    }
    const label = title || stage || "未达标环节";
    const text = String(reason || "未达标").slice(0, 600);
    // 归因结论 + 已返工次数 + 为什么无解 + 缺的是什么（缺省时如实写"未记录"，不编）
    const attributionLine = attribution
      ? `责任＝${attribution.owner}（${attribution.kind}）｜依据：${String(attribution.evidence || "").slice(0, 160)}`
      : depthGuard
        ? "（归因链路嵌套过深，未再归因）"
        : "（未记录归因结论）";
    const discussionLine = discussion?.why
      ? `内部大讨论结论：${discussion.resolution === "unavailable" ? "无法进行" : discussion.resolution}｜${String(discussion.why).slice(0, 200)}${discussion.plan ? `｜替代方案：${String(discussion.plan).slice(0, 200)}` : ""}`
      : "内部大讨论：未能进行（模型服务不可用或已用过）";
    const ladderLine = `归因结论：${attributionLine}；已返工 ${reworkRounds} 次仍未达标；${discussionLine}；缺的是什么：可落地的返工/替代方案或人工订正（可在注册表面板直接改）。`;
    const risks = job.knownRisks || [];
    const last = risks[risks.length - 1];
    // 同一句话连着报两次（例如渲染器与链循环分别收口）不重复登记，避免面板被同一条风险刷屏
    if (!(last && last.stage === label && last.reason === text)) {
      job.knownRisks = [
        ...risks,
        {
          stage: label,
          reason: text,
          items: (items || [])
            .map((d) => (typeof d === "string" ? d : `${d?.owner || ""}｜${d?.item || ""}`))
            .slice(0, 10),
          ladder: ladderLine,
          at: new Date().toISOString(),
        },
      ];
    }
    this.addEvent(
      job,
      "warning",
      `【内部返工到底·带风险放行】${label}：内部返工、归因打回与内部大讨论均已用尽仍未达标（原因：${text}）——不停拍、不请示投资人，按现状放行并登记 knownRisks（可在客户端查看/人工修正）。绝不静默放行。\n${ladderLine}`,
      { stage, internalRelease: true, attributionOwner: attribution?.owner || "", attributionKind: attribution?.kind || "", reworkRounds },
    );
    return { released: true, internalRelease: true, attribution: attribution || null, reworkRounds };
  }
,
  // 升级给投资人：停拍并用结果语言说明（不写技术细节），同时保留已完成进度。
  // **守卫**：这里再判一次——internal 类一律不得停拍（调用点漏判时兜住），
  // 改为内部返工/带风险放行，并把"为什么只有投资人能定"写进事件文案（便于投资人核对）。
  async stopForInvestor(job, message, meta = {}) {
    const verdict = resolveEscalation(job, {
      reason: message,
      stage: meta.stage,
      refs: meta.refs,
      error: meta.error,
      category: meta.category,
    });
    if (verdict.verdict !== "investor") {
      return this.releaseInternalWithRisk(job, {
        title: meta.title || meta.stage || "未达标环节",
        reason: String(message || "未达标"),
      });
    }
    const why = investorWhy(verdict.category);
    const text = `${String(message || "需要你定夺")}\n${why}`;
    job.agentStopped = { at: new Date().toISOString(), reason: text };
    job.cancelled = true;
    this.addEvent(job, "agent_unsolved", `【需要你定夺】${text}`, {
      reason: text,
      alarm: true,
      forInvestor: true,
      escalationCategory: verdict.category,
      why,
    });
    await this.persistJob(job).catch(() => {});
  }
,
  // 分段交接验收的素材（下游＝场景设计/编剧视角）：核对分段是否忠实覆盖骨架（地点/人物/节拍）
  segmentationHandoffPayload(job, segments) {
    const skeleton = job.registries?.narrativeSkeleton;
    const sceneOrder = skeletonSceneOrder(skeleton);
    // 容量上限（与 A8 的 user 注入、程序侧 mergeCapacitySegments 同一个函数算）：
    // 「段内跨几个地点算正常」必须给验收员一个**数字**，否则它只能凭"一个地点一段"的直觉判——
    // 实测 1d88fb34：三处纯环境硬切镜头（巷子→西区全貌→中环）合成一段被验收员判缺陷、
    // 一路打到内部会诊，裁决"以硬切作为分段边界，不得合并"，与用户定稿口径正好相反。
    // 用户 2026-09-19 收紧：该上限已封顶 4（＝3 个切换），时长再长也不放宽——超过就应拆段。
    // 计数基准（同日补正）：4 是**含起幅在内**的总场景数，不是"起幅之外再 4 个"（后者＝5 场景/4 切换，超限）。
    const unitSeconds = Math.max(
      1,
      Number(job.options?.defaultDuration) || Number(segments?.[0]?.durationSeconds) || 15,
    );
    const capMax = placeCapacity(unitSeconds);
    // 容量计数基准的**唯一话术**（与 A8 的 user【容量约束】、镜头层规则同源）：含起幅在内总共 4 个场景＝3 个切换，
    // 不是"起幅之外再 4 个"。验收员拿不到这句话就会按"一个地点一段/4 个地点还能再加"的直觉判（1d88fb34 的误判根因）。
    const capacityBasis = capacityCountBasisText();
    // 剧本（第二参考）：A8 是**以剧本为主参考**切段的，验收方必须同时看到它，
    // 否则"节拍没落点"永远只能判给 A8，而真正的责任方（剧本漏了）永远收不到打回 → 反复打回修不完。
    const scriptScenes = (job.registries?.scriptRegistry?.scenes || []).map((scene) =>
      renderScriptScene(scene, { maxBeats: 24, beatCap: 110 }),
    );
    // 场次顺序（同一地点多次出现各算一场）：验收方判"顺序是否与骨架时间序一致"要看这个，
    // 只看去重后的地点清单会把"义体铺 → 回忆·出租屋 → 义体铺"误判成跳序/倒退。
    const visitOrder = skeletonSceneVisits(skeleton).map((v) => v.scene);
    // 拍上的 flow/kind 必须露给验收员：「硬切不是段边界」那条判据要按它核（标了连续运镜的拍必须同段），
    // 看不到标记就只能凭感觉判"这里是不是该合"。与 renderSkeletonNumbered 同一套标记口径。
    // 标记后面必须跟一句"未标注≠必须切段"：否则验收员（以及拿到同一份材料的内部会诊）会把
    // 「骨架没标连续运镜 + 原文写了硬切」推成"必须拆成多段"——1d88fb34 的会诊裁决就是这么来的。
    const beats = (skeleton?.chapters || []).map(
      (c, i) =>
        `${i + 1}. [${c.location}]${c.flow === "continuous" ? "〔连续运镜：与上一拍同一次不间断运镜〕" : ""}${c.kind === "environment" ? "〔纯环境展示〕" : ""} 出场：${(c.characters || []).join("、") || "-"}；${String(c.summary || "").slice(0, 80)}`,
    );
    const beatNote =
      "（〔连续运镜〕＝与上一拍同一次不间断运镜。〔纯环境展示〕＝无人物。**未标注〔连续运镜〕不等于必须切段**：两地之间的硬切落在**镜头层**（段内每个地点至少一镜），不是段边界；纯环境/环境巡视序列只要容量装得下，合成一段就是应然切法——不要据此要求把一段拆成多段。）";
    const segLines = (segments || []).map((s, i) => {
      const positions = (Array.isArray(s.characterPositions) ? s.characterPositions : [])
        .map((p) => `${String(p?.name || "?").trim()}：${String(p?.position || "").trim()}${p?.state ? `（${String(p.state).trim()}）` : ""}`)
        .join("；");
      // 交付物必须带「原文」与「站位」两行（用户 2026-09-15：姿势写反了质检也没检出来）：
      // 验收员之前只看得到 scene/title/summary，既没原文也没人物体位，
      // "原文写仰卧、分段写成俯卧"这种错根本没有可核对的依据。
      return (
        `${i + 1}. [${s.scene}]（第${s.startUnit || "?"}-${s.endUnit || "?"}句）${s.title || ""}：${String(s.summary || s.storyText || "").slice(0, 70)}` +
        `\n   原文：${String(s.storyText || "").replace(/\s+/g, " ").slice(0, 140)}` +
        `\n   站位：${positions || "（未给：本段出场人物没有写出任何体位/位置）"}`
      );
    });
    return {
      title: "A8 分段交付",
      criteria: [
        // 用词规则（不是段数规则）：骨架地点清单管的是"地名怎么写"，**不管切几段**。
        // 用户 2026-09-18 定稿：切几段由容量决定，"一处地点一段"是错的切法。
        "骨架地点清单管的是**地名用词**：分段（含段内场景字段）用到的地点名必须逐字取自骨架地点清单，不得自造名称、也不得用同一个名字指代两个不同地点。**这不是「一段一个地点」**——段内跨越多个地点是正常的（段内其余地点由段内场景字段承载），A4 的场景清单＝「分段场景序列 ∪ 骨架地点清单」，所以被跨过的地点照样有场景卡与场景图，不会因为合段而落不了地。**不得以「某个地点没有单独成段 / 失去独立场景落点 / 两个地点被合并」判不通过。**",
        // 硬切≠段边界（2026-09-19 定稿）：这是最常见的误判来源，必须写死在判据里。
        // 实测 1d88fb34：骨架三拍纯环境（巷子/西区屋顶/中环）+ 剧本里的「△ 硬切至…」，
        // 验收员据此要求拆成三段，内部会诊也裁决"以硬切作为分段边界、不得合并"——
        // 而正确切法是容量装得下就合成一段（镜头层按地点接力切镜）。
        "**硬切不是段边界；纯环境合段是应然结果、不算缺陷**：相邻两地之间原文/剧本写了「硬切」「切至」，那只是**镜头层**的切镜（段内每个地点至少给一个镜头、按地点接力切镜，见导演细化阶段），不等于要另起一段。只要这一段要装的**场景总数（含起幅）**没超过容量上限（本片 " +
          unitSeconds + " 秒一段最多 " + capMax + " 处地点，每处至少展示约 " + MIN_PLACE_SECONDS + " 秒），把同一次空间展示/环境巡视里的多个地点合成一段就是正确切法——**纯环境展示拍**（骨架 kind=environment，如「巷子→西区全貌→中环」这类城市概览序列）尤其如此，容量装得下就必须合成尽量少的段。**不得以「多个地点未拆成多段」判不通过**，也不得以「硬切没有成为段边界」要求拆分。" +
          " 判容量时**必须**用这句话术（与 A8 的 user、镜头层规则同源，别自己重新解释）：" + capacityBasis,
        "骨架的每个叙事节拍都要有对应分段，不得整拍丢失（一段可以覆盖多个连续节拍，合段不等于丢节拍）；分段顺序必须与骨架时间序一致（同一地点在闪回后再次出现，按「场次顺序」算两场，不算重复或跳序）。",
        // 责任要追到根上：A8 是**以剧本为主参考**切段的，剧本漏了节拍/写错场次时，A8 照做反而"看起来"是 A8 的错。
        // 没有这一条，剧本永远收不到打回，A8 又不敢违背剧本自己补内容 → 同一批缺陷反复打回、永远修不完。
        "追责到根：发现某节拍/台词在分段里缺失时，先对照【小说原文】判断到底是——(a) 剧本本身就漏了/写错了（判给「A5 编剧」并要求修正对应场次），还是 (b) 剧本有、只是切分时漏了（判给「A8 分段工程师」）。不要一律判给 A8。",
        // 体位核对（用户 2026-09-15："质检他妈这些地方也没有检出来"）：
        // 交付物每段都给了「原文」「站位」两行，验收员必须逐段对照，写反就是硬缺陷。
        "人物体位/姿态必须与对应原文描写一致，**写反＝缺陷**：原文写「脊椎/后背/后脑贴着X」「躺」「仰面」「脸朝上」＝仰卧（面朝上）；原文写「趴」「伏」「脸朝下」「脸埋入」＝俯卧（面朝下）。逐段对照交付物的「原文」与「站位」两行；发现相反的卧姿立刻判缺陷（责任方：原文无误而分段写反＝A8；原文/剧本本身写反＝判 A5）。这类错误会一路传到位置图、首帧和正片，代价最大。",
        "每段都必须给出 characterPositions 并覆盖本段**全部**出场人物（交付物「站位」行写着「未给」＝缺陷）。它是下游位置图、首帧合成与正片机位的唯一定位依据，缺了后面整条链都会自己编。",
        // 称呼一致性（2026-09-16 停拍事故的根因之一）：骨架写「磨刀人甲」，A8 在分段 characters 里
        // 改写成「磨刀的男人」，角色注册表随后把同一个角色存成两个条目——缺图清单、图片提示词的出场段、
        // 位置图人物全部跟着错，验收员反复判"同一个角色被混写""标注的段与真正出场的段不符"直到停拍。
        "分段的人物称呼必须与【A1 骨架】里对应节拍的称呼**逐字一致**（骨架括号里的说明照抄，如「磨刀人甲（拆解铺/追捕者）」），不得自造别名、简称或描述性改写。发现称呼不一致判缺陷（责任方 A8）。",
        // 另一侧必须守住（用户 2026-09-19 定稿）：放宽"合段"不等于允许该分的也合。
        // 真换场 / 时间跳跃 / 容量装不下 这三条是仅有的段边界，缺一不可。
        "**反过来，以下三种情况必须切成独立分段（这是仅有的三种段边界，别把该分的也合了）**：①**真正的换场**——场景换了、且不是同一次空间展示/环境巡视（换到另一场戏、人物组合与事件都换了；原文/剧本省略过程并跳到另一处）；②**时间跳跃**（「三天后」「入夜」这类 timeSkip）；③**容量装不下**——这一段要装的**场景总数（含起幅）**超过上面的上限（本片 " + unitSeconds + " 秒一段最多 " + capMax + " 处；**含起幅在内总共 " + MAX_PLACES_PER_SEGMENT + " 个场景＝" + (MAX_PLACES_PER_SEGMENT - 1) + " 个切换**，含起幅在内到 5 个场景／4 个切换就是超限，必须拆成多段），或有效台词超出台词预算。出现这三种情况而仍合在一段的，判 A8 缺陷。",
      ].join("\n"),
      materials: [
        `【A1 骨架（原始依据）】\n地点清单：${sceneOrder.join(" → ")}\n场次顺序（同一地点多次出现各算一场）：${visitOrder.join(" → ")}\n${beats.join("\n")}\n${beatNote}`,
        // 验收员必须能看到剧本，否则无法判断"是剧本的问题还是切分的问题"
        scriptScenes.length
          ? `【A5 剧本（第二参考：A8 就是按它切的）】\n${scriptScenes.join("\n\n")}`
          : "【A5 剧本】（未生成）",
      ].join("\n\n"),
      deliverable: `【分段交付物】共 ${(segments || []).length} 段\n${segLines.join("\n")}`,
      owners: ["A8 分段工程师", "A1 故事分析师", "A5 编剧"],
      // 分段可改字段（字段级定点修补）：段号从 1 开始，值必须与骨架地点清单逐字一致。
      patchGuide: [
        "可改字段（index＝第几段，从 1 开始）：",
        `- scene：该段场景名（正确值必须逐字取自骨架地点清单；例如 {"index": 3, "field": "scene", "value": "回忆·出租屋"}）`,
        `- newScene：该段是否为新场景的第一段（值为 true / false；例如 {"index": 3, "field": "newScene", "value": true}）`,
        "- title：该段标题（短标题，不带秒数）",
        "- summary：该段内容摘要",
        "只给「改这个字段就能对上」的缺陷配 patch；缺整段内容、顺序错乱、节拍整拍丢失这类必须重切，不要给 patch。",
      ].join("\n"),
    };
  }
,
  async reviewSegmentationHandoff(job, segments) {
    return this.reviewHandoffSafe({ job, ...this.segmentationHandoffPayload(job, segments) });
  }
,
  // 开拍前会签（总负责人＝导演）：拿骨架/场景表/转场表/分段场次序列做一次总对账。
  // 这是"有人对结果负总责"的落点——在此之前的每个角色都只对自己那一环负责，
  // 只有这一道门是站在整片角度问："按这份场次表，这场戏能不能拍？"
  shootingPlanPayload(job) {
    const skeleton = job.registries?.narrativeSkeleton;
    const scenes = (job.registries?.sceneRegistry?.scenes || []).map(
      (s) => `${s.name}${s.baseImageId ? "（已出图）" : "（缺图）"}`,
    );
    const transitions = (job.registries?.transitionRegistry?.transitions || []).map(
      (t) => `${t.fromScene} → ${t.toScene}［${t.technique || ""}］${String(t.description || "").slice(0, 80)}${t.bridgeImageId ? "（有过渡图）" : ""}`,
    );
    const segScenes = (job.segments || []).map((s) => String(s.scene || "").trim());
    return {
      title: "开拍前会签（导演）",
      criteria: [
        "每个场景都必须在场景注册表里有卡（含骨架里出现过的地点），且都有对应场景图。",
        "分段场次序列里每一次场景切换（A→B）都必须在转场表里有对应条目，且该条目的衔接设计写出了「前一场画面里的什么元素接进后一场的什么元素」（只写手法名称不算）。口语化、句子不够工整但元素写清楚了，一律算写清——**禁止以「句子不完整／表述不工整」这类措辞问题打回**（用户定稿 2026-09-15：反复因措辞打回，实质问题一个没解决）。",
        "过渡空间（钻栅栏、掀铁栅、穿洞口等）必须有明确落点：或独立成场，或写明从哪张图怎么接进另一张图。条目后面标了「（有过渡图）」的，说明过渡空间已经出图落地，**落点视为已落实，不得再以「空间不连通／缺落点」打回**。",
        "原文没有写清、但拍摄必需的连贯性细节（空间对接、光线延续、人物动线），转场条目里必须已经补全。",
      ].join("\n"),
      materials: [
        `【骨架场次顺序（原始依据，同一地点多次出现各算一场）】${skeletonSceneVisits(skeleton).map((v) => v.scene).join(" → ")}`,
        `【分段场次序列】${segScenes.join(" → ")}`,
        `【角色表】${(job.cast || []).map((c) => c?.name).filter(Boolean).join("、") || "未填"}`,
      ].join("\n"),
      deliverable: `【场景注册表】\n${scenes.join("\n") || "（空）"}\n\n【转场注册表】\n${transitions.join("\n") || "（空）"}`,
      owners: ["A4 场景设计师", "A6 转场指导", "A1 故事分析师", "A8 分段工程师"],
    };
  }
,
  async reviewShootingPlan(job) {
    return this.reviewHandoffSafe({ job, ...this.shootingPlanPayload(job) });
  }
};
