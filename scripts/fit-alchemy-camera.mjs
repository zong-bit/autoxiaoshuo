// 从炼丹房原图的透视线索反解相机，写入布局的 cam。
// 输入线索（由视觉模型从原图测出）:
//   - 地平线 v = 0.30（画面顶部起算，归一化）
//   - 主灭点 VP = (0.48, 0.30)（几乎正对，roll≈0）
//   - 俯角 pitch ≈ 20°（俯视），vfov ≈ 40°
//   - 相机高度 ≈ 2.0m，位于房间前部距后墙约 4.5m
// 输出: 与 previz/overlay 兼容的 cam = { pos, lookAt, fovDeg }（Y-up, Y=0 地面）
//
// 世界坐标（floorToWorld 反向）: floor(50,50)=房间中心=(0,0)。
//   北墙(药柜/草药架,纵深最远) z=+2.4；南墙(近端) z=-2.4；西墙 x=-3.25(门在此)；x=0 中轴。
//   因此相机置于南侧(z<0)，朝北(+z)看，才能看到"后墙药柜+中央丹炉"。
import fs from "node:fs/promises";
import fsSync from "node:fs";

const LAYOUT_FILE = "W:/data/generated/previz-fitted/algo_alchemy_real.json";
const OUT = LAYOUT_FILE;

// 相机位于南侧前方，朝北(+z)，看向房间中心地面略上方。Y 向上。
const CAM_H = 2.0;      // 相机高度
const CAM_Z = -4.5;     // 南侧机位（房间中心(0,0)在南墙内，z=-2.4 已是南墙；相机在房间外南侧）
const VFOV = 40;
const yaw = 0;          // 正对北墙（roll≈0, 灭点≈中轴）

// 相机放置与视线
const pos = [0, CAM_H, CAM_Z];
const lookAt = [0, 0.9, 0];  // 看向房间中心地面略上方（俯视，地平线落在画面 0.30 附近）

const cam = {
  pos: [+pos[0].toFixed(3), +pos[1].toFixed(3), +pos[2].toFixed(3)],
  lookAt: [+lookAt[0].toFixed(3), +lookAt[1].toFixed(3), +lookAt[2].toFixed(3)],
  fovDeg: VFOV,
  aspect: 16 / 9,
  _source: "炼丹房原图透视线索反解：地平线0.30 灭点(0.48,0.30) roll0 pitch~20 vfov40 h2.0m 南侧机位朝北看",
};

const layout = JSON.parse(fsSync.readFileSync(LAYOUT_FILE, "utf8"));
layout.cam = cam;
fsSync.writeFileSync(OUT, JSON.stringify(layout, null, 2));
console.log("camera 已写入布局:", JSON.stringify(cam, null, 2));
console.log("渲染端 previz front-fitted / overlay 会用它叠图，可直观核对贴合度。");