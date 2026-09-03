r"""m2 外间模型: -x 墙(图片左侧, 门洞所在)占用栅格 + 360度射线扫描."""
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

v, f = load_obj(r"W:\data\uploads\worldmirror_scene\poly_outer_room_m2.obj")
tri = v[f]
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
c = tri.mean(1)

print(f"m2: x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")

# -x 墙: 法线朝-x 且 x 靠近 xmin
for xcut in [v[:, 0].min() + 0.5]:
    sel = (np.abs(c[:, 0] - xcut) < 0.6) & (n[:, 0] < -0.5)
    pts = tri[sel]
    if not len(pts):
        print(f"  -x墙 无几何")
        continue
    z0, z1 = v[:, 2].min(), v[:, 2].max()
    y0, y1 = 0.0, v[:, 1].max()
    W, H = 78, 30
    grid = np.zeros((H, W), bool)
    for t in pts:
        pu = (t[:, 2] - z0) / (z1 - z0) * (W - 1)
        pw = (t[:, 1] - y0) / (y1 - y0) * (H - 1)
        cc0, rr0 = max(int(pu.min()), 0), max(int(pw.min()), 0)
        cc1, rr1 = min(int(np.ceil(pu.max())), W - 1), min(int(np.ceil(pw.max())), H - 1)
        if cc1 < cc0 or rr1 < rr0:
            continue
        cc, rr = np.meshgrid(np.arange(cc0, cc1 + 1), np.arange(rr0, rr1 + 1))
        x0_, y0_, x1_, y1_, x2_, y2_ = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1_ - y2_) * (x0_ - x2_) + (x2_ - x1_) * (y0_ - y2_)
        if abs(den) < 1e-9:
            continue
        l0 = ((y1_ - y2_) * (cc - x2_) + (x2_ - x1_) * (rr - y2_)) / den
        l1 = ((y2_ - y0_) * (cc - x2_) + (x0_ - x2_) * (rr - y2_)) / den
        l2 = 1 - l0 - l1
        grid[rr0:rr1 + 1, cc0:cc1 + 1][(l0 >= -0.05) & (l1 >= -0.05) & (l2 >= -0.05)] = True
    print(f"\n== -x墙 (x≈{xcut:.1f}, 面{sel.sum()}) z[{z0:.1f},{z1:.1f}] y[{y0:.1f},{y1:.1f}] 占用{grid.mean():.0%} ==")
    print("      " + "".join("|" if abs((z0 + cc / (W - 1) * (z1 - z0)) - round(z0 + cc / (W - 1) * (z1 - z0))) < 0.06 and round(z0 + cc / (W - 1) * (z1 - z0)) % 2 == 0 else " " for cc in range(W)))
    for r in range(H - 1, -1, -1):
        yv = y0 + r / (H - 1) * (y1 - y0)
        print(f"{yv:5.1f} " + "".join("#" if grid[r, cc] else "." for cc in range(W)))

# 360度射线
def ray_hit(o, d, tmax=25.0):
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    p = np.cross(d, e2)
    det = np.einsum("ij,ij->i", e1, p)
    ok = np.abs(det) > 1e-9
    inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
    tvec = o - tri[:, 0]
    u = np.einsum("ij,ij->i", tvec, p) * inv
    q = np.cross(tvec, e1)
    vv = np.einsum("j,ij->i", d, q) * inv
    t = np.einsum("ij,ij->i", e2, q) * inv
    valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.05) & (t < tmax)
    return bool(valid.any())

cx, cz = 1.8, 2.0
print(f"\n== 360度射线 (中心 {cx},{cz}) y=1.2: '#'=被挡 '.'=开放 ==")
for y in [0.6, 1.2, 1.8]:
    row = ""
    for deg in range(0, 360, 5):
        a = np.radians(deg)
        d = np.array([np.cos(a), 0.0, np.sin(a)])
        row += "#" if ray_hit(np.array([cx, y, cz]), d) else "."
    print(f"  y={y:3.1f} {row}")
print("  (每格5度, 从0=+x 到355; 90=+z, 180=-x, 270=-z)")
