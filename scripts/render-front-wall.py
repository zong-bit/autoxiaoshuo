r"""前墙正视图渲染: 直接看z≈zmin处的墙长什么样, 门洞在哪."""
import numpy as np
from PIL import Image, ImageDraw

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = BASE + r"\poly_outer_room_fixcut.obj"

v_list, f_list = [], []
with open(SRC, "r", encoding="utf-8") as fh:
    for line in fh:
        p = line.split()
        if not p: continue
        if p[0] == "v": v_list.append([float(p[1]), float(p[2]), float(p[3])])
        elif p[0] == "f":
            idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
            for i in range(1, len(idx) - 1): f_list.append([idx[0], idx[i], idx[i + 1]])

v = np.array(v_list)
f = np.array(f_list)
tri = v[f]
centers = tri.mean(1)
zmin = v[:, 2].min()

# 前墙: z在zmin附近0.8m内的所有三角形
front = np.abs(centers[:, 2] - zmin) < 0.8
print(f"前墙三角形: {front.sum()} / {len(f)}")

# 正视图: x横轴, y纵轴, 从-z往+z看
size = 800
sx, sy = v[:, 0], v[:, 1]
xmin, xmax = sx.min() - 0.5, sx.max() + 0.5
ymin, ymax = sy.min() - 0.5, sy.max() + 0.5
sc = (size - 80) / max(xmax - xmin, ymax - ymin)

def to_px(x, y):
    px = (x - xmin) * sc + 40
    py = (ymax - y) * sc + 40
    return px, py

img = Image.new("RGB", (size, size + 40), (15, 17, 22))
dr = ImageDraw.Draw(img)

# 画前墙三角形(只画front的)
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)

for i in range(len(f)):
    if not front[i]:
        continue
    shade = abs(n[i, 2])  # 法线z分量越大=越正对
    c = int(60 + 180 * shade)
    col = (int(c*0.9), int(c*0.95), c)
    pts = []
    for j in range(3):
        px, py = to_px(v[f[i,j], 0], v[f[i,j], 1])
        pts.append((px, py))
    dr.polygon(pts, fill=col, outline=col)

# 标记地面线
gy = to_px(0, 0.0)[1]
dr.line([(0, gy), (size, gy)], fill=(80, 180, 80), width=1)
dr.text((10, 10), f"front wall view (z≈{zmin:.2f})\ngreen line = ground y=0\nfront tris: {front.sum()}", fill=(255,215,90))

out = BASE + r"\front_wall_fixcut.png"
img.save(out)
print(f"saved {out}")
