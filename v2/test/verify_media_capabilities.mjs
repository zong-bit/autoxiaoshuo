// 媒体能力表验证（2026-10-20）：从模板常量读上限；超上限的请求**不提交**，如实报错。
// 全程不提交 ComfyUI、不调 LLM。
//
// 用法：node test/verify_media_capabilities.mjs
import "./_fixture.mjs";
import { describeMediaCapabilities, validateVideoRequest, mediaCapabilitiesFactText } from "../lib/mediaCapabilities.js";
import { ultimateFrameCount } from "../lib/videoWorkflowUltimate.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

function main() {
  const settings = {
    generation: {
      fps: 24,
      draft: { megapixels: 0.2, width: 608, height: 352, steps: 10, timeoutMinutes: 40 },
      final: { megapixels: 1.5, width: 1632, height: 928, steps: 10, timeoutMinutes: 240 },
    },
  };

  hr("① 能力表：数值来自模板/设置");
  const final = describeMediaCapabilities(settings, { tier: "final" });
  const draft = describeMediaCapabilities(settings, { tier: "draft" });
  check("① 正片档 1632×928 / 10 步", final.resolution.width === 1632 && final.resolution.height === 928 && final.resolution.steps === 10, JSON.stringify(final.resolution));
  check("① 草稿档 608×352", draft.resolution.width === 608 && draft.resolution.height === 352, JSON.stringify(draft.resolution));
  check("① 参考上限 图9/视频3/音频3", final.refs.images === 9 && final.refs.videos === 3 && final.refs.audios === 3, JSON.stringify(final.refs));
  check("① 时长 4–15 秒", final.seconds.min === 4 && final.seconds.max === 15, JSON.stringify(final.seconds));

  hr("② 帧数网格：全部落在 17g+5");
  const frames = [4, 6, 8, 10, 12, 15].map((s) => ultimateFrameCount(s, 24));
  check("② 每个时长都满足 frames % 17 === 5", frames.every((f) => f % 17 === 5), JSON.stringify(frames));
  check("② 12 秒 → 294 帧（与模板口径一致）", ultimateFrameCount(12, 24) === 294, String(ultimateFrameCount(12, 24)));

  hr("③ 校验：超上限直接拒绝（不会提交）");
  const tooManyImages = validateVideoRequest({ settings, imageCount: 10, videoCount: 1 });
  check("③ 10 张参考图 → 拒绝", tooManyImages.ok === false && tooManyImages.errors.some((e) => e.includes("参考图")), JSON.stringify(tooManyImages.errors));
  const tooManyVideos = validateVideoRequest({ settings, imageCount: 3, videoCount: 4 });
  check("③ 4 条参考视频 → 拒绝", tooManyVideos.ok === false && tooManyVideos.errors.some((e) => e.includes("参考视频")), JSON.stringify(tooManyVideos.errors));
  const tooManyAudios = validateVideoRequest({ settings, imageCount: 1, audioCount: 4 });
  check("③ 4 条参考音频 → 拒绝", tooManyAudios.ok === false && tooManyAudios.errors.some((e) => e.includes("参考音频")), JSON.stringify(tooManyAudios.errors));
  const allBad = validateVideoRequest({ settings, imageCount: 20, videoCount: 5, audioCount: 5 });
  check("③ 三项同时超 → 三条错误都写清", allBad.errors.length === 3, JSON.stringify(allBad.errors));

  hr("④ 校验：正常范围放行");
  const okCase = validateVideoRequest({ settings, imageCount: 4, videoCount: 1, audioCount: 2 });
  check("④ 4 图 + 1 视频 + 2 音频 → 通过", okCase.ok === true && okCase.errors.length === 0, JSON.stringify(okCase.errors));
  const edge = validateVideoRequest({ settings, imageCount: 9, videoCount: 3, audioCount: 3 });
  check("④ 正好等于上限 → 通过", edge.ok === true, JSON.stringify(edge.errors));

  hr("⑤ 给总控的事实文本");
  const fact = mediaCapabilitiesFactText(settings);
  check("⑤ 写明两档分辨率与参考上限", fact.includes("1632×928") && fact.includes("图 9 张") && fact.includes("视频 3 条"));
  check("⑤ 写明超限会被拒绝（不提交 GPU）", fact.includes("直接拒绝"));

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 媒体能力表验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main();
