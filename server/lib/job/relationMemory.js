// 期7：从 chainLoop.js runChainBody 拆出的「图片记忆合并」段（逐字节搬运，mixin 到原型）。
// 记忆库 = 1 张全景关系图 + 最多 2 张单人物位置图（≤3 张）；直接改 state.relationAnchors 与 job.images。
import fs from "node:fs/promises";
import path from "node:path";
import { UPLOADS_DIR } from "../settings.js";
import { continuesFromPrevious } from "./chains.js";
import { persistRelationAnchor } from "./io.js";

export const relationMemoryMethods = {
  async updateRelationMemory(ctx) {
    const {
      job, state, segment, next, result, i,
      relationAnchorEnabled, lastTailCheck, lastAnchorRecords, lastProcessCheck,
    } = ctx;
    // 图片记忆：解析传给下一段的记忆库（尾帧全景优先，其次过程帧记忆，再次保留旧记忆）。
    // 记忆库 = 1 张全景关系图（权威全员站位）+ 最多 2 张单人物位置图（镜头单独交代的人物），共 ≤3 张；
    // 组合起来才是本段的完整记忆。下一段是**硬启动新场景**时不做（换了地方、旧站位必然过时，
    // 它自己会重新摆一张位置关系图）；换地点但接着演的段照常带过去——用户 2026-09-17 定稿：
    // 除硬启动外一律延续上一段尾帧，记忆库必须跟着延续，否则人物站位会跳。
    // 链恒为连续区间（chains.js buildSceneChains），所以下一段就是 i + 1。
    const segments = job.segments || [];
    const nextIsHardStart = Boolean(next) && !continuesFromPrevious(segments, i + 1);
    if (relationAnchorEnabled && next && !nextIsHardStart && !job.cancelled) {
      const oldAnchors = Array.isArray(state.relationAnchors) ? state.relationAnchors : [];
      const newRecords = [];
      if (lastTailCheck?.anchorUsable && result.lastFramePath) {
        try {
          const tailAnchor = await persistRelationAnchor(
            result.lastFramePath,
            `人物关系记忆·第${i + 1}段·尾帧`,
            { kind: "panorama", subjects: [], segmentIndex: i },
          );
          newRecords.push(tailAnchor);
        } catch (error) {
          this.addEvent(
            job,
            "warning",
            `图片记忆尾帧保存失败，按无新锚点处理：${error.message}`,
          );
        }
      }
      for (const record of Array.isArray(lastAnchorRecords) ? lastAnchorRecords : []) {
        if (!newRecords.some((item) => item.id === record.id)) newRecords.push(record);
      }
      // keepOld：旧记忆是否保留。仅当模型明确判定旧记忆已过时（anchors 空且 keepMemory=false）才全清，
      // 否则旧记忆与新记忆互补保留（新全景未拍到的单人位置、旧单人图未被本段覆盖时延续）。
      const keepOld = lastProcessCheck?.keepMemory !== false;
      let merged = [];
      // 全景关系图：本段新全景 > 旧全景（keepOld 时）
      const newPanorama = newRecords.find((record) => record.memoryKind !== "person");
      if (newPanorama) merged.push(newPanorama);
      else if (keepOld) {
        const oldPanorama = oldAnchors.find((anchor) => anchor.memoryKind !== "person");
        if (oldPanorama) merged.push(oldPanorama);
      }
      // 单人物位置图：本段新单人覆盖同角色旧单人，旧单人未被覆盖时延续；每角色最新一张，最多 2 张
      const personBySubject = new Map();
      for (const record of newRecords) {
        if (record.memoryKind !== "person") continue;
        const key = (record.subjects?.join(",") || "single").trim();
        personBySubject.set(key, record);
      }
      if (keepOld) {
        for (const old of oldAnchors) {
          if (old.memoryKind !== "person") continue;
          const key = (old.subjects?.join(",") || "single").trim();
          if (!personBySubject.has(key)) personBySubject.set(key, old);
        }
      }
      for (const personRecord of personBySubject.values()) merged.push(personRecord);
      // 上限 3 张，全景优先
      merged = merged.slice(0, 3);
      // 清理被替换/弃用的旧记忆文件与 job.images 条目
      const keptIds = new Set(merged.map((anchor) => anchor.id));
      for (const old of oldAnchors) {
        if (keptIds.has(old.id)) continue;
        await fs.unlink(path.join(UPLOADS_DIR, old.filename)).catch(() => {});
      }
      job.images = (job.images || []).filter((img) => img.kind !== "relationAnchor" || keptIds.has(img.id));
      for (const anchor of merged) {
        if (!(job.images || []).some((img) => img.id === anchor.id)) {
          job.images = [...(job.images || []), anchor];
        }
      }
      state.relationAnchors = merged;
      if (merged.length) {
        const sourceSummary = merged
          .map((anchor) =>
            anchor.memoryKind === "person"
              ? `${anchor.subjects?.join("、") || "单人"}位置`
              : "全景关系",
          )
          .join(" + ");
        this.addEvent(
          job,
          "relation_anchor",
          `第 ${i + 1} 段图片记忆已更新（${sourceSummary}），将传给第 ${i + 2} 段稳定人物站位`,
          { anchors: merged, source: sourceSummary },
        );
      } else {
        if (oldAnchors.length) {
          this.addEvent(
            job,
            "relation_anchor",
            `第 ${i + 1} 段图片记忆已舍弃（模型判定过时或无合格记忆帧），第 ${i + 2} 段不传记忆图`,
          );
        }
      }
    }
  },
};
