// 「镜头设计」（lib/previsShotlist.js + previs:shots 的 shotlist 分支）验证。
//   · shotlist 形状校验：缺字段 / 坏景别 / 帧数不在 17g+5 网格 / 写坐标 → 如实拒绝；
//   · 提示词里的 JSON 示例必须能被 JSON.parse；
//   · 有 shotlist → previs:shots 走"只解机位"分支（纯函数 shotlistRunPlan，不发 LLM）；
//   · 没有 shotlist → 旧口径（兼容）。
// 用 _fixture.mjs 隔离（临时 data 目录；真实 v2/data 零残留），PASS/FAIL 逐条打印，失败非 0。
import fs from "node:fs";
import path from "node:path";
import { assertIsolated, cleanup, makeFixtureJob } from "./_fixture.mjs";
import {
  validateShotlist, readShotlist, shotlistSignature, onFrameGrid, shotlistRel, PREVIS_SHOTLIST_AGENT,
} from "../lib/previsShotlist.js";
import { shotlistRunPlan } from "../lib/previsShots.js";
import { writeState } from "../lib/state.js";
import { PROMPTS_DIR } from "../lib/paths.js";

assertIsolated();

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}${detail ? `｜${detail}` : ""}`); }
  else { fail += 1; console.error(`FAIL  ${name}${detail ? `｜${detail}` : ""}`); process.exitCode = 1; }
};

const shot = (over = {}) => ({
  no: 1, frames: 73, shotSize: "中景", subject: "宗馨薇",
  subjectAction: "从台沿坐起", content: "画面里同时看见她和身后的台子",
  cutAt: "她抬头的那一刻", move: "none", why: "交代她与台子的关系",
  ...over,
});

// ① 合法 shotlist：照收
{
  const v = validateShotlist({ shots: [shot(), shot({ no: 2, frames: 39, shotSize: "近景", move: "pushin", amount: 0.2 })] }, { seg: 1, durationSeconds: 5 });
  ok("① 合法 shotlist 被接受", v.ok && v.shotlist.shots.length === 2, v.problems.join("；"));
  ok("① pushin 自动补 amount、固定机位不带 amount",
    v.ok && v.shotlist.shots[1].amount === 0.2 && v.shotlist.shots[0].amount === undefined,
    JSON.stringify(v.ok ? v.shotlist.shots.map((s) => s.amount) : null));
}

// ② 缺字段 / 坏景别 / 坏帧数 / 坏运镜 / 写坐标 / 镜号不连续 → 如实拒绝
{
  const cases = [
    ["缺 cutAt", { shots: [shot({ cutAt: "" })] }, /cutAt/],
    ["缺 content", { shots: [{ ...shot(), content: undefined }] }, /content/],
    ["坏景别（广角）", { shots: [shot({ shotSize: "广角" })] }, /shotSize/],
    ["帧数不在网格（50）", { shots: [shot({ frames: 50 })] }, /17g\+5/],
    ["单镜超过 15 秒（362）", { shots: [shot({ frames: 362 })] }, /17g\+5|15 秒/],
    ["坏运镜（zoom）", { shots: [shot({ move: "zoom" })] }, /move/],
    ["写了坐标", { shots: [{ ...shot(), pos: [0, -2, 1.5] }] }, /坐标/],
    ["镜号不连续", { shots: [shot({ no: 2 })] }, /no/],
    ["shots 不是数组", { shots: {} }, /shots/],
  ];
  for (const [name, raw, re] of cases) {
    const v = validateShotlist(raw, { seg: 1 });
    ok(`② ${name} → 拒绝`, v.ok === false && v.problems.some((p) => re.test(p)), (v.problems || []).join("；"));
  }
}

// ③ 帧网格口径：17g+5（22/39/56/73…）合格；21/50/361 不合格
{
  ok("③ 17g+5 网格判定（22/39/56/73/90 合格；21/50/361 不合格）",
    [22, 39, 56, 73, 90].every((f) => onFrameGrid(f))
    && [21, 50, 361].every((f) => !onFrameGrid(f)),
    "onFrameGrid 与提示词同一口径");
}

// ④ 总帧数偏差只记 warning，不拒收（分镜该给几镜是内容判断）
{
  const v = validateShotlist({ shots: [shot({ frames: 39 })] }, { seg: 1, durationSeconds: 10, targetFrames: 238 });
  ok("④ 总帧数偏差只记 warning（不拒收）", v.ok && v.warnings.length > 0, v.warnings.join("；"));
}

// ⑤ 提示词里的 JSON 示例可被 JSON.parse，并且能过形状校验
{
  const promptFile = path.join(PROMPTS_DIR, "agents", "previs.shotlist.txt");
  const text = fs.readFileSync(promptFile, "utf8");
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1].trim());
  ok("⑤ 提示词里有 JSON 示例", blocks.length === 1, `blocks=${blocks.length}`);
  let parsed = null;
  try { parsed = JSON.parse(blocks[0]); } catch (error) { /* 下面如实判 */ }
  ok("⑤ 提示词 JSON 示例可被 JSON.parse", Boolean(parsed), parsed ? "" : "解析失败");
  const v = parsed ? validateShotlist(parsed, { seg: 1, durationSeconds: 8, targetFrames: 167 }) : { ok: false, problems: ["没有示例"] };
  ok("⑤ 提示词示例本身是合法的 shotlist", v.ok, (v.problems || []).join("；"));
  ok("⑤ 提示词明确禁止坐标", /不许写|禁止任何坐标/.test(text) && !/"pos"\s*:/.test(text), "示例里不出现 pos");
}

// ⑥ 读端：文件不在 / 在但形状坏 / 在且合法（fixture 隔离）
{
  const jobId = makeFixtureJob("_verify_shotlist");
  const missing = await readShotlist(jobId, 1);
  ok("⑥ 没有 shotlist.json → exists:false、ok:false", missing.ok === false && missing.exists === false, missing.error || "");

  await writeState(jobId, shotlistRel(1), { seg: 1, scene: "停尸间", shots: [shot({ shotSize: "广角" })] });
  const bad = await readShotlist(jobId, 1);
  ok("⑥ 形状不合法的 shotlist → exists:true、ok:false（如实拒绝）",
    bad.ok === false && bad.exists === true && bad.problems.length > 0, (bad.problems || []).join("；"));

  await writeState(jobId, shotlistRel(1), { seg: 1, scene: "停尸间", shots: [shot(), shot({ no: 2, frames: 39, shotSize: "近景" })] });
  const good = await readShotlist(jobId, 1);
  ok("⑥ 合法 shotlist 被读出（seg/scene/shots 齐全）",
    good.ok && good.shotlist.seg === 1 && good.shotlist.scene === "停尸间" && good.shotlist.shots.length === 2,
    good.error || "");

  const otherSeg = await readShotlist(jobId, 2);
  ok("⑥ 第 2 段没有 shotlist → 不拿第 1 段的冒充", otherSeg.ok === false && otherSeg.exists === false);

  const changed = shotlistSignature({ shots: [shot({ content: "换一句画面内容" })] });
  const before = shotlistSignature({ shots: [shot()] });
  ok("⑥ shotlist 内容变了 → 指纹变（计划/机位会重解）", changed !== before, `${before.slice(0, 8)} → ${changed.slice(0, 8)}`);
}

// ⑦ 分支判定（纯函数，不发 LLM）：有 shotlist → 只解机位；没有 → 旧口径
{
  const withList = shotlistRunPlan({ ok: true, exists: true, shotlist: { seg: 1, shots: [shot()] } });
  ok("⑦ 有 shotlist → 走 shotlist 分支（只解机位）",
    withList.mode === "shotlist" && withList.generateShotContent === false
    && withList.parallelProposals === false && withList.review === false && withList.pickByReview === false
    && withList.solveCameras === true && withList.verifyFrames === true,
    JSON.stringify(withList));

  const absent = shotlistRunPlan({ ok: false, exists: false });
  ok("⑦ 没有 shotlist → 旧口径（分镜师生成内容/三套/评审），机位仍由程序解",
    absent.mode === "legacy" && absent.reason === "shotlist-absent" && absent.generateShotContent === true
    && absent.parallelProposals === true && absent.review === true && absent.pickByReview === true
    && absent.solveCameras === true,
    JSON.stringify(absent));

  const invalid = shotlistRunPlan({ ok: false, exists: true, problems: ["坏景别"] });
  ok("⑦ shotlist 形状不合法 → 退回旧口径并标明原因", invalid.mode === "legacy" && invalid.reason === "shotlist-invalid", JSON.stringify(invalid));

  ok("⑦ 镜头设计的 agent id 是 previs:shotlist", PREVIS_SHOTLIST_AGENT === "previs:shotlist");
}

cleanup();
console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
