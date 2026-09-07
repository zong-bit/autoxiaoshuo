# 分析GLB点云的分层结构，确定地板/天花板位置
import sys
import json
import struct
import numpy as np

def read_glb_points(path):
    with open(path, "rb") as f:
        data = f.read()
    magic, ver, total = struct.unpack("<4sII", data[:12])
    assert magic == b"glTF"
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
    # 找第一个 POINTS primitive
    mesh = json_data["meshes"][0]
    for prim in mesh["primitives"]:
        if prim["mode"] != 0:
            continue
        pos_acc = json_data["accessors"][prim["attributes"]["POSITION"]]
        bv = json_data["bufferViews"][pos_acc["bufferView"]]
        count = pos_acc["count"]
        comp = pos_acc["componentType"]
        fmt = {5126: "<f4", 5123: "<u2", 5125: "<u4"}[comp]
        arr = np.frombuffer(bin_data[bv["byteOffset"]:bv["byteOffset"]+bv["byteLength"]], dtype=fmt, count=count*3).reshape(count, 3)
        return arr
    return None

for path in sys.argv[1:]:
    pts = read_glb_points(path)
    if pts is None:
        print(f"{path}: 无点云")
        continue
    print(f"\n=== {path} ===")
    print(f"点数: {len(pts)}")
    print(f"y: {pts[:,1].min():.4f} ~ {pts[:,1].max():.4f}")
    hist, edges = np.histogram(pts[:,1], bins=20)
    for i in range(20):
        bar = "#" * int(hist[i] / max(hist.max(), 1) * 40)
        print(f"  y={edges[i]:+.3f}~{edges[i+1]:+.3f} n={hist[i]:6d} {bar}")
    # 最密集层
    order = np.argsort(hist)[::-1][:3]
    print("  最密集层:", [f"y={edges[i]:+.3f}~{edges[i+1]:+.3f} n={hist[i]}" for i in sorted(order)])
