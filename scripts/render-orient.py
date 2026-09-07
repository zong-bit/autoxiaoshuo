# 渲染原始点云侧视图/前视图，直接目视确认朝向
import sys
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

PLY = sys.argv[1]
OUT = sys.argv[2]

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
rgb = np.clip(0.5 + 0.28209479177387814 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1)

# 降采样到 6 万点便于渲染
if len(pts) > 60000:
    idx = np.random.default_rng(0).choice(len(pts), 60000, replace=False)
    pts, rgb = pts[idx], rgb[idx]

fig, axes = plt.subplots(1, 3, figsize=(18, 6))
# 侧视图 z-y
ax = axes[0]
ax.scatter(pts[:,2], pts[:,1], c=rgb, s=0.5, alpha=0.6)
ax.set_title("SIDE (z-y)")
ax.set_xlabel("z"); ax.set_ylabel("y")
ax.axhline(0, color="red", lw=0.8)
ax.set_aspect("equal")
# 前视图 x-y
ax = axes[1]
ax.scatter(pts[:,0], pts[:,1], c=rgb, s=0.5, alpha=0.6)
ax.set_title("FRONT (x-y)")
ax.set_xlabel("x"); ax.set_ylabel("y")
ax.axhline(0, color="red", lw=0.8)
ax.set_aspect("equal")
# 俯视图 x-z
ax = axes[2]
ax.scatter(pts[:,0], pts[:,2], c=rgb, s=0.5, alpha=0.6)
ax.set_title("TOP (x-z)")
ax.set_xlabel("x"); ax.set_ylabel("z")
ax.set_aspect("equal")
plt.tight_layout()
plt.savefig(OUT, dpi=110)
print(f"已保存 {OUT}")
