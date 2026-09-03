r"""360-degree horizontal ray scan from room center: map openings (doorway) on the matte outer model."""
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

v, f = load_obj(r"W:\data\uploads\worldmirror_scene\poly_outer_room_matte.obj")
tri = v[f]
print(f"model: x[{v[:,0].min():.1f},{v[:,0].max():.1f}] y[{v[:,1].min():.1f},{v[:,1].max():.1f}] z[{v[:,2].min():.1f},{v[:,2].max():.1f}] faces={len(f)}")

def ray_hit(o, d, tmax=25.0):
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
    valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.05) & (t < tmax)
    if not valid.any():
        return None
    return t[valid].min()

cx, cz = (v[:,0].min()+v[:,0].max())/2, (v[:,2].min()+v[:,2].max())/2
print(f"room center: ({cx:.1f}, {cz:.1f})")

for y in [0.5, 1.2, 1.8, 2.6]:
    open_dirs = []
    for deg in range(0, 360, 2):
        a = np.radians(deg)
        d = np.array([np.cos(a), 0.0, np.sin(a)])
        t = ray_hit(np.array([cx, y, cz]), d)
        if t is None:
            open_dirs.append(deg)
    # merge consecutive open degrees
    spans = []
    for dg in open_dirs:
        if spans and (dg - spans[-1][1]) <= 2:
            spans[-1][1] = dg
        else:
            spans.append([dg, dg])
    desc = "; ".join(f"{s[0]}-{e[0]}deg" for s, e in [(x, x) for x in [(s, e) for s, e in spans]] ) if False else "; ".join(f"{s[0]}~{s[1]}deg" for s in spans)
    print(f"  y={y:3.1f}: open sectors: {desc if spans else '(fully enclosed)'}")

# cardinal direction note: 0deg=+x, 90deg=+z, 180deg=-x, 270deg=-z
print("\n(direction: 0=+x, 90=+z, 180=-x, 270=-z)")
