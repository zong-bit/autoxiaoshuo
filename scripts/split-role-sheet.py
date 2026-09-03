r"""角色表多视图切割: 列能量谷检测切 N 块, 每块裁到内容bbox, 输出编号预览。
用法: python split-role-sheet.py <角色表.png> <输出目录> [视图数=4]"""
import sys
import os
import numpy as np
from PIL import Image, ImageDraw, ImageFont

src = sys.argv[1]
outdir = sys.argv[2]
n_views = int(sys.argv[3]) if len(sys.argv) > 3 else 4

im = Image.open(src).convert("RGB")
W, H = im.size
a = np.asarray(im.convert("L"), dtype=np.float32)

gx = np.abs(np.diff(a, axis=1)).sum(0)
k = max(9, W // 320)
sm = np.convolve(gx, np.ones(k) / k, mode="same")
thr = sm.mean() * 0.35

segs = []
s = None
for i, v in enumerate(sm < thr):
    if v:
        if s is None:
            s = i
    else:
        if s is not None and i - s >= 20:
            segs.append([s, i])
        s = None
if s is not None and len(sm) - s >= 20:
    segs.append([s, len(sm)])

merged = []
for seg in segs:
    if merged and seg[0] - merged[-1][1] < 250:
        merged[-1][1] = seg[1]
    else:
        merged.append(seg)

core = [seg for seg in merged if W * 0.03 < (seg[0] + seg[1]) / 2 < W * 0.97]
if len(core) >= n_views - 1:
    core.sort(key=lambda seg: (seg[1] - seg[0]), reverse=True)
    core = core[: n_views - 1]
    cuts = sorted(int((seg[0] + seg[1]) / 2) for seg in core)
else:
    cuts = [int(W * (i + 1) / n_views) for i in range(n_views - 1)]

bounds = [0] + cuts + [W]
print(f"图 {W}x{H} 切点: {cuts}")

# 背景色 = 四角中位
c = np.asarray(im, dtype=np.float32)
corners = np.concatenate([c[:40, :40].reshape(-1, 3), c[:40, -40:].reshape(-1, 3), c[-40:, :40].reshape(-1, 3), c[-40:, -40:].reshape(-1, 3)])
bg = np.median(corners, axis=0)

os.makedirs(outdir, exist_ok=True)
blocks = []
for i in range(n_views):
    x0, x1 = bounds[i], bounds[i + 1]
    block = c[:, x0:x1]
    diff = np.abs(block - bg).max(axis=2)
    mask = diff > 28
    ys, xs = np.where(mask)
    if len(ys) < 500:
        by0, by1, bx0, bx1 = 0, block.shape[0], 0, block.shape[1]
    else:
        m = 25
        bx0 = max(0, xs.min() - m)
        bx1 = min(block.shape[1], xs.max() + m)
        by0 = max(0, ys.min() - m)
        by1 = min(block.shape[0], ys.max() + m)
    crop = im.crop((x0 + bx0, by0, x0 + bx1, by1))
    out = os.path.join(outdir, f"view_{i+1}.png")
    crop.save(out)
    blocks.append((i + 1, x0, x1, bx0, bx1, by0, by1))
    print(f"  view_{i+1}.png: 源列[{x0},{x1}) 内容bbox列[{bx0},{bx1}) 行[{by0},{by1}) 尺寸{crop.size}")

# 预览: 原图 + 切割红线 + 每块编号
pv = im.copy()
dr = ImageDraw.Draw(pv)
try:
    font = ImageFont.truetype("arial.ttf", 72)
except Exception:
    font = ImageFont.load_default()
for i in range(1, n_views):
    dr.line([(cuts[i-1], 0), (cuts[i-1], H)], fill=(255, 40, 40), width=6)
for b in blocks:
    num, x0, x1, bx0, bx1, by0, by1 = b
    dr.rectangle([x0 + bx0, by0, x0 + bx1, by1], outline=(255, 220, 0), width=5)
    dr.text((x0 + bx0 + 20, by0 + 10), str(num), fill=(255, 60, 60), font=font)
pv.save(os.path.join(outdir, "preview.png"))
print(f"预览: {os.path.join(outdir, 'preview.png')}")
