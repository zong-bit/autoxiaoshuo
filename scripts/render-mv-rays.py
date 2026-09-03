r"""射线投射ASCII渲染: +Z/-Z/+Y 三个方向, 可靠的可见面图."""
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

def render_rays(v, f, cam_d, W=64, H=30, up_hint=[0, 1, 0]):
    d = np.array(cam_d, dtype=float)
    d /= np.linalg.norm(d)
    if abs(d[1]) > 0.9:
        up = np.array([0, 0, -1.0])
    else:
        up = np.array([0, 1.0, 0])
    right = np.cross(up, d)
    right /= np.linalg.norm(right)
    uax = np.cross(d, right)
    tri = v[f]
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    n = np.cross(e1, e2)
    nn = np.linalg.norm(n, axis=1, keepdims=True)
    n = n / (nn + 1e-12)
    sx, sy = v @ right, v @ uax
    # 相机放在 -d 方向包围盒外(射线沿d进入模型)
    ext = -(v @ d)
    half = (ext.max() - ext.min()) / 2
    dist = half + (ext.max() - ext.min()) * 0.05 + 0.5
    center = (v.min(0) + v.max(0)) / 2
    light = -d * 0.5 + np.array([0.2, 0.8, 0.2])
    light /= np.linalg.norm(light)
    RAMP = " .:-=+*#%@"
    rows = []
    for r in range(H - 1, -1, -1):
        syv = sy.min() + (sy.max() - sy.min()) * r / (H - 1)
        line = ""
        for c in range(W):
            sxv = sx.min() + (sx.max() - sx.min()) * c / (W - 1)
            o = center - d * dist + right * sxv + uax * syv
            p = np.cross(d, e2)
            det = np.einsum("ij,ij->i", e1, p)
            ok = np.abs(det) > 1e-9
            inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
            tvec = o - tri[:, 0]
            u = np.einsum("ij,ij->i", tvec, p) * inv
            q = np.cross(tvec, e1)
            vv = np.einsum("j,ij->i", d, q) * inv
            t = np.einsum("ij,ij->i", e2, q) * inv
            valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0)
            if valid.any():
                i = np.argmin(np.where(valid, t, 1e18))
                shade = float(np.dot(n[i], light))
                t2 = max(0.08, 0.15 + 0.8 * max(shade, 0))
                line += RAMP[min(int(t2 * len(RAMP)), len(RAMP) - 1)]
            else:
                line += " "
        rows.append(line)
    return rows

BASE = r"W:\data\uploads\worldmirror_scene"
v, f = load_obj(BASE + r"\mv_dual_room.obj")
print(f"顶点{len(v)} 面{len(f)} 包围盒 x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}]")
for name, d in [("正面 +Z (相机从+z看向-z)", [0, 0, 1]), ("背面 -Z (相机从-z看向+z)", [0, 0, -1]), ("顶视 +Y", [0, -1, 0])]:
    print(f"\n== {name}")
    for line in render_rays(v, f, d):
        print("  " + line)
