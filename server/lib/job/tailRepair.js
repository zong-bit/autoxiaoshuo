// 期7：从 chainLoop.js runChainBody 拆出的「正片尾帧修复（高清放大）」闭包（逐字节搬运，mixin 到原型）。
import path from "node:path";
import { repairTailFrameFile } from "../imageWorkflows.js";
import { exportFile } from "./io.js";

export const tailRepairMethods = {
  async repairFinalTailFrame(job, res, segNumber) {
    if (
      !(
        res.lastFramePath &&
        job.options.engine !== "demo" &&
        job.settings.generation?.autoRepairTailFrame
      )
    ) {
      return;
    }
    this.addEvent(job, "tail_repairing", `正在修复并高清放大第 ${segNumber} 段尾帧…`);
    try {
      const repaired = await repairTailFrameFile({
        inputPath: res.lastFramePath,
        settings: job.settings,
      });
      res.lastFramePath = repaired.path;
      res.lastFrameUrl = repaired.url;
      res.tailFrameRepaired = true;
      if (res.outputLastFramePath && res.outputBaseName) {
        const ext = path.extname(repaired.path).toLowerCase() || ".png";
        res.outputLastFramePath = await exportFile(
          job.settings,
          job.id,
          `尾帧_${res.outputBaseName}${ext}`,
          repaired.path,
        );
      }
      this.addEvent(job, "tail_repaired", `第 ${segNumber} 段尾帧修复完成`, {
        url: repaired.url,
      });
    } catch (repairError) {
      this.addEvent(
        job,
        "warning",
        `第 ${segNumber} 段尾帧修复失败，继续使用原始尾帧：${repairError.message}`,
      );
    }
  },
};
