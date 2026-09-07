import urllib.request, json, time, os, glob

BASE = "http://127.0.0.1:8288"
N = 8
wf = {}
# LoadImage nodes 1..N
for i in range(1, N + 1):
    wf[str(i)] = {"class_type": "LoadImage", "inputs": {"image": f"vggt_room/frame_{i:02d}.jpg"}}
# VGGT node 10
inputs = {"device": "cuda"}
for i in range(1, N + 1):
    inputs[f"image_{i}"] = [str(i), 0]
inputs.update({
    "depth_conf_threshold": 50.0,
    "gaussian_scale_multiplier": 0.2,
    "preprocess_mode": "crop",
    "mask_black_bg": False,
    "mask_white_bg": False,
    "mask_sky": False,
    "boundary_threshold": 0,
    "max_depth": -1.0,
    "upsample_depth": True,
})
wf["10"] = {"class_type": "VGGT_Model_Inference", "inputs": inputs}

req = urllib.request.Request(BASE + "/prompt", data=json.dumps({"prompt": wf}).encode(),
                             headers={"Content-Type": "application/json"})
pid = json.loads(urllib.request.urlopen(req, timeout=30).read())["prompt_id"]
print("prompt_id =", pid, flush=True)

for i in range(360):
    time.sleep(5)
    try:
        h = json.loads(urllib.request.urlopen(BASE + "/history/" + pid, timeout=15).read())
    except Exception:
        continue
    if pid in h:
        st = h[pid].get("status", {})
        print("status_str =", st.get("status_str"), "completed =", st.get("completed"), flush=True)
        if st.get("status_str") == "error":
            print("ERROR =", json.dumps(st, indent=1)[:1500], flush=True)
        break
print("DONE", flush=True)