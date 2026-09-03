import sys
import numpy as np

front_path = sys.argv[1]
inner_path = sys.argv[2]
out_path = sys.argv[3]
overlap = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0  # 墙体咬合重叠（米）


def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                faces.append(idx)
    return np.array(verts), faces


fv, ff = load_obj(front_path)
iv, if_ = load_obj(inner_path)

# 内间平移到前厅的 -z 侧，共享门洞墙（留 overlap 米咬合）
# 内间 +z 边对齐前厅 -z 边 + overlap
delta_z = fv[:, 2].min() - iv[:, 2].max() + overlap
iv[:, 2] += delta_z

# x 对齐：两房间质心对齐
iv[:, 0] += fv[:, 0].mean() - iv[:, 0].mean()

print(f"front: {len(fv)} verts, {len(ff)} faces, z: {fv[:,2].min():.1f}~{fv[:,2].max():.1f}")
print(f"inner: {len(iv)} verts, {len(if_)} faces, z: {iv[:,2].min():.1f}~{iv[:,2].max():.1f} (delta_z={delta_z:.1f})")

with open(out_path, "w", encoding="utf-8") as f:
    f.write("o front_room\n")
    for v in fv:
        f.write(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}\n")
    f.write("o inner_room\n")
    for v in iv:
        f.write(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}\n")
    base = len(fv)
    for fc in ff:
        f.write("f " + " ".join(str(i + 1) for i in fc) + "\n")
    for fc in if_:
        f.write("f " + " ".join(str(i + base + 1) for i in fc) + "\n")

print(f"merged -> {out_path}")
