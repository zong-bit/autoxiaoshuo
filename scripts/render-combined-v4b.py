r"""combined_scene_v4 z-buffer渲染: 分组着色(外间冷/内间暖), 剖切俯视避开屋顶."""
import numpy as np
from PIL import Image, ImageDraw

def load_obj(path):
    verts, faces = [], []
    o_marks = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "o":
                o_marks.append(len(verts))
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    v_outer = o_marks[1] if len(o_marks) >= 2 else len(verts)
    return np.array(verts), np.array(faces), v_outer

N_OUTER = 14994
COL_OUTER = (0.72, 0.80, 0.89)   # 冷蓝白
COL_INNER = (0.91, 0.80, 0.64)   # 暖米色

def render(v, f, out, eye, look, fov=55, size=760, label="", cut_y=None, v_outer=999999):
    eye = np.array(eye, float)
    look = np.array(look, float)
    zax = eye - look; zax /= np.linalg.norm(zax)
    up = np.array([0.0, 1.0, 0.0])
    if abs(zax @ up) > 0.95:
        up = np.array([1.0, 0.0, 0.0])
    xax = np.cross(up, zax); xax /= np.linalg.norm(xax)
    yax = np.cross(zax, xax)
    tri = v[f]
    if cut_y is not None:
        keep = tri.mean(1)[:, 1] < cut_y
        tri = tri[keep]
        f = f[keep]
    rel = v - eye
    cx, cy = rel @ xax, rel @ yax
    cz = -(rel @ zax)  # zax points backward from camera; flip so depth > 0 in front
    focal = (size / 2) / np.tan(np.radians(fov) / 2)
    near = 0.05
    with np.errstate(divide="ignore", invalid="ignore"):
        px = cx / np.maximum(cz, near) * focal + size / 2
        py = -cy / np.maximum(cz, near) * focal + size / 2
    # z-buffer
    zbuf = np.full((size, size), np.inf)
    img = np.zeros((size, size, 3), np.uint8)
    img[:] = (16, 18, 24)
    order = np.argsort(-tri.mean(1) @ zax)  # 近的先画也行; z-buffer 决定
    light = np.array([0.3, 0.85, 0.45]); light /= np.linalg.norm(light)
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
    for k in order:
        i = f[k]
        if cut_y is not None and v[i][:, 1].mean() >= cut_y:
            continue
        pts = np.stack([px[i], py[i], cz[i]], axis=1)  # (3,3): sx, sy, depth
        if (pts[:, 2] < near).any():
            continue
        x0 = int(np.floor(pts[:, 0].min())); x1 = int(np.ceil(pts[:, 0].max()))
        y0 = int(np.floor(pts[:, 1].min())); y1 = int(np.ceil(pts[:, 1].max()))
        if x1 < 0 or y1 < 0 or x0 >= size or y0 >= size or (x1 - x0) > size or (y1 - y0) > size:
            continue
        x0, y0 = max(x0, 0), max(y0, 0)
        x1, y1 = min(x1, size - 1), min(y1, size - 1)
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        d = (pts[1, 1] - pts[2, 1]) * (pts[0, 0] - pts[2, 0]) + (pts[2, 0] - pts[1, 0]) * (pts[0, 1] - pts[2, 1])
        if abs(d) < 1e-9:
            continue
        l0 = ((pts[1, 1] - pts[2, 1]) * (xs - pts[2, 0]) + (pts[2, 0] - pts[1, 0]) * (ys - pts[2, 1])) / d
        l1 = ((pts[2, 1] - pts[0, 1]) * (xs - pts[2, 0]) + (pts[0, 0] - pts[2, 0]) * (ys - pts[2, 1])) / d
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.001) & (l1 >= -0.001) & (l2 >= -0.001)
        if not inside.any():
            continue
        depth = l0 * pts[0, 2] + l1 * pts[1, 2] + l2 * pts[2, 2]
        sub = zbuf[y0:y1 + 1, x0:x1 + 1]
        mask = inside & (depth < sub)
        if not mask.any():
            continue
        grp_outer = i[0] < v_outer
        base = np.array(COL_OUTER if grp_outer else COL_INNER)
        shade = 0.35 + 0.65 * abs(float(np.dot(n[k], light)))
        col = np.clip(base * shade, 0, 1) * 255
        region = img[y0:y1 + 1, x0:x1 + 1]
        region[mask] = col.astype(np.uint8)
        sub[mask] = depth[mask]
    im = Image.fromarray(img)
    if label:
        ImageDraw.Draw(im).text((14, 12), label, fill=(255, 215, 90))
    im.save(out)
    print("saved", out)

BASE = r"W:\data\uploads\worldmirror_scene"
v, f, V_OUTER = load_obj(BASE + r"\combined_scene_v4.obj")
f = np.array(f)
print(f"verts {len(v)} (outer {V_OUTER} / inner {len(v)-V_OUTER}), faces {len(f)}")

# 1) walk: 站前厅门洞前看内间 (外间冷蓝 / 内间暖米)
render(v, f, BASE + r"\v4b_walk.png", (-3.0, 1.6, -1.5), (-3.0, 1.5, -11), fov=55,
       label="walk: front room (blue) -> doorway -> inner room (warm)", v_outer=V_OUTER)
# 2) 剖切俯视: 只画 y<2.5 的几何, 看双房间布局与共享墙门洞对位
ctr = v.mean(0)
render(v, f, BASE + r"\v4b_topcut.png", (ctr[0], 22, ctr[2] + 0.01), (ctr[0], 0, ctr[2]), fov=55,
       label="top cut-away (y<2.5): layout + shared wall", cut_y=2.5, v_outer=V_OUTER)
# 3) 3/4 斜视剖切
render(v, f, BASE + r"\v4b_perspcut.png", (ctr[0] + 11, 9, ctr[2] + 12), (ctr[0], 1.0, ctr[2] - 1), fov=50,
       label="3/4 cut-away view", cut_y=3.0, v_outer=V_OUTER)
