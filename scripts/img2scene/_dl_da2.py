import os, sys
dst = r"C:\Users\selin\.da2weights"
os.makedirs(dst, exist_ok=True)
ids = [
    "AI-ModelScope/Depth-Anything-V2",
    "Kijai/Depth-Anything-V2",
    "lyhue1991/Depth-Anything-V2",
    "damo/Depth-Anything-V2",
    "Alibaba-Intl/depth_anything_v2",
]
target = os.path.join(dst, "depth_anything_v2_small.pth")
for rid in ids:
    print(f"=== try {rid} ===", flush=True)
    try:
        from modelscope import snapshot_download
        import fnmatch
        p = snapshot_download(rid, allow_patterns=["*.pth", "**/*.pth"], local_dir=dst)
        # 找 small pth
        found = None
        for root, _, files in os.walk(dst):
            for f in files:
                if f == "depth_anything_v2_small.pth" or f.endswith("_small.pth"):
                    found = os.path.join(root, f)
                    break
            if found:
                break
        print("downloaded dir:", p, "found:", found, flush=True)
        if found:
            print("HIT:", rid, flush=True)
            sys.exit(0)
    except Exception as e:
        print(f"  fail: {type(e).__name__}: {e}", flush=True)
print("NO HIT", flush=True)