import sys
import numpy as np
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt


def load_obj(path):
    verts = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if p and p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
    return np.array(verts)


paths = sys.argv[1:-1]
outdir = sys.argv[-1]
import os

os.makedirs(outdir, exist_ok=True)

for path in paths:
    v = load_obj(path)
    name = os.path.splitext(os.path.basename(path))[0]
    fig, axes = plt.subplots(1, 3, figsize=(18, 6))
    axes[0].scatter(v[:, 0], v[:, 2], s=0.5, c=v[:, 1], cmap="viridis", alpha=0.6)
    axes[0].set_title(f"{name}: TOP (x-z, color=y)")
    axes[0].set_xlabel("x"); axes[0].set_ylabel("z"); axes[0].set_aspect("equal")
    axes[1].scatter(v[:, 0], v[:, 1], s=0.5, c="gray", alpha=0.6)
    axes[1].set_title(f"{name}: FRONT (x-y)")
    axes[1].set_xlabel("x"); axes[1].set_ylabel("y"); axes[1].set_aspect("equal")
    axes[2].scatter(v[:, 2], v[:, 1], s=0.5, c="gray", alpha=0.6)
    axes[2].set_title(f"{name}: SIDE (z-y)")
    axes[2].set_xlabel("z"); axes[2].set_ylabel("y"); axes[2].set_aspect("equal")
    for ax in axes:
        ax.grid(alpha=0.3)
    out = os.path.join(outdir, f"{name}.png")
    plt.tight_layout()
    plt.savefig(out, dpi=90)
    plt.close()
    print("saved", out)
    print(f"  x: {v[:,0].min():.1f}~{v[:,0].max():.1f}  y: {v[:,1].min():.1f}~{v[:,1].max():.1f}  z: {v[:,2].min():.1f}~{v[:,2].max():.1f}")
