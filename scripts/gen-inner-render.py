# 内间反视角 3D 分块渲染图（clay render）：给 qwen 图片编辑做"结构重绘"引导。
# qwen 换不了视角（实测只会复制/翻转），但能照着结构渲染图画照片。
# 渲染目标：相机在内间中央，透过门洞看前厅——门洞中心可见拆解台，内间暗前厅亮。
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

def cam_depth(p):
    v = (p[0]-CAM[0], p[1]-CAM[1], p[2]-CAM[2])
    return dot(v, F)

faces = []

def quad(p1, p2, p3, p4, color):
    pts = [p1, p2, p3, p4]
    depths = [cam_depth(p) for p in pts]
    if min(depths) <= 0.15:
        return
    proj = [project(p) for p in pts]
    if any(pr is None for pr in proj):
        return
    c = cam_depth((
        (p1[0]+p3[0])/2, (p1[1]+p3[1])/2, (p1[2]+p3[2])/2,
    ))
    faces.append((c, proj, color))

def box(x0, x1, y0, y1, z0, z1, color):
    quad((x0,y0,z0),(x1,y0,z0),(x1,y1,z0),(x0,y1,z0), color)  # z0
    quad((x0,y0,z1),(x1,y0,z1),(x1,y1,z1),(x0,y1,z1), color)  # z1
    quad((x0,y0,z0),(x0,y1,z0),(x0,y1,z1),(x0,y0,z1), color)  # x0
    quad((x1,y0,z0),(x1,y1,z0),(x1,y1,z1),(x1,y0,z1), color)  # x1
    quad((x0,y0,z0),(x1,y0,z0),(x1,y0,z1),(x0,y0,z1), color)  # y0 底
    quad((x0,y1,z0),(x1,y1,z0),(x1,y1,z1),(x0,y1,z1), color)  # y1 顶

# —— 透过门洞看到的前厅（更亮）——
quad((-5,0,-6),(-5,0,0),(5,0,0),(5,0,-6), (105,98,88))      # 前厅地板
quad((-5,2.8,-6),(-5,2.8,0),(5,2.8,0),(5,2.8,-6), (95,89,82))  # 前厅天花
quad((-5,0,0),(-5,2.8,0),(5,2.8,0),(5,0,0), (118,110,100))   # 前厅远墙
quad((5,0,-6),(5,2.8,-6),(5,2.8,0),(5,0,0), (100,93,84))     # 前厅右墙
quad((-5,0,-6),(-5,2.8,-6),(-5,2.8,0),(-5,0,0), (92,86,78))  # 前厅左墙
box(-0.9, 0.9, 0, 0.85, -3.2, -2.2, (125,118,108))           # 拆解台

# —— 内间（相机所在，较暗）——
quad((-5,0,-6),(-5,0,-10),(0,0,-10),(0,0,-6), (64,58,54))    # 内间地板
quad((-5,2.5,-6),(-5,2.5,-10),(0,2.5,-10),(0,2.5,-6), (58,54,52))  # 内间天花
quad((-5,0,-6),(-5,2.5,-6),(-5,2.5,-10),(-5,0,-10), (78,72,66))    # 内间左墙
quad((0,0,-6),(0,2.5,-6),(0,2.5,-10),(0,0,-10), (72,67,62))        # 内间右墙
# 门墙（z=-6）三块：门洞左侧/右侧/门楣上方
quad((-5,0,-6),(-5,2.5,-6),(-3.8,2.5,-6),(-3.8,0,-6), (85,79,72))
quad((-1.8,0,-6),(-1.8,2.5,-6),(0,2.5,-6),(0,0,-6), (85,79,72))
quad((-3.8,2.05,-6),(-3.8,2.5,-6),(-1.8,2.5,-6),(-1.8,2.05,-6), (85,79,72))
# 门框（稍亮强调）
box(-3.95,-3.75,0,2.15,-6.06,-5.94, (105,98,90))
box(-1.85,-1.65,0,2.15,-6.06,-5.94, (105,98,90))
box(-3.95,-1.65,2.05,2.2,-6.06,-5.94, (105,98,90))
# 内间磨刀工作台（贴右墙）
box(-1.0, 0, 0, 0.9, -8.5, -7.5, (70,64,58))

img = Image.new("RGB", (W, H), (8, 8, 10))
draw = ImageDraw.Draw(img)
faces.sort(key=lambda f: -f[0])
for depth, proj, color in faces:
    draw.polygon(proj, fill=color)

img.save(r"W:\data\uploads\inner_view_render.png")
print(f"saved W:/data/uploads/inner_view_render.png ({len(faces)} faces)")
