# 多视角网格俯视密度分析：看重建结果里是否真的有"第二个房间"（内间）
import sys
from collections import defaultdict

def analyze(obj_path, title):
    verts = []
    with open(obj_path, encoding="utf8") as f:
        for line in f:
            if line.startswith("v "):
                p = line.split()
                verts.append((float(p[1]), float(p[2]), float(p[3])))
    if not verts:
        print(f"{title}: 无顶点")
        return
    xs = [v[0] for v in verts]
    ys = [v[1] for v in verts]
    zs = [v[2] for v in verts]
    print(f"\n=== {title}（{len(verts)} 顶点）===")
    print(f"  x[{min(xs):.1f},{max(xs):.1f}] y[{min(ys):.1f},{max(ys):.1f}] z[{min(zs):.1f},{max(zs):.1f}]")
    # 俯视密度图（x 横轴、z 纵轴），2字符一格
    W, H = 40, 22
    grid = defaultdict(int)
    x0, x1 = min(xs), max(xs)
    z0, z1 = min(zs), max(zs)
    for x, y, z in verts:
        gx = min(W - 1, int((x - x0) / max(x1 - x0, 1e-6) * W))
        gz = min(H - 1, int((z - z0) / max(z1 - z0, 1e-6) * H))
        grid[(gx, gz)] += 1
    mx = max(grid.values())
    print("  俯视密度图（z 从近到深）:")
    for gz in range(H):
        row = ""
        for gx in range(W):
            c = grid.get((gx, gz), 0)
            row += " " if c == 0 else (chr(ord("1") + min(8, c * 9 // mx)))
        print("   " + row)

for path, title in [
    (r"W:\data\uploads\trellis_mv2_scene.obj", "mv2 多视角（back=qwen重绘结构图）"),
    (r"W:\data\uploads\trellis_mv3_scene.obj", "mv3 多视角（back=krea2生成）"),
]:
    analyze(path, title)
