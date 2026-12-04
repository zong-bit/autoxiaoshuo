// 3D 预演第一步（白模渲染）验证（**全程 mock LLM + 零真实 Blender 渲染 + 零提交 ComfyUI**）：
//   ① `validatePrevisSpace`：白模规格/机位/站位的**结构校验**（缺项、坐标不是三元组…如实报）。
//   ② `resolveBlenderPath`：配置路径 / 不存在 → 如实报（不猜、不静默）。
//   ③ `buildSpec`（**纯搬运**）：空间盒子 + 角色方块（身高→方块高、空槽位不画人）+ 带坐标的机位；legend 可核。
//   ③b 下载的模型：清单（assets/3d）+ 名字→路径（只认裸名字）；人物按角色名稳定挑人形模型、建筑按 `asset` 用模型、
//      名字对不上 → 退回参数化白模**并如实记一条**。
//   ④ `runBlenderLocal` 的**如实失败**三条路：缺空间规格 / 缺带坐标机位 / Blender 起不来 —— 都不静默、不造假图。
// 真渲染（真起 Blender）不放在批量回归里（慢）：由 `verify_previs_live.mjs` 按需跑。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { writeState, readState } from "../lib/state.js";
import { saveSceneRegistry, validateSceneRegistry } from "../lib/positions.js";
import { safeName } from "../lib/paths.js";
import { validatePrevisSpace } from "../lib/previsSpace.js";
import { resolveBlenderPath, buildSpec, runBlenderLocal, listAssets, listPeople, resolveAssetPath, ASSETS_DIR, cameraWarnings } from "../lib/previs/blenderLocal.js";

const STAMP = Date.now().toString(36);
let pass = 0;
let fail = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${cond || !detail ? "" : `  ← ${detail}`}`);
  if (cond) pass += 1; else fail += 1;
}
function hr(t) { console.log(`\n==================== ${t} ====================`); }

const SCENE = "市场西口 电子悬赏屏下";

// 造一个"有空间规格 + 有注册表 + 有角色表"的任务（全在临时数据目录里）。
async function seedReady(job) {
  await writeState(job, "scene3d/" + safeName(SCENE, "scene") + "/space.json", {
    scene: SCENE, unit: "m", boxes: [
      { name: "地面", center: [0, 0, 0], size: [20, 0.1, 12], color: [0.23, 0.25, 0.27] },
      { name: "悬赏屏", center: [0, 6, 2.5], size: [6, 0.3, 5], color: [0.1, 0.35, 0.6], rotZ: 90 },
      { name: "摊侧灯柱", center: [-8, 4, 1.5], size: [0.12, 0.12, 3], color: [0.5, 0.5, 0.5], shape: "cylinder", rotX: 5 },
      { name: "右侧沿街楼", center: [9, 0, 4], size: [6, 8, 8], asset: "building-a" },
      { name: "对不上的楼", center: [-9, 0, 4], size: [6, 8, 8], asset: "没这个模型" },
      { name: "屏格", center: [0, 6, 2.5], size: [1.5, 0.2, 1.5], color: [0.35, 0.55, 0.95], emit: 1.0 },
      { name: "旧线缆-横跨", center: [0, 2, 6], size: [12, 0.04, 0.04], shape: "cylinder" },
    ], note: "原点在市场口中点",
  });
  await saveSceneRegistry(job, SCENE, {
    cameras: [
      { id: "cam-A", pos: [0, -6, 1.6], lookAt: [0, 0, 1.5], lens: "35", desc: "从人群后方往屏看" },
      { id: "cam-B", pos: null, desc: "只有描述、没坐标（应被 buildSpec 排除）" },
    ],
    slots: [
      { id: "slot-1", pos: [1.5, 3, 0], facing: "朝悬赏屏", heading: 180, occupant: "宗馨薇" },
      { id: "slot-2", pos: [-2, 4, 0], facing: "朝悬赏屏", occupant: "" },
    ],
  });
  await writeState(job, "roles.json", { characters: [
    { name: "宗馨薇", height: "168cm", build: "偏瘦", wardrobe: "灰外套", image: { file: "uploads/宗馨薇.png" } },
    { name: "阿萤", height: "", build: "小小只", wardrobe: "红夹克" },
  ] });
}
// safeName 的口径在 paths.js（唯一一份）：测试直接用它，**不自己造第二套**。

const JOB = `previs-${STAMP}`;
const JOB_EMPTY = `previs-empty-${STAMP}`;
const JOB_NOCAM = `previs-nocam-${STAMP}`;
const JOB_DEAD = `previs-dead-${STAMP}`;

async function main() {
  hr("① 白模规格结构校验（只判形状）");
  const good = { scene: SCENE, boxes: [{ name: "地面", center: [0, 0, 0], size: [10, 0.1, 10] }], cameras: [{ id: "cam-A", pos: [0, -5, 1.6], lookAt: [0, 0, 1.5] }], slots: [{ id: "slot-1", pos: [1, 2, 0], occupant: "宗馨薇" }] };
  check("完整规格 → 通过", validatePrevisSpace(good).ok === true, JSON.stringify(validatePrevisSpace(good).errors));
  check("boxes 空 → 拒（至少要有地面）", validatePrevisSpace({ ...good, boxes: [] }).ok === false);
  check("center 不是 3 个数字 → 拒", validatePrevisSpace({ ...good, boxes: [{ name: "地面", center: [0, 0], size: [10, 0.1, 10] }] }).ok === false);
  // 2026-10-24 起：机位/站位由独立环节产出并单独校验（positions.js），体量校验不再要求它们非空。
  check("cameras 不在体量校验里（机位由位置契约环节校验）", validatePrevisSpace({ ...good, cameras: [] }).ok === true);
  check("cameras 缺 id → 位置契约校验拒绝", validateSceneRegistry({ scene: SCENE, cameras: [{ pos: [0, 0, 1] }] }).ok === false);
  check("color 不参与校验（可选）→ 仍通过", validatePrevisSpace(good).ok === true);
  check("rotZ 是数字 → 通过（朝向字段）", validatePrevisSpace({ ...good, boxes: [{ name: "右侧广告牌", center: [4, 5, 2], size: [2, 0.3, 3], rotZ: 90 }] }).ok === true);
  check("rotZ 不是数字 → 拒", validatePrevisSpace({ ...good, boxes: [{ name: "地面", center: [0, 0, 0], size: [10, 10, 0.1], rotZ: "斜着" }] }).ok === false);
  check("rotX 不是数字 → 拒（绕横轴倾斜角）", validatePrevisSpace({ ...good, boxes: [{ name: "伞棚", center: [0, 0, 0], size: [3, 2, 0.1], rotX: "斜" }] }).ok === false);
  check("shape 只能是 box/cylinder → 其它值被拒", validatePrevisSpace({ ...good, boxes: [{ name: "灯柱", center: [0, 0, 0], size: [0.12, 0.12, 3], shape: "sphere" }] }).ok === false);
  check("slot.heading 不是数字 → 位置契约校验拒绝", validateSceneRegistry({ scene: SCENE, slots: [{ id: "slot-1", pos: [1, 2, 0], heading: "朝屏", occupant: "宗馨薇" }] }).ok === false);
  check("slot.heading 是数字 → 通过", validatePrevisSpace({ ...good, slots: [{ id: "slot-1", pos: [1, 2, 0], heading: 270, occupant: "宗馨薇" }] }).ok === true);
  check("boxes.asset 写模型名 → 通过（可选字段）", validatePrevisSpace({ ...good, boxes: [{ name: "沿街楼", center: [9, 0, 4], size: [6, 8, 8], asset: "building-a" }] }).ok === true);
  check("boxes.asset 是空串 → 拒（要么不写、要么写名字）", validatePrevisSpace({ ...good, boxes: [{ name: "沿街楼", center: [9, 0, 4], size: [6, 8, 8], asset: "  " }] }).ok === false);
  check("boxes.emit 是数字 → 通过（自发光：屏格子/灯箱）", validatePrevisSpace({ ...good, boxes: [{ name: "屏格", center: [0, 6, 2], size: [1.5, 0.2, 1.5], emit: 1.0 }] }).ok === true);
  check("boxes.emit 不是数字 → 拒", validatePrevisSpace({ ...good, boxes: [{ name: "屏格", center: [0, 6, 2], size: [1.5, 0.2, 1.5], emit: "亮" }] }).ok === false);

  hr("①b 下载的模型清单（assets/3d）：只认裸名字、防越权");
  const ids = await listAssets();
  check("清单里有下载的人物模型（character-*：退路用）", ids.some((i) => /^character-/.test(i)), ids.slice(0, 5).join(","));
  check("清单里有下载的建筑模型（building-*）", ids.some((i) => /^building-/.test(i)));
  const people = await listPeople();
  check("**人物模型池（assets/3d/people/）里是真人比例的人形**（方块人只在找不到它时才用）", people.length > 0 && people.every((i) => /^human-/.test(i)), people.join(","));
  check("人物池里**不带动作的素模已被挪走**（_unused 子目录不算池子）", !people.some((i) => /rigged-figure|bigvegas/.test(i)), people.join(","));
  const okAsset = await resolveAssetPath("building-a");
  check("名字 → 绝对路径（在 assets/3d 下）", Boolean(okAsset) && okAsset.startsWith(ASSETS_DIR) && /building-a\.glb$/i.test(okAsset));
  check("带路径的名字 → 拒（不许越权去读别处的文件）", (await resolveAssetPath("../secret")) === null && (await resolveAssetPath("assets/3d/building-a")) === null);
  check("清单里没有的名字 → null（如实退回参数化白模）", (await resolveAssetPath("没这个模型")) === null);

  hr("② 找 Blender：配置 / 不存在 → 如实报");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "previs-bin-"));
  const fakeExe = path.join(tmpDir, "blender-fake.txt");   // 存在但**不能执行** → 用来测"起不来"
  await fs.writeFile(fakeExe, "not a real executable\n");
  const okPath = await resolveBlenderPath({ previs: { blenderPath: fakeExe } });
  check("配了存在的路径 → 用它，并说明来源", okPath.ok === true && okPath.path === fakeExe && /blenderPath/.test(okPath.from));
  const badPath = await resolveBlenderPath({ previs: { blenderPath: path.join(tmpDir, "nope", "blender.exe") } });
  check("配了不存在的路径 → 如实报（不静默回退）", badPath.ok === false && /不存在/.test(badPath.error));

  hr("③ buildSpec：纯搬运（盒子 + 角色方块 + 带坐标机位）");
  await seedReady(JOB);
  const built = await buildSpec(JOB, SCENE);
  console.log(`  boxes=${built.spec?.boxes?.length} actors=${built.spec?.actors?.length} cameras=${built.spec?.cameras?.map((c) => c.id).join(",")}`);
  check("搬运了 7 个空间盒子", built.ok === true && built.spec.boxes.length === 7);
  check("**圆柱写成大圆盘**（12m 直径 4cm 高）→ 如实记一条（横杆要细方盒/放倒）", (built.warnings || []).some((w) => /旧线缆/.test(w) && /圆盘/.test(w)), JSON.stringify(built.warnings));
  check("**空槽位不画人**（只 1 个角色方块）", built.spec.actors.length === 1);
  check("角色方块高＝身高 1.68、且**站在地面上**（center.z＝高/2）", built.spec.actors[0].size[2] === 1.68 && built.spec.actors[0].center[2] === 0.84);
  check("角色名逐字＝注册表 occupant", built.spec.actors[0].name === "宗馨薇");
  check("**只有带坐标的机位**进规格（cam-B 被排除；自动补的俯视机位允许）",
    built.spec.cameras.length >= 1 && built.spec.cameras.every((c) => Array.isArray(c.pos))
      && built.spec.cameras.some((c) => c.id === "cam-A") && !built.spec.cameras.some((c) => c.id === "cam-B"),
    built.spec.cameras.map((c) => c.id).join(","));
  check("legend 给出「色块→角色」对照（供人核）", built.legend["slot-1"]?.occupant === "宗馨薇" && Array.isArray(built.legend["slot-1"]?.color));
  check("**朝向（rotZ）透传**：没在这一步丢掉", built.spec.boxes.find((b) => b.name === "悬赏屏")?.rotZ === 90, JSON.stringify(built.spec.boxes.map((b) => [b.name, b.rotZ])));
  check("没有 rotZ 的盒子默认 0", built.spec.boxes.find((b) => b.name === "地面")?.rotZ === 0);
  check("**形体（shape）透传**：圆柱没被当方盒", built.spec.boxes.find((b) => b.name === "摊侧灯柱")?.shape === "cylinder", JSON.stringify(built.spec.boxes.map((b) => [b.name, b.shape])));
  check("**倾斜（rotX）透传**：伞棚/灯柱的斜度没丢", built.spec.boxes.find((b) => b.name === "摊侧灯柱")?.rotX === 5);
  check("**角色朝向（slot.heading → 人形 rotZ）透传**", built.spec.actors[0].rotZ === 180, JSON.stringify(built.spec.actors.map((a) => [a.name, a.rotZ])));
  check("**人物用下载的人形模型**（真人比例，不是方块人）：people/ 下的 .glb 绝对路径", /human-[a-z-]+\.glb$/i.test(String(built.spec.actors[0].asset || "")), String(built.spec.actors[0].asset));
  check("legend 里也记了「这个角色用的哪个模型」（供人核）", String(built.legend["slot-1"]?.asset || "").startsWith("human-"), String(built.legend["slot-1"]?.asset));
  check("同一个角色**跨场景同一个模型**（稳定，不换脸）", (await buildSpec(JOB, SCENE)).spec.actors[0].asset === built.spec.actors[0].asset);
  check("角色带**配色**（模型本身没贴图时，Blender 侧按它上色，几个角色才分得清）", Array.isArray(built.spec.actors[0].color));
  check("**自发光（emit）透传**：屏格子/灯箱的亮度没在这一步丢掉", built.spec.boxes.find((b) => b.name === "屏格")?.emit === 1.0, JSON.stringify(built.spec.boxes.map((b) => [b.name, b.emit])));
  check("没有 emit 的盒子默认 0（不发光）", built.spec.boxes.find((b) => b.name === "地面")?.emit === 0);
  const bld = built.spec.boxes.find((b) => b.name === "右侧沿街楼");
  check("**建筑用下载的模型**：building-a → 绝对路径", /building-a\.glb$/i.test(String(bld?.asset || "")), String(bld?.asset));
  const bad = built.spec.boxes.find((b) => b.name === "对不上的楼");
  check("清单外的名字 → **退回参数化白模**（不带 asset）", bad && !bad.asset);
  check("对不上的名字**如实记一条**（不静默吞掉）", (built.warnings || []).some((w) => /没这个模型/.test(w)), JSON.stringify(built.warnings));

  hr("③b 机位几何自检（Blender 真实判定优先 + 老产物回退）");
  const JOB_GEO = `previs-geo-${STAMP}`;
  await writeState(JOB_GEO, "scene3d/" + safeName(SCENE, "scene") + "/space.json", {
    scene: SCENE, boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [20, 20, 0.1] },
      { name: "左侧墙", center: [-5, 0, 2], size: [0.3, 10, 4] },
      { name: "挡路墙", center: [0, 3, 1.5], size: [8, 0.3, 3] },
      { name: "蹲位方块", center: [3, 0, 0.35], size: [0.6, 0.6, 0.7] },
    ],
  });
  await saveSceneRegistry(JOB_GEO, SCENE, {
    cameras: [
      { id: "cam-inbox", pos: [-5, 0, 2], lookAt: [0, 0, 1.5], desc: "机位落在墙里" },
      { id: "cam-blocked", pos: [0, -5, 1.6], lookAt: [0, 5, 1.5], desc: "视线穿过挡路墙" },
      { id: "cam-ok", pos: [0, -5, 1.6], lookAt: [0, 0, 1.5], desc: "无遮挡" },
    ],
    slots: [{ id: "slot-inbox", pos: [3, 0, 0], heading: 0, occupant: "测试人" }],
  });
  const geo = await buildSpec(JOB_GEO, SCENE);
  // 回退档：没有 cameraChecks（老 Blender/老产物）→ 用 AABB 近似，文案必须带"（近似判定）"。
  const geoFallback = cameraWarnings(geo.spec.cameras, geo.spec.boxes, null);
  console.log(`  [回退] ${JSON.stringify(geoFallback)}`);
  check("（回退）机位落在盒子里 → 如实记一条 + 注明近似", geoFallback.some((w) => /cam-inbox/.test(w) && /内部/.test(w) && /近似判定/.test(w)));
  check("（回退）视线被盒子挡住 → 如实记一条", geoFallback.some((w) => /cam-blocked/.test(w) && /挡住/.test(w)));
  check("（回退）没被挡的机位**不误报**", !geoFallback.some((w) => /cam-ok/.test(w)));
  // 精确档：有 cameraChecks（Blender 真实射线结论）→ 用它，文案写明"Blender 射线实测"，且**不再**回退 AABB 近似。
  const geoPrecise = cameraWarnings(geo.spec.cameras, geo.spec.boxes, [
    { id: "cam-blocked", ok: false, blockedBy: "挡路墙", hitDistance: 3.2, targetDistance: 10.0, insideBy: "", note: "" },
    { id: "cam-ok", ok: true, blockedBy: "", hitDistance: null, targetDistance: 6.0, insideBy: "", note: "视线无命中" },
    { id: "cam-inbox", ok: false, blockedBy: "", hitDistance: null, targetDistance: 5.0, insideBy: "左侧墙", note: "" },
  ]);
  console.log(`  [精确] ${JSON.stringify(geoPrecise)}`);
  check("（精确）Blender 说被挡 → 用它的结论（文案带 Blender 射线实测）", geoPrecise.some((w) => /cam-blocked/.test(w) && /挡路墙/.test(w) && /Blender 射线实测/.test(w)));
  check("（精确）Blender 说落在实体内部 → 用它的结论", geoPrecise.some((w) => /cam-inbox/.test(w) && /左侧墙/.test(w) && /Blender 射线实测/.test(w)));
  check("（精确）Blender 判定 ok 的机位**不误报**", !geoPrecise.some((w) => /cam-ok/.test(w)));
  check("（精确）有 cameraChecks 时**不再**回退 AABB 近似", !geoPrecise.some((w) => /近似判定/.test(w)));
  check("**人站在盒子里**（嵌进体量）→ 如实记一条（这条仍在 buildSpec）", (geo.warnings || []).some((w) => /测试人/.test(w) && /落在盒子/.test(w)));
  check("几何自检**只提示、不改机位**（原 3 台机位坐标原样保留；自动补的俯视机位除外）",
    ["cam-inbox", "cam-blocked", "cam-ok"].every((id) => geo.spec.cameras.some((c) => c.id === id))
      && geo.spec.cameras.find((c) => c.id === "cam-inbox")?.pos[0] === -5,
    geo.spec.cameras.map((c) => `${c.id}@${c.pos?.[0]}`).join(","));

  hr("④ runBlenderLocal 的如实失败（不静默、不造假图）");
  const noSpace = await runBlenderLocal(JOB_EMPTY, { scene: SCENE }, { settings: { previs: { blenderPath: fakeExe } } });
  console.log(`  缺空间规格 → ${String(noSpace.error).slice(0, 70)}`);
  check("缺空间规格 → 如实报，并指明先让预演 agent 拆空间", noSpace.ok === false && /space\.json/.test(noSpace.error) && /预演/.test(noSpace.error));
  check("失败时**没有**留下 render 目录", (await readState(JOB_EMPTY, "scene3d/" + safeName(SCENE, "scene") + "/render/x.png")).ok === false);

  await writeState(JOB_NOCAM, "scene3d/" + safeName(SCENE, "scene") + "/space.json", { scene: SCENE, boxes: [{ name: "地面", center: [0, 0, 0], size: [10, 0.1, 10] }] });
  await saveSceneRegistry(JOB_NOCAM, SCENE, { cameras: [{ id: "cam-A", desc: "没坐标" }], slots: [] });
  const noCam = await runBlenderLocal(JOB_NOCAM, { scene: SCENE }, { settings: { previs: { blenderPath: fakeExe } } });
  console.log(`  缺带坐标机位 → ${String(noCam.error).slice(0, 70)}`);
  check("缺带坐标机位 → 如实报", noCam.ok === false && /机位/.test(noCam.error));

  await seedReady(JOB_DEAD);
  const dead = await runBlenderLocal(JOB_DEAD, { scene: SCENE }, { settings: { previs: { blenderPath: fakeExe } } });
  console.log(`  Blender 起不来 → ${String(dead.error).slice(0, 80)}`);
  check("Blender 起不来 → 如实报「渲染失败」（不静默、不当成功）", dead.ok === false && /Blender/.test(dead.error));
  check("失败后**没有**产出任何 png（不造假图）", (await readState(JOB_DEAD, "scene3d/" + safeName(SCENE, "scene") + "/render/cam-A.png")).ok === false);

  hr("结果");
  console.log(`=== 3D 预演（白模渲染）验证：${pass}/${pass + fail} 通过 ===`);
  console.log("（全程 mock LLM；只测结构与如实失败——**没有起真 Blender、没有提交 ComfyUI**）");
  for (const j of [JOB, JOB_EMPTY, JOB_NOCAM, JOB_DEAD, JOB_GEO]) {
    await fs.rm(path.join(process.env.V2_DATA_DIR || "", j), { recursive: true, force: true }).catch(() => {});
  }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  if (fail) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本自身出错：", error);
  process.exitCode = 1;
});
