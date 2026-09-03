// 把用户手绘图旋转到房间轴对齐，便于判断隔墙是横还是竖
import sharp from "sharp";

const SRC = "W:/data/generated/previz-fitted/user_sketch_big.png";
const OUT = "W:/data/generated/previz-fitted/rot_axis.png";

const img = sharp(SRC).rotate(45, { background: "#ffffff" }).resize({ width: 1600 });
await img.toFile(OUT);
console.log("saved", OUT);
