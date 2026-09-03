r"""在 csq 外间模型上前墙切出门洞: 删除前墙上 x∈[x0,x1], y∈[0,4.5] 的所有面.
csq 模型有完整前后墙, 但门洞是悬浮的"窗户", 需要向下切到地面变成真正的门."""
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = BASE + r"\poly_outer_room_csq.obj"
DST = BASE + r"\poly_outer_room_cut.obj"

v_list, f_list = [], []
with open(SRC, "r", encoding="utf-8") as fh:
    for line in fh:
        p = line.split()
        if not p:
            continue
        if p[0] == "v":
            v_list.append([float(p[1]), float(p[2]), float(p[3])])
        elif p[0] == "f":
            idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
            for i in range(1, len(idx) - 1):
                f_list.append([idx[0], idx[i], idx[i + 1]])

v = np.array(v_list)
f = np.array(f_list)

# 找前墙(z最小处的墙)
zmin = v[:, 2].min()
tri = v[f]
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
centers = tri.mean(1)

# 前墙: z接近zmin且法线朝-z
front_mask = (np.abs(centers[:, 2] - zmin) < 0.3) & (n[:, 2] < -0.7)
print(f"前墙面: {front_mask.sum()} 个三角形, z≈{zmin:.1f}")

# 前墙x范围
fx = centers[front_mask, 0]
print(f"前墙 x∈[{fx.min():.2f}, {fx.max():.2f}], 宽{fx.max()-fx.min():.2f}m")

# 找到门洞中心x(从前墙的洞位置推断): 看x方向上哪些位置面最少
xedges = np.linspace(fx.min(), fx.max(), 80)
xcounts = np.zeros(79)
for i in range(79):
    xcounts[i] = ((centers[front_mask, 0] >= xedges[i]) & (centers[front_mask, 0] < xedges[i+1])).sum()
# 找面数最少的x区间(即洞)
min_idx = np.argmin(xcounts)
door_x = (xedges[min_idx] + xedges[min_idx+1]) / 2
print(f"前墙最薄处 x≈{door_x:.2f} (面数={xcounts[min_idx]})")

# 门洞尺寸: 宽2.5m, 高4.5m(从地面y=0起), 位置靠左(对齐原图门洞位置)
DOOR_W = 2.5
DOOR_H = 4.5
door_x0 = fx.min() + 0.3   # 左墙垛0.3m
door_x1 = door_x0 + DOOR_W
print(f"切门洞: x∈[{door_x0:.2f}, {door_x1:.2f}], y∈[0, {DOOR_H:.1f}]")

# 删除前墙区域门洞内的所有面(放宽条件: z在墙前后1m内都算)
keep = np.ones(len(f), dtype=bool)
front_wall_z = zmin
for i in range(len(f)):
    cx, cy, cz = centers[i]
    if abs(cz - front_wall_z) > 1.0:
        continue
    if door_x0 < cx < door_x1 and 0.0 < cy < DOOR_H:
        keep[i] = False

f_temp = f[keep]
print(f"前墙区域删除 {(~keep).sum()} 个三角形")

# 同样处理后墙
back_wall_z = v[:, 2].max()
for i in range(len(f)):
    if not keep[i]:
        continue
    cx, cy, cz = centers[i]
    if abs(cz - back_wall_z) > 1.0:
        continue
    if door_x0 < cx < door_x1 and 0.0 < cy < DOOR_H:
        keep[i] = False

f_new = f[keep]
print(f"前后墙共删除 {(~keep).sum()} 个三角形, 最终 {len(f_new)} 个")

# 导出
lines = []
for vv in v:
    lines.append(f"v {vv[0]:.4f} {vv[1]:.4f} {vv[2]:.4f}")
for fc in f_new:
    lines.append(f"f {fc[0]+1} {fc[1]+1} {fc[2]+1}")
with open(DST, "w", encoding="utf-8") as fh:
    fh.write("\n".join(lines) + "\n")
print(f"saved {DST}")
