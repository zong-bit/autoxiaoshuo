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

def plane_sections(v, f, axis, levels, size=330, pad=0.12):
    # axis: 0=x,1=y,2=z  平面 axis=c, 画另外两轴的截面线段
    lo, hi = v[:, axis].min(), v[:, axis].max()
    a1, a2 = [i for i in range(3) if i != axis]
    c1lo, c1hi = v[:, a1].min(), v[:, a1].max()
    c2lo, c2hi = v[:, a2].min(), v[:, a2].max()
    span1, span2 = c1hi - c1lo, c2hi - c2lo
    sc = (size - 30) / max(span1, span2)
    W, H = size * len(levels) + 10, size + 34
    img = Image.new("RGB", (W, H), (18, 20, 26))
    dr = ImageDraw.Draw(img)
    labels = "xyz"
    for k, c in enumerate(levels):
        ox = k * size + 5
        tv = v[:, axis]
        sign = tv < c
        segs = []
        for tri in f:
            s = sign[tri]
            if s[0] == s[1] == s[2]:
                continue
            pts = []
            for i in range(3):
                j = (i + 1) % 3
                if s[i] != s[j]:
                    p0, p1 = v[tri[i]], v[tri[j]]
                    t = (c - p0[axis]) / (p1[axis] - p0[axis] + 1e-15)
                    pts.append(p0 + (p1 - p0) * t)
            if len(pts) >= 2:
                segs.append((pts[0], pts[1]))
        for p, q in segs:
            x1, y1 = ox + 15 + (p[a1] - c1lo) * sc, 15 + (c2hi - p[a2]) * sc
            x2, y2 = ox + 15 + (q[a1] - c1lo) * sc, 15 + (c2hi - q[a2]) * sc
            dr.line([(x1, y1), (x2, y2)], fill=(220, 225, 235), width=1)
        dr.rectangle([ox + 12, 12, ox + 12 + span1 * sc, 12 + span2 * sc], outline=(70, 76, 92))
        dr.text((ox + 14, H - 22), f"{labels[axis]}={c:.1f}", fill=(255, 210, 80))
        dr.text((ox + 14, H - 36), f"横轴:{labels[a1]} 纵轴:{labels[a2]}", fill=(120, 130, 150))
    return img

base = r"W:\data\uploads\worldmirror_scene"
for name, tag in [("split_inner_room", "inner"), ("split_outer_room", "outer")]:
    v, f = load_obj(base + "\\" + name + ".obj")
    print(name, "y范围", v[:,1].min(), v[:,1].max(), " z范围", v[:,2].min(), v[:,2].max(), " x范围", v[:,0].min(), v[:,0].max())
    ylev = [0.8, 1.8, 3.0, 4.5, 6.5, 8.0]
    zlev = [v[:,2].min() + s * (v[:,2].max() - v[:,2].min()) for s in (0.15, 0.35, 0.5, 0.65, 0.85)]
    sectionsx = None
    img = plane_sections(v, f, 1, ylev)
    img.save(base + f"\\section_{tag}_y.png")
    print("saved", base + f"\\section_{tag}_y.png")
    img = plane_sections(v, f, 2, zlev)
    img.save(base + f"\\section_{tag}_z.png")
    print("saved", base + f"\\section_{tag}_z.png")
