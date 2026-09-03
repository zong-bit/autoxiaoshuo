import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont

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
    ("+X (从+x看)", np.array([1.0, 0, 0]), np.array([0, 1.0, 0])),
    ("-X (从-x看)", np.array([-1.0, 0, 0]), np.array([0, 1.0, 0])),
    ("+Z (从+z看)", np.array([0, 0, 1.0]), np.array([0, 1.0, 0])),
    ("-Z (从-z看)", np.array([0, 0, -1.0]), np.array([0, 1.0, 0])),
    ("+Y 俯视", np.array([0, 1.0, 0]), np.array([0, 0, -1.0])),
    ("-Y 仰视", np.array([0, -1.0, 0]), np.array([0, 0, 1.0])),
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
        sx, sy, sz = v @ right, v @ uax, v @ d
        # 归一化到画布
        sp = (np.max(sx) - np.min(sx), np.max(sy) - np.min(sy))
        sc = (size - 40) / max(sp)
        px = (sx - sx.min()) * sc + 20
        py = (np.max(sy) - sy) * sc + 20
        cx, cy = k % 3 * size, k // 3 * size
        # 画家算法: 远的先画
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

base = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(base + r"\split_inner_room.obj")
render(v, f, base + r"\render_inner_views.png")
v, f = load_obj(base + r"\split_outer_room.obj")
render(v, f, base + r"\render_outer_views.png")
