import sys
import os
import numpy as np
from PIL import Image

PLY = sys.argv[1] if len(sys.argv) > 1 else r"W:\data\uploads\worldmirror_scene\worldmirror_scene.ply"
OUT = sys.argv[2] if len(sys.argv) > 2 else r"W:\data\uploads\worldmirror_scene\preview"
W, H = 1100, 700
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
    return np.frombuffer(data[he:he + n * dt.itemsize], dtype=dt)


v = read_ply(PLY)
means = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
rgb = np.clip(0.5 + SH_C0 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1), 0, 1)
alpha = 1.0 / (1.0 + np.exp(-v["opacity"]))

c0 = means.mean(0)
r = np.linalg.norm(means - c0, axis=1)
k = r < np.percentile(r, 99.5)
means, rgb, alpha = means[k], rgb[k], alpha[k]
c = means.mean(0)

X = means - c
evals, evecs = np.linalg.eigh(X.T @ X / len(X))
vert = evecs[:, 0]
h1 = evecs[:, 2]
h2 = evecs[:, 1]
R = float(np.percentile(np.linalg.norm(X, axis=1), 95))
print(f"points={len(means)} R={R:.3f} variances={evals[::-1].round(3)}")

KERNEL = np.array([[1, 2, 1], [2, 4, 2], [1, 2, 1]], np.float64)
KERNEL /= KERNEL.sum()


def render(cam, look, up, fov=55):
    fwd = look - cam
    fwd = fwd / np.linalg.norm(fwd)
    right = np.cross(fwd, up)
    if np.linalg.norm(right) < 1e-8:
        right = np.array([1.0, 0.0, 0.0])
    right /= np.linalg.norm(right)
    tup = np.cross(right, fwd)
    f = (W / 2) / np.tan(np.radians(fov) / 2)

    p = means - cam
    z = p @ fwd
    m = z > 0.05
    pm = p[m]
    zi = z[m]
    ri = rgb[m]
    ai = alpha[m]

    x = (pm @ right) / zi
    y = (pm @ tup) / zi
    u = f * x + W / 2
    wv = f * y + H / 2

    att = 1.0 / (zi * zi)
    att = att / att.max()
    wpts = ai * att

    ui = np.floor(u).astype(np.int64)
    vi = np.floor(wv).astype(np.int64)

    col = np.zeros((3, H * W))
    wsum = np.zeros(H * W)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            uu = ui + dx
            vv = vi + dy
            inb = (uu >= 0) & (uu < W) & (vv >= 0) & (vv < H)
            if not inb.any():
                continue
            idx = (vv[inb] * W + uu[inb]).astype(np.int64)
            wgt = wpts[inb] * KERNEL[dy + 1, dx + 1]
            for ch in range(3):
                col[ch] += np.bincount(idx, weights=ri[inb, ch] * wgt, minlength=H * W)
            wsum += np.bincount(idx, weights=wgt, minlength=H * W)

    img = np.zeros((H, W, 3), np.uint8)
    nz = wsum > 1e-9
    arr = np.zeros((H, W, 3))
    arr.reshape(-1, 3)[nz] = (col[:, nz] / wsum[nz]).T
    img[:] = (np.clip(arr, 0, 1) * 255).astype(np.uint8)
    img[~nz.reshape(H, W, 1).repeat(3, 2)] = 28
    return Image.fromarray(img)


os.makedirs(OUT, exist_ok=True)
d = R * 2.3
de = R * 1.7
views = {
    "top": (c + vert * d, c, h1),
    "side_a": (c + h1 * d, c, vert),
    "side_b": (c + h2 * d, c, vert),
    "corner": (c + (h1 + h2) * d * 0.72, c, vert),
    "walk_end_A": (c - h1 * de + vert * R * 0.35, c + h1 * R * 0.5, vert),
    "walk_end_B": (c + h1 * de + vert * R * 0.35, c - h1 * R * 0.5, vert),
}
for name, (cam, look, up) in views.items():
    img = render(np.asarray(cam), np.asarray(look), np.asarray(up))
    p1 = os.path.join(OUT, f"{name}.png")
    p2 = os.path.join(OUT, f"{name}_flip.png")
    img.save(p1)
    img.transpose(Image.FLIP_TOP_BOTTOM).save(p2)
    print("saved", p1, "+flip")
