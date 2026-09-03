# keyhole 帧挑选：暗边框+亮中心（透过门洞看前厅的构图特征）
from PIL import Image

for f in ["2_5", "3_5", "4_5", "5_2", "5_8"]:
    im = Image.open(rf"W:\data\uploads\wmback\wmback_frame_{f}.jpg").convert("L").resize((48, 27))
    w, h = im.size
    px = list(im.getdata())
    edge = [px[y * w + x] for y in range(h) for x in range(w) if x < 8 or x >= w - 8 or y < 4 or y >= h - 4]
    center = [px[y * w + x] for y in range(h) for x in range(w) if 14 <= x <= 33 and 9 <= y <= 17]
    em = sum(edge) / len(edge)
    cm = sum(center) / len(center)
    diff = cm - em
    tag = "  << keyhole 候选" if diff > 5 else ""
    print(f"帧 {f}s: 边缘均亮 {em:.0f}  中心均亮 {cm:.0f}  中心-边缘 = {diff:+.0f}{tag}")
