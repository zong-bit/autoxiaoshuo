// 期7：jobs.js 只做接线，不做业务。
// JobManager 的方法按域拆到 ./job/*.js，逐字节搬运后 mixin 回原型，所有 this.xxx 调用点零改动。
import { lifecycleMethods } from "./job/lifecycle.js";
import { registryApiMethods } from "./job/registryApi.js";
import { eventsMethods } from "./job/events.js";
import { assetsMethods } from "./job/assets.js";
import { renderMethods } from "./job/render.js";
import { segmentationMethodsMethods } from "./job/segmentationMethods.js";
import { dialogueAttributionMethods } from "./job/dialogueAttribution.js";
import { sceneImagesMethods } from "./job/sceneImages.js";
import { positionGatesMethods } from "./job/positionGates.js";
import { cameraHelpersMethods } from "./job/cameraHelpers.js";
import { positionSynthMethods } from "./job/positionSynth.js";
import { chainPositionMethods } from "./job/chainPosition.js";
import { enrichMethods } from "./job/enrichSegments.js";
import { orchestrationMethods } from "./job/orchestration.js";
import { chainLoopMethods } from "./job/chainLoop.js";
import { tailRepairMethods } from "./job/tailRepair.js";
import { relationMemoryMethods } from "./job/relationMemory.js";
import { orchestrationPrepMethods } from "./job/orchestrationPrep.js";
import { chainValidationMethods } from "./job/chainValidation.js";
import { chainValidationInitialMethods } from "./job/chainValidationInitial.js";
import { handoffMethods } from "./job/handoff.js";
import { teamDialogueMethods } from "./job/teamDialogue.js";
import { stageGateRunnerMethods } from "./job/stageGateRunner.js";
import { transitionBridgeMethods } from "./job/transitionBridge.js";
import { openingFrameMethods } from "./job/openingFrame.js";
import { openingFrameHelpersMethods } from "./job/openingFrameHelpers.js";
import { scenePromptMethods } from "./job/scenePrompt.js";
import { scenePromptGenerateMethods } from "./job/scenePromptGenerate.js";
import { segmentRenderMethods } from "./job/segmentRender.js";
import { renderInjectMethods } from "./job/renderInject.js";

export class JobManager {
  constructor() {
    this.jobs = new Map();
    this.chain = Promise.resolve();
  }
}

// 期7：域方法 mixin 回原型（保持 this.xxx 调用点不变）
Object.assign(
  JobManager.prototype,
  lifecycleMethods,
  registryApiMethods,
  eventsMethods,
  assetsMethods,
  renderMethods,
  segmentationMethodsMethods,
  dialogueAttributionMethods,
  sceneImagesMethods,
  positionGatesMethods,
  cameraHelpersMethods,
  positionSynthMethods,
  chainPositionMethods,
  enrichMethods,
  orchestrationMethods,
  chainLoopMethods,
  tailRepairMethods,
  relationMemoryMethods,
  orchestrationPrepMethods,
  chainValidationMethods,
  chainValidationInitialMethods,
  handoffMethods,
  teamDialogueMethods,
  stageGateRunnerMethods,
  transitionBridgeMethods,
  openingFrameMethods,
  openingFrameHelpersMethods,
  scenePromptMethods,
  scenePromptGenerateMethods,
  segmentRenderMethods,
  renderInjectMethods,
);
