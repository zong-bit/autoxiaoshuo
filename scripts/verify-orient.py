# 直接验证原始点云朝向：y直方图 + 分层密度 + 平面分析
import sys
import numpy as np

PLY = sys.argv[1]

def read_ply(path):
    with open(path, "rb") as f:
        data = f.read()
    he = data.find(b"end_header\n") + len(b"end_header\n")
    header = data[:he].decode("ascii", "ignore")
    n = 0
    props = []
    inv = False
    for ln in header.strip().split("\n"):
        p = ln.split()
        if p[0] == "element":
            inv = p[1] == "vertex"
            if inv:
                n = int(p[2])
        elif p[0] == "property" and inv:
            props.append((p[2], p[1]))
    dm = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he : he + n * dt.itemsize], dtype=dt)

v = read_ply(PLY)
pts = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
print(f"点数: {len(pts)}")
print(f"x: {pts[:,0].min():.4f} ~ {pts[:,0].max():.4f}")
print(f"y: {pts[:,1].min():.4f} ~ {pts[:,1].max():.4f}")
print(f"z: {pts[:,2].min():.4f} ~ {pts[:,2].max():.4f}")

# y直方图（40个bin）
hist, edges = np.histogram(pts[:,1], bins=40)
print("\ny直方图 (从min到max):")
for i in range(40):
    bar = "#" * int(hist[i] / max(hist.max(), 1) * 50)
    print(f"  y={edges[i]:+.4f}~{edges[i+1]:+.4f} n={hist[i]:6d} {bar}")

# 找最密集的上下两个水平层
print("\n最密集的5个y层:")
order = np.argsort(hist)[::-1][:5]
for i in sorted(order):
    print(f"  y={edges[i]:+.4f}~{edges[i+1]:+.4f} n={hist[i]}")

# 分析每个水平层的平面性（是否是大平面）
print("\n分析上下两个密集层的平面拟合:")
for label, ymin, ymax in [("低层", edges[0], edges[1]), ("高层", edges[-2], edges[-1])]:
    sel = pts[(pts[:,1] >= ymin) & (pts[:,1] < ymax)]
    if len(sel) < 100:
        continue
    # 平面拟合 z = a*x + b*y + c 或 y = a*x + b*z + c
    A = np.column_stack([sel[:,0], sel[:,2], np.ones(len(sel))])
    coef, res, _, _ = np.linalg.lstsq(A, sel[:,1], rcond=None)
    resid = sel[:,1] - A @ coef
    print(f"  {label} y={ymin:+.4f}~{ymax:+.4f} n={len(sel)} 平面拟合残差std={resid.std():.5f} 法线≈[{coef[0]:+.3f},{-1:.3f},{coef[1]:+.3f}]")
