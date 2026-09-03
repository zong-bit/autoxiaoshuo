r"""通用室内四向渲染: 相机在房间中心, 看四墙."""
import sys
import numpy as np
from PIL import Image, ImageDraw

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
    return np.array(verts), np.array(faces)

def render(v, f, out, eye, look, fov=70, size=760, label=""):
    eye = np.array(eye, float)
    look = np.array(look, float)
    zax = eye - look; zax /= np.linalg.norm(zax)
    up = np.array([0.0, 1.0, 0.0])
    xax = np.cross(up, zax); xax /= np.linalg.norm(xax)
    yax = np.cross(zax, xax)
    tri = v[f]
    rel = v - eye
    cx, cy = rel @ xax, rel @ yax
    cz = -(rel @ zax)
    focal = (size / 2) / np.tan(np.radians(fov) / 2)
    near = 0.05
    with np.errstate(divide="ignore", invalid="ignore"):
        px = cx / np.maximum(cz, near) * focal + size / 2
        py = -cy / np.maximum(cz, near) * focal + size / 2
    zbuf = np.full((size, size), np.inf)
    img = np.zeros((size, size, 3), np.uint8)
    img[:] = (16, 18, 24)
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
    light = np.array([0.3, 0.85, 0.45]); light /= np.linalg.norm(light)
    for k in range(len(f)):
        i = f[k]
        pts = np.stack([px[i], py[i], cz[i]], axis=1)
        if (pts[:, 2] < near).any():
            continue
        x0 = int(np.floor(pts[:, 0].min())); x1 = int(np.ceil(pts[:, 0].max()))
        y0 = int(np.floor(pts[:, 1].min())); y1 = int(np.ceil(pts[:, 1].max()))
        if x1 < 0 or y1 < 0 or x0 >= size or y0 >= size or (x1 - x0) > size or (y1 - y0) > size:
            continue
        x0, y0 = max(x0, 0), max(y0, 0)
        x1, y1 = min(x1, size - 1), min(y1, size - 1)
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        d = (pts[1, 1] - pts[2, 1]) * (pts[0, 0] - pts[2, 0]) + (pts[2, 0] - pts[1, 0]) * (pts[0, 1] - pts[2, 1])
        if abs(d) < 1e-9:
            continue
        l0 = ((pts[1, 1] - pts[2, 1]) * (xs - pts[2, 0]) + (pts[2, 0] - pts[1, 0]) * (ys - pts[2, 1])) / d
        l1 = ((pts[2, 1] - pts[0, 1]) * (xs - pts[2, 0]) + (pts[0, 0] - pts[2, 0]) * (ys - pts[2, 1])) / d
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.001) & (l1 >= -0.001) & (l2 >= -0.001)
        if not inside.any():
            continue
        depth = l0 * pts[0, 2] + l1 * pts[1, 2] + l2 * pts[2, 2]
        sub = zbuf[y0:y1 + 1, x0:x1 + 1]
        mask = inside & (depth < sub)
        if not mask.any():
            continue
        shade = 0.35 + 0.65 * abs(float(np.dot(n[k], light)))
        col = np.clip(np.array((0.88, 0.82, 0.72)) * shade, 0, 1) * 255
        img[y0:y1 + 1, x0:x1 + 1][mask] = col.astype(np.uint8)
        sub[mask] = depth[mask]
    im = Image.fromarray(img)
    if label:
        ImageDraw.Draw(im).text((14, 12), label, fill=(255, 215, 90))
    im.save(out)
    print("saved", out)

BASE = r"W:\data\uploads\worldmirror_scene"
model = sys.argv[1].replace(".obj", "")
v, f = load_obj(BASE + "\\" + model + ".obj")
f = np.array(f)
cx, cz = (v[:,0].min()+v[:,0].max())/2, (v[:,2].min()+v[:,2].max())/2
ey = 1.6
print(f"{model}: x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}] center=({cx:.1f},{cz:.1f})")
render(v, f, BASE + f"\\{model}_in_negz.png", (cx, ey, cz), (cx, ey - 0.2, v[:,2].min()), label=f"{model} interior -z")
render(v, f, BASE + f"\\{model}_in_posz.png", (cx, ey, cz), (cx, ey - 0.2, v[:,2].max()), label=f"{model} interior +z")
render(v, f, BASE + f"\\{model}_in_negx.png", (cx, ey, cz), (v[:,0].min(), ey - 0.2, cz), label=f"{model} interior -x")
render(v, f, BASE + f"\\{model}_in_posx.png", (cx, ey, cz), (v[:,0].max(), ey - 0.2, cz), label=f"{model} interior +x")
