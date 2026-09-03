"""生成外间输入图: (a) 门右缘硬裁剪 poly_outer.png  (b) 全图挖空开口 poly_outer_matte.png

(a) 硬裁剪: 门结构右缘(x=588, Florence种子框右缘) → 画面右端, 全高 — 之前已验证可行的方案
(b) 挖空: 全图保留(含卷帘板/门框/前厅), 开口多边形区域透明 — 开口位置直接编码进输入,
    配合 fill_holes=false 期望模型自然留出门洞(一步到位实验变体)
"""
import numpy as np
from PIL import Image

SRC = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
OUT = r"W:\data\uploads\worldmirror_scene"
DOOR_RIGHT = 588  # Florence种子框右缘 = 门结构右边缘

im = Image.open(SRC).convert("RGB")
W, H = im.size

outer = im.crop((DOOR_RIGHT, 0, W, H))
outer.save(OUT + r"\poly_outer.png")
print(f"poly_outer.png: ({DOOR_RIGHT},0)-({W},{H}) 尺寸{outer.size}")

rgba = Image.open(OUT + r"\poly_crop_rgba.png").convert("RGBA")
a = np.asarray(rgba)[:, :, 3]
arr = np.dstack([np.asarray(im), 255 - a])
Image.fromarray(arr).save(OUT + r"\poly_outer_matte.png")
hole = (255 - a) < 128
ys, xs = np.where(hole)
print(f"poly_outer_matte.png: 透明开口区 {hole.mean():.1%} bbox[{xs.min()},{ys.min()},{xs.max()},{ys.max()}]")
