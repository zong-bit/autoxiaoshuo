r"""从观察方向做可见性删除: 模拟用户相机视角射线束, 删除每条射线最先命中的面(外壳层),
多次迭代剥层, 直到露出内部结构. 验证脚本.
用法: python shell-peel.py <in.obj> <out.obj> <view_name>
"""
import sys
import numpy as np
import trimesh

in_path, out_path = sys.argv[1], sys.argv[2]

m = trimesh.load(in_path, force="mesh", process=False)
lo, hi = m.bounds
center = (lo + hi) / 2
radius = np.linalg.norm(hi - lo) / 2

# 用户查看器典型视角: 斜前方偏上 (与 soft-render front45 一致)
views = [
    np.array([0.0, 2.0, 3.2]),
    np.array([3.0, 2.0, 2.0]),
    np.array([-3.0, 2.0, 2.0]),
]
N = 100
drop = set()
for vd in views:
    cam = center + vd * radius
    fwd = center - cam
    fwd = fwd / np.linalg.norm(fwd)
    right = np.cross(fwd, [0, 1, 0])
    right = right / np.linalg.norm(right)
    up = np.cross(right, fwd)
    fov = 55.0
    f = 0.5 / np.tan(np.radians(fov / 2))
    axes = [0, 1, 2]  # 展开到 right/up 平面
    ids = set()
    for i in range(N):
        for j in range(N):
            u = (i + 0.5) / N * 2 - 1
            v = 1 - (j + 0.5) / N * 2
            d = fwd + u / f * right + v / f * up
            d = d / np.linalg.norm(d)
            loc, _, tri = m.ray.intersects_location(ray_origins=[cam], ray_directions=[d], multiple_hits=False)
            if len(tri):
                ids.add(int(tri[0]))
    print(f"view {vd}: shell faces={len(ids)}")
    drop |= ids

keep = np.ones(len(m.faces), dtype=bool)
for i in drop:
    keep[i] = False
out = m.submesh([np.where(keep)[0]], append=True, repair=False)
print(f"faces: {len(m.faces)} -> {len(out.faces)} (dropped {len(m.faces)-len(out.faces)})")
out.export(out_path)
print("saved", out_path)
