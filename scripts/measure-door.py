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

def depth_map(v, f, res=300):
    """从-x方向看: 屏幕横轴z(左-z右+z), 纵轴y(上大), 深度=x(小近)."""
    u, w, d = v[:, 2], v[:, 1], v[:, 0]
    umin, umax = u.min(), u.max()
    wmin, wmax = w.min(), w.max()
    uc = (u - umin) / (umax - umin + 1e-9) * (res - 1)
    wc = (wmax - w) / (wmax - wmin + 1e-9) * (res - 1)
    buf = np.full((res, res), np.inf)
    for tri in f:
        pu, pw, pd = uc[tri], wc[tri], d[tri]
        c0, r0 = int(np.floor(min(pu))), int(np.floor(min(pw)))
        c1, r1 = int(np.ceil(max(pu))), int(np.ceil(max(pw)))
        c0, r0 = max(c0, 0), max(r0, 0)
        c1, r1 = min(c1, res - 1), min(r1, res - 1)
        if c1 < c0 or r1 < r0:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        x0, y0, x1, y1, x2, y2 = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(den) < 1e-12:
            continue
        l0 = ((y1 - y2) * (cc - x2) + (x2 - x1) * (rr - y2)) / den
        l1 = ((y2 - y0) * (cc - x2) + (x0 - x2) * (rr - y2)) / den
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.02) & (l1 >= -0.02) & (l2 >= -0.02)
        if not inside.any():
            continue
        dep = l0 * pd[0] + l1 * pd[1] + l2 * pd[2]
        sub = buf[r0:r1 + 1, c0:c1 + 1]
        upd = inside & (dep < sub)
        sub[upd] = dep[upd]
    zs = umin + (np.arange(res) / (res - 1)) * (umax - umin)
    ys = wmax - (np.arange(res) / (res - 1)) * (wmax - wmin)
    return buf, zs, ys

base = r"W:\data\uploads\worldmirror_scene"

# ============ 内间: 前墙门洞测量 ============
vi, fi = load_obj(base + r"\split_inner_room.obj")
buf, zs, ys = depth_map(vi, fi)
fin = np.isfinite(buf)
wall_x = -5.84  # 前墙深度(此前测得)
see = fin & (buf > wall_x + 0.15)  # 比前墙深 => 透过门洞看到内部
print("== 内间模型 门洞测量 ==")
print(f"透深像素: {see.sum()} / {fin.sum()} ({see.sum()/fin.sum():.1%})")

# 聚类找主洞
from collections import deque
vis = np.zeros_like(see)
H, W = see.shape
clusters = []
for r in range(H):
    for c in range(W):
        if see[r, c] and not vis[r, c]:
            q = deque([(r, c)]); vis[r, c] = True; cells = []
            while q:
                rr, cc = q.popleft(); cells.append((rr, cc))
                for dr, dc in ((1,0),(-1,0),(0,1),(0,-1)):
                    nr, nc = rr + dr, cc + dc
                    if 0 <= nr < H and 0 <= nc < W and see[nr, nc] and not vis[nr, nc]:
                        vis[nr, nc] = True; q.append((nr, nc))
            if len(cells) > 20:
                clusters.append(cells)
clusters.sort(key=len, reverse=True)
for k, cells in enumerate(clusters[:5]):
    rs = [x[0] for x in cells]; cs = [x[1] for x in cells]
    zlo, zhi = zs[min(cs)], zs[max(cs)]
    ylo, yhi = ys[max(rs)], ys[min(rs)]
    print(f"洞{k}: {len(cells)}px  z {zlo:.2f}~{zhi:.2f} (宽{zhi-zlo:.2f})  y {ylo:.2f}~{yhi:.2f} (高{yhi-ylo:.2f})")

# 门洞内的可见深度分布 (确认是房间内部)
if clusters:
    cells = clusters[0]
    deps = [buf[r, c] for r, c in cells]
    print(f"主洞内可见深度: {np.min(deps):.2f} ~ {np.max(deps):.2f}, 中位 {np.median(deps):.2f}")
    # 主洞在墙跨度中的位置
    wall_z = vi[:, 2]
    print(f"内间前墙z跨度: {wall_z.min():.2f}~{wall_z.max():.2f}")
    rs = [x[0] for x in cells]; cs = [x[1] for x in cells]
    zlo, zhi = zs[min(cs)], zs[max(cs)]
    wzlo, wzhi = wall_z.min(), wall_z.max()
    print(f"门洞中心z={0.5*(zlo+zhi):.2f} 位于墙跨度 {(0.5*(zlo+zhi)-wzlo)/(wzhi-wzlo):.0%} 处")
    print(f"门洞边缘距墙右端(z=5.51): {wzhi-zhi:.2f}, 距墙左端(z=-4.44): {zlo-wzlo:.2f}")
