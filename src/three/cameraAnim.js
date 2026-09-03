import * as THREE from "three";
import { worldFromPercent, charFloor, anchorFloor } from "./sceneBuilder.js";

export const RECORD_MIME_CANDIDATES = [
  'video/mp4;codecs="avc1.42E01E"',
  "video/mp4",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

export function pickRecordMime() {
  if (typeof window === "undefined" || typeof window.MediaRecorder === "undefined") return null;
  return RECORD_MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type)) || null;
}

export function findPositionImage(images, scene) {
  const candidates = images.filter(
    (item) => item.kind === "position" && item.blockingLayout && item.blockingLayout.characters?.length,
  );
  if (!candidates.length) return null;
  const sceneName = String(scene || "").trim();
  const byScene = sceneName
    ? candidates.filter((item) => String(item.label || "").includes(sceneName))
    : [];
  const pool = byScene.length ? byScene : candidates;
  return pool.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function lerpAzimuth(from, to, t) {
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

function lerpNum(from, to, t) {
  return from + (to - from) * t;
}

export function targetInfo(name, layout) {
  const char = (layout?.characters || []).find((item) => item.name === name);
  if (char) {
    const floor = charFloor(char);
    const base = worldFromPercent(floor.x, floor.y, char.h || 0);
    const lift = char.pose === "lying" ? 0.45 : char.pose === "sitting" ? 1.0 : 1.3;
    return { pos: new THREE.Vector3(base.x, (char.h || 0) + lift, base.z), label: name };
  }
  const anchor = (layout?.anchors || []).find((item) => item.name === name);
  if (anchor) {
    const floor = anchorFloor(anchor);
    const base = worldFromPercent(floor.x, floor.y, 0);
    const height = Array.isArray(anchor.size) ? anchor.size[2] || 1 : 1;
    return { pos: new THREE.Vector3(base.x, height * 0.6, base.z), label: name };
  }
  return { pos: new THREE.Vector3(0, 1.0, 0), label: "场景中心" };
}

export function stateAtTime(plan, time) {
  const shots = plan?.shots || [];
  if (!shots.length) return null;
  let shot = shots[shots.length - 1];
  for (const item of shots) {
    if (time >= item.startSec && time < item.endSec) {
      shot = item;
      break;
    }
  }
  const span = Math.max(0.001, shot.endSec - shot.startSec);
  const t = easeInOut(Math.min(1, Math.max(0, (time - shot.startSec) / span)));
  const from = shot.from;
  const to = shot.to || shot.from;
  return {
    shot,
    state: {
      target: to.target !== from.target ? to.target : from.target,
      azimuth: lerpAzimuth(from.azimuth, to.azimuth, t),
      distance: lerpNum(from.distance, to.distance, t),
      height: lerpNum(from.height, to.height, t),
      fov: lerpNum(from.fov, to.fov, t),
    },
  };
}

export function applyCameraState(camera, state, layout) {
  const info = targetInfo(state.target, layout);
  const rad = (state.azimuth * Math.PI) / 180;
  camera.position.set(
    info.pos.x + Math.sin(rad) * state.distance,
    Math.max(0.45, state.height),
    info.pos.z + Math.cos(rad) * state.distance,
  );
  camera.lookAt(info.pos);
  if (Math.abs(camera.fov - state.fov) > 0.01) {
    camera.fov = state.fov;
    camera.updateProjectionMatrix();
  }
}
