"""Florence-2 短语定位 HTTP 服务（LLM 可操作的场景抠图定位）.

端点:
  GET  /health                -> 模型就绪状态
  POST /ground  {image, prompt}    -> 文本短语 -> 精确边界框 (CAPTION_TO_PHRASE_GROUNDING)
  POST /detect  {image}            -> 全图目标检测 (<OD>)，LLM 可先看场景里有什么
  POST /annotate {image, boxes, out, labels?} -> 把框画到图上，供人工确认

用法:
  python grounding-server.py [--port 8189] [--model microsoft/Florence-2-base-ft]
"""
import argparse
import json
import os
import sys
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8189
MODEL_ID = "microsoft/Florence-2-base-ft"
HF_HOME = r"D:\Comfyui-WF-2026.8.8\.cache\huggingface"
SAM_CKPT = r"D:\Comfyui-WF-2026.8.8\.cache\sam\sam_vit_h_4b8939.pth"

_state = {"status": "loading", "model": None, "processor": None, "error": None}
_sam = {"predictor": None, "status": "unloaded"}


def get_sam():
    """懒加载 SAM ViT-H (首次 /segment 调用时加载, ~2.5GB 显存)."""
    if _sam["predictor"] is not None:
        return _sam["predictor"]
    import torch

    from segment_anything import SamPredictor, sam_model_registry

    print("[grounding] 加载 SAM ViT-H ...", flush=True)
    sam = sam_model_registry["vit_h"](checkpoint=SAM_CKPT).to("cuda")
    predictor = SamPredictor(sam)
    _sam["predictor"] = predictor
    print("[grounding] SAM 就绪", flush=True)
    return predictor


def load_model():
    try:
        os.environ.setdefault("HF_HOME", HF_HOME)
        import torch

        try:
            # transformers>=4.52 原生 Florence2（远程自定义代码与新版 _check_and_adjust_attn_implementation 冲突）
            from transformers import Florence2ForConditionalGeneration as M
            from transformers import Florence2Processor as P
            print(f"[grounding] 加载 {MODEL_ID} (原生实现) ...", flush=True)
            processor = P.from_pretrained(MODEL_ID)
            model = M.from_pretrained(MODEL_ID, torch_dtype=torch.float16).to("cuda")
        except ImportError:
            from transformers import AutoModelForCausalLM, AutoProcessor

            print(f"[grounding] 加载 {MODEL_ID} (trust_remote_code) ...", flush=True)
            processor = AutoProcessor.from_pretrained(MODEL_ID, trust_remote_code=True)
            model = AutoModelForCausalLM.from_pretrained(
                MODEL_ID, torch_dtype=torch.float16, trust_remote_code=True
            ).to("cuda")
        model.eval()
        _state.update(model=model, processor=processor, status="ready")
        print(f"[grounding] 就绪 (torch {torch.__version__}, cuda)", flush=True)
    except Exception as e:
        _state.update(status="error", error=str(e))
        print(f"[grounding] 加载失败: {e}", file=sys.stderr, flush=True)
        raise


def load_image(src):
    """支持本地路径和 http(s) URL."""
    if src.lower().startswith(("http://", "https://")):
        with urllib.request.urlopen(src, timeout=30) as r:
            import io

            from PIL import Image

            return Image.open(io.BytesIO(r.read())).convert("RGB")
    from PIL import Image

    return Image.open(src).convert("RGB")


def run_task(image, task_prompt, text_input=None):
    import torch

    model, processor = _state["model"], _state["processor"]
    prompt = task_prompt if text_input is None else task_prompt + text_input
    inputs = processor(text=prompt, images=image, return_tensors="pt").to("cuda", torch.float16)
    with torch.no_grad():
        ids = model.generate(
            input_ids=inputs["input_ids"],
            pixel_values=inputs["pixel_values"],
            max_new_tokens=1024,
            num_beams=3,
            do_sample=False,
        )
    text = processor.batch_decode(ids, skip_special_tokens=False)[0]
    out = processor.post_process_generation(text, task=task_prompt, image_size=(image.width, image.height))
    return out.get(task_prompt) or {}


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print("[grounding] " + fmt % args, flush=True)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {k: v for k, v in _state.items() if k != "model" and k != "processor"})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if _state["status"] != "ready":
            return self._json(503, {"status": _state["status"], "error": _state["error"]})
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            if self.path == "/ground":
                if not req.get("image") or not req.get("prompt"):
                    return self._json(400, {"error": "需要 image 和 prompt"})
                image = load_image(req["image"])
                r = run_task(image, "<CAPTION_TO_PHRASE_GROUNDING>", req["prompt"])
                return self._json(200, {
                    "boxes": [[round(v, 1) for v in b] for b in r.get("bboxes", [])],
                    "labels": r.get("labels", []),
                    "image_size": [image.width, image.height],
                    "prompt": req["prompt"],
                })
            if self.path == "/detect":
                if not req.get("image"):
                    return self._json(400, {"error": "需要 image"})
                image = load_image(req["image"])
                r = run_task(image, "<OD>")
                return self._json(200, {
                    "boxes": [[round(v, 1) for v in b] for b in r.get("bboxes", [])],
                    "labels": r.get("labels", []),
                    "image_size": [image.width, image.height],
                })
            if self.path == "/segment":
                if not req.get("image") or not req.get("prompt"):
                    return self._json(400, {"error": "需要 image 和 prompt"})
                import numpy as np

                image = load_image(req["image"])
                if req.get("box"):
                    # 直接传种子框, 跳过 Florence (用于迭代调整)
                    boxes = [[float(v) for v in req["box"]]]
                else:
                    r = run_task(image, "<CAPTION_TO_PHRASE_GROUNDING>", req["prompt"])
                    boxes = r.get("bboxes", [])
                if not boxes:
                    return self._json(200, {"boxes": [], "labels": req.get("prompt", ""),
                                             "image_size": [image.width, image.height],
                                             "error": "短语未定位到目标"})
                # 取面积最大的框作为 SAM 种子
                seed = max(boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
                predictor = get_sam()
                predictor.set_image(np.asarray(image))
                neg = req.get("negative_points") or []
                pc = [[(seed[0] + seed[2]) / 2, (seed[1] + seed[3]) / 2]]
                pc += [[float(p[0]), float(p[1])] for p in neg]
                pl = [1] + [0] * len(neg)
                kw = {"box": np.array(seed), "multimask_output": True}
                if neg:
                    kw.update(point_coords=np.array(pc), point_labels=np.array(pl))
                masks, scores, _ = predictor.predict(**kw)
                k = int(np.argmax(scores))
                mask = masks[k]
                # 只保留最大连通块, 去零星噪点
                try:
                    import cv2

                    m8 = (mask.astype("uint8"))
                    num, labels, stats, _ = cv2.connectedComponentsWithStats(m8)
                    if num > 2:
                        big = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
                        mask = labels == big
                except ImportError:
                    pass
                ys, xs = np.where(mask)
                if len(xs) == 0:
                    return self._json(200, {"boxes": boxes, "labels": req.get("prompt", ""),
                                             "image_size": [image.width, image.height],
                                             "error": "SAM 掩码为空"})
                x_lo, x_hi = int(xs.min()), int(xs.max())
                y_lo, y_hi = int(ys.min()), int(ys.max())
                # 掩码 -> 多边形轮廓 (LLM 可读可编辑)
                polygon = None
                try:
                    import cv2

                    m8 = (mask.astype("uint8")) * 255
                    cnts, _ = cv2.findContours(m8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                    if cnts:
                        cnt = max(cnts, key=cv2.contourArea)
                        eps = req.get("polygon_eps", 0.005) * cv2.arcLength(cnt, True)
                        poly = cv2.approxPolyDP(cnt, eps, True)
                        polygon = [[int(p[0][0]), int(p[0][1])] for p in poly]
                except ImportError:
                    pass
                import os
                import time

                from PIL import Image

                out_dir = os.environ.get("GROUNDING_OUT", r"W:\data\uploads\grounding")
                os.makedirs(out_dir, exist_ok=True)
                ts = int(time.time())
                mask_png = os.path.join(out_dir, f"mask_{ts}.png")
                overlay_png = os.path.join(out_dir, f"overlay_{ts}.png")
                Image.fromarray((mask * 255).astype("uint8")).save(mask_png)
                ov = image.convert("RGBA")
                red = Image.new("RGBA", ov.size, (255, 60, 60, 110))
                ov = Image.alpha_composite(ov, Image.composite(red, Image.new("RGBA", ov.size, (0, 0, 0, 0)), Image.fromarray(mask)))
                from PIL import ImageDraw

                dr = ImageDraw.Draw(ov)
                dr.rectangle(seed, outline=(90, 170, 255, 255), width=3)
                dr.rectangle([x_lo, y_lo, x_hi, y_hi], outline=(80, 255, 120, 255), width=4)
                for p in neg:
                    dr.ellipse([p[0] - 8, p[1] - 8, p[0] + 8, p[1] + 8], outline=(255, 80, 80, 255), width=3)
                if polygon:
                    dr.line(polygon + [polygon[0]], fill=(255, 230, 60, 255), width=4)
                ov.convert("RGB").save(overlay_png)
                return self._json(200, {
                    "boxes": boxes,
                    "labels": req.get("prompt", ""),
                    "seed_box": [round(v, 1) for v in seed],
                    "mask_bbox": [x_lo, y_lo, x_hi, y_hi],
                    "mask_coverage_pct": round(float(mask.mean()) * 100, 1),
                    "polygon": polygon,
                    "polygon_points": len(polygon) if polygon else 0,
                    "mask": mask_png,
                    "overlay": overlay_png,
                    "image_size": [image.width, image.height],
                })
            if self.path == "/segment-ref":
                if not req.get("image") or not req.get("prompt"):
                    return self._json(400, {"error": "需要 image 和 prompt"})
                import numpy as np

                image = load_image(req["image"])
                # Florence-2 原生短语分割 (负空间概念如门洞开口比 SAM 更准)
                out = run_task(image, "<REFERRING_EXPRESSION_SEGMENTATION>", req["prompt"])
                polys = out.get("polygons") or []
                if not polys:
                    return self._json(200, {"polygons": [], "image_size": [image.width, image.height],
                                             "error": "短语未分割到目标"})
                import os
                import time

                from PIL import Image

                out_dir = os.environ.get("GROUNDING_OUT", r"W:\data\uploads\grounding")
                os.makedirs(out_dir, exist_ok=True)
                ts = int(time.time())
                # 多边形 -> 掩码
                res = {"polygons": [], "image_size": [image.width, image.height], "masks": []}
                combined = np.zeros((image.height, image.width), dtype=bool)
                for i, poly in enumerate(polys):
                    p = [(int(x), int(y)) for x, y in poly]
                    res["polygons"].append(p)
                    try:
                        import cv2

                        m8 = np.zeros((image.height, image.width), "uint8")
                        cv2.fillPoly(m8, [np.array(p)], 1)
                        m = m8 > 0
                    except ImportError:
                        from PIL import ImageDraw

                        m8 = Image.new("L", (image.width, image.height), 0)
                        ImageDraw.Draw(m8).polygon(p, fill=255)
                        m = np.asarray(m8) > 0
                    combined |= m
                    mp = os.path.join(out_dir, f"refmask_{ts}_{i}.png")
                    Image.fromarray((m * 255).astype("uint8")).save(mp)
                    res["masks"].append(mp)
                cp = os.path.join(out_dir, f"refmask_{ts}_all.png")
                Image.fromarray((combined * 255).astype("uint8")).save(cp)
                res["combined_mask"] = cp
                res["coverage_pct"] = round(float(combined.mean()) * 100, 2)
                return self._json(200, res)
            if self.path == "/annotate":
                from PIL import Image, ImageDraw

                image = load_image(req["image"])
                boxes = req.get("boxes", [])
                labels = req.get("labels") or [str(i + 1) for i in range(len(boxes))]
                dr = ImageDraw.Draw(image)
                colors = [(255, 80, 80), (80, 255, 120), (90, 160, 255), (255, 220, 60), (255, 90, 220)]
                for i, b in enumerate(boxes):
                    c = colors[i % len(colors)]
                    dr.rectangle(b, outline=c, width=max(3, image.width // 300))
                    dr.text((b[0] + 4, max(0, b[1] - 22)), labels[i], fill=c)
                out = req.get("out")
                if not out:
                    import time

                    out = os.path.join(
                        os.environ.get("GROUNDING_OUT", r"W:\data\uploads\grounding"),
                        f"annotated_{int(time.time())}.png",
                    )
                os.makedirs(os.path.dirname(out), exist_ok=True)
                image.save(out)
                return self._json(200, {"saved": out, "count": len(boxes)})
            return self._json(404, {"error": "not found"})
        except Exception as e:
            import traceback

            traceback.print_exc()
            return self._json(500, {"error": str(e)})


def main():
    global PORT, MODEL_ID
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--model", default=MODEL_ID)
    args = ap.parse_args()
    PORT, MODEL_ID = args.port, args.model
    threading.Thread(target=load_model, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[grounding] 服务监听 127.0.0.1:{PORT}  模型 {MODEL_ID}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
