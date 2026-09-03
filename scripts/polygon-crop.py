"""多边形抠像(门洞开口): SAM 负点掩码(开口背景) + 填洞(恢复内间家具) + 减除跨界家具.

原理: SAM 分割"doorway"(box+卷帘板负点)得到开口背景(雾气/墙面, 床等亮物体呈洞),
  fill holes 恢复内间物体 -> 完整开口; 再减除跨入开口的门前家具; 多边形输出.

实测演进:
  - 纯box SAM掩码对开口覆盖0%(分的是卷帘板实体)
  - 暗区Otsu: 开口内不暗(与地面同亮度), 失败
  - 梯度边缘: 手工边界处无梯度峰, 失败
  - SAM负点掩码覆盖57% + fill holes -> 完整开口 ✓

用法:
  python polygon-crop.py <场景图> [--prompt doorway]
输出: poly_crop_rgba.png / poly_crop_tight.png / poly_crop.json / poly_crop_overlay.png
"""
import argparse
import json
import os
import urllib.request

import cv2
import numpy as np
from PIL import Image, ImageDraw

SERVICE = "http://127.0.0.1:8189"
FURNITURE = {"desk", "table", "chair", "bed", "couch", "bench", "workbench", "cabinet", "shelf"}


def post(path, payload, timeout=300):
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(SERVICE + path, data=body,
                                 headers={"Content-Type": "application/json; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def fill_holes(mask):
    """填充掩码内部洞(床等内间亮物体)."""
    m8 = (mask.astype("uint8")) * 255
    ff = m8.copy()
    h, w = m8.shape
    pad = np.zeros((h + 2, w + 2), "uint8")
    cv2.floodFill(ff, pad, (0, 0), 255)
    m8[ff == 0] = 255
    return m8 > 0


def biggest_blob(mask):
    num, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype("uint8"))
    if num <= 2:
        return mask
    big = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    return labels == big


def mask_polygon(mask, eps=0.004):
    cnts, _ = cv2.findContours((mask * 255).astype("uint8"), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        return None
    cnt = max(cnts, key=cv2.contourArea)
    poly = cv2.approxPolyDP(cnt, eps * cv2.arcLength(cnt, True), True)
    return [[int(p[0][0]), int(p[0][1])] for p in poly]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("--prompt", default="doorway")
    ap.add_argument("--out-dir", default=r"W:\data\uploads\worldmirror_scene")
    ap.add_argument("--prefix", default="poly_crop")
    ap.add_argument("--eps", type=float, default=0.004)
    args = ap.parse_args()

    im = Image.open(args.image).convert("RGB")
    W, H = im.size

    # ---- 1. 种子框 + 卷帘板负点分割 ----
    g = post("/ground", {"image": args.image, "prompt": args.prompt})
    if not g.get("boxes"):
        print("定位失败:", g)
        return
    seed = [float(v) for v in max(g["boxes"], key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))]
    sh_pt = [(seed[0] + seed[2]) / 2, seed[1] + (seed[3] - seed[1]) * 0.15]
    print(f"种子框: {[round(v) for v in seed]}  卷帘板负点: ({sh_pt[0]:.0f},{sh_pt[1]:.0f})")
    r = post("/segment", {"image": args.image, "prompt": args.prompt, "negative_points": [sh_pt]})
    if not r.get("mask"):
        print("分割失败:", r.get("error"))
        return
    m = np.asarray(Image.open(r["mask"]).convert("L")) > 128
    print(f"SAM负点掩码: bbox {r['mask_bbox']} 覆盖 {r['mask_coverage_pct']}%")

    # ---- 2. 填洞(恢复床等内间物体) + 最大连通块 ----
    m = fill_holes(m)
    m = biggest_blob(m)
    print(f"填洞后: 覆盖 {m.mean()*100:.1f}%")

    # ---- 3. 家具处理: 门内家具并集(补缺口), 跨界家具减除 ----
    # 判据: 家具框与种子框(门结构)交集/家具面积 > 0.5 => 透过门看到的内间家具
    det = post("/detect", {"image": args.image})
    for box, label in zip(det["boxes"], det["labels"]):
        if label.lower() not in FURNITURE:
            continue
        x0, y0 = int(max(0, box[0])), int(max(0, box[1]))
        x1, y1 = int(min(W, box[2])), int(min(H, box[3]))
        if x1 <= x0 or y1 <= y0:
            continue
        ix = max(0, min(x1, int(seed[2])) - max(x0, int(seed[0])))
        iy = max(0, min(y1, int(seed[3])) - max(y0, int(seed[1])))
        in_frac = ix * iy / max(1, (x1 - x0) * (y1 - y0))
        rf = post("/segment", {"image": args.image, "box": box, "prompt": "box"})
        if not rf.get("mask"):
            continue
        mf = np.asarray(Image.open(rf["mask"]).convert("L")) > 128
        if mf.sum() > 100:
            mf = fill_holes(mf)  # 床垫等亮部在物体掩码中呈洞
        if in_frac > 0.5 and mf.sum() > 500:
            # 家具大部分在门结构内 => 透过门看到的内间物体, 并入(补掩码缺口)
            m = m | mf
            print(f"门内家具 {label} {[x0, y0, x1, y1]} 门内占比{in_frac:.0%} -> 并入")
        elif in_frac > 0.05:
            # 家具横跨门口 => 门前家具侵入视野, 减除
            mf_d = cv2.dilate(mf.astype("uint8"), np.ones((5, 5), "uint8")) > 0
            m = m & ~mf_d
            print(f"跨界家具 {label} {[x0, y0, x1, y1]} 门内占比{in_frac:.0%} -> 减除")
    m = biggest_blob(m)
    m = fill_holes(m)  # 家具间缝隙成内部洞, 填充成完整开口
    m = biggest_blob(m)

    # ---- 4. 输出 ----
    cov = m.mean() * 100
    ys, xs = np.where(m)
    x1o, y1o, x2o, y2o = xs.min(), ys.min(), xs.max(), ys.max()
    print(f"最终掩码: bbox [{x1o},{y1o},{x2o},{y2o}] 覆盖 {cov:.1f}%")

    m8 = (m.astype("uint8")) * 255
    m8 = cv2.GaussianBlur(m8, (5, 5), 0)
    os.makedirs(args.out_dir, exist_ok=True)
    rgba_path = os.path.join(args.out_dir, f"{args.prefix}_rgba.png")
    Image.fromarray(np.dstack([np.asarray(im), m8])).save(rgba_path)

    pad = 20
    cx0, cy0 = max(0, x1o - pad), max(0, y1o - pad)
    cx1, cy1 = min(W, x2o + pad), min(H, y2o + pad)
    tight = np.dstack([np.asarray(im)[cy0:cy1, cx0:cx1], m8[cy0:cy1, cx0:cx1]])
    tight_path = os.path.join(args.out_dir, f"{args.prefix}_tight.png")
    Image.fromarray(tight).save(tight_path)

    polygon = mask_polygon(m, args.eps)
    ov = im.convert("RGBA")
    red = Image.new("RGBA", ov.size, (255, 60, 60, 110))
    base = Image.new("RGBA", ov.size, (0, 0, 0, 0))
    ov = Image.alpha_composite(ov, Image.composite(red, base, Image.fromarray((m * 255).astype("uint8"))))
    dr = ImageDraw.Draw(ov)
    dr.rectangle(seed, outline=(90, 170, 255, 255), width=3)
    dr.rectangle([x1o, y1o, x2o, y2o], outline=(80, 255, 120, 255), width=4)
    if polygon:
        dr.line(polygon + [polygon[0]], fill=(255, 230, 60, 255), width=4)
    ov_path = os.path.join(args.out_dir, f"{args.prefix}_overlay.png")
    ov.convert("RGB").save(ov_path)

    meta = {
        "image": args.image,
        "prompt": args.prompt,
        "seed_box": seed,
        "shutter_neg_point": sh_pt,
        "mask_bbox": [int(x1o), int(y1o), int(x2o), int(y2o)],
        "coverage_pct": round(cov, 1),
        "polygon": polygon,
        "image_size": [W, H],
        "outputs": {"rgba": rgba_path, "tight": tight_path, "overlay": ov_path},
    }
    json_path = os.path.join(args.out_dir, f"{args.prefix}.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)

    print(f"\n输出:\n  抠像(全图): {rgba_path}\n  抠像(紧裁): {tight_path}"
          f"\n  多边形({len(polygon) if polygon else 0}点): {json_path}\n  确认图: {ov_path}")


if __name__ == "__main__":
    main()
