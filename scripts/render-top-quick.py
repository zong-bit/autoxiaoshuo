r"""快速俯视图: 看外间v4的平面布局."""
import sys
import numpy as np
from PIL import Image, ImageDraw

def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p: continue
            if p[0] == "v": verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1): faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts, dtype=np.float64), np.array(faces)

def render_top(v, f, out, label=""):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    shade = np.clip(n[:, 1], 0, 1)
    sx, sy = v[:, 0], v[:, 2]
    size = 700
    sc = (size - 60) / max(np.max(sx) - np.min(sx), np.max(sy) - np.min(sy))
    px = (sx - sx.min()) * sc + 30
    py = (np.max(sy) - sy) * sc + 30
    img = Image.new("RGB", (size, size), (20, 22, 28))
    dr = ImageDraw.Draw(img)
    depth = tri[:, :, 1].mean(1)
    for i in np.argsort(depth)[::-1]:
        c = int(40 + 200 * shade[i])
        col = (int(c*0.9), int(c*0.95), c)
        pts = [(px[f[i,0]], py[f[i,0]]), (px[f[i,1]], py[f[i,1]]), (px[f[i,2]], py[f[i,2]])]
        dr.polygon(pts, fill=col, outline=col)
    dr.text((10, 10), f"{label}\nx[{sx.min():.1f},{sx.max():.1f}] z[{sy.min():.1f},{sy.max():.1f}]", fill=(255,215,90))
    img.save(out)
    print("saved", out)

BASE = r"W:\data\uploads\worldmirror_scene"
for name in sys.argv[1:]:
    v, f = load_obj(BASE + "\\" + name + ".obj")
    render_top(v, f, BASE + f"\\top_{name}.png", name)
