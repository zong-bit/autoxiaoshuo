r"""把 TRELLIS 封闭盒模型开成 diorama: 从 +Z(正面) 和 +Y(顶部) 射平行射线束,
删除每条射线最先命中的外壳面(可见性删除). 验证脚本, 输入 OBJ 输出 OBJ+渲染对比图.
用法: python open-diorama.py <in.obj> <out.obj> [open_front] [open_top]
"""
import sys
import numpy as np
import trimesh

in_path, out_path = sys.argv[1], sys.argv[2]
open_front = (len(sys.argv) < 4) or sys.argv[3] != "0"
open_top = (len(sys.argv) < 5) or sys.argv[4] != "0"

m = trimesh.load(in_path, force="mesh", process=False)
n_faces = len(m.faces)
lo, hi = m.bounds
ext = hi - lo
drop = set()

def shell_face_ids(direction, offset_axis):
    """从 direction 方向射 N*N 平行射线, 收集每条射线第一个命中的面 id."""
    # 构造与方向垂直的两个轴
    d = np.array(direction, dtype=float)
    d /= np.linalg.norm(d)
    axes = [i for i in range(3) if abs(d[i]) < 0.5]
    a1 = np.zeros(3); a1[axes[0]] = 1
    a2 = np.zeros(3); a2[axes[1]] = 1
    N = 120
    origin = hi + d * ext.max() * 1.5  # 从包围盒外远处
    ids = set()
    for i in range(N):
        for j in range(N):
            u = lo[axes[0]] + (hi[axes[0]] - lo[axes[0]]) * (i + 0.5) / N
            v = lo[axes[1]] + (hi[axes[1]] - lo[axes[1]]) * (j + 0.5) / N
            o = origin + a1 * (u - (lo + hi)[axes[0]] / 2) + a2 * (v - (lo + hi)[axes[1]] / 2)
            loc, ray_idx, tri_idx = m.ray.intersects_location(ray_origins=[o], ray_directions=[-d], multiple_hits=False)
            if len(tri_idx):
                ids.add(int(tri_idx[0]))
    return ids

if open_front:
    front = shell_face_ids((0, 0, 1), 2)
    print(f"front shell faces: {len(front)}")
    drop |= front
if open_top:
    top = shell_face_ids((0, 1, 0), 1)
    print(f"top shell faces: {len(top)}")
    drop |= top

keep = np.ones(n_faces, dtype=bool)
for i in drop:
    keep[i] = False
out = m.submesh([np.where(keep)[0]], append=True, repair=False)
print(f"faces: {n_faces} -> {len(out.faces)}")
out.export(out_path)
print("saved", out_path)
