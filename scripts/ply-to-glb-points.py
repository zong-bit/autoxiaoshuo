# WorldMirror 高斯点云 PLY → GLB 点云（直接显示重建结果，不做网格化）
# 用法: python ply-to-glb-points.py <input.ply> <output.glb> [target_points=150000] [scale=8.0]
# 说明: WorldMirror 输出归一化点云（约1.2m见方），Poisson 网格化会把开放房间变成疙瘩团块，
#       这里直接把点云转成 GLB POINTS 图元，忠实展示重建的房间结构。
import sys
import json
import struct
import numpy as np

PLY = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 150000
SCALE = float(sys.argv[4]) if len(sys.argv) > 4 else 8.0
SH_C0 = 0.28209479177387814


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


print(f"[ply2glb] 读取 {PLY} ...")
v = read_ply(PLY)
means = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float32)
rgb = np.clip(0.5 + SH_C0 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1).astype(np.float32)
print(f"[ply2glb] 原始点数: {len(means)}")

# 随机降采样到目标点数（点云均匀，随机采样即可）
if len(means) > TARGET:
    idx = np.random.default_rng(0).choice(len(means), TARGET, replace=False)
    means, rgb = means[idx], rgb[idx]
    print(f"[ply2glb] 降采样到 {len(means)}")

# 缩放到真实房间尺寸（默认 8x → 约 9.5m × 4.5m × 8m）
means = means * SCALE
print(f"[ply2glb] 缩放 x{SCALE}: x:{means[:,0].min():.2f}~{means[:,0].max():.2f} y:{means[:,1].min():.2f}~{means[:,1].max():.2f} z:{means[:,2].min():.2f}~{means[:,2].max():.2f}")

# 构建 GLB（mode=0 POINTS，POSITION + COLOR_0）
N = len(means)
pos_bytes = means.astype("<f4").tobytes()
col_bytes = rgb.astype("<f4").tobytes()
bin_data = pos_bytes + col_bytes
bin_len = len(bin_data)
pad = (4 - bin_len % 4) % 4
bin_data += b"\x00" * pad

pos_min = means.min(0).astype(float).tolist()
pos_max = means.max(0).astype(float).tolist()
col_min = rgb.min(0).astype(float).tolist()
col_max = rgb.max(0).astype(float).tolist()

gltf = {
    "asset": {"version": "2.0"},
    "scene": 0,
    "scenes": [{"nodes": [0]}],
    "nodes": [{"mesh": 0}],
    "meshes": [
        {
            "primitives": [
                {
                    "attributes": {"POSITION": 0, "COLOR_0": 1},
                    "mode": 0,
                    "material": 0,
                }
            ]
        }
    ],
    "materials": [
        {
            "name": "points",
            "pbrMetallicRoughness": {"baseColorFactor": [1.0, 1.0, 1.0, 1.0]},
        }
    ],
    "accessors": [
        {"bufferView": 0, "componentType": 5126, "count": N, "type": "VEC3", "min": pos_min, "max": pos_max},
        {"bufferView": 1, "componentType": 5126, "count": N, "type": "VEC3", "min": col_min, "max": col_max},
    ],
    "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": N * 12},
        {"buffer": 0, "byteOffset": N * 12, "byteLength": N * 12},
    ],
    "buffers": [{"byteLength": bin_len}],
}

json_data = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
json_pad = (4 - len(json_data) % 4) % 4
json_data += b" " * json_pad

total = 12 + 8 + len(json_data) + 8 + len(bin_data)
with open(OUT, "wb") as f:
    f.write(struct.pack("<4sII", b"glTF", 2, total))
    f.write(struct.pack("<I4s", len(json_data), b"JSON"))
    f.write(json_data)
    f.write(struct.pack("<I4s", len(bin_data), b"BIN\x00"))
    f.write(bin_data)

print(f"[ply2glb] 完成 → {OUT} ({N} 点, {total//1024}KB)")
