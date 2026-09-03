import numpy as np
from PIL import Image

IMG = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
im = Image.open(IMG).convert("L")
W, H = im.size
a = np.asarray(im, dtype=np.float32) / 255.0

# 门区域限制在左半上部
x0, x1 = 0, int(W * 0.55)
y0, y1 = 0, int(H * 0.65)
reg = a[y0:y1, x0:x1]
rh, rw = reg.shape

# 垂直边缘(列方向梯度) -> 找门框左右竖线
gx = np.abs(np.diff(reg, axis=1)).mean(0)
# 平滑后找显著峰
k = 5
gxs = np.convolve(gx, np.ones(k) / k, mode="same")
vpk = []
for i in range(8, rw - 8):
    if gxs[i] > np.percentile(gxs, 92) and gxs[i] == gxs[max(0, i - 8):i + 9].max():
        if not vpk or i - vpk[-1] > 15:
            vpk.append(i)
print("门框竖线候选(x像素, 全图坐标):", [(p + x0, f"{(p + x0) / W:.0%}") for p in vpk[:12]])

# 水平边缘(行方向梯度) -> 找卷帘板底边
gy = np.abs(np.diff(reg, axis=0)).mean(1)
gys = np.convolve(gy, np.ones(7) / 7, mode="same")
hpk = []
for i in range(8, rh - 8):
    if gys[i] > np.percentile(gys, 92) and gys[i] == gys[max(0, i - 8):i + 9].max():
        if not hpk or i - hpk[-1] > 12:
            hpk.append(i)
print("水平线候选(y像素, 全图坐标):", [(p + y0, f"{(p + y0) / H:.0%}") for p in hpk[:15]])

# 左半边的行亮度: 卷帘板(暗+条纹) vs 门洞开口(更暗/雾)
print("\n左40%区域的行亮度剖面:")
for yy in range(0, int(H * 0.65), int(H * 0.65) // 13):
    row = a[yy:yy + 4, : int(W * 0.40)]
    print(f"  y={yy}({yy / H:.0%}): 亮度{row.mean():.3f}")
