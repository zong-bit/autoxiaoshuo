# 内间反视角骨架图：白线黑底，给 qwen 图片编辑做构图结构引导。
# 几何约定（与工作台 layoutProjection 同构）：x 右、y 上、z 朝观众。
# 前厅: x[-5,5] z[-6,0]，后墙 z=-6，门洞在后墙深处左侧 x[-3.8,-1.8] y[0,2.05]
# 内间: z[-10,-6] x[-5,0]，高2.5
# 相机: 内间中央 (-2.5, 1.5, -8.2)，朝门洞与前厅看，目标点 (-2.0, 1.1, -1.0)
import math
from PIL import Image, ImageDraw

W, H = 1024, 576
FOV_DEG = 60.0
CAM = (-2.5, 1.5, -8.2)
TARGET = (-2.0, 1.1, -1.0)

def norm(v):
    l = math.sqrt(sum(c * c for c in v))
    return tuple(c / l for c in v)

def cross(a, b):
    return (a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0])

def dot(a, b):
    return sum(x * y for x, y in zip(a, b))

F = norm((TARGET[0]-CAM[0], TARGET[1]-CAM[1], TARGET[2]-CAM[2]))
R = norm(cross(F, (0, 1, 0)))
U = cross(R, F)
TANH = math.tan(math.radians(FOV_DEG / 2))

def project(p):
    v = (p[0]-CAM[0], p[1]-CAM[1], p[2]-CAM[2])
    zc = dot(v, F)
    if zc <= 0.15:
        return None
    xc = dot(v, R) / zc / TANH
    yc = dot(v, U) / zc / TANH
    return (W / 2 + xc * H / 2, H / 2 - yc * H / 2)

def box(draw, x0, x1, y0, y1, z0, z1, width=3):
    pts = {}
    for name, (x, y, z) in {
        "a000": (x0, y0, z0), "a001": (x0, y0, z1), "a010": (x0, y1, z0), "a011": (x0, y1, z1),
        "a100": (x1, y0, z0), "a101": (x1, y0, z1), "a110": (x1, y1, z0), "a111": (x1, y1, z1),
    }.items():
        pts[name] = project((x, y, z))
    edges = [
        ("a000","a001"),("a010","a011"),("a100","a101"),("a110","a111"),
        ("a000","a010"),("a001","a011"),("a100","a110"),("a101","a111"),
        ("a000","a100"),("a001","a101"),("a010","a110"),("a011","a111"),
    ]
    for a, b in edges:
        pa, pb = pts[a], pts[b]
        if pa and pb:
            draw.line([pa, pb], fill=(255, 255, 255), width=width)

img = Image.new("RGB", (W, H), (0, 0, 0))
draw = ImageDraw.Draw(img)

# 内间外壳（相机所在房间）
box(draw, -5, 0, 0, 2.5, -10, -6, 3)
# 前厅外壳（透过门洞看到的远处房间）
box(draw, -5, 5, 0, 2.8, -6, 0, 3)
# 门洞门框（加粗强调）
box(draw, -3.8, -1.8, 0, 2.05, -6.02, -5.98, 9)
# 内间磨刀工作台（贴右墙）
box(draw, -1.0, 0, 0, 0.9, -8.5, -7.5, 4)
# 前厅拆解台（中央，透过门洞可见）
box(draw, -0.9, 0.9, 0, 0.85, -3.2, -2.2, 4)
# 内间地板透视辅助线（四角指向相机脚下）
for corner in [(-5, -10), (0, -10), (-5, -6), (0, -6)]:
    p1 = project((corner[0], 0.01, corner[1]))
    p2 = project((-2.5, 0.01, -8.15))
    if p1 and p2:
        draw.line([p1, p2], fill=(110, 110, 110), width=2)

img.save(r"W:\data\uploads\inner_view_skeleton.png")
print("saved W:/data/uploads/inner_view_skeleton.png")
