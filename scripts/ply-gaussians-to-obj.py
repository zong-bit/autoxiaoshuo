# WorldMirror 高斯点云 PLY → 低模白膜 OBJ（poisson 重建 + 简化到目标面数）
# 用法: python ply-gaussians-to-obj.py <input.ply> <output.obj> [target_faces=15000]
import sys
import numpy as np
import open3d as o3d

PLY = sys.argv[1]
OUT = sys.argv[2]
TARGET_FACES = int(sys.argv[3]) if len(sys.argv) > 3 else 15000

print(f"[ply2obj] 读取 {PLY} ...")
pcd = o3d.io.read_point_cloud(PLY)
print(f"[ply2obj] 原始点数: {len(pcd.points)}")

# 高斯 PLY 可能带 opacity，过滤低透明度点
try:
    op = np.asarray(pcd.point["opacity"])
    keep = 1.0 / (1.0 + np.exp(-op)) > 0.05
    pcd = pcd.select_by_index(np.where(keep)[0])
    print(f"[ply2obj] opacity 过滤后: {len(pcd.points)}")
except Exception:
    print("[ply2obj] 无 opacity 属性，跳过过滤")

# 统计离群点去除（去掉稀疏噪点）
pcd, _ = pcd.remove_statistical_outlier(nb_neighbors=20, std_ratio=2.0)
print(f"[ply2obj] 离群点去除后: {len(pcd.points)}")

# 体素降采样，控制 poisson 输入规模
bbox = pcd.get_axis_aligned_bounding_box()
extent = bbox.get_extent()
voxel = max(extent) / 200.0
pcd_down = pcd.voxel_down_sample(voxel)
print(f"[ply2obj] 体素降采样(voxel={voxel:.4f}): {len(pcd_down.points)}")

# 估计法线
pcd_down.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=voxel * 4, max_nn=30))
pcd_down.orient_normals_consistent_tangent_plane(30)

# poisson 重建
print("[ply2obj] poisson 重建 ...")
mesh, densities = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(
    pcd_down, depth=9, scale=1.1, linear_fit=True
)

# 按密度裁剪低置信度面
densities = np.asarray(densities)
d_thresh = np.percentile(densities, 2.0)
mesh.remove_vertices_by_mask(densities < d_thresh)
print(f"[ply2obj] poisson 网格: {len(mesh.vertices)} 顶点 / {len(mesh.triangles)} 面")

# 简化到目标面数
if len(mesh.triangles) > TARGET_FACES:
    mesh = mesh.simplify_quadric_decimation(target_number_of_triangles=TARGET_FACES)
    print(f"[ply2obj] 简化到 {len(mesh.triangles)} 面")

# 清理退化面
mesh.remove_degenerate_triangles()
mesh.remove_duplicated_triangles()
mesh.remove_duplicated_vertices()
mesh.remove_unreferenced_vertices()

o3d.io.write_triangle_mesh(OUT, mesh)
print(f"[ply2obj] 完成 → {OUT} ({len(mesh.vertices)} 顶点 / {len(mesh.triangles)} 面)")
