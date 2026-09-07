# 把 WorldMirror 原始高斯 PLY → 轻量 splatbin (pos:3f32 + color:3u8 + size:1f32 + alpha:1u8 = 20B/pt)
# 位置用对齐点云(pos.ply)保证方向正确，几何(scale/opacity/颜色)用原始高斯(geom.ply)
# 用法: python ply-to-splat.py <geom.ply> <pos.ply> <out.splatbin> [target_points=1200000] [size_scale=3.0]
import sys
import numpy as np

SH_C0 = 0.28209479177387814
GEOM = sys.argv[1]
POSPLY = sys.argv[2]
OUT = sys.argv[3]
TARGET = int(sys.argv[4]) if len(sys.argv) > 4 else 1200000
SIZE_SCALE = float(sys.argv[5]) if len(sys.argv) > 5 else 3.0


def read_ply(p):
    with open(p, "rb") as f:
        data = f.read()
    he = data.find(b"end_header\n") + len(b"end_header\n")
    header = data[:he].decode("ascii", "ignore")
    n = 0; props = []
    for ln in header.strip().split("\n"):
        q = ln.split()
        if q[0] == "element" and q[1] == "vertex":
            n = int(q[2])
        elif q[0] == "property":
            props.append((q[2], q[1]))
    dm = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dt = np.dtype([(nm, dm[t]) for nm, t in props])
    return np.frombuffer(data[he: he + n * dt.itemsize], dtype=dt)


print(f"[splat] 读取几何 {GEOM} + 位置 {POSPLY} ...")
v = read_ply(GEOM)
pv = read_ply(POSPLY)
N = min(len(v), len(pv))
# 用同一随机种子降采样几何与位置，保持索引一致
p = int(np.ceil(N / min(N, TARGET)))
sel = None
if N > TARGET:
    rng = np.random.default_rng(11)
    sel = np.sort(rng.choice(N, TARGET, replace=False))
    N = TARGET
print(f"[splat] 用 {N:,} 点")

if sel is None:
    pos = np.stack([pv["x"], pv["y"], pv["z"]], 1)
    sc0, sc1, sc2 = v["scale_0"], v["scale_1"], v["scale_2"]
    fd0, fd1, fd2 = v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]
    op = v["opacity"]
else:
    pos = np.stack([pv["x"], pv["y"], pv["z"]], 1)[sel]
    sc0, sc1, sc2 = v["scale_0"][sel], v["scale_1"][sel], v["scale_2"][sel]
    fd0, fd1, fd2 = v["f_dc_0"][sel], v["f_dc_1"][sel], v["f_dc_2"][sel]
    op = v["opacity"][sel]
pos = pos.astype(np.float32)

# 颜色: SH 零阶 → rgb
rgb = 0.5 + SH_C0 * np.stack([fd0, fd1, fd2], 1)
rgb = np.clip(rgb, 0, 1)
rgb8 = (rgb * 255).astype(np.uint8)

# 尺寸: 三个 gaussian scale 的均方 → 再乘放大系数(原始 scale 远小于点距，需放大才连成面)
s = np.sqrt(np.clip(sc0, 0, None) ** 2 + np.clip(sc1, 0, None) ** 2 + np.clip(sc2, 0, None) ** 2)
s = s * SIZE_SCALE
s = np.clip(s, 0.002, 0.2).astype(np.float32)

# 透明度
op8 = (np.clip(op, 0, 1) * 255).astype(np.uint8)

out = np.zeros(N, dtype=np.dtype([
    ("x", "<f4"), ("y", "<f4"), ("z", "<f4"),
    ("r", "u1"), ("g", "u1"), ("b", "u1"),
    ("size", "<f4"), ("alpha", "u1"),
]))
out["x"], out["y"], out["z"] = pos[:, 0], pos[:, 1], pos[:, 2]
out["r"], out["g"], out["b"] = rgb8[:, 0], rgb8[:, 1], rgb8[:, 2]
out["size"], out["alpha"] = s, op8
out.tofile(OUT)
print(f"[splat] 完成 -> {OUT} ({N:,} 点, {out.nbytes/1e6:.1f}MB), "
      f"size中位 {np.median(s)*1000:.1f}mm P90 {np.percentile(s,90)*1000:.1f}mm, "
      f"alpha中位 {np.median(op8)}")