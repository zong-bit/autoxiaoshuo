#!/usr/bin/env python3
"""把候选点投影到俯视图(z-x)和侧视图，存png查看为何连片。"""
import numpy as np, cv2
c = np.load(r"W:\data\generated\img2scene\_cand.npy")
print("cand", c.shape, "x range", c[:,0].min().round(2), c[:,0].max().round(2),
      "z range", c[:,2].min().round(2), c[:,2].max().round(2),
      "y range", c[:,1].min().round(2), c[:,1].max().round(2))

# 俯视图 z-x
H=720; W=720
img=np.ones((H,W,3),np.uint8)*255
zx=c[:,[2,0]]  # [z,x]
mn=zx.min(0); mx=zx.max(0)
s=min((W-40)/(mx[0]-mn[0]+1e-6),(H-40)/(mx[1]-mn[1]+1e-6))
p=((zx-mn)*s+20).astype(int)
img[p[:,1],p[:,0]]=[220,80,30]
cv2.imwrite(r"W:\data\generated\img2scene\_top.png",img)

# 可视化 footprint 高度着色：按 h 分色，看覆盖范围
mh = c[:,1]-c[:,1].min()
hmap = mh/mh.max()*255
himg=np.ones((H,W,3),np.uint8)*255
himg[p[:,1],p[:,0]]=cv2.applyColorMap(hmap.astype(np.uint8),cv2.COLORMAP_JET).reshape(-1,3)[np.arange(len(p))][p[:,1]*0]
# 逐个点赋色
for i in range(0,len(p),2):
    y,x=p[i]; himg[y,x]=cv2.applyColorMap(np.array([[int(hmap[i])]],np.uint8),cv2.COLORMAP_JET).reshape(-1)[:3].tolist()
cv2.imwrite(r"W:\data\generated\img2scene\_top_h.png",himg)
print("wrote _top.png _top_h.png")