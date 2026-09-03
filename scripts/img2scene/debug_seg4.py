#!/usr/bin/env python3
"""按高度分层，看每层俯视占用是否能分离出多个物体柱。
思路：若某(x,z)柱在较高高度段(如0.6m+)也有点，说明是真物体（非地面过渡）。"""
import numpy as np, cv2, sys
sys.path.insert(0, r"W:\scripts\img2scene")
import img2scene as M

img = cv2.imread(r"W:\data\generated\previz-fitted\alchemy_real_ref.png")
back = M.DepthBackend("da-v2")
depth = back.predict(img)
pts, dmap = M.unproject(img, depth, fov_deg=50.0)
normal, floor_d, mask = M.fit_floor_plane(pts)
quads, desc, center, fd = M.build_walls_from_floor(normal, floor_d, pts, "long", 10.0, 6.0)
cx, cz = center; hw, hh = 5.0, 3.0
h = pts @ normal + floor_d
in_room = (np.abs(pts[:,0]-cx) < hw-0.35) & (np.abs(pts[:,2]-cz) < hh-0.35)

# 高度分层占用柱：每柱取该柱最大高度，看高度分布
cell=0.3
nx=int(2*hw/cell)+1; nz=int(2*hh/cell)+1
Hmax = np.zeros((nx,nz),np.float32); Hcnt=np.zeros((nx,nz),np.int32)
for p,hh_ in zip(pts[in_room],h[in_room]):
    ix=int((p[0]-(cx-hw))/cell); iz=int((p[2]-(cz-hh))/cell)
    if 0<=ix<nx and 0<=iz<nz:
        if hh_>Hmax[ix,iz]: Hmax[ix,iz]=hh_
        Hcnt[ix,iz]+=1

# 可视化 Hmax
from matplotlib import pyplot as plt
plt.figure(figsize=(10,3.5))
plt.subplot(121); plt.imshow(Hmax.T,origin='lower',cmap='jet',vmin=0,vmax=2.4)
plt.title('max height per column'); plt.colorbar()
plt.subplot(122); plt.imshow(Hcnt.T,origin='lower',cmap='hot')
plt.title('point count per column'); plt.colorbar()
plt.tight_layout(); plt.savefig(r"W:\data\generated\img2scene\_heightmap.png",dpi=100)
print("saved _heightmap.png")

# 物体柱判定：Hmax>0.6 且 计数充足
for thr_h in [0.4,0.6,0.8,1.0]:
    for cnt_thr in [5,10]:
        b=((Hmax>thr_h)&(Hcnt>=cnt_thr)).astype(np.uint8)
        n,lab,stats,cent=cv2.connectedComponentsWithStats(b,8)
        objs=[]
        for i in range(1,n):
            x,y,w,hh2,a=stats[i]
            objs.append((round((w)*cell,2),round(hh2*cell,2),round(cx-hw+(x+w/2)*cell,2),round(cz-hh+(y+hh2/2)*cell,2)))
        objs.sort(reverse=True)
        print(f"h>{thr_h}, cnt>{cnt_thr}: n={len(objs)} {objs[:8]}")