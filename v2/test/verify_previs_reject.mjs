// previs:shots 失败回路的单测（lib/previsShots.js）。
// 背景（用户 2026-11-18 实障）：第 7 段连败 9 次——失败没写进"被拒计划"，下一轮又复用同一份计划，
//   反馈从不回模型。这里逐条覆盖修复后的确定性行为：
//   ① blocking-check 失败 → 计划文件里落 rejected，下一轮判定 planFresh=false（不复用）；
//   ② camera-solve-reject → 强制重建（不复查沿用）；
//   ③ 单镜 >15s → 按帧上限确定性拆镜，总帧数守恒、内容字段保留；
//   ④ 纯白关键帧 → 同机位重渲一次；仍白才记 bad（注入假渲染/假测量，不启动 Blender/ffmpeg）。
//
// 全程只跑纯函数 + 临时夹具任务（test/_fixture.mjs 把 V2_DATA_DIR 指到临时区），真实 data/ 一个字节不碰。
// 用法：node test/verify_previs_reject.mjs
import { assertIsolated, makeFixtureJob, cleanup } from "./_fixture.mjs";
import { writeState, readState } from "../lib/state.js";
import {
  MAX_SHOT_FRAMES, mustForceRebuild, planReuseState, nextRejected,
  splitOverlongShots, stillBlankVerdict, renderStillsWithBlankCheck,
} from "../lib/previsShots.js";

assertIsolated();
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
function hr(title) {
  console.log(`\n──── ${title} ────`);
}

const JOB = makeFixtureJob("_verify_previs_reject");
const SCENE = "测试场景";
const SEGMENT = 7;

const SEGS = [
  { index: 6, segId: "seg-6", startUnit: 1, endUnit: 2, estSeconds: 6, title: "前一段" },
  { index: 7, segId: "seg-7", startUnit: 3, endUnit: 5, estSeconds: 12, title: "要被挡回的一段" },
];

// 一份"看起来完整"的计划（每段都有块），用来验证 rejected 会不会让它失效。
const makePlan = (rejected = {}) => ({
  scene: SCENE,
  at: "2026-11-18T00:00:00.000Z",
  signature: "sig-test",
  sigVersion: 3,
  gateVersion: 4,
  segments: SEGS.map((s) => ({ ...s })),
  proposals: [{
    index: 1,
    blocks: SEGS.map((s) => ({
      index: s.index,
      segId: s.segId,
      shots: [{
        camera: `shot-${s.index}`,
        frames: 48,
        shotSize: "中景",
        subject: "甲",
        subjectAction: "站着",
        content: "她在房间里",
        move: "none",
        why: "测试",
        cameraDef: { pos: [0, -3, 1.6], lookAt: [0, 0, 1.2], lens: 35 },
      }],
      blocking: [],
    })),
  }],
  picked: 1,
  rejected,
});

async function main() {
  hr("① blocking-check 失败必须落 rejected，且下一轮不复用这份计划");
  {
    const planRel = `scene3d/${SCENE}/shotplan.json`;
    const base = makePlan();
    await writeState(JOB, planRel, base);

    // 对照：没有 rejected 时，这份计划是可复用的（planFresh=true）。
    const before = await readState(JOB, planRel);
    const stBefore = planReuseState({ planDoc: before.data, segment: SEGMENT, segs: SEGS, rejectInfo: null });
    check("① 对照：没有 rejected → planFresh=true（确实会复用）", stBefore.planFresh === true,
      JSON.stringify(stBefore));

    // 模拟 blocking-check 失败时 saveRejected 的落盘（同一口径 nextRejected）。
    const issues = [
      "第 7 段角色「甲」的 key t=1.00s 蹲伏/藏身点 (0.00, -2.30) 落在家具「台子」的水平投影内部",
      "第 7 段角色「甲」t=0.00s→1.00s 水平位移 6.00m / 1.00s＝6.0 m/s（上限 3.5 m/s）——瞬移",
    ];
    const rejected = nextRejected(base.rejected, SEGMENT, "blocking-check", issues);
    await writeState(JOB, planRel, {
      ...base,
      rejected,
      rejectedAt: "2026-11-18T00:00:01.000Z",
      rejectedPhase: "blocking-check",
      rejectedSegment: SEGMENT,
      rejectedIssues: issues,
    });

    const after = await readState(JOB, planRel);
    check("① 计划文件里确实有 rejected[7]（phase=blocking-check）",
      after.ok && after.data?.rejected?.[SEGMENT]?.phase === "blocking-check",
      JSON.stringify(after.data?.rejected?.[SEGMENT] || null));
    check("① rejected 里带着具体条目（不是空数组）",
      Array.isArray(after.data?.rejected?.[SEGMENT]?.issues) && after.data.rejected[SEGMENT].issues.length === 2,
      JSON.stringify(after.data?.rejected?.[SEGMENT]?.issues || []));

    const stAfter = planReuseState({
      planDoc: after.data, segment: SEGMENT, segs: SEGS,
      rejectInfo: after.data?.rejected?.[SEGMENT] || null,
    });
    check("① 下一轮 planFresh=false（不复用同一条坏计划）", stAfter.planFresh === false, JSON.stringify(stAfter));
    check("① 下一步走定点重排（canScopedFix=true）", stAfter.canScopedFix === true, JSON.stringify(stAfter));
    check("① blocking-check 属于强制重建（不能只复查后沿用）", stAfter.forceRebuild === true, JSON.stringify(stAfter));

    // 合并口径：别的段的旧挡回记录不能被覆盖掉。
    const merged = nextRejected({ 6: { phase: "shot-legibility-reject", issues: ["旧"], at: "t0" } }, 7, "blocking-check", issues);
    check("① 按段合并：别的段的 rejected 保留", merged[6]?.phase === "shot-legibility-reject" && merged[7]?.phase === "blocking-check",
      JSON.stringify(merged));
  }

  hr("② camera-solve-reject 触发强制重建");
  {
    check("② camera-solve-reject 在强制重建白名单里", mustForceRebuild("camera-solve-reject") === true);
    check("② camera-solve（部分镜失败）也包含机位语义（复查会看 solveError）",
      mustForceRebuild("camera-solve") === false,
      "部分失败由 cameraBad 检查兜住，不靠 phase 白名单");
    const planDoc = makePlan();
    const st = planReuseState({
      planDoc, segment: SEGMENT, segs: SEGS,
      rejectInfo: { phase: "camera-solve-reject", issues: ["第 7 段所有镜头的机位都解不出"], at: "t1" },
    });
    check("② 计划不再 planFresh", st.planFresh === false, JSON.stringify(st));
    check("② 不复查、直接重写这一块（forceRebuild=true）", st.forceRebuild === true, JSON.stringify(st));
    // 反例：普通内容类挡回不在白名单，允许先复查（避免白重排）。
    check("② 普通挡回（shot-variety-reject）不强制重建", mustForceRebuild("shot-variety-reject") === false);
  }

  hr("③ 单镜 >15s 被确定性拆镜，总帧数守恒、内容字段保留");
  {
    const cameraDef = { pos: [0, -3, 1.6], lookAt: [0, 0, 1.2], lens: 35 };
    const shots = [
      {
        camera: "shot1", frames: MAX_SHOT_FRAMES, shotSize: "中景", subject: "甲",
        subjectAction: "站着", content: "她站在台边", move: "none", why: "刚好 15 秒", cameraDef,
      },
      {
        camera: "shot2", frames: 721, shotSize: "近景", subject: "乙",
        subjectAction: "伸手", content: "她抓住车把", move: "pushin", why: "长镜", cameraDef,
      },
      {
        camera: "shot3", frames: 24, shotSize: "特写", subject: "手",
        subjectAction: "握紧", content: "手部细节", move: "none", why: "短镜", cameraDef,
      },
    ];
    const total = shots.reduce((n, s) => n + s.frames, 0);
    const out = splitOverlongShots(shots);
    check("③ 拆分成功（ok=true）", out.ok === true, out.error || "");
    check("③ 每镜都不超过 360 帧（15s）", out.shots.every((s) => Number(s.frames) <= MAX_SHOT_FRAMES),
      JSON.stringify(out.shots.map((s) => s.frames)));
    check("③ 总帧数守恒", out.shots.reduce((n, s) => n + Number(s.frames), 0) === total,
      `${total} → ${out.shots.reduce((n, s) => n + Number(s.frames), 0)}`);
    check("③ 只有长镜被拆（360 帧与 24 帧的镜保持原样）",
      out.shots.length === 5 && out.shots[0].frames === MAX_SHOT_FRAMES && !out.shots[0].splitOf
      && out.shots[4].frames === 24 && !out.shots[4].splitOf,
      `共 ${out.shots.length} 镜`);
    const parts = out.shots.filter((s) => s.splitOf === 2);
    check("③ 721 帧拆成 3 段（每段 ≤360）", parts.length === 3 && parts.every((s) => s.splitParts === 3)
      && parts.map((s) => s.frames).join(",") === out.splits[0].parts.join(","),
      JSON.stringify(parts.map((s) => s.frames)));
    check("③ 内容字段原样保留（景别/主体/动作/content/move/why/机位）",
      parts.every((s) => s.shotSize === "近景" && s.subject === "乙" && s.subjectAction === "伸手"
        && s.content === "她抓住车把" && s.move === "pushin" && s.why === "长镜"
        && JSON.stringify(s.cameraDef) === JSON.stringify(cameraDef)),
      JSON.stringify(parts[0]));
    check("③ 切点按帧网格落在镜头边界上（拆分段首尾相接即原镜）",
      out.splits.length === 1 && out.splits[0].shot === 2 && out.splits[0].frames === 721,
      JSON.stringify(out.splits));
  }

  hr("④ 纯白关键帧：同机位重渲一次，仍白才记 bad");
  {
    // 判据本身
    check("④ 标准差 <2 判纯白", stillBlankVerdict({ stddev: 0.4, whiteRatio: 0.9 }).blank === true);
    check("④ 白像素 ≥98% 判纯白", stillBlankVerdict({ stddev: 6, whiteRatio: 1 }).blank === true);
    check("④ 正常图不判纯白", stillBlankVerdict({ stddev: 18, whiteRatio: 0.1 }).blank === false);
    check("④ 量不了（null）不拦", stillBlankVerdict(null).checked === false && stillBlankVerdict(null).blank === false);

    const shots = [{
      camera: "shot1", frames: 48, shotSize: "中景", subject: "甲",
      cameraDef: { pos: [0, -3, 1.6], lookAt: [0, 0, 1.2], lens: 35 },
    }];

    // 第一次渲出来纯白、同机位重渲后正常 → 只重渲一次，不记 bad。
    {
      let renderCalls = 0;
      let measureCalls = 0;
      const renderedArgs = [];
      const out = await renderStillsWithBlankCheck({
        shots,
        render: async (list) => {
          renderCalls += 1;
          renderedArgs.push(list);
          return list.map((s, i) => ({ shotIndex: i + 1, file: `still-${renderCalls}-${i}.png`, cameraDef: s.cameraDef }));
        },
        measure: async () => {
          measureCalls += 1;
          return measureCalls === 1 ? { stddev: 0.2, whiteRatio: 1 } : { stddev: 22, whiteRatio: 0.05 };
        },
      });
      check("④ 纯白 → 重渲一次（render 调 2 次）", renderCalls === 2 && out.retried === 1,
        `renderCalls=${renderCalls} retried=${out.retried}`);
      check("④ 重渲用的是同一机位（cameraDef 原样传回）",
        JSON.stringify(renderedArgs[1]?.[0]?.cameraDef) === JSON.stringify(shots[0].cameraDef),
        JSON.stringify(renderedArgs[1]?.[0]?.cameraDef || null));
      check("④ 重渲后正常 → 不记 bad", out.stills[0]?.blank === false && out.blank.length === 0,
        JSON.stringify(out.blank));
    }

    // 两次都纯白 → 仍白，记 bad（stills[0].blank=true + blank 清单）。
    {
      let renderCalls = 0;
      const out = await renderStillsWithBlankCheck({
        shots,
        render: async (list) => {
          renderCalls += 1;
          return list.map((s, i) => ({ shotIndex: i + 1, file: `white-${renderCalls}-${i}.png`, cameraDef: s.cameraDef }));
        },
        measure: async () => ({ stddev: 0.1, whiteRatio: 1 }),
      });
      check("④ 仍白 → 记 bad（blank=true，带灰度标准差/纯白比例）",
        out.stills[0]?.blank === true && out.blank.length === 1 && out.blank[0].stddev === 0.1,
        JSON.stringify(out.blank));
      check("④ 仍白只重渲一次（不无限重试）", renderCalls === 2 && out.retried === 1, `renderCalls=${renderCalls}`);
    }
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== previs 失败回路验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exit(1);
}).finally(() => {
  cleanup();
});
