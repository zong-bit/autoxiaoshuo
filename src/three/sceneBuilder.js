import * as THREE from "three";
import { floorToWorld, worldToFloor, PROJ_GROUND } from "../../shared/layoutProjection.js";

export const PALETTE = ["#ff5f57", "#4ea1ff", "#5ee07a", "#ffcc47", "#c17bff", "#ff9d3f"];
export const GROUND = PROJ_GROUND;
// 场地尺寸：默认 10m 泛化场；Block3DEditor 加载真实白膜 GLB 后按其实际包围盒设为"天花板≈3.4m"的真实跨度，
// 人物/家具 floorToWorld 同步用该真实跨度，房间与真人尺度协调（全量真实比例），无 GLB 的场景保持默认。
export let SCENE_GROUND = PROJ_GROUND;
export function setSceneGround(v) {
  SCENE_GROUND = Number(v) > 0 ? v : PROJ_GROUND;
}

export const ANCHOR_SPECS = {
  table: { size: [1.6, 0.9, 0.75], color: 0xff5f57, label: "台/桌" },
  bed: { size: [2.0, 1.2, 0.5], color: 0x4ea1ff, label: "床" },
  chair: { size: [0.5, 0.5, 0.9], color: 0x8a6d3b, label: "椅" },
  sofa: { size: [1.8, 0.9, 0.8], color: 0x9a4dff, label: "沙发" },
  cabinet: { size: [1.0, 0.5, 1.8], color: 0x34c759, label: "柜" },
  door: { size: [1.0, 0.2, 2.05], color: 0xffd60a, label: "门" },
  wall: { size: [3.0, 0.2, 1.3], color: 0x556070, label: "墙" },
  window: { size: [1.4, 0.15, 1.4], color: 0x6fa8c2, label: "窗" },
  stairs: { size: [1.2, 2.2, 1.5], color: 0x9aa0a6, label: "楼梯" },
  object: { size: [0.8, 0.8, 0.9], color: 0xff9f0a, label: "道具" },
};

const ANCHOR_KEYWORDS = [
  ["bed", /床|榻|垫|褥/],
  ["table", /台|桌|案|柜台|操作台|工作台/],
  ["door", /门|入口|卷帘/],
  ["wall", /墙|隔断|屏障/],
  ["window", /窗|玻璃幕/],
  ["stairs", /梯|台阶|阶梯/],
  ["sofa", /沙发/],
  ["cabinet", /柜|架|橱|箱|货架/],
  ["chair", /椅|凳|座/],
];

export function inferAnchorSpec(anchor) {
  const type = ANCHOR_SPECS[anchor.type] ? anchor.type : null;
  if (type) {
    const spec = ANCHOR_SPECS[type];
    const size = Array.isArray(anchor.size) && anchor.size.length === 3
      ? anchor.size
      : spec.size;
    return { type, size, rotation: anchor.rotation ?? 0 };
  }
  const name = String(anchor.name || "");
  const guessed = ANCHOR_KEYWORDS.find(([, re]) => re.test(name));
  const key = guessed ? guessed[0] : "object";
  return { type: key, size: ANCHOR_SPECS[key].size, rotation: anchor.rotation ?? 0 };
}

export function makeLabelSprite(text, colorHex) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const padding = 14;
  ctx.font = "bold 34px system-ui, sans-serif";
  const textWidth = ctx.measureText(text).width;
  canvas.width = Math.ceil(textWidth + padding * 2);
  canvas.height = 56;
  const ctx2 = canvas.getContext("2d");
  ctx2.font = "bold 34px system-ui, sans-serif";
  ctx2.fillStyle = "rgba(10,14,20,0.82)";
  ctx2.beginPath();
  ctx2.roundRect(0, 0, canvas.width, canvas.height, 14);
  ctx2.fill();
  ctx2.strokeStyle = colorHex;
  ctx2.lineWidth = 3;
  ctx2.stroke();
  ctx2.fillStyle = "#f2f6fb";
  ctx2.textAlign = "center";
  ctx2.textBaseline = "middle";
  ctx2.fillText(text, canvas.width / 2, canvas.height / 2 + 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false }),
  );
  sprite.renderOrder = 999;
  sprite.scale.set((canvas.width / canvas.height) * 0.42, 0.42, 1);
  return sprite;
}

export function buildAnchorGroup(anchor, { withLabel = true } = {}) {
  const { type, size, rotation } = inferAnchorSpec(anchor);
  const spec = ANCHOR_SPECS[type];
  const [w, d, h] = size;
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshLambertMaterial({ color: spec.color, transparent: true, opacity: 0.92 });
  const frameMat = new THREE.MeshLambertMaterial({ color: 0xc8d2e0, transparent: true, opacity: 0.95 });

  const slab = (sw, sh, sd, y, mat = bodyMat) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(sw, sh, sd), mat);
    mesh.position.y = y;
    return mesh;
  };

  if (type === "table" || type === "object" || type === "cabinet") {
    if (type === "table") {
      group.add(slab(w, 0.07, d, h - 0.035, frameMat));
      const legG = 0.05;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const leg = slab(legG, h - 0.07, legG, (h - 0.07) / 2);
          leg.position.x = (sx * (w - legG * 2)) / 2;
          leg.position.z = (sz * (d - legG * 2)) / 2;
          group.add(leg);
        }
      }
    } else {
      group.add(slab(w, h, d, h / 2));
    }
  } else if (type === "bed") {
    group.add(slab(w, 0.28, d, 0.14 + 0.02));
    group.add(slab(w * 0.94, 0.16, d * 0.92, 0.14 + 0.1, frameMat));
    const pillow = slab(w * 0.4, 0.09, d * 0.18, 0.38, frameMat);
    pillow.position.z = -d / 2 + d * 0.14;
    group.add(pillow);
  } else if (type === "chair" || type === "sofa") {
    group.add(slab(w, 0.1, d, 0.45));
    const back = slab(w, h - 0.5, 0.12, (h + 0.4) / 2);
    back.position.z = -d / 2 + 0.06;
    group.add(back);
    if (type === "sofa") {
      for (const sx of [-1, 1]) {
        const arm = slab(0.14, 0.32, d, 0.6);
        arm.position.x = (sx * (w - 0.14)) / 2;
        group.add(arm);
      }
    } else {
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const leg = slab(0.04, 0.4, 0.04, 0.2, frameMat);
          leg.position.x = (sx * (w - 0.08)) / 2;
          leg.position.z = (sz * (d - 0.08)) / 2;
          group.add(leg);
        }
      }
    }
  } else if (type === "door") {
    for (const sx of [-1, 1]) {
      const post = slab(0.08, h, 0.08, h / 2, frameMat);
      post.position.x = (sx * (w - 0.08)) / 2;
      group.add(post);
    }
    group.add(slab(w, 0.08, 0.08, h - 0.04, frameMat));
    const panel = slab(w - 0.2, h - 0.3, 0.03, (h - 0.1) / 2);
    panel.material = new THREE.MeshLambertMaterial({ color: spec.color, transparent: true, opacity: 0.7 });
    group.add(panel);
  } else if (type === "wall") {
    // 墙体半透明：能看清完整围合结构，又不遮住内部家具/人物（用户需在编辑器里微调摆放）
    const wallMat = new THREE.MeshLambertMaterial({ color: spec.color, transparent: true, opacity: 0.55 });
    group.add(slab(w, h, d, h / 2, wallMat));
  } else if (type === "window") {
    for (const sx of [-1, 1]) {
      const post = slab(0.07, h, d, h / 2 + 0.7, frameMat);
      post.position.x = (sx * (w - 0.07)) / 2;
      group.add(post);
    }
    group.add(slab(w, 0.07, d, h + 0.7, frameMat));
    group.add(slab(w, 0.07, d, 0.7, frameMat));
    const glass = slab(w - 0.14, h - 0.14, 0.02, (h / 2) + 0.7);
    glass.material = new THREE.MeshLambertMaterial({ color: 0xa9d6ea, transparent: true, opacity: 0.3 });
    group.add(glass);
  } else if (type === "stairs") {
    const steps = 4;
    for (let i = 0; i < steps; i += 1) {
      const step = slab(w, h / steps, d / steps, (h / steps) * (i + 0.5));
      step.position.z = d / 2 - (d / steps) * (i + 0.5);
      group.add(step);
    }
  }

  if (withLabel) {
    const label = makeLabelSprite(anchor.name || spec.label, "#9db3d2");
    const labelH = Math.max(h, 1.1) + 0.45;
    label.position.set(0, labelH, 0);
    group.add(label);
  }

  const hit = new THREE.Mesh(
    new THREE.BoxGeometry(Math.max(w, 0.4), Math.max(h, 0.5), Math.max(d, 0.4)),
    new THREE.MeshBasicMaterial({ visible: false }),
  );
  hit.position.y = Math.max(h, 0.5) / 2;
  hit.userData.anchorHit = true;
  group.add(hit);
  group.rotation.y = Math.PI - (rotation * Math.PI) / 180;
  return group;
}

function clampNum(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 人物参考图切出的面朝罗盘角：0=朝画面深处/背对镜头，90=右，180=面对镜头，270=左。
// 与布局 rotation 同约定；不在时返回 null 交由 floorRotation 兜底。
function charFacingYaw(char) {
  const y = Number(char?.facing?.yaw);
  if (!Number.isFinite(y)) return null;
  return ((y % 360) + 360) % 360;
}

// 用视觉 LLM 从人物参考图切出的 silhouette 调整人偶体型（只取头身比/胖瘦等相对比例整形，
// 不改变绝对站立高度；baseline 反映参考图取景，不用于场景内站位）。幂等，可反复调用。
function applySilhouette(group, sil) {
  const { head, torso, legs, arms, hitDisc } = group.userData;
  if (!head || !torso) return; // ghost 占位无几何
  if (!sil) {
    head.scale.setScalar(1);
    torso.scale.set(1, 1, 1);
    hitDisc.scale.set(1, 1, 1);
    legs.forEach((leg) => leg.scale.set(1, 1, 1));
    arms.forEach((arm) => arm.scale.set(1, 1, 1));
    return;
  }
  const bh = clampNum(sil.bodyHeight, 0.85, 0.3, 1);
  const hh = clampNum(sil.headHeight, 0.12, 0.05, 0.4);
  const bw = clampNum(sil.bodyWidth, 0.22, 0.05, 0.6);
  const headRatio = hh / bh;          // 头高/身高，基准立体人≈0.14
  const bodyRatio = bw / bh;          // 身宽/身高，基准≈0.26（>基准=偏胖）
  const headScale = clampNum(headRatio / 0.14, 1, 0.72, 1.4);   // 大头/小头
  const fatScale = clampNum(bodyRatio / 0.26, 1, 0.7, 1.5);     // 胖瘦
  head.scale.setScalar(headScale);
  torso.scale.set(fatScale, 1, fatScale * 0.9);
  hitDisc.scale.set(fatScale, 1, fatScale);
  legs.forEach((leg) => leg.scale.set(fatScale, 1, fatScale));
  arms.forEach((arm) => arm.scale.set(fatScale, 1, fatScale));
}

// ghost=true（无真人模型占位）：完全不创建胶囊人形几何——白色虚影或残留橙点都不该出现，
// 否则既干扰视线又跟真人模型叠在一起。只保留一个隐性拾取圆柱＋可选中的环形标＋头顶名字，
// 用户仍可点击选中/拖动（位置/朝向照常），真人模型就绪后由 syncCharacters 整体替换。
export function buildMannequin(colorHex, { ghost = false } = {}) {
  const group = new THREE.Group();

  const hitDisc = new THREE.Mesh(
    new THREE.CylinderGeometry(0.5, 0.5, 1.5, 12),
    new THREE.MeshBasicMaterial({ visible: false }),
  );
  hitDisc.position.y = 0.75;
  hitDisc.userData.charHit = true;
  group.add(hitDisc);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.5, 0.62, 36),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, side: THREE.DoubleSide }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.03;
  ring.visible = false;
  group.add(ring);

  if (ghost) {
    // 无真人模型：只有可拾取点＋环，无任何人形几何；torso 等字段留空供 poseMannequin 防御。
    group.userData = { hitDisc, ring };
    return group;
  }

  const color = new THREE.Color(colorHex);
  const skin = new THREE.MeshLambertMaterial({ color });
  const faceMat = new THREE.MeshBasicMaterial({ color: 0xff9500 });

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.5, 6, 14), skin);
  torso.position.y = 0.72;
  group.add(torso);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 18, 14), skin);
  head.position.y = 1.24;
  group.add(head);

  const arms = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.42, 4, 8), skin);
    arm.position.set(side * 0.3, 0.78, 0);
    arm.rotation.z = side * 0.16;
    arm.userData.side = side;
    arms.push(arm);
    group.add(arm);
  }
  const legs = [];
  for (const side of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.46, 4, 8), skin);
    leg.position.set(side * 0.12, 0.28, 0);
    legs.push(leg);
    group.add(leg);
  }

  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.055, 0.16, 10), faceMat);
  nose.rotation.x = Math.PI / 2;
  nose.position.set(0, 1.24, -0.2);
  group.add(nose);
  const faceDot = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), faceMat);
  faceDot.position.set(0, 1.33, -0.12);
  group.add(faceDot);

  group.userData = { hitDisc, ring, torso, head, nose, legs, arms, faceDot };
  return group;
}

export function poseMannequin(group, char) {
  const { torso, head, nose, legs, arms, faceDot } = group.userData;
  if (!torso) return; // ghost 占位无胶囊几何，无需摆姿势
  const lying = char.pose === "lying";
  const sitting = char.pose === "sitting";
  applySilhouette(group, char?.silhouette);
  // 朝向以 "人物参考图切出的真实面朝" 为第一优先（LLM/编排给出的 floorRotation 易错），
  // 缺省时回退布局投影朝向。
  const facingYaw = charFacingYaw(char);
  group.children.forEach((child) => {
    if (child.userData?.charHit || child === group.userData.ring) return;
    child.rotation.set(0, 0, 0);
  });
  torso.position.set(0, 0.72, 0);
  head.position.set(0, 1.24, 0);
  nose.position.set(0, 1.24, -0.2);
  nose.rotation.set(Math.PI / 2, 0, 0);
  nose.visible = true;
  faceDot.visible = true;
  faceDot.position.set(0, 1.33, -0.12);
  legs.forEach((leg) => {
    leg.position.set(leg.position.x >= 0 ? 0.12 : -0.12, 0.28, 0);
    leg.rotation.set(0, 0, 0);
  });
  arms.forEach((arm) => {
    arm.position.set((arm.userData?.side ?? 1) * 0.3, 0.78, 0);
    arm.rotation.set(0, 0, (arm.userData?.side ?? 1) * 0.16);
  });

  // 世界轴：+Z=观众侧，-Z=画面深处。俯视罗盘角 0=朝深处。
  // 站/坐姿小人正面朝 local -Z：rotation.y = -F；躺姿头在 local +Z：rotation.y = 180-F。
  if (lying) {
    const floorHead = char.floorHeadDirection ?? char.headDirection ?? (facingYaw ?? char.rotation ?? 0);
    group.rotation.y = Math.PI - (floorHead * Math.PI) / 180;
    torso.rotation.x = Math.PI / 2;
    torso.position.set(0, 0.26, 0.28);
    head.position.set(0, 0.26, 0.66);
    nose.position.set(0, 0.36, 0.66);
    nose.rotation.set(Math.PI, 0, 0);
    faceDot.visible = false;
    legs.forEach((leg) => {
      leg.rotation.x = Math.PI / 2;
      leg.position.set(leg.position.x >= 0 ? 0.12 : -0.12, 0.26, -0.32);
    });
    // 手臂与躯干平行贴身躺放（此前保持站姿竖直朝天，白膜里像举手漂浮）
    arms.forEach((arm) => {
      arm.rotation.set(Math.PI / 2, 0, 0);
      arm.position.set((arm.userData?.side ?? 1) * 0.34, 0.26, 0.1);
    });
    const face = char.lyingFace || "up";
    if (face === "down") {
      nose.visible = false;
    } else if (face === "left" || face === "right") {
      const side = face === "right" ? 1 : -1;
      nose.position.set(side * 0.14, 0.26, 0.66);
      nose.rotation.set(0, side * Math.PI / 2, 0);
    } else {
      nose.position.set(0, 0.44, 0.66);
      nose.rotation.set(Math.PI / 2, 0, 0);
    }
  } else if (sitting) {
    group.rotation.y = -((facingYaw ?? char.floorRotation ?? char.rotation ?? 0) * Math.PI) / 180;
    torso.position.set(0, 0.58, 0);
    head.position.set(0, 1.08, 0);
    nose.position.set(0, 1.08, -0.2);
    faceDot.position.set(0, 1.17, -0.12);
    legs.forEach((leg) => {
      leg.rotation.x = Math.PI / 2;
      leg.position.set(leg.position.x >= 0 ? 0.12 : -0.12, 0.28, -0.26);
    });
  } else {
    group.rotation.y = -((facingYaw ?? char.floorRotation ?? char.rotation ?? 0) * Math.PI) / 180;
  }
}

export function charFloor(char) {
  return {
    x: char.floorX ?? char.x ?? 50,
    y: char.floorY ?? char.y ?? 50,
    rotation: char.floorRotation ?? char.rotation ?? 0,
  };
}

export function anchorFloor(anchor) {
  return {
    x: anchor.floorX ?? anchor.x ?? 50,
    y: anchor.floorY ?? anchor.y ?? 50,
    rotation: anchor.rotation ?? 0,
  };
}

export function worldFromPercent(x, y, h = 0) {
  const g = SCENE_GROUND;
  return { x: (x / 100) * g - g / 2, y: h, z: g / 2 - (y / 100) * g };
}

export function percentFromWorld(worldX, worldZ) {
  const g = SCENE_GROUND;
  const x = ((worldX + g / 2) / g) * 100;
  const y = ((g / 2 - worldZ) / g) * 100;
  return {
    x: Math.min(97, Math.max(3, x)),
    y: Math.min(97, Math.max(3, y)),
  };
}

export function anchorTopHeightAt(anchors, worldX, worldZ) {
  let top = 0;
  let hitName = "";
  for (const anchor of anchors || []) {
    const spec = inferAnchorSpec(anchor);
    const [w, d, h] = spec.size;
    const pos = worldFromPercent(anchorFloor(anchor).x, anchorFloor(anchor).y);
    const cx = pos.x;
    const cz = pos.z;
    const rad = ((spec.rotation || 0) * Math.PI) / 180;
    const dx = worldX - cx;
    const dz = worldZ - cz;
    const lx = dx * Math.cos(rad) - dz * Math.sin(rad);
    const lz = dx * Math.sin(rad) + dz * Math.cos(rad);
    if (Math.abs(lx) <= w / 2 + 0.15 && Math.abs(lz) <= d / 2 + 0.15 && h > top) {
      top = h;
      hitName = anchor.name;
    }
  }
  return { top, hitName };
}

export function buildGroundGroup() {
  const groundGroup = new THREE.Group();
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(SCENE_GROUND, SCENE_GROUND),
    new THREE.MeshLambertMaterial({ color: 0x232830 }),
  );
  ground.rotation.x = -Math.PI / 2;
  groundGroup.add(ground);
  const grid = new THREE.GridHelper(SCENE_GROUND, 20, 0x4a5568, 0x333b45);
  grid.position.y = 0.005;
  groundGroup.add(grid);
  return groundGroup;
}

export function addLights(scene) {
  scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x30343c, 1.0));
  const key = new THREE.DirectionalLight(0xffffff, 0.9);
  key.position.set(4, 8, 5);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x88aaff, 0.35);
  fill.position.set(-6, 4, -4);
  scene.add(fill);
}

export function loadBackdropSprite(scene, sceneImageUrl, { opacity = 0.3, onReady } = {}) {
  if (!sceneImageUrl) return null;
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin("anonymous");
  const handle = { sprite: null };
  loader.load(sceneImageUrl, (texture) => {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: texture, transparent: true, opacity, depthWrite: false }),
    );
    const ratio = texture.image?.width && texture.image?.height
      ? texture.image.width / texture.image.height
      : 16 / 9;
    // 背景板铺满全地板宽度并落地：左缘人物不再悬在板外，底边贴地避免"浮空墙"错觉
    let boardWidth = SCENE_GROUND + 0.4;
    let boardHeight = boardWidth / ratio;
    if (boardHeight > SCENE_GROUND * 0.75) {
      boardHeight = SCENE_GROUND * 0.75;
      boardWidth = boardHeight * ratio;
    }
    sprite.scale.set(boardWidth, boardHeight, 1);
    sprite.position.set(0, boardHeight / 2, -SCENE_GROUND * 0.46);
    sprite.renderOrder = -1;
    handle.sprite = sprite;
    scene.add(sprite);
    onReady?.(sprite);
  });
  return handle;
}
