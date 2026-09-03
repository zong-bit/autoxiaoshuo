import numpy as np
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

def hole_in_wall(v, f, axis, plane_lo, plane_hi, label, res=80):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    sel = (np.abs(n[:, axis]) > 0.72) & (c[:, axis] >= plane_lo) & (c[:, axis] <= plane_hi)
    u, w = (2, 1) if axis == 0 else (0, 1)
    U, W = c[sel][:, u], c[sel][:, w]
    u0, u1, w0, w1 = U.min(), U.max(), W.min(), W.max()
    grid = np.zeros((res, res), bool)
    uc = ((U - u0) / (u1 - u0 + 1e-9) * (res - 1)).astype(int)
    wc = ((W - w0) / (w1 - w0 + 1e-9) * (res - 1)).astype(int)
    grid[wc, uc] = True
    g2 = grid.copy()
    g2[1:, :] |= grid[:-1, :]; g2[:-1, :] |= grid[1:, :]
    g2[:, 1:] |= grid[:, :-1]; g2[:, :-1] |= grid[:, 1:]
    un = ('z' if u == 2 else 'x')
    print(f"\n{label}: {sel.sum()}面 覆盖率{g2.mean():.0%}")
    print(f"  墙bbox: {un}{u0:.2f}~{u1:.2f} ({u1-u0:.2f}m), y {w0:.2f}~{w1:.2f} ({w1-w0:.2f}m)")
    vis = np.zeros_like(g2)
    holes = []
    H, Wd = g2.shape
    for r in range(H):
        for col in range(Wd):
            if not g2[r, col] and not vis[r, col]:
                q = deque([(r, col)]); vis[r, col] = True; cells = []
                while q:
                    rr, cc2 = q.popleft(); cells.append((rr, cc2))
                    for dr, dc in ((1,0),(-1,0),(0,1),(0,-1)):
                        nr, nc = rr + dr, cc2 + dc
                        if 0 <= nr < H and 0 <= nc < Wd and not g2[nr, nc] and not vis[nr, nc]:
                            vis[nr, nc] = True; q.append((nr, nc))
                if len(cells) > 4:
                    rs = [x[0] for x in cells]; cs = [x[1] for x in cells]
                    wlo = w0 + min(rs)/(res-1)*(w1-w0); whi = w0 + max(rs)/(res-1)*(w1-w0)
                    ulo = u0 + min(cs)/(res-1)*(u1-u0); uhi = u0 + max(cs)/(res-1)*(u1-u0)
                    holes.append((len(cells), ulo, uhi, wlo, whi))
    holes.sort(reverse=True)
    for h in holes[:8]:
        print(f"  洞: {h[0]:4d}格  {un}{h[1]:.2f}~{h[2]:.2f}  y{h[3]:.2f}~{h[4]:.2f}  宽{h[2]-h[1]:.2f} 高{h[4]-h[3]:.2f}")
    return holes

base = r"W:\data\uploads\worldmirror_scene"
vi, fi = load_obj(base + r"\split_inner_room.obj")
vo, fo = load_obj(base + r"\split_outer_room.obj")

print("========== 内间 前墙(带门洞) ==========")
hi = hole_in_wall(vi, fi, 0, -6.05, -5.30, "内间前墙 x∈[-6.05,-5.30]")
print("\n========== 内间 后墙 ==========")
hole_in_wall(vi, fi, 0, 3.10, 3.70, "内间后墙 x∈[3.10,3.70]")
print("\n========== 外间 左墙(卷帘门墙) ==========")
ho = hole_in_wall(vo, fo, 2, -5.25, -4.80, "外间左墙 z∈[-5.25,-4.80]")
print("\n========== 外间 远墙 ==========")
hole_in_wall(vo, fo, 0, 6.20, 6.85, "外间远墙 x∈[6.20,6.85]")
