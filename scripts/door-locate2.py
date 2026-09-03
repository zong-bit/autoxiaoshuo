r"""多墙扫描: 每个轴向找前4面主墙, 逐一投影栅格化找从地面起的洞(门洞)."""
import sys
import numpy as np
from PIL import Image, ImageDraw
from collections import deque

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

def find_holes(grid, ext, min_cells=40):
    res = grid.shape[0]
    g2 = grid.copy()
    g2[1:, :] |= grid[:-1, :]
    g2[:-1, :] |= grid[1:, :]
    g2[:, 1:] |= grid[:, :-1]
    g2[:, :-1] |= grid[:, 1:]
    vis = np.zeros_like(g2)
    holes = []
    for r in range(res):
        for c in range(res):
            if not g2[r, c] and not vis[r, c]:
                q = deque([(r, c)])
                vis[r, c] = True
                cells = []
                while q:
                    rr, cc = q.popleft()
                    cells.append((rr, cc))
                    for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        nr, nc = rr + dr, cc + dc
                        if 0 <= nr < res and 0 <= nc < res and not g2[nr, nc] and not vis[nr, nc]:
                            vis[nr, nc] = True
                            q.append((nr, nc))
                if len(cells) > min_cells:
                    rs = [x[0] for x in cells]
                    cs = [x[1] for x in cells]
                    u0, u1, w0, w1 = ext
                    holes.append((len(cells),
                                  u0 + min(cs) / (res - 1) * (u1 - u0), u0 + max(cs) / (res - 1) * (u1 - u0),
                                  w0 + min(rs) / (res - 1) * (w1 - w0), w0 + max(rs) / (res - 1) * (w1 - w0)))
    holes.sort(reverse=True)
    return holes

def rasterize(pts, ext, a1, a2, res=200):
    u0, u1, w0, w1 = ext
    grid = np.zeros((res, res), bool)
    for tri_pts in pts:
        pu = (tri_pts[:, a1] - u0) / (u1 - u0) * (res - 1)
        pw = (tri_pts[:, a2] - w0) / (w1 - w0) * (res - 1)
        c0, r0 = max(int(np.floor(pu.min())), 0), max(int(np.floor(pw.min())), 0)
        c1, r1 = min(int(np.ceil(pu.max())), res - 1), min(int(np.ceil(pw.max())), res - 1)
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
        inside = (l0 >= -0.05) & (l1 >= -0.05) & (l2 >= -0.05)
        grid[r0:r1 + 1, c0:c1 + 1][inside] = True
    return grid

def main(path, name):
    v, f = load_obj(path)
    print(f"\n===== {name} =====")
    print(f"bbox x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(n, axis=1) / 2
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    for fix_axis, axname in [(0, "x"), (2, "z")]:
        sel = np.abs(n[:, fix_axis]) > 0.8
        if sel.sum() < 20:
            continue
        off = c[sel, fix_axis]
        a = area[sel]
        lo, hi = off.min(), off.max()
        bins = np.linspace(lo, hi, 60)
        hist, edges = np.histogram(off, bins=bins, weights=a)
        shown = 0
        for bidx in np.argsort(hist)[::-1]:
            if hist[bidx] < a.sum() * 0.02 or shown >= 4:
                break
            wall_x = float(off[(off >= edges[bidx]) & (off < edges[bidx + 1])].mean())
            near = sel & (np.abs(c[:, fix_axis] - wall_x) < 0.2)
            fi = np.where(near)[0]
            a1, a2 = [i for i in range(3) if i != fix_axis]
            pts = v[f[fi]]
            u = pts[:, :, a1].reshape(-1)
            w = pts[:, :, a2].reshape(-1)
            ext = (u.min(), u.max(), w.min(), w.max())
            grid = rasterize(pts, ext, a1, a2)
            holes = find_holes(grid, ext)
            big = [h for h in holes if h[4] - h[3] > 0.8 and h[2] - h[1] > 0.8]
            if not big:
                continue
            shown += 1
            an = "xyz"
            print(f"  {axname}={wall_x:.1f}墙 (面积{hist[bidx]:.0f}m2, {an[a1]}span {ext[1]-ext[0]:.1f}m {an[a2]}span {ext[3]-ext[2]:.1f}m):")
            for cells, ulo, uhi, wlo, whi in big[:3]:
                tag = " [达地面]" if wlo < 0.4 else ""
                print(f"    洞 {an[a1]}[{ulo:.1f},{uhi:.1f}]宽{uhi-ulo:.1f}m {an[a2]}[{wlo:.1f},{whi:.1f}]高{whi-wlo:.1f}m{tag}")

BASE = r"W:\data\uploads\worldmirror_scene"
for name in sys.argv[1:]:
    main(BASE + "\\" + name + ".obj", name)
