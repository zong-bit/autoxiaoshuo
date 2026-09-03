r"""墙面全高通孔图: 对指定面打射线, 门洞=矩形开口. 不依赖地板估计.
用法: python wallmap.py <obj> [名字] [方向:-z|+z|-x|+x]"""
import sys
import numpy as np

obj_path = sys.argv[1]
name = sys.argv[2] if len(sys.argv) > 2 else obj_path.split("\\")[-1]
side = sys.argv[3] if len(sys.argv) > 3 else "-z"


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


v, f = load_obj(obj_path)
tri = v[f]
b0, b1 = v.min(0), v.max(0)
y0, y1 = b0[1], b1[1]
if side == "-z":
    fixed, span_a = b0[2], (b0[0], b1[0])
elif side == "+z":
    fixed, span_a = b1[2], (b0[0], b1[0])
elif side == "-x":
    fixed, span_a = b0[0], (b0[2], b1[2])
elif side == "+x":
    fixed, span_a = b1[0], (b0[2], b1[2])
a0, a1 = span_a
W, H = 76, 36
e1 = tri[:, 1] - tri[:, 0]
e2 = tri[:, 2] - tri[:, 0]
axis = {"-z": 2, "+z": 2, "-x": 0, "+x": 0}[side]
dir_sign = -1.0 if side.startswith("+") else 1.0  # -z面: 从更小z侧射入(+z方向)
grid = np.zeros((H, W), bool)  # True = 射线无遮挡(开口)
for r in range(H):
    y = y0 + (r + 0.5) / H * (y1 - y0)
    for c in range(W):
        a = a0 + (c + 0.5) / W * (a1 - a0)
        if axis == 2:
            o = np.array([a, y, fixed - 3.0 * dir_sign])
        else:
            o = np.array([fixed - 3.0 * dir_sign, y, a])
        d = np.zeros(3)
        d[axis] = dir_sign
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

print(f"[{name}] {side}墙全高通孔图 '#'=墙 '.'=开口 (y {y0:.1f}->{y1:.1f}, 横轴{a0:.1f}->{a1:.1f}):")
for r in range(H - 1, -1, -1):
    y = y0 + (r + 0.5) / H * (y1 - y0)
    print(f"  y={y:5.1f} " + "".join("." if grid[r, c] else "#" for c in range(W)))
print(f"  开口占比: {grid.mean():.1%}")
