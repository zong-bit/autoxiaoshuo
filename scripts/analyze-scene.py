import sys
import numpy as np
from PIL import Image, ImageDraw

IMG = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
OUT = r"W:\data\uploads\worldmirror_scene\scene_analysis.png"

im = Image.open(IMG).convert("L")
W, H = im.size
a = np.asarray(im, dtype=np.float32) / 255.0
print(f"image {W}x{H}")

# ---- 门洞: 大块暗区 (亮度 < 0.22) ----
dark = a < 0.22
# 行/列密度
rowd = dark.mean(1)
cold = dark.mean(0)

# 连通暗区: 从行密度找暗带
def bands(dens, thr, minlen):
    out = []
    s = None
    for i, v in enumerate(dens):
        if v > thr and s is None:
            s = i
        elif v <= thr and s is not None:
            if i - s >= minlen:
                out.append((s, i))
            s = None
    if s is not None and len(dens) - s >= minlen:
        out.append((s, len(dens)))
    return out

# 卷帘门: 横向条纹 -> 垂直梯度能量强的行带
gy = np.abs(np.diff(a, axis=0))
gyrow = gy.mean(1)
# 平滑
k = 9
sm = np.convolve(gyrow, np.ones(k) / k, mode="same")
# 条纹带特征: 高梯度 + 高频震荡(行与行之间梯度正负交替) -> 用局部方差
loc_var = np.array([gyrow[max(0, i - 12):i + 12].var() for i in range(len(gyrow))])
stripe_score = sm * np.sqrt(loc_var + 1e-9)

# 找条纹最强带
order = np.argsort(stripe_score)[::-1]
top_bands = []
for i in order[:400]:
    if stripe_score[i] < stripe_score.max() * 0.35:
        break
    if not top_bands or all(abs(i - b) > 25 for b in top_bands):
        top_bands.append(int(i))
top_bands.sort()

vis = Image.open(IMG).convert("RGB").resize((W // 2, H // 2))
dr = ImageDraw.Draw(vis)
sc = 0.5
if top_bands:
    y0, y1 = min(top_bands), max(top_bands)
    dr.rectangle([0, y0 * sc, W * sc, y1 * sc], outline=(0, 255, 255), width=4)
    print(f"卷帘门条纹带 y≈{y0}~{y1} (占高度 {y0/H:.0%}~{y1/H:.0%})  峰值行: {top_bands[:12]}")

# 暗区行带
dbands = bands(rowd, 0.30, H // 20)
for y0, y1 in dbands:
    seg = dark[y0:y1]
    cb = bands(seg.mean(0), 0.35, W // 25)
    for x0, x1 in cb:
        dr.rectangle([x0 * sc, y0 * sc, x1 * sc, y1 * sc], outline=(255, 60, 60), width=4)
        print(f"暗矩形(门洞候选) x={x0}~{x1} y={y0}~{y1}  [{x0/W:.0%}~{x1/W:.0%}]x[{y0/H:.0%}~{y1/H:.0%}]  均值亮度{a[y0:y1, x0:x1].mean():.2f}")

vis.save(OUT)
print("saved", OUT)
# 列亮度剖面输出
print("\n按行亮度(每8%高度):", [f"{a[int(H*i):int(H*i)+H//50].mean():.2f}" for i in np.arange(0, 1, 0.08)])
