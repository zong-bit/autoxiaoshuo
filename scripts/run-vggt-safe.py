# VGGT walkthrough 重建 - 安全版（3080Ti 12G显存）
# 策略：均匀采样8帧 + 低分辨率 + 分片推理 + 显存监控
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

def gpu_mem_gb():
    r = torch.cuda.memory_reserved() / 1e9
    a = torch.cuda.memory_allocated() / 1e9
    return r, a

inp, out_base = sys.argv[1], sys.argv[2]
WEIGHTS = r"E:\ComfyUI_TRELLIS\models\VGGT-1B\model.pt"
CONF_THR = 1.0
MAX_FRAMES = 8      # 最多8帧，控制显存
TARGET_H = 256      # 降低分辨率

# ---------- 1. 帧准备 ----------
if os.path.isfile(inp):
    frame_dir = os.path.join(os.path.dirname(out_base), "frames")
    os.makedirs(frame_dir, exist_ok=True)
    os.system(f'ffmpeg -y -i "{inp}" -vf fps=4 -q:v 2 "{frame_dir}\\frame_%03d.jpg" >nul 2>&1')
else:
    frame_dir = inp
frames = sorted(glob.glob(os.path.join(frame_dir, "*.jpg")) + glob.glob(os.path.join(frame_dir, "*.png")))
frames = [f for f in frames if "thumb" not in f and "edge" not in f]
if len(frames) < 4:
    raise SystemExit(f"帧太少: {len(frames)}")

# 均匀采样 MAX_FRAMES 帧
if len(frames) > MAX_FRAMES:
    idx = np.linspace(0, len(frames)-1, MAX_FRAMES, dtype=int)
    frames = [frames[i] for i in idx]
print(f"[vggt] 使用 {len(frames)} 帧（从总帧数均匀采样）")

# ---------- 2. 加载模型 ----------
device = "cuda"
print("[vggt] 加载模型中（约5GB，加载中显存会短暂升高）...")
model = VGGT()
state = torch.load(WEIGHTS, map_location="cpu", weights_only=True)
model.load_state_dict(state)
del state
model = model.to(device).eval()
r, a = gpu_mem_gb()
print(f"[vggt] 模型加载完成  显存: reserved={r:.1f}GB allocated={a:.1f}GB")

# ---------- 3. 加载图像 ----------
images = load_and_preprocess_images(frames).to(device)
# 缩放到目标高度（节省显存）
S, _, H, W = images.shape
if H > TARGET_H:
    scale = TARGET_H / H
    new_h, new_w = TARGET_H, int(W * scale)
    images = torch.nn.functional.interpolate(images, size=(new_h, new_w), mode="bilinear", align_corners=False)
    H, W = new_h, new_w
print(f"[vggt] 输入 {S} 帧 {W}x{H}")
r, a = gpu_mem_gb()
print(f"[vggt] 显存: reserved={r:.1f}GB allocated={a:.1f}GB")

# ---------- 4. VGGT 前馈 ----------
torch.cuda.empty_cache()
print("[vggt] 开始前馈推理...")
with torch.no_grad(), torch.autocast("cuda", dtype=torch.float16):  # fp16比bf16更省显存
    tokens, ps_idx = model.aggregator(images[None])
    pose_enc = model.camera_head(tokens)[-1]
    extrinsic, intrinsic = pose_encoding_to_extri_intri(pose_enc, images.shape[-2:])
    depth_map, depth_conf = model.depth_head(tokens, images[None], ps_idx)

r, a = gpu_mem_gb()
print(f"[vggt] 推理完成  显存峰值: reserved={r:.1f}GB")

# 转CPU并清理GPU显存
extrinsic = np.ascontiguousarray(extrinsic[0].float().cpu().numpy())
intrinsic = np.ascontiguousarray(intrinsic[0].float().cpu().numpy())
dm = depth_map[0].float().cpu().numpy()
dc = depth_conf[0].float().cpu().numpy()
if dm.ndim == 3 and dm.shape[0] == S:
    pass  # 已经是 (S,H,W)
elif dm.ndim == 4:
    dm = dm[:, 0]
    dc = dc[:, 0]
depth_map = dm
depth_conf = dc
del images, tokens, ps_idx, pose_enc, depth_map, depth_conf, model
torch.cuda.empty_cache()
print(f"[vggt] 深度范围 {dm[dm>0].min():.2f}~{dm.max():.2f}")

# ---------- 5. TSDF 融合 ----------
med = float(np.median(dm[dm > 0]))
voxel = med / 300.0
vol = o3d.pipelines.integration.ScalableTSDFVolume(
    voxel_length=voxel,
    sdf_trunc=voxel * 5,
    color_type=o3d.pipelines.integration.TSDFVolumeColorType.RGB8,
)
# 重新读取原始帧作为颜色（用PIL避免内存问题）
from PIL import Image
colors = []
for f in frames:
    img = Image.open(f).convert("RGB").resize((W, H), Image.LANCZOS)
    colors.append(np.ascontiguousarray(np.array(img, dtype=np.uint8)))

for i in range(S):
    d = np.ascontiguousarray(dm[i].astype(np.float32))
    conf = dc[i]
    d[conf < CONF_THR] = 0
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

# ---------- 6. 地板归一化 ----------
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
        "pipeline": "H3-walkthrough + VGGT-safe + TSDF",
    }, f, ensure_ascii=False, indent=2)
print(f"[done] {out_base}.obj / {out_base}_tex.glb")
print(f"  高 {v2[:,1].max()-v2[:,1].min():.1f}m  顶点 {len(v2)}  面 {len(mesh.triangles)}")
