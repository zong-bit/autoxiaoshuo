r"""渲染4个模型为6视角网格图, 供视觉模型检查."""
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

VIEWS = [
    ("+X (right side)", np.array([1.0, 0, 0]), np.array([0, 1.0, 0])),
    ("-X (left side)", np.array([-1.0, 0, 0]), np.array([0, 1.0, 0])),
    ("+Z (front)", np.array([0, 0, 1.0]), np.array([0, 1.0, 0])),
    ("-Z (back)", np.array([0, 0, -1.0]), np.array([0, 1.0, 0])),
    ("+Y top", np.array([0, 1.0, 0]), np.array([0, 0, -1.0])),
    ("-Y bottom", np.array([0, -1.0, 0]), np.array([0, 0, 1.0])),
]

def render(v, f, out_path, size=460):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    img = Image.new("RGB", (size * 3, size * 2 + 40), (24, 26, 32))
    dr = ImageDraw.Draw(img)
    for k, (name, d, up) in enumerate(VIEWS):
        right = np.cross(up, d)
        right /= np.linalg.norm(right)
        uax = np.cross(d, right)
        sx, sy = v @ right, v @ uax
        sp = (np.max(sx) - np.min(sx), np.max(sy) - np.min(sy))
        sc = (size - 40) / max(sp)
        px = (sx - sx.min()) * sc + 20
        py = (np.max(sy) - sy) * sc + 20
        cx, cy = k % 3 * size, k // 3 * size
        depth = tri.mean(1) @ d
        order = np.argsort(-depth)
        light = -d * 0.6 + np.array([0.2, 0.8, 0.2])
        light /= np.linalg.norm(light)
        for i in order:
            shade = float(np.dot(n[i], light))
            c = int(max(0.15, 0.2 + 0.75 * max(shade, 0)) * 255)
            col = (c, int(c * 0.96), int(c * 0.88))
            pts = [(px[f[i, 0]] + cx, py[f[i, 0]] + cy), (px[f[i, 1]] + cx, py[f[i, 1]] + cy), (px[f[i, 2]] + cx, py[f[i, 2]] + cy)]
            dr.polygon(pts, fill=col, outline=col)
        dr.text((cx + 12, cy + 8), name, fill=(255, 210, 80))
    img.save(out_path)
    print("saved", out_path, img.size)

BASE = r"W:\data\uploads\worldmirror_scene"
JOBS = [
    ("poly_outer_room.obj", "rv_outer.png"),
    ("poly_outer_room_matte.obj", "rv_outer_matte.png"),
    ("poly_inner_room.obj", "rv_inner_poly.png"),
    ("inner_room_v2.obj", "rv_inner_v2.png"),
]
for src, dst in JOBS:
    v, f = load_obj(BASE + "\\" + src)
    render(v, f, BASE + "\\" + dst)
