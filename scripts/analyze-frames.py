# H3 帧 vs 原场景：四边暗框检测（keyhole 构图＝四边都有厚暗带）+ 与原图结构相关
from PIL import Image
import math

def corr(x, y):
    xs = [v / 255 for v in x]
    ys = [v / 255 for v in y]
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    sx = math.sqrt(sum((v - mx) ** 2 for v in xs))
    sy = math.sqrt(sum((v - my) ** 2 for v in ys))
    return sum((p - mx) * (q - my) for p, q in zip(xs, ys)) / (sx * sy)

orig = Image.open(r"W:\data\uploads\852012e6-20f0-42b1-9d83-d4847a6acbe3.png").convert("L").resize((48, 27))
po = list(orig.getdata())

print("帧      vs原图相关  四边暗占比(上/下/左/右)  keyhole评分")
for f in ["2_5", "3_5", "4_5", "5_2", "5_8"]:
    im = Image.open(rf"W:\data\uploads\wmback\wmback_frame_{f}.jpg").convert("L").resize((48, 27))
    w, h = im.size
    px = list(im.getdata())
    top = [px[y * w + x] for y in range(3) for x in range(w)]
    bot = [px[(h - 3 + y) * w + x] for y in range(3) for x in range(w)]
    left = [px[y * w + x] for y in range(h) for x in range(5)]
    right = [px[y * w + x] for y in range(h) for x in range(w - 5, w)]
    dark = lambda arr: sum(1 for v in arr if v < 55) / len(arr)
    d = [dark(top), dark(bot), dark(left), dark(right)]
    sides = sum(1 for v in d if v > 0.35)
    print(f"{f}s   {corr(po, px):.3f}      {d[0]:.2f}/{d[1]:.2f}/{d[2]:.2f}/{d[3]:.2f}        {sides}/4边")
