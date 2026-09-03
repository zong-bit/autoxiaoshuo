r"""外间候选模型 -z 墙门洞通孔检测: 从墙外沿+z打射线, 无遮挡=通孔.
输出ASCII图: '.'=射线穿过(洞) '#'=被挡(墙)"""
import sys
import numpy as np

BASE = r"W:\data\uploads\worldmirror_scene"
MODELS = {
    "outer(黑门洞)":  BASE + r"\poly_outer_room.obj",
    "matte(NO_FILL)": BASE + r"\poly_outer_room_matte.obj",
    "m2(混合填洞)":   BASE + r"\poly_outer_room_m2.obj",
    "v5(暗化门洞)":   BASE + r"\poly_outer_room_v5.obj",
    "v4(扩图版)":     BASE + r"\poly_outer_room_v4.obj",
    "orig(原图直出)": BASE + r"\poly_outer_room_orig.obj",
    "msq(挖空方形)":  BASE + r"\poly_outer_room_msq.obj",
    "osq(原块方形)":  BASE + r"\poly_outer_room_osq.obj",
    "csq(不对称方形)": BASE + r"\poly_outer_room_csq.obj",
    "dsq(暗化方形)":   BASE + r"\poly_outer_room_dsq.obj",
    "cut(切门洞版)":   BASE + r"\poly_outer_room_cut.obj",
    "fixcut(精切门洞)":  BASE + r"\poly_outer_room_fixcut.obj",
}
if len(sys.argv) > 1:
    keep = sys.argv[1:]
    MODELS = {k: v for k, v in MODELS.items() if k in keep or k.split("(")[0] in keep}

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

def pierce_map(v, f, W=76, H=28):
    tri = v[f]
    x0, x1 = v[:, 0].min(), v[:, 0].max()
    zmin = v[:, 2].min()
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    grid = np.zeros((H, W), bool)
    for r in range(H):
        y = 0.15 + r / (H - 1) * 4.0
        for c in range(W):
            x = x0 + c / (W - 1) * (x1 - x0)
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
            valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.1) & (t < 6.0)
            grid[r, c] = not valid.any()
    return grid, x0, x1

for name, path in MODELS.items():
    v, f = load_obj(path)
    grid, x0, x1 = pierce_map(v, f)
    # 连通开口统计: 全高贯通的x列
    col_open = (grid == False).all(axis=0)
    print(f"\n{'='*78}\n{name}: 射线源 z={v[:,2].min()-3:.1f} 沿+z, x∈[{x0:.1f},{x1:.1f}]")
    print("      " + "\n      ".join(
        "".join("." if not grid[r, c] else "#" for c in range(grid.shape[1]))
        for r in range(grid.shape[0] - 1, -1, -1)))
    if col_open.any():
        oc = np.where(col_open)[0]
        ox0 = x0 + oc.min() / (grid.shape[1] - 1) * (x1 - x0)
        ox1 = x0 + oc.max() / (grid.shape[1] - 1) * (x1 - x0)
        print(f"  全高贯通开口: x∈[{ox0:.2f},{ox1:.2f}] 宽{ox1-ox0:.2f}m")
    else:
        print("  无全高贯通开口(无有效门洞)")
