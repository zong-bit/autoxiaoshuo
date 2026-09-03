# walkthrough 方向验证：首/中/尾帧 vs 原图结构相关 + 亮度结构
import math
from PIL import Image

def corr(x, y):
    xs = [v / 255 for v in x]
    ys = [v / 255 for v in y]
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    sx = math.sqrt(sum((v - mx) ** 2 for v in xs))
    sy = math.sqrt(sum((v - my) ** 2 for v in ys))
    return sum((p - mx) * (q - my) for p, q in zip(xs, ys)) / (sx * sy)

o = Image.open(r"W:\data\uploads\852012e6-20f0-42b1-9d83-d4847a6acbe3.png").convert("L").resize((24, 14))
po = list(o.getdata())
import glob
files = sorted(glob.glob(r"W:\data\uploads\wmwalk\check_*.jpg"))
print(f"{len(files)} 检查帧（1=0s起 2=2s 3=4s 4=6s尾）")
for f in files:
    im = Image.open(f).convert("L").resize((24, 14))
    print(f"  {f.split(chr(92))[-1]}: vs原图 {corr(po, list(im.getdata())):.3f}")
