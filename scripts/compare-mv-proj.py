r"""对比: 模型±Z投影 vs 输入图, ASCII可视化."""
import sys
import numpy as np
from PIL import Image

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

def proj_ascii(v, f, direction, W=64, H=30):
    """沿direction正交投影占据图 (表面三角形投影)"""
    tri = v[f]
    d = np.array(direction, dtype=float)
    d /= np.linalg.norm(d)
    up = np.array([0, 1.0, 0]) if abs(d[1]) < 0.9 else np.array([0, 0, 1.0])
    right = np.cross(up, d)
    right /= np.linalg.norm(right)
    uax = np.cross(d, right)
    sx, sy = v @ right, v @ uax
    grid = np.zeros((H, W), int)
    for t in tri:
        pts = np.stack([t @ right, t @ uax], 1)
        c0 = int((pts[:, 0].min() - sx.min()) / (sx.max() - sx.min() + 1e-9) * (W - 1))
        c1 = int((pts[:, 0].max() - sx.min()) / (sx.max() - sx.min() + 1e-9) * (W - 1))
        r0 = int((pts[:, 1].min() - sy.min()) / (sy.max() - sy.min() + 1e-9) * (H - 1))
        r1 = int((pts[:, 1].max() - sy.min()) / (sy.max() - sy.min() + 1e-9) * (H - 1))
        grid[max(r0, 0):r1 + 1, max(c0, 0):c1 + 1] += 1
    return grid

def img_ascii(path, W=64, H=30):
    im = Image.open(path).convert("L")
    a = np.asarray(im.resize((W, H)), dtype=float) / 255.0
    return a

RAMP = " .:-=+*#%@"

def show(grid, title):
    print(f"\n== {title}")
    g = np.asarray(grid, dtype=float)
    lo, hi = g.min(), g.max()
    if hi <= lo:
        hi = lo + 1
    for r in range(H_R := grid.shape[0] - 1, -1, -1):
        row = ""
        for c in range(grid.shape[1]):
            t = (g[r, c] - lo) / (hi - lo)
            row += RAMP[min(int(t * len(RAMP)), len(RAMP) - 1)]
        print("  " + row)

BASE = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(BASE + r"\mv_dual_room.obj")

for name, d in [("+Z方向投影(应≈外间原图)", [0, 0, 1]), ("-Z方向投影(应≈内间图)", [0, 0, -1])]:
    show(proj_ascii(v, f, d), name)

show(img_ascii(BASE + r"\poly_outer_orig_sq.png"), "输入·外间原图(亮度)")
show(img_ascii(BASE + r"\poly_inner_final.png"), "输入·内间图(亮度)")
