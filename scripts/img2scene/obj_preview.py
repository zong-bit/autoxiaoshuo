#!/usr/bin/env python3
"""把 img2scene 输出的 OBJ 白模渲染成三视图 PNG（俯/前/右），无 3D 查看器也能看。
用法: python obj_preview.py <scene.obj> [--out preview.png] [--floor-only]
"""
import argparse, os
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d.art3d import Poly3DCollection


def load_obj(path):
    vs, faces, groups = [], [], []
    cur = "wall"
    with open(path, "r") as f:
        for ln in f:
            t = ln.split()
            if not t:
                continue
            if t[0] == "v":
                vs.append([float(t[1]), float(t[2]), float(t[3])])
            elif t[0] == "g":
                cur = t[1] if len(t) > 1 else "wall"
            elif t[0] == "f":
                nv = len(vs)
                idx = []
                for x in t[1:]:
                    i = int(x.split("/")[0]) - 1
                    if i < 0:
                        i = nv + i
                    idx.append(i)
                faces.append(idx)
                groups.append(cur)
    return np.array(vs), faces, groups


# 物体调色板：让 room 内物体用鲜艳且彼此可分的颜色
PALETTE = ["#e6194b", "#f58231", "#ffe119", "#3cb44b", "#4363d8", "#911eb4",
           "#f032e6", "#46f0f0", "#808000", "#e6beff"]


def face_color(g):
    if g.startswith("obj_"):
        return PALETTE[int(g.split("_")[1]) % len(PALETTE)]
    if g == "floor":
        return "#c7d2fe"
    return "#94a3b8"  # 墙


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("obj")
    ap.add_argument("--out", default="obj_preview.png")
    ap.add_argument("--floor-only", action="store_true")
    a = ap.parse_args()

    vs, faces, groups = load_obj(a.obj)
    fig = plt.figure(figsize=(17, 6))
    views = [
        ("俯视 (Top)  x-z", (90, -90)),
        ("正视 (Front)  x-y", (0, -90)),
        ("侧视 (Side)  z-y", (0, 0)),
    ]
    for i, (title, elev_azim) in enumerate(views, 1):
        ax = fig.add_subplot(1, 3, i, projection="3d")
        # 画所有面（墙灰/地板浅蓝/每个物体单独颜色）
        if not a.floor_only:
            for idx, g in zip(faces, groups):
                poly = vs[idx]
                c = face_color(g)
                edge = "#334155" if g == "wall" else "#222"
                if len(poly) == 4:
                    tri = [poly[[0, 1, 2]], poly[[0, 2, 3]]]
                    ax.add_collection3d(Poly3DCollection(tri, facecolor=c, alpha=0.8, edgecolor=edge, linewidth=0.8))
                else:
                    ax.plot(poly[:, 0], poly[:, 1], poly[:, 2], color=c, lw=1.2)
        # 地板点
        if vs.size:
            ax.scatter(vs[:, 0], vs[:, 1], vs[:, 2], s=2, c="#b91c1c", alpha=0.35)
        ax.view_init(elev=elev_azim[0], azim=elev_azim[1])
        ax.set_title(title)
        ax.set_xlabel("x"); ax.set_ylabel("y"); ax.set_zlabel("z")
        mx = np.abs(vs).max() if vs.size else 5
        ax.set_xlim(-mx, mx); ax.set_ylim(-mx, mx); ax.set_zlim(-mx, mx)
        ax.set_box_aspect((1, 1, 1))
    plt.tight_layout()
    plt.savefig(a.out, dpi=110)
    print(f"[obj_preview] wrote {a.out}")


if __name__ == "__main__":
    main()