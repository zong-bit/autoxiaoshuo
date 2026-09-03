r"""不对称方形补边: 把门洞从画面左侧(13-36%)推到中部(32-44%, 对齐v4成功输入的门洞位置).
v4扩图版门洞在画面30-42%且成功开洞; osq在13-36%被封死. 左补450px右补50px+上下补齐方形."""
import numpy as np
from PIL import Image

OUT = r"W:\data\uploads\worldmirror_scene"
LEFT, RIGHT = 450, 50

matte = np.asarray(Image.open(OUT + r"\poly_outer_matte.png"))  # RGBA, 1536x856
h, w = matte.shape[:2]
W2 = w + LEFT + RIGHT                                    # 2036
a = np.pad(matte, ((0, 0), (LEFT, RIGHT), (0, 0)), mode="edge")
ph = W2 - h
top, bot = ph // 2, ph - ph // 2
a = np.pad(a, ((top, bot), (0, 0), (0, 0)), mode="edge")
Image.fromarray(a).save(OUT + r"\poly_outer_matte_csq.png")
x0, x1 = 201 + LEFT, 548 + LEFT
print(f"poly_outer_matte_csq.png {a.shape[1]}x{a.shape[0]} 门洞x∈[{x0},{x1}] = {x0/W2:.0%}-{x1/W2:.0%}")
print(f"  黑洞仍在: {(a[:, :, 3] < 128).sum()} 像素 alpha<128")
