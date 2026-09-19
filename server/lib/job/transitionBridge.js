// 转场过渡图 + 转场确认门（mixin 到 JobManager 原型）。
// 流程：相邻场景切换 → 拿前后两张场景图做视觉复核 → 需要过渡空间就生成「过渡环境图」→
// 挂人工确认门（投资人看图拍板：用这张 / 跳过 / 驳回重画）。
import path from "node:path";
import { runImageWorkflow } from "../imageWorkflows.js";
import { writeRegistry } from "../registries/store.js";
import { UPLOADS_DIR } from "../settings.js";
import { addImage, listImages, removeImage, updateImage } from "../store.js";
import { verifyTransitionBridge } from "../transitionVerify.js";
import { isMemorySceneName, sceneKey } from "./sceneNames.js";
import { findSceneImageBySpace, spacesOfSegment, transitionBridgeAlreadySettled } from "./chains.js";
import { collectTransitionPoints } from "../agents/transitions.js";

export const transitionBridgeMethods = {
  // 需要核对/落地的转场对＝**A6 的换场点**（同一份判据：段的场景边界四字段 + 硬启动/段内换场分类）。
  // 以前这里按"相邻段场景名不同"现场推，于是把"回忆段自己切回来"也当成一次换场——实测报
  // 「场次「回忆·出租屋 → 拆解铺台面」在转场表里没有条目」，逼会签去打回 A6，而那次往返本来就在
  // 同一段里、A6 已经为它建了条目（拆解铺台面→回忆·出租屋→拆解铺台面）。判据必须与 A6 **同源**，
  // 否则这种"幻影转场"会周期性出现，每次都白打回一轮。
  transitionPairs(job) {
    const pairs = [];
    const seen = new Set();
    for (const point of collectTransitionPoints(job)) {
      const key = `${point.fromScene}→${point.toScene}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ from: point.fromScene, to: point.toScene, key });
    }
    return pairs;
  }
,
  findTransitionEntry(job, from, to) {
    return (job.registries?.transitionRegistry?.transitions || []).find(
      (t) => sceneKey(t.fromScene) === sceneKey(from) && sceneKey(t.toScene) === sceneKey(to),
    );
  }
,
  // 转场落地：图对图复核 + 过渡环境图生成（不做人工门，门在 ensureTransitionBridges 之后统一挂）
  async verifyAndBridgeTransitions(job) {
    if (job.cancelled || job.options.engine === "demo") return [];
    const pairs = this.transitionPairs(job);
    if (!pairs.length) return [];
    if (job.settings?.llm?.visionEnabled !== true) {
      this.addEvent(job, "warning", "转场图级复核跳过（未启用视觉模型）：无法核对两张场景图能否接上");
      return [];
    }
    const bridges = [];
    for (const pair of pairs) {
      if (job.cancelled) break;
      // 两侧底图按"空间名 → 所属场景名"查（见 chains.js 的 findSceneImageBySpace 注释）：
      // 转场条目写的是空间名，场景图按场景名索引，直接查只有名字恰好含场景名的能碰上——实测
      // 三条转场里两条报"缺少场景图"、起止图全空。
      const fromImage = findSceneImageBySpace(job.images || [], job, pair.from);
      const toImage = findSceneImageBySpace(job.images || [], job, pair.to);
      const entry = this.findTransitionEntry(job, pair.from, pair.to);
      if (!entry) {
        // 缺转场条目：不在这里编，交开拍前会签打回 A6（责任归属清晰）
        this.addEvent(
          job,
          "warning",
          `转场核对：场次「${pair.from} → ${pair.to}」在转场表里没有条目（将由开拍前会签打回 A6 转场指导）`,
        );
        continue;
      }
      // 段内闪回/想象、以及与上一段无关的硬启动新场景：都是**硬切**，没有过程可交代，
      // 不做图级复核、也不生成过场环境图（用户 2026-09-17：「回忆直接切镜头的，过场图你要来
      // 做什么呢？……这种本来没有过程，硬切，直接切」）。它们的三图展示由段的场景序列直接给出，
      // 不依赖过渡图；只有"换地点但人物接着演"（sceneChange）才需要过场环境图。
      // 判据两层：①转场条目的 kind（A6 写的）②场景名自身是「回忆·/闪回·/想象·/梦境·」——
      // 后者是 A8 就给的信息，A6 排在 A13 之前跑、那时段上的场景边界四字段还没生成，
      // 只靠 kind 会把回忆段当成普通换场去画一张过场图（实测就是这条路径漏的）。
      const memoryCut =
        isMemorySceneName(pair.from) ||
        isMemorySceneName(pair.to) ||
        (job.segments || []).some(
          (segment) =>
            String(segment?.scene || "").trim() === String(pair.to || "").trim() &&
            spacesOfSegment(segment).length > 1,
        );
      if (String(entry.kind || "sceneChange") !== "sceneChange" || memoryCut) {
        entry.verifyOk = true;
        entry.verifyIssues = "";
        continue;
      }
      if (!fromImage || !toImage) {
        this.addEvent(
          job,
          "warning",
          `转场核对：「${pair.from} → ${pair.to}」缺少场景图（${!fromImage ? pair.from : pair.to}），无法做图级复核`,
        );
        continue;
      }
      const verdict = await verifyTransitionBridge({
        settings: job.settings,
        signal: job.controller?.signal,
        fromName: pair.from,
        toName: pair.to,
        technique: entry.technique,
        description: entry.description,
        fromImagePath: path.join(UPLOADS_DIR, fromImage.filename),
        toImagePath: path.join(UPLOADS_DIR, toImage.filename),
      });
      if (!verdict) {
        this.addEvent(job, "warning", `转场核对（${pair.from} → ${pair.to}）不可用：视觉模型调用失败，本转场未经复核`);
        continue;
      }
      // 复核结论写回转场条目（人工可查、可编辑）
      const bridgeLabel = `过渡·${pair.from}→${pair.to}`;
      const existingBridge = (job.images || []).find((img) => String(img.label || "").trim() === bridgeLabel);
      if (existingBridge && !entry.bridgeImageId) entry.bridgeImageId = existingBridge.id;
      // 已有过渡图能不能当成"已落实"（跳过重画、也不再挂确认门）？判据见 chains.js transitionBridgeAlreadySettled：
      // 人工驳回后重抽的那一版 label 与上一版完全相同，且没人拍板过——不能按 label/图 id 当同一产物直接放行
      // （那正是位置图门「驳回重新生成，弹窗不消失」的转场版，两门还共用同一张浮层）。
      const settledBridge = transitionBridgeAlreadySettled({
        humanConfirmed: existingBridge?.humanConfirmed === true,
        redoAt: existingBridge?.transitionRedoAt || "",
      });
      if (existingBridge && !settledBridge) {
        // 这一版必须回到确认门由人重新拍板（不是重画一张）：重跑（会签打回 A6 后重做转场复核）走到的就是这里。
        entry.bridgeImageId = existingBridge.id;
        bridges.push({ pair, entry, label: bridgeLabel, image: existingBridge, skipped: false });
        continue;
      }
      const hasBridge = Boolean(entry.bridgeImageId) && settledBridge;
      entry.link = verdict.link || entry.link || "";
      // 已经有过渡图 → "两张底图空间不连通"这件事已经被过渡图解决了，判为通过，issues 只留作说明。
      // 此前这里无条件按 verdict.ok 写 verifyOk，于是已生成过渡图的转场仍被标成未过，
      // 开拍前会签一轮轮拿"底图物理不连通"打回 A6 重设计——而文字怎么改都解决不了图的问题
      // （用户报："那三个停拍的过场图都有了啊，用切镜手法直接切不就好了吗？怎么又变了？"）。
      entry.verifyOk = verdict.ok === true || hasBridge;
      entry.verifyIssues = entry.verifyOk ? "" : verdict.issues || "";
      if (hasBridge && !verdict.ok) {
        this.addEvent(
          job,
          "status",
          `转场核对：${pair.from} → ${pair.to} 两张底图本身不连通，但已有过渡图「${bridgeLabel}」承接中间空间，按已落实处理`,
        );
      }
      if (entry.verifyOk && !verdict.needsBridge) {
        this.addEvent(
          job,
          "status",
          `转场核对通过：${pair.from} → ${pair.to}［${entry.technique || ""}］${verdict.link ? `｜衔接：${verdict.link}` : ""}`,
        );
        continue;
      }
      if (!entry.verifyOk && !verdict.needsBridge) {
        this.addEvent(
          job,
          "warning",
          `转场核对未过：${pair.from} → ${pair.to} 两图接不上——${verdict.issues || "空间关系不成立"}（将由开拍前会签打回 A6 重设计）`,
        );
        continue;
      }
      // 需要过渡空间：生成过渡环境图（纯环境）
      const bridgeName = verdict.bridgeName || `${pair.from}衔接处`;
      const label = bridgeLabel;
      if (hasBridge) {
        bridges.push({ pair, entry, label, image: existingBridge || null, skipped: true });
        continue;
      }
      try {
        const prompt =
          verdict.bridgePrompt ||
          `${bridgeName}：${pair.from}与${pair.to}之间的过渡空间，只画通道/洞口/栅栏与地面、光源`;
        const result = await runImageWorkflow({
          type: "scene",
          prompt: `${prompt} 过渡图硬约束：人群按剧情来、不是必须有人（转场中途本来就有人群/路人的就画进去，没有就保持空场）；有人时不得遮挡通道/洞口/栅栏的结构；禁止残缺肢体、无主躯体、漂浮人影、假人模特这类畸形。`,
          settings: job.settings,
          label,
        });
        const image = await addImage({
          filePath: result.path,
          originalName: `transition_${Date.now()}.png`,
          label,
          kind: "transition",
          source: "generated",
          extra: { transitionFrom: pair.from, transitionTo: pair.to, bridgeName },
        });
        job.images = [...(job.images || []), image];
        entry.bridgeImageId = image.id;
        entry.bridgePrompt = prompt;
        entry.bridgeName = bridgeName;
        bridges.push({ pair, entry, label, image, skipped: false });
        this.addEvent(
          job,
          "asset_generated",
          `转场「${pair.from} → ${pair.to}」生成了过渡环境图「${bridgeName}」（${label}）`,
          { image },
        );
      } catch (error) {
        this.addEvent(
          job,
          "warning",
          `转场「${pair.from} → ${pair.to}」过渡图生成失败：${String(error?.message || error).slice(0, 200)}`,
        );
      }
    }
    // 单点写注册表（避免并发写文件互相覆盖）
    if (bridges.length && job.registries?.transitionRegistry?.transitions?.length) {
      await writeRegistry(job, "transitionRegistry", job.registries.transitionRegistry, {
        persist: (j) => this.schedulePersist(j),
      }).catch(() => {});
    }
    return bridges;
  }
,
  // 转场确认门：把新生成的过渡图挂到人工确认（投资人有图可看，只判断"像不像"）
  async awaitTransitionConfirm(job, { pair, label, image, bridgeName = "" }) {
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    job.transitionGates = job.transitionGates || [];
    job.awaitingTransitionConfirms = job.awaitingTransitionConfirms || [];
    job.transitionGatePromises = job.transitionGatePromises || {};
    const gateKey = `${pair.from}→${pair.to}`;
    const stale = job.transitionGates.find((g) => g.gateKey === gateKey);
    if (stale) stale.resolve({ action: "skip" });
    const gate = {
      gateId: `transition|${gateKey}|${image?.id || Date.now()}`,
      gateKey,
      imageId: image?.id || null,
      from: pair.from,
      to: pair.to,
      resolve: (decision) => {
        job.transitionGates = job.transitionGates.filter((g) => g !== gate);
        job.awaitingTransitionConfirms = job.awaitingTransitionConfirms.filter((e) => e.gateId !== gate.gateId);
        if (job.transitionGatePromises[gateKey] === promise) delete job.transitionGatePromises[gateKey];
        settle(decision);
      },
    };
    job.transitionGates.push(gate);
    job.transitionGatePromises[gateKey] = promise;
    job.awaitingTransitionConfirms.push({
      gateId: gate.gateId,
      kind: "transition",
      imageId: image?.id || null,
      imageUrl: image?.url || null,
      imageLabel: image?.label || label,
      fromScene: pair.from,
      toScene: pair.to,
      bridgeName,
      title: `转场过渡图待确认——${pair.from} → ${pair.to}`,
      issues: "",
      attempts: 1,
      // 「驳回重画」的进行状态：客户端浮层只看这两个列表（位置图与过渡图共用同一张卡片），
      // 没有它就只能停在被驳回的那张图上——用户实测「点了驳回，弹窗不消失」在转场门是同一个毛病。
      redoing: false,
      redoError: "",
    });
    this.addEvent(
      job,
      "opening_frame",
      `【转场·待确认】「${pair.from} → ${pair.to}」的过渡环境图（${bridgeName || label}）已就绪，等待你确认画面是否可用；该转场暂候，其余工作继续`,
      { imageId: image?.id || null },
    );
    return promise;
  }
,
  // 挂门并等待全部转场确认（开拍前统一等一次：转场直接影响后续段的衔接）
  async ensureTransitionBridges(job) {
    const bridges = await this.verifyAndBridgeTransitions(job);
    const pending = [];
    for (const b of bridges) {
      if (b.skipped || !b.image) continue;
      pending.push(this.awaitTransitionConfirm(job, { pair: b.pair, label: b.label, image: b.image, bridgeName: b.entry?.bridgeName || "" }));
    }
    if (pending.length) {
      this.addEvent(job, "status", `等待 ${pending.length} 个转场过渡图人工确认（看图拍板：用这张 / 跳过 / 驳回重画）…`);
    }
    return pending;
  }
,
  // 渲染循环开始前统一等门（人工未确认就停在这里，不往下烧算力）
  async settleTransitionGates(job) {
    const promises = Object.values(job.transitionGatePromises || {});
    if (!promises.length) return;
    await Promise.all(promises.map((p) => p.catch(() => null)));
  }
,
  async resolveTransitionConfirm(id, body = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const gates = job.transitionGates || [];
    if (!gates.length) throw new Error("该任务当前没有等待确认的转场过渡图");
    const wantedId = body.imageId ? String(body.imageId) : "";
    const gate = (wantedId && gates.find((g) => String(g.imageId || "") === wantedId)) || gates[0];
    const action = body.action === "skip" ? "skip" : body.action === "redo" ? "redo" : "confirm";
    if (action === "skip") {
      gate.resolve({ action: "skip", image: null });
      this.addEvent(job, "opening_frame", `人工选择不使用转场过渡图「${gate.from} → ${gate.to}」，该转场按两张场景图直接衔接`);
      return { ok: true, action: "skip" };
    }
    if (action === "redo") {
      if (gate.redoing) throw new Error("该过渡图正在重画中，请稍候");
      gate.redoing = true;
      // 重画状态必须写回门条目（awaitingTransitionConfirms 与位置图门共用同一张客户端浮层，
      // 且重画期间这个门**不 resolve**——转场还在等这张图）：用户原话「我驳回重新生成位置关系图，
      // 那个弹窗居然不消失」在转场门一模一样——此前只设了内存里的 gate.redoing，门条目一个字段都没动，
      // 卡片就原地停在被驳回的那张图上，看起来像点了没反应。
      this.setTransitionGateRedoState(job, gate, { redoing: true, error: "" });
      this.addEvent(job, "opening_frame", `已驳回转场过渡图「${gate.from} → ${gate.to}」，开始后台重新生成（不改变过渡空间描述，只重画一张环境图）`);
      (async () => {
        try {
          const images = await listImages();
          const source = images.find((item) => item.id === gate.imageId);
          const label = source?.label || `过渡·${gate.from}→${gate.to}`;
          const prompt =
            String(source?.bridgePrompt || "") ||
            `${gate.from} 与 ${gate.to} 之间的过渡空间，只画通道/洞口/栅栏与地面、光源`;
          const result = await runImageWorkflow({
            type: "scene",
            prompt: `${prompt} 过渡图硬约束：人群按剧情来、不是必须有人（转场中途本来就有人群/路人的就画进去，没有就保持空场）；有人时不得遮挡通道/洞口/栅栏的结构；禁止残缺肢体、无主躯体、漂浮人影、假人模特这类畸形。`,
            settings: job.settings,
            label,
          });
          const image = await addImage({
            filePath: result.path,
            originalName: `transition_${Date.now()}.png`,
            label,
            kind: "transition",
            source: "generated",
            extra: {
              transitionFrom: gate.from,
              transitionTo: gate.to,
              // 时间是"这一版是人工驳回后重抽的"的唯一凭据：label 与上一版完全相同，光看 label 分不出
              // "同一产物"还是"刚被驳回、还没人拍板的那一版"。带着它，转场复核重跑时才不会把这张图
              // 当成"过渡空间已落实"直接放行（见 chains.js transitionBridgeAlreadySettled）。
              transitionRedoAt: new Date().toISOString(),
            },
          });
          if (source) await removeImage(source.id).catch(() => {});
          job.images = [...(job.images || []).filter((item) => item.id !== source?.id), image];
          const entry = this.findTransitionEntry(job, gate.from, gate.to);
          if (entry) entry.bridgeImageId = image.id;
          gate.redoing = false;
          this.refreshTransitionConfirmContext(job, { gate, image });
        } catch (error) {
          gate.redoing = false;
          const message = String(error?.message || error).slice(0, 200);
          // 失败同样要写回门条目：否则卡片会永远停在"重画中"，用户等到的还是"点了没反应"。
          this.setTransitionGateRedoState(job, gate, {
            redoing: false,
            error: `重画失败：${message}——原过渡图保持不变，可重试或点「不用过渡图，直接衔接」`,
          });
          this.addEvent(job, "warning", `转场过渡图重画失败：${message}——原过渡图保持不变，可重试或点「不用过渡图」`);
        }
      })();
      return { ok: true, action: "redo", started: true };
    }
    const images = await listImages();
    const image = images.find((item) => item.id === gate.imageId) || null;
    // 人拍板的标记必须写回图片库（并同步 job.images）：转场复核重跑时靠它区分"人确认过的产物"与
    // "驳回后重抽、还没人拍板的那一版"（判据见 chains.js transitionBridgeAlreadySettled）——
    // 只记在门里，重跑（会签打回 A6）时这张图会被当成没人确认过的新版，又挂一次门。
    if (image && !image.humanConfirmed) {
      try {
        const updated = await updateImage(image.id, { humanConfirmed: true });
        job.images = (job.images || []).map((item) => (item.id === image.id ? updated : item));
      } catch {
        // 标记失败不影响本次确认。
      }
    }
    gate.resolve({ action: "confirm", image });
    this.addEvent(
      job,
      "opening_frame",
      `人工已确认转场过渡图「${gate.from} → ${gate.to}」，将作为该转场的环境参考参与后续段生成`,
      { image },
    );
    return { ok: true, action: "confirm", image };
  }
,
  // 把「驳回重画」的进行状态写回门条目：客户端浮层只看 awaitingTransitionConfirms（它与位置图门
  // 共用同一张卡片），不写它就只能原地停在被驳回的那张图上（用户实测「点了驳回，弹窗不消失、像没反应」）。
  // 完成/失败同样用它收尾，并把失败原因留在 redoError 里给用户看，绝不让卡片卡在"重画中"。
  setTransitionGateRedoState(job, gate, { redoing, error }) {
    const list = job?.awaitingTransitionConfirms || [];
    const index = list.findIndex((item) => item.gateId === gate?.gateId);
    if (index < 0) return;
    list[index] = { ...list[index], redoing: Boolean(redoing), redoError: String(error || "") };
  }
,
  // 重画后刷新对应门的待确认信息：换图后门条目的图片与尝试次数必须整体换成**这一版**的，
  // 否则客户端会拿旧图渲染（卡片停在上一版上）。按 gateId 定位条目——位置图门早先按"从新图 label 反推场景名"
  // 找条目，标签落到兜底名时找不到、静默不刷新，正是"驳回后弹窗不消失"的另一条成因，转场门一并用 gateId。
  refreshTransitionConfirmContext(job, { gate, image }) {
    const entry = (job?.awaitingTransitionConfirms || []).find((item) => item.gateId === gate?.gateId);
    if (!entry) return;
    // 门的 imageId 也要跟上：客户端点确认/跳过时是按 imageId 找门的，指着旧图会找错门（多门并发时）
    // 甚至找不到。
    if (gate) gate.imageId = image?.id || gate.imageId;
    const index = job.awaitingTransitionConfirms.indexOf(entry);
    const attempts = (Number(entry.attempts) || 1) + 1;
    job.awaitingTransitionConfirms[index] = {
      ...entry,
      imageId: image?.id || entry.imageId,
      imageUrl: image?.url || entry.imageUrl,
      imageLabel: image?.label || entry.imageLabel,
      attempts,
      // 新图已就位：重画中状态收尾，并把上一轮的重画失败信息清掉（它已经不再是当前状态）
      redoing: false,
      redoError: "",
    };
    this.addEvent(
      job,
      "opening_frame",
      `转场过渡图已重新生成（第 ${attempts} 版），回到确认浮层点「用这张，继续」，或「不像，重新生成」再抽一版`,
      { imageId: image?.id || null },
    );
  }
,
  // 过渡图并入参考图：把过渡图 id 挂到转场两侧相邻两段的 imageIds（供提示词按 <Picture N> 引用）
  attachBridgeImagesToSegments(job) {
    const bridges = (job.registries?.transitionRegistry?.transitions || []).filter(
      // 只有"换地点但人物接着演"的换场才有过场环境图（硬切那两类根本不生成，见 verifyAndBridgeTransitions）
      (t) => t.bridgeImageId && String(t.kind || "sceneChange") === "sceneChange",
    );
    if (!bridges.length) return 0;
    let touched = 0;
    const segments = job.segments || [];
    for (let i = 0; i + 1 < segments.length; i += 1) {
      const from = String(segments[i].scene || "").trim();
      const to = String(segments[i + 1].scene || "").trim();
      const hit = bridges.find((t) => sceneKey(t.fromScene) === sceneKey(from) && sceneKey(t.toScene) === sceneKey(to));
      if (!hit) continue;
      const id = String(hit.bridgeImageId);
      for (const seg of [segments[i], segments[i + 1]]) {
        const list = Array.isArray(seg.imageIds) ? seg.imageIds : [];
        if (!list.includes(id)) {
          seg.imageIds = [...list, id];
          touched += 1;
        }
      }
    }
    return touched;
  }
};
