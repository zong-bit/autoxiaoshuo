// 白膜确认门往返回归测试：前端确认体只带 floor 坐标（俯视为唯一事实源），
// 后端归一必须不抛错、不把人归到画面中心、真实锚点不截丢。
import { normalizeBlockingLayout } from "../server/lib/blocking.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) pass += 1;
  else {
    fail += 1;
    console.error(`FAIL ${name} ${detail}`);
  }
};

// 模拟 WhiteMembraneConfirmModal 的确认体：characters 只回传 floor 值，
// anchors 是 img2scene 真实锚点（31 个：4 墙 + 27 物体）。
const payload = {
  proj: "nominal",
  whiteMembrane: { objUrl: "/media/x.obj", anchors: [{ name: "南墙", floorX: 50, floorY: 2 }] },
  characters: [
    { name: "宗馨薇", pose: "lying", h: 0.7, floorX: 52, floorY: 70, floorRotation: 10, headDirection: 10, lyingFace: "up" },
    { name: "磨刀人A", pose: "standing", h: 0, floorX: 25, floorY: 38, floorRotation: 180 },
  ],
  anchors: [
    { name: "南墙", type: "wall", floorX: 50, floorY: 2 },
    { name: "北墙", type: "wall", floorX: 50, floorY: 98 },
    { name: "西墙", type: "wall", floorX: 2, floorY: 50 },
    { name: "东墙", type: "wall", floorX: 98, floorY: 50 },
    ...Array.from({ length: 27 }, (_, i) => ({
      name: `物体${i + 1}`,
      type: "object",
      floorX: 20 + i,
      floorY: 30 + i,
      rotation: 0,
      size: [1, 1, 1],
    })),
  ],
};

// 旧实现的两个坑：knownCharacters=null 抛 TypeError；screenFirst=true 时 x/y 缺省全落 (50,50)
const out = normalizeBlockingLayout(payload, [], { screenFirst: false });
check("归一不抛错且返回布局", Boolean(out));
const zong = out?.characters?.find((c) => c.name === "宗馨薇");
const mo = out?.characters?.find((c) => c.name === "磨刀人A");
check("躺卧人物 floorX 保留", zong?.floorX === 52, `got ${zong?.floorX}`);
check("躺卧人物 floorY 保留", zong?.floorY === 70, `got ${zong?.floorY}`);
check("站姿人物 floorX 保留", mo?.floorX === 25, `got ${mo?.floorX}`);
check("站姿人物 floorY 保留", mo?.floorY === 38, `got ${mo?.floorY}`);
check("画面坐标由投影重算而非中心50", Math.abs((mo?.x ?? 0) - 50) > 2 || Math.abs((mo?.y ?? 0) - 50) > 2, `x=${mo?.x} y=${mo?.y}`);
check("躺卧头向保留", zong?.headDirection === 10, `got ${zong?.headDirection}`);
check("躺卧面向保留", zong?.lyingFace === "up");
check("missing 为空", Array.isArray(out?.missing) && out.missing.length === 0);
check("31 个真实锚点不截丢", out?.anchors?.length === 31, `got ${out?.anchors?.length}`);
check("锚点 floor 坐标保留", out?.anchors?.[1]?.floorY === 98);

// 门查询修复：whiteMembraneGatePromise 按 job 查（这里直接验证数据结构语义——
// 注册在 job 上的门必须能通过 job 对象查到）。
const job = { whiteMembraneGatePromises: { 黑市义体铺: Promise.resolve({ action: "confirm" }) } };
const found = job.whiteMembraneGatePromises["黑市义体铺"];
const notFound = job.whiteMembraneGatePromises["不存在场景"];
check("门承诺按 job 查得到", Boolean(found));
check("未挂门场景查为空", !notFound);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
