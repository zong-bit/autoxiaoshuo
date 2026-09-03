r"""切门洞 v2: 在前墙上找到最大的洞, 向下延伸到地面, 变成真正的门洞.
使用2D栅格化找洞, 然后删除门洞矩形区域内的所有前墙三角形."""
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = BASE + r"\poly_outer_room_csq.obj"
DST = BASE + r"\poly_outer_room_fixcut.obj"

v_list, f_list = [], []
with open(SRC, "r", encoding="utf-8") as fh:
    for line in fh:
        p = line.split()
        if not p: continue
        if p[0] == "v": v_list.append([float(p[1]), float(p[2]), float(p[3])])
        elif p[0] == "f":
            idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
            for i in range(1, len(idx) - 1): f_list.append([idx[0], idx[i], idx[i + 1]])

v = np.array(v_list)
f = np.array(f_list)
tri = v[f]
centers = tri.mean(1)
zmin = v[:, 2].min()
zmax = v[:, 2].max()

# 前墙三角形(z在zmin附近1m内)
front_mask = np.abs(centers[:, 2] - zmin) < 1.0
print(f"前墙三角形: {front_mask.sum()} / {len(f)}")

# 2D栅格化前墙(x-y平面)
RES = 200
fx = v[:, 0][f[front_mask]].flatten()
fy = v[:, 1][f[front_mask]].flatten()
xmin, xmax = fx.min(), fx.max()
ymin, ymax = fy.min(), fy.max()
print(f"前墙范围: x[{xmin:.2f},{xmax:.2f}] y[{ymin:.2f},{ymax:.2f}]")

grid = np.zeros((RES, RES), dtype=bool)
front_faces = f[front_mask]
for fc in front_faces:
    pts = v[fc]
    px = (pts[:, 0] - xmin) / (xmax - xmin) * (RES - 1)
    py = (pts[:, 1] - ymin) / (ymax - ymin) * (RES - 1)
    x0, x1 = int(px.min()), int(px.max())
    y0, y1 = int(py.min()), int(py.max())
    if x1 < 0 or x0 >= RES or y1 < 0 or y0 >= RES: continue
    x0, x1 = max(0, x0), min(RES-1, x1)
    y0, y1 = max(0, y0), min(RES-1, y1)
    # 扫描线填充
    for y in range(y0, y1 + 1):
        # 简化: 直接填充bbox(足够用于找洞)
        grid[y, x0:x1+1] = True

# 找洞(连通空区域)
from collections import deque
visited = np.zeros_like(grid)
holes = []
for r in range(RES):
    for c in range(RES):
        if not grid[r, c] and not visited[r, c]:
            # flood fill
            q = deque([(r, c)])
            visited[r, c] = True
            cells = []
            while q:
                rr, cc = q.popleft()
                cells.append((rr, cc))
                for dr, dc in ((1,0),(-1,0),(0,1),(0,-1)):
                    nr, nc = rr+dr, cc+dc
                    if 0 <= nr < RES and 0 <= nc < RES and not grid[nr,nc] and not visited[nr,nc]:
                        visited[nr, nc] = True
                        q.append((nr, nc))
            # 过滤掉边缘(墙外)的大空区域
            on_edge = any(r == 0 or r == RES-1 or c == 0 or c == RES-1 for r, c in cells[:20])
            if not on_edge and len(cells) > 50:
                rs = [x[0] for x in cells]
                cs = [x[1] for x in cells]
                holes.append((len(cells), min(cs), max(cs), min(rs), max(rs)))

holes.sort(reverse=True)
print(f"找到 {len(holes)} 个洞:")
for i, (size, c0, c1, r0, r1) in enumerate(holes[:5]):
    hx0 = xmin + c0 / (RES-1) * (xmax - xmin)
    hx1 = xmin + c1 / (RES-1) * (xmax - xmin)
    hy0 = ymin + r0 / (RES-1) * (ymax - ymin)
    hy1 = ymin + r1 / (RES-1) * (ymax - ymin)
    print(f"  洞{i}: 面积{size}px, x[{hx0:.2f},{hx1:.2f}]宽{hx1-hx0:.2f}m, y[{hy0:.2f},{hy1:.2f}]高{hy1-hy0:.2f}m")

# 用最大的洞作为基础, 向下延伸到地面(y=0)变成门洞
if holes:
    size, c0, c1, r0, r1 = holes[0]
    hx0 = xmin + c0 / (RES-1) * (xmax - xmin)
    hx1 = xmin + c1 / (RES-1) * (xmax - xmin)
    hy_top = ymin + r1 / (RES-1) * (ymax - ymin)  # 洞的顶部(注意y越大像素行号越小)
    hy_bot = ymin + r0 / (RES-1) * (ymax - ymin)  # 洞的底部
    
    # 门洞: x用洞的x范围, 底部到y=0, 顶部比洞顶稍高(多切掉一点)
    door_x0 = hx0 - 0.1
    door_x1 = hx1 + 0.1
    door_y0 = 0.0
    door_y1 = hy_top + 0.3  # 比洞顶高0.3m, 确保切干净
    print(f"\n门洞参数: x∈[{door_x0:.2f},{door_x1:.2f}]宽{door_x1-door_x0:.2f}m, y∈[{door_y0:.2f},{door_y1:.2f}]高{door_y1-door_y0:.2f}m")
    
    # 删除前墙上门洞区域的面
    keep = np.ones(len(f), dtype=bool)
    for i in range(len(f)):
        if not front_mask[i]: continue
        cx, cy = centers[i, 0], centers[i, 1]
        if door_x0 < cx < door_x1 and door_y0 < cy < door_y1:
            keep[i] = False
    print(f"前墙删除 {(~keep).sum()} 个三角形")
    
    # 后墙也切同样的门洞
    back_mask = np.abs(centers[:, 2] - zmax) < 1.0
    cut_back = 0
    for i in range(len(f)):
        if not back_mask[i]: continue
        cx, cy = centers[i, 0], centers[i, 1]
        if door_x0 < cx < door_x1 and door_y0 < cy < door_y1:
            keep[i] = False
            cut_back += 1
    print(f"后墙删除 {cut_back} 个三角形")
    print(f"共删除 {(~keep).sum()} 个, 剩余 {keep.sum()} 个")
    
    f_new = f[keep]
    
    # 导出
    lines = []
    for vv in v:
        lines.append(f"v {vv[0]:.4f} {vv[1]:.4f} {vv[2]:.4f}")
    for fc in f_new:
        lines.append(f"f {fc[0]+1} {fc[1]+1} {fc[2]+1}")
    with open(DST, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print(f"saved {DST}")
