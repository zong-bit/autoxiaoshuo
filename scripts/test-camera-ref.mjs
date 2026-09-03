import { buildWorkflow } from "../server/lib/workflow.js";

const base = {
  prompt: "测试提示词",
  durationSeconds: 12,
  refs: [],
  jobId: "testcam",
  segmentIndex: 1,
  outputBaseName: "测试段",
  quality: "final",
};

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.error(`  ✗ ${name}`);
  }
}

console.log("用例1：运镜参考（cameraDraft）加载完整时长");
{
  const wf = await buildWorkflow({
    ...base,
    refVideos: [{ source: "cameraDraft", filename: "draft.mp4", durationSeconds: 12 }],
  });
  const node = wf["9300"];
  check("VHS_LoadVideo 节点存在", node?.class_type === "VHS_LoadVideo");
  check("frame_load_cap = 12s×24 = 288", node?.inputs.frame_load_cap === 288);
  check("skip_first_frames = 0", node?.inputs.skip_first_frames === 0);
  check("接入 ref_videos.ref_video_0", wf["960"]?.inputs["ref_videos.ref_video_0"]?.[0] === "9300");
}

console.log("用例2：手动运镜参考（cameraManual）同样完整时长");
{
  const wf = await buildWorkflow({
    ...base,
    refVideos: [{ source: "cameraManual", filename: "manual.mp4", durationSeconds: 10 }],
  });
  check("frame_load_cap = 240", wf["9300"]?.inputs.frame_load_cap === 240);
  check("skip = 0", wf["9300"]?.inputs.skip_first_frames === 0);
}

console.log("用例3：普通参考视频保持末尾3秒逻辑");
{
  const wf = await buildWorkflow({
    ...base,
    refVideos: [{ source: "extra", filename: "x.mp4", durationSeconds: 15 }],
  });
  check("frame_load_cap = 72（3秒）", wf["9300"]?.inputs.frame_load_cap === 72);
  check("skip_first_frames = 288（12秒）", wf["9300"]?.inputs.skip_first_frames === 288);
}

console.log("用例4：lastVideo 不进 VHS 槽位（走 MotionContext）");
{
  const wf = await buildWorkflow({
    ...base,
    refVideos: [{ source: "lastVideo", filename: "prev.mp4", durationSeconds: 10 }],
  });
  check("无 VHS 参考视频节点", !wf["9300"]);
  check("PREV_VIDEO 接收视频", wf["970"]?.inputs?.video === "prev.mp4");
}

console.log("用例5：运镜参考 + 首帧参考共存");
{
  const wf = await buildWorkflow({
    ...base,
    refs: [{ source: "lastFrame", filename: "frame.png" }],
    refVideos: [{ source: "cameraDraft", filename: "draft.mp4", durationSeconds: 12 }],
  });
  check("首帧节点存在", wf["902"]?.class_type === "LoadImage");
  check("VHS 运镜节点存在", wf["9300"]?.class_type === "VHS_LoadVideo");
  check("双输入均接入 HYBRID", Boolean(wf["960"]?.inputs.first_frame) && Boolean(wf["960"]?.inputs["ref_videos.ref_video_0"]));
}

console.log("用例6：运镜参考时长缺省回退 10 秒");
{
  const wf = await buildWorkflow({
    ...base,
    refVideos: [{ source: "cameraDraft", filename: "draft.mp4" }],
  });
  check("frame_load_cap = 240", wf["9300"]?.inputs.frame_load_cap === 240);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
