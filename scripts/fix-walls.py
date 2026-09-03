r"""修复csq外间模型: 基于上半墙边缘向下延伸补建墙体到地面, 然后切出门洞.
csq模型前墙只有上半部分(y>2.7), 下半部分缺失. 补建后再切门洞."""
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = BASE + r"\poly_outer_room_csq.obj"
DST = BASE + r"\poly_outer_room_fix.obj"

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
print(f"模型 bbox: x[{v[:,0].min():.2f},{v[:,0].max():.2f}] y[{v[:,1].min():.2f},{v[:,1].max():.2f}] z[{zmin:.2f},{zmax:.2f}]")

# 找前墙下边缘: 前墙最底部的顶点y坐标
front_wall_mask = (np.abs(centers[:, 2] - zmin) < 0.5)
front_verts = set()
for i in range(len(f)):
    if front_wall_mask[i]:
        front_verts.add(f[i, 0])
        front_verts.add(f[i, 1])
        front_verts.add(f[i, 2])

fv = v[list(front_verts)]
print(f"前墙顶点数: {len(fv)}, y范围: [{fv[:,1].min():.2f}, {fv[:,1].max():.2f}]")
print(f"前墙下边缘 y≈{fv[:,1].min():.2f}")

# 找前墙下边缘线: y最低的那一圈顶点
bottom_y = fv[:, 1].min() + 0.15  # 略高于最低点, 找底部边缘带
bottom_mask = (np.abs(centers[:, 2] - zmin) < 0.5) & (centers[:, 1] < bottom_y + 0.3)
print(f"底部边缘三角形: {bottom_mask.sum()} 个")

# 收集底部边缘的x坐标(按x排序, 取每个x位置的下边缘y和z)
bottom_verts_idx = set()
for i in range(len(f)):
    if bottom_mask[i]:
        for j in range(3):
            vi = f[i, j]
            if abs(v[vi, 2] - zmin) < 0.5 and v[vi, 1] < bottom_y + 0.5:
                bottom_verts_idx.add(vi)

bv_idx = list(bottom_verts_idx)
bv = v[bv_idx]
print(f"底部边缘顶点: {len(bv)} 个")

# 按x排序, 生成近似下边缘曲线
order = np.argsort(bv[:, 0])
bx = bv[order, 0]
by = bv[order, 1]
bz = bv[order, 2]

# 采样: 每0.2m取一个下边缘点
xs = np.arange(bx.min() + 0.1, bx.max() - 0.1, 0.2)
edge_pts = []
for x in xs:
    mask = (bx > x - 0.15) & (bx < x + 0.15)
    if mask.sum() < 2:
        continue
    y_low = by[mask].min()
    z_avg = bz[mask].mean()
    edge_pts.append((x, y_low, z_avg))

print(f"采样到 {len(edge_pts)} 个下边缘点")
if edge_pts:
    ys = [p[1] for p in edge_pts]
    print(f"  下边缘y范围: [{min(ys):.2f}, {max(ys):.2f}]")

# 向下延伸补墙: 从下边缘每个点垂直向下到y=0, 生成新顶点和三角形
new_verts = list(v)
new_faces = list(f)
v_offset = len(v)

# 生成底部顶点
floor_y = 0.0
top_pts = []  # (x, y_top, z)
bottom_pts = []  # (x, y_floor, z)

for x, y_low, z in edge_pts:
    top_pts.append((x, y_low, z))
    bottom_pts.append((x, floor_y, z))
    new_verts.append([x, floor_y, z])

# 生成墙面三角形(从上边缘到地面)
for i in range(len(top_pts) - 1):
    # 每个四边形分成两个三角形
    vi_t0 = v_offset + i
    vi_t1 = v_offset + i + 1
    # 找对应的顶部顶点索引(直接用原模型的? 不, 直接用top_pts的坐标但不新建顶点)
    # 简化: 我们新建顶部顶点和底部顶点, 然后连接
    pass

# 更简单的方法: 新建顶部顶点(复制边缘点), 新建底部顶点(地面), 然后连三角面
# 先添加顶部顶点
top_v_start = len(new_verts)
for x, y_low, z in top_pts:
    new_verts.append([x, y_low, z])

bot_v_start = len(new_verts)
for x, y_low, z in top_pts:
    new_verts.append([x, floor_y, z])

n_pts = len(top_pts)
for i in range(n_pts - 1):
    t0 = top_v_start + i
    t1 = top_v_start + i + 1
    b0 = bot_v_start + i
    b1 = bot_v_start + i + 1
    # 两个三角形 (注意法线朝向-z, 即前墙的正面)
    new_faces.append([t0, b0, b1])
    new_faces.append([t0, b1, t1])

print(f"补建前墙下半部分: {n_pts*2} 个新顶点, {2*(n_pts-1)} 个新三角形")

# 同样补建后墙
back_z = zmax
back_mask = (np.abs(centers[:, 2] - zmax) < 0.5)
back_verts_idx = set()
for i in range(len(f)):
    if back_mask[i]:
        for j in range(3):
            vi = f[i, j]
            if abs(v[vi, 2] - zmax) < 0.5:
                back_verts_idx.add(vi)

bav = v[list(back_verts_idx)]
back_bottom_y = bav[:, 1].min() + 0.15
print(f"\n后墙顶点数: {len(bav)}, y范围: [{bav[:,1].min():.2f}, {bav[:,1].max():.2f}], 下边缘≈{bav[:,1].min():.2f}")

back_bottom_mask = (np.abs(centers[:, 2] - zmax) < 0.5) & (centers[:, 1] < back_bottom_y + 0.3)
back_bottom_verts = set()
for i in range(len(f)):
    if back_bottom_mask[i]:
        for j in range(3):
            vi = f[i, j]
            if abs(v[vi, 2] - zmax) < 0.5 and v[vi, 1] < back_bottom_y + 0.5:
                back_bottom_verts.add(vi)

bbv_idx = list(back_bottom_verts)
bbv = v[bbv_idx]
back_order = np.argsort(bbv[:, 0])
back_bx = bbv[back_order, 0]
back_by = bbv[back_order, 1]
back_bz = bbv[back_order, 2]

back_xs = np.arange(back_bx.min() + 0.1, back_bx.max() - 0.1, 0.2)
back_edge = []
for x in back_xs:
    mask = (back_bx > x - 0.15) & (back_bx < x + 0.15)
    if mask.sum() < 2: continue
    back_edge.append((x, back_by[mask].min(), back_bz[mask].mean()))

print(f"后墙下边缘采样点: {len(back_edge)} 个")

# 补建后墙下半部分
back_top_start = len(new_verts)
for x, y_low, z in back_edge:
    new_verts.append([x, y_low, z])

back_bot_start = len(new_verts)
for x, y_low, z in back_edge:
    new_verts.append([x, floor_y, z])

back_n = len(back_edge)
for i in range(back_n - 1):
    t0 = back_top_start + i
    t1 = back_top_start + i + 1
    b0 = back_bot_start + i
    b1 = back_bot_start + i + 1
    # 后墙法线朝+z
    new_faces.append([t0, b1, b0])
    new_faces.append([t0, t1, b1])

print(f"补建后墙下半部分: {back_n*2} 个新顶点, {2*(back_n-1)} 个新三角形")

# 导出补墙后的模型
v2 = np.array(new_verts)
print(f"\n补墙后: {len(v2)} 顶点, {len(new_faces)} 面")

lines = []
for vv in v2:
    lines.append(f"v {vv[0]:.4f} {vv[1]:.4f} {vv[2]:.4f}")
for fc in new_faces:
    lines.append(f"f {fc[0]+1} {fc[1]+1} {fc[2]+1}")
with open(DST, "w", encoding="utf-8") as fh:
    fh.write("\n".join(lines) + "\n")
print(f"saved {DST}")
