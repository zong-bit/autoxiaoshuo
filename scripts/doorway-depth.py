r"""门洞区域首个命中深度探测: 判断门洞下半部被墙(浅)还是家具(深/凸)堵住."""
import sys
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
MODELS = sys.argv[1:] or ["poly_outer_room_osq", "poly_outer_room_csq", "poly_outer_room_cut"]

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

for name in MODELS:
    v, f = load_obj(BASE + "\\" + name + ".obj")
    tri = v[f]
    x0, x1 = v[:, 0].min(), v[:, 0].max()
    zmin, zmax = v[:, 2].min(), v[:, 2].max()
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    print(f"\n== {name}: x[{x0:.1f},{x1:.1f}] z[{zmin:.1f},{zmax:.1f}] 门洞墙z≈{zmin:.1f}")
    # 门洞预期区域: 图上门洞在x 13%-36% → 模型x取 [x0+0.10L, x0+0.40L]
    L = x1 - x0
    dx0, dx1 = x0 + 0.10 * L, x0 + 0.40 * L
    print(f"预期门洞x∈[{dx0:.1f},{dx1:.1f}], 首命中深度(相对墙z {zmin:.1f}): 越大=越深入房间")
    W, H = 30, 14
    print("     " + "".join(f"{int(dx0 + c / (W - 1) * (dx1 - dx0)):>4}" for c in range(0, W, 5)))
    for r in range(H - 1, -1, -1):
        y = 0.2 + r / (H - 1) * 3.8
        row = ""
        for c in range(W):
            x = dx0 + c / (W - 1) * (dx1 - dx0)
            o = np.array([x, y, zmin - 3.0])
            d = np.array([0.0, 0.0, 1.0])
            p = np.cross(d, e2)
            det = np.einsum("ij,ij->i", e1, p)
            ok = np.abs(det) > 1e-9
            inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
            tvec = o - tri[:, 0]
            u = np.einsum("ij,ij->i", tvec, p) * inv
            q = np.cross(tvec, e1)
            vv = np.einsum("j,ij->i", d, q) * inv
            t = np.einsum("ij,ij->i", e2, q) * inv
            valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.1) & (t < 4.0)
            row += "  .." if not valid.any() else f"{t[valid].min() - 3.0:4.1f}"
        print(f"y={y:3.1f} {row}")
    print("  (..=4m内无命中=通孔; 0.0-0.3=贴墙; >0.5=凸出家具)")
