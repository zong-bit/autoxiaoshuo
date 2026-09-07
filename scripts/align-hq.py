# 高清点云：重力对齐（不补墙/不补地板）→ 保存对齐点云 → 渲染RGB侧视图
import sys
import numpy as np
import open3d as o3d
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

PLY = sys.argv[1]
OUT_PLY = sys.argv[2]
OUT_PNG = sys.argv[3]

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
rgb = np.clip(0.5 + 0.28209479177387814 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1)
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

if len(vert) >= 2:
    N = np.stack([n for _, _, n in vert])
    _, _, vh = np.linalg.svd(N)
    up = vh[-1]
elif horiz:
    _, seg, n = max(horiz, key=lambda x: len(x[1].points))
    up = n
else:
    up = np.array([0.0, 1.0, 0.0])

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
print(f"  接地端: 下方{below} 上方{above}")
if above > below:
    up = -up
    print("  → 倒置，翻转up")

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
print(f"  up={up.round(3)} 旋转角{np.degrees(np.arccos(np.clip(np.dot(up,target),-1,1))):.1f}° 地板y={floor_y:.4f}")

aligned = pts @ R.T
aligned[:, 1] -= floor_y
print(f"  对齐后 y: {aligned[:,1].min():.4f} ~ {aligned[:,1].max():.4f}")

# 保存对齐点云为PLY（binary，带RGB）
with open(OUT_PLY, "wb") as f:
    f.write(b"ply\nformat binary_little_endian 1.0\n")
    f.write(f"element vertex {len(aligned)}\n".encode())
    f.write(b"property float x\nproperty float y\nproperty float z\n")
    f.write(b"property uchar red\nproperty uchar green\nproperty uchar blue\n")
    f.write(b"end_header\n")
    rgb8 = (rgb * 255).astype(np.uint8)
    out = np.zeros(len(aligned), dtype=[("x","<f4"),("y","<f4"),("z","<f4"),("r","u1"),("g","u1"),("b","u1")])
    out["x"], out["y"], out["z"] = aligned[:,0], aligned[:,1], aligned[:,2]
    out["r"], out["g"], out["b"] = rgb8[:,0], rgb8[:,1], rgb8[:,2]
    f.write(out.tobytes())
print(f"  已保存 {OUT_PLY}")

# 渲染RGB侧视图
fig, axes = plt.subplots(1, 3, figsize=(18, 6))
ax = axes[0]
ax.scatter(aligned[:,2], aligned[:,1], c=rgb, s=0.3, alpha=0.5)
ax.set_title(f"SIDE (z-y) y:{aligned[:,1].min():.2f}~{aligned[:,1].max():.2f}")
ax.set_xlabel("z"); ax.set_ylabel("y"); ax.axhline(0, color="red", lw=0.8); ax.set_aspect("equal")
ax = axes[1]
ax.scatter(aligned[:,0], aligned[:,1], c=rgb, s=0.3, alpha=0.5)
ax.set_title("FRONT (x-y)")
ax.set_xlabel("x"); ax.set_ylabel("y"); ax.axhline(0, color="red", lw=0.8); ax.set_aspect("equal")
ax = axes[2]
ax.scatter(aligned[:,0], aligned[:,2], c=rgb, s=0.3, alpha=0.5)
ax.set_title("TOP (x-z)")
ax.set_xlabel("x"); ax.set_ylabel("z"); ax.set_aspect("equal")
plt.tight_layout()
plt.savefig(OUT_PNG, dpi=110)
print(f"  已保存 {OUT_PNG}")
