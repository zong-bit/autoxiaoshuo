#!/usr/bin/env python3
"""验证：俯视图网格化 + 密度阈值 + 4连通域，能否把紧密相邻物体分开。"""
import numpy as np, cv2
import sys
sys.path.insert(0, r"W:\scripts\img2scene")

c = np.load(r"W:\data\generated\img2scene\_cand.npy")
# 房间域
cx, cz = 0.117, -8.199
hw, hh = 5.0, 3.0
# 网格（俯视 x-z）
cell = 0.3
G = np.zeros((int(2*hw/cell)+1, int(2*hh/cell)+1), np.int32)
for p in c:
    ix = int((p[0] - (cx-hw)) / cell)
    iz = int((p[2] - (cz-hh)) / cell)
    if 0 <= ix < G.shape[0] and 0 <= iz < G.shape[1]:
        G[ix, iz] += 1

print("grid", G.shape, "max dens", G.max())
for thr in [15, 25, 40, 60]:
    b = (G >= thr).astype(np.uint8)
    n, lab, stats, cent = cv2.connectedComponentsWithStats(b, 8)
    objs = []
    for i in range(1, n):
        x, y, w, h, a = stats[i]
        # bbox 中心转世界
        x0 = cx-hw + (x-0.5)*cell; x1 = cx-hw + (x+w-0.5)*cell
        z0 = cz-hh + (y-0.5)*cell; z1 = cz-hh + (y+h-0.5)*cell
        objs.append((round(x1-x0,2), round(z1-z0,2), round((x0+x1)/2,2), round((z0+z1)/2,2)))
    objs.sort(reverse=True)
    print(f"thr={thr}: n_obj={len(objs)}  [l,w,cx,cz]={objs[:8]}")