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

def render_headlight(v, f, out_path, size=700, flip_z=False):
    # 从-X看: 屏幕x=z(或-z), 屏幕y=y, 头灯=视线方向, 正对相机的面亮
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    # 头灯: n·(-X)>0 亮
    camn = np.array([-1.0, 0, 0])
    shade = -(n @ camn)  # 1=正对相机
    sx = v[:, 2] if not flip_z else -v[:, 2]
    sy = v[:, 1]
    sp = np.max(sx) - np.min(sx), np.max(sy) - np.min(sy)
    sc = (size - 40) / max(sp)
    px = (sx - sx.min()) * sc + 20
    py = (np.max(sy) - sy) * sc + 20
    img = Image.new("RGB", (size, size + 30), (24, 26, 32))
    dr = ImageDraw.Draw(img)
    depth = tri.mean(1) @ np.array([1.0, 0, 0])
    order = np.argsort(-depth)
    for i in order:
        s = float(np.clip(shade[i], 0, 1))
        c = int(30 + 210 * s)
        col = (int(c * 0.82), int(c * 0.9), c)
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=col, outline=col)
    # 网格参考线(25%)
    for frac in (0.25, 0.5, 0.75):
        dr.line([(frac * size, 0), (frac * size, size)], fill=(60, 80, 60), width=1)
        dr.line([(0, frac * size), (size, frac * size)], fill=(60, 80, 60), width=1)
    dr.text((10, size + 8), "screen-x: z (left=-z right=+z)" if not flip_z else "screen-x: -z", fill=(255, 210, 80))
    img.save(out_path)
    print("saved", out_path)

base = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(base + r"\split_inner_room.obj")
render_headlight(v, f, base + r"\hl_inner.png")
v, f = load_obj(base + r"\split_outer_room.obj")
render_headlight(v, f, base + r"\hl_outer.png")
