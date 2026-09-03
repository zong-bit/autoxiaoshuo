r"""combined_scene_v4 透视渲染: 门洞视角 + 俯视 + 3/4斜视."""
import numpy as np
from PIL import Image, ImageDraw

def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts), faces

def render_persp(v, f, out, eye, look, fov=55, size=760, label=""):
    eye = np.array(eye, float)
    look = np.array(look, float)
    zax = eye - look
    zax /= np.linalg.norm(zax)
    up = np.array([0.0, 1.0, 0.0])
    if abs(zax @ up) > 0.95:
        up = np.array([1.0, 0.0, 0.0])
    xax = np.cross(up, zax); xax /= np.linalg.norm(xax)
    yax = np.cross(zax, xax)
    rel = v - eye
    cx, cy, cz = rel @ xax, rel @ yax, rel @ zax
    focal = (size / 2) / np.tan(np.radians(fov) / 2)
    near = 0.05
    px = cx / np.maximum(cz, near) * focal + size / 2
    py = -cy / np.maximum(cz, near) * focal + size / 2
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    depth = tri.mean(1) @ zax
    light = np.array([0.3, 0.85, 0.45])
    img = Image.new("RGB", (size, size), (16, 18, 24))
    dr = ImageDraw.Draw(img)
    for i in np.argsort(depth):  # 远的先画
        shade = abs(float(np.dot(n[i], light)))
        c = int(max(0.12, 0.2 + 0.8 * shade) * 255)
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=(c, int(c * 0.97), int(c * 0.92)), outline=(c, int(c * 0.97), int(c * 0.92)))
    if label:
        dr.text((14, 12), label, fill=(255, 215, 90))
    img.save(out)
    print("saved", out)

BASE = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(BASE + r"\combined_scene_v4.obj")
f = np.array(f)
ctr = v.mean(0)
print(f"整体 x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")

# 1) 门洞视角: 站前厅 z=-1.5 看向内间深处
render_persp(v, f, BASE + r"\v4_walk.png", (-3.0, 1.6, -1.5), (-3.0, 1.5, -11), fov=55, label="walk: from front room through doorway")
# 2) 俯视: 检查布局与共享墙对位
render_persp(v, f, BASE + r"\v4_top.png", (ctr[0], 24, ctr[2] + 0.01), (ctr[0], 0, ctr[2]), fov=55, label="top view")
# 3) 3/4 斜视整体
render_persp(v, f, BASE + r"\v4_persp.png", (ctr[0] + 12, 10, ctr[2] + 13), (ctr[0], 1.5, ctr[2] - 1), fov=50, label="3/4 overview")
