r"""数值检测水平截面上的墙体缺口(门洞).

对每个模型: 取 y=1.2m 截面线段, 找到平面轮廓的四条主墙线(基于截面线段的密度聚类),
沿每条墙线采样, 检查附近是否有几何(门洞=缺口). 输出缺口位置和宽度.
"""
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

def main(path, name, c=1.2, tol=0.25, sample=0.08):
    v, f = load_obj(path)
    segs = slice_segments(v, f, c)
    print(f"\n== {name} (y={c}m, {len(segs)}段) ==")
    print(f"bbox x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")
    if not len(segs):
        print("  截面无几何")
        return
    xlo, xhi = v[:, 0].min(), v[:, 0].max()
    zlo, zhi = v[:, 2].min(), v[:, 2].max()
    # 四条候选墙线: x=xlo(左), x=xhi(右), z=zlo(前), z=zhi(后)
    walls = [
        ("左墙 x=%.1f" % xlo, "x", xlo, ("z", zlo, zhi)),
        ("右墙 x=%.1f" % xhi, "x", xhi, ("z", zlo, zhi)),
        ("前墙 z=%.1f" % zlo, "z", zlo, ("x", xlo, xhi)),
        ("后墙 z=%.1f" % zhi, "z", zhi, ("x", xlo, xhi)),
    ]
    allp = segs.reshape(-1, 2)
    for wname, fixax, fixval, (oax, olo, ohi) in walls:
        near = np.abs(allp[:, 0 if fixax == "x" else 1] - fixval) < tol
        frac = near.sum() / len(allp)
        if frac < 0.02:
            continue
        # 沿墙线采样: 检查采样点附近(垂直墙线 tol 范围内)是否有几何
        os_ax = 1 if fixax == "x" else 0
        covered = []
        t = olo
        while t <= ohi:
            o_near = np.abs(allp[:, os_ax] - t) < sample * 2
            covered.append((near & o_near).any())
            t += sample
        # 找缺口: 连续 False 的区段
        gaps = []
        i = 0
        while i < len(covered):
            if not covered[i]:
                j = i
                while j < len(covered) and not covered[j]:
                    j += 1
                if j - i >= 3:  # 至少3个采样点(≈0.5m)
                    gaps.append((olo + i * sample, olo + (j - 1) * sample))
                i = j
            else:
                i += 1
        wall_len = ohi - olo
        gs = "; ".join(f"[{g[0]:.1f}~{g[1]:.1f}]宽{g[1]-g[0]:.1f}m({(g[1]-g[0])/wall_len*100:.0f}%墙长)" for g in gaps)
        print(f"  {wname} ({oax}∈[{olo:.1f},{ohi:.1f}], 长{wall_len:.1f}m, 截面点占比{frac*100:.0f}%): {'缺口: '+gs if gs else '无缺口'}")

BASE = r"W:\data\uploads\worldmirror_scene"
for name, label in [
    ("poly_outer_room", "外间(右缘裁剪)"),
    ("poly_outer_room_matte", "外间(全图挖空)"),
    ("inner_room_v2", "内间v2(inner_view)"),
    ("poly_inner_room", "内间(多边形抠像)"),
]:
    main(BASE + "\\" + name + ".obj", label)
