import { runTechnicalQc, probeVideo } from "../server/lib/qc.js";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FFMPEG = path.join(__dirname, "..", "server", "bin", "ffmpeg.exe");
const outDir = path.join(process.env.TEMP || process.cwd(), `qctest_${Date.now()}`);

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ["-y", ...args], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => (code === 0 ? resolve(true) : reject(new Error(stderr.slice(-400)))));
    child.on("error", reject);
  });
}

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? `：${detail}` : ""}`);
  }
}

await fs.mkdir(outDir, { recursive: true });
try {
  const good = path.join(outDir, "good.mp4");
  const black = path.join(outDir, "black.mp4");
  const gray = path.join(outDir, "gray.mp4");
  const short = path.join(outDir, "short.mp4");
  const noAudio = path.join(outDir, "noaudio.mp4");

  const vOk = ["-f", "lavfi", "-i", "testsrc2=duration=10:size=320x180:rate=24"];
  const vBlack = ["-f", "lavfi", "-i", "color=black:duration=10:size=320x180:rate=24"];
  const vGray = ["-f", "lavfi", "-i", "color=gray:duration=10:size=320x180:rate=24"];
  const aSilent = ["-f", "lavfi", "-i", "anullsrc=duration=10:channel_layout=stereo"];
  const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest"];

  console.log("[合成测试视频…]");
  await run([...vOk, ...aSilent, ...enc, good]);
  await run([...vBlack, ...aSilent, ...enc, black]);
  await run([...vGray, ...aSilent, ...enc, gray]);
  await run([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=duration=5:size=320x180:rate=24",
    ...aSilent.map((v, i) => (i === 3 ? "anullsrc=duration=5:channel_layout=stereo" : v)),
    ...enc,
    short,
  ]);
  await run([...vOk, "-an", "-c:v", "libx264", "-preset", "ultrafast", noAudio]);

  console.log("[用例1：正常视频应通过]");
  const qcGood = await runTechnicalQc(good, { expectedSeconds: 10 });
  check("10秒彩条+音轨判定通过", qcGood.ok, qcGood.issues.join("；"));
  check("时长解析≈10秒", qcGood.durationSeconds > 9 && qcGood.durationSeconds < 11, String(qcGood.durationSeconds));
  check("音轨存在", qcGood.hasAudio === true);

  console.log("[用例2：纯黑画面应失败]");
  const qcBlack = await runTechnicalQc(black, { expectedSeconds: 10 });
  check("纯黑视频判定失败", !qcBlack.ok);
  check("失败原因提到黑屏/纯色", /纯黑|纯色/.test(qcBlack.issues.join("；")), qcBlack.issues.join("；"));

  console.log("[用例3：纯色死画面应失败]");
  const qcGray = await runTechnicalQc(gray, { expectedSeconds: 10 });
  check("纯灰视频判定失败", !qcGray.ok);
  check("失败原因提到纯色", /纯色|纯黑|纯白/.test(qcGray.issues.join("；")), qcGray.issues.join("；"));

  console.log("[用例4：时长截断应失败]");
  const qcShort = await runTechnicalQc(short, { expectedSeconds: 10 });
  check("5秒视频按预期10秒判定失败", !qcShort.ok);
  check("失败原因提到时长", /时长/.test(qcShort.issues.join("；")), qcShort.issues.join("；"));
  check("5秒视频画质本身无黑屏问题", !/纯黑|纯色|纯白/.test(qcShort.issues.join("；")));

  console.log("[用例5：缺音轨应失败]");
  const qcNoAudio = await runTechnicalQc(noAudio, { expectedSeconds: 10 });
  check("无音轨视频判定失败", !qcNoAudio.ok);
  check("失败原因提到音轨", /音轨/.test(qcNoAudio.issues.join("；")), qcNoAudio.issues.join("；"));
  const qcNoAudioAllowed = await runTechnicalQc(noAudio, { expectedSeconds: 10, requireAudio: false });
  check("requireAudio=false 时不因音轨失败", qcNoAudioAllowed.ok, qcNoAudioAllowed.issues.join("；"));

  console.log("[用例6：ffmpeg 探测回退路径]");
  const probeFallback = await probeVideo(good, { forceFfmpegProbe: true });
  check("ffmpeg stderr 解析出时长", probeFallback.durationSeconds > 9, String(probeFallback.durationSeconds));
  check("ffmpeg stderr 识别音轨", probeFallback.hasAudio === true);

  console.log("[用例7：文件缺失处理]");
  let missingError = null;
  try {
    await runTechnicalQc(path.join(outDir, "missing.mp4"), {});
  } catch (error) {
    missingError = error;
  }
  check("缺失文件抛出明确错误", Boolean(missingError && /不存在/.test(missingError.message)));

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
  console.log("技术质检回归测试全部通过");
} finally {
  await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
}
