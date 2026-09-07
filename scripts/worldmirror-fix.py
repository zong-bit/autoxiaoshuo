# WorldMirror 点云修复：重力对齐（修上下颠倒）+ 补地面 + 补墙面 → 合并 GLB
# 用法: python worldmirror-fix.py <input.ply> <output.glb> [target_points=150000] [scale=8.0]
# 社区方案参考: FishFarm-robotics/pointcloud-plane-segmentation（迭代RANSAC找地板 + 重力对齐）
import sys
import json
import struct
import numpy as np
import open3d as o3d

PLY = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 150000
SCALE = float(sys.argv[4]) if len(sys.argv) > 4 else 8.0
SH_C0 = 0.28209479177387814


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


def find_floor_and_align(pcd):
    """重力对齐：用墙面推断重力方向 + 垂直结构接地端确定上下（修上下颠倒）
    思路：RANSAC检测平面 → 竖直面=墙，up=垂直于所有墙面法线（SVD最小奇异向量）；
    up符号由垂直结构（家具/柜台）的接地端密度决定——家具从地板向上立，
    接地端（底座）密集；若多数接地端在up高端则原始点云倒置，翻转up；
    地板高度 = 接地端位置（不是墙面最低点，因为地板缺失时墙面可能只检测到上半段）。
    """
    down = pcd.voxel_down_sample(0.008)
    down.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=0.03, max_nn=30))
    remaining = down
    planes = []  # (model, inlier_cloud)
    for _ in range(8):
        if len(remaining.points) < 300:
            break
        model, inliers = remaining.segment_plane(distance_threshold=0.015, ransac_n=3, num_iterations=2000)
        if len(inliers) < 300:
            break
        seg = remaining.select_by_index(inliers)
        planes.append((model, seg))
        remaining = remaining.select_by_index(inliers, invert=True)

    if not planes:
        return np.eye(4), None

    vert, horiz = [], []
    for model, seg in planes:
        n = np.array(model[:3])
        n = n / np.linalg.norm(n)
        if abs(n[1]) < 0.5:
            vert.append((model, seg, n))
        elif abs(n[1]) > 0.7:
            horiz.append((model, seg, n))
        print(f"  平面: 法线{n.round(3)} 垂直度{abs(n[1]):.3f} 点{len(seg.points)} {'墙' if abs(n[1])<0.5 else ('水平' if abs(n[1])>0.7 else '斜')}")

    # 重力方向 up = 垂直于所有墙面法线
    if len(vert) >= 2:
        N = np.stack([n for _, _, n in vert])
        _, _, vh = np.linalg.svd(N)
        up = vh[-1]
    elif horiz:
        _, seg, n = max(horiz, key=lambda x: len(x[1].points))
        up = n
    else:
        up = np.array([0.0, 1.0, 0.0])

    # 垂直结构接地端分析：确定 up 符号 + 地板位置
    pts = np.asarray(pcd.points)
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
        print("  多数接地端在上方 → 原始点云倒置，翻转up")

    target = np.array([0.0, 1.0, 0.0])
    axis = np.cross(up, target)
    an = np.linalg.norm(axis)
    if an < 1e-6:
        R = np.eye(3) if np.dot(up, target) > 0 else o3d.geometry.get_rotation_matrix_from_axis_angle([np.pi, 0, 0])
    else:
        axis = axis / an
        angle = np.arccos(np.clip(np.dot(up, target), -1.0, 1.0))
        R = o3d.geometry.get_rotation_matrix_from_axis_angle(axis * angle)
    T = np.eye(4)
    T[:3, :3] = R

    # 地板高度 = 接地端旋转后的 y 分位（25%分位抗离群）
    ground_rot = ground_pts @ R.T
    floor_y = np.percentile(ground_rot[:, 1], 25)
    T[1, 3] = -floor_y
    print(f"  重力方向up: {up.round(3)} 旋转角{np.degrees(np.arccos(np.clip(np.dot(up,target),-1,1))):.1f}° 地板y={floor_y:.4f}")
    return T, None


def convex_hull_2d(pts):
    """2D凸包（x-z投影），返回按逆时针排序的顶点索引"""
    from scipy.spatial import ConvexHull

    hull = ConvexHull(pts)
    return hull.vertices


def build_floor_mesh(pcd_aligned):
    """在 y=0 生成覆盖房间足迹的地板网格"""
    pts = np.asarray(pcd_aligned.points)
    # 取 y 接近 0 的点（地板层 ±0.1）的足迹
    floor_pts = pts[np.abs(pts[:, 1]) < 0.1]
    if len(floor_pts) < 3:
        floor_pts = pts
    # 用全部点的凸包作为房间足迹（更稳）
    all_pts = pts
    from scipy.spatial import ConvexHull

    hull = ConvexHull(all_pts[:, [0, 2]])
    verts2d = all_pts[hull.vertices][:, [0, 2]]
    # 逆时针
    cx, cz = verts2d.mean(0)
    ang = np.arctan2(verts2d[:, 1] - cz, verts2d[:, 0] - cx)
    verts2d = verts2d[np.argsort(ang)]
    n = len(verts2d)
    verts = np.zeros((n, 3))
    verts[:, 0] = verts2d[:, 0]
    verts[:, 2] = verts2d[:, 1]
    faces = []
    for i in range(1, n - 1):
        faces.append([0, i, i + 1])
    return verts.astype(np.float32), np.array(faces, np.int32)


def build_wall_meshes(pcd_aligned, floor_y=0.0):
    """检测竖直墙面（RANSAC），生成从地板到天花板的矩形墙"""
    down = pcd_aligned.voxel_down_sample(0.01)
    down.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=0.04, max_nn=30))
    remaining = down
    walls = []
    for _ in range(6):
        if len(remaining.points) < 300:
            break
        model, inliers = remaining.segment_plane(distance_threshold=0.02, ransac_n=3, num_iterations=2000)
        if len(inliers) < 300:
            break
        n = np.array(model[:3])
        n = n / np.linalg.norm(n)
        # 竖直墙面：法线接近水平（y分量小）
        if abs(n[1]) > 0.5:
            remaining = remaining.select_by_index(inliers, invert=True)
            continue
        seg = remaining.select_by_index(inliers)
        pts = np.asarray(seg.points)
        # 墙面在平面上的2D范围（u=沿墙方向, v=高度）
        # 平面法线 n，取一个沿墙方向 u_axis
        u_axis = np.cross(n, [0, 1, 0])
        u_axis = u_axis / np.linalg.norm(u_axis)
        v_axis = np.array([0.0, 1.0, 0.0])
        # 平面上一点
        d = model[3]
        p0 = -d * n
        proj = pts - p0
        u = proj @ u_axis
        v = proj @ v_axis
        umin, umax = u.min(), u.max()
        vmin, vmax = v.min(), v.max()
        # 墙从地板到最高点
        vmin = min(vmin, floor_y)
        # 生成矩形（4角）
        corners = [
            p0 + u_axis * umin + v_axis * vmin,
            p0 + u_axis * umax + v_axis * vmin,
            p0 + u_axis * umax + v_axis * vmax,
            p0 + u_axis * umin + v_axis * vmax,
        ]
        verts = np.array(corners, np.float32)
        faces = np.array([[0, 1, 2], [0, 2, 3]], np.int32)
        walls.append((verts, faces, len(pts)))
        remaining = remaining.select_by_index(inliers, invert=True)
    return walls


def write_glb(OUT, primitives):
    """primitives: list of dict {mode, pos, col?, faces?, mat}"""
    gltf = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}], "meshes": [{"primitives": []}], "materials": [], "accessors": [], "bufferViews": [], "buffers": []}
    bin_chunks = []
    offset = 0
    for i, p in enumerate(primitives):
        pos = np.asarray(p["pos"], np.float32)
        n = len(pos)
        has_col = p.get("col") is not None
        has_idx = p.get("faces") is not None
        attrs = {"POSITION": len(gltf["accessors"])}
        gltf["accessors"].append({"bufferView": len(gltf["bufferViews"]), "componentType": 5126, "count": n, "type": "VEC3", "min": pos.min(0).astype(float).tolist(), "max": pos.max(0).astype(float).tolist()})
        gltf["bufferViews"].append({"buffer": 0, "byteOffset": offset, "byteLength": n * 12})
        bin_chunks.append(pos.tobytes())
        offset += n * 12
        if has_col:
            col = np.asarray(p["col"], np.float32)
            attrs["COLOR_0"] = len(gltf["accessors"])
            gltf["accessors"].append({"bufferView": len(gltf["bufferViews"]), "componentType": 5126, "count": n, "type": "VEC3", "min": col.min(0).astype(float).tolist(), "max": col.max(0).astype(float).tolist()})
            gltf["bufferViews"].append({"buffer": 0, "byteOffset": offset, "byteLength": n * 12})
            bin_chunks.append(col.tobytes())
            offset += n * 12
        prim = {"attributes": attrs, "mode": p["mode"], "material": i}
        if has_idx:
            faces = np.asarray(p["faces"], np.int32).reshape(-1)
            prim["indices"] = len(gltf["accessors"])
            gltf["accessors"].append({"bufferView": len(gltf["bufferViews"]), "componentType": 5125, "count": len(faces), "type": "SCALAR"})
            gltf["bufferViews"].append({"buffer": 0, "byteOffset": offset, "byteLength": len(faces) * 4})
            bin_chunks.append(faces.tobytes())
            offset += len(faces) * 4
        gltf["meshes"][0]["primitives"].append(prim)
        if p["mode"] == 0:
            gltf["materials"].append({"name": "points", "pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1]}})
        else:
            c = p.get("color", [0.82, 0.84, 0.88, 1.0])
            gltf["materials"].append({"name": "mesh", "pbrMetallicRoughness": {"baseColorFactor": c}, "doubleSided": True})
    bin_data = b"".join(bin_chunks)
    pad = (4 - len(bin_data) % 4) % 4
    bin_data += b"\x00" * pad
    gltf["buffers"].append({"byteLength": len(bin_data)})
    json_data = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_pad = (4 - len(json_data) % 4) % 4
    json_data += b" " * json_pad
    total = 12 + 8 + len(json_data) + 8 + len(bin_data)
    with open(OUT, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(json_data), b"JSON"))
        f.write(json_data)
        f.write(struct.pack("<I4s", len(bin_data), b"BIN\x00"))
        f.write(bin_data)
    print(f"  写入 {OUT} ({total // 1024}KB)")


print(f"[wmfix] 读取 {PLY} ...")
v = read_ply(PLY)
means = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
rgb = np.clip(0.5 + SH_C0 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1).astype(np.float32)
print(f"[wmfix] 原始点数: {len(means)}")

# 1. 重力对齐（修上下颠倒）
print("[wmfix] 检测地板并重力对齐 ...")
pcd = o3d.geometry.PointCloud()
pcd.points = o3d.utility.Vector3dVector(means)
T, floor_idx = find_floor_and_align(pcd)
pcd_aligned = pcd.transform(T)
aligned = np.asarray(pcd_aligned.points)
print(f"[wmfix] 对齐后: x:{aligned[:,0].min():.3f}~{aligned[:,0].max():.3f} y:{aligned[:,1].min():.3f}~{aligned[:,1].max():.3f} z:{aligned[:,2].min():.3f}~{aligned[:,2].max():.3f}")

# 2. 缩放
aligned = aligned * SCALE
print(f"[wmfix] 缩放x{SCALE}: y范围 {aligned[:,1].min():.2f}~{aligned[:,1].max():.2f}")

# 3. 降采样点云
if len(aligned) > TARGET:
    idx = np.random.default_rng(0).choice(len(aligned), TARGET, replace=False)
    aligned, rgb = aligned[idx], rgb[idx]
print(f"[wmfix] 点云 {len(aligned)} 点")

# 4. 生成地板网格
print("[wmfix] 生成地板网格 ...")
pcd_scaled = o3d.geometry.PointCloud()
pcd_scaled.points = o3d.utility.Vector3dVector(aligned)
floor_verts, floor_faces = build_floor_mesh(pcd_scaled)
print(f"  地板: {len(floor_verts)} 顶点 {len(floor_faces)} 面")

# 5. 生成墙面网格
print("[wmfix] 检测墙面 ...")
walls = build_wall_meshes(pcd_scaled)
print(f"  墙面: {len(walls)} 面")

# 6. 组装 GLB
prims = []
prims.append({"mode": 0, "pos": aligned, "col": rgb})
prims.append({"mode": 4, "pos": floor_verts, "faces": floor_faces, "col": None, "color": [0.78, 0.80, 0.85, 1.0]})
for wv, wf, wpts in walls:
    prims.append({"mode": 4, "pos": wv, "faces": wf, "col": None, "color": [0.85, 0.87, 0.90, 1.0]})

print("[wmfix] 写入 GLB ...")
write_glb(OUT, prims)
print("[wmfix] 完成")
