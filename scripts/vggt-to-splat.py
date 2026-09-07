# 把 VGGT 标准3DGS PLY → 轻量 splatbin (pos:3f32 + color:3u8 + size:1f32 + alpha:1u8 = 20B/pt)
# VGGT 的 scale 是 log 空间(取 exp)、opacity 是 logit(取 sigmoid)、f_dc 是 SH 零阶
# 用法: python vggt-to-splat.py <in.ply> <out.splatbin> [target_points=1200000] [size_scale=1.0] [alpha_mult=1.0]
import sys
import numpy as np

SH_C0 = 0.28209479177387814
IN = sys.argv[1]
OUT = sys.argv[2]
TARGET = int(sys.argv[3]) if len(sys.argv) > 3 else 1200000
SIZE_SCALE = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0
ALPHA_MULT = float(sys.argv[5]) if len(sys.argv) > 5 else 1.0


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


print(f"[v2s] 读取 {IN} ...")
v = read_ply(IN)
N = len(v)
sel = None
if N > TARGET:
    rng = np.random.default_rng(11)
    sel = np.sort(rng.choice(N, TARGET, replace=False))
    N = TARGET
print(f"[v2s] 用 {N:,} 点")

arr = (v[sel] if sel is not None else v)
pos = np.stack([arr["x"], arr["y"], arr["z"]], 1).astype(np.float32)
fd0, fd1, fd2 = arr["f_dc_0"], arr["f_dc_1"], arr["f_dc_2"]
sc0, sc1, sc2 = arr["scale_0"], arr["scale_1"], arr["scale_2"]
op = arr["opacity"].astype(np.float64)

rgb = 0.5 + SH_C0 * np.stack([fd0, fd1, fd2], 1)
rgb = np.clip(rgb, 0, 1)
rgb8 = (rgb * 255).astype(np.uint8)

# scale: VGGT 存的是 log 标准差，转回线性并取平均，再乘放大
s = (np.exp(sc0) + np.exp(sc1) + np.exp(sc2)) / 3.0
s = s * SIZE_SCALE
s = np.clip(s, 0.002, 0.3).astype(np.float32)

# opacity: logit → sigmoid
sig = 1.0 / (1.0 + np.exp(-np.clip(op, -30, 30)))
sig = np.clip(sig * ALPHA_MULT, 0, 1)
op8 = (sig * 255).astype(np.uint8)

out = np.zeros(N, dtype=np.dtype([
    ("x", "<f4"), ("y", "<f4"), ("z", "<f4"),
    ("r", "u1"), ("g", "u1"), ("b", "u1"),
    ("size", "<f4"), ("alpha", "u1"),
]))
out["x"], out["y"], out["z"] = pos[:, 0], pos[:, 1], pos[:, 2]
out["r"], out["g"], out["b"] = rgb8[:, 0], rgb8[:, 1], rgb8[:, 2]
out["size"], out["alpha"] = s, op8
out.tofile(OUT)
print(f"[v2s] 完成 -> {OUT} ({N:,} 点, {out.nbytes/1e6:.1f}MB)")
print(f"[v2s] size中位 {np.median(s)*1000:.1f}mm P90 {np.percentile(s,90)*1000:.1f}mm")
print(f"[v2s] alpha sigmoid中位 {np.median(sig):.3f}")
print(f"[v2s] 位置 x{pos[:,0].min():.2f}~{pos[:,0].max():.2f} y{pos[:,1].min():.2f}~{pos[:,1].max():.2f} z{pos[:,2].min():.2f}~{pos[:,2].max():.2f}")