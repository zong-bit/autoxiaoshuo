r"""聚类检测真实墙线 + 沿墙线缺口分析.

y=1.2m 截面 -> 线段按朝向分两组(近X向/近Z向) -> 各自的固定坐标聚类成墙线 -> 沿墙线采样找缺口.
"""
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

def slice_segments(v, f, c):
    tv = v[:, 1]
    sign = tv < c
    segs = []
    for tri in f:
        s = sign[tri]
        if s[0] == s[1] == s[2]:
            continue
        pts = []
        for i in range(3):
            j = (i + 1) % 3
            if s[i] != s[j]:
                p0, p1 = v[tri[i]], v[tri[j]]
                t = (c - p0[1]) / (p1[1] - p0[1] + 1e-15)
                pts.append(p0 + (p1 - p0) * t)
        if len(pts) >= 2:
            segs.append((pts[0][[0, 2]], pts[1][[0, 2]]))
    return np.array(segs) if segs else np.zeros((0, 2, 2))

def cluster_lines(vals, lens, binw=0.15, min_frac=0.03):
    """按固定坐标聚类, 返回 [(坐标, 总长度)] 按长度降序."""
    if not len(vals):
        return []
    lo, hi = min(vals), max(vals)
    nb = int((hi - lo) / binw) + 1
    hist = np.zeros(nb)
    for val, ln in zip(vals, lens):
        b = int((val - lo) / binw)
        hist[b] += ln
    total = hist.sum()
    out = []
    for b in np.argsort(hist)[::-1]:
        if hist[b] < total * min_frac:
            continue
        m = np.abs(np.array(vals) - (lo + (b + 0.5) * binw)) < binw * 1.5
        coord = float(np.average(np.array(vals)[m], weights=np.array(lens)[m]))
        out.append((coord, float(np.array(lens)[m].sum())))
    return out

def main(path, name, c=1.2, sample=0.08, tol=0.3):
    v, f = load_obj(path)
    segs = slice_segments(v, f, c)
    print(f"\n== {name} (y={c}m) ==")
    if not len(segs):
        print("  截面无几何")
        return
    d = segs[:, 1] - segs[:, 0]
    L = np.hypot(d[:, 0], d[:, 1])
    ang = np.degrees(np.arctan2(d[:, 1], d[:, 0]))  # 0=+x向, 90=+z向
    longm = L > 0.1
    xpar = longm & (np.abs(((ang + 45) % 180) - 45) > 30)   # 近X向墙(固定z)
    zpar = longm & (np.abs(((ang + 45) % 180) - 45) < 60 - 30 + 15)  # 近Z向墙(固定x)
    zpar = longm & (np.abs(((ang + 45) % 180) - 135) > 30) & ~xpar
    allp = segs.reshape(-1, 2)

    for tag, mask, fixax in [("Z向墙(固定x)", zpar, 0), ("X向墙(固定z)", xpar, 1)]:
        if mask.sum() < 4:
            print(f"  {tag}: 截面段不足")
            continue
        vals = segs[mask].mean(axis=1)[:, fixax]
        lens = L[mask]
        lines = cluster_lines(vals, lens)
        for coord, totlen in lines[:4]:
            o_ax = 1 - fixax
            near_fix = np.abs(allp[:, fixax] - coord) < tol
            onear = np.abs(allp[:, o_ax] - np.array([allp[near_fix][:, o_ax].min(), allp[near_fix][:, o_ax].max()]).mean())
            olo, ohi = allp[near_fix][:, o_ax].min(), allp[near_fix][:, o_ax].max()
            covered = []
            t = olo
            while t <= ohi:
                o_near = np.abs(allp[:, o_ax] - t) < sample * 2
                covered.append((near_fix & o_near).any())
                t += sample
            gaps = []
            i = 0
            while i < len(covered):
                if not covered[i]:
                    j = i
                    while j < len(covered) and not covered[j]:
                        j += 1
                    if j - i >= 4:
                        gaps.append((olo + i * sample, olo + (j - 1) * sample))
                    i = j
                else:
                    i += 1
            wall_len = ohi - olo
            gs = "; ".join(f"[{g[0]:.1f}~{g[1]:.1f}]宽{g[1]-g[0]:.1f}m" for g in gaps)
            ax = "x" if fixax == 0 else "z"
            oax = "z" if fixax == 0 else "x"
            print(f"  {tag} {ax}={coord:.1f} ({oax}∈[{olo:.1f},{ohi:.1f}]长{wall_len:.1f}m): {'缺口 ' + gs if gs else '无缺口'}")

BASE = r"W:\data\uploads\worldmirror_scene"
for name, label in [
    ("poly_outer_room_v4", "外间v4(扩图)"),
    ("poly_inner_room_v3", "内间v3(扩图)"),
]:
    main(BASE + "\\" + name + ".obj", label)
