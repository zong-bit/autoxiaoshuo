import sys
import json
import numpy as np

FRONT = r"W:\data\uploads\worldmirror_scene\front_room.obj"
INNER = r"W:\data\uploads\worldmirror_scene\inner_room_v2.obj"
OUT_OBJ = r"W:\data\uploads\worldmirror_scene\combined_scene_v3.obj"
OUT_HTML = r"W:\data\uploads\worldmirror_scene\scene_viewer_v3.html"

SHUTTER = dict(wall="x+", width=3.5, height=2.5, z_center=0.9)  # 卷帘门开口参数


def load_obj(path):
    verts, faces = [], []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "v":
                verts.append([float(p[1]), float(p[2]), float(p[3])])
            elif p[0] == "f":
                idx = [int(x.split("/")[0]) - 1 for x in p[1:]]
                for i in range(1, len(idx) - 1):
                    faces.append([idx[0], idx[i], idx[i + 1]])
    return np.array(verts), faces


# ---- 1. 前厅：卷帘门墙(x+) 切开口 ----
fv, ff = load_obj(FRONT)
x_max = fv[:, 0].max()
z_lo, z_hi = SHUTTER["z_center"] - SHUTTER["width"] / 2, SHUTTER["z_center"] + SHUTTER["width"] / 2
keep = []
cut_n = 0
for fc in ff:
    c = fv[fc].mean(axis=0)
    near_wall = abs(c[0] - x_max) < 0.8
    inside = z_lo < c[2] < z_hi and c[1] < SHUTTER["height"]
    if near_wall and inside:
        cut_n += 1
    else:
        keep.append(fc)
ff = keep
print(f"[卷帘门] x+ 墙 {x_max:.1f}m 处切除 {cut_n} 面 (开口 {SHUTTER['width']}x{SHUTTER['height']}m @z={SHUTTER['z_center']})")

# ---- 2. 内间：绕Y轴+90°旋转，开口(x-) → 朝+z(门洞方向) ----
iv, if_ = load_obj(INNER)
iv = iv[:, [2, 1, 0]] * np.array([1, 1, -1])  # (x,y,z)->(z,y,-x)
print(f"[内间] 旋转+90°: x {iv[:,0].min():.1f}~{iv[:,0].max():.1f}, z {iv[:,2].min():.1f}~{iv[:,2].max():.1f}")

# ---- 3. 对接：开口墙贴前厅门洞墙(z-)，质心横向对齐 ----
dz = (fv[:, 2].min() - 0.15) - iv[:, 2].max()
dx = fv[:, 0].mean() - iv[:, 0].mean()
iv[:, 2] += dz
iv[:, 0] += dx
print(f"[对接] dx={dx:.2f} dz={dz:.2f} → 内间 z {iv[:,2].min():.1f}~{iv[:,2].max():.1f}")

# ---- 4. 导出 OBJ（正确的分组） ----
lines = ["o front_room"]
for v in fv:
    lines.append(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}")
for fc in ff:
    lines.append("f " + " ".join(str(i + 1) for i in fc))
lines.append("o inner_room")
for v in iv:
    lines.append(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}")
base = len(fv)
for fc in if_:
    lines.append("f " + " ".join(str(i + base + 1) for i in fc))
obj_text = "\n".join(lines) + "\n"
with open(OUT_OBJ, "w", encoding="utf-8") as f:
    f.write(obj_text)
print(f"[导出] {OUT_OBJ} ({len(obj_text)//1024}KB) 前厅{len(ff)}面 + 内间{len(if_)}面")

# ---- 5. 网页查看器 ----
HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>双房间场景 v3</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #14161a;
    font-family: system-ui, "Microsoft YaHei", sans-serif; }
  canvas { display: block; }
  #panel { position: fixed; top: 14px; left: 14px; z-index: 10;
    background: rgba(20,22,28,.85); backdrop-filter: blur(6px);
    border: 1px solid rgba(255,255,255,.09); border-radius: 12px;
    padding: 14px 16px; color: #d8dde5; max-width: 330px; }
  #panel h1 { font-size: 15px; margin: 0 0 4px; color: #fff; font-weight: 600; }
  #panel .sub { font-size: 12px; color: #8b93a1; margin-bottom: 12px; }
  .seg { display: flex; gap: 6px; margin-bottom: 8px; flex-wrap: wrap; }
  .seg button, .btn { cursor: pointer; border: 1px solid rgba(255,255,255,.14);
    background: rgba(255,255,255,.05); color: #c8cfd9; padding: 6px 12px;
    border-radius: 8px; font-size: 12px; transition: all .15s; }
  .seg button:hover, .btn:hover { background: rgba(255,255,255,.14); }
  .seg button.on { background: #3d7bd6; border-color: #5b96e8; color: #fff; }
  #stats { font-size: 11.5px; color: #7f8896; line-height: 1.7; margin-top: 10px;
    border-top: 1px solid rgba(255,255,255,.08); padding-top: 8px; }
  #stats b { color: #aab3c0; font-weight: 600; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%;
    margin-right: 5px; vertical-align: -1px; }
  #tip { position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%);
    color: #6c7686; font-size: 12px; z-index: 10; background: rgba(20,22,28,.7);
    padding: 5px 14px; border-radius: 20px; white-space: nowrap; }
</style>
<script type="importmap">
{ "imports": {
  "three": "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js",
  "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/" } }
</script>
</head>
<body>
<div id="panel">
  <h1>双房间场景 v3 — 修正版</h1>
  <div class="sub">内间开口已对准门洞 · 卷帘门已切开口 · 拖拽旋转 / 滚轮缩放</div>
  <div class="seg">
    <button id="b-all" class="on">全部</button>
    <button id="b-front">只看前厅</button>
    <button id="b-inner">只看内间</button>
  </div>
  <div class="seg">
    <button id="b-wire">线框</button>
    <button id="b-reset">重置视角</button>
    <button id="b-walk">门洞视角</button>
  </div>
  <div id="stats"></div>
</div>
<div id="tip">检查: ①内间开口是否对到门洞 ②卷帘门开口位置 ③左键旋转 · 右键平移 · 滚轮缩放</div>
<script type="module">
(async () => {
  const THREE = await import("three");
  const { OBJLoader } = await import("three/addons/loaders/OBJLoader.js");
  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");

  const OBJ_DATA = __OBJ_DATA__;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x14161a);
  scene.fog = new THREE.Fog(0x14161a, 30, 140);

  const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 500);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  document.body.appendChild(renderer.domElement);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3f4a, 1.1));
  const d1 = new THREE.DirectionalLight(0xffffff, 1.4); d1.position.set(15, 30, 18); scene.add(d1);
  const d2 = new THREE.DirectionalLight(0xbfd0ff, 0.5); d2.position.set(-18, 14, -12); scene.add(d2);

  const group = new OBJLoader().parse(OBJ_DATA);
  const colors = [0xbfd0e2, 0xe0cdb8];
  const names = ["前厅", "内间"];
  const mats = [];
  group.children.forEach((child, i) => {
    const mat = new THREE.MeshStandardMaterial({
      color: colors[i % 2], roughness: 0.92, metalness: 0.02,
      side: THREE.DoubleSide, flatShading: true });
    child.material = mat; mats.push(mat);
  });
  scene.add(group);

  const box = new THREE.Box3().setFromObject(group);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const grid = new THREE.GridHelper(Math.max(size.x, size.z) * 1.6, 40, 0x2c3240, 0x20242e);
  grid.position.set(center.x, box.min.y - 0.02, center.z);
  scene.add(grid);

  const dist = Math.max(size.x, size.y, size.z) * 0.85;
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.08;
  controls.maxDistance = 200; controls.minDistance = 1;
  const home = () => {
    camera.position.set(center.x + dist * 0.55, center.y + dist * 0.75, center.z + dist * 0.8);
    controls.target.copy(center); controls.update();
  };
  // 门洞视角: 站在内间往门洞方向看(从前厅深处看向卷帘门)
  const walk = () => {
    camera.position.set(0, 1.6, -9);
    controls.target.set(3, 1.6, 4); controls.update();
  };
  home();

  const stats = document.getElementById("stats");
  stats.innerHTML =
    `<b>整体</b>：${size.x.toFixed(1)}m(宽) × ${size.z.toFixed(1)}m(深) × ${size.y.toFixed(1)}m(高)<br>` +
    group.children.map((c, i) =>
      `<span class="dot" style="background:#${colors[i % 2].toString(16).padStart(6, "0")}"></span>` +
      `<b>${names[i % 2]}</b> ${c.geometry.attributes.position.count}顶点/${(c.geometry.attributes.position.count / 3).toFixed(0)}面`
    ).join("<br>") +
    `<br><b>卷帘门开口</b>：3.5×2.5m (前厅+x墙)`;

  const on = (btn) => {
    ["b-all", "b-front", "b-inner"].forEach((id) =>
      document.getElementById(id).classList.toggle("on", id === btn));
    group.children.forEach((c, i) => {
      c.visible = btn === "b-all" || (btn === "b-front" && i === 0) || (btn === "b-inner" && i === 1);
    });
  };
  document.getElementById("b-all").onclick = () => on("b-all");
  document.getElementById("b-front").onclick = () => on("b-front");
  document.getElementById("b-inner").onclick = () => on("b-inner");
  document.getElementById("b-wire").onclick = (e) => {
    mats.forEach((m) => (m.wireframe = !m.wireframe));
    e.target.classList.toggle("on");
  };
  document.getElementById("b-reset").onclick = home;
  document.getElementById("b-walk").onclick = walk;

  addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });
  (function loop() {
    requestAnimationFrame(loop);
    controls.update();
    renderer.render(scene, camera);
  })();
})();
</script>
</body>
</html>
"""
html = HTML.replace("__OBJ_DATA__", json.dumps(obj_text))
with open(OUT_HTML, "w", encoding="utf-8") as f:
    f.write(html)
print(f"[查看器] {OUT_HTML} ({len(html)//1024}KB)")
