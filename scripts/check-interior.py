import numpy as np

def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts, dtype=np.float64), np.array(faces)

base = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(base + r"\split_inner_room.obj")
tri = v[f]
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
area = np.linalg.norm(n, axis=1) / 2
n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
c = tri.mean(1)

# 内部物体: 排除墙面(x平面 x<-5.4或x>3.1; z平面 z<-4.0或z>5.2)和地板/天花板(y<0.1或y>8.3)
is_wall = (c[:, 0] < -5.4) | (c[:, 0] > 3.1) | (c[:, 2] < -4.0) | (c[:, 2] > 5.2) | (c[:, 1] < 0.1) | (c[:, 1] > 8.3)
interior = ~is_wall
print(f"内部面片: {interior.sum()} / {len(f)}, 面积 {area[interior].sum():.1f} m²")
ci = c[interior]

# 按z分桶看内部物体的分布 (相机在+x看-x, 画面左=+z, 画面右=-z)
print("\n内部物体按z分布 (z正=画面左, z负=画面右):")
for zlo, zhi in [(-4.5, -3), (-3, -1.5), (-1.5, 0), (0, 1.5), (1.5, 3), (3, 4.5), (4.5, 5.6)]:
    m = (ci[:, 2] >= zlo) & (ci[:, 2] < zhi)
    if m.sum() > 5:
        sub = ci[m]
        print(f"  z {zlo:>5}~{zhi:>4}: {m.sum():4d}面  x {sub[:,0].min():6.2f}~{sub[:,0].max():6.2f}  y {sub[:,1].min():5.2f}~{sub[:,1].max():5.2f}")

# 最大单块内部物体 (床应该在画面中偏右 = z负侧)
print("\n内部物体按z×y粗网格 (行=y上到下, 列=z左到右, 值=面数):")
for ylo in [8, 6, 4, 2, 0.5]:
    row = []
    for zlo in [-4.5, -3, -1.5, 0, 1.5, 3, 4.5]:
        m = (ci[:, 1] >= ylo) & (ci[:, 1] < ylo + 2) & (ci[:, 2] >= zlo) & (ci[:, 2] < zlo + 1.5)
        row.append(f"{m.sum():5d}")
    print(f"  y{ylo:>4}: " + " ".join(row))

# 门的z范围复核: +x墙(x>3.1)上的洞 z -1.7~4.6
# 检查门洞两侧墙面: x向面且x>3.1, 按z分布
door_wall = (np.abs(n[:, 0]) > 0.72) & (c[:, 0] > 3.1)
cz = c[door_wall]
print(f"\n+x门墙({door_wall.sum()}面) z直方图:")
hist, edges = np.histogram(cz[:, 2], bins=12)
for i in range(12):
    print(f"  z {edges[i]:6.2f}~{edges[i+1]:6.2f}: {hist[i]:4d}面")
