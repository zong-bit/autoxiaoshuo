import numpy as np
from PIL import Image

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

def depth_map_from(v, f, axis, res=240):
    # axis=0: 从-X方向看, 屏幕(z,y), 深度=x (越小越近)
    # 返回 (行=y从上到下, 列=z从小到大) 的深度网格
    if axis == 0:
        u, w, d = v[:, 2], v[:, 1], v[:, 0]
    elif axis == 2:
        u, w, d = v[:, 0], v[:, 1], v[:, 2]
    else:
        u, w, d = v[:, 0], v[:, 2], v[:, 1]
    umin, umax = u.min(), u.max()
    wmin, wmax = w.min(), w.max()
    uc = (u - umin) / (umax - umin + 1e-9) * (res - 1)
    wc = (wmax - w) / (wmax - wmin + 1e-9) * (res - 1)
    buf = np.full((res, res), np.inf)
    for tri in f:
        pu, pw, pd = uc[tri], wc[tri], d[tri]
        c0, r0 = int(np.floor(min(pu))), int(np.floor(min(pw)))
        c1, r1 = int(np.ceil(max(pu))), int(np.ceil(max(pw)))
        c0, r0 = max(c0, 0), max(r0, 0)
        c1, r1 = min(c1, res - 1), min(r1, res - 1)
        if c1 < c0 or r1 < r0:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        # 重心坐标
        x0, y0, x1, y1, x2, y2 = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(den) < 1e-12:
            continue
        l0 = ((y1 - y2) * (cc - x2) + (x2 - x1) * (rr - y2)) / den
        l1 = ((y2 - y0) * (cc - x2) + (x0 - x2) * (rr - y2)) / den
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.02) & (l1 >= -0.02) & (l2 >= -0.02)
        if not inside.any():
            continue
        dep = l0 * pd[0] + l1 * pd[1] + l2 * pd[2]
        sub = buf[r0:r1 + 1, c0:c1 + 1]
        upd = inside & (dep < sub)
        sub[upd] = dep[upd]
    return buf

def save_depth(buf, path):
    res = buf.shape[0]
    img = np.zeros((res, res, 3), dtype=np.uint8)
    fin = np.isfinite(buf)
    if fin.any():
        lo, hi = np.percentile(buf[fin], 2), np.percentile(buf[fin], 98)
        norm = np.clip((buf - lo) / (hi - lo + 1e-9), 0, 1)
        # 近=亮蓝, 远=暗红
        img[..., 0] = (255 * (1 - norm) * 0.55 + 40).astype(np.uint8)
        img[..., 1] = (255 * (1 - norm) * 0.5 + 30).astype(np.uint8)
        img[..., 2] = (255 * (1 - norm) * 0.35 + 200 * norm * 0 + 160).astype(np.uint8)
        # 简化: 近亮远暗
        gray = (255 * (1 - norm)).astype(np.uint8)
        img[..., 0] = gray // 2
        img[..., 1] = (gray * 3 // 4 + 40).clip(0, 255)
        img[..., 2] = gray.clip(0, 255)
    img[~fin] = (20, 20, 26)
    Image.fromarray(img).resize((res * 3, res * 3), Image.NEAREST).save(path)
    print("saved", path)

base = r"W:\data\uploads\worldmirror_scene"
for name, tag in [("split_inner_room", "inner"), ("split_outer_room", "outer")]:
    v, f = load_obj(base + "\\" + name + ".obj")
    buf = depth_map_from(v, f, axis=0)
    fin = np.isfinite(buf)
    print(f"\n== {name} 从-X深度图: 有效{fin.mean():.0%} x范围 {np.nanmin(buf):.2f}~{np.nanmax(buf):.2f}")
    # 深度直方图
    vals = buf[fin]
    hist, edges = np.histogram(vals, bins=12)
    for h, e0, e1 in zip(hist, edges[:-1], edges[1:]):
        print(f"  x {e0:6.2f}~{e1:6.2f}: {h:6d} 像素 {'#' * (h * 60 // max(hist.max(),1))}")
    save_depth(buf, base + f"\\depth_{tag}_mx.png")
