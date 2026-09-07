import sys, json
import trimesh
import numpy as np

# 用法: python scale-glb.py <src.glb> <dst.glb> <center_x> <center_y> <center_z> <scale>
src, dst = sys.argv[1], sys.argv[2]
cx, cy, cz = float(sys.argv[3]), float(sys.argv[4]), float(sys.argv[5])
scale = float(sys.argv[6])

scene = trimesh.load(src, force="scene")
T = trimesh.transformations.translation_matrix([-cx, -cy, -cz])
S = trimesh.transformations.scale_matrix(scale)
M = S @ T
scene.apply_transform(M)
scene.export(dst)

b = scene.bounds
print(f"缩放后 GLB 尺寸: {((b[1]-b[0]).round(3)).tolist()} m")
print(f"缩放后 bounds min={b[0].round(3).tolist()} max={b[1].round(3).tolist()}")
