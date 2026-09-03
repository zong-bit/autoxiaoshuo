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
    return np.array(verts, dtype=np.float64), np.array(faces)

def wall_planes(v, f, axis, label):
    """axis: 0=x, 2=z. 找法线沿axis的面, 按平面偏移聚类."""
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(n, axis=1) / 2
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    sel = np.abs(n[:, axis]) > 0.72
    print(f"\n-- {label} {('x' if axis==0 else 'z')}向面: {sel.sum()}个, 面积合计{area[sel].sum():.1f}m²")
    if not sel.any():
        return
    off = c[sel, axis]
    a = area[sel]
    # 直方图找平面峰
    lo, hi = off.min(), off.max()
    bins = np.linspace(lo, hi, 41)
    hist, edges = np.histogram(off, bins=bins, weights=a)
    for i in np.argsort(hist)[::-1][:6]:
        if hist[i] < a.sum() * 0.03:
            continue
        m = (off >= edges[i]) & (off < edges[i + 1])
        fi = np.where(sel)[0][m]
        print(f"  平面 {axis}∈[{edges[i]:.2f},{edges[i+1]:.2f}] 面积{hist[i]:.1f}m²  "
              f"y范围{c[fi,1].min():.2f}~{c[fi,1].max():.2f}  "
              f"{'z' if axis==0 else 'x'}范围{c[fi,2 if axis==0 else 0].min():.2f}~{c[fi,2 if axis==0 else 0].max():.2f}  "
              f"法线{'+' if n[fi, axis].mean()>0 else '-'}")

def hole_in_wall(v, f, axis, plane_lo, plane_hi, label):
    """axis面在[plane_lo,plane_hi]内, 在墙平面2D网格上找洞(墙覆盖bbox内的最大空矩形)."""
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    sel = (np.abs(n[:, axis]) > 0.72) & (c[:, axis] >= plane_lo) & (c[:, axis] <= plane_hi)
    if sel.sum() < 10:
        print(f"{label}: 面太少")
        return
    u, w = (2, 1) if axis == 0 else (0, 1)  # 墙内坐标: z或x, 以及y
    U, W = c[sel][:, u], c[sel][:, w]
    res = 60
    u0, u1, w0, w1 = U.min(), U.max(), W.min(), W.max()
    grid = np.zeros((res, res), bool)
    uc = ((U - u0) / (u1 - u0 + 1e-9) * (res - 1)).astype(int)
    wc = ((W - w0) / (w1 - w0 + 1e-9) * (res - 1)).astype(int)
    grid[wc, uc] = True
    # 膨胀一圈容忍网格缝隙
    g2 = grid.copy()
    g2[1:, :] |= grid[:-1, :]
    g2[:-1, :] |= grid[1:, :]
    g2[:, 1:] |= grid[:, :-1]
    g2[:, :-1] |= grid[:, 1:]
    cov = g2.mean()
    print(f"\n{label}: 平面{axis}∈[{plane_lo:.2f},{plane_hi:.2f}] {sel.sum()}面 覆盖率{cov:.0%}")
    print(f"  墙bbox: u({'z' if u==2 else 'x'}){u0:.2f}~{u1:.2f} ({u1-u0:.2f}m), y {w0:.2f}~{w1:.2f} ({w1-w0:.2f}m)")
    # 找空洞: 覆盖bbox内未覆盖的连通块
    from collections import deque
    vis = np.zeros_like(g2)
    holes = []
    H, Wd = g2.shape
    for r in range(H):
        for col in range(Wd):
            if not g2[r, col] and not vis[r, col]:
                q = deque([(r, col)])
                vis[r, col] = True
                cells = []
                while q:
                    rr, cc2 = q.popleft()
                    cells.append((rr, cc2))
                    for dr, dc in ((1,0),(-1,0),(0,1),(0,-1)):
                        nr, nc = rr + dr, cc2 + dc
                        if 0 <= nr < H and 0 <= nc < Wd and not g2[nr, nc] and not vis[nr, nc]:
                            vis[nr, nc] = True
                            q.append((nr, nc))
                if len(cells) > res * res * 0.005:
                    rs = [x[0] for x in cells]
                    cs = [x[1] for x in cells]
                    wlo, whi = w0 + min(rs) / (res - 1) * (w1 - w0), w0 + max(rs) / (res - 1) * (w1 - w0)
                    ulo, uhi = u0 + min(cs) / (res - 1) * (u1 - u0), u0 + max(cs) / (res - 1) * (u1 - u0)
                    holes.append((len(cells), ulo, uhi, wlo, whi))
    holes.sort(reverse=True)
    for h in holes[:6]:
        print(f"  洞: {h[0]}格  u({('z' if u==2 else 'x')}){h[1]:.2f}~{h[2]:.2f}  y{h[3]:.2f}~{h[4]:.2f}  宽{h[2]-h[1]:.2f} 高{h[4]-h[3]:.2f}")

base = r"W:\data\uploads\worldmirror_scene"
for name, path in [("外间", base + r"\split_outer_room.obj"), ("内间", base + r"\split_inner_room.obj")]:
    v, f = load_obj(path)
    print(f"\n===== {name} {v.shape[0]}顶点 {f.shape[0]}面  bbox x{v[:,0].min():.2f}~{v[:,0].max():.2f} y{v[:,1].min():.2f}~{v[:,1].max():.2f} z{v[:,2].min():.2f}~{v[:,2].max():.2f}")
    wall_planes(v, f, 0, name)
    wall_planes(v, f, 2, name)
