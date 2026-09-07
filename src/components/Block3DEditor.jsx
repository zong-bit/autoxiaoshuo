import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  PALETTE,
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  makeLabelSprite,
  percentFromWorld,
  worldFromPercent,
  charFloor,
  anchorFloor,
  anchorTopHeightAt,
  buildGroundGroup,
  setSceneGround,
  addLights,
  loadBackdropSprite,
} from "../three/sceneBuilder.js";
import { NOMINAL_CAM, layoutCamSpec } from "../../shared/layoutProjection.js";

// 把白模 OBJ 全部子网格铺成统一的半透明浅壳，既显形又不挡人偶/家具。
function rootShellMaterial(root, opacity) {
  const shellMat = new THREE.MeshLambertMaterial({
    color: 0xd7dee8,
    transparent: true,
    opacity,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  root.traverse((child) => {
    if (child.isMesh) child.material = shellMat;
  });
  return shellMat;
}

// 白膜确认阶段把重建房间变半透明（保留烘焙贴图），人物站位在墙内不会被实体面遮死，
// 能直接看到内部人物/家具是否落位；确认进 H3 抽帧走的是底图合成，不受此预览影响。
function makeRoomTranslucent(root, opacity) {
  root.traverse((child) => {
    if (!child.isMesh) return;
    const mats = Array.isArray(child.material) ? child.material : [child.material];
    for (const m of mats) {
      if (!m) continue;
      m.transparent = true;
      m.opacity = opacity;
      m.depthWrite = false;
      m.side = THREE.DoubleSide;
      m.needsUpdate = true;
    }
  });
}

export default function Block3DEditor({
  characters,
  anchors = [],
  sceneImageUrl,
  showBackdrop = true,
  objUrl,
  objPlacement,
  objOpacity = 0.9,
  // TRELLIS 贴图白膜（GLB）：优先于 objUrl。产物已在生成时归一化到工作台地板系
  // （10m 跨度、中心原点、地板 y=0），因此恒等变换直接入场景，不套半透明白壳、保留烘焙贴图。
  glbUrl,
  // 人物真实模型（TRELLIS 多视图重建 GLB）：[{name, glbUrl, heightMeters}]，
  // 按名字匹配布局人物，加载成功后替换胶囊人偶；未匹配/加载失败的人物仍用胶囊。
  characterModels = [],
  showAnchors = true,
  layoutCam = null,
  selected,
  onSelect,
  onMove,
  onRotate,
  onAnchorMove,
  onAnchorRotate,
}) {
  const mountRef = useRef(null);
  const stateRef = useRef(null);
  const anchorsRef = useRef(anchors);
  // 锚点方块可见性：真实白膜 OBJ 在场时隐藏程序化方块（锚点数据仍保留，人物高度吸附照常工作）。
  const anchorsVisibleRef = useRef(true);
  const objRootRef = useRef(null);
  const glbRootRef = useRef(null);
  // 人物真实模型注册表：name -> { url, root }（TRELLIS GLB 场景根节点）。
  const charModelsRef = useRef(new Map());
  const charactersRef = useRef(characters);
  const layoutCamRef = useRef(layoutCam);
  const selectedRef = useRef(selected);
  // 视图模式：scene＝场景机位（拟合相机+底图满幅成像，白膜与底图透视对齐）；edit＝编辑机位（名义斜视）。
  const [view, setView] = useState(layoutCam ? "scene" : "edit");
  const viewRef = useRef(view);
  const [hint, setHint] = useState(
    layoutCam
      ? "场景机位＝按底图透视对齐（固定视角，可拖人物/家具微调）· 切「编辑机位」自由旋转"
      : "拖地面旋转视角 · 拖人物身体移动 / Shift 拖转朝向 · 拖家具移动 · 选中人物后 WASD 移动 / QE 旋转",
  );

  useEffect(() => {
    layoutCamRef.current = layoutCam;
  }, [layoutCam]);

  const switchView = (mode) => {
    if (mode === "scene" && !layoutCamRef.current) return;
    viewRef.current = mode;
    setView(mode);
    stateRef.current?.setViewMode?.(mode);
    setHint(
      mode === "scene"
        ? "场景机位＝按底图透视对齐（固定视角，可拖人物/家具微调）· 切「编辑机位」自由旋转"
        : "拖地面旋转视角 · 拖人物身体移动 / Shift 拖转朝向 · 拖家具移动 · 选中人物后 WASD 移动 / QE 旋转",
    );
  };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return undefined;
    const width = mount.clientWidth || 720;
    const height = mount.clientHeight || 420;
    // 名义相机画幅 16:9：渲染视口按 contain 嵌入容器（与 2D 场景图 object-fit:contain 同构），
    // 3D 默认视角的画面裁切＝场景图裁切，横纵两个方向都严格对应。
    const fitViewport = (mw, mh) => {
      const scale = Math.min(mw / 16, mh / 9);
      return { w: Math.max(1, Math.floor(16 * scale)), h: Math.max(1, Math.floor(9 * scale)) };
    };
    const applyViewport = (mw, mh) => {
      const vp = fitViewport(mw, mh);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(vp.w, vp.h);
      renderer.domElement.style.position = "absolute";
      renderer.domElement.style.left = `${Math.floor((mw - vp.w) / 2)}px`;
      renderer.domElement.style.top = `${Math.floor((mh - vp.h) / 2)}px`;
      camera.aspect = vp.w / vp.h;
      camera.updateProjectionMatrix();
      return vp;
    };

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x14181d);
    scene.fog = new THREE.Fog(0x14181d, 18, 34);

    const camera = new THREE.PerspectiveCamera(NOMINAL_CAM.fov, NOMINAL_CAM.aspect, 0.1, 100);
    // 默认相机＝名义相机（与场景底图的假定拍摄机位一致，shared/layoutProjection.js NOMINAL_CAM）：
    // 斜视角定场机位。3D 白膜从该视角看到的家具/人物位置＝场景图上的视觉位置——
    // "环境图斜着放，3D 也斜着放"。直接用 NOMINAL_CAM 参数，改一处两边同步，永不漂移。
    camera.position.set(...NOMINAL_CAM.pos);
    camera.lookAt(...NOMINAL_CAM.lookAt);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace; // TRELLIS GLB 烘焙贴图需要 sRGB 输出
    mount.appendChild(renderer.domElement);
    applyViewport(width, height);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(...NOMINAL_CAM.lookAt);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2.15;
    controls.minDistance = 4;
    controls.maxDistance = 20;

    addLights(scene);
    const groundGroup = buildGroundGroup();
    scene.add(groundGroup);
    const ground = groundGroup.children[0];

    const objGroup = new THREE.Group();
    scene.add(objGroup);

    let backdrop = null;
    if (sceneImageUrl) {
      loadBackdropSprite(scene, sceneImageUrl, { opacity: 0.3, onReady: (sprite) => {
        backdrop = sprite;
        backdrop.visible = showBackdrop;
        // 记住默认 billboard 摆位，"编辑机位"恢复用；就绪后立即套用当前视图模式
        // （场景机位要把底图重摆成满幅成像平面）
        sprite.userData.defaultPos = sprite.position.clone();
        sprite.userData.defaultScale = sprite.scale.clone();
        stateRef.current?.setViewMode?.(viewRef.current);
      } });
    }

    const mannequins = new Map();
    const anchorGroups = new Map();
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const dragState = { mode: null, index: -1 };

    // TRELLIS 人物 GLB 正面朝 +Z（多视图重建约定，已实测验证）；编辑器人偶正面朝 local -Z，
    // 恒定 π 偏航对齐两套约定，站/坐/躺的罗盘角语义与人偶完全一致。
    const CHAR_MODEL_YAW = Math.PI;

    const matchCharacterModel = (char) => {
      const name = String(char?.name || char?.character || "").trim();
      if (!name) return null;
      return charModelsRef.current.get(name) || null;
    };

    // 真实模型包装：yawGroup 固定 π 偏航（对齐人偶 front=-Z 约定），tipGroup 做姿态
    // （站/坐＝恒等，躺＝放倒+翻身）；ring/hitDisc 与人偶同款，拾取与选中语义不变。
    // 绑定产物（带骨骼+动画）在克隆根上建 AnimationMixer，按 char.action 播放 LLM 选定的动作。
    const buildCharacterModelGroup = (modelRoot, animations = []) => {
      const wrapper = new THREE.Group();
      const yawGroup = new THREE.Group();
      yawGroup.rotation.y = CHAR_MODEL_YAW;
      const tipGroup = new THREE.Group();
      yawGroup.add(tipGroup);
      const clone = modelRoot.clone(true);
      // three 的 SkinnedMesh.clone() 共享原 Skeleton（copy 时 this.skeleton = source.skeleton），
      // 动画混合器驱动的是克隆树里的骨骼、而网格蒙皮仍用原骨骼，导致动画在克隆体上不生效。
      // 重建 skeleton 指向克隆树内的骨骼（boneInverses 深拷贝，避免跨克隆体共享），
      // 渲染与动画共用同一组骨骼，动作切换才会真正驱动模型。
      clone.traverse((child) => {
        if (!child.isSkinnedMesh || !child.skeleton) return;
        const bones = child.skeleton.bones.map((b) => clone.getObjectByName(b.name) || b);
        const newSkeleton = new THREE.Skeleton(bones, child.skeleton.boneInverses.map((m) => m.clone()));
        // GLTFLoader 把绑定矩阵挂在 skeleton 上（非标准属性），新骨架需继承，避免依赖它的逻辑拿空矩阵
        if (child.skeleton.bindMatrix) newSkeleton.bindMatrix = child.skeleton.bindMatrix.clone();
        if (child.skeleton.bindMatrixInverse) newSkeleton.bindMatrixInverse = child.skeleton.bindMatrixInverse.clone();
        child.skeleton = newSkeleton;
      });
      tipGroup.add(clone);
      wrapper.add(yawGroup);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.5, 0.62, 36),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, side: THREE.DoubleSide }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.03;
      ring.visible = false;
      wrapper.add(ring);
      const hitDisc = new THREE.Mesh(
        new THREE.CylinderGeometry(0.5, 0.5, 1.5, 12),
        new THREE.MeshBasicMaterial({ visible: false }),
      );
      hitDisc.position.y = 0.75;
      hitDisc.userData.charHit = true;
      wrapper.add(hitDisc);
      wrapper.userData = {
        ring,
        hitDisc,
        tipGroup,
        isModel: true,
        mixer: new THREE.AnimationMixer(clone),
        animations,
        currentAction: null,
      };
      return wrapper;
    };

    // 按 char.action 播放动作：躺姿无动作；坐姿缺省坐待机；站姿缺省站立待机。
    // 动作名没变就不重启（拖动旋转时避免每帧重置动画）。
    const playCharacterAction = (group, char) => {
      const { mixer, animations, currentAction } = group.userData;
      if (!mixer) return;
      const actionName = char?.action || (char?.pose === "sitting" ? "Sitting_Idle_Loop" : null);
      if (actionName === currentAction) return;
      mixer.stopAllAction();
      group.userData.currentAction = null;
      if (!actionName) return;
      const clip = animations.find((a) => a.name === actionName);
      if (!clip) return;
      const action = mixer.clipAction(clip);
      action.reset();
      action.play();
      group.userData.currentAction = actionName;
    };

    // 真实模型姿态：站/坐直立＋罗盘朝向（wrapper 偏航同人偶）；躺姿 tipGroup Rx(π/2)
    // 放倒（头朝 local +Z、面朝上），tipGroup Ry(roll) 翻身（up=0/down=π/left=π/2/right=-π/2，
    // Euler XYZ 下 Ry 先作用于向量、不扰动 +Z 轴上的头向），wrapper 偏航同人偶躺姿（π-H）。
    const poseCharacterModel = (group, char) => {
      const { tipGroup } = group.userData;
      const facing = Number(char?.facing?.yaw);
      const facingYaw = Number.isFinite(facing) ? ((facing % 360) + 360) % 360 : null;
      const yaw = facingYaw ?? char.floorRotation ?? char.rotation ?? 0;
      tipGroup.rotation.set(0, 0, 0);
      tipGroup.position.set(0, 0, 0);
      group.rotation.set(0, 0, 0);
      if (char.pose === "lying") {
        const floorHead = char.floorHeadDirection ?? char.headDirection ?? yaw;
        group.rotation.y = Math.PI - (floorHead * Math.PI) / 180;
        const face = char.lyingFace || "up";
        const roll = face === "down" ? Math.PI : face === "left" ? Math.PI / 2 : face === "right" ? -Math.PI / 2 : 0;
        tipGroup.rotation.set(Math.PI / 2, roll, 0);
        tipGroup.position.y = 0.16;
      } else {
        group.rotation.y = -(yaw * Math.PI) / 180;
      }
      playCharacterAction(group, char);
    };

    // 人物头顶名字标签：常显、忽略深度（depthTest off）恒在最上，即使像墙后的角色也能一眼定位。
    const ensureNameTag = (group, name, index) => {
      const text = String(name || "人物").trim() || "人物";
      if (group.userData.tagSprite && group.userData.tagText === text) return;
      if (group.userData.tagSprite) group.remove(group.userData.tagSprite);
      const tag = makeLabelSprite(text, "#d8e2f0");
      tag.position.set(0, 2.35, 0);
      tag.material.depthTest = false;
      tag.material.renderOrder = 999;
      group.userData.tagSprite = tag;
      group.userData.tagText = text;
      group.add(tag);
    };

    // 选中光柱：半透明蓝柱穿透墙体可见（墙 depthWrite off），配合地面圆环一眼确认"谁被选中"。
    const ensureSelectMark = (group) => {
      if (group.userData.beam) return;
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.035, 0.035, 2.5, 10, 1, true),
        new THREE.MeshBasicMaterial({
          color: 0x38a4ff,
          transparent: true,
          opacity: 0.55,
          side: THREE.DoubleSide,
          depthTest: false,
          depthWrite: false,
        }),
      );
      beam.position.y = 1.25;
      beam.renderOrder = 998;
      beam.userData.noPick = true;
      group.add(beam);
      group.userData.beam = beam;
    };

    const syncCharacters = (chars) => {
      const seen = new Set();
      chars.forEach((char, index) => {
        seen.add(index);
        const modelEntry = matchCharacterModel(char);
        const modelRoot = modelEntry?.root || null;
        let entry = mannequins.get(index);
        if (entry && (entry.modelRoot || null) !== modelRoot) {
          scene.remove(entry.group);
          mannequins.delete(index);
          entry = null;
        }
        if (!entry) {
          const group = modelRoot
            ? buildCharacterModelGroup(modelRoot, modelEntry?.animations || [])
            : buildMannequin(PALETTE[index % PALETTE.length], { ghost: true });
          group.userData.pickKind = "char";
          ensureNameTag(group, char.name || char.character, index);
          ensureSelectMark(group);
          entry = { group, modelRoot };
          mannequins.set(index, entry);
          scene.add(group);
        }
        entry.char = char;
        if (entry.modelRoot) poseCharacterModel(entry.group, char);
        else poseMannequin(entry.group, char);
        // 拖动中：位置由鼠标接管，父状态的重算不得覆盖（否则人被拽回旧值"不跟随光标"）
        if (!entry.group.userData._dragging) {
          const fx = charFloor(char).x;
          const fy = charFloor(char).y;
          // 躺姿高度按脚下台面（锚点）决定：有台面躺台上，无台面贴地。直接吃布局 h
          // 会把"躺在台面上"的高度带到无台面的地面点，造成人体悬浮半空不可见。
          let top = char.h || 0;
          if (char.pose === "lying") {
            const flat = worldFromPercent(fx, fy, 0);
            top = anchorTopHeightAt(anchorsRef.current || [], flat.x, flat.z).top;
          }
          const pos = worldFromPercent(fx, fy, top);
          entry.group.position.set(pos.x, pos.y, pos.z);
        }
      });
      [...mannequins.entries()].forEach(([index, entry]) => {
        if (!seen.has(index)) {
          scene.remove(entry.group);
          mannequins.delete(index);
        }
      });
    };

    const syncAnchors = (items) => {
      const seen = new Set();
      items.forEach((anchor, index) => {
        seen.add(index);
        let group = anchorGroups.get(index);
        if (group) scene.remove(group);
        group = buildAnchorGroup(anchor, index);
        group.userData.pickKind = "anchor";
        group.visible = anchorsVisibleRef.current;
        anchorGroups.set(index, group);
        scene.add(group);
        const anchorPos = worldFromPercent(anchorFloor(anchor).x, anchorFloor(anchor).y);
        group.position.set(anchorPos.x, 0, anchorPos.z);
      });
      [...anchorGroups.keys()].forEach((index) => {
        if (!seen.has(index)) {
          scene.remove(anchorGroups.get(index));
          anchorGroups.delete(index);
        }
      });
    };

    const setSelectionRing = (sel) => {
      mannequins.forEach((entry, index) => {
        const g = entry.group;
        const on = index === sel;
        const ring = g.userData.ring;
        if (ring) {
          ring.visible = on;
          ring.scale.setScalar(on ? 1.55 : 1);
          if (ring.material) ring.material.color.set(on ? 0x38c4ff : 0xffffff);
          if (ring.material) ring.material.opacity = on ? 1 : 0.9;
        }
        if (g.userData.beam) g.userData.beam.visible = on;
      });
    };

    const pick = (event) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const charGroups = [...mannequins.values()].map((entry) => entry.group);
      // 锚点方块被隐藏（真实白膜 OBJ 在场）时不参与拾取，避免"拖空气"误移动隐形家具
      const pickableAnchors = [...anchorGroups.values()].filter((g) => g.visible);
      // 过滤选中光柱（noPick）等辅助网格，避免点中柱子误判成旋转/移动
      const hits = raycaster.intersectObjects([...pickableAnchors, ...charGroups], true).filter((h) => !h.object.userData?.noPick);
      if (hits.length) {
        let node = hits[0].object;
        while (node && node.userData?.pickKind !== "char" && node.userData?.pickKind !== "anchor") {
          node = node.parent;
        }
        if (node?.userData?.pickKind === "char") {
          const found = [...mannequins.entries()].find(([, e]) => e.group === node);
          if (found) {
            // 俯视机位下射线总先打到头/肩（y>1.0 恒真），会把拖位置误判成旋转——只在斜视角启用高度启发式
            const camDir = new THREE.Vector3();
            camera.getWorldDirection(camDir);
            const overhead = camDir.y < -0.85;
            const isHead =
              hits[0].object === node.userData.head ||
              hits[0].object === node.userData.nose ||
              (!overhead && hits[0].point.y - (found[1].group.position.y || 0) > 1.0);
            return { kind: "char", index: found[0], isHead };
          }
        }
        if (node?.userData?.pickKind === "anchor") {
          const found = [...anchorGroups.entries()].find(([, g]) => g === node);
          if (found) return { kind: "anchor", index: found[0] };
        }
      }
      const groundHits = raycaster.intersectObject(ground);
      return groundHits.length ? { kind: "ground", point: groundHits[0].point } : null;
    };

    const toPercent = (point) => percentFromWorld(point.x, point.z);
    const anchorTopAt = (worldX, worldZ) => anchorTopHeightAt(anchorsRef.current || [], worldX, worldZ);

    // ── 键盘摆位：选中人物后 WASD/方向键平移站位，Q/E 旋转朝向 ──
    const keys = new Set();
    const rotateSelected = (dir) => {
      const sel = selectedRef.current;
      const entry = sel >= 0 ? mannequins.get(sel) : null;
      if (!entry?.char) return;
      const char = entry.char;
      const isLying = char.pose === "lying";
      const cur = isLying
        ? (char.floorHeadDirection ?? char.headDirection ?? char.rotation ?? 0)
        : (char.floorRotation ?? char.rotation ?? 0);
      let deg = ((Math.round(cur / 15) * 15 + dir * 15) % 360 + 360) % 360;
      const next = { ...char, rotation: deg, floorRotation: deg, floorHeadDirection: deg, headDirection: deg };
      if (entry.group.userData.isModel) poseCharacterModel(entry.group, next);
      else poseMannequin(entry.group, next);
      onRotate?.(sel, deg, isLying);
    };
    const handleKeyDown = (event) => {
      const t = event.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      const k = (event.key || "").toLowerCase();
      if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
        event.preventDefault();
        keys.add(k);
      } else if (k === "q" || k === "e") {
        event.preventDefault();
        if (!event.repeat) rotateSelected(k === "e" ? 1 : -1);
      }
    };
    const handleKeyUp = (event) => {
      keys.delete((event.key || "").toLowerCase());
    };
    // 按住 WASD/方向键的每一帧位移：方向相对相机（W=远离镜头），站在地板上平移站位。
    const moveSelected = (delta) => {
      const sel = selectedRef.current;
      const entry = sel >= 0 ? mannequins.get(sel) : null;
      if (!entry?.char) return;
      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      camDir.y = 0;
      if (camDir.lengthSq() < 1e-6) camDir.set(0, 0, -1);
      camDir.normalize();
      const right = new THREE.Vector3().crossVectors(camDir, new THREE.Vector3(0, 1, 0)).normalize();
      const dir = new THREE.Vector3();
      if (keys.has("w") || keys.has("arrowup")) dir.add(camDir);
      if (keys.has("s") || keys.has("arrowdown")) dir.sub(camDir);
      if (keys.has("d") || keys.has("arrowright")) dir.add(right);
      if (keys.has("a") || keys.has("arrowleft")) dir.sub(right);
      if (dir.lengthSq() < 1e-6) return;
      dir.normalize().multiplyScalar(delta);
      const p = entry.group.position;
      p.x += dir.x;
      p.z += dir.z;
      const floor = percentFromWorld(p.x, p.z);
      const h = Math.round((entry.char.h || 0) * 100) / 100;
      onMove?.(sel, { ...floor, h });
    };

    const onPointerDown = (event) => {
      const hit = pick(event);
      if (!hit) return;
      const shift = event.shiftKey;
      if (hit.kind === "char") {
        onSelect?.(hit.index);
        setSelectionRing(hit.index);
        // 拖拽判定：点人物＝移动站位；仅按住 Shift ＝旋转朝向。去掉斜视角下按命中点高度的
        // isHead 推断，避免"点身体上部被当成转向、拖不动位置"的误判。
        dragState.mode = shift ? "rotate" : "charMove";
        dragState.index = hit.index;
        controls.enabled = false;
        setHint(
          dragState.mode === "rotate"
            ? "拖动中：改变朝向（松开完成，Shift 只旋转不位移）"
            : "拖动人物中：移动站位，拖到家具上自动升到台面",
        );
      } else if (hit.kind === "anchor") {
        dragState.mode = shift ? "anchorRotate" : "anchorMove";
        dragState.index = hit.index;
        controls.enabled = false;
        setHint(dragState.mode === "anchorRotate" ? "拖动中：旋转家具朝向" : "拖动家具中：移动参照物位置");
      } else {
        onSelect?.(-1);
        setSelectionRing(-1);
      }
    };

    const onPointerMove = (event) => {
      if (!dragState.mode) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const point = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(groundPlane, point)) return;
      const percent = toPercent(point);
      if (dragState.mode === "charMove") {
        const entry = mannequins.get(dragState.index);
        if (entry) {
          const { top } = anchorTopAt(point.x, point.z);
          // 直接用鼠标落点的世界坐标定位（不再 percent 往返，避免边界 clamp 把位置拽回）
          entry.group.position.set(point.x, top, point.z);
          entry.group.userData._dragging = true;
          onMove?.(dragState.index, { ...percentFromWorld(point.x, point.z), h: Math.round(top * 100) / 100 });
        }
      } else if (dragState.mode === "anchorMove") {
        const group = anchorGroups.get(dragState.index);
        if (group) {
          const pos = worldFromPercent(percent.x, percent.y);
          group.position.set(pos.x, 0, pos.z);
          onAnchorMove?.(dragState.index, percent);
        }
      } else if (dragState.mode === "anchorRotate") {
        const group = anchorGroups.get(dragState.index);
        if (!group) return;
        const origin = group.position;
        const dx = point.x - origin.x;
        const dz = point.z - origin.z;
        let deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
        deg = ((Math.round(deg / 15) * 15) % 360 + 360) % 360;
        group.rotation.y = Math.PI - (deg * Math.PI) / 180;
        onAnchorRotate?.(dragState.index, deg);
      } else if (dragState.mode === "rotate") {
        const entry = mannequins.get(dragState.index);
        if (!entry) return;
        const origin = entry.group.position;
        const dx = point.x - origin.x;
        const dz = point.z - origin.z;
        let deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
        deg = ((Math.round(deg / 15) * 15) % 360 + 360) % 360;
        const char = entry.char;
        const nextChar = { ...char };
        if (char.pose === "lying") nextChar.floorHeadDirection = deg;
        else nextChar.floorRotation = deg;
        if (entry.group.userData.isModel) poseCharacterModel(entry.group, nextChar);
        else poseMannequin(entry.group, nextChar);
        onRotate?.(dragState.index, deg, char.pose === "lying");
      }
    };

    const onPointerUp = () => {
      dragState.mode = null;
      // 拖动结束＝解除位置锁定，让 syncCharacters 接管到父状态的最新站位
      mannequins.forEach((e) => {
        e.group.userData._dragging = false;
      });
      // 场景机位是固定相机（透视对齐不能被轨道拖走），拖拽结束后保持禁用
      controls.enabled = viewRef.current !== "scene";
      setHint(
        viewRef.current === "scene"
          ? "场景机位＝按底图透视对齐（固定视角，可拖人物/家具微调）· 切「编辑机位」自由旋转"
          : "拖地面旋转视角 · 拖人物身体移动 / Shift 拖转朝向 · 拖家具移动 · 选中人物后 WASD 移动 / QE 旋转",
      );
    };

    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);

    const state = {
      scene,
      camera,
      renderer,
      controls,
      syncCharacters,
      syncAnchors,
      setSelectionRing,
      mannequins,
      dumpState: () => ({
        mannequins: [...mannequins.entries()].map(([i, e]) => ({
          index: i,
          name: e.char?.name || e.char?.character || "",
          isModel: Boolean(e.group.userData.isModel),
          hasMixer: Boolean(e.group.userData.mixer),
          currentAction: e.group.userData.currentAction || null,
          animCount: (e.group.userData.animations || []).length,
          position: e.group.position.toArray().map((v) => Math.round(v * 100) / 100),
          pose: e.char?.pose ?? null,
          action: e.char?.action ?? null,
          dragging: Boolean(e.group.userData._dragging),
          visible: e.group.visible,
        })),
        dragState: { mode: dragState.mode, index: dragState.index },
        camera: {
          pos: camera.position.toArray().map((v) => Math.round(v * 100) / 100),
          fov: Math.round(camera.fov * 100) / 100,
        },
        view: viewRef.current,
      }),
      objGroup,
      setAnchorsVisible: (v) => {
        anchorsVisibleRef.current = Boolean(v);
        anchorGroups.forEach((g) => {
          g.visible = anchorsVisibleRef.current;
        });
      },
      getBackdrop: () => backdrop,
      // 视图模式切换：scene＝场景机位（layout.cam 拟合相机，底图摆成满幅成像平面，
      // 白膜/人物与底图透视逐点对应）；edit＝编辑机位（名义斜视＋自由轨道）。
      setViewMode: (mode) => {
        const spec = mode === "scene" ? layoutCamSpec(layoutCamRef.current) : null;
        if (spec) {
          camera.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
          camera.lookAt(new THREE.Vector3(...spec.lookAt));
          camera.fov = spec.fov;
          controls.enabled = false;
          controls.target.set(spec.lookAt[0], spec.lookAt[1], spec.lookAt[2]);
          if (backdrop) {
            // 底图满幅成像：沿视线前方 D 处放板（Sprite 恒面向相机），缩放＝该距离的视锥截面
            const dir = new THREE.Vector3(...spec.lookAt).sub(camera.position).normalize();
            const D = Math.max(6, camera.position.distanceTo(new THREE.Vector3(0, 1.2, -4)) + 3);
            const halfH = Math.tan(((spec.fov / 2) * Math.PI) / 180);
            backdrop.position.copy(camera.position).addScaledVector(dir, D);
            backdrop.scale.set(2 * D * halfH * spec.aspect, 2 * D * halfH, 1);
          }
        } else {
          camera.position.set(NOMINAL_CAM.pos[0], NOMINAL_CAM.pos[1], NOMINAL_CAM.pos[2]);
          camera.lookAt(new THREE.Vector3(...NOMINAL_CAM.lookAt));
          camera.fov = NOMINAL_CAM.fov;
          controls.enabled = true;
          controls.target.set(NOMINAL_CAM.lookAt[0], NOMINAL_CAM.lookAt[1], NOMINAL_CAM.lookAt[2]);
          if (backdrop?.userData?.defaultPos) {
            backdrop.position.copy(backdrop.userData.defaultPos);
            backdrop.scale.copy(backdrop.userData.defaultScale);
          }
        }
        camera.updateProjectionMatrix();
      },
      disposed: false,
    };
    stateRef.current = state;
    if (typeof window !== "undefined") {
      window.__wmEditor = { dump: () => state.dumpState() };
    }
    syncCharacters(characters);
    syncAnchors(anchors);
    setSelectionRing(selected);
    state.setViewMode(viewRef.current);

    const clock = new THREE.Clock();
    const loop = () => {
      if (state.disposed) return;
      const delta = Math.min(clock.getDelta(), 0.1);
      if (keys.size) moveSelected(delta * 0.55);
      mannequins.forEach((entry) => {
        if (entry.group.userData.mixer) entry.group.userData.mixer.update(delta);
      });
      controls.update();
      renderer.render(scene, camera);
      state.raf = requestAnimationFrame(loop);
    };
    loop();

    const ro = new ResizeObserver(() => {
      const w = mount.clientWidth || width;
      const h = mount.clientHeight || height;
      applyViewport(w, h);
    });
    ro.observe(mount);

    return () => {
      state.disposed = true;
      cancelAnimationFrame(state.raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      controls.dispose();
      renderer.dispose();
      // 强制归还 WebGL 上下文：浏览器全局上下文数量有限（Chrome 约 16 个），
      // 只 dispose 不 forceContextLoss 会让上下文悬空等 GC，反复开关面板耗尽后新面板黑屏。
      renderer.forceContextLoss();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
      stateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    charactersRef.current = characters;
    selectedRef.current = selected;
    const state = stateRef.current;
    if (!state) return;
    state.syncCharacters(characters);
    state.setSelectionRing(selected);
  }, [characters, selected]);

  // 人物真实模型加载：按名加载 GLB（约 8-12MB，网络盘慢）。characterModels 引用在
  // 弹窗打开期间会随 job 轮询不断重建——不能依赖引用变化重启加载（进行中的下载会被
  // cancelled 丢弃，模型永远加载不出来，只剩 ghost 标签）。用 requestedRef 按 name+url
  // 去重：只有 URL 真正变化才重载；失败自动重试 3 次（指数退避）。
  const requestedRef = useRef(new Map());
  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    const models = charModelsRef.current;
    const wanted = new Map();
    for (const m of Array.isArray(characterModels) ? characterModels : []) {
      const name = String(m?.name || "").trim();
      if (name && m?.glbUrl) wanted.set(name, m.glbUrl);
    }
    for (const [name, url] of [...requestedRef.current]) {
      if (!wanted.has(name) || wanted.get(name) !== url) {
        requestedRef.current.delete(name);
        models.delete(name);
      }
    }
    const loader = new GLTFLoader();
    const loadOne = (name, url, attempt) => {
      requestedRef.current.set(name, url);
      loader.load(
        url,
        (gltf) => {
          if (state.disposed) return;
          // 轮询重建 characterModels 会让 effect 重跑，但下载不能因此作废：
          // URL 仍是当前想要的就接收进场景，模型才替换得了 ghost 占位。
          if (requestedRef.current.get(name) !== url) return;
          models.set(name, { url, root: gltf.scene, animations: gltf.animations || [] });
          state.syncCharacters(charactersRef.current);
        },
        undefined,
        (error) => {
          console.error(`[Block3DEditor] 人物模型「${name}」加载失败（第 ${attempt} 次）`, error);
          if (requestedRef.current.get(name) === url && attempt < 3) {
            setTimeout(() => loadOne(name, url, attempt + 1), 2000 * attempt);
          }
        },
      );
    };
    for (const [name, url] of wanted) {
      if (requestedRef.current.get(name) === url) continue;
      loadOne(name, url, 1);
    }
    state.syncCharacters(charactersRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characterModels]);

  useEffect(() => {
    anchorsRef.current = anchors;
    const state = stateRef.current;
    if (!state) return;
    state.syncAnchors(anchors);
  }, [anchors]);

  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    state.setAnchorsVisible(showAnchors);
  }, [showAnchors]);

  // 白模 OBJ：整只房间 shell 按 sceneObjPlacement 摆进同一地板系，人偶/家具/相机天然对齐。
  // 变换语义（shared/sceneObjPlacement）：world = postTranslate + scale × (P − preTranslate)，
  // preTranslate 是 img2scene 房间左下角（物体原点）。THREE 层级给出
  // world = grp.position + grp.scale × (root.position + P)，因此 root.position 必须取 **−pre**。
  // 早期版本直接 root.position=+pre，壳被甩到 x≈−10 / z≈−22（地板外+雾终点），视口"变空"。
  const applyObjTransform = () => {
    const state = stateRef.current;
    const root = objRootRef.current;
    if (!state || !root) return;
    const grp = state.objGroup;
    const p = objPlacement || {};
    const s = Number(p.scale) || 1;
    const pre = p.preTranslate || [0, 0, 0];
    root.position.set(-pre[0], -pre[1], -pre[2]);
    grp.scale.set(s, s, s);
    grp.position.set(...(p.postTranslate || [0, 0, 0]));
  };

  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    const grp = state.objGroup;
    if (!glbUrl) {
      if (glbRootRef.current) {
        grp.remove(glbRootRef.current);
        glbRootRef.current = null;
      }
      return;
    }
    if (glbRootRef.current) return; // 已加载，切换 url 由 cleanup 分支处理
    // TRELLIS 贴图白膜：保留原材质（烘焙贴图），恒等变换（产物已归一化到本地板系）。
    // GLB 在场时旧 objUrl 白壳让位，避免双重墙体。
    const glbLoader = new GLTFLoader();
    glbLoader.load(
      glbUrl,
      (gltf) => {
        if (state.disposed) return;
        const root = gltf.scene;
        glbRootRef.current = root;
        if (objRootRef.current) {
          grp.remove(objRootRef.current);
          objRootRef.current = null;
        }
        // 复位 img2scene 白壳留下的组变换——TRELLIS GLB 按包围盒缩到真实比例后居中入场景。
        grp.scale.set(1, 1, 1);
        grp.position.set(0, 0, 0);
        // 真实白膜 GLB 按包围盒缩到"天花板≈3.4m"的真实比例，并居中到原点、地板归 0；
        // 场地(SCENE_GROUND)同步设为缩放后的真实跨度，人物/家具 floorToWorld 与房间比例为同一套真实尺度。
        const roomBox = new THREE.Box3().setFromObject(root);
        const rMin = roomBox.min;
        const rMax = roomBox.max;
        const roomW = rMax.x - rMin.x;
        const roomH = rMax.y - rMin.y;
        if (roomW > 0.05 && roomH > 0.05) {
          const s = 3.4 / roomH;
          root.position.set(-(rMin.x + rMax.x) / 2, -rMin.y, -(rMin.z + rMax.z) / 2);
          root.scale.setScalar(s);
          setSceneGround(roomW * s);
          // 场地缩放后人物/家具需按新的真实跨度重摆，否则仍停在上一次场地的位置（错位）
          if (state.syncCharacters) state.syncCharacters(charactersRef.current);
          if (state.syncAnchors) state.syncAnchors(anchorsRef.current);
        }
        makeRoomTranslucent(root, 0.82);
        grp.add(root);
        grp.visible = true;
      },
      undefined,
      (error) => {
        console.error("[Block3DEditor] TRELLIS GLB 白膜加载失败", error);
      },
    );
  }, [glbUrl]);

  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    const grp = state.objGroup;
    // GLB 贴图白膜在场时不再加载 objUrl 白壳。
    if (glbUrl || glbRootRef.current) return;
    if (!objUrl) {
      grp.clear();
      objRootRef.current = null;
      return;
    }
    if (objRootRef.current) {
      rootShellMaterial(objRootRef.current, objOpacity);
      applyObjTransform();
      return;
    }
    const loader = new OBJLoader();
    loader.load(
      objUrl,
      (root) => {
        if (state.disposed) return;
        objRootRef.current = root;
        rootShellMaterial(root, objOpacity);
        grp.add(root);
        applyObjTransform();
        grp.visible = true;
      },
      undefined,
      (error) => {
        console.error("[Block3DEditor] 白模 OBJ 加载失败", error);
      },
    );
    return () => {
      // 仅在卸载时清理由 dispose 负责；切换 url 不触发本分支。
    };
  }, [objUrl]);

  useEffect(() => {
    if (!objRootRef.current) return;
    rootShellMaterial(objRootRef.current, objOpacity);
    if (glbRootRef.current) return; // GLB 白膜在场时 grp 保持恒等，白壳变换不再套用
    applyObjTransform();
  }, [objPlacement, objOpacity]);

  useEffect(() => {
    let tries = 0;
    const timer = setInterval(() => {
      const state = stateRef.current;
      const backdrop = state?.getBackdrop?.();
      if (backdrop || !state || tries > 40) {
        if (backdrop) backdrop.visible = showBackdrop;
        clearInterval(timer);
        return;
      }
      tries += 1;
    }, 150);
    return () => clearInterval(timer);
  }, [showBackdrop]);

  return (
    <div className="block3d-wrap">
      <div ref={mountRef} className="block3d-canvas" />
      {layoutCam && (
        <div className="block3d-view-toggle">
          <button
            type="button"
            className={`block3d-view-button${view === "scene" ? " is-active" : ""}`}
            onClick={() => switchView("scene")}
          >
            场景机位
          </button>
          <button
            type="button"
            className={`block3d-view-button${view === "edit" ? " is-active" : ""}`}
            onClick={() => switchView("edit")}
          >
            编辑机位
          </button>
        </div>
      )}
      <div className="block3d-hint">{hint}</div>
    </div>
  );
}
