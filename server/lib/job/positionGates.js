// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { judgePositionCandidates, runPositionSynthesis } from "../positionImage.js";
import { layoutToText } from "../blocking.js";
import { listImages, updateImage } from "../store.js";

export const positionGatesMethods = {
  // 位置图确认门（多门并发）：每个场景链首各挂各的门，门挂起期间流水线继续处理其他场景，
  // 场景链只在自己的链头等自己的门（runWorkerLoop → chainGatePromise）。
  // 门承诺登记在 job.positionGatePromises（按场景名/“__opening”索引），供场景链按需 await；
  // 同一场景重复挂门时旧门按 skip 了结。opening=true 时额外登记 __opening 键
  // （开场门场景名可能取自场景图标签而非 segment.scene，两条键都能找到同一个门）。
  awaitPositionConfirm(job, { image, passed, verify, sceneName, attempts, opening = false }) {
    const sceneKey = String(sceneName || "").trim();
    const gateKey = sceneKey || "__opening";
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    job.positionGates = job.positionGates || [];
    job.awaitingPositionConfirms = job.awaitingPositionConfirms || [];
    job.positionGatePromises = job.positionGatePromises || {};
    const stale = job.positionGates.find((gate) => gate.gateKey === gateKey);
    if (stale) stale.resolve({ action: "skip", image: null });
    const gate = {
      gateId: `${gateKey}|${image?.id || `${Date.now()}-${job.positionGates.length}`}`,
      gateKey,
      imageId: image?.id || null,
      sceneName: sceneKey,
      resolve: (decision) => {
        job.positionGates = job.positionGates.filter((item) => item !== gate);
        job.awaitingPositionConfirms = job.awaitingPositionConfirms.filter(
          (item) => item.gateId !== gate.gateId,
        );
        if (job.positionGatePromises[gateKey] === promise) delete job.positionGatePromises[gateKey];
        if (job.positionGatePromises.__opening === promise) delete job.positionGatePromises.__opening;
        settle(decision);
      },
    };
    job.positionGates.push(gate);
    job.positionGatePromises[gateKey] = promise;
    if (opening) job.positionGatePromises.__opening = promise;
    const unverified = Boolean(verify?.unverified);
    const statusText = passed
      ? unverified
        ? "未经自动校验——校验服务不可用，请人工仔细把关站位/朝向/人数"
        : "自动校验通过"
      : `自动校验未过：${String(verify?.issues || "").slice(0, 120)}`;
    job.awaitingPositionConfirms.push({
      gateId: gate.gateId,
      imageId: image?.id || null,
      imageUrl: image?.url || null,
      imageLabel: image?.label || "",
      sceneName: sceneKey,
      passed: Boolean(passed),
      unverified,
      attempts: Number(attempts) || 1,
      issues: String(verify?.issues || "").slice(0, 800),
      // 「驳回重做」的进行状态：客户端浮层据此把卡片切成"重做中"（禁用三个按钮），
      // 没有它就只能停在被驳回的那张图上——用户实测「点了驳回，弹窗不消失」。
      redoing: false,
      redoError: "",
    });
    this.addEvent(
      job,
      "opening_frame",
      `【位置图·等你拍板】位置图「${image?.label || "位置关系图"}」已就绪（${statusText}）——这是**人工确认门**（与"合成失败等人处理"不是一回事）：等你选「确认使用」或「驳回重做」，该场景链暂候，其余场景继续处理不受阻塞`,
      { imageId: image?.id || null },
    );
    return promise;
  }
,
  // 开场门的确认结果由 then 回调落地（positionAnchorImage / 段参考图清单 / 日志），调用方不再 await，
  // 这样开场图等人工确认时，后续场景的拆解/场景图/位置图合成照常进行。
  // 注意这条路径是**人工拍板**的收尾：人确认了才挂进第一段清单（生成完成≠可以用，该门开启时必须等人点头）。
  attachOpeningGateDecision(job, gatePromise) {
    gatePromise.then((decision) => {
      if (job.cancelled || decision.action === "cancelled") return;
      if (decision.action === "confirm" && decision.image) {
        this.bindOpeningPositionImage(job, decision.image);
        this.addEvent(
          job,
          "opening_frame",
          `人工已确认位置关系图「${decision.image.label}」，已挂进第一段参考图清单（渲染时固定为 <Picture 1> 首帧），开始生成视频`,
          { image: decision.image },
        );
      } else {
        this.addEvent(job, "opening_frame", "人工选择不使用位置图，第一段将按普通参考图生成");
      }
    });
    return gatePromise;
  }
,
  // 场景链首门的确认结果同样由 then 回调落地（锚定/日志），挂门不阻塞后续场景处理。
  attachChainGateDecision(job, sceneName, gatePromise, anchorPositionImage) {
    gatePromise.then((decision) => {
      if (job.cancelled || decision.action === "cancelled") return;
      if (decision.action === "confirm") {
        anchorPositionImage(sceneName, decision.image);
      } else {
        this.addEvent(
          job,
          "chain_position",
          `人工选择不使用场景「${sceneName}」位置图，该链首按普通参考图生成`,
        );
      }
    });
    return gatePromise;
  }
,
  async resolvePositionConfirm(id, body = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const gates = job.positionGates || [];
    if (!gates.length) throw new Error("该任务当前没有等待确认的位置图");
    const wantedImageId = body.imageId ? String(body.imageId) : "";
    const wantedScene = body.sceneName ? String(body.sceneName).trim() : "";
    const gate =
      (wantedImageId && gates.find((item) => String(item.imageId || "") === wantedImageId)) ||
      (wantedScene && gates.find((item) => item.sceneName === wantedScene)) ||
      gates[0];
    const action = body.action === "skip" ? "skip" : body.action === "redo" ? "redo" : "confirm";
    if (action === "skip") {
      gate.resolve({ action: "skip", image: null });
      return { ok: true, action: "skip" };
    }
    if (action === "redo") {
      // 驳回重做：不 resolve 门（链继续等），用原就位描述后台重新合成一张，完成后刷新门内容。
      // 不改就位描述，纯粹重抽卡（要改描述就删图重跑任务，不再有"编辑布局"那套坐标编辑器入口）。
      // 这条路径是**人工判断**（与"合成失败/缺素材/功能关闭"那种程序侧拿不到图是两回事）：
      // 门继续挂着等人、图重新合成，**不降级也不硬停**（用户 2026-09-15 定稿，行为保持）。
      if (gate.redoing) throw new Error("该位置图正在重新合成中，请等完成后再操作");
      const labelBase = gate.sceneName ? `位置关系·${gate.sceneName}` : "位置关系·开场";
      const images = await listImages();
      const source =
        images.find((item) => item.id === gate.imageId) ||
        images
          .filter(
            (item) =>
              item.kind === "position" &&
              String(item.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
          )
          .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
      if (!source) throw new Error("找不到原位置图，无法重新合成——可点「跳过位置图」继续");
      if (!source.positionLayout) throw new Error("该位置图无就位描述数据（旧版坐标流程生成），无法重新合成——可点「跳过位置图」继续");
      const sceneImage = source.positionSceneImageId
        ? images.find((item) => item.id === source.positionSceneImageId)
        : null;
      if (!sceneImage) throw new Error("找不到关联的场景底图，无法重新合成——可点「跳过位置图」继续");
      const placedRefs = String(source.positionRefLabels || "")
        .split(";")
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf("=");
          if (eq <= 0) return null;
          const name = pair.slice(0, eq).trim();
          const label = pair.slice(eq + 1).trim();
          const image = images.find(
            (item) => item.kind === "character" && String(item.label || "").trim() === label,
          );
          return image ? { name, image } : null;
        })
        .filter(Boolean);
      const controller = new AbortController();
      job.reblockControllers = job.reblockControllers || [];
      job.reblockControllers.push(controller);
      gate.redoing = true;
      // 重做状态必须写回门条目（awaitingPositionConfirms 是客户端浮层唯一的渲染来源）：
      // 用户原话「我驳回重新生成位置关系图，那个弹窗居然不消失」——此前只是后台悄悄跑，
      // 门条目一个字段都没动，卡片就原地停在被驳回的那张图上，看起来像点了没反应。
      this.setPositionGateRedoState(job, gate, { redoing: true, error: "" });
      this.addEvent(
        job,
        "opening_frame",
        `【位置图·驳回重做中】已驳回位置图「${source.label || labelBase}」，开始后台重新合成（不改变就位描述，约 10-30 分钟），门继续等你拍板，进度在任务日志实时显示`,
      );
      (async () => {
        try {
          const synthesis = await this.runPositionPipeline(job, {
            settings: job.settings,
            signal: controller.signal,
            sceneName: gate.sceneName,
            sceneImage,
            placedRefs,
            layoutBrief: layoutToText(source.positionLayout),
            checks: [],
            layout: source.positionLayout,
            visionReady: Boolean(job.settings?.llm?.visionEnabled),
            openingState: String(source.positionOpeningState || ""),
            // 一次性道具的落位文字随图存过——重做时没有 segment 可查，从这里取回来照原样画
            oneOffProps: Array.isArray(source.positionOneOffProps) ? source.positionOneOffProps : [],
            onEvent: (message) => this.addEvent(job, "opening_frame", `[驳回重合成] ${message}`),
          });
          if (!synthesis.imagePath) throw new Error(synthesis.error || "位置图合成未产出可用图片");
          if (!synthesis.passed) {
            // 重抽出来的这一版仍然过不了质检：**不换图、更不把废图塞进门**（用户 2026-09-15 定稿：
            // 「质检都不通过的图片为啥还要给我看呢」）。门里保持原图，把"重抽了一版仍未通过"如实写回，
            // 让用户决定是再驳回重抽一次、还是直接跳过位置图。
            gate.redoing = false;
            this.setPositionGateRedoState(job, gate, {
              redoing: false,
              error: `驳回后重抽了一版，仍未通过就位校验（${String(synthesis.verify?.issues || "").slice(0, 160)}）——原图保持不变，可再点「驳回，重新合成」，或点「跳过位置图」`,
            });
            this.addEvent(
              job,
              "warning",
              `[驳回重合成] 重抽的版本仍未通过就位校验，**未替换原图**（不把不合格的图推给人看）：${String(synthesis.verify?.issues || "").slice(0, 160)}`,
            );
            return;
          }
          const { addImage, removeImage } = await import("../store.js");
          const image = await addImage({
            filePath: synthesis.imagePath,
            originalName: `position_${Date.now()}.png`,
            label: labelBase,
            kind: "position",
            source: "generated",
            extra: {
              positionLayout: source.positionLayout,
              positionFingerprint: source.positionFingerprint,
              positionSceneImageId: source.positionSceneImageId,
              positionRefLabels: source.positionRefLabels,
              positionOpeningState: source.positionOpeningState || "",
              positionOneOffProps: Array.isArray(source.positionOneOffProps) ? source.positionOneOffProps : [],
              // 时间是"这一版是人工驳回后重抽的"的唯一凭据：就位描述没变 ⇒ 指纹必然与上一版相同，
              // 光看指纹分不出"同一产物"还是"被驳回后重抽的另一版"。带着它，指纹快路径才不会
              // 把用户刚驳回、还没人复核过的那一版当成"已复验"直接放行（见 chains.js positionProductAlreadyVerified）。
              positionRedoAt: new Date().toISOString(),
            },
          });
          await removeImage(source.id).catch(() => {});
          // 旧图已被删：段清单里若还挂着它的 id（此前确认过、或上一轮跑过），必须同步剔除（不能留已删的旧 id）。
          // 新图此刻**不挂**——门还没确认，人工点头后才由 attachOpeningGateDecision / anchorPositionImage 挂上。
          this.dropPositionImageRefs(job, source.id);
          gate.redoing = false;
          this.refreshPositionConfirmContext(job, {
            gate,
            image,
            passed: synthesis.passed,
            unverified: Boolean(synthesis.verify?.unverified),
            issues: synthesis.verify?.issues || "",
            attempts: (Number(job.awaitingPositionConfirms?.find((e) => e.gateId === gate.gateId)?.attempts) || 1) + 1,
          });
        } catch (error) {
          gate.redoing = false;
          const message = String(error?.message || error);
          const aborted = controller.signal.aborted || /已取消/.test(message);
          // 失败/取消同样要写回门条目：否则卡片会永远停在"重做中"，用户等到的还是"点了没反应"。
          this.setPositionGateRedoState(job, gate, {
            redoing: false,
            error: aborted
              ? "已取消重做：原位置图保持不变，可再点「驳回，重新合成」或直接「确认使用」"
              : `重做失败：${message.slice(0, 200)}——原位置图保持不变，可重试或点「跳过位置图」`,
          });
          this.addEvent(
            job,
            "warning",
            aborted
              ? `[驳回重合成] 已取消，原位置图保持不变`
              : `[驳回重合成] 合成失败：${message.slice(0, 200)}——原位置图保持不变，可重试或点「跳过位置图」`,
          );
        } finally {
          job.reblockControllers = (job.reblockControllers || []).filter((c) => c !== controller);
        }
      })();
      return { ok: true, action: "redo", started: true };
    }
    const labelBase = gate.sceneName ? `位置关系·${gate.sceneName}` : "位置关系·开场";
    const images = await listImages();
    const matches = images.filter(
      (item) =>
        item.kind === "position" &&
        String(item.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
    );
    let image =
      images.find((item) => item.id === gate.imageId) ||
      (matches.length
        ? matches.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0]
        : null);
    if (!image) throw new Error("找不到待确认的位置图（可能已被删除），请选择跳过或删除后重跑任务");
    if (!image.humanConfirmed) {
      try {
        await updateImage(image.id, { humanConfirmed: true });
        image = { ...image, humanConfirmed: true };
      } catch {
        // 标记失败不影响本次确认。
      }
    }
    // 确认标记必须同步回 job.images（按 id 原位替换），否则任务快照/重启数据里
    // 该图仍是“未确认”，重跑时人工确认过的位置图会被指纹比对删除重做。
    if ((job.images || []).some((item) => item.id === image.id)) {
      job.images = (job.images || []).map((item) => (item.id === image.id ? image : item));
    } else {
      job.images = [...(job.images || []), image];
    }
    const libraryIds = new Set(images.map((item) => item.id));
    job.images = (job.images || []).filter(
      (item) => item.kind !== "position" || libraryIds.has(item.id) || item.id === image.id,
    );
    gate.resolve({ action: "confirm", image });
    return { ok: true, action: "confirm", image };
  }
,
  findPositionConfirmJob(labelBase) {
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      for (const gate of job.positionGates || []) {
        const gateLabel = gate.sceneName ? `位置关系·${gate.sceneName}` : "位置关系·开场";
        if (gateLabel === labelBase) return job;
      }
    }
    return null;
  }
,
  // 把「驳回重做」的进行状态写回门条目：客户端浮层只看 awaitingPositionConfirms，
  // 不写它就只能原地停在被驳回的那张图上（用户实测「点了驳回，弹窗不消失、像没反应」）。
  // 完成后同样用它把 redoing 清掉，并把失败原因留在 error 里给用户看，绝不让卡片卡在"重做中"。
  setPositionGateRedoState(job, gate, { redoing, error }) {
    const list = job?.awaitingPositionConfirms || [];
    const index = list.findIndex((item) => item.gateId === gate?.gateId);
    if (index < 0) return;
    list[index] = { ...list[index], redoing: Boolean(redoing), redoError: String(error || "") };
  }
,
  // 重新合成后刷新对应门的待确认信息：换图后门条目的 imageId / 校验结论 / 尝试次数必须整体换成
  // **这一版**的，否则客户端会拿旧图旧结论渲染（弹窗停在上一版上）。按 gateId 定位条目——
  // 早先按"从新图 label 反推场景名"找，标签落到「位置关系·开场」这类兜底名时找不到条目、
  // 静默不刷新，正是"驳回后弹窗不消失"的另一条成因。
  refreshPositionConfirmContext(job, { gate, image, passed, unverified, issues, attempts }) {
    if (!job?.positionGates?.length || !(job.awaitingPositionConfirms || []).length) return;
    const entry = job.awaitingPositionConfirms.find((item) => item.gateId === gate?.gateId);
    if (!entry) return;
    if (gate) gate.imageId = image?.id || gate.imageId;
    const index = job.awaitingPositionConfirms.indexOf(entry);
    job.awaitingPositionConfirms[index] = {
      ...entry,
      imageId: image?.id || entry.imageId,
      imageUrl: image?.url || entry.imageUrl,
      imageLabel: image?.label || entry.imageLabel,
      passed: Boolean(passed),
      unverified: Boolean(unverified),
      issues: String(issues || "").slice(0, 800),
      attempts: Number(attempts) || entry.attempts || 1,
      // 新图已就位：重做中状态收尾，并把上一轮的重做失败信息清掉（它已经不再是当前状态）
      redoing: false,
      redoError: "",
    };
    this.addEvent(
      job,
      "opening_frame",
      `重新合成的新位置图已生成（${passed ? "自动校验通过" : `自动校验未过：${String(issues || "").slice(0, 100)}`}），回到确认弹窗点「确认使用」继续，或「驳回重做」再抽一版`,
      { imageId: image?.id || null },
    );
  }
,
  async runPositionPipeline(job, args) {
    const mode = job.settings?.generation?.positionMode || "draftFrame";
    if (job.options.engine === "demo" || mode === "imageEdit") {
      return runPositionSynthesis(args);
    }
    if (mode !== "compare") {
      // draftFrame 单轨：H3 抽帧。失败不回退图片编辑链（位置摆放偏差大，宁缺毋滥）；
      // 拿不到帧就抛给调用方，由它按「程序侧拿不到图」硬停报警等人（容错开关 allowNoOpeningFrame），
      // 不再静默退化为"按普通参考图生成"。
      const draft = await this.synthesizePositionViaDraft(job, args);
      if (!draft.imagePath) throw new Error(draft.error || "草稿抽帧未产出可用帧");
      return draft;
    }

    // compare 模式：图片编辑（图片机）与 H3 抽帧（视频机）并行各出一版，视觉模型评审选优。
    const taggedEvent = (tag) => (message) => args.onEvent(`[${tag}] ${message}`);
    const [imageSettled, draftSettled] = await Promise.allSettled([
      runPositionSynthesis({ ...args, onEvent: taggedEvent("图片编辑") }),
      this.synthesizePositionViaDraft(job, { ...args, onEvent: taggedEvent("H3抽帧") }),
    ]);
    const imageResult = imageSettled.status === "fulfilled" ? imageSettled.value : null;
    const draftResult = draftSettled.status === "fulfilled" ? draftSettled.value : null;
    if (imageSettled.status === "rejected") {
      this.addEvent(job, "warning", `[图片编辑] 链路失败：${imageSettled.reason?.message || imageSettled.reason}`);
    }
    if (draftSettled.status === "rejected") {
      this.addEvent(job, "warning", `[H3抽帧] 链路失败：${draftSettled.reason?.message || draftSettled.reason}`);
    }
    const imageCandidate =
      imageResult?.imagePath
        ? { imagePath: imageResult.imagePath, label: "图片编辑", result: imageResult }
        : null;
    const draftCandidate =
      draftResult?.imagePath
        ? { imagePath: draftResult.imagePath, label: "H3抽帧", result: draftResult }
        : null;

    if (!imageCandidate && !draftCandidate) {
      throw new Error(
        `双轨位置图均失败：图片编辑${imageSettled.status === "rejected" ? "（" + String(imageSettled.reason?.message || "").slice(0, 120) + "）" : "（无产出）"}；H3抽帧${draftSettled.status === "rejected" ? "（" + String(draftSettled.reason?.message || "").slice(0, 120) + "）" : "（无产出）"}`,
      );
    }
    if (imageCandidate && draftCandidate) {
      const trackStatus = (result) =>
        result.passed && !result.verify?.unverified ? "过" : result.verify?.unverified ? "未经校验" : "未过";
      const imageVerified = trackStatus(imageCandidate.result) === "过";
      const draftVerified = trackStatus(draftCandidate.result) === "过";
      if (imageVerified && !draftVerified) {
        args.onEvent(`双轨完成：仅图片编辑版通过自动校验，采用图片编辑版`);
        return imageCandidate.result;
      }
      if (draftVerified && !imageVerified) {
        args.onEvent(`双轨完成：仅 H3 抽帧版通过自动校验，采用 H3 抽帧版`);
        return draftCandidate.result;
      }
      try {
        args.onEvent(
          `双轨完成（图片编辑校验:${trackStatus(imageCandidate.result)}，H3抽帧校验:${trackStatus(draftCandidate.result)}），正在用视觉模型评审两版优劣`,
        );
        const verdict = await judgePositionCandidates({
          settings: args.settings,
          signal: args.signal,
          candidates: [imageCandidate, draftCandidate],
          layoutBrief: args.layoutBrief,
          checks: args.checks || [],
          sceneImage: args.sceneImage,
          placedRefs: args.placedRefs,
          characters: args.layout?.characters?.map((item) => item?.name).filter(Boolean),
        });
        const winner = verdict.winner === "B" ? draftCandidate : imageCandidate;
        args.onEvent(
          `评审结论：采用${winner.label}版——${verdict.reason || "更符合布局要求"}（图片编辑校验:${trackStatus(imageCandidate.result)}，H3抽帧校验:${trackStatus(draftCandidate.result)}）`,
        );
        return winner.result;
      } catch (error) {
        args.onEvent(
          `评审调用失败（${error.message}），改用校验状态决定：优先通过校验的版本，未经校验的版本优先于明确未过的版本`,
        );
        if (imageVerified) return imageCandidate.result;
        if (draftVerified) return draftCandidate.result;
        const imageUnverified = trackStatus(imageCandidate.result) === "未经校验";
        const draftUnverified = trackStatus(draftCandidate.result) === "未经校验";
        if (imageUnverified && !draftUnverified) return imageCandidate.result;
        if (draftUnverified && !imageUnverified) return draftCandidate.result;
        return draftCandidate.result;
      }
    }
    const solo = imageCandidate || draftCandidate;
    args.onEvent(`双轨完成：仅${solo.label}产出成品，采用该版`);
    return solo.result;
  }
};
