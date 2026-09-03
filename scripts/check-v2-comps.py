r"""检查v2所有小组件的位置和尺寸"""
import numpy as np
import trimesh

BASE = r"W:\data\uploads\worldmirror_scene"
m = trimesh.load(BASE + r"\mv_dual_room_v2.obj", force="mesh", process=False)
comps = sorted(m.split(only_watertight=False), key=lambda c: -len(c.faces))
print(f"总组件{len(comps)}, 按面数列出前20:")
for i, c in enumerate(comps[:20]):
    e = c.extents.round(2)
    ct = c.centroid.round(2)
    print(f"  #{i}: 面{len(c.faces):5d} 中心(x{ct[0]},y{ct[1]},z{ct[2]}) 尺寸 x{e[0]} y{e[1]} z{e[2]}")

# 屋顶/天花板检查: 最高点构成
ys = m.vertices[:, 1]
top = m.vertices[ys > ys.max() - 0.3]
print(f"\n顶点最高带(y>{ys.max()-0.3:.2f}) 数量{len(top)}: x[{top[:,0].min():.1f},{top[:,0].max():.1f}] z[{top[:,2].min():.1f},{top[:,2].max():.1f}]")
