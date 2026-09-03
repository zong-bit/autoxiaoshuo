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

def render_top(v, f, out_path, size=760):
    # 俯视: 屏幕x=x(左-x右+x), 屏幕y=z(上-z下+z)? 用: 横轴x(纵深), 纵轴z, 上=+z
    # 头灯朝上: 亮=法线+y
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    shade = n[:, 1]  # +y 朝上
    sx, sy = v[:, 0], v[:, 2]
    sc = (size - 40) / max(np.max(sx) - np.min(sx), np.max(sy) - np.min(sy))
    px = (sx - sx.min()) * sc + 20
    py = (np.max(sy) - sy) * sc + 20  # 上=+z
    img = Image.new("RGB", (size, size + 30), (24, 26, 32))
    dr = ImageDraw.Draw(img)
    depth = tri.mean(1) @ np.array([0, 1.0, 0])  # 高的先画? 画家: 从高往低 => 先画高的(远)
    order = np.argsort(depth)[::-1]
    for i in order:
        s = float(np.clip(shade[i], 0, 1))
        c = int(30 + 215 * s)
        col = (int(c * 0.85), int(c * 0.92), c)
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=col, outline=col)
    for frac in (0.25, 0.5, 0.75):
        dr.line([(frac * size, 0), (frac * size, size)], fill=(60, 80, 60), width=1)
        dr.line([(0, frac * size), (size, frac * size)], fill=(60, 80, 60), width=1)
    dr.text((10, size + 8), "top view: h-axis=x(-x left, +x right=depth), v-axis=z(up=+z, down=-z)", fill=(255, 210, 80))
    img.save(out_path)
    print("saved", out_path)

base = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(base + r"\split_inner_room.obj")
render_top(v, f, base + r"\top_inner.png")
v, f = load_obj(base + r"\split_outer_room.obj")
render_top(v, f, base + r"\top_outer.png")
