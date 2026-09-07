import numpy as np, struct

def read_ply(path):
    with open(path, 'rb') as f:
        data = f.read()
    he = data.find(b'end_header\n') + len(b'end_header\n')
    header = data[:he].decode('ascii', 'ignore')
    n = 0; props = []; inv = False
    for ln in header.strip().split('\n'):
        p = ln.split()
        if p[0] == 'element':
            inv = (p[1] == 'vertex'); n = int(p[2]) if inv else n
        elif p[0] == 'property' and inv:
            props.append((p[2], p[1]))
    dm = {'float': '<f4', 'double': '<f8', 'uchar': 'u1', 'int': '<i4', 'uint': '<u4'}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he:he + n * dt.itemsize], dtype=dt)

v = read_ply(r'W:\data\tmp\wm_shop_new\worldmirror_scene_00005_gaussians.ply')
means = np.stack([v['x'], v['y'], v['z']], 1).astype(np.float64)
y = means[:, 1]

# 垂直结构：x-z 网格化，找 y 范围大的单元
cell = 0.02
xi = np.floor((means[:, 0] - means[:, 0].min()) / cell).astype(int)
zi = np.floor((means[:, 2] - means[:, 2].min()) / cell).astype(int)
key = xi * 100000 + zi
order = np.argsort(key)
keys = key[order]; ys = y[order]
uniq, starts = np.unique(keys, return_index=True)
starts = np.append(starts, len(keys))

# 对每个垂直结构，计算密度重心 vs 中点
below = 0; above = 0; total = 0
for i in range(len(uniq)):
    seg = ys[starts[i]:starts[i + 1]]
    if len(seg) < 20:
        continue
    rng = seg.max() - seg.min()
    if rng < 0.2:
        continue
    mid = (seg.min() + seg.max()) / 2
    centroid = seg.mean()
    total += 1
    if centroid < mid:
        below += 1
    else:
        above += 1
print(f'垂直结构总数: {total}')
print(f'  密度重心偏下(接地端在下方): {below} ({100*below/total:.0f}%)')
print(f'  密度重心偏上(接地端在上方): {above} ({100*above/total:.0f}%)')

# 额外：检查顶部层(y>0.1)和底部层(y<-0.3)的平面度/物体特征
for name, lo, hi in [('顶部y>0.10', 0.10, 0.18), ('底部y<-0.30', -0.38, -0.30)]:
    m = (y >= lo) & (y < hi)
    sel = means[m]
    if len(sel) < 10:
        print(f'{name}: n={len(sel)}')
        continue
    # 该层点云的 x-z 覆盖（网格化后非空单元数）
    cxi = np.floor((sel[:, 0] - sel[:, 0].min()) / 0.05).astype(int)
    czi = np.floor((sel[:, 2] - sel[:, 2].min()) / 0.05).astype(int)
    ck = cxi * 10000 + czi
    coverage = len(np.unique(ck))
    print(f'{name}: n={len(sel)} 覆盖单元={coverage} 每单元点数={len(sel)/max(coverage,1):.1f}')
