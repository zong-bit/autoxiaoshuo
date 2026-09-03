import numpy as np
from PIL import Image

IMG = r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png"
OUT_DIR = r"W:\data\uploads\worldmirror_scene"

im = Image.open(IMG).convert("RGB")
W, H = im.size
print(f"base {W}x{H}")

# 门洞开口: x 277-584, y 197-428 (18%-38%, 23%-50%)
# 卷帘板:   x 277-584, y 77-197  (9%-23%)
DOOR_X0, DOOR_X1 = 277, 584
DOOR_Y0, DOOR_Y1 = 197, 428

# ---- 内间图: 门洞结构 + 周边墙面上下留边 (x 13%-44%, y 2%-52%) ----
# 底部只留到52%，避开左下枪械(x<15%, y>55%)和右下血迹床前景杂物
inner = im.crop((int(W * 0.13), int(H * 0.02), int(W * 0.44), int(H * 0.52)))
inner_path = OUT_DIR + r"\split_inner.png"
inner.save(inner_path)
print(f"inner: {inner.size} -> {inner_path}")
print(f"  开口在inner图内: x {(DOOR_X0 - W*0.13)/inner.size[0]:.0%}-{(DOOR_X1 - W*0.13)/inner.size[0]:.0%}, y {(DOOR_Y0 - H*0.02)/inner.size[1]:.0%}-{(DOOR_Y1 - H*0.02)/inner.size[1]:.0%}")

# ---- 外间图: 开口右边缘到画面右端, 全高 (x 38%-100%) ----
outer = im.crop((DOOR_X1, 0, W, H))
outer_path = OUT_DIR + r"\split_outer.png"
outer.save(outer_path)
print(f"outer: {outer.size} -> {outer_path}")
print(f"  拼接缝 = 外间图左边缘 = 门洞右边缘 x={DOOR_X1} ({DOOR_X1/W:.0%})")
