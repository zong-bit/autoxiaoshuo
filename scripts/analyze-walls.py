import sys
import numpy as np
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

CELL = 0.25
NEAR = 0.7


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
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts), np.array(faces)


def largest_empty_rect(grid):
    H, W = grid.shape
    best = (0, None)
    heights = np.zeros(W, dtype=int)
    for i in range(H):
        for j in range(W):
            heights[j] = 0 if grid[i, j] else heights[j] + 1
        stack = []
        for j in range(W + 1):
            h = heights[j] if j < W else 0
            start = j
            while stack and stack[-1][1] > h:
                s, sh = stack.pop()
                area = sh * (j - s)
                if area > best[0]:
                    best = (area, (s, i - sh + 1, j - s, sh))
                start = s
            if not stack or stack[-1][1] < h:
                stack.append((start, h))
    return best


def analyze(path, outpng):
    v, f = load_obj(path)
    fc = v[f].mean(axis=1)
    mins, maxs = v.min(0), v.max(0)
    print(f"\n=== {path.split(chr(92))[-1]} ===")
    print(f"bbox: x {mins[0]:.1f}~{maxs[0]:.1f}, y {mins[1]:.1f}~{maxs[1]:.1f}, z {mins[2]:.1f}~{maxs[2]:.1f}")
    walls = [
        ("z+", maxs[2], 2, 0),
        ("z-", mins[2], 2, 0),
        ("x+", maxs[0], 0, 2),
        ("x-", mins[0], 0, 2),
    ]
    fig, axes = plt.subplots(2, 2, figsize=(14, 8))
    for ax, (name, bval, axis, tan) in zip(axes.flat, walls):
        sel = np.abs(fc[:, axis] - bval) < NEAR
        u0, u1 = mins[tan], maxs[tan]
        nu = max(int((u1 - u0) / CELL), 1)
        ny = max(int((maxs[1] - mins[1]) / CELL), 1)
        grid = np.zeros((ny, nu), bool)
        if sel.sum() >= 30:
            pts = fc[sel]
            u = pts[:, tan]
            y = pts[:, 1]
            iu = np.clip(((u - u0) / CELL).astype(int), 0, nu - 1)
            iy = np.clip(((y - mins[1]) / CELL).astype(int), 0, ny - 1)
            grid[iy, iu] = True
        area, rect = largest_empty_rect(grid)
        desc = f"faces={sel.sum()} cov={grid.mean():.0%}"
        if rect:
            ucs, ycs, wcs, hcs = rect
            w_m, h_m = wcs * CELL, hcs * CELL
            u_lo = u0 + ucs * CELL
            y_lo = mins[1] + ycs * CELL
            floor_touch = y_lo < 0.4
            tag = " <<DOORWAY" if (w_m > 0.7 and h_m > 1.3 and floor_touch) else ""
            desc += f" | gap {w_m:.1f}x{h_m:.1f}m @u={u_lo:.1f}~{u_lo+w_m:.1f} y={y_lo:.1f}~{y_lo+h_m:.1f}{tag}"
        print(f"wall {name}: {desc}")
        ax.imshow(~grid, cmap="gray", origin="lower", aspect="equal")
        ax.set_title(f"{name}: {desc.split(' | ')[0]}", fontsize=9)
        if rect:
            ucs, ycs, wcs, hcs = rect
            from matplotlib.patches import Rectangle

            ax.add_patch(Rectangle((ucs - 0.5, ycs - 0.5), wcs, hcs, fill=False, color="red", lw=2))
    plt.tight_layout()
    plt.savefig(outpng, dpi=80)
    print(f"heatmap -> {outpng}")


analyze(sys.argv[1], sys.argv[2])
