r"""通用: OBJ水平剖面(门洞高度多个切面) + 连通组件
用法: python section-obj.py <obj> [y1,y2,...]"""
import sys
import numpy as np
import trimesh

obj_path = sys.argv[1]
ys = [float(x) for x in sys.argv[2].split(",")] if len(sys.argv) > 2 else [0.3, 1.0, 1.5, 2.2]
m = trimesh.load(obj_path, force="mesh", process=False)
print(f"{obj_path}")
print(f"顶点{len(m.vertices)} 面{len(m.faces)} watertight={m.is_watertight}")
b0, b1 = m.bounds
print(f"包围盒 x[{b0[0]:.2f},{b1[0]:.2f}] y[{b0[1]:.2f},{b1[1]:.2f}] z[{b0[2]:.2f},{b1[2]:.2f}]")
comps = sorted(m.split(only_watertight=False), key=lambda c: -len(c.faces))
big = [c for c in comps if len(c.faces) > 200]
print(f"连通组件: 共{len(comps)}个, >200面的{len(big)}个:")
for i, c in enumerate(big[:8]):
    e = c.extents.round(2)
    print(f"  #{i}: 面{len(c.faces)} 中心{c.centroid.round(1)} 尺寸 x{e[0]} y{e[1]} z{e[2]}")

def section_grid(y, W=76, H=40):
    tri = m.vertices[m.faces]
    ys_ = tri[:, :, 1]
    hit = (ys_.min(1) <= y) & (ys_.max(1) >= y)
    segs = []
    for t in tri[hit]:
        pts = []
        for i in range(3):
            a, b = t[i], t[(i + 1) % 3]
            if (a[1] - y) * (b[1] - y) < 0:
                u = (y - a[1]) / (b[1] - a[1])
                pts.append(a + (b - a) * u)
            elif abs(a[1] - y) < 1e-9:
                pts.append(a)
        if len(pts) >= 2:
            segs.append((pts[0][[0, 2]], pts[1][[0, 2]]))
    x0, x1 = b0[0], b1[0]
    z0, z1 = b0[2], b1[2]
    grid = np.zeros((H, W), bool)
    for a, b in segs:
        n = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / max((x1 - x0) / W, (z1 - z0) / H) * 2) + 3
        for tt in np.linspace(0, 1, n):
            px = a[0] + (b[0] - a[0]) * tt
            pz = a[1] + (b[1] - a[1]) * tt
            c = int((px - x0) / (x1 - x0 + 1e-9) * (W - 1))
            r = int((pz - z0) / (z1 - z0 + 1e-9) * (H - 1))
            grid[r, c] = True
    print(f"\n== 水平剖面 y={y:.2f} (行: z {z0:.1f}->{z1:.1f} 低->高, 列: x {x0:.1f}->{x1:.1f})")
    for r in range(H):
        print("  " + "".join("#" if grid[r, c] else "." for c in range(W)))

for y in ys:
    if b0[1] < y < b1[1]:
        section_grid(y)
