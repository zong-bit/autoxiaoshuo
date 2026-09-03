"""自动裁剪场景图: 调用接地服务(/segment)定位门洞 -> 切分内间图/外间图.

用法: python crop-scene-auto.py <场景图> [--prompt doorway] [--out-dir W:\\data\\uploads\\worldmirror_scene]
返回: split_inner_auto.png(内间) + split_outer_auto.png(外间) + door_auto_annotated.png
"""
import argparse
import json
import os
import urllib.request

from PIL import Image, ImageDraw

SERVICE = "http://127.0.0.1:8189"


def segment(image_path, prompt):
    body = json.dumps({"image": image_path, "prompt": prompt}).encode("utf-8")
    req = urllib.request.Request(
        SERVICE + "/segment", data=body, headers={"Content-Type": "application/json; charset=utf-8"}
    )
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("--prompt", default="doorway")
    ap.add_argument("--out-dir", default=r"W:\data\uploads\worldmirror_scene")
    ap.add_argument("--pad-left", type=float, default=0.15, help="内间图门左侧留白(门宽比例)")
    ap.add_argument("--pad-right", type=float, default=0.15)
    ap.add_argument("--bottom-extra", type=float, default=0.06, help="门底下方多留(图高比例)")
    args = ap.parse_args()

    r = segment(args.image, args.prompt)
    if "error" in r and not r.get("mask_bbox"):
        print("定位失败:", r)
        return
    x1, y1, x2, y2 = r["mask_bbox"]
    W, H = r["image_size"]
    door_w, door_h = x2 - x1, y2 - y1
    print(f"门洞掩码框: [{x1}, {y1}, {x2}, {y2}]  尺寸 {door_w}x{door_h}  (图 {W}x{H})")

    im = Image.open(args.image).convert("RGB")

    # 内间图: 门框区域 + 上下左右留边, 门居中偏下
    ix1 = max(0, int(x1 - door_w * args.pad_left))
    ix2 = min(W, int(x2 + door_w * args.pad_right))
    iy1 = max(0, int(y1 - door_h * 0.08))
    iy2 = min(H, int(y2 + H * args.bottom_extra))
    inner = im.crop((ix1, iy1, ix2, iy2))
    ip = os.path.join(args.out_dir, "split_inner_auto.png")
    inner.save(ip)
    print(f"内间图: ({ix1},{iy1})-({ix2},{iy2}) 尺寸{inner.size} -> {ip}")
    print(f"  门在内间图内: x {(x1-ix1)/inner.size[0]:.0%}-{(x2-ix1)/inner.size[0]:.0%}, "
          f"y {(y1-iy1)/inner.size[1]:.0%}-{(y2-iy1)/inner.size[1]:.0%}")

    # 外间图: 门右缘到画面右端, 全高
    ox1 = int(x2)
    outer = im.crop((ox1, 0, W, H))
    op = os.path.join(args.out_dir, "split_outer_auto.png")
    outer.save(op)
    print(f"外间图: ({ox1},0)-({W},{H}) 尺寸{outer.size} -> {op}")
    print(f"  拼接缝 = 门洞右缘 x={ox1} ({ox1/W:.0%})")

    # 标注确认图
    dr = ImageDraw.Draw(im)
    dr.rectangle([x1, y1, x2, y2], outline=(80, 255, 120), width=4)
    dr.rectangle([ix1, iy1, ix2, iy2], outline=(90, 170, 255), width=3)
    dr.rectangle([ox1, 0, W, H], outline=(255, 200, 60), width=3)
    ap2 = os.path.join(args.out_dir, "door_auto_annotated.png")
    im.save(ap2)
    print(f"标注图 -> {ap2}  (绿=门洞掩码框, 蓝=内间裁剪, 黄=外间裁剪)")


if __name__ == "__main__":
    main()
