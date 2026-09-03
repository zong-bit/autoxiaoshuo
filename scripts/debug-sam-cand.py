import os

os.environ["HF_HOME"] = r"D:\Comfyui-WF-2026.8.8\.cache\huggingface"
import numpy as np
import torch
from PIL import Image
from segment_anything import SamPredictor, sam_model_registry

sam = sam_model_registry["vit_h"](checkpoint=r"D:\Comfyui-WF-2026.8.8\.cache\sam\sam_vit_h_4b8939.pth").to("cuda")
pred = SamPredictor(sam)
im = Image.open(r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png").convert("RGB")
pred.set_image(np.asarray(im))

SEED = [152.8, 0.4, 587.5, 596.2]
HAND = (277, 197, 584, 428)  # 手工开口真值


def report(tag, masks, scores):
    for k, (m, s) in enumerate(zip(masks, scores)):
        ys, xs = np.where(m)
        if len(xs) == 0:
            print(f"{tag} cand{k}: score={s:.3f} 空")
            continue
        hand_cov = m[HAND[1]:HAND[3], HAND[0]:HAND[2]].mean()
        print(f"{tag} cand{k}: score={s:.3f} bbox=[{xs.min()},{ys.min()},{xs.max()},{ys.max()}] "
              f"覆盖{m.mean():.3f} 手工开口覆盖{hand_cov:.0%}")


print("=== 1. 纯box(无点) ===")
masks, scores, _ = pred.predict(box=np.array(SEED), multimask_output=True)
report("box", masks, scores)

print("\n=== 2. box+负点(370,90)卷帘板 ===")
masks, scores, _ = pred.predict(
    box=np.array(SEED),
    point_coords=np.array([[370, 298], [370, 90]]), point_labels=np.array([1, 0]),
    multimask_output=True)
report("neg90", masks, scores)

print("\n=== 3. box+负点(270,90)错开x ===")
masks, scores, _ = pred.predict(
    box=np.array(SEED),
    point_coords=np.array([[370, 298], [270, 90]]), point_labels=np.array([1, 0]),
    multimask_output=True)
report("neg270", masks, scores)

print("\n=== 4. box+正点(430,310)开口内+负点(370,90) ===")
masks, scores, _ = pred.predict(
    box=np.array(SEED),
    point_coords=np.array([[430, 310], [370, 90]]), point_labels=np.array([1, 0]),
    multimask_output=True)
report("p430n90", masks, scores)

print("\n=== 5. 下半box+正点开口中心 ===")
low = [SEED[0], 195, SEED[2], SEED[3]]
masks, scores, _ = pred.predict(
    box=np.array(low), point_coords=np.array([[430, 310]]), point_labels=np.array([1]),
    multimask_output=True)
report("lowbox", masks, scores)
