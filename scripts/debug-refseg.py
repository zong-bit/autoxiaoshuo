import os

os.environ["HF_HOME"] = r"D:\Comfyui-WF-2026.8.8\.cache\huggingface"
import torch
from PIL import Image
from transformers import AutoModelForCausalLM, AutoProcessor

mid = "microsoft/Florence-2-large-ft"
proc = AutoProcessor.from_pretrained(mid, trust_remote_code=True)
model = AutoModelForCausalLM.from_pretrained(mid, torch_dtype=torch.float16, trust_remote_code=True).to("cuda")
im = Image.open(r"D:\Comfyui-WF-2026.8.8\ComfyUI\input\wmwalk_1788187018251.png").convert("RGB")
inputs = proc(text="<REFERRING_EXPRESSION_SEGMENTATION>the open doorway", images=im, return_tensors="pt").to("cuda", torch.float16)
ids = model.generate(input_ids=inputs["input_ids"], pixel_values=inputs["pixel_values"],
                      max_new_tokens=1024, num_beams=3, do_sample=False)
text = proc.batch_decode(ids, skip_special_tokens=False)[0]
out = proc.post_process_generation(text, task="<REFERRING_EXPRESSION_SEGMENTATION>", image_size=(im.width, im.height))
res = out.get("<REFERRING_EXPRESSION_SEGMENTATION>")
print("keys:", list(res.keys()))
for k, v in res.items():
    n = len(v) if hasattr(v, "__len__") else "-"
    print(k, "类型", type(v).__name__, "长度", n)
    if isinstance(v, list) and v:
        print("  v[0]:", type(v[0]).__name__, str(v[0])[:150])
