r"""ray check: from front room through doorway, verify sightlines reach inner room."""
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
print(f"faces total {len(f)} (outer {N_OUTER} / inner {len(f)-N_OUTER})")

def hits(o, d):
    eps = 1e-9
    e1 = tri[:, 1] - tri[:, 0]
    e2 = tri[:, 2] - tri[:, 0]
    p = np.cross(d, e2)
    det = np.einsum("ij,ij->i", e1, p)
    ok = np.abs(det) > eps
    inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
    tvec = o - tri[:, 0]
    u = np.einsum("ij,ij->i", tvec, p) * inv
    q = np.cross(tvec, e1)
    vv = np.einsum("j,ij->i", d, q) * inv
    t = np.einsum("ij,ij->i", e2, q) * inv
    valid = ok & (u >= -1e-6) & (vv >= -1e-6) & (u + vv <= 1 + 1e-6) & (t > 0.05)
    return np.where(valid)[0], t

print("\n== parallel ray grid: origin z=-2.0, dir -z, over doorway x[-4.2,-1.8] y[0.3,3.8] ==")
print("     x:  -4.2  -3.7  -3.3  -3.0  -2.6  -2.2  -1.8   (O=hit outer first, I=hit inner first, ..=no hit)")
blocked = 0
total = 0
for y in [0.3, 1.0, 1.6, 2.2, 2.8, 3.4, 3.8]:
    line = []
    for x in [-4.2, -3.7, -3.3, -3.0, -2.6, -2.2, -1.8]:
        total += 1
        idx, t = hits(np.array([x, y, -2.0]), np.array([0.0, 0.0, -1.0]))
        if len(idx) == 0:
            line.append("..")
        else:
            i = idx[np.argmin(t[idx])]
            if i < N_OUTER:
                line.append("O")
                blocked += 1
            else:
                line.append("I")
    print(f"  y={y:4.1f}  " + " ".join(f"{c:>4s}" for c in line))
print(f"\nblocked by outer geometry: {blocked}/{total}")

print("\n== camera sightline (-3.0,1.6,-1.5) -> (-3.0,1.5,-11), first 5 hits ==")
o = np.array([-3.0, 1.6, -1.5])
d = np.array([-3.0, 1.5, -11.0]) - o
d /= np.linalg.norm(d)
idx, t = hits(o, d)
order = idx[np.argsort(t[idx])]
for i in order[:5]:
    hit = o + d * t[i]
    grp = "OUTER" if i < N_OUTER else "INNER"
    print(f"  t={t[i]:6.2f}m hit {grp} at (x={hit[0]:7.2f}, y={hit[1]:5.2f}, z={hit[2]:6.2f})")

# where does the inner room sit behind the doorway? sample inner hits
print("\n== inner-room geometry visible through doorway (parallel rays hitting INNER) ==")
zs = []
for y in [0.5, 1.6, 2.5]:
    row = []
    for x in [-4.0, -3.5, -3.0, -2.5, -2.0]:
        idx, t = hits(np.array([x, y, -2.0]), np.array([0.0, 0.0, -1.0]))
        if len(idx) == 0:
            row.append(None)
            continue
        i = idx[np.argmin(t[idx])]
        if i >= N_OUTER:
            row.append(float(t.min()))
        else:
            # outer wall hit first; check if any inner behind
            inner = [t[k] for k in idx if k >= N_OUTER]
            row.append(f"O+{min(inner):.1f}m" if inner else None)
    print(f"  y={y:4.1f}  {row}")
