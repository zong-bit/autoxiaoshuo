# 高清点云朝向分析：只判断重力方向，不补墙/不补地板
import sys
import numpy as np
import open3d as o3d

PLY = sys.argv[1]

def read_ply(path):
    with open(path, "rb") as f:
        data = f.read()
    he = data.find(b"end_header\n") + len(b"end_header\n")
    header = data[:he].decode("ascii", "ignore")
    n = 0
    props = []
    inv = False
    for ln in header.strip().split("\n"):
        p = ln.split()
        if p[0] == "element":
            inv = p[1] == "vertex"
            if inv:
                n = int(p[2])
        elif p[0] == "property" and inv:
            props.append((p[2], p[1]))
    dm = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he : he + n * dt.itemsize], dtype=dt)

v = read_ply(PLY)
pts = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
pcd = o3d.geometry.PointCloud()
pcd.points = o3d.utility.Vector3dVector(pts)
print(f"点数: {len(pts)}")

down = pcd.voxel_down_sample(0.008)
down.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=0.03, max_nn=30))
remaining = down
planes = []
for _ in range(8):
    if len(remaining.points) < 300:
        break
    model, inliers = remaining.segment_plane(distance_threshold=0.015, ransac_n=3, num_iterations=2000)
    if len(inliers) < 300:
        break
    seg = remaining.select_by_index(inliers)
    planes.append((model, seg))
    remaining = remaining.select_by_index(inliers, invert=True)

vert, horiz = [], []
for model, seg in planes:
    n = np.array(model[:3]); n = n / np.linalg.norm(n)
    if abs(n[1]) < 0.5:
        vert.append((model, seg, n))
    elif abs(n[1]) > 0.7:
        horiz.append((model, seg, n))
    print(f"  平面: 法线{n.round(3)} 垂直度{abs(n[1]):.3f} 点{len(seg.points)} {'墙' if abs(n[1])<0.5 else ('水平' if abs(n[1])>0.7 else '斜')}")

if len(vert) >= 2:
    N = np.stack([n for _, _, n in vert])
    _, _, vh = np.linalg.svd(N)
    up = vh[-1]
    print(f"  墙面数={len(vert)}，SVD重力方向up={up.round(3)}")
elif horiz:
    _, seg, n = max(horiz, key=lambda x: len(x[1].points))
    up = n
    print(f"  无墙面，用最大水平面法线 up={up.round(3)}")
else:
    up = np.array([0.0, 1.0, 0.0])
    print(f"  无平面，默认 up={up.round(3)}")

# 垂直结构接地端分析
proj = pts @ up
cell = 0.02
xi = np.floor((pts[:, 0] - pts[:, 0].min()) / cell).astype(int)
zi = np.floor((pts[:, 2] - pts[:, 2].min()) / cell).astype(int)
key = xi * 100000 + zi
order = np.argsort(key)
keys = key[order]; projs = proj[order]
uniq, starts = np.unique(keys, return_index=True)
starts = np.append(starts, len(keys))
below = above = 0
ground_pts = []
for i in range(len(uniq)):
    seg = projs[starts[i]:starts[i + 1]]
    if len(seg) < 20:
        continue
    rng = seg.max() - seg.min()
    if rng < 0.15:
        continue
    mid = (seg.min() + seg.max()) / 2
    centroid = seg.mean()
    idx = order[starts[i]:starts[i + 1]]
    if centroid < mid:
        below += 1
        ground_pts.append(pts[idx[np.argmin(seg)]])
    else:
        above += 1
        ground_pts.append(pts[idx[np.argmax(seg)]])
ground_pts = np.array(ground_pts)
print(f"  垂直结构接地端: 下方{below} 上方{above} (共{len(ground_pts)})")
if above > below:
    up = -up
    print("  → 多数接地端在上方 → 原始点云倒置，翻转up")

target = np.array([0.0, 1.0, 0.0])
axis = np.cross(up, target)
an = np.linalg.norm(axis)
if an < 1e-6:
    R = np.eye(3) if np.dot(up, target) > 0 else o3d.geometry.get_rotation_matrix_from_axis_angle([np.pi, 0, 0])
else:
    axis = axis / an
    angle = np.arccos(np.clip(np.dot(up, target), -1.0, 1.0))
    R = o3d.geometry.get_rotation_matrix_from_axis_angle(axis * angle)
T = np.eye(4); T[:3, :3] = R

ground_rot = ground_pts @ R.T
floor_y = np.percentile(ground_rot[:, 1], 25)
T[1, 3] = -floor_y
print(f"  重力方向up={up.round(3)} 旋转角{np.degrees(np.arccos(np.clip(np.dot(up,target),-1,1))):.1f}° 地板y={floor_y:.4f}")

# 对齐后验证
aligned = pts @ R.T
aligned[:, 1] -= floor_y
print(f"  对齐后 y: {aligned[:,1].min():.4f} ~ {aligned[:,1].max():.4f} (高{abs(aligned[:,1].max()-aligned[:,1].min()):.3f})")
# 对齐后分层
hist, edges = np.histogram(aligned[:,1], bins=12)
for i in range(12):
    bar = "#" * int(hist[i] / max(hist.max(), 1) * 40)
    print(f"    y={edges[i]:+.3f}~{edges[i+1]:+.3f} n={hist[i]:6d} {bar}")
