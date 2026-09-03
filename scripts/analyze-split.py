import sys
import numpy as np

def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts), np.array(faces)

def boundary_loops(faces):
    # 统计每条无向边出现次数，只出现1次的是边界边
    from collections import defaultdict
    cnt = defaultdict(int)
    for f in faces:
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            key = (min(a, b), max(a, b))
            cnt[key] += 1
    bedges = [k for k, v in cnt.items() if v == 1]
    return bedges

def loop_of(bedges):
    # 把边界边串成环
    adj = {}
    for a, b in bedges:
        adj.setdefault(a, []).append(b)
        adj.setdefault(b, []).append(a)
    loops = []
    visited = set()
    for start in adj:
        if start in visited:
            continue
        loop, prev, cur = [start], None, start
        visited.add(start)
        while True:
            nxts = [n for n in adj[cur] if n != prev and n not in visited]
            if not nxts:
                break
            prev, cur = cur, nxts[0]
            loop.append(cur)
            visited.add(cur)
        loops.append(loop)
    loops.sort(key=len, reverse=True)
    return loops

def analyze(path, label):
    v, f = load_obj(path)
    print(f"\n===== {label}: {len(v)} verts, {len(f)} faces =====")
    print(f"bbox x {v[:,0].min():.2f}~{v[:,0].max():.2f}  y {v[:,1].min():.2f}~{v[:,1].max():.2f}  z {v[:,2].min():.2f}~{v[:,2].max():.2f}")
    be = boundary_loops(f)
    print(f"边界边 {len(be)} 条")
    if be:
        loops = loop_of(be)
        for i, lp in enumerate(loops[:6]):
            pts = v[lp]
            ext = pts.max(0) - pts.min(0)
            c = pts.mean(0)
            print(f"  环{i}: {len(lp)}点  质心({c[0]:.2f},{c[1]:.2f},{c[2]:.2f})  跨度 x{ext[0]:.2f} y{ext[1]:.2f} z{ext[2]:.2f}")
    # 大平面聚类: 用面法线 + 面中心聚类找墙面
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(n, axis=1) / 2
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    keep = area > np.percentile(area, 70)
    # 按6个主方向统计面积
    dirs = np.eye(3)
    print("主方向面积分布(按|法线|投影):")
    for ax in range(3):
        for s in (1, -1):
            d = np.zeros(3); d[ax] = s
            m = (n @ d) > 0.7
            a = area[m].sum()
            if a > 1:
                cc = c[m]
                print(f"  {'+-'[s<0]}{['x','y','z'][ax]}: 面积{a:.1f} 中心({cc[:,0].mean():.2f},{cc[:,1].mean():.2f},{cc[:,2].mean():.2f}) 范围 x{cc[:,0].min():.2f}~{cc[:,0].max():.2f} y{cc[:,1].min():.2f}~{cc[:,1].max():.2f} z{cc[:,2].min():.2f}~{cc[:,2].max():.2f}")
    return v, f

if __name__ == "__main__":
    base = r"W:\data\uploads\worldmirror_scene"
    analyze(base + r"\split_inner_room.obj", "内间模型(门洞裁剪)")
    analyze(base + r"\split_outer_room.obj", "外间模型(前厅裁剪)")
