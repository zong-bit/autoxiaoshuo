r"""端墙 XY 占用栅格 ASCII 图: 直接看墙上洞的形状/位置/尺寸."""
import sys
import numpy as np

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
    return np.array(verts), np.array(faces)

def rasterize(tris, ext, res_w=96, res_h=40):
    u0, u1, w0, w1 = ext
    grid = np.zeros((res_h, res_w), bool)
    for t in tris:
        pu = (t[:, 0] - u0) / (u1 - u0) * (res_w - 1)
        pw = (t[:, 1] - w0) / (w1 - w0) * (res_h - 1)
        c0, r0 = max(int(pu.min()), 0), max(int(pw.min()), 0)
        c1, r1 = min(int(np.ceil(pu.max())), res_w - 1), min(int(np.ceil(pw.max())), res_h - 1)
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
        grid[r0:r1 + 1, c0:c1 + 1][(l0 >= -0.05) & (l1 >= -0.05) & (l2 >= -0.05)] = True
    return grid

def show(name, tris, ext, axis, coord):
    W, H = 96, 40
    grid = rasterize(tris, ext, W, H)
    print(f"\n== {name} {axis}={coord:.1f} 面{len(tris)} 占用率{grid.mean():.0%} ==")
    u0, u1, w0, w1 = ext
    print("      " + "".join("|" if abs((u0 + cc / (W - 1) * (u1 - u0)) - round(u0 + cc / (W - 1) * (u1 - u0))) < 0.05 and round(u0 + cc / (W - 1) * (u1 - u0)) % 2 == 0 else " " for cc in range(W)))
    for r in range(H - 1, -1, -1):
        wv = w0 + r / (H - 1) * (w1 - w0)
        line = "".join("#" if grid[r, cc] else "." for cc in range(W))
        print(f"{wv:5.1f} {line}")

BASE = r"W:\data\uploads\worldmirror_scene"
model = sys.argv[1] if len(sys.argv) > 1 else "poly_outer_room_v4"
v, f = load_obj(BASE + "\\" + model + ".obj")
tri = v[f]
c = tri.mean(1)
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
print(f"模型 {model}: x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")

for ax, axname in [(2, "z"), (0, "x")]:
    sel = np.abs(n[:, ax]) > 0.5
    if sel.sum() < 20:
        continue
    off = c[sel, ax]
    lo, hi = off.min(), off.max()
    bins = np.linspace(lo, hi, 50)
    area = np.linalg.norm(np.cross(tri[sel][:, 1] - tri[sel][:, 0], tri[sel][:, 2] - tri[sel][:, 0]), axis=1) / 2
    hist, edges = np.histogram(off, bins=bins, weights=area)
    for bidx in np.argsort(hist)[::-1][:2]:
        if hist[bidx] < area.sum() * 0.05:
            continue
        wall_c = float(off[(off >= edges[bidx]) & (off < edges[bidx + 1])].mean())
        near = sel & (np.abs(c[:, ax] - wall_c) < 0.25) & (np.abs(n[:, ax]) > 0.5)
        a1, a2 = [i for i in range(3) if i != ax]
        pts = tri[near]
        ext = (v[:, a1].min(), v[:, a1].max(), v[:, a2].min(), v[:, a2].max())
        an = "xyz"
        show(f"{model}", pts, ext, axname, wall_c)
