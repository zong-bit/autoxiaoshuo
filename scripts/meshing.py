# 连片mesh后处理：读WorldMirror PLY → 修朝向 → 降采样 → Open3D Poisson连片mesh → 颜色KNN渐变 → GLB
# 用法: python meshing.py <input.ply> <output.glb> [target_points=300000] [depth=8] [knn=6] [room_h=3.4]
import sys
import struct
import numpy as np
import open3d as o3d
import trimesh
from scipy.spatial import cKDTree

SH_C0 = 0.28209479177387814

INPUT = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 300000
DEPTH = int(sys.argv[4]) if len(sys.argv) > 4 else 8
KNN = int(sys.argv[5]) if len(sys.argv) > 5 else 6
ROOM_H = float(sys.argv[6]) if len(sys.argv) > 6 else 3.4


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
    return np.frombuffer(data[he: he + n * dt.itemsize], dtype=dt), dt