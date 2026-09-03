r"""分析新生成的三个模型: 墙面平面分布 + 墙上洞(门洞) + 侧视渲染图.

用法: python analyze-poly-models.py
输出: 数值报告 + W:\data\uploads\worldmirror_scene\polyview_<model>_<face>.png
"""
import os
from collections import deque

import numpy as np
from PIL import Image, ImageDraw

BASE = r"W:\data\uploads\worldmirror_scene"
MODELS = [
    ("内间(开口抠像)", BASE + r"\poly_inner_room.obj"),
    ("外间(右缘裁剪)", BASE + r"\poly_outer_room.obj"),
    ("外间(全图挖空)", BASE + r"\poly_outer_room_matte.obj"),
]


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


def rasterize_faces(tri2d, res=100):
    """三角形列表 -> 覆盖网格. tri2d: (N,3,2) 每面3顶点的(u,w)."""
    allp = np.concatenate(tri2d)
    u0, u1 = allp[:, 0].min(), allp[:, 0].max()
    w0, w1 = allp[:, 1].min(), allp[:, 1].max()
    grid = np.zeros((res, res), bool)
    if u1 - u0 < 1e-6 or w1 - w0 < 1e-6:
        return grid, (u0, u1, w0, w1)
    for tri in tri2d:
        pu = (tri[:, 0] - u0) / (u1 - u0) * (res - 1)
        pw = (tri[:, 1] - w0) / (w1 - w0) * (res - 1)
        c0, r0 = int(np.floor(min(pu))), int(np.floor(min(pw)))
        c1, r1 = int(np.ceil(max(pu))), int(np.ceil(max(pw)))
        c0, r0 = max(c0, 0), max(r0, 0)
        c1, r1 = min(c1, res - 1), min(r1, res - 1)
        if c1 < c0 or r1 < r0:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        x0, y0, x1, y1, x2, y2 = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(den) < 1e-9:
            continue
        l0 = ((y1 - y2) * (cc - x2) + (x2 - x1) * (rr - y2)) / den
        l1 = ((y2 - y0) * (cc - x2) + (x0 - x2) * (rr - y2)) / den
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.03) & (l1 >= -0.03) & (l2 >= -0.03)
        sub = grid[r0:r1 + 1, c0:c1 + 1]
        sub[inside] = True
    return grid, (u0, u1, w0, w1)


def find_holes(grid, extents, min_frac=0.004):
    """网格中未覆盖连通区 -> 洞列表 [(面积格数, u_lo, w_lo, u_hi, w_hi)]."""
    res = grid.shape[0]
    u0, u1, w0, w1 = extents
    g2 = grid.copy()
    g2[1:, :] |= grid[:-1, :]
    g2[:-1, :] |= grid[1:, :]
    g2[:, 1:] |= grid[:, :-1]
    g2[:, :-1] |= grid[:, 1:]
    vis = np.zeros_like(g2)
    holes = []
    H, W = g2.shape
    for r in range(H):
        for c in range(W):
            if not g2[r, c] and not vis[r, c]:
                q = deque([(r, c)])
                vis[r, c] = True
                cells = []
                while q:
                    rr, cc = q.popleft()
                    cells.append((rr, cc))
                    for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        nr, nc = rr + dr, cc + dc
                        if 0 <= nr < H and 0 <= nc < W and not g2[nr, nc] and not vis[nr, nc]:
                            vis[nr, nc] = True
                            q.append((nr, nc))
                if len(cells) > max(6, int(res * res * min_frac)):
                    rs = [x[0] for x in cells]
                    cs = [x[1] for x in cells]
                    ulo = u0 + min(cs) / (res - 1) * (u1 - u0)
                    uhi = u0 + max(cs) / (res - 1) * (u1 - u0)
                    wlo = w0 + min(rs) / (res - 1) * (w1 - w0)
                    whi = w0 + max(rs) / (res - 1) * (w1 - w0)
                    holes.append((len(cells), ulo, wlo, uhi, whi))
    holes.sort(reverse=True)
    return holes


def wall_planes(v, f, axis, label):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(n, axis=1) / 2
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    sel = np.abs(n[:, axis]) > 0.72
    if sel.sum() < 10:
        return []
    off = c[sel, axis]
    a = area[sel]
    lo, hi = off.min(), off.max()
    bins = np.linspace(lo, hi, 37)
    hist, edges = np.histogram(off, bins=bins, weights=a)
    planes = []
    for i in np.argsort(hist)[::-1][:5]:
        if hist[i] < a.sum() * 0.04:
            continue
        m = (off >= edges[i]) & (off < edges[i + 1])
        planes.append((edges[i], edges[i + 1], hist[i], sel, m))
    planes.sort(key=lambda t: -t[2])
    return planes


def analyze(name, path):
    if not os.path.exists(path):
        print(f"===== {name}: 文件不存在 {path}")
        return
    v, f = load_obj(path)
    print(f"\n===== {name} =====")
    print(f"顶点{v.shape[0]} 面{f.shape[0]}  bbox x[{v[:,0].min():.1f},{v[:,0].max():.1f}] "
          f"y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    for axis, ax in [(0, "x"), (2, "z")]:
        planes = wall_planes(v, f, axis, name)
        for plo, phi, area, sel, m in planes[:3]:
            fi = np.where(sel)[0][m]
            u_ax = 2 if axis == 0 else 0
            fv = v[f[fi]]
            tri2d = np.stack([fv[:, :, u_ax], fv[:, :, 1]], axis=2)
            grid, ext = rasterize_faces(tri2d)
            holes = find_holes(grid, ext)
            hs = "  ".join(f"[u{h[1]:.1f}~{h[3]:.1f} y{h[2]:.1f}~{h[4]:.1f} 宽{h[3]-h[1]:.1f} 高{h[4]-h[2]:.1f}]" for h in holes[:3])
            print(f"  {ax}向墙 {ax}∈[{plo:.1f},{phi:.1f}] 面积{area:.0f}m² 洞: {hs if hs else '无'}")


def render_views(name, path):
    if not os.path.exists(path):
        return
    v, f = load_obj(path)
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    size = 420
    tag = {"内间(开口抠像)": "inner", "外间(右缘裁剪)": "outer", "外间(全图挖空)": "outerm"}[name]
    for ax_cam, fname in [(0, "fromPosX"), (0, "fromNegX"), (2, "fromPosZ"), (2, "fromNegZ"), (1, "top")]:
        sign = 1 if "Pos" in fname else -1
        view = np.zeros(3)
        view[ax_cam] = sign
        facing = -(n @ view)
        depth = c @ view
        u_ax, w_ax = (2, 1) if ax_cam == 0 else ((0, 2) if ax_cam == 1 else (0, 1))
        su, sw = v[:, u_ax], v[:, w_ax]
        pad = 20
        span = max(su.max() - su.min(), sw.max() - sw.min())
        sc = (size - 2 * pad) / span
        px = (su - su.min()) * sc + pad
        py = (sw.max() - sw) * sc + pad
        img = Image.new("RGB", (size, size), (16, 18, 24))
        dr = ImageDraw.Draw(img)
        for i in np.argsort(depth):
            s = abs(facing[i]) * 0.7 + 0.3
            g = int(35 + 195 * s)
            pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
            dr.polygon(pts, fill=(int(g * 0.92), int(g * 0.96), g))
        dr.text((8, 6), f"{tag}_{fname}", fill=(255, 220, 90))
        out = BASE + rf"\polyview_{tag}_{fname}.png"
        img.save(out)
    print(f"  渲染: polyview_{tag}_*.png")


for nm, pth in MODELS:
    analyze(nm, pth)
    render_views(nm, pth)
