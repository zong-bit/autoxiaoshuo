# 连片mesh后处理 v2：读对齐点云PLY(x,y,z,r,g,b) → Open3D Poisson连片 → 颜色KNN渐变 → GLB
# 用法: python meshingv2.py <input.ply(rgb)> <output.glb> [target_points=400000] [depth=8] [knn=6]
import sys
import json
import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

SH_C0 = 0.28209479177387814
INPUT = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 400000
DEPTH = int(sys.argv[4]) if len(sys.argv) > 4 else 8
KNN = int(sys.argv[5]) if len(sys.argv) > 5 else 6


def read_ply(p):
    with open(p, "rb") as f:
        data = f.read()
    he = data.find(b"end_header\n") + len(b"end_header\n")
    header = data[:he].decode("ascii", "ignore")
    n = 0; props = []
    for ln in header.strip().split("\n"):
        q = ln.split()
        if q[0] == "element" and q[1] == "vertex":
            n = int(q[2])
        elif q[0] == "property":
            props.append((q[2], q[1]))
    dm = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he: he + n * dt.itemsize], dtype=dt)


print(f"[mesh] 读取 {INPUT} ...")
v = read_ply(INPUT)
means = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
if "f_dc_0" in v.dtype.names:
    rgb = np.clip(0.5 + SH_C0 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1).astype(np.float64)
elif "r" in v.dtype.names:
    rgb = np.stack([v["r"], v["g"], v["b"]], 1).astype(np.float64) / 255.0
elif "red" in v.dtype.names:
    rgb = np.stack([v["red"], v["green"], v["blue"]], 1).astype(np.float64) / 255.0
else:
    rgb = np.full((len(means), 3), 0.7, dtype=np.float64)
print(f"[mesh] 颜色均值 {rgb.mean(0).round(3)} 范围 {rgb.min(0).round(2)}~{rgb.max(0).round(2)}")
print(f"[mesh] 原始 {len(means):,} 点 (输入已由 align-hq 对齐)")

# ---- 随机降采样(保密度) ----
N = len(means)
if N > TARGET:
    rng = np.random.default_rng(0)
    idx = np.sort(rng.choice(N, TARGET, replace=False))
    means_d = means[idx]; rgb_d = rgb[idx]
else:
    means_d = means; rgb_d = rgb
print(f"[mesh] 随机降采样 -> {len(means_d):,} 点")

# ---- Open3D 法向估计 + Poisson 连片 ----
pcd = o3d.geometry.PointCloud()
pcd.points = o3d.utility.Vector3dVector(means_d)
bbox_len = np.max(pcd.get_axis_aligned_bounding_box().get_extent())
radius = max(bbox_len * 0.005, 1e-3)
pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=radius, max_nn=30))
print(f"[mesh] Poisson 重建 (depth={DEPTH}, radius={radius:.4f})...")
mesh, densities = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(
    pcd, depth=DEPTH, linear_fit=False)
dens = np.asarray(densities)
tri = np.asarray(mesh.triangles)
print(f"[mesh] poisson 顶点 {len(np.asarray(mesh.vertices)):,},  面 {len(tri):,}")
if dens.size and dens.size == len(np.asarray(mesh.vertices)):
    keep = dens >= np.quantile(dens, 0.02)
    tri_keep = tri[keep[tri].all(axis=1)]
    mesh.triangles = o3d.utility.Vector3iVector(tri_keep)
    mesh.remove_unreferenced_vertices()
    print(f"[mesh] 低密度过滤后 顶点 {len(np.asarray(mesh.vertices)):,}, 面 {len(np.asarray(mesh.triangles)):,}")

mesh.compute_vertex_normals()
mesh_verts = np.asarray(mesh.vertices)
mesh_faces = np.asarray(mesh.triangles)

# ---- 颜色 KNN 渐变映射到 mesh 顶点 ----
print(f"[mesh] KNN({KNN}) 颜色渐变映射...")
dist, idn = cKDTree(means_d, leafsize=16).query(mesh_verts, k=min(KNN, len(means_d)))
dw = np.maximum(dist, 1e-6)
if dw.ndim == 1:
    dw = dw[:, None]; idn = idn[:, None]
w = 1.0 / dw
wn = w / w.sum(axis=1, keepdims=True)
vc = np.einsum('ij,ijk->ik', wn, rgb_d[idn])
vc = np.clip(vc, 0, 1)
vc8 = (vc * 255).astype(np.uint8)
# 诊断：取色是否落到空隙。网格顶点离最近真实点的距离分布，越小越好，太大说明表面飘在空洞里被平均成灰
d0 = dist[:, 0] if dist.ndim == 2 else dist
print(f"[mesh] 取色距离诊断: 网格顶点到最近点 中位 {np.median(d0)*1000:.1f}mm / "
      f"P90 {np.percentile(d0,90)*1000:.1f}mm / 超过5cm的顶点占 {100*(d0>0.05).mean():.1f}%")

# ---- 导出 GLB(手写，确保包含 COLOR_0 顶点色) ----
import struct as _st


def write_glb(verts, faces, colors, out):
    """verts: Nx3 float, faces: Mx3 int, colors: Nx3 uint8"""
    pos = verts.astype(np.float32)
    col = (colors.astype(np.float32) / 255.0).astype(np.float32)  # VEC3 float
    idx = faces.astype(np.uint32)
    N = len(pos); M = len(idx)
    pos_min = pos.min(0).astype(float).tolist(); pos_max = pos.max(0).astype(float).tolist()
    col_min = col.min(0).astype(float).tolist(); col_max = col.max(0).astype(float).tolist()
    bin_pos = pos.tobytes()
    bin_col = col.tobytes()
    bin_idx = idx.tobytes()
    bin_data = bin_pos + bin_col + bin_idx
    pad = (4 - len(bin_data) % 4) % 4
    bin_data += b"\x00" * pad
    # accessor componentType: 5125=uint32, 5126=float
    acc = [
        {"bufferView": 2, "componentType": 5125, "count": M, "type": "SCALAR",
         "min": [0], "max": [int(idx.max())]},
        {"bufferView": 0, "componentType": 5126, "count": N, "type": "VEC3",
         "min": pos_min, "max": pos_max},
        {"bufferView": 1, "componentType": 5126, "count": N, "type": "VEC3",
         "min": col_min, "max": col_max},
    ]
    bv = [
        {"buffer": 0, "byteOffset": 0, "byteLength": N * 12},
        {"buffer": 0, "byteOffset": N * 12, "byteLength": N * 12},
        {"buffer": 0, "byteOffset": N * 24, "byteLength": M * 4},
    ]
    mat = [{"name": "mesh_vcolor", "pbrMetallicRoughness": {
        "baseColorFactor": [1.0, 1.0, 1.0, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.9},
        "doubleSided": True}]
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "scene_mesh"}],
        "meshes": [{"primitives": [{
            "attributes": {"POSITION": 1, "COLOR_0": 2},
            "indices": 0, "mode": 4, "material": 0}], "name": "scene"}],
        "materials": mat,
        "accessors": acc, "bufferViews": bv,
        "buffers": [{"byteLength": len(bin_data)}],
    }
    j = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jp = (4 - len(j) % 4) % 4
    j += b" " * jp
    total = 12 + 8 + len(j) + 8 + len(bin_data)
    with open(out, "wb") as f:
        f.write(_st.pack("<4sII", b"glTF", 2, total))
        f.write(_st.pack("<I4s", len(j), b"JSON"))
        f.write(j)
        f.write(_st.pack("<I4s", len(bin_data), b"BIN\x00"))
        f.write(bin_data)


write_glb(mesh_verts, mesh_faces, vc8, OUT)
print(f"[mesh] 完成 -> {OUT} ({len(mesh_verts):,} 顶点, {len(mesh_faces):,} 面)")
print(f"[mesh] 尺寸 x:{mesh_verts[:,0].min():.2f}~{mesh_verts[:,0].max():.2f} "
      f"y:{mesh_verts[:,1].min():.2f}~{mesh_verts[:,1].max():.2f} "
      f"z:{mesh_verts[:,2].min():.2f}~{mesh_verts[:,2].max():.2f}")