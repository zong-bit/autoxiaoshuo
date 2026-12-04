// 一次性诊断（2026-11-08）：确认从程序里能不能起缩小脚本。
// 背景：出片送料时参考图超预算会调用 tools/shrink_image.py 生成缩小副本；
// 实测缩小目录里只有我手工跑的那一份，说明程序里那次调用没成功（怀疑子进程起不来）。
import { spawn } from "node:child_process";
const base = "E:/autoxiaoshuo/v2/";
function run(args) {
  return new Promise((res) => {
    const c = spawn("python", args, { cwd: base + "tools" });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    c.on("error", (e) => res({ event: "error", msg: String(e) }));
    c.on("close", (code) => res({ code, out: out.trim().slice(0, 200), err: err.trim().slice(0, 300) }));
  });
}
console.log(JSON.stringify(await run(["--version"])));
console.log(JSON.stringify(await run(["shrink_image.py", "--input", base + "tmp/shrink/宗馨薇-骨架义体.jpg", "--outdir", base + "tmp/shrink", "--max-bytes", "150000", "--max-side", "900"])));
