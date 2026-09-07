# VGGT 单图 3D 重建：单张室内图 → 彩色3D点云(PLY) + 浏览器查看
# 用法: python vggt-single.py <input_image> <out_prefix> [conf_thres=2.0]
import os
import sys
import glob
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HOME", "E:\\hf_cache")
import numpy as np
import torch
import torch.nn.functional as F

IMG = sys.argv[1]
PREFIX = sys.argv[2]
CONF_THRES = float(sys.argv[3]) if len(sys.argv) > 3 else 2.0

from vggt.models.vggt import VGGT
from vggt.utils.load_fn import load_and_preprocess_images_square
from vggt.utils.pose_enc import pose_encoding_to_extri_intri
from vggt.utils.geometry import unproject_depth_map_to_point_map


def run_vggt(model, images, dtype, resolution=518):
    images = F.interpolate(images, size=(resolution, resolution), mode="bilinear", align_corners=False)
    image_list = []
    with torch.no_grad():
        with torch.amp.autocast("cuda", dtype=dtype):
            image_list.append(images[None])
            aggregated_tokens_list, ps_idx = model.aggregator(image_list[-1])
        with torch.no_grad():
            with torch.amp.autocast("cuda", dtype=dtype):
                pose_enc = model.camera_head(aggregated_tokens_list)[-1]
                extrinsic, intrinsic = pose_encoding_to_extri_intri(pose_enc, images.shape[-2:])
        with torch.no_grad():
            with torch.amp.autocast("cuda", dtype=dtype):
                depth_map, depth_conf = model.depth_head(aggregated_tokens_list, image_list[-1], ps_idx)
    extrinsic = extrinsic.squeeze(0).cpu().numpy()
    intrinsic = intrinsic.squeeze(0).cpu().numpy()
    depth_map = depth_map.squeeze(0).cpu().numpy()
    depth_conf = depth_conf.squeeze(0).cpu().numpy()
    return extrinsic, intrinsic, depth_map, depth_conf


def write_ply_rgb(path, pts, rgb):
    n = len(pts)
    with open(path, "wb") as f:
        f.write(b"ply\nformat binary_little_endian 1.0\nelement vertex %d\n" % n)
        f.write(b"property float x\nproperty float y\nproperty float z\n")
        f.write(b"property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n")
        dt = np.zeros(n, dtype=[("x", "<f4"), ("y", "<f4"), ("z", "<f4"),
                                ("red", "u1"), ("green", "u1"), ("blue", "u1")])
        dt["x"], dt["y"], dt["z"] = pts[:, 0], pts[:, 1], pts[:, 2]
        dt["red"], dt["green"], dt["blue"] = rgb[:, 0], rgb[:, 1], rgb[:, 2]
        f.write(dt.tobytes())


def write_viewer(out_html, ply_name, stats_lines):
    html = f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>{ply_name} · VGGT单图3D</title>
<style>html,body{{margin:0;height:100%;overflow:hidden;background:#101216;font-family:system-ui,"Microsoft YaHei",sans-serif;}}
canvas{{display:block}}#p{{position:fixed;top:12px;left:12px;z-index:9;background:rgba(16,18,22,.85);border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:10px 13px;color:#cfd6e0;font-size:12px;max-width:330px;line-height:1.6}}
#p b{{color:#fff}}#p .sub{{color:#87909f}}button{{cursor:pointer;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.06);color:#c2cad6;padding:5px 10px;border-radius:7px;font-size:12px;margin:2px}}button:hover{{background:rgba(255,255,255,.15)}}
</style><script type="importmap">{{"imports":{{"three":"https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/"}}}}</script></head>
<body><div id="p"><b>VGGT 单图 → 3D 点云</b><br><span class="sub">{stats_lines}</span><br>
<button id="r">归位</button><button id="f">正视</button><button id="t">顶视</button>
<div style="display:flex;align-items:center;gap:8px;margin-top:6px">点大小<input id="s" type="range" min="0.001" max="0.02" step="0.0005" value="0.004" style="flex:1"></div>
</div>
<script type="module">
import * as THREE from "three";
import {{OrbitControls}} from "three/addons/controls/OrbitControls.js";
import {{PLYLoader}} from "three/addons/loaders/PLYLoader.js";
const R=new THREE.WebGLRenderer({{antialias:true}});R.setSize(innerWidth,innerHeight);R.setPixelRatio(2);R.setClearColor(0x101216,1);document.body.appendChild(R.domElement);
const S=new THREE.Scene();const C=new THREE.PerspectiveCamera(50,innerWidth/innerHeight,1e-3,500);
const O=new THREE.OrbitControls(C,R.domElement);O.target=new THREE.Vector3(0,0,0);O.enableDamping=true;
function sqTex(){{const c=document.createElement("canvas");c.width=c.height=64;const g=c.getContext("2d");const gr=g.createRadialGradient(32,32,0,32,32,32);gr.addColorStop(0,"rgba(255,255,255,1)");gr.addColorStop(.6,"rgba(255,255,255,.6)");gr.addColorStop(1,"rgba(255,255,255,0)");g.fillStyle=gr;g.fillRect(0,0,64,64);const t=new THREE.CanvasTexture(c);return t;}}
let P=null,BC=null;
new THREE.PLYLoader().load("{ply_name}",g=>{{
  P=new THREE.Points(g,new THREE.PointsMaterial({{map:sqTex(),size:0.004,vertexColors:true,sizeAttenuation:true,transparent:true,depthWrite:false}}));
  S.add(P);
  const b=new THREE.Box3().setFromObject(P);const c=b.getCenter(new THREE.Vector3()),s=b.getSize(new THREE.Vector3());BC=c;
  const d=(Math.max(s.x,s.y,s.z)/2/Math.tan(C.fov*Math.PI/360))*1.6;
  C.position.set(c.x+d*.6,c.y+d*.5,c.z+d);C.up.set(0,1,0);O.target.copy(c);O.update();
}});
document.getElementById("s").oninput=e=>{{if(P){{P.material.size=parseFloat(e.target.value);}}}};
document.getElementById("r").onclick=()=>{{C.up.set(0,1,0);C.position.set(BC.x+1,BC.y+.5,BC.z+1);O.target.copy(BC);O.update();}};
document.getElementById("f").onclick=()=>{{C.up.set(0,1,0);C.position.set(BC.x+1.2,BC.y+.2,BC.z);O.target.copy(BC);O.update();}};
document.getElementById("t").onclick=()=>{{C.position.set(BC.x,BC.y+2,BC.z+.001);C.up.set(0,0,-1);O.target.copy(BC);O.update();}};
(function a(){{requestAnimationFrame(a);O.update();R.render(S,C);}})();
</script></body></html>"""
    with open(out_html, "w", encoding="utf-8") as f:
        f.write(html)


def main():
    dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"device={device} dtype={dtype}")
    model = VGGT()
    from huggingface_hub import hf_hub_download
    print("从 hf-mirror 缓存加载 VGGT-1B 权重 ...")
    ckpt = hf_hub_download(repo_id="facebook/VGGT-1B", filename="model.pt")
    state = torch.load(ckpt, map_location="cpu")
    if "model" in state:
        state = state["model"]
    model.load_state_dict(state)
    model.eval().to(device)
    print("模型就绪:", ckpt)

    images, original_coords = load_and_preprocess_images_square([IMG], 1024)
    images = images.to(device)
    extri, intri, depth, dconf = run_vggt(model, images, dtype, 518)
    print(f"depth {depth.shape} conf range {dconf.min():.2f}~{dconf.max():.2f}")

    pts = unproject_depth_map_to_point_map(depth, extri, intri)  # (H,W,3)
    res = 518
    rgb = F.interpolate(images, size=(res, res), mode="bilinear", align_corners=False)
    rgb = (rgb.cpu().numpy() * 255).astype(np.uint8)[0].transpose(1, 2, 0)  # (H,W,3)

    mask = dconf >= CONF_THRES
    pts_f = pts[mask]
    rgb_f = rgb[mask]
    print(f"置信度过滤后 {len(pts_f):,} 点 / 总 {mask.size:,}")

    # 重力对齐: 用 align-hq 式墙体推断地板(简化: 从点云估 up 并平移到地板≈0)
    pts3 = pts_f.astype(np.float64)
    y0 = np.percentile(pts3[:, 1], 5)
    pts_al = pts3.copy(); pts_al[:, 1] -= y0
    print(f"对齐后 y: {pts_al[:,1].min():.3f}~{pts_al[:,1].max():.3f}")

    out_ply = PREFIX + ".ply"
    out_html = PREFIX + "_viewer.html"
    write_ply_rgb(out_ply, pts_al.astype(np.float32), rgb_f)
    stats = (f"{len(pts_f):,} 点 颜色来自原图像素 · 地板归零"
             f"<br>尺寸 x:{pts_al[:,0].min():.2f}~{pts_al[:,0].max():.2f} "
             f"y:{pts_al[:,1].min():.2f}~{pts_al[:,1].max():.2f} "
             f"z:{pts_al[:,2].min():.2f}~{pts_al[:,2].max():.2f}")
    write_viewer(out_html, os.path.basename(out_ply), stats)
    print("完成 ->", out_ply)


if __name__ == "__main__":
    with torch.no_grad():
        main()