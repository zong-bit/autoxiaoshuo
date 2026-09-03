r"""GLB 剥壳: 从用户查看器视角射线删除外壳层, 保留贴图 UV, 输出剥壳 GLB.
用法: python shell-peel-glb.py <in.glb> <out.glb> [iterations]
"""
import sys
import numpy as np
import trimesh

in_path, out_path = sys.argv[1], sys.argv[2]
iters = int(sys.argv[3]) if len(sys.argv) > 3 else 1

m = trimesh.load(in_path, force="mesh", process=False)
print("loaded", len(m.faces), "faces, has uv:", m.visual.uv is not None)

lo, hi = m.bounds
center = (lo + hi) / 2
radius = np.linalg.norm(hi - lo) / 2

views = [
    np.array([0.0, 2.0, 3.2]),
    np.array([3.0, 2.0, 2.0]),
    np.array([-3.0, 2.0, 2.0]),
]
N = 110
cur = m
for it in range(iters):
    lo2, hi2 = cur.bounds
    c2 = (lo2 + hi2) / 2
    r2 = np.linalg.norm(hi2 - lo2) / 2
    drop = set()
    for vd in views:
        cam = c2 + vd * r2
        fwd = c2 - cam
        fwd = fwd / np.linalg.norm(fwd)
        right = np.cross(fwd, [0, 1, 0])
        right = right / np.linalg.norm(right)
        up = np.cross(right, fwd)
        fov = 55.0
        f = 0.5 / np.tan(np.radians(fov / 2))
        ids = set()
        for i in range(N):
            for j in range(N):
                u = (i + 0.5) / N * 2 - 1
                v = 1 - (j + 0.5) / N * 2
                d = fwd + u / f * right + v / f * up
                d = d / np.linalg.norm(d)
                loc, _, tri = cur.ray.intersects_location(ray_origins=[cam], ray_directions=[d], multiple_hits=False)
                if len(tri):
                    ids.add(int(tri[0]))
        drop |= ids
    keep = np.ones(len(cur.faces), dtype=bool)
    for i in drop:
        keep[i] = False
    nxt = cur.submesh([np.where(keep)[0]], append=True, repair=False)
    print(f"iter {it}: dropped {len(drop)} faces -> {len(nxt.faces)}")
    if len(drop) == 0:
        break
    cur = nxt

cur.export(out_path)
print("saved", out_path)
