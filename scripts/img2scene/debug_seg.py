#!/usr/bin/env python3
"""调试物体分离：dump 候选点分布 + 不同 eps 的聚类结果，辅助定参。"""
import sys, numpy as np, cv2, math
sys.path.insert(0, r"W:\scripts\img2scene")
import img2scene as M

OUT = r"W:\data\generated\img2scene\alchemy_dav2"
img = cv2.imread(r"W:\data\generated\previz-fitted\alchemy_real_ref.png")
back = M.DepthBackend("da-v2")
depth = back.predict(img)
pts, dmap = M.unproject(img, depth, fov_deg=50.0)
normal, floor_d, mask = M.fit_floor_plane(pts)
quads, desc, center, fd = M.build_walls_from_floor(normal, floor_d, pts, "long", 10.0, 6.0)
print("floor center", center, "fd", fd)

cx, cz = center; hw, hh = 5.0, 3.0
h = pts @ normal + floor_d
in_room = (np.abs(pts[:,0]-cx) < hw-0.35) & (np.abs(pts[:,2]-cz) < hh-0.35)
print("total points", len(pts), "in_room", in_room.sum(), "h range", h.min().round(3), h.max().round(3))

for mh in [0.15, 0.2, 0.3]:
    for Mh in [2.0, 2.4, 3.0]:
        m = in_room & (h>mh) & (h<=Mh)
        c = pts[m]
        if len(c):
            mn, mx = c.min(0), c.max(0)
            print(f"mo={mh}-{Mh}: cand={len(c)}  bbox x[{mn[0]:.1f},{mx[0]:.1f}] z[{mn[2]:.1f},{mx[2]:.1f}] y[{mn[1]:.1f},{mx[1]:.1f}]")

# 用 (0.2,2.4) 看候选点，存出来看
m = in_room & (h>0.2) & (h<=2.4)
c = pts[m]
np.save(r"W:\data\generated\img2scene\_cand.npy", c)
print("cand saved", c.shape)

from sklearn.cluster import DBSCAN
for eps in [0.4, 0.6, 0.8, 1.0, 1.4]:
    lab = DBSCAN(eps=eps, min_samples=20, n_jobs=1).fit_predict(c[:,[0,2]])
    clu = [len(c[lab==cid]) for cid in np.unique(lab) if cid>=0]
    print(f"eps={eps}: clusters={len(clu)} sizes={sorted(clu,reverse=True)[:8]}")