# 上传前按需缩小图片（2026-11-08 加，同日改）。
# 为什么需要：渲染机器单次请求体上限约 1,048,576 字节，而参考图原图 370 万–440 万字节，
# 出片送料时整张原图上传会被整单拒收（HTTP 413）。本脚本只在**文件超预算**时被调用，
# 输出一份缩小副本到 tmp/shrink/，**不改动磁盘上的参考图原件**。
# 2026-11-08 改：门槛从 900000 降到 150000、边长上限压到 900，并加压缩率档位。
# 原因：一次出片要带多张参考图，整包体积才是被拒的对象——单张压到 58 万仍会把整包顶破上限。
import argparse, json, os
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument("--input", required=True)
ap.add_argument("--outdir", required=True)
ap.add_argument("--max-bytes", type=int, default=150000)
ap.add_argument("--max-side", type=int, default=900)
a = ap.parse_args()

# 调用方传的值也封顶（防止调用方沿用旧门槛）。
a.max_bytes = min(a.max_bytes, 150000)
a.max_side = min(a.max_side, 900)

os.makedirs(a.outdir, exist_ok=True)
im = Image.open(a.input)
im.load()
stem = os.path.splitext(os.path.basename(a.input))[0]

formats = [("JPEG", ".jpg"), ("PNG", ".png")]
sides = [None, a.max_side, int(a.max_side * 0.75), int(a.max_side * 0.55), 700, 550, 450]
quals = [90, 80, 70, 60, 50]

best = None
for fmt, ext in formats:
    for side in sides:
        img = im
        if side:
            w, h = im.size
            if max(w, h) > side:
                r = side / max(w, h)
                img = im.resize((max(1, int(w * r)), max(1, int(h * r))), Image.LANCZOS)
        if fmt == "JPEG" and img.mode != "RGB":
            img = img.convert("RGB")
        for q in (quals if fmt == "JPEG" else [None]):
            out = os.path.join(a.outdir, stem + ext)
            try:
                if q is None:
                    img.save(out, format=fmt, optimize=True)
                else:
                    img.save(out, format=fmt, optimize=True, quality=q)
            except Exception:
                continue
            size = os.path.getsize(out)
            if best is None or size < best[1]:
                best = (out, size)
            if size <= a.max_bytes:
                print(json.dumps({"file": out, "bytes": size}))
                raise SystemExit(0)

if best:
    print(json.dumps({"file": best[0], "bytes": best[1]}))
else:
    print(json.dumps({"file": "", "bytes": 0}))
