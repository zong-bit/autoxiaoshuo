import numpy as np
from PIL import Image

IMG = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
im = Image.open(IMG).convert("L")
W, H = im.size
a = np.asarray(im, dtype=np.float32) / 255.0

# 24列 x 14行 亮度网格
gx, gy = 24, 14
print("亮度网格 (0=黑 9=白), 行=y 从上到下, 列=x 从左到右:")
print("     " + "".join(f"{int(c*100/W):>4}" for c in range(gx)))
for r in range(gy):
    row = []
    for c in range(gx):
        block = a[r*H//gy:(r+1)*H//gy, c*W//gx:(c+1)*W//gx]
        row.append(int(round(block.mean() * 9)))
    print(f"y{int(r*100/gy):>3}% " + "".join(f"{v:>4}" for v in row))

# 垂直条纹周期性 (卷帘门特征): 每列的行梯度能量
gye = np.abs(np.diff(a, axis=0)).mean(1)
# 自相关找周期
g = gye - gye.mean()
ac = np.correlate(g, g, mode="full")[len(g)-1:]
ac /= ac[0] if ac[0] else 1
peaks = [(i, round(float(ac[i]), 2)) for i in range(8, 120) if ac[i] == max(ac[max(1,i-6):i+6]) and ac[i] > 0.15]
print("\n行方向自相关峰(卷帘门板距候选):", peaks[:8])

# 每个区域的横向边缘密度 (卷帘门 -> 垂直边缘少, 横向边缘多)
gxr = np.abs(np.diff(a, axis=1)).mean(0)
print(f"\n图像总亮度: {a.mean():.2f}, 上1/3: {a[:H//3].mean():.2f}, 中1/3: {a[H//3:2*H//3].mean():.2f}, 下1/3: {a[2*H//3:].mean():.2f}")
print(f"左1/3: {a[:, :W//3].mean():.2f}, 中1/3: {a[:, W//3:2*W//3].mean():.2f}, 右1/3: {a[:, 2*W//3:].mean():.2f}")
