r"""多视图双房间模型验证: 俯视占据图 + 门洞高度水平切片 + 渲染图.
用法: python validate-mv.py <obj路径> <输出前缀>"""
import sys
import numpy as np
from PIL import Image, ImageDraw

BASE = r"W:\data\uploads\worldmirror_scene"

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

def tri_box_slice(v, f, y):
    """返回与水平面y相交的三角形, 以及其包围盒(x0,x1,z0,z1)列表"""
    tri = v[f]
    ys = tri[:, :, 1]
    hit = (ys.min(1) <= y) & (ys.max(1) >= y)
    return tri[hit]

def occupancy_grid(v, f, y_lo, y_hi, W=70, H=40):
    """俯视占据: 三角形在[y_lo,y_hi]带内有表面则置位"""
    tri = v[f]
    ys = tri[:, :, 1]
    hit = (ys.min(1) <= y_hi) & (ys.max(1) >= y_lo)
    tri = tri[hit]
    x0, x1 = v[:, 0].min(), v[:, 0].max()
    z0, z1 = v[:, 2].min(), v[:, 2].max()
    grid = np.zeros((H, W), bool)
    for t in tri:
        tx0, tx1 = t[:, 0].min(), t[:, 0].max()
        tz0, tz1 = t[:, 2].min(), t[:, 2].max()
        c0 = int((tx0 - x0) / (x1 - x0 + 1e-9) * (W - 1))
        c1 = int((tx1 - x0) / (x1 - x0 + 1e-9) * (W - 1))
        r0 = int((tz0 - z0) / (z1 - z0 + 1e-9) * (H - 1))
        r1 = int((tz1 - z0) / (z1 - z0 + 1e-9) * (H - 1))
        grid[max(r0, 0):r1 + 1, max(c0, 0):c1 + 1] = True
    return grid, (x0, x1, z0, z1)

def render_views(v, f, out_png, size=420):
    tri = v[f]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    VIEWS = [
        ("+Z front", np.array([0, 0, 1.0]), np.array([0, 1.0, 0])),
        ("-Z back", np.array([0, 0, -1.0]), np.array([0, 1.0, 0])),
        ("+X right", np.array([1.0, 0, 0]), np.array([0, 1.0, 0])),
        ("-X left", np.array([-1.0, 0, 0]), np.array([0, 1.0, 0])),
        ("+Y top", np.array([0, 1.0, 0]), np.array([0, 0, -1.0])),
    ]
    img = Image.new("RGB", (size * 3, size * 2 + 40), (24, 26, 32))
    dr = ImageDraw.Draw(img)
    for k, (name, d, up) in enumerate(VIEWS):
        right = np.cross(up, d)
        right /= np.linalg.norm(right)
        uax = np.cross(d, right)
        sx, sy = v @ right, v @ uax
        sc = (size - 30) / max(sx.max() - sx.min(), sy.max() - sy.min())
        px = (sx - sx.min()) * sc + 15
        py = (size - (sy - sy.min()) * sc) + 15
        cx, cy = k % 3 * size, k // 3 * size
        depth = tri.mean(1) @ d
        order = np.argsort(-depth)
        light = -d * 0.6 + np.array([0.2, 0.8, 0.2])
        light /= np.linalg.norm(light)
        for i in order:
            shade = float(np.dot(n[i], light))
            c = int(max(0.15, 0.2 + 0.75 * max(shade, 0)) * 255)
            col = (c, int(c * 0.96), int(c * 0.88))
            pts = [(px[f[i, 0]] + cx, py[f[i, 0]] + cy), (px[f[i, 1]] + cx, py[f[i, 1]] + cy), (px[f[i, 2]] + cx, py[f[i, 2]] + cy)]
            dr.polygon(pts, fill=col, outline=col)
        dr.text((cx + 12, cy + 8), name, fill=(255, 210, 80))
    img.save(out_png)
    print("saved", out_png, img.size)

def main(obj_path, out_prefix):
    v, f = load_obj(obj_path)
    y_min, y_max = v[:, 1].min(), v[:, 1].max()
    z_min, z_max = v[:, 2].min(), v[:, 2].max()
    x_min, x_max = v[:, 0].min(), v[:, 0].max()
    print(f"包围盒: x[{x_min:.2f},{x_max:.2f}] y[{y_min:.2f},{y_max:.2f}] z[{z_min:.2f},{z_max:.2f}]")
    print(f"z中点={0.5*(z_min+z_max):.2f} 顶点数={len(v)} 面数={len(f)}")

    # 俯视占据图: 分高度带
    for label, ylo, yhi in [
        ("墙体带 y[0.8,2.2]", 0.8, 2.2),
        ("门洞带 y[0.6,1.8]", 0.6, 1.8),
        ("低处带 y[0.0,0.5]", 0.0, 0.5),
    ]:
        if yhi > y_max:
            continue
        grid, ext = occupancy_grid(v, f, ylo, yhi)
        print(f"\n== 俯视占据 {label} (行=z从{ext[2]:.1f}到{ext[3]:.1f}, 列=x从{ext[0]:.1f}到{ext[1]:.1f})")
        for r in range(grid.shape[0] - 1, -1, -1):
            print("  " + "".join("#" if grid[r, c] else "." for c in range(grid.shape[1])))

    # 门洞高度水平切片: 中墙是否留洞
    zmid = 0.5 * (z_min + z_max)
    for dy in [1.2, 1.5]:
        y = y_min + dy
        if y > y_max:
            continue
        tris = tri_box_slice(v, f, y)
        print(f"\n== 水平切片 y={y:.2f} (离地{dy:.1f}m) 交面数={len(tris)}")
        # 中墙区(z在zmid±0.5)内的交叠x范围
        near = tris[(np.abs(tris[:, :, 2].mean(1) - zmid) < 0.5)]
        if len(near):
            xs = near[:, :, 0]
            print(f"   中墙区三角形x范围: [{xs.min():.2f},{xs.max():.2f}] 数量={len(near)}")
        else:
            print("   中墙区无交面(中墙在此高度是洞)")

    render_views(v, f, BASE + "\\" + out_prefix + "_views.png")

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "mv_check")
