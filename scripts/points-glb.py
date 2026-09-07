# 点云 splat 视图：读对齐点云PLY(x,y,z,red,green,blue) → 降采样 → 写出 POINTS 模式 GLB(POSITION+COLOR_0)
# 用法: python points-glb.py <input.ply(rgb)> <output.glb> [target_points=2000000]
import sys
import json
import struct
import numpy as np

INPUT = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 2000000


def read_ply(p):
    with open(p, "rb") as f:
        data = f.read()
    he = data.find(b"end_header\n") + len(b"end_header\n")
    header = data[:he].decode("ascii", "ignore")
    n = 0; props = []
    for ln in header.strip().split("\n"):
        q = ln.split()
        if q[0] == "element" and q[1] == "vertex":
            n = int(q[2])
        elif q[0] == "property":
            props.append((q[2], q[1]))
    dm = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he: he + n * dt.itemsize], dtype=dt)


print(f"[pts] 读取 {INPUT} ...")
v = read_ply(INPUT)
pos = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float32)
if "red" in v.dtype.names:
    col = np.stack([v["red"], v["green"], v["blue"]], 1).astype(np.float32) / 255.0
else:
    col = np.stack([v["r"], v["g"], v["b"]], 1).astype(np.float32) / 255.0
col = np.clip(col, 0, 1)
N = len(pos)
if N > TARGET:
    rng = np.random.default_rng(7)
    idx = np.sort(rng.choice(N, TARGET, replace=False))
    pos = pos[idx]; col = col[idx]
print(f"[pts] 点数 {len(pos):,}  颜色均值 {col.mean(0).round(3)}")

# 网格密度估计范围，给点一个平滑的大小系数? 用尺度固定 base size 交给 viewer
pos_min = pos.min(0).astype(float).tolist(); pos_max = pos.max(0).astype(float).tolist()
col_min = col.min(0).astype(float).tolist(); col_max = col.max(0).astype(float).tolist()

bin_pos = pos.tobytes()
bin_col = col.tobytes()
bin_data = bin_pos + bin_col
pad = (4 - len(bin_data) % 4) % 4
bin_data += b"\x00" * pad
P = len(pos)

acc = [
    {"bufferView": 0, "componentType": 5126, "count": P, "type": "VEC3",
     "min": pos_min, "max": pos_max},
    {"bufferView": 1, "componentType": 5126, "count": P, "type": "VEC3",
     "min": col_min, "max": col_max},
]
bv = [
    {"buffer": 0, "byteOffset": 0, "byteLength": P * 12},
    {"buffer": 0, "byteOffset": P * 12, "byteLength": P * 12},
]
mat = [{"name": "splat", "pbrMetallicRoughness": {
    "baseColorFactor": [1.0, 1.0, 1.0, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.85},
    "doubleSided": True}]
gltf = {
    "asset": {"version": "2.0"},
    "scene": 0,
    "scenes": [{"nodes": [0]}],
    "nodes": [{"mesh": 0, "name": "splat"}],
    "meshes": [{"primitives": [{
        "attributes": {"POSITION": 0, "COLOR_0": 1}, "mode": 0, "material": 0}], "name": "splat"}],
    "materials": mat,
    "accessors": acc, "bufferViews": bv,
    "buffers": [{"byteLength": len(bin_data)}],
}
j = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
jp = (4 - len(j) % 4) % 4
j += b" " * jp
total = 12 + 8 + len(j) + 8 + len(bin_data)
with open(OUT, "wb") as f:
    f.write(struct.pack("<4sII", b"glTF", 2, total))
    f.write(struct.pack("<I4s", len(j), b"JSON"))
    f.write(j)
    f.write(struct.pack("<I4s", len(bin_data), b"BIN\x00"))
    f.write(bin_data)
print(f"[pts] 完成 -> {OUT} ({len(pos):,} 点)")