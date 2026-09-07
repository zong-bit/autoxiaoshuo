# 渲染GLB点云侧视图，确认朝向
import sys
import json
import struct
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

def read_glb_points(path):
    with open(path, "rb") as f:
        data = f.read()
    magic, ver, total = struct.unpack("<4sII", data[:12])
    off = 12
    json_data = None
    bin_data = None
    while off < len(data):
        clen, ctype = struct.unpack("<I4s", data[off:off+8])
        chunk = data[off+8:off+8+clen]
        if ctype == b"JSON":
            json_data = json.loads(chunk)
        elif ctype == b"BIN\x00":
            bin_data = chunk
        off += 8 + clen
    mesh = json_data["meshes"][0]
    for prim in mesh["primitives"]:
        if prim["mode"] != 0:
            continue
        pos_acc = json_data["accessors"][prim["attributes"]["POSITION"]]
        bv = json_data["bufferViews"][pos_acc["bufferView"]]
        count = pos_acc["count"]
        arr = np.frombuffer(bin_data[bv["byteOffset"]:bv["byteOffset"]+bv["byteLength"]], dtype="<f4", count=count*3).reshape(count, 3)
        col = None
        if "COLOR_0" in prim["attributes"]:
            cacc = json_data["accessors"][prim["attributes"]["COLOR_0"]]
            cbv = json_data["bufferViews"][cacc["bufferView"]]
            col = np.frombuffer(bin_data[cbv["byteOffset"]:cbv["byteOffset"]+cbv["byteLength"]], dtype="<f4", count=count*3).reshape(count, 3)
        return arr, col
    return None, None

path = sys.argv[1]
OUT = sys.argv[2]
pts, col = read_glb_points(path)
print(f"点数: {len(pts)}")

# 按高度着色（viridis），便于看清上下
h = (pts[:,1] - pts[:,1].min()) / max(pts[:,1].max() - pts[:,1].min(), 1e-9)
cmap = plt.get_cmap("viridis")
hc = cmap(h)[:, :3]

fig, axes = plt.subplots(1, 3, figsize=(18, 6))
# 侧视图 z-y
ax = axes[0]
ax.scatter(pts[:,2], pts[:,1], c=hc, s=0.4, alpha=0.6)
ax.set_title(f"SIDE (z-y) y:{pts[:,1].min():.2f}~{pts[:,1].max():.2f}")
ax.set_xlabel("z"); ax.set_ylabel("y")
ax.axhline(0, color="red", lw=0.8)
ax.set_aspect("equal")
# 前视图 x-y
ax = axes[1]
ax.scatter(pts[:,0], pts[:,1], c=hc, s=0.4, alpha=0.6)
ax.set_title("FRONT (x-y)")
ax.set_xlabel("x"); ax.set_ylabel("y")
ax.axhline(0, color="red", lw=0.8)
ax.set_aspect("equal")
# 俯视图 x-z
ax = axes[2]
ax.scatter(pts[:,0], pts[:,2], c=hc, s=0.4, alpha=0.6)
ax.set_title("TOP (x-z)")
ax.set_xlabel("x"); ax.set_ylabel("z")
ax.set_aspect("equal")
plt.tight_layout()
plt.savefig(OUT, dpi=110)
print(f"已保存 {OUT}")
