from PIL import Image
import os
base = r"W:\data\uploads\worldmirror_scene"
for f in ["poly_outer_orig_sq.png", "poly_outer_darkdoor_csq.png", "poly_inner_final.png", "poly_inner_outpaint_v4.png", "poly_outer_darkdoor.png"]:
    p = os.path.join(base, f)
    if os.path.exists(p):
        im = Image.open(p)
        print(f, im.size, im.mode)
    else:
        print(f, "MISSING")
