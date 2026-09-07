import json, time, urllib.request, sys, os

def apiget(path):
    req = urllib.request.Request(f"http://127.0.0.1:8288{path}")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode())
    except Exception as e:
        print("GET err", e); return {}

def apipost(path, payload):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(f"http://127.0.0.1:8288{path}", data=data,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        print("HTTP", e.code, e.read().decode()[:800]); sys.exit(1)

FOLDER = r"E:\ComfyUI_TRELLIS\ComfyUI\custom_nodes\ComfyUI-mast3r\input\room_pink"
MODEL = "MASt3R_ViTLarge_BaseDecoder_512_catmlpdpt_metric.pth"

wf = {
    "1": {"class_type": "Mast3rLoader", "inputs": {"model_name": MODEL, "device": "cuda"}},
    "2": {"class_type": "Mast3rRun", "inputs": {
        "model": ["1", 0],
        "device": "cuda",
        "image_folder_path": FOLDER,
        "image_size": 512,
        "scenegraph_type": "complete",
        "retrieval_model_name": "None",
        "winsize": 3, "win_cyclic": False, "refid": 0,
        "optim_level": "refine+depth",
        "lr1": 0.07, "niter1": 500,
        "lr2": 0.014, "niter2": 500,
        "min_conf_thr": 2.0, "matching_conf_thr": 0.0,
        "cam_size": 0.1, "TSDF_thresh": 0.0,
        "as_pointcloud": False,
        "mask_sky": False, "clean_depth": True,
        "transparent_cams": False, "shared_intrinsics": True,
    }},
    "3": {"class_type": "Mast3rSolidify", "inputs": {
        "glb_path": ["2", 0],
        "method": "voxel_close",
        "voxel_resolution": 280,
        "dilation": 1, "closing": 3,
        "smooth_iterations": 1,
        "keep_largest": True,
        "transfer_colors": True,
        "surface_samples": 200000,
        "poisson_depth": 9, "density_quantile": 0.02,
        "enabled": True,
    }},
}

prompt_resp = apipost("/prompt", {"prompt": wf})
print("submitted prompt:", json.dumps(prompt_resp)[:300])
pid = prompt_resp.get("prompt_id")
if not pid:
    print("NO PROMPT ID"); sys.exit(1)

# poll
while True:
    time.sleep(6)
    hist = apiget("/history/%s" % pid)
    if pid not in hist:
        print("history empty, waiting..."); continue
    h = hist[pid].get("outputs", {})
    # find string-typed glb path outputs
    last_glb = None
    for nid, node in h.items():
        s = json.dumps(node)
        if "glb" in s.lower() or ".glb" in s:
            for k, v in node.get("data", {}).items() if isinstance(node.get("data"), dict) else []:
                pass
    status = hist[pid].get("status", {})
    print("status:", status.get("status_str"), "node outputs keys:", {nid: list(o.keys()) for nid, o in h.items()} or "{}")
    if status.get("completed") or status.get("status_str") == "success":
        # dump any string outputs (glb paths)
        for nid, node in h.items():
            d = node.get("data", {})
            for k, v in d.items():
                if isinstance(v, str) and (v.endswith(".glb") or ".glb" in v):
                    print(f"NODE {nid} GLB =", v)
        break
    if not status.get("running") and status.get("status_str") == "error":
        s = hist[pid].get("status", {})
        print("ERROR:", json.dumps(s.get("messages", []))[:1500]); break