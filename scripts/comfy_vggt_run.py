import urllib.request, json, time, sys

BASE = "http://127.0.0.1:8288"
wf = {
    "1": {"class_type": "LoadImage", "inputs": {"image": "scene_door.png"}},
    "2": {"class_type": "VGGT_Model_Inference", "inputs": {
        "device": "cuda",
        "image_1": ["1", 0],
        "depth_conf_threshold": 40.0,
        "gaussian_scale_multiplier": 0.2,
        "preprocess_mode": "pad_white",
        "mask_black_bg": False,
        "mask_white_bg": False,
        "mask_sky": False,
        "boundary_threshold": 0,
        "max_depth": -1.0,
        "upsample_depth": True,
    }},
}

req = urllib.request.Request(BASE + "/prompt", data=json.dumps({"prompt": wf}).encode(),
                             headers={"Content-Type": "application/json"})
pid = json.loads(urllib.request.urlopen(req, timeout=30).read())["prompt_id"]
print("prompt_id =", pid, flush=True)

for i in range(360):
    time.sleep(5)
    try:
        h = json.loads(urllib.request.urlopen(BASE + "/history/" + pid, timeout=15).read())
    except Exception as e:
        continue
    if pid in h:
        st = h[pid].get("status", {})
        print("status_str =", st.get("status_str"), "completed =", st.get("completed"), flush=True)
        print("OUTPUTS =", json.dumps(h[pid].get("outputs", {}), indent=1)[:2000], flush=True)
        break
print("DONE", flush=True)