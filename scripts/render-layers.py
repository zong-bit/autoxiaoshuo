import json, struct, numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

def load_glb(path):
    data = open(path, 'rb').read()
    clen, ctype = struct.unpack('<I4s', data[12:20])
    j = json.loads(data[20:20 + clen])
    blen = struct.unpack('<I4s', data[20 + clen:28 + clen])[0]
    bin_ = data[28 + clen:28 + clen + blen]
    for p in j['meshes'][0]['primitives']:
        if p['mode'] != 0:
            continue
        acc = j['accessors'][p['attributes']['POSITION']]
        bv = j['bufferViews'][acc['bufferView']]
        pos = np.frombuffer(bin_[bv['byteOffset']:bv['byteOffset'] + acc['count'] * 12], np.float32).reshape(-1, 3)
        col = None
        if 'COLOR_0' in p['attributes']:
            ca = j['accessors'][p['attributes']['COLOR_0']]
            cb = j['bufferViews'][ca['bufferView']]
            col = np.frombuffer(bin_[cb['byteOffset']:cb['byteOffset'] + ca['count'] * 12], np.float32).reshape(-1, 3)
        return pos, col

pts, col = load_glb(r'W:\data\tmp\wm_shop_new\wm_shop_fixed2.glb')
y = pts[:, 1]
fig, axes = plt.subplots(1, 3, figsize=(18, 5))
# 地板层俯视图
for i, (name, lo, hi) in enumerate([('FLOOR y=0-0.5m', 0, 0.5), ('MID y=1.0-1.5m', 1.0, 1.5), ('CEIL y=2.9-3.4m', 2.9, 3.4)]):
    m = (y >= lo) & (y < hi)
    ax = axes[i]
    ax.scatter(pts[m, 0], pts[m, 2], c=col[m], s=0.5, alpha=0.6)
    ax.set_title(f'{name} n={m.sum()}'); ax.set_aspect('equal')
plt.tight_layout()
plt.savefig(r'W:\data\tmp\wm_shop_new\fixed2_layers.png', dpi=100)
print('saved')
