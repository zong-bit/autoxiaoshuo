#!/usr/bin/env python3
"""验证：体素降采样 + DBSCAN 能否分离出多个物体簇（针对炼丹房透视图）。"""
import sys, numpy as np
sys.path.insert(0, r"W:\scripts\img2scene")

c = np.load(r"W:\data\generated\img2scene\_cand.npy")
print("cand", c.shape)

def voxel_downsample(points, leaf):
    mn = points.min(0)
    keep = {}
    for p in points:
        k = tuple(((p - mn) / leaf).astype(int))
        if k not in keep:
            keep[k] = p
    return np.array(list(keep.values()))

from sklearn.cluster import DBSCAN
for leaf in [0.15, 0.25, 0.4]:
    cd = voxel_downsample(c, leaf)
    for eps in [0.5, 0.8, 1.2]:
        lab = DBSCAN(eps=eps, min_samples=8, n_jobs=1).fit_predict(cd[:, [0, 2]])
        clus = []
        for cid in np.unique(lab):
            if cid < 0: continue
            cl = cd[lab == cid]
            mn, mx = cl.min(0), cl.max(0)
            l, w = mx[0]-mn[0], mx[2]-mn[2]
            clus.append((round(l,2), round(w,2)))
        clus.sort(reverse=True)
        print(f"leaf={leaf} eps={eps}: n_clu={len(clus)} sizes={clus[:8]}")