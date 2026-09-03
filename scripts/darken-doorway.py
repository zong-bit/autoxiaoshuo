r"""外间输入图: 原图门洞区域填充成黑暗通道(纯像素操作, 无AI编辑, 不改变其他像素).
TRELLIS 会把黑暗开口自建模成贯通门洞(v4已验证), 其余内容保持原图透视不倾斜.
"""
import numpy as np
from PIL import Image, ImageFilter

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"

src = Image.open(SRC).convert("RGB")
mask = np.array(Image.open(BASE + r"\poly_crop_mask.png").convert("L")) > 127
print(f"src {src.size}, mask {mask.shape}")

# 门洞多边形bbox
ys, xs = np.where(mask)
x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
print(f"doorway bbox: x[{x0},{x1}] y[{y0},{y1}]")

img = np.array(src).astype(np.float32)
h, w = mask.shape

# 生成"黑暗通道"填充: 以洞中心为焦点的径向变暗(中心最深), 加轻微噪声模拟通道内部
cy, cx = (y0 + y1) / 2, (x0 + x1) / 2
yy, xx = np.mgrid[0:h, 0:w]
dist = np.sqrt(((xx - cx) / (x1 - x0)) ** 2 + ((yy - cy) / (y1 - y0)) ** 2)
dark = np.clip(1.0 - dist * 0.9, 0.15, 1.0)  # 中心0.15 亮, 边缘1.0
rng = np.random.default_rng(42)
noise = rng.normal(0, 2.0, (h, w, 1))

fill = img * dark[..., None] * 0.10 + 4  # 压到接近全黑, 内容轮廓不可辨, 仅留径向深度渐变
fill = np.clip(fill + noise, 0, 255)

m3 = mask[..., None]
out = img * (1 - m3) + fill * m3
# 边界羽化: 掩码边缘略作平滑过渡
mask_img = Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2))
msoft = (np.array(mask_img).astype(np.float32) / 255.0)[..., None]
out = img * (1 - msoft) + out * msoft

Image.fromarray(out.astype(np.uint8)).save(BASE + r"\poly_outer_darkdoor.png")
print(f"saved poly_outer_darkdoor.png")
