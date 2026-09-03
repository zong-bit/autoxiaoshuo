r"""调试: 查看前墙z附近, x∈[door_x0, door_x1], y∈[0,4.5] 内还有多少三角形, 它们的z分布."""
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
SRC = BASE + r"\poly_outer_room_cut.obj"
DOOR_X0, DOOR_X1 = -3.83, -1.33
DOOR_Y0, DOOR_Y1 = 0.0, 4.5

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

# 门洞区域内的所有三角形
in_door = (centers[:,0] > DOOR_X0) & (centers[:,0] < DOOR_X1) & \
          (centers[:,1] > DOOR_Y0) & (centers[:,1] < DOOR_Y1)
print(f"门洞区域内总三角形数: {in_door.sum()}")
print(f"  z分布: min={centers[in_door,2].min():.2f}, max={centers[in_door,2].max():.2f}")
print(f"  y分布: min={centers[in_door,1].min():.2f}, max={centers[in_door,1].max():.2f}")

# 按z分桶
bins = np.linspace(-5.5, 5.0, 22)
hist, edges = np.histogram(centers[in_door, 2], bins=bins)
print("\nZ分布:")
for i in range(len(hist)):
    if hist[i] > 0:
        print(f"  z∈[{edges[i]:.1f},{edges[i+1]:.1f}]: {hist[i]} 个三角形")

# 前墙附近(z < -4.0)有多少
near_front = in_door & (centers[:,2] < -4.0)
print(f"\n前墙附近(z<-4.0): {near_front.sum()} 个三角形")
if near_front.any():
    ys = centers[near_front, 1]
    print(f"  y范围: [{ys.min():.2f}, {ys.max():.2f}]")
    print(f"  y<2.5的有: {(ys<2.5).sum()} 个")
    print(f"  y<1.0的有: {(ys<1.0).sum()} 个")
