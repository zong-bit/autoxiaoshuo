# 找隔墙：把墙体高度带（y 0.3-2.4m）的顶点按深度 z 分桶，
# 一堵全宽隔墙会在某个 z 桶出现尖峰且 x 覆盖近全宽
import sys

def analyze(path, title):
    verts = []
    with open(path, encoding="utf8") as f:
        for line in f:
            if line.startswith("v "):
                p = line.split()
                verts.append((float(p[1]), float(p[2]), float(p[3])))
    xs = [v[0] for v in verts]
    zs = [v[2] for v in verts]
    x0, x1 = min(xs), max(xs)
    z0, z1 = min(zs), max(zs)
    BINS = 20
    band = [v for v in verts if 0.3 <= v[1] <= 2.4]
    buckets = [[] for _ in range(BINS)]
    for x, y, z in band:
        bi = min(BINS - 1, int((z - z0) / max(z1 - z0, 1e-6) * BINS))
        buckets[bi].append(x)
    print(f"\n=== {title} ===")
    print("  深度z分桶（墙带顶点数 | x覆盖宽度%）:")
    total_w = x1 - x0
    for i, bx in enumerate(buckets):
        if not bx:
            continue
        cover = (max(bx) - min(bx)) / total_w * 100
        flag = " ◀ 候选隔墙" if len(bx) > 40 and cover > 55 else ""
        print(f"   z={z0 + (z1 - z0) * i / BINS:5.1f}m  n={len(bx):4d}  x覆盖{cover:4.0f}%{flag}")

analyze(sys.argv[1] if len(sys.argv) > 1 else r"W:\data\uploads\trellis_mv3_scene.obj",
        sys.argv[2] if len(sys.argv) > 2 else "mv3")
