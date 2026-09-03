r"""从门洞方向(+z侧)渲染内间v3, 校验左右朝向是否与源图一致."""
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

v, f = load_obj(r"W:\data\uploads\worldmirror_scene\poly_inner_room_v3.obj")
d = np.array([0.0, 0.22, 1.0])
d /= np.linalg.norm(d)
up = np.array([0, 1.0, 0])
right = np.cross(d, up)
right /= np.linalg.norm(right)
uax = np.cross(right, d)
tri = v[f]
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
sx, sy = v @ right, v @ uax
depth = tri.mean(1) @ d
size = 760
sc = (size - 60) / max(sx.max() - sx.min(), sy.max() - sy.min())
px = (sx - sx.min()) * sc + 30
py = (sy.max() - sy) * sc + 30
img = Image.new("RGB", (size, size), (16, 18, 24))
dr = ImageDraw.Draw(img)
light = np.array([0.3, 0.85, 0.45])
light -= d * (light @ d)
light /= np.linalg.norm(light) + 1e-12
for i in np.argsort(depth):
    shade = float(np.dot(n[i], light))
    c = int(max(0.12, 0.22 + 0.78 * max(shade, 0)) * 255)
    col = (int(c * 0.94), int(c * 0.97), int(c * 1.0))
    pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
    dr.polygon(pts, fill=col, outline=col)
img.save(r"W:\data\uploads\worldmirror_scene\inner_doorway_view.png")
print("saved inner_doorway_view.png")
