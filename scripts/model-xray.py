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

def depth_axis(v, f, axis, sign, res=240):
    """沿axis方向投影, 返回最近表面深度. axis:0=x,1=y,2=z. sign:+1看-轴, -1看+轴."""
    d = v[:, axis]
    u_ax, w_ax = {(0, 1): (2, 1), (0, -1): (2, 1), (1, 1): (0, 2), (1, -1): (0, 2), (2, 1): (0, 1), (2, -1): (0, 1)}[(axis, sign)]
    u, w = v[:, u_ax], v[:, w_ax]
    umin, umax, wmin, wmax = u.min(), u.max(), w.min(), w.max()
    uc = (u - umin) / (umax - umin + 1e-9) * (res - 1)
    wc = (wmax - w) / (wmax - wmin + 1e-9) * (res - 1)
    dd = d * (-sign)  # 越小越近
    buf = np.full((res, res), np.inf)
    for tri in f:
        pu, pw, pd = uc[tri], wc[tri], dd[tri]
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
    return buf

base = r"W:\data\uploads\worldmirror_scene"
vi, fi = load_obj(base + r"\split_inner_room.obj")

print("== 内间模型 六方向表面深度分布 ==")
for axis, name in [(0, "x"), (1, "y"), (2, "z")]:
    for sign, sname in [(-1, "+" + name), (1, "-" + name)]:
        buf = depth_axis(vi, fi, axis, sign)
        fin = np.isfinite(buf)
        # 深度直方图(实际坐标)
        dvals = -buf * (-sign) * -1  # 还原
        real = buf * (-sign)
        hist, edges = np.histogram(real[fin], bins=10)
        top = [(f"{edges[i]:.1f}~{edges[i+1]:.1f}", int(hist[i])) for i in np.argsort(hist)[::-1][:3]]
        print(f"看{'+' if sign==-1 else '-'}{name}面: 覆盖{fin.mean():.0%} 深度主要区间{top}")

# 前表面(-x向)按 (z,y) 分块的深度, 找门洞凹陷
print("\n== -x面 前表面深度 12x8 网格 (值=最浅x深度, 墙面≈-5.84, 越大越凹) ==")
buf = depth_axis(vi, fi, 0, 1)
vz, vy = vi[:, 2], vi[:, 1]
zmin, zmax, ymin, ymax = vz.min(), vz.max(), vy.min(), vy.max()
res = buf.shape[0]
for gy in range(8):
    row = []
    for gz in range(12):
        r0, r1 = int((7 - gy) / 8 * (res - 1)), int((8 - gy) / 8 * (res - 1))
        c0, c1 = int(gz / 12 * (res - 1)), int((gz + 1) / 12 * (res - 1))
        blk = buf[r0:r1, c0:c1]
        fin = np.isfinite(blk)
        row.append(f"{np.median(blk[fin]):6.2f}" if fin.any() else "  ---")
    print("  " + " ".join(row))
print("  (列: z从-4.5到+5.5, 行: y从8.7到-0.7)")
