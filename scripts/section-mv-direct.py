r"""直接三角形-平面求交做水平剖面, 无坐标变换, 世界系(x,z)栅格化"""
import numpy as np
import trimesh

BASE = r"W:\data\uploads\worldmirror_scene"
m = trimesh.load(BASE + r"\mv_dual_room.obj", force="mesh", process=False)

def section_grid(y, W=76, H=40):
    tri = m.vertices[m.faces]
    ys = tri[:, :, 1]
    hit = (ys.min(1) <= y) & (ys.max(1) >= y)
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
            segs.append((pts[0][[0, 2]], pts[1][[0, 2]]))  # (x,z)
    x0, x1 = m.bounds[0][0], m.bounds[1][0]
    z0, z1 = m.bounds[0][2], m.bounds[1][2]
    grid = np.zeros((H, W), bool)
    for a, b in segs:
        n = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / max((x1 - x0) / W, (z1 - z0) / H) * 2) + 3
        for tt in np.linspace(0, 1, n):
            px = a[0] + (b[0] - a[0]) * tt
            pz = a[1] + (b[1] - a[1]) * tt
            c = int((px - x0) / (x1 - x0 + 1e-9) * (W - 1))
            r = int((pz - z0) / (z1 - z0 + 1e-9) * (H - 1))
            grid[r, c] = True
    print(f"\n== 水平剖面 y={y:.2f} 交线段{len(segs)} (行: z {z0:.1f}->{z1:.1f} 低->高, 列: x {x0:.1f}->{x1:.1f})")
    for r in range(H):
        print("  " + "".join("#" if grid[r, c] else "." for c in range(W)))

for y in [0.3, 1.5, 2.5]:
    section_grid(y)
