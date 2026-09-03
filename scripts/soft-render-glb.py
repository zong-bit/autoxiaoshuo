r"""软渲染 GLB: 逐像素射线 + UV 贴图采样, 模拟 3D 查看器外观.
用法: python soft-render-glb.py <glb> <out_prefix>  (生成 3 视角 PNG)
"""
import sys
import numpy as np
import trimesh
from PIL import Image

glb_path = sys.argv[1]
out_prefix = sys.argv[2]

m = trimesh.load(glb_path, force="mesh", process=False)
tex = None
mat = m.visual.material
if mat is not None and hasattr(mat, "baseColorTexture"):
    tex = np.asarray(mat.baseColorTexture.convert("RGB"))
print("mesh", len(m.vertices), "verts", len(m.faces), "faces; texture", None if tex is None else tex.shape)

uv = np.array(m.visual.uv) if m.visual.uv is not None else None
tri = m.vertices[m.faces]
lo, hi = m.bounds
center = (lo + hi) / 2
radius = np.linalg.norm(hi - lo) / 2

W, H = 640, 480
views = [
    ("front45", center + np.array([0.0, 0.6, 1.1]) * radius, center),
    ("side45", center + np.array([1.1, 0.6, 0.7]) * radius, center),
    ("top45", center + np.array([0.15, 1.3, 0.4]) * radius, center),
]
intersector = m.ray.intersects_location

for name, cam, target in views:
    fwd = target - cam
    fwd = fwd / np.linalg.norm(fwd)
    right = np.cross(fwd, [0, 1, 0])
    right = right / np.linalg.norm(right)
    up = np.cross(right, fwd)
    fov = 45.0
    f = 0.5 / np.tan(np.radians(fov / 2))
    xs = (np.arange(W) + 0.5) / W * 2 - 1
    ys = 1 - (np.arange(H) + 0.5) / H * 2
    px, py = np.meshgrid(xs, ys)
    dirs = (fwd[None, :] + (px.ravel()[:, None] * right[None, :] + py.ravel()[:, None] * up[None, :]))
    dirs = dirs / np.linalg.norm(dirs, axis=1, keepdims=True)
    origins = np.broadcast_to(cam, dirs.shape)

    img = np.zeros((H * W, 3), dtype=np.uint8)
    step = 4096
    for s in range(0, H * W, step):
        o = origins[s : s + step]
        d = dirs[s : s + step]
        loc, ray_idx, tri_idx = intersector(o, d, multiple_hits=False)
        for k in range(len(ray_idx)):
            fi = tri_idx[k]
            p = loc[k]
            img[s + ray_idx[k]] = [70, 70, 75]  # 默认底色(命中但无贴图)
            if uv is not None and tex is not None:
                # 重心坐标插值 UV
                a, b, c = tri[fi]
                v0, v1 = b - a, c - a
                v2 = p - a
                d00 = v0 @ v0; d01 = v0 @ v1; d11 = v1 @ v1
                d20 = v2 @ v0; d21 = v2 @ v1
                den = d00 * d11 - d01 * d01
                if abs(den) < 1e-12:
                    continue
                v = (d11 * d20 - d01 * d21) / den
                w = (d00 * d21 - d01 * d20) / den
                u = 1 - v - w
                if v < -0.05 or w < -0.05 or u < -0.05:
                    continue
                tuv = uv[m.faces[fi]]
                u, v, w = float(u), float(v), float(w)
                tu = float(tuv[0, 0] * u + tuv[1, 0] * v + tuv[2, 0] * w)
                tv = float(tuv[0, 1] * u + tuv[1, 1] * v + tuv[2, 1] * w)
                ty = min(int(tv * tex.shape[0]), tex.shape[0] - 1)
                tx = min(int(tu * tex.shape[1]), tex.shape[1] - 1)
                img[s + ray_idx[k]] = tex[ty, tx]
    out = img.reshape(H, W, 3).astype(np.float32)
    out = np.clip(out * 2.8 + 8, 0, 255).astype(np.uint8)  # 提亮暗场景
    Image.fromarray(out).save(f"{out_prefix}_{name}.png")
    print("saved", f"{out_prefix}_{name}.png")
