r"""水平切片渲染: 门洞高度截面最能暴露墙体缺口."""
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

def sections_y(v, f, levels, size=420, width=2):
    c1, c2 = 0, 2
    c1lo, c1hi = v[:, c1].min(), v[:, c1].max()
    c2lo, c2hi = v[:, c2].min(), v[:, c2].max()
    span1, span2 = c1hi - c1lo, c2hi - c2lo
    sc = (size - 30) / max(span1, span2)
    W, H = size * len(levels) + 10, size + 40
    img = Image.new("RGB", (W, H), (18, 20, 26))
    dr = ImageDraw.Draw(img)
    for k, c in enumerate(levels):
        ox = k * size + 5
        tv = v[:, 1]
        sign = tv < c
        for tri in f:
            s = sign[tri]
            if s[0] == s[1] == s[2]:
                continue
            pts = []
            for i in range(3):
                j = (i + 1) % 3
                if s[i] != s[j]:
                    p0, p1 = v[tri[i]], v[tri[j]]
                    t = (c - p0[1]) / (p1[1] - p0[1] + 1e-15)
                    pts.append(p0 + (p1 - p0) * t)
            if len(pts) >= 2:
                p, q = pts[0], pts[1]
                x1, y1 = ox + 15 + (p[c1] - c1lo) * sc, 15 + (c2hi - p[c2]) * sc
                x2, y2 = ox + 15 + (q[c1] - c1lo) * sc, 15 + (c2hi - q[c2]) * sc
                dr.line([(x1, y1), (x2, y2)], fill=(220, 225, 235), width=width)
        dr.rectangle([ox + 12, 12, ox + 12 + span1 * sc, 12 + span2 * sc], outline=(70, 76, 92))
        dr.text((ox + 14, H - 24), f"y={c:.1f}m", fill=(255, 210, 80))
        dr.text((ox + 14, H - 40), "plan: X->right, Z->down", fill=(120, 130, 150))
    return img

BASE = r"W:\data\uploads\worldmirror_scene"
for name, tag in [("poly_outer_room", "outer"), ("poly_outer_room_matte", "outerm"), ("inner_room_v2", "innerv2")]:
    v, f = load_obj(BASE + "\\" + name + ".obj")
    print(name, "y[%.1f,%.1f]" % (v[:, 1].min(), v[:, 1].max()))
    img = sections_y(v, f, [0.5, 1.2, 2.0, 3.5])
    out = BASE + f"\\section_poly_{tag}.png"
    img.save(out)
    print("saved", out)
