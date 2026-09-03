r"""按地板相对高度做剖面+门洞检测(修正版): 自动估地板, 门洞带高度 y_floor+0.3~+2.2
用法: python floor-check.py <obj> [名字]"""
import sys
import numpy as np

obj_path = sys.argv[1]
name = sys.argv[2] if len(sys.argv) > 2 else obj_path.split("\\")[-1]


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


v, f = load_obj(obj_path)
tri = v[f]

# 地板估计: 面法线朝上(|ny|>0.9)且面积贡献大的三角形取加权平均y
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
area = np.linalg.norm(n, axis=1) / 2
ny = n[:, 1] / (np.linalg.norm(n, axis=1) + 1e-12)
up = np.abs(ny) > 0.9
if up.sum() > 10:
    floor = float(np.average(tri[up][:, :, 1].mean(1), weights=area[up]))
else:
    ys = np.sort(v[:, 1])
    floor = float(ys[len(ys) // 20])
print(f"[{name}] 地板y={floor:.2f} 包围盒y[{v[:,1].min():.2f},{v[:,1].max():.2f}] 房高{v[:,1].max()-floor:.2f}m")

b0, b1 = v.min(0), v.max(0)
x0, x1, z0, z1 = b0[0], b1[0], b0[2], b1[2]

# 门洞带射线检测: 从zmin侧沿+z, y取地板+0.3..+2.2, 每列统计打通比例
H, W = 8, 76
e1 = tri[:, 1] - tri[:, 0]
e2 = tri[:, 2] - tri[:, 0]
col_open_frac = np.zeros(W)
col_open_rows = np.zeros((H, W), bool)
for r in range(H):
    y = floor + 0.3 + r / (H - 1) * 1.9
    for c in range(W):
        x = x0 + c / (W - 1) * (x1 - x0)
        o = np.array([x, y, z0 - 3.0])
        d = np.array([0.0, 0.0, 1.0])
        p = np.cross(d, e2)
        det = np.einsum("ij,ij->i", e1, p)
        ok = np.abs(det) > 1e-9
        inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
        tvec = o - tri[:, 0]
        u = np.einsum("ij,ij->i", tvec, p) * inv
        q = np.cross(tvec, e1)
        vv = np.einsum("j,ij->i", d, q) * inv
        t = np.einsum("ij,ij->i", e2, q) * inv
        valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.1) & (t < 6.0)
        col_open_rows[r, c] = not valid.any()
col_open_frac = col_open_rows.mean(0)
print(f"[{name}] 门洞带(-z墙) 逐列打通比例(行=地板+0.3..+2.2):")
print("      " + "\n      ".join(
    "".join("." if col_open_rows[r, c] else "#" for c in range(W))
    for r in range(H - 1, -1, -1)))
oc = np.where(col_open_frac > 0.6)[0]
if len(oc):
    ox0 = x0 + oc.min() / (W - 1) * (x1 - x0)
    ox1 = x0 + oc.max() / (W - 1) * (x1 - x0)
    print(f"  -z墙门洞: x∈[{ox0:.2f},{ox1:.2f}] 宽{ox1-ox0:.2f}m")
else:
    print("  -z墙无门洞(全挡)")

# 地板+1.0水平剖面看整体结构
y = floor + 1.0
hit = (tri[:, :, 1].min(1) <= y) & (tri[:, :, 1].max(1) >= y)
segs = []
for t in tri[hit]:
    pts = []
    for i in range(3):
        a, b = t[i], t[(i + 1) % 3]
        if (a[1] - y) * (b[1] - y) < 0:
            u = (y - a[1]) / (b[1] - a[1])
            pts.append(a + (b - a) * u)
        elif abs(a[1] - y) < 1e-9:
            pts.append(a)
    if len(pts) >= 2:
        segs.append((pts[0][[0, 2]], pts[1][[0, 2]]))
grid = np.zeros((30, 76), bool)
for a, b in segs:
    nn = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / max((x1 - x0) / 76, (z1 - z0) / 30) * 2) + 3
    for tt in np.linspace(0, 1, nn):
        px = a[0] + (b[0] - a[0]) * tt
        pz = a[1] + (b[1] - a[1]) * tt
        grid[int((pz - z0) / (z1 - z0 + 1e-9) * 29), int((px - x0) / (x1 - x0 + 1e-9) * 75)] = True
print(f"[{name}] 剖面y=地板+1.0 (行:z {z0:.1f}->{z1:.1f}, 列:x {x0:.1f}->{x1:.1f}):")
for r in range(29, -1, -1):
    print("  " + "".join("#" if grid[r, c] else "." for c in range(76)))
