import sys

# 用法: python scale-obj.py <src.obj> <dst.obj> <cx> <cy> <cz> <scale>
src, dst = sys.argv[1], sys.argv[2]
cx, cy, cz = float(sys.argv[3]), float(sys.argv[4]), float(sys.argv[5])
scale = float(sys.argv[6])

out = []
for line in open(src, encoding="utf-8"):
    if line.startswith("v "):
        p = line.strip().split()
        x = (float(p[1]) - cx) * scale
        y = (float(p[2]) - cy) * scale
        z = (float(p[3]) - cz) * scale
        out.append(f"v {x:.4f} {y:.4f} {z:.4f}\n")
    else:
        out.append(line)

with open(dst, "w", encoding="utf-8") as f:
    f.writelines(out)

print(f"OBJ 已缩放 -> {dst}")
