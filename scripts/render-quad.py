r"""四方向正交视图拼图, 检查各面墙的开口."""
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
    ("camera at -Z (front view, looking +Z)", np.array([0, 0, -1.0])),
    ("camera at +Z (back view, looking -Z)", np.array([0, 0, 1.0])),
    ("camera at -X (left view, looking +X)", np.array([-1.0, 0, 0])),
    ("camera at +X (right view, looking -X)", np.array([1.0, 0, 0])),
]

def ortho_view(v, f, d, size=560):
    up = np.array([0, 1.0, 0])
    right = np.cross(d, up)
    right /= np.linalg.norm(right)
    uax = np.cross(right, d)
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    sx, sy = v @ right, v @ uax
    depth = tri.mean(1) @ (-d)
    sc = (size - 40) / max(sx.max() - sx.min(), sy.max() - sy.min())
    px = (sx - sx.min()) * sc + 20
    py = (sy.max() - sy) * sc + 20
    img = Image.new("RGB", (size, size), (16, 18, 24))
    dr = ImageDraw.Draw(img)
    light = np.array([0.35, 0.8, 0.5])
    light -= d * (light @ d)
    light /= np.linalg.norm(light) + 1e-12
    for i in np.argsort(depth):
        shade = float(np.dot(n[i], light))
        c = int(max(0.12, 0.22 + 0.78 * max(shade, 0)) * 255)
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=(c, int(c * 0.97), int(c * 0.92)), outline=(c, int(c * 0.97), int(c * 0.92)))
    return img

BASE = r"W:\data\uploads\worldmirror_scene"
import sys
v, f = load_obj(BASE + "\\" + sys.argv[1] if len(sys.argv) > 1 else BASE + r"\poly_outer_room.obj")
imgs = []
for label, d in VIEWS:
    im = ortho_view(v, f, d)
    imgs.append((label, im))
W, H = 560 * 2 + 30, 560 * 2 + 30
grid = Image.new("RGB", (W, H), (10, 10, 14))
dr = ImageDraw.Draw(grid)
for k, (label, im) in enumerate(imgs):
    x, y = (k % 2) * (560 + 30) + 15, (k // 2) * (560 + 30) + 15
    grid.paste(im, (x, y))
    dr.text((x + 8, y + 6), label, fill=(255, 215, 90))
out = BASE + "\\" + (sys.argv[2] if len(sys.argv) > 2 else "quad_outer.png")
grid.save(out)
print("saved", out)
