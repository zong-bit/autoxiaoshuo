import assert from "node:assert";
import { normalizeCameraPlan } from "../server/lib/cameraPreview.js";

const layout = {
  characters: [{ name: "宗馨薇", x: 40, y: 60, rotation: 0 }],
  anchors: [{ name: "拆解台", x: 60, y: 40 }],
};

const cases = [];

// 1. 镜头时间全部重叠（都写成 0-10s）时不得丢弃镜头，应按比例重排为连续时间轴
cases.push(async () => {
  const plan = normalizeCameraPlan(
    {
      shots: [
        { camera: "A机", startSec: 0, endSec: 10, move: "推近", from: { target: "宗馨薇", azimuth: 0, height: 1.5, distance: 3 }, to: { target: "宗馨薇", azimuth: 0, height: 1.5, distance: 2 } },
        { camera: "B机", startSec: 0, endSec: 10, move: "固定", from: { target: "拆解台", azimuth: 90, height: 1.6, distance: 2.5 } },
        { camera: "C机", startSec: 0, endSec: 10, move: "环绕", from: { target: "宗馨薇", azimuth: 20, height: 1.5, distance: 4 }, to: { target: "宗馨薇", azimuth: 120, height: 1.5, distance: 4 } },
      ],
    },
    { duration: 12, layout },
  );
  assert.strictEqual(plan.shots.length, 3, "三个重叠镜头必须全部保留（禁止只剩一个镜头持续到头）");
  assert.strictEqual(plan.shots[0].startSec, 0);
  assert.strictEqual(plan.shots[plan.shots.length - 1].endSec, 12);
  for (let i = 1; i < plan.shots.length; i += 1) {
    assert.ok(
      plan.shots[i].startSec >= plan.shots[i - 1].endSec - 0.01,
      "重排后相邻镜头必须首尾相接不重叠",
    );
  }
  assert.strictEqual(plan.shots[1].from.target, "拆解台", "重排不得打乱镜头顺序");
});

// 2. 相机高度/距离下限：LLM 给出贴地值必须被夹回安全范围
cases.push(async () => {
  const plan = normalizeCameraPlan(
    {
      shots: [
        { startSec: 0, endSec: 5, from: { target: "宗馨薇", azimuth: 0, height: 0.2, distance: 0.6 }, to: { target: "宗馨薇", azimuth: 0, height: 0.05, distance: 0.5 } },
      ],
    },
    { duration: 5, layout },
  );
  assert.ok(plan.shots[0].from.height >= 0.5, `from.height 必须 ≥0.5，实际 ${plan.shots[0].from.height}`);
  assert.ok(plan.shots[0].to.height >= 0.5, `to.height 必须 ≥0.5，实际 ${plan.shots[0].to.height}`);
  assert.ok(plan.shots[0].from.distance >= 1.2, `from.distance 必须 ≥1.2，实际 ${plan.shots[0].from.distance}`);
  assert.ok(plan.shots[0].to.distance >= 1.2, `to.distance 必须 ≥1.2，实际 ${plan.shots[0].to.distance}`);
});

// 3. 缺 startSec/endSec 的镜头不再直接丢弃，参与等比重排
cases.push(async () => {
  const plan = normalizeCameraPlan(
    {
      shots: [
        { camera: "A机", startSec: 0, endSec: 4, from: { target: "宗馨薇" } },
        { camera: "B机", from: { target: "拆解台" } },
      ],
    },
    { duration: 8, layout },
  );
  assert.strictEqual(plan.shots.length, 2, "缺时间的镜头应参与重排而不是被丢弃");
  assert.ok(plan.shots[1].startSec >= plan.shots[0].endSec - 0.01);
});

// 4. 合法时间轴不受重排影响（严格按原时间）
cases.push(async () => {
  const plan = normalizeCameraPlan(
    {
      shots: [
        { startSec: 0, endSec: 3, from: { target: "宗馨薇" } },
        { startSec: 3, endSec: 6.5, from: { target: "拆解台" } },
        { startSec: 6.5, endSec: 10, from: { target: "宗馨薇" } },
      ],
    },
    { duration: 10, layout },
  );
  assert.strictEqual(plan.shots.length, 3);
  assert.strictEqual(plan.shots[0].endSec, 3);
  assert.strictEqual(plan.shots[2].startSec, 6.5);
  assert.strictEqual(plan.shots[2].endSec, 10);
});

// 5. 空输入兜底单镜头 + target 归一化（无效 target 回退到人物）
cases.push(async () => {
  const plan = normalizeCameraPlan({ shots: [] }, { duration: 7, layout });
  assert.strictEqual(plan.shots.length, 1);
  assert.strictEqual(plan.shots[0].startSec, 0);
  assert.strictEqual(plan.shots[0].endSec, 7);
  const plan2 = normalizeCameraPlan(
    { shots: [{ startSec: 0, endSec: 5, from: { target: "不存在的目标" } }] },
    { duration: 5, layout },
  );
  assert.strictEqual(plan2.shots[0].from.target, "宗馨薇", "无效 target 回退到第一个人物");
});

for (const [index, run] of cases.entries()) {
  await run();
  console.log(`camera-plan case ${index + 1} ok`);
}
console.log("test-camera-plan: all cases passed");
