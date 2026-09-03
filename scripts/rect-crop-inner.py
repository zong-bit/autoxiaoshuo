r"""内间种子图修正 v2: 膨胀掩码平滑缺口 -> 最大内接矩形 -> 从源图裁RGB.
多边形裁剪的暗色不规则边缘让 Qwen-Edit 误认门框; 矩形种子是正常照片无此线索.
"""
import numpy as np
from PIL import Image
import cv2

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"

mask_full = np.array(Image.open(BASE + r"\poly_crop_mask.png").convert("L")) > 127
src = Image.open(SRC).convert("RGB")
print(f"mask {mask_full.shape}, 源图 {src.size}")

# 膨胀25px平滑缺口
dil = cv2.dilate(mask_full.astype(np.uint8), np.ones((25, 25), np.uint8)) > 0

h, w = dil.shape
heights = np.zeros(w, dtype=int)
best = (0, 0, 0, 0, 0)
for r in range(h):
    for c in range(w):
        heights[c] = heights[c] + 1 if dil[r, c] else 0
    stack = []
    for c in range(w + 1):
        cur = heights[c] if c < w else 0
        start = c
        while stack and stack[-1][1] >= cur:
            s, hh = stack.pop()
            area = hh * (c - s)
            if area > best[0]:
                best = (area, s, c - 1, r - hh + 1, r)
            start = s
        stack.append((start, cur))
area, x0, x1, y0, y1 = best
print(f"内接矩形(膨胀后): x[{x0},{x1}] y[{y0},{y1}] = {x1-x0+1}x{y1-y0+1}px")
print(f"原mask覆盖率 {mask_full[y0:y1+1, x0:x1+1].mean():.0%}")

rect = src.crop((x0, y0, x1 + 1, y1 + 1))
rect.save(BASE + r"\poly_crop_rect.png")
print(f"saved poly_crop_rect.png {rect.size}, 宽高比 {rect.size[0]/rect.size[1]:.2f}")
