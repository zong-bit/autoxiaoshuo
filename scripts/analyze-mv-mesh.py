r"""trimesh精确分析: 连通组件 + 门洞高度水平剖面(平面轮廓栅格化)"""
import numpy as np
import trimesh

BASE = r"W:\data\uploads\worldmirror_scene"
m = trimesh.load(BASE + r"\mv_dual_room.obj", force="mesh", process=False)
print(f"顶点{len(m.vertices)} 面{len(m.faces)} watertight={m.is_watertight}")
print(f"包围盒 min={m.bounds[0].round(2)} max={m.bounds[1].round(2)}")

comps = m.split(only_watertight=False)
comps = sorted(comps, key=lambda c: -len(c.faces))
print(f"\n连通组件数: {len(comps)}")
for i, c in enumerate(comps[:12]):
    b = c.bounds
    ext = c.extents.round(2)
    print(f"  #{i}: 面{len(c.faces):6d} 中心{c.centroid.round(1)} 尺寸x{ext[0]} y{ext[1]} z{ext[2]}")

def floor_plan(y, W=76, H=40):
    """y高度水平切面: 交线栅格化 -> 平面图"""
    sec = m.section(plane_origin=[0, y, 0], plane_normal=[0, 1, 0])
    if sec is None:
        print(f"y={y}: 无交线")
        return
    pts = np.asarray(sec.vertices)
    to_2d = trimesh.geometry.plane_transform([0, y, 0], [0, 1, 0])
    p2 = trimesh.transform_points(pts, to_2d)[:, [0, 2]]  # x, z
    x0, x1 = p2[:, 0].min(), p2[:, 0].max()
    z0, z1 = p2[:, 1].min(), p2[:, 1].max()
    grid = np.zeros((H, W), bool)
    for seg_start, seg_type in [(None, None)]:
        pass
    # 用path的entities线段
    for ent in sec.entities:
        idxs = ent.points
        poly = p2[idxs]
        for k in range(len(poly) - 1):
            a, b = poly[k], poly[k + 1]
            n = max(2, int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / ((x1 - x0) / W) * 1.5) + 2)
            for t in np.linspace(0, 1, n):
                px = a[0] + (b[0] - a[0]) * t
                pz = a[1] + (b[1] - a[1]) * t
                c = int((px - x0) / (x1 - x0 + 1e-9) * (W - 1))
                r = int((pz - z0) / (z1 - z0 + 1e-9) * (H - 1))
                grid[r, c] = True
    print(f"\n== 水平剖面 y={y:.2f} (x[{x0:.1f},{x1:.1f}] z[{z0:.1f},{z1:.1f}]) 行=z低->高")
    for r in range(H):
        print("  " + "".join("#" if grid[r, c] else "." for c in range(W)))

for y in [0.3, 1.0, 1.5, 2.5]:
    floor_plan(y)
