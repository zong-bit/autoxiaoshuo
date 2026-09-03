# 地板平面渲染：只画 y<阈值的面（切掉顶棚/高处壳），看墙体布局
import sys
from PIL import Image, ImageDraw

obj_path, out_path = sys.argv[1], sys.argv[2]
cut = float(sys.argv[3]) if len(sys.argv) > 3 else 3.5

verts = []
faces = []
with open(obj_path, encoding="utf8") as f:
    for line in f:
        if line.startswith("v "):
            p = line.split()
            verts.append((float(p[1]), float(p[2]), float(p[3])))
        elif line.startswith("f "):
            idx = [int(t.split("/")[0]) - 1 for t in line.split()[1:]]
            for k in range(1, len(idx) - 1):
                faces.append((idx[0], idx[k], idx[k + 1]))

xs = [v[0] for v in verts]
ys = [v[1] for v in verts]
zs = [v[2] for v in verts]
S = 640
x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
span = max(x1 - x0, z1 - z0) * 1.05
cx, cz = (x0 + x1) / 2, (z0 + z1) / 2
img = Image.new("RGB", (S, S), (16, 18, 24))
draw = ImageDraw.Draw(img)

def col(y):
    t = max(0.0, min(1.0, y / 3.0))
    return (int(40 + t * 180), int(80 + t * 100), int(140 + t * 60))

kept = 0
for tri in sorted(faces, key=lambda t: sum(verts[i][1] for i in t) / 3):
    avg_y = sum(verts[i][1] for i in tri) / 3
    if avg_y > cut:
        continue
    kept += 1
    pts = [((verts[i][0] - cx) / span * S + S / 2, (verts[i][2] - cz) / span * S + S / 2) for i in tri]
    draw.polygon(pts, fill=col(avg_y))

img.save(out_path)
print(f"saved {out_path} (kept {kept}/{len(faces)} faces below y={cut})")
print(f"范围: x[{x0:.1f},{x1:.1f}] y[{min(ys):.1f},{max(ys):.1f}] z[{z0:.1f},{z1:.1f}]")
