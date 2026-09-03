r"""定位外间模型门洞: 提取主墙面的面片, 投影到墙面平面, 栅格化找洞, 输出洞的精确范围."""
import numpy as np
from PIL import Image, ImageDraw
from collections import deque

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
    return np.array(verts, dtype=np.float64), np.array(faces)

def find_wall_holes(v, f, fix_axis, res=240):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(n, axis=1) / 2
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    c = tri.mean(1)
    sel = np.abs(n[:, fix_axis]) > 0.8
    if sel.sum() < 20:
        return None
    off = c[sel, fix_axis]
    # 以面积加权直方图找主墙位置
    lo, hi = off.min(), off.max()
    bins = np.linspace(lo, hi, 50)
    hist, edges = np.histogram(off, bins=bins, weights=area[sel])
    best = int(np.argmax(hist))
    wall_x = float(off[(off >= edges[best]) & (off < edges[best + 1])].mean())
    near = sel & (np.abs(c[:, fix_axis] - wall_x) < 0.15)
    fi = np.where(near)[0]
    a1, a2 = [i for i in range(3) if i != fix_axis]
    pts = v[f[fi]]
    u = pts[:, :, a1].reshape(-1)
    w = pts[:, :, a2].reshape(-1)
    u0, u1, w0, w1 = u.min(), u.max(), w.min(), w.max()
    grid = np.zeros((res, res), bool)
    for tri_pts in pts:
        pu = (tri_pts[:, a1] - u0) / (u1 - u0) * (res - 1)
        pw = (tri_pts[:, a2] - w0) / (w1 - w0) * (res - 1)
        c0, r0 = max(int(np.floor(pu.min())), 0), max(int(np.floor(pw.min())), 0)
        c1, r1 = min(int(np.ceil(pu.max())), res - 1), min(int(np.ceil(pw.max())), res - 1)
        if c1 < c0 or r1 < r0:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        x0, y0, x1, y1, x2, y2 = pu[0], pw[0], pu[1], pw[1], pu[2], pw[2]
        den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(den) < 1e-9:
            continue
        l0 = ((y1 - y2) * (cc - x2) + (x2 - x1) * (rr - y2)) / den
        l1 = ((y2 - y0) * (cc - x2) + (x0 - x2) * (rr - y2)) / den
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.05) & (l1 >= -0.05) & (l2 >= -0.05)
        sub = grid[r0:r1 + 1, c0:c1 + 1]
        sub[inside] = True
    return wall_x, (u0, u1, w0, w1), grid, (a1, a2)

def holes_from_grid(grid, ext, min_cells=30):
    res = grid.shape[0]
    g2 = grid.copy()
    g2[1:, :] |= grid[:-1, :]
    g2[:-1, :] |= grid[1:, :]
    g2[:, 1:] |= grid[:, :-1]
    g2[:, :-1] |= grid[:, 1:]
    vis = np.zeros_like(g2)
    holes = []
    for r in range(res):
        for c in range(res):
            if not g2[r, c] and not vis[r, c]:
                q = deque([(r, c)])
                vis[r, c] = True
                cells = []
                while q:
                    rr, cc = q.popleft()
                    cells.append((rr, cc))
                    for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        nr, nc = rr + dr, cc + dc
                        if 0 <= nr < res and 0 <= nc < res and not g2[nr, nc] and not vis[nr, nc]:
                            vis[nr, nc] = True
                            q.append((nr, nc))
                if len(cells) > min_cells:
                    rs = [x[0] for x in cells]
                    cs = [x[1] for x in cells]
                    u0, u1, w0, w1 = ext
                    ulo = u0 + min(cs) / (res - 1) * (u1 - u0)
                    uhi = u0 + max(cs) / (res - 1) * (u1 - u0)
                    wlo = w0 + min(rs) / (res - 1) * (w1 - w0)
                    whi = w0 + max(rs) / (res - 1) * (w1 - w0)
                    holes.append((len(cells), ulo, wlo, uhi, whi))
    holes.sort(reverse=True)
    return holes

BASE = r"W:\data\uploads\worldmirror_scene"
for name in ["poly_outer_room", "poly_outer_room_matte", "inner_room_v2"]:
    v, f = load_obj(BASE + "\\" + name + ".obj")
    print(f"\n===== {name} =====")
    for fix_axis, axname in [(0, "x"), (2, "z")]:
        ret = find_wall_holes(v, f, fix_axis)
        if not ret:
            print(f"  {axname}向主墙: 面片不足")
            continue
        wall_x, ext, grid, (a1, a2) = ret
        holes = holes_from_grid(grid, ext)
        an = "xyz"
        e0, e1, e2, e3 = ext
        print(f"  {axname}={wall_x:.1f}主墙 ({an[a1]} range [{e0:.1f},{e1:.1f}] {an[a2]} range [{e2:.1f},{e3:.1f}]):")
        for cells, ulo, wlo, uhi, whi in holes[:4]:
            print(f"    洞 {an[a1]}[{ulo:.1f},{uhi:.1f}] {an[a2]}[{wlo:.1f},{whi:.1f}] ({cells}格)")
        # 存栅格图供查看
        img = Image.new("RGB", (grid.shape[1], grid.shape[0]), (255, 255, 255))
        dr = ImageDraw.Draw(img)
        for r in range(grid.shape[0]):
            for c in range(grid.shape[1]):
                if grid[r, c]:
                    dr.point((c, r), fill=(40, 40, 40))
        img = img.resize((720, 720), Image.NEAREST)
        img.save(BASE + f"\\wallgrid_{name}_{axname}.png")
