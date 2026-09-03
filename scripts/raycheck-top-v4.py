r"""vertical ray check: look straight down over the shared-wall region, map the doorway gap."""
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
    return np.array(verts), np.array(faces)

v, f = load_obj(r"W:\data\uploads\worldmirror_scene\combined_scene_v4.obj")
tri = v[f]
N_OUTER = 14994

def hit_height(x, z, y0=8.0):
    o = np.array([x, y0, z])
    d = np.array([0.0, -1.0, 0.0])
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    p = np.cross(d, e2)
    det = np.einsum("ij,ij->i", e1, p)
    ok = np.abs(det) > 1e-9
    inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
    tvec = o - tri[:, 0]
    u = np.einsum("ij,ij->i", tvec, p) * inv
    q = np.cross(tvec, e1)
    vv = np.einsum("j,ij->i", d, q) * inv
    t = np.einsum("ij,ij->i", e2, q) * inv
    valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.05) & (t < 20)
    if not valid.any():
        return None
    return y0 - t[valid].min()  # height of first hit

print("vertical rays (from y=8 downward) over shared wall z[-6.4,-4.6]; x[-6.5,0.0]")
print("'#'=blocked above y=4.3 (wall), '.'=open down into doorway, ' '=outside band")
hdr = "        " + "".join(("%d" % (abs(x // 10) % 10)) if (x % 10 == 0) else "-" for x in range(-65, 1))
print(hdr)
for z10 in range(-64, -45, 2):
    z = z10 / 10.0
    row = ""
    for x10 in range(-65, 1, 1):
        x = x10 / 10.0
        h = hit_height(x, z)
        if h is None or h < 4.3:
            row += "."
        else:
            row += "#"
    print(f"  z={z:5.1f}  {row}")
print("\n(doorway should appear as a horizontal '.' gap of ~2.8m wide across the wall band z~[-5.5,-5.3])")
