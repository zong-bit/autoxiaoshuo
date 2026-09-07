import json, struct, numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d import Axes3D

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
        return pos

pts = load_glb(r'W:\data\tmp\wm_shop_new\wm_shop_fixed2.glb')
idx = np.random.default_rng(1).choice(len(pts), 80000, replace=False)
p = pts[idx]
fig = plt.figure(figsize=(14, 6))
for i, elev in enumerate([-85, 85]):
    ax = fig.add_subplot(1, 2, i + 1, projection='3d')
    ax.scatter(p[:, 0], p[:, 1], p[:, 2], c=p[:, 1], cmap='viridis', s=0.3, alpha=0.4)
    ax.view_init(elev=elev, azim=45)
    ax.set_title('elev=%d (%s)' % (elev, 'from below' if elev < 0 else 'from above'))
    ax.set_xlabel('x'); ax.set_ylabel('z'); ax.set_zlabel('y')
plt.tight_layout()
plt.savefig(r'W:\data\tmp\wm_shop_new\fixed2_3d_views.png', dpi=100)
print('saved')
