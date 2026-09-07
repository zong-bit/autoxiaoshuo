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

for name, path in [('ORIGINAL', r'W:\data\tmp\wm_shop_new\wm_shop_points.glb'),
                   ('FIXED2', r'W:\data\tmp\wm_shop_new\wm_shop_fixed2.glb')]:
    pts, col = load_glb(path)
    y = pts[:, 1]
    print(f'{name}: y=[{y.min():.3f},{y.max():.3f}]')
    fig, axes = plt.subplots(1, 2, figsize=(13, 5))
    axes[0].scatter(pts[:, 2], pts[:, 1], c=col, s=0.3, alpha=0.5)
    axes[0].axhline(0, color='r', lw=1)
    axes[0].set_title(f'{name} SIDE (z-y)'); axes[0].set_aspect('equal')
    axes[1].scatter(pts[:, 0], pts[:, 1], c=col, s=0.3, alpha=0.5)
    axes[1].axhline(0, color='r', lw=1)
    axes[1].set_title(f'{name} FRONT (x-y)'); axes[1].set_aspect('equal')
    plt.tight_layout()
    out = r'W:\data\tmp\wm_shop_new\cmp_orient_' + name.lower() + '.png'
    plt.savefig(out, dpi=100)
    plt.close()
    print('saved', out)
