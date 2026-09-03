#!/usr/bin/env python3
"""环境图 → 3D 房间几何白模 管线（img2scene）。

输入：单张室内环境图（透视图 / 手绘轴测 / 俯视平面图）。
输出：
  - <out>.obj  房间白模（地板平面 + 墙体 + 可选门洞）
  - <out>.mtl + PNG 纹理贴图（可选）
  - <out>_floor.obj  仅地面站立平面（供 LLM 摆人物/调朝向）
  - <out>_depth.png  深度图（DA V2 可用时）
  - <out>_report.json 相机参数/尺寸/平面方程，供上层对齐人物

设计原则（不闭门造车，组合成熟开源）：
  - 深度：Depth Anything V2（若本地 checkpoint 可用）否则退回程序化几何基线
  - 平面：RANSAC 拟合地面 = 人物站立平面
  - 墙体：程序化规则几何（不靠 Poisson 硬重建，规则房间更可控）
输出可直接在 Three.js/工作台打开，之后叠放人物调朝向。

用法：
  python img2scene.py <图片路径> [--out PREFIX] [--depth da-v2|none]
                           [--room long|square] [--store-meters L W] \
                           [--export floor|full|all]
"""
import argparse, json, os, sys, math
import numpy as np
import cv2


# ---------------- 1. 深度估计（DA V2 可选，本地权重加载） ----------------
class DepthBackend:
    """深度后端：本地加载官方 Depth-Anything-V2-Small 权重（depth_anything_v2_vits.pth），
    CPU/GPU 均可；权重缺失时退回程序化几何基线。"""
    def __init__(self, mode="da-v2", weights=None, weights_dir=None):
        self.mode = mode
        self.model = None
        # 权重候选目录：优先"脚本同级的 weights/"(随共享盘走，任何机器都能命中)，
        # 再回退本机 C 盘(旧默认)，最后才看环境变量。只要一处有 depth_anything_v2_vits.pth 即用。
        import os as _os
        _script_dir = _os.path.dirname(_os.path.abspath(__file__))
        _shared_weights = _os.path.join(_script_dir, "weights")
        _candidates = [d for d in (_shared_weights, weights_dir if weights_dir else None, r"C:\Users\selin\.da2weights") if d]
        self.wpath = weights
        if not self.wpath:
            for _d in _candidates:
                _cand = _os.path.join(_d, "depth_anything_v2_vits.pth")
                if _os.path.exists(_cand):
                    self.wpath = _cand
                    break
        if not self.wpath:
            env = _os.environ.get("DA2_WEIGHTS")
            if env and _os.path.exists(env):
                self.wpath = env
        if self.mode == "da-v2":
            try:
                self._load()
            except Exception as e:
                print(f"[img2scene] DA V2 加载失败（{type(e).__name__}: {e}），退回程序化几何基线")
                self.mode = "none"

    def _load(self):
        import torch, os, sys
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from depth_anything_v2.dpt import DepthAnythingV2
        if not self.wpath or not os.path.exists(self.wpath):
            raise FileNotFoundError(f"未找到 DA V2 权重: {self.wpath}")
        dev = "cuda" if torch.cuda.is_available() else "cpu"
        # small 官方配置：features=64, out_channels=[48,96,192,384]
        self.model = DepthAnythingV2(encoder="vits", features=64, out_channels=[48, 96, 192, 384])
        state = torch.load(self.wpath, map_location=dev)
        self.model.load_state_dict(state.get("model", state))
        self.model.to(dev).eval()
        self.device = dev
        print(f"[img2scene] DA V2-Small 已加载（{dev}）权重={os.path.basename(self.wpath)}")

    def predict(self, bgr):
        if self.mode != "da-v2" or self.model is None:
            return None
        # 官方 infer_image 内部已做 518 缩放 + 归一化；CPU 友好
        depth = self.model.infer_image(bgr, input_size=518)
        # 归一化到 (0,1]
        depth = depth - depth.min()
        rng = depth.max() - depth.min() + 1e-8
        depth = depth / rng
        return depth.astype("float32")


# ---------------- 2. 相机反投影（针孔） ----------------
def unproject(rgb_bgr, depth, fov_deg=60.0, subsample=4):
    """把（H,W）深度图用针孔相机反投影成点云（世界坐标，相机朝 -Z）。
    depth: 0~1 相对距离；相机位于原点、看 -Z。返回 ((N,3) 点云, 绝对深度图)。
    subsample：每隔 N 像素取一个点，降低 CPU 内存/时间"""
    H, W = depth.shape
    fx = fy = (W / 2.0) / math.tan(math.radians(fov_deg / 2.0))
    cx, cy = W / 2.0, H / 2.0
    # 相对深度转绝对：取中值~5m 尺度（房间参考）
    d = depth / (depth.mean() + 1e-8) * 5.0
    if subsample > 1:
        d = d[::subsample, ::subsample]
        ddH, ddW = d.shape
    else:
        ddH, ddW = H, W
    ys, xs = np.mgrid[0:ddH, 0:ddW].astype(np.float32)
    # 采样后像素索引要回到原图坐标以维持相机参数一致
    xs = xs * subsample
    ys = ys * subsample
    x = (xs - cx) / fx
    y = (ys - cy) / fy
    pts = np.stack([x * d, -y * d, -d], axis=-1).reshape(-1, 3)
    return pts, cv2.resize(d, (W, H), interpolation=cv2.INTER_LINEAR)


# ---------------- 3. RANSAC 地板平面 ----------------
def fit_floor_plane(points, normal_target=(0, 1, 0)):
    """在点云中 RANSAC 拟合最接近水平的地板平面，返回 (normal[3], d) 与内点索引。
    纯 numpy 实现（不依赖 pyRANSAC-3D），法向朝上（y=up）。"""
    rng = np.random.default_rng(0)
    best = None
    thr = 0.05
    pcl = points.astype(np.float64)
    n = len(pcl)
    for _ in range(300):
        i = rng.choice(n, 3, replace=False)
        a, b, c = pcl[i]
        v1 = b - a
        v2 = c - a
        if np.abs(np.cross(v1, v2)).max() < 1e-9:
            continue
        nrm = np.cross(v1, v2)
        nrm = nrm / (np.linalg.norm(nrm) + 1e-9)
        # 选法向朝 y 向上（让向上为 +y）
        if nrm[1] < 0:
            nrm = -nrm
        # 只接受接近水平的平面
        if nrm[1] < 0.7:
            continue
        dd = -np.dot(nrm, a)
        dist = np.abs(np.dot(pcl, nrm) + dd)
        inl = np.where(dist < thr)[0]
        if len(inl) > 200 and (best is None or len(inl) > best[0]):
            best = (len(inl), nrm, dd, inl)
    if best is None:
        print("[img2scene] 未找到水平地板平面，退回最小二乘水平面")
        return manual_floor(points)
    _, nrm, dd, inl = best
    return nrm, float(dd), inl


def manual_floor(points):
    """兜底：把 y 均值作为地板高度，法向朝上。"""
    return (np.array([0.0, 1.0, 0.0]), float(np.median(points[:, 1])))


# ---------------- 4. 程序化墙体 ----------------
def build_walls_from_floor(floor_normal, floor_d, points, room, L=10.0, W=6.0):
    """在已知地板的包围盒上程序化生成四面墙 + 地板。room: 'long'|'square'。"""
    # 地板投影（x, z 平面）
    proj = points[(points - floor_normal * floor_d)[:, 1] < 0.5]  # 近似地板带
    xz = proj[:, [0, 2]]
    cx, cz = xz.mean(axis=0)
    if room == "square":
        L = W = max(L, W)
    hw = L / 2.0
    hh = W / 2.0
    corners = [(cx - hw, cz - hh), (cx + hw, cz - hh), (cx + hw, cz + hh), (cx - hw, cz + hh)]
    wall_h = 2.5
    # 墙（前后左右四面板，面向内）
    quads = []
    desc = []
    x0, z0 = corners[0]
    x1, z1 = corners[1]
    x2, z2 = corners[2]
    x3, z3 = corners[3]
    # 南墙（z = z0）
    quads.append([(x0, 0, z0), (x1, 0, z0), (x1, wall_h, z0), (x0, wall_h, z0)])
    desc.append("south")
    # 北墙（z = z2）
    quads.append([(x2, 0, z2), (x3, 0, z2), (x3, wall_h, z2), (x2, wall_h, z2)])
    desc.append("north")
    # 西墙（x = x0）
    quads.append([(x3, 0, z3), (x0, 0, z0), (x0, wall_h, z0), (x3, wall_h, z3)])
    desc.append("west")
    # 东墙（x = x1）
    quads.append([(x1, 0, z1), (x2, 0, z2), (x2, wall_h, z2), (x1, wall_h, z1)])
    desc.append("east")
    return quads, desc, (cx, cz), floor_d


# ---------------- 4.5 家具高度图（不分割、必保留物体） ----------------
def furniture_heightmap(points, floor_normal, floor_d, room_center, room_l, room_w,
                        min_h=0.18, cell=0.6, max_h=2.4, h_tol=0.4):
    """把"墙以上/地板以上"的家具点体素化成落地柱块（高度图 slab）。
    不做物体分割：相邻/叠放家具连体也按形状保留（凡高于地板就进屋白模的家具几何）。
    这是"分割不了就不分割，保留物体"的直接实现——白模里永远有家具，不会因聚类失败丢空。
    输出同旧 segment_objects 的 schema：{id, bbox, centerFloor, sizeMeters, heightAboveFloor}。
    floor 平面：n·x + d = 0，点上方有向高度 h = n·x + d（地面=0）。"""
    cx, cz = room_center
    hw, hh = room_l / 2, room_w / 2
    h = points @ floor_normal + floor_d
    # 收缩房间边界剔除嵌墙点；取明显高于地面且未及墙顶的点
    in_room = (np.abs(points[:, 0] - cx) < hw - 0.3) & (np.abs(points[:, 2] - cz) < hh - 0.3)
    mask = in_room & (h > min_h) & (h <= max_h)
    pts = points[mask]
    hs = h[mask]
    if len(pts) < 10:
        return []
    origin_x = cx - hw
    origin_z = cz - hh
    kx = np.floor((pts[:, 0] - origin_x) / cell).astype(np.int64)
    kz = np.floor((pts[:, 2] - origin_z) / cell).astype(np.int64)
    order = np.lexsort((kx, kz))
    kxs = kx[order]
    kzs = kz[order]
    hcol = hs[order]
    # 每格 p90 高度
    grid = {}
    i, n = 0, len(kxs)
    while i < n:
        j = i
        while j < n and kxs[j] == kxs[i] and kzs[j] == kzs[i]:
            j += 1
        gh = float(np.percentile(hcol[i:j], 90))
        if gh >= min_h:
            grid[(int(kzs[i]), int(kxs[i]))] = gh
        i = j
    if not grid:
        return []
    # 行内把连续格、高度接近的并成一块（桌面/整排柜子 → 一条 slab，减少块数还更干净）
    rows = {}
    for (kz, kx) in grid:
        rows.setdefault(kz, []).append((kx, grid[(kz, kx)]))
    slabs = []
    for kz, items in rows.items():
        items.sort()
        run_kx = []
        run_h = []

        def flush():
            if not run_kx:
                return
            x0 = origin_x + (min(run_kx) - 0.5) * cell
            x1 = origin_x + (max(run_kx) + 0.5) * cell
            zc = origin_z + (kz + 0.5) * cell
            hh2 = float(np.mean(run_h))
            slabs.append({
                "id": len(slabs),
                "bbox": [[float(round(x0, 3)), 0.0, float(round(zc - cell / 2, 3))],
                         [float(round(x1, 3)), float(round(hh2, 3)), float(round(zc + cell / 2, 3))]],
                "centerFloor": [float(round((x0 + x1) / 2, 3)), float(round(zc, 3))],
                "sizeMeters": [float(round(x1 - x0, 2)), float(round(hh2, 2)), float(round(cell, 2))],
                "heightAboveFloor": float(round(hh2, 2)),
            })

        for kx, gh in items:
            if run_kx and kx == run_kx[-1] + 1 and abs(gh - float(np.mean(run_h))) < h_tol:
                run_kx.append(kx)
                run_h.append(gh)
            else:
                flush()
                run_kx = [kx]
                run_h = [gh]
        flush()
    return slabs


def objects_to_walls(objs):
    """把物体包围盒转为独立 cuboid（每物体 1 个黄色 box），供导出与着色。"""
    quads_wall = []
    for o in objs:
        mn, mx = o["bbox"]
        x0, y0, z0 = mn; x1, y1, z1 = mx
        # 6 面，每面 4 点：采用与 build_walls 一致的 quad 结构（y 升序为墙高）
        q = [
            [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0)],  # -z 面
            [(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)],  # +z 面
            [(x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0)],  # -x 面
            [(x1, y0, z0), (x1, y0, z1), (x1, y1, z1), (x1, y1, z0)],  # +x 面
        ]
        quads_wall.append((o["id"], q))
    return quads_wall


def export_obj(fname, quads, floor_corners=None, mtlname=None, y_up=True, objects=None):
    """把四边形（每 quad 4 个 (x,y,z) 点）写成 OBJ。y 默认向上（Three.js标准）。
    objects: [(id, [quad, ...]), ...] 每物体一组 cuboid，group 命名为 obj_{id} 供着色。"""
    lines = []
    if mtlname:
        lines.append(f"mtllib {mtlname}")
    lines.append("o scene")
    # 收集全部顶点：地板 + 墙体 + 物体
    all_v = list(floor_corners or [])
    quad_list = []
    for quad in quads:
        quad_list.append(("wall", None, list(quad)))
        all_v += list(quad)
    for oid, oquads in (objects or []):
        for quad in oquads:
            quad_list.append(("obj", oid, list(quad)))
            all_v += list(quad)
    for v in all_v:
        lines.append(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}")
    # 地板（两三角，法向朝上）
    nfloor = len(floor_corners or [])
    if nfloor == 4:
        lines.append("g floor")
        lines.append("f 1 2 3")
        lines.append("f 1 3 4")
    # 墙体 + 物体
    for qi, (kind, oid, quad) in enumerate(quad_list):
        gname = f"wall_{qi}" if kind == "wall" else f"obj_{oid}"
        lines.append(f"g {gname}")
        base = nfloor + qi * 4 + 1
        lines.append(f"f {base} {base+1} {base+2}")
        lines.append(f"f {base} {base+2} {base+3}")
    with open(fname, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return fname


# ---------------- 主流程 ----------------
def run(args):
    import cv2
    img = cv2.imread(args.image)
    if img is None:
        print(f"[img2scene] 读图失败: {args.image}")
        return 1
    H, W = img.shape[:2]
    print(f"[img2scene] 图片 {W}x{H}")

    backend = DepthBackend(args.depth, args.weights)
    depth = backend.predict(img)
    if depth is None:
        print("[img2scene] 无深度模型，使用程序化几何基线（深度=沿图像高度递减的透视近似）")
        # 程序化基线：越靠上越远，直线近似；适合正视/俯视
        ys = np.linspace(1.0, 0.15, H)[:, None]
        depth = np.tile(ys, (1, W)).astype(np.float32)

    pts, dmap = unproject(img, depth, fov_deg=args.fov)

    normal, floor_d, mask = fit_floor_plane(pts)
    print(f"[img2scene] 地板平面: n={normal.round(3)}, d={floor_d:.3f}")

    quads, desc, center, fd = build_walls_from_floor(
        normal, floor_d, pts, args.room, args.room_l, args.room_w
    )
    print(f"[img2scene] 墙体: {desc}")
    print(f"[img2scene] 房间中心: ({center[0]:.2f}, {center[1]:.2f}) 地板高 d={fd:.3f}")

    # 家具：不走"必须分割成独立物体"的尝试——分割得了就分，分不了也把高于地板的家具按
    # 高度图 slab 原样保留进白模（不因聚类失败丢空）。
    objs = furniture_heightmap(pts, normal, fd, center, args.room_l, args.room_w)
    object_walls = objects_to_walls(objs)
    print(f"[img2scene] 家具高度图 slab×{len(objs)}: "
          + (", ".join(f"#{o['id']}@{o['centerFloor']} {o['sizeMeters']}m" for o in objs[:8]) or "无"))

    os.makedirs(os.path.dirname(args.out) if os.path.dirname(args.out) else ".", exist_ok=True)
    # 地板四角（供导出，y=0 与墙底一致，代表站立平面）
    hw, hh = args.room_l / 2, args.room_w / 2
    floor_c = [(center[0]-hw, 0.0, center[1]-hh), (center[0]+hw, 0.0, center[1]-hh),
               (center[0]+hw, 0.0, center[1]+hh), (center[0]-hw, 0.0, center[1]+hh)]

    full = f"{args.out}.obj"
    export_obj(full, quads, floor_corners=floor_c, mtlname=os.path.basename(f"{args.out}.mtl"),
               objects=object_walls)
    # 仅地板（人物站立平面）
    export_obj(f"{args.out}_floor.obj", [], floor_corners=floor_c)
    # 深度图
    d8 = (dmap / (dmap.max() + 1e-8) * 255).astype("uint8")
    cv2.imwrite(f"{args.out}_depth.png", d8)

    report = {
        "image": args.image, "width": W, "height": H,
        "depthBackend": backend.mode,
        "floor": {"normal": [float(x) for x in normal.round(3).tolist()], "d": round(float(fd), 3)},
        "room": {"center": [round(float(center[0]), 3), round(float(center[1]), 3)],
                 "sizeMeters": [float(args.room_l), float(args.room_w)], "wallH": 2.5},
        "camera": {"fovDeg": args.fov, "yUp": True},
        "objects": objs,
        "export": {"obj": full, "floor": f"{args.out}_floor.obj", "depth": f"{args.out}_depth.png"},
    }
    with open(f"{args.out}_report.json", "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(f"[img2scene] 输出 → {full}, _floor.obj, _report.json, _depth.png")
    return 0


def main():
    ap = argparse.ArgumentParser(description="环境图→3D房间白模")
    ap.add_argument("image", help="输入图片路径")
    ap.add_argument("--out", default="W:/data/generated/img2scene/scene", help="输出前缀")
    ap.add_argument("--depth", choices=["da-v2", "none"], default="none", help="深度后端")
    ap.add_argument("--weights", default=None, help="DA V2 checkpoint 路径")
    ap.add_argument("--room", choices=["long", "square"], default="long")
    ap.add_argument("--room-l", type=float, default=10.0)
    ap.add_argument("--room-w", type=float, default=6.0)
    ap.add_argument("--fov", type=float, default=60.0)
    args = ap.parse_args()
    sys.exit(run(args))


if __name__ == "__main__":
    main()