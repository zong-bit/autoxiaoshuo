r"""对比4个外间候选模型的墙体完整性 + 自动定位门洞."""
import numpy as np

MODELS = {
    "outer(orig黑门洞)": r"W:\data\uploads\worldmirror_scene\poly_outer_room.obj",
    "matte(NO_FILL)":  r"W:\data\uploads\worldmirror_scene\poly_outer_room_matte.obj",
    "m2(混合填洞)":     r"W:\data\uploads\worldmirror_scene\poly_outer_room_m2.obj",
    "v5(暗化门洞)":     r"W:\data\uploads\worldmirror_scene\poly_outer_room_v5.obj",
}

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

def wall_grid(tri, axis, val, tol=0.5, W=60, H=24):
    """axis: 'x'/'z' 墙面 val: 平面坐标; 返回占用栅格(y行 x 另一水平轴列)."""
    ai = 0 if axis == "x" else 2
    oi = 2 if axis == "x" else 0
    c = tri.mean(1)
    sel = np.abs(c[:, ai] - val) < tol
    pts = tri[sel]
    if not len(pts):
        return None, sel.sum()
    ys = pts[:, :, 1].ravel()
    os_ = pts[:, :, oi].ravel()
    y0, y1 = 0.0, ys.max()
    o0, o1 = os_.min(), os_.max()
    grid = np.zeros((H, W), bool)
    for t in pts:
        pu = (t[:, oi] - o0) / (o1 - o0) * (W - 1)
        pw = (t[:, 1] - y0) / (y1 - y0) * (H - 1)
        c0, r0 = max(int(pu.min()), 0), max(int(pw.min()), 0)
        c1, r1 = min(int(np.ceil(pu.max())), W - 1), min(int(np.ceil(pw.max())), H - 1)
        if c1 < c0 or r1 < r0:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        x0_, y0_, x1_, y1_, x2_, y2_ = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1_ - y2_) * (x0_ - x2_) + (x2_ - x1_) * (y0_ - y2_)
        if abs(den) < 1e-9:
            continue
        l0 = ((y1_ - y2_) * (cc - x2_) + (x2_ - x1_) * (rr - y2_)) / den
        l1 = ((y2_ - y0_) * (cc - x2_) + (x0_ - x2_) * (rr - y2_)) / den
        grid[r0:r1 + 1, c0:c1 + 1][(l0 >= -0.05) & (l1 >= -0.05) & (1 - l0 - l1 >= -0.05)] = True
    return grid, sel.sum()

for name, path in MODELS.items():
    v, f = load_obj(path)
    tri = v[f]
    print(f"\n{'='*70}\n{name}: v={len(v)} f={len(f)} x[{v[:,0].min():.1f},{v[:,0].max():.1f}] "
          f"y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")
    for axis, val, label in [
        ("x", v[:, 0].min() + 0.4, "-x墙(左)"),
        ("x", v[:, 0].max() - 0.4, "+x墙(右)"),
        ("z", v[:, 2].min() + 0.4, "-z墙(前)"),
        ("z", v[:, 2].max() - 0.4, "+z墙(后)"),
    ]:
        grid, ntri = wall_grid(tri, axis, val)
        if grid is None:
            print(f"  {label}: 无几何")
            continue
        occ = grid.mean()
        # 门洞检测: 占用率>15%的墙, 找连续空缺带
        print(f"  {label}: 占用{occ:.0%} ({ntri}面)")
        if occ > 0.15:
            print("      " + "\n      ".join(
                "".join("#" if grid[r, c] else "." for c in range(grid.shape[1]))
                for r in range(grid.shape[0] - 1, -1, -1)))
