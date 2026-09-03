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

def depth_map_from(v, f, res=300):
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
    # 转回真实(y,z)坐标: 行r -> y, 列c -> z
    ys = wmax - (np.arange(res) / (res - 1)) * (wmax - wmin)
    zs = umin + (np.arange(res) / (res - 1)) * (umax - umin)
    return buf, ys, zs

base = r"W:\data\uploads\worldmirror_scene"

# ---- 外间: 近处门墙残段 ----
v, f = load_obj(base + r"\split_outer_room.obj")
buf, ys, zs = depth_map_from(v, f)
fin = np.isfinite(buf)
near = fin & (buf < -2.5)
print("== 外间模型 ==")
print(f"近墙残段(x<-2.5): {near.sum()}px / {fin.sum()}px")
if near.any():
    rr, cc = np.where(near)
    print(f"  y范围: {ys[rr].min():.2f} ~ {ys[rr].max():.2f}")
    print(f"  z范围: {zs[cc].min():.2f} ~ {zs[cc].max():.2f}")
    print(f"  深度x: {buf[near].min():.2f} ~ {buf[near].max():.2f}")
    # z方向的分布（墙残段在哪一侧）
    hist = np.histogram(zs[cc], bins=8)[0]
    print(f"  z分布: {list(hist)}  (z总范围 {zs.min():.1f}~{zs.max():.1f})")
# 整体深度图的z方向近处占比
for zlo, zhi in [(-5.3, -3), (-3, -1), (-1, 1), (1, 3), (3, 4.9)]:
    m = fin & (zs >= zlo) & (zs <= zhi)
    if m.sum():
        print(f"  z∈[{zlo},{zhi}]: 近处(x<0)占 {((m & (buf < 0)).sum() / m.sum()):.0%}, 中位深度 {np.median(buf[m]):.2f}")

# ---- 内间: 前墙门洞浮雕 ----
v2, f2 = load_obj(base + r"\split_inner_room.obj")
buf2, ys2, zs2 = depth_map_from(v2, f2)
fin2 = np.isfinite(buf2)
print("\n== 内间模型 ==")
xv = buf2[fin2]
print(f"前表面深度: 中位 {np.median(xv):.2f}, 5%分位 {np.percentile(xv,5):.2f}, 95%分位 {np.percentile(xv,95):.2f}")
# 门洞浮雕: 比墙面深(大)的区域
wall = np.percentile(xv, 30)
for thr in [wall + 0.2, wall + 0.4, wall + 0.6]:
    m = fin2 & (buf2 > thr)
    if m.any():
        rr, cc = np.where(m)
        print(f"  深{thr:.2f}以远: {m.sum()}px, y {ys2[rr].min():.2f}~{ys2[rr].max():.2f}, z {zs2[cc].min():.2f}~{zs2[cc].max():.2f}")
# y方向分层看前表面深度
for ylo, yhi in [(-0.7, 1), (1, 3), (3, 5), (5, 7), (7, 8.7)]:
    m = fin2 & (ys2 >= ylo) & (ys2 <= yhi)
    if m.sum():
        print(f"  y∈[{ylo},{yhi}]: 中位深度 {np.median(buf2[m]):.2f}, 90%分位 {np.percentile(buf2[m],90):.2f}")
# z方向分层
for zlo, zhi in [(-4.5, -2.5), (-2.5, -0.5), (-0.5, 1.5), (1.5, 3.5), (3.5, 5.6)]:
    m = fin2 & (zs2 >= zlo) & (zs2 <= zhi)
    if m.sum():
        print(f"  z∈[{zlo},{zhi}]: 中位深度 {np.median(buf2[m]):.2f}, 90%分位 {np.percentile(buf2[m],90):.2f}")
