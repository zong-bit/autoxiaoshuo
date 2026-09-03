import numpy as np
from PIL import Image, ImageDraw

IMG = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
OUT = r"W:\data\uploads\worldmirror_scene\door_annotated.png"

im = Image.open(IMG).convert("RGB")
W, H = im.size

# 左上大区域（含门洞周边墙面）
x0, y0, x1, y1 = 0, 0, int(W * 0.52), int(H * 0.62)
crop = im.crop((x0, y0, x1, y1))
dr = ImageDraw.Draw(crop)

vcands = [0.13, 0.18, 0.35, 0.36, 0.38, 0.40, 0.42, 0.43, 0.45]
hcands = [0.05, 0.09, 0.23, 0.50, 0.57, 0.58]
for v in vcands:
    px = int(W * v) - x0
    dr.line([(px, 0), (px, crop.size[1])], fill=(255, 230, 0), width=2)
    dr.text((px + 3, 8), f"x={v:.0%}", fill=(255, 230, 0))
for v in hcands:
    py = int(H * v) - y0
    dr.line([(0, py), (crop.size[0], py)], fill=(0, 255, 128), width=2)
    dr.text((5, py + 3), f"y={v:.0%}", fill=(0, 255, 128))

crop = crop.resize((crop.size[0] * 2, crop.size[1] * 2), Image.LANCZOS)
crop.save(OUT)
print("saved", OUT, "size", crop.size)
