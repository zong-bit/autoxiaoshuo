// 给炼丹房布局注入人物（炼丹师+学徒），并设置朝向。
// 朝向：俯视罗盘角，0=朝房间深处（北/-Z）。炼丹师站丹炉北侧朝南操作→朝北看丹炉；
// 这里简化：两人都面向自己对应的台面。世界坐标 z=5-(fy/10)，x=(fx/10)-5。
import fs from "node:fs";

const F = "W:/data/generated/previz-fitted/algo_alchemy_real.json";
const l = JSON.parse(fs.readFileSync(F, "utf8"));
l.characters = [
  { name: "炼丹师", pose: "standing", floorX: 44, floorY: 60, headDirection: 0, h: 0 },
  { name: "学徒", pose: "standing", floorX: 56, floorY: 62, headDirection: 0, h: 0 },
];
fs.writeFileSync(F, JSON.stringify(l, null, 2));
console.log("已注入人物:", l.characters.map((c) => c.name).join("、"));