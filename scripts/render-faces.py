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
    return np.array(verts, dtype=np.float64), np.array(faces)

def render(v, f, ax_cam, out, size=420):
    """ax_cam: 相机看的方向(+1沿+轴看/-1沿-轴看). 画家算法, 按深度排序."""
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    # 视线方向
    view = np.zeros(3); view[ax_cam[0]] = ax_cam[1]
    # 面朝向相机的分量(法线与-视线点积>0可见)
    facing = -(n @ view)
    c = tri.mean(1)
    depth = c @ view  # 越大越远
    if ax_cam[0] == 0:
        u, w = 2, 1
    elif ax_cam[0] == 1:
        u, w = 0, 2
    else:
        u, w = 0, 1
    su, sw = v[:, u], v[:, w]
    pad = 24
    span = max(su.max() - su.min(), sw.max() - sw.min())
    sc = (size - 2 * pad) / span
    px = (su - su.min()) * sc + pad
    py = (sw.max() - sw) * sc + pad
    img = Image.new("RGB", (size, size), (18, 20, 26))
    dr = ImageDraw.Draw(img)
    order = np.argsort(depth)
    for i in order:
        # 简单明暗: 法线与视线夹角
        s = abs(facing[i]) * 0.75 + 0.25
        g = int(30 + 200 * s)
        col = (int(g * 0.9), int(g * 0.95), g)
        pts = [(px[f[i, 0]], py[f[i, 0]]), (px[f[i, 1]], py[f[i, 1]]), (px[f[i, 2]], py[f[i, 2]])]
        dr.polygon(pts, fill=col)
    dr.text((10, 8), out.split("_")[-1].replace(".png", ""), fill=(255, 220, 90))
    img.save(out)
    print("saved", out)

base = r"W:\data\uploads\worldmirror_scene"
vi, fi = load_obj(base + r"\split_inner_room.obj")
render(vi, fi, (0, -1), base + r"\face_view_fromNegX.png")   # 从-x看(+x面朝向观察者)
render(vi, fi, (0, 1), base + r"\face_view_fromPosX.png")    # 从+x看
render(vi, fi, (2, -1), base + r"\face_view_fromNegZ.png")
render(vi, fi, (2, 1), base + r"\face_view_fromPosZ.png")
render(vi, fi, (1, 1), base + r"\face_view_fromPosY.png")    # 俯视
