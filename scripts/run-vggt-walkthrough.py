# VGGT walkthrough 重建：H3 前进穿门视频帧 → 前馈多视图重建（位姿+深度）→ open3d TSDF 融合 → 白膜网格。
# 帧间时序重叠是配准依据——根治"两张不相干的图融不到一起"的问题。
# 用法: python run-vggt-walkthrough.py <视频或帧目录> <输出前缀>
import sys
import glob
import os

sys.path.insert(0, r"E:\ComfyUI_TRELLIS\vggt")
import numpy as np
import torch
import open3d as o3d
import trimesh
from vggt.models.vggt import VGGT
from vggt.utils.load_fn import load_and_preprocess_images
from vggt.utils.pose_enc import pose_encoding_to_extri_intri

inp, out_base = sys.argv[1], sys.argv[2]
WEIGHTS = r"E:\ComfyUI_TRELLIS\models\VGGT-1B\model.pt"
CONF_THR = 1.0

# ---------- 1. 帧准备 ----------
if os.path.isfile(inp):
    frame_dir = os.path.join(os.path.dirname(out_base), "frames")
    os.makedirs(frame_dir, exist_ok=True)
    os.system(f'ffmpeg -y -i "{inp}" -vf fps=4 -q:v 2 "{frame_dir}\\frame_%03d.jpg" >nul 2>&1')
else:
    frame_dir = inp
frames = sorted(glob.glob(os.path.join(frame_dir, "*.jpg")) + glob.glob(os.path.join(frame_dir, "*.png")))
frames = [f for f in frames if "thumb" not in f and "edge" not in f]
if len(frames) < 6:
    raise SystemExit(f"帧太少: {len(frames)}")
print(f"[vggt] {len(frames)} 帧")

# ---------- 2. VGGT 前馈 ----------
device = "cuda"
model = VGGT()
model.load_state_dict(torch.load(WEIGHTS, map_location="cpu", weights_only=True))
model = model.to(device).eval()

images = load_and_preprocess_images(frames).to(device)  # (S,3,H,W) 已归一化
S, _, H, W = images.shape
print(f"[vggt] 输入 {S} 帧 {W}x{H}")
with torch.no_grad(), torch.autocast("cuda", dtype=torch.bfloat16):
    tokens, ps_idx = model.aggregator(images[None])
    pose_enc = model.camera_head(tokens)[-1]
    extrinsic, intrinsic = pose_encoding_to_extri_intri(pose_enc, images.shape[-2:])
    depth_map, depth_conf = model.depth_head(tokens, images[None], ps_idx)

extrinsic = np.ascontiguousarray(extrinsic[0].float().cpu().numpy())   # (S,4,4) world→camera (OpenCV)
intrinsic = np.ascontiguousarray(intrinsic[0].float().cpu().numpy())   # (S,3,3) 像素单位
depth_map = depth_map[0].float().cpu().numpy()      # (S,H,W) 或 (S,1,H,W)
depth_conf = depth_conf[0].float().cpu().numpy()
if depth_map.ndim == 4:
    depth_map = depth_map[:, 0]
if depth_conf.ndim == 4:
    depth_conf = depth_conf[:, 0]
print(f"[vggt] 深度图 {depth_map.shape} 范围 {depth_map[depth_map>0].min():.2f}~{depth_map.max():.2f}")

# ---------- 3. TSDF 融合 ----------
med = float(np.median(depth_map[depth_map > 0]))
voxel = med / 400.0
vol = o3d.pipelines.integration.ScalableTSDFVolume(
    voxel_length=voxel,
    sdf_trunc=voxel * 5,
    color_type=o3d.pipelines.integration.TSDFVolumeColorType.RGB8,
)
colors = np.ascontiguousarray((images.permute(0, 2, 3, 1).cpu().numpy() * 255).astype(np.uint8))
for i in range(S):
    d = np.ascontiguousarray(depth_map[i].astype(np.float32))
    d[depth_conf[i] < CONF_THR] = 0
    if (d > 0).sum() < 100:
        continue
    color_img = o3d.geometry.Image(colors[i])
    rgbd = o3d.geometry.RGBDImage.create_from_color_and_depth(
        color_img, o3d.geometry.Image(d),
        depth_scale=1.0, depth_trunc=med * 8.0, convert_rgb_to_intensity=False,
    )
    K = intrinsic[i]
    cam = o3d.camera.PinholeCameraIntrinsic(W, H, float(K[0, 0]), float(K[1, 1]), float(K[0, 2]), float(K[1, 2]))
    vol.integrate(rgbd, cam, extrinsic[i])
mesh = vol.extract_triangle_mesh()
if len(mesh.vertices) < 500:
    raise SystemExit("TSDF 网格过小")
print(f"[tsdf] {len(mesh.vertices)} 顶点 {len(mesh.triangles)} 面")

# ---------- 4. 地板归一化 ----------
v = np.asarray(mesh.vertices)
ys = np.sort(v[:, 1])
floor_y = float(ys[int(len(ys) * 0.10)])
floor_pts = v[np.abs(v[:, 1] - floor_y) < 0.08]
if len(floor_pts) < 200:
    floor_pts = v
cx, cz = float(floor_pts[:, 0].mean()), float(floor_pts[:, 2].mean())
span_x = float(floor_pts[:, 0].max() - floor_pts[:, 0].min())
span_z = float(floor_pts[:, 2].max() - floor_pts[:, 2].min())
span = max(span_x, span_z, 1e-3)
scale = 10.0 / span
v2 = (v - np.array([cx, floor_y, cz])) * scale
vc = (np.asarray(mesh.vertex_colors) * 255).astype(np.uint8)
tm = trimesh.Trimesh(vertices=v2, faces=np.asarray(mesh.triangles), process=False)
tm.visual.vertex_colors = vc
tm.export(out_base + "_tex.glb")

white = trimesh.Trimesh(vertices=v2, faces=np.asarray(mesh.triangles), process=False)
white.export(out_base + ".obj")

import json
with open(out_base + "_tex.json", "w", encoding="utf8") as f:
    json.dump({
        "objUrl": os.path.basename(out_base) + ".obj",
        "glbUrl": os.path.basename(out_base) + "_tex.glb",
        "transform": {"scale": scale, "center": [cx, floor_y, cz]},
        "vertices": int(len(v2)),
        "faces": int(len(mesh.triangles)),
        "frames": S,
        "spanMeters": 10.0,
        "heightMeters": round(float(v2[:, 1].max() - v2[:, 1].min()), 2),
        "pipeline": "H3-walkthrough + VGGT + TSDF",
    }, f, ensure_ascii=False, indent=2)
print(f"[done] {out_base}.obj / {out_base}_tex.glb")
print(f"  高 {v2[:,1].max()-v2[:,1].min():.1f}m  顶点 {len(v2)}  面 {len(mesh.triangles)}")
