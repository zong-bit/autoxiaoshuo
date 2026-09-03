import numpy as np
from PIL import Image
import cv2

im = Image.open(r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png").convert("RGB")
H, W = im.size
gray = np.asarray(im.convert("L"))
SEED = [152.8, 0.4, 587.5, 596.2]
SH_X0, SH_X1, SH_BOTTOM = 178, 556, 195
HAND = (277, 197, 584, 428)

roi_y0 = SH_BOTTOM + 3
roi_x0, roi_x1 = int(SEED[0]), int(SEED[2])
roi = gray[roi_y0:int(SEED[3]), roi_x0:roi_x1].astype(np.float32)
roi = cv2.GaussianBlur(roi, (7, 7), 0)
thr0, _ = cv2.threshold(roi.astype("uint8"), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
print(f"Otsu 基准阈值: {thr0}")

for bias in [1.0, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.6, 0.5]:
    thr = int(thr0 * bias)
    dark = roi < thr
    dark[:, : max(0, SH_X0 - roi_x0 - 6)] = False
    dark[:, SH_X1 - roi_x0 + 6:] = False
    m8 = (dark.astype("uint8")) * 255
    m8 = cv2.morphologyEx(m8, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7)))
    m8 = cv2.morphologyEx(m8, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15)))
    ff = m8.copy()
    h, w = m8.shape
    mask2 = np.zeros((h + 2, w + 2), "uint8")
    cv2.floodFill(ff, mask2, (0, 0), 255)
    m8[ff == 0] = 255
    opening = np.zeros((H, W), bool)
    opening[roi_y0:int(SEED[3]), roi_x0:roi_x1] = m8 > 0
    # 最大连通块
    num, labels, stats, _ = cv2.connectedComponentsWithStats(opening.astype("uint8"))
    if num > 2:
        big = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        opening = labels == big
    hand_cov = opening[HAND[1]:HAND[3], HAND[0]:HAND[2]].mean()
    ys = np.where(opening.any(1))[0]
    ybot = ys.max() if len(ys) else 0
    print(f"bias={bias}: 阈值{thr} 覆盖{opening.mean()*100:.1f}% 手工开口覆盖{hand_cov:.0%} 底边y={ybot} (目标428)")
