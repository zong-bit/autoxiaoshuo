r"""暗化门洞图做不对称方形补边: 把门洞推到画面中部(对齐v4成功输入的门洞位置).
左补450px右补50px+上下补齐方形, 与 csq matte 版一致的构图."""
import numpy as np
from PIL import Image

OUT = r"W:\data\uploads\worldmirror_scene"
LEFT, RIGHT = 450, 50

img = np.asarray(Image.open(OUT + r"\poly_outer_darkdoor.png").convert("RGB"))
h, w = img.shape[:2]
W2 = w + LEFT + RIGHT
a = np.pad(img, ((0, 0), (LEFT, RIGHT), (0, 0)), mode="edge")
ph = W2 - h
top, bot = ph // 2, ph - ph // 2
a = np.pad(a, ((top, bot), (0, 0), (0, 0)), mode="edge")
Image.fromarray(a).save(OUT + r"\poly_outer_darkdoor_csq.png")
x0, x1 = 201 + LEFT, 548 + LEFT
print(f"poly_outer_darkdoor_csq.png {a.shape[1]}x{a.shape[0]} 门洞x∈[{x0},{x1}] = {x0/W2:.0%}-{x1/W2:.0%}")
