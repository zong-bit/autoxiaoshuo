r"""3/4 透视渲染: 像源图一样的斜视角, 看门洞/结构最直观."""
import sys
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
    return np.array(verts, dtype=np.float64), np.array(faces)

def render(v, f, out, cam_dir, up, size=700, label=""):
    d = np.array(cam_dir, float)
    d /= np.linalg.norm(d)
    up = np.array(up, float)
    right = np.cross(d, up)
    right /= np.linalg.norm(right)
    uax = np.cross(right, d)
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    # 相机在 +d 一侧往 -d 看
    sx, sy = v @ right, v @ uax
    depth = tri.mean(1) @ d
    sc = (size - 60) / max(sx.max() - sx.min(), sy.max() - sy.min())
    px = (sx - sx.min()) * sc + 30
    py = (sy.max() - sy) * sc + 30
    img = Image.new("RGB", (size, size), (16, 18, 24))
    dr = ImageDraw.Draw(img)
    light = np.array([0.3, 0.85, 0.45])
    light -= d * (light @ d)
    light /= np.linalg.norm(light) + 1e-12
    for i in np.argsort(depth):  # 远的先画(depth大=远, 因为相机在+d侧)
        shade = float(np.dot(n[i], light))
        c = int(max(0.12, 0.22 + 0.78 * max(shade, 0)) * 255)
        col = (int(c * 0.94), int(c * 0.97), int(c * 1.0))
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=col, outline=col)
    if label:
        dr.text((14, 12), label, fill=(255, 215, 90))
    img.save(out)
    print("saved", out)

BASE = r"W:\data\uploads\worldmirror_scene"
# 视角: 从前上方斜看, 类似源图的观察方向
JOBS = [
    ("poly_outer_room.obj", "p3_outer", "outer_room (right-crop input)"),
    ("poly_outer_room_matte.obj", "p3_outerm", "outer_room_matte (hole input)"),
    ("inner_room_v2.obj", "p3_innerv2", "inner_room_v2"),
    ("poly_inner_room.obj", "p3_innerpoly", "inner_poly (FLAT?)"),
]
for src, tag, label in JOBS:
    v, f = load_obj(BASE + "\\" + src)
    render(v, f, BASE + f"\\{tag}.png", (0.55, 0.5, 0.9), (0, 1, 0), label=label)
    render(v, f, BASE + f"\\{tag}_back.png", (-0.55, 0.5, -0.9), (0, 1, 0), label=label + " back")
