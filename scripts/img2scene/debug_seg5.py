#!/usr/bin/env python3
"""多高度切片累积占用 + 连通域，看能否稳定分出多个物体柱。"""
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
pts, h = pts[in_room], h[in_room]

cell=0.25
nx=int(2*hw/cell)+1; nz=int(2*hh/cell)+1
# 每个柱：记录 0.5m以上 与 1.0m以上 是否有占用（高度剖面投票）
occ0=np.zeros((nx,nz),np.bool_)
occ1=np.zeros((nx,nz),np.bool_)
for p,hh_ in zip(pts,h):
    ix=int((p[0]-(cx-hw))/cell); iz=int((p[2]-(cz-hh))/cell)
    if 0<=ix<nx and 0<=iz<nz:
        if hh_>0.5: occ0[ix,iz]=True
        if hh_>1.0: occ1[ix,iz]=True

def comps(b, minw, minh):
    n,lab,stats,cent=cv2.connectedComponentsWithStats(b.astype(np.uint8),8)
    out=[]
    for i in range(1,n):
        x,y,w_,h_,a=stats[i]
        if w_>=minw and h_>=minh:
            out.append((round(w_*cell,2),round(h_*cell,2),
                        round(cx-hw+(x+w_/2)*cell,2),round(cz-hh+(y+h_/2)*cell,2)))
    out.sort(reverse=True); return out

# 形态学开运算分离接触面
def sep(b, k):
    kk=np.ones((k,k),np.uint8)
    return cv2.morphologyEx(b.astype(np.uint8),cv2.MORPH_OPEN,kk)>0

print("occ0 (>0.5m):", comps(occ0,2,2))
print("occ1 (>1.0m):", comps(occ1,2,2))
oc0s=sep(occ0,2); print("occ0 open k2:", comps(oc0s,2,2))
oc1s=sep(occ1,2); print("occ1 open k2:", comps(oc1s,2,2))
# 分水岭更激进：用更大核
oc0s3=sep(occ0,3); print("occ0 open k3:", comps(oc0s3,2,2))
# dist transform 分水岭
d=cv2.distanceTransform(occ0.astype(np.uint8),cv2.DIST_L2,3)
d8=cv2.normalize(d,None,0,255,cv2.NORM_MINMAX).astype(np.uint8)
r,_=cv2.threshold(d8,0.25*d8.max(),255,cv2.THRESH_BINARY)
dist=(d>0.3*d.max()).astype(np.uint8)
n,lab,stats,cent=cv2.connectedComponentsWithStats(dist,8)
markers=lab.copy()
import scipy.ndimage as ndi
# 用简单方式：只有足够大的 dist 核才是种子
seeds=np.zeros((nx,nz),np.uint8)
seeds[dist>0] = 255
nse,labse,statsse,_=cv2.connectedComponentsWithStats(seeds,8)
print("watershed seeds (>0.6m core):", [ (statsse[i][2],statsse[i][3]) for i in range(1,nse)])