r"""v4 拼接: 外间(扩图TRELLIS) + 内间v3(扩图TRELLIS), 双模型自带门洞, 只需对位.
外间v4: 门洞墙 z=-5.3, 开口 x∈[-4.4,-1.6](宽2.8m) 贴地到 y≈4.2
内间v3: 门洞墙 z=3.4, 开口 x∈[-0.4,2.1](宽2.5m) 贴地到 y≈4.0, 床在门洞+X侧(与源图一致,无镜像)
对接: 内间门洞墙平移到 z=-5.5(外间墙后0.2m), 门洞中心x对齐(-3.0), 地板同 y=0
"""
import json
import numpy as np

OUTER = r"W:\data\uploads\worldmirror_scene\poly_outer_room_v4.obj"
INNER = r"W:\data\uploads\worldmirror_scene\poly_inner_room_v3.obj"
OUT_OBJ = r"W:\data\uploads\worldmirror_scene\combined_scene_v4.obj"
OUT_HTML = r"W:\data\uploads\worldmirror_scene\scene_viewer_v4.html"

OUTER_DOOR_CENTER_X = -3.0   # (-4.4 + -1.6)/2
INNER_DOOR_CENTER_X = 0.85    # (-0.4 + 2.1)/2
INNER_DOOR_WALL_Z = 3.4
OUTER_DOOR_WALL_Z = -5.3
WALL_GAP = 0.2               # 内间墙贴在外间墙后 0.2m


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


ov, of_ = load_obj(OUTER)
iv, if_ = load_obj(INNER)

# 内间: 修剪门洞墙之外的越界碎片
keep, trim_n = [], 0
for fc in if_:
    if iv[fc, 2].mean() > INNER_DOOR_WALL_Z + 0.3:
        trim_n += 1
    else:
        keep.append(fc)
if_ = keep

dx = OUTER_DOOR_CENTER_X - INNER_DOOR_CENTER_X
dz = (OUTER_DOOR_WALL_Z - WALL_GAP) - INNER_DOOR_WALL_Z
iv = iv + np.array([dx, 0.0, dz])
print(f"[对接] dx={dx:.2f} dz={dz:.2f} 修剪越界面{trim_n}")
print(f"[外间] x[{ov[:,0].min():.1f},{ov[:,0].max():.1f}] y[{ov[:,1].min():.1f},{ov[:,1].max():.1f}] z[{ov[:,2].min():.1f},{ov[:,2].max():.1f}]")
print(f"[内间] x[{iv[:,0].min():.1f},{iv[:,0].max():.1f}] y[{iv[:,1].min():.1f},{iv[:,1].max():.1f}] z[{iv[:,2].min():.1f},{iv[:,2].max():.1f}]")
print(f"[门洞] 外间开口x∈[{OUTER_DOOR_CENTER_X-1.4:.1f},{OUTER_DOOR_CENTER_X+1.4:.1f}] 内间开口x∈[{INNER_DOOR_CENTER_X+dx-1.25:.1f},{INNER_DOOR_CENTER_X+dx+1.25:.1f}] 共享墙z∈[{OUTER_DOOR_WALL_Z-WALL_GAP:.1f},{OUTER_DOOR_WALL_Z:.1f}]")

lines = ["o front_room"]
for v in ov:
    lines.append(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}")
for fc in of_:
    lines.append("f " + " ".join(str(i + 1) for i in fc))
lines.append("o inner_room")
for v in iv:
    lines.append(f"v {v[0]:.4f} {v[1]:.4f} {v[2]:.4f}")
base = len(ov)
for fc in if_:
    lines.append("f " + " ".join(str(i + base + 1) for i in fc))
obj_text = "\n".join(lines) + "\n"
with open(OUT_OBJ, "w", encoding="utf-8") as f:
    f.write(obj_text)
print(f"[导出] {OUT_OBJ} ({len(obj_text)//1024}KB) 外间{len(of_)}面 + 内间{len(if_)}面")

HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>双房间场景 v4</title>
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
  <h1>双房间场景 v4 — 扩图一步到位版</h1>
  <div class="sub">外间/内间均由裁剪图扩图后TRELLIS生成，门洞原生于模型 · 拖拽旋转 / 滚轮缩放</div>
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
<div id="tip">检查: ①从前厅穿过门洞能否看到内间(床在右侧) ②门洞无墙体错位 ③左键旋转 · 右键平移 · 滚轮缩放</div>
<script type="module">
(async () => {
  const THREE = await import("three");
  const { OBJLoader } = await import("three/addons/loaders/OBJLoader.js");
  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");

  const OBJ_DATA = __OBJ_DATA__;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x14161a);
  scene.fog = new THREE.Fog(0x14161a, 30, 160);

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
  const names = ["前厅(外间v4)", "内间(v3)"];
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
    camera.position.set(center.x + dist * 0.45, center.y + dist * 0.75, center.z + dist * 0.8);
    controls.target.copy(center); controls.update();
  };
  // 门洞视角: 站在前厅里, 从门洞看进内间 (门洞在 z=-5.3~-5.5 墙, x≈-3.0)
  const walk = () => {
    camera.position.set(-3.0, 1.6, -1.2);
    controls.target.set(-3.0, 1.5, -11); controls.update();
  };
  home();

  const stats = document.getElementById("stats");
  stats.innerHTML =
    `<b>整体</b>：${size.x.toFixed(1)}m(宽) × ${size.z.toFixed(1)}m(深) × ${size.y.toFixed(1)}m(高)<br>` +
    group.children.map((c, i) =>
      `<span class="dot" style="background:#${colors[i % 2].toString(16).padStart(6, "0")}"></span>` +
      `<b>${names[i % 2]}</b> ${c.geometry.attributes.position.count}顶点/${(c.geometry.attributes.position.count / 3).toFixed(0)}面`
    ).join("<br>") +
    `<br><b>门洞</b>：宽约2.8m 高约4.2m（贴地，共享墙 z=-5.3~-5.5）<br>` +
    `<b>流程</b>：门洞多边形抠像 → Qwen-Edit 扩图 → TRELLIS 双模型对位拼接`;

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
