# Blender 白模渲染（headless）——3D 预演：把"空间 + 站位 + 机位"画成**能看、能确认**的图。
#
# 口径（沿用铁律）：
#   · 这个脚本**只做结构**：读规格 JSON（体量 + 角色 + 机位）→ 建场景 → 逐机位渲染 PNG。
#     它**不判断**"这个场景该长什么样、谁站哪"——那些是 agent（预演）或人给的，已经写进规格里。
#   · **人物/建筑优先用下载的开源模型**（用户 2026-10-14："开源社区都有，拿过来用就好了"）：
#     规格里给 `asset`（如 "character-c" / "building-a"）就用那个 GLB（Kenney CC0，见 v2/assets/3d/）；
#     没给就退回**参数化体量**（盒子/圆柱/人形代理）——保证"缺素材也能出图、且如实反映尺寸"。
#   · 渲染用 **EEVEE Next**（2026-10-14 换）：这样**模型自带的贴图/颜色**能显示出来（Workbench 只吃物体色，
#     导入的 GLB 会变成一片白）；代价是比 Workbench 慢一点。
#
# 用法（由 blenderLocal.js 调用，不手工跑）：
#   blender --background --factory-startup --python whitemodel.py -- <spec.json> <outDir> [blendOut] [--lie-fix <lie-fix.json>] [--only-actors "甲,乙"]
#   给了 blendOut 就**额外存一份 .blend**（贴图打包进去）——给人直接打开 Blender 自己转着看。
#   给了 --only-actors（或环境变量 PREVIS_CAST）就只让名单内的人**可见**（本镜 cast；名单外的人仍建但默认隐藏，
#     因为这个 .blend 被同一场的所有镜头共用，删掉会让后面的镜头缺角色根物体）。
#   给了 --lie-fix 就**读/写躺姿校正档案**（用户 2026-10-25：「调整后的数据你也没有保存」）：
#     档案里已有的姿势 → 直接按档案的放倒角/滚转角/收臂参数摆（不再每次现推）；
#     档案里没有的姿势 → 按下面的默认口径推一次，**推完写回档案**（下次直接用，人也可以改这个 JSON 微调）。
# 规格 JSON（唯一契约；`asset` 与 `rotX/rotZ/shape` 都可选）：
# {
#   "scene": "市场西口 电子悬赏屏下",
#   "boxes":  [ { "name":"地面", "center":[0,0,-0.05], "size":[20,16,0.1], "color":[0.23,0.25,0.27] },
#               { "name":"街边楼", "center":[8,0,3], "size":[3,12,6], "asset":"/abs/building-a.glb", "rotZ":90 } ],
#   "actors": [ { "name":"宗馨薇", "center":[1.5,3,0.84], "size":[0.5,0.5,1.68],
#                 "asset":"/abs/character-c.glb", "rotZ":0, "color":[0.9,0.35,0.3] } ],
#   "cameras":[ { "id":"cam-A", "pos":[0,-18,1.6], "lookAt":[0,0,2.5], "lens":35, "desc":"巷口全景" } ],
#   "lights": { "sun": true },
#   "render": { "width":1600, "height":900 }
# }
# 产物：<outDir>/<cameraId>.png（每个机位一张）；stdout 末行打印 {"ok":true,"renders":[...]} 供调用方解析。
import bpy
import datetime
import json
import math
import os
import re
import sys


def _args():
    argv = list(sys.argv)
    return argv[argv.index("--") + 1:] if "--" in argv else []


# 躺姿校正档案的**版本**（用户 2026-10-25）。改了放倒/滚转/收臂口径就把这个数 +1：
#   档案里版本更低的条目不认（按默认口径重推一遍再写回），不会拿旧校正去套新几何。
#   v2（2026-10-25）：Lie_Supine 的 rollDeg 180 → 0——T-pose 放倒后本来就是仰面，
#   再翻 180° 正好翻成趴着（用户实测「应该是躺着，实际是向下趴着」）；那个 180° 是早前用
#   Death01 倒地动作（末帧趴着）时留下的补丁，动作换成 T-pose 后就不需要了。
LIE_FIX_VERSION = 2
# 默认口径（档案缺失时就用这一套推，推完写回）。
#   几何依据（2026-10-25 实测 job-071402）：T-pose 放倒 -90° 后**本来就是仰面**，
#   所以 Lie_Supine 不翻（0°）、Lie_Prone 才翻 180° 成趴面。
LIE_FIX_DEFAULTS = {
    "Lie_Supine": {"rotX": -90.0, "rollDeg": 0.0, "relaxArms": True, "sideOffset": 0.22, "contactPct": 0.05},
    "Lie_Prone": {"rotX": -90.0, "rollDeg": 180.0, "relaxArms": True, "sideOffset": 0.22, "contactPct": 0.05},
}


def _lie_fix_load(path):
    # 读档案（不存在/读坏/版本不符 → 当空档案处理，绝不因为它失败而中断渲染）。
    if not path:
        return {"version": LIE_FIX_VERSION, "poses": {}}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        if not isinstance(doc, dict):
            return {"version": LIE_FIX_VERSION, "poses": {}}
        if int(doc.get("version") or 0) != LIE_FIX_VERSION:
            print("LIE-FIX-STALE", path, "版本", doc.get("version"), "≠", LIE_FIX_VERSION, "→ 忽略旧档案")
            return {"version": LIE_FIX_VERSION, "poses": {}}
        if not isinstance(doc.get("poses"), dict):
            doc["poses"] = {}
        doc["version"] = LIE_FIX_VERSION
        return doc
    except FileNotFoundError:
        return {"version": LIE_FIX_VERSION, "poses": {}}
    except Exception as error:
        print("LIE-FIX-READ-FAIL", path, error)
        return {"version": LIE_FIX_VERSION, "poses": {}}


def _lie_fix_save(path, doc):
    # 原子写（临时文件 + replace）：三条预演线可能同时渲，别让半截 JSON 落地把档案读坏。
    if not path:
        return False
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        print("LIE-FIX-WRITE", path, "姿势", ",".join(sorted(doc.get("poses", {}).keys())) or "(空)")
        return True
    except Exception as error:
        print("LIE-FIX-WRITE-FAIL", path, error)
        return False


def _actor_visibility(scene, cam_objs, actors):
    # 人物可见性（用户 2026-10-21：人物完全被场景挡住＝肯定不行）：
    #   对每台机位 × 每个角色，在角色体量的 5 个采样点（中心/上半身/下半身/左右）各打一条射线；
    #   命中点比采样点近 0.25m 以上 → 这个采样点被别的东西挡住。visibleRatio＝可见采样点占比。
    #   只给结论、不改场景；结论交给 JS 侧出告警、下一轮喂回给 agent 改机位/挪人。
    import mathutils
    dg = bpy.context.evaluated_depsgraph_get()
    bpy.context.view_layer.update()
    checks = []
    for cid, obj, cam in cam_objs:
        pos = cam.get("pos")
        if not pos:
            continue
        origin = mathutils.Vector((float(pos[0]), float(pos[1]), float(pos[2])))
        for actor in actors or []:
            name = str(actor.get("name") or "")
            c = [float(v) for v in (actor.get("center") or [0, 0, 0])]
            s = [float(v) for v in (actor.get("size") or [0.5, 0.5, 1.7])]
            if actor.get("lie"):
                # 躺/趴的人体在**水平**方向展开（厚度只有 ~0.3m）：垂直取样改小、水平取样加大，
                #   否则会按"站着的身高"在头顶/脚下打空射线，误报"被挡住"（用户 2026-10-23）。
                points = [
                    [c[0], c[1], c[2]],
                    [c[0], c[1], c[2] + 0.12],
                    [c[0], c[1], c[2] - 0.12],
                    [c[0] - s[2] * 0.35, c[1], c[2]],
                    [c[0] + s[2] * 0.35, c[1], c[2]],
                ]
            else:
                points = [
                    [c[0], c[1], c[2]],
                    [c[0], c[1], c[2] + s[2] * 0.35],
                    [c[0], c[1], c[2] - s[2] * 0.35],
                    [c[0] - s[0] * 0.3, c[1], c[2]],
                    [c[0] + s[0] * 0.3, c[1], c[2]],
                ]
            visible = 0
            blockers = {}
            for p in points:
                target = mathutils.Vector((p[0], p[1], p[2]))
                delta = target - origin
                dist = float(delta.length)
                if dist < 1e-6:
                    continue
                hit, loc, _n, _i, hit_obj, _m = scene.ray_cast(dg, origin, delta.normalized())
                if not hit:
                    visible += 1
                    continue
                hit_dist = float((loc - origin).length)
                if hit_dist >= dist - 0.25:
                    visible += 1          # 命中的就是人物自己/贴着人物，算可见
                else:
                    key = hit_obj.name if hit_obj is not None else "?"
                    blockers[key] = blockers.get(key, 0) + 1
            checks.append({
                "camera": cid,
                "actor": name,
                "visibleRatio": round(visible / len(points), 2),
                "blockedBy": max(blockers, key=blockers.get) if blockers else "",
            })
    return checks


def _say(payload):
    # 末行 JSON：调用方只解析最后一行（Blender 自己会打很多日志）。
    sys.stdout.write("\n__WHITEMODEL__ " + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def _color3(color, fallback=(0.7, 0.7, 0.7)):
    # 颜色归一：既接受 [r,g,b]（0–1 浮点），也接受 "#rrggbb" / "rrggbb"。
    # **必须两种都收**（实障 2026-11-13）：space.json/_spec.json 现在给的是十六进制字符串，
    #   _material 直接按 color[0] 取会抛 TypeError: expected sequence items of type float, not str，
    #   于是 whitemodel.py 在建白模时就崩、.blend 没写出 → 整条预演管线卡死。
    if isinstance(color, str):
        s = color.strip().lstrip("#")
        if len(s) == 6:
            try:
                return [int(s[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
            except ValueError:
                return list(fallback)
        return list(fallback)
    if isinstance(color, (list, tuple)) and len(color) >= 3:
        try:
            return [float(color[0]), float(color[1]), float(color[2])]
        except (TypeError, ValueError):
            return list(fallback)
    return list(fallback)


def _material(name, color, rough=0.75, metal=0.0, emit=None, emit_strength=0.0):
    color = _color3(color)
    if emit is not None:
        emit = _color3(emit, tuple(color))
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = next(x for x in m.node_tree.nodes if x.bl_idname == "ShaderNodeBsdfPrincipled")
    b.inputs["Base Color"].default_value = (color[0], color[1], color[2], 1.0)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emit:
        b.inputs["Emission Color"].default_value = (emit[0], emit[1], emit[2], 1.0)
        b.inputs["Emission Strength"].default_value = float(emit_strength or 0.0)
    m.diffuse_color = (color[0], color[1], color[2], 1.0)
    return m


def _add_shape(name, center, size, color, role="box", rot_x=0.0, rot_z=0.0, shape="box", emit=0.0):
    # 形体：box（方盒）/ cylinder（圆柱：size＝[直径, 直径, 高]）。rotX/rotZ＝绕横轴/竖轴的倾角（度）。
    # emit＝自发光强度（0＝不发光）：**屏格子、灯箱、霓虹、路灯**用它——白模里"亮着的东西"要看得出来是亮的。
    if str(shape) == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=max(0.01, float(size[0]) / 2.0),
                                            depth=max(0.01, float(size[2])),
                                            location=(center[0], center[1], center[2]))
    else:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(center[0], center[1], center[2]))
    obj = bpy.context.active_object
    obj.name = name
    if str(shape) != "cylinder":
        obj.scale = (size[0], size[1], size[2])
    if rot_x or rot_z:
        obj.rotation_euler = (math.radians(float(rot_x or 0.0)), 0.0, math.radians(float(rot_z or 0.0)))
    e = float(emit or 0.0)
    obj.data.materials.append(_material(name + "·mat", color, emit=(color if e > 0 else None), emit_strength=e))
    obj["wm_role"] = role
    return obj


# ── 可动件（2026-11-03 用户定）────────────────────────────────────────────
# 白模追求的是**神似**：门要能推开、卷帘门要能卷、抽屉要能拉——全是静物的话，连"神似"都丢了。
# 约定（space.json 里给，不写就还是静物）：
#   · `pivot`: [x,y,z] 世界坐标的合页/转轴点；
#   · `spin`:  [{ "t": 秒, "deg": 度 }, …]  绕**世界 Z 轴**、穿过 pivot 转，正方向＝右手定则（+Z 逆时针）。
# 做法：给这件体量的所有网格套一个空物体（原点＝pivot），在空物体上打 `rotation_euler.z` 关键帧；
#   静帧（白模图）取 t=0 那个角度。previsvideo.py 打开同一份 .blend 渲片段时，这套关键帧直接生效。
def _make_movable(box, before_names):
    pivot = box.get("pivot")
    spin = box.get("spin")
    if not isinstance(pivot, (list, tuple)) or len(pivot) != 3:
        return
    if not isinstance(spin, list) or not spin:
        return
    keys = sorted([k for k in spin if isinstance(k, dict)], key=lambda k: float(k.get("t") or 0.0))
    if not keys:
        return
    created = [o for o in bpy.data.objects if o.name not in before_names and o.type == "MESH"]
    if not created:
        return
    scene = bpy.context.scene
    fps = float(scene.render.fps or 24) / float(scene.render.fps_base or 1.0)
    bpy.ops.object.select_all(action="DESELECT")
    bpy.ops.object.empty_add(type="PLAIN_AXES",
                             location=(float(pivot[0]), float(pivot[1]), float(pivot[2])))
    root = bpy.context.active_object
    root.name = f"{str(box.get('name') or 'movable')}·pivot"
    root["wm_role"] = "movable"
    for o in created:
        o.parent = root
        o.matrix_parent_inverse = root.matrix_world.inverted()
    for k in keys:
        deg = float(k.get("deg") or 0.0)
        t = float(k.get("t") or 0.0)
        root.rotation_euler = (0.0, 0.0, math.radians(deg))
        root.keyframe_insert(data_path="rotation_euler", index=2, frame=int(round(t * fps)))
    # 静帧停在 t=0 的状态（t=0 没写就用第一个关键帧）
    root.rotation_euler = (0.0, 0.0, math.radians(float(keys[0].get("deg") or 0.0)))
    ad = root.animation_data
    if ad and ad.action:
        for fc in ad.action.fcurves:
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"
    return root


# ── 形状配方（preset）：**少数几个组合原语 + 几个常用别名**（用户 2026-10-16 定） ──
# 为什么要有这一层（用户 2026-10-15 定）：让 LLM 凭空想三维形状**做不到**——实测连着改三轮，它只会把上一版
#   原样搬回来（迭代规则写着"保留对的、只改不对的"，它就认为占位方块是对的）。而"程序只做结构、内容判断归 agent"
#   这条铁律要守，于是把**形状**收进程序（配方），把**有什么 / 在哪 / 多大 / 几格**留给 agent 照场景图判断。
# 为什么改成"原语 + 别名"（用户 2026-10-16）：原先"每样东西一个专用配方"（screen-wall / stall / hanging-row /
#   rollup-door / ac-unit 五个）本质是**特例堆**，只能应付这一场戏；改成 **5 个组合原语**
#   （frame / array / row / stack / panel）——用它们能拼出大多数物件——再留 5 个**别名**把常见物件一步到位，
#   这样"形状"仍然收在程序里（agent 只判断有什么/在哪/多大/几格），但程序不再是"一场戏一套特例"。
# 一个 preset 在体量预算里仍算 **1 个**（它内部展开成多少块，是程序的事）。
# 坐标口径沿用全局：+Y 朝纵深深处、相机在 -Y 一侧 ⇒"朝镜头凸出"＝往 -Y 偏。
def _preset_frame(b, add):
    # 原语·外框：四条边条围一个框（屏墙外框、招牌边框、门洞都是它）。bar＝边条粗细。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [4, 0.5, 3])]
    bar = float(b.get("bar") or 0.4)
    col = b.get("color") or [0.13, 0.14, 0.16]
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "外框")
    add(f"{nm}·上梁", [cx, cy, cz + h / 2 - bar / 2], [w + 2 * bar, d, bar], col, rot_z=rot_z)
    add(f"{nm}·下梁", [cx, cy, cz - h / 2 + bar / 2], [w + 2 * bar, d, bar], col, rot_z=rot_z)
    add(f"{nm}·左柱", [cx - w / 2 - bar / 2, cy, cz], [bar, d, h + 2 * bar], col, rot_z=rot_z)
    add(f"{nm}·右柱", [cx + w / 2 + bar / 2, cy, cz], [bar, d, h + 2 * bar], col, rot_z=rot_z)


def _preset_array(b, add):
    # 原语·阵列：cols×rows 铺一片**一格格分开**的格子（屏格、窗格、瓦、灯箱阵…）。
    #   底板在 **+Y 侧（远端）**；格子比底板往 **-Y 凸 protrude**（"朝镜头凸出"就是往 -Y 偏）；
    #   格与格之间留 gap 的缝，缝里看得见底板——下游生图模型只认"一格一格分开的方块"，糊成一整块它只会画一块发光板。
    #   **每格是两层**（用户 2026-10-16 定）：一个暗色**边框盒**（比底板凸出）＋一块比边框更凸、发光的内嵌**面板**
    #   （比边框盒四周各缩 inset、再往 -Y 凸 face）——成片里靠"边框＋内嵌屏面"才读得出"一格格老式显示器"（实测有效的关键）。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, _d, h = [float(v) for v in (b.get("size") or [8, 0.6, 5])]
    cols, rows = max(1, int(b.get("cols") or 6)), max(1, int(b.get("rows") or 4))
    gap = float(b.get("gap") or 0.2)                       # 格与格的缝（默认 0.2，沿用旧屏格口径）
    protrude = float(b.get("protrude") or 0.18)            # 每格比底板往前（-Y）凸多少
    inset = float(b.get("inset") or 0.1)                   # 内嵌面板相对边框盒每边缩多少
    face = float(b.get("face") or 0.11)                    # 内嵌面板比边框盒再往 -Y 凸多少
    backing = b.get("backing") is not False                # 默认要底板
    member = b.get("screenColor") or b.get("memberColor")  # 面板颜色（screenColor 优先于 memberColor）
    emit = float(b["emit"]) if b.get("emit") is not None else 0.0
    col = b.get("color") or [0.07, 0.08, 0.09]             # 底板/边框盒颜色
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "阵列")
    depth, cy_b = 0.35, cy + 0.08                          # 底板：像旧屏墙那样略微靠后（+Y）
    if backing:
        add(f"{nm}·底板", [cx, cy_b, cz], [w, depth, h], col, rot_z=rot_z)
    md = 0.28                                              # 边框盒厚度（沿用旧屏格口径）
    my = (cy_b - depth / 2.0) - protrude + md / 2.0        # 边框盒正面比底板正面往 -Y 凸 protrude，背面仍压进底板
    mx, mz = 0.45, 0.4                                     # 四周留边（别顶到外框）
    pw, ph = max(0.3, (w - 2 * mx) / cols), max(0.3, (h - 2 * mz) / rows)
    pt = md * 0.5                                          # 内嵌面板比边框盒更薄
    for r_i in range(rows):
        for c_i in range(cols):
            x = cx - w / 2 + mx + pw * (c_i + 0.5)
            z = cz - h / 2 + mz + ph * (r_i + 0.5)
            fw, fh = max(0.2, pw - gap), max(0.2, ph - gap)              # 边框盒尺寸＝格位尺寸减 gap
            add(f"{nm}·格{r_i * cols + c_i + 1}", [x, my, z], [fw, md, fh], col, rot_z=rot_z)
            add(f"{nm}·面{r_i * cols + c_i + 1}", [x, my - face, z],
                [max(0.1, fw - 2 * inset), pt, max(0.1, fh - 2 * inset)],
                member or col, rot_z=rot_z, emit=emit)


def _preset_row(b, add):
    # 原语·一排：一根横杆 + 沿某个轴排 N 个挂物/立物（挂肉、挂灯、晾衣、货架上的货…）。
    #   axis="x"（默认）/ "y" 决定杆与列的方向；orient="hang"＝挂在杆下方（默认）/ "up"＝立在杆上方。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    ln = float((b.get("size") or [2.5, 0.06, 0.06])[0])
    count = max(1, int(b.get("count") or 6))
    item = list(b.get("itemSize") or [0.13, 0.13, 0.5])
    axis = str(b.get("axis") or "x")
    orient = str(b.get("orient") or "hang")
    bar_col = b.get("color") or [0.35, 0.35, 0.35]
    item_col = b.get("itemColor")
    emit = float(b.get("emit") or 0.0)
    if emit > 0:
        # 会发光的挂物（无影灯灯盘、灯箱、灯带）：本体按**冷白**出、并按 emit 自发光——
        #   不然一排"深蓝/暖褐的鼓"既不像灯、也看不出它亮着（job-d24963 实测）。
        item_col = b.get("screenColor") or [0.95, 0.97, 1.0]
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "一排")
    add(f"{nm}·横杆", [cx, cy, cz], [0.06, ln, 0.06] if axis == "y" else [ln, 0.06, 0.06], bar_col, rot_z=rot_z)
    warm = [[0.8, 0.32, 0.12], [0.85, 0.5, 0.15], [0.72, 0.28, 0.1]]
    # **挂物/立物的排布必须跟着 rotZ 转**（2026-10-30 根因）：以前只给每个挂物加了 rot_z 朝向，
    #   偏移却直接写在世界 X/Y 上——`rotZ:90`（沿纵深两排货架）的 14 个挂物仍沿世界 X 铺开 12.8m，
    #   等于**横穿房间**（实测 job-88f313：渲出来是"中间多出一堆棕色的柱子"）。横杆的 size 已经是局部口径
    #   （局部 X=这一排的长度），偏移也必须先在局部算、再按 rot_z 转到世界。
    a = math.radians(rot_z)
    for i in range(count):
        off = -ln / 2 + (ln / count) * (i + 0.5)
        ox = off if axis == "x" else 0.0
        oy = off if axis == "y" else 0.0
        x = cx + ox * math.cos(a) - oy * math.sin(a)
        y = cy + ox * math.sin(a) + oy * math.cos(a)
        z = cz - item[2] / 2 - 0.03 if orient == "hang" else cz + item[2] / 2 + 0.03
        add(f"{nm}·{i + 1}", [x, y, z], list(item), item_col or warm[i % len(warm)],
            rot_z=rot_z, shape="cylinder", emit=min(0.6, emit))


def _preset_stack(b, add):
    # 原语·叠层：在 size 的高度里竖着叠 N 层（门片、台阶、货架、楼层…），层间留 gap 的缝。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [1, 1, 1])]
    layers = max(1, int(b.get("layers") or 4))
    gap = float(b.get("gap") or 0.02)
    col = b.get("color") or [0.7, 0.7, 0.7]
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "叠层")
    # **货架用 stack 时改成"薄层板 + 端柱"**（用户 2026-10-28 实障：储物架/货架写 stack，5 层实心板
    #   几乎填满高度 → 渲染出来是一面百叶墙）。货架本来就该是"一层层薄板、层间大空档"。
    rack = _is_rack_asset(nm, "")
    if rack and layers >= 2:
        lh = min(0.08, max(0.04, h / (layers * 6.0)))
        gap = max(0.02, (h - lh * layers) / max(1, layers - 1))
        post = min(0.12, max(0.05, min(w, d) * 0.12))
        # 端柱立在**长边两端**（局部 X 是长边）：柱截面 post×d、高 h。
        #   **偏移必须先按 rot_z 转到世界**：以前直接写 cx ± w/2，rot 90 的货架两根端柱就落到房间中轴附近
        #   （实测 2026-10-29 job-1ea7f1：两根 2.2m 高的端柱像两块大板立在过道中央，把人物挡住了）。
        a = math.radians(rot_z)
        for k, sign in ((1, -1.0), (2, 1.0)):
            dx = sign * (w / 2 - post / 2)
            wx = cx + dx * math.cos(a)
            wy = cy + dx * math.sin(a)
            add(f"{nm}·端柱{k}", [wx, wy, cz], [post, d, h], col, rot_z=rot_z)
    else:
        lh = max(0.005, (h - gap * (layers - 1)) / layers)
    for i in range(layers):
        z = cz - h / 2 + lh / 2 + (lh + gap) * i
        add(f"{nm}·层{i + 1}", [cx, cy, z], [w, d, lh], col, rot_z=rot_z)


def _preset_panel(b, add):
    # 原语·贴面板：一块薄板贴面（卷帘门暗板、招牌、挡板、门片…）。rotX 管斜度、rotZ 管朝向。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [0.12, 2.4, 2.4])]
    col = b.get("color") or [0.7, 0.7, 0.7]
    emit = float(b["emit"]) if b.get("emit") is not None else 0.0
    nm = str(b.get("name") or "贴面")
    add(nm, [cx, cy, cz], [w, d, h], col, rot_x=b.get("rotX") or 0.0, rot_z=b.get("rotZ") or 0.0, emit=emit)


def _preset_screen_wall(b, add):
    # 别名·多格屏墙 = 外框（frame）+ 阵列（array）：暗色外框 + 一格格凸出的发光屏面、格间见缝。
    #   参数沿用旧版：center/size/cols/rows/color（外框色）/screenColor（屏面色）/emit。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, _d, h = [float(v) for v in (b.get("size") or [8, 0.6, 5])]
    frame_col = b.get("color") or [0.13, 0.14, 0.16]
    screen = b.get("screenColor") or [0.72, 0.86, 0.9]
    emit = float(b["emit"]) if b.get("emit") is not None else 1.0
    nm = str(b.get("name") or "屏墙")
    # 外框往前（-Y）压一点（沿用旧口径 cy-0.26），让框比屏面凸出、屏面嵌在框里。
    _preset_frame({**b, "name": nm + "·外框", "center": [cx, cy - 0.26, cz], "size": [w, 0.5, h],
                   "color": frame_col}, add)
    _preset_array({**b, "name": nm + "·屏", "center": [cx, cy, cz], "size": [w, 0.6, h],
                   "color": [0.07, 0.08, 0.09], "screenColor": screen, "emit": emit}, add)


def _preset_stall(b, add):
    # 摊位：柜体 + 台面 + 前垂布 + 台面上的果筐
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [3.4, 1.5, 0.95])]
    nm = str(b.get("name") or "摊位")
    add(f"{nm}·柜体", [cx, cy, cz + h * 0.47], [w * 0.97, d * 0.93, h * 0.88], [0.18, 0.16, 0.15])
    add(f"{nm}·台面", [cx, cy, cz + h], [w, d, 0.08], [0.28, 0.24, 0.2])
    add(f"{nm}·前垂布", [cx, cy - d / 2 + 0.02, cz + h * 0.5], [w * 1.01, 0.06, h * 1.1], b.get("clothColor") or [0.12, 0.24, 0.42])
    crates = max(0, int(b.get("crates") if b.get("crates") is not None else 5))
    warm = [[0.85, 0.55, 0.2], [0.8, 0.35, 0.2], [0.9, 0.7, 0.25], [0.75, 0.3, 0.25], [0.88, 0.6, 0.22], [0.82, 0.45, 0.18]]
    for i in range(crates):
        step = w / max(1, crates)
        add(f"{nm}·果筐{i + 1}", [cx - w / 2 + step * (i + 0.5), cy + d * 0.12, cz + h + 0.12],
            [max(0.2, step * 0.8), d * 0.45, 0.2], warm[i % len(warm)])


def _preset_hanging_row(b, add):
    # 别名·挂物一排 = row（orient="hang"）：一根横杆 + 下面挂 count 个（挂肉串、挂灯、挂瓶…）。
    _preset_row({**b, "orient": "hang"}, add)


def _preset_rollup_door(b, add):
    # 别名·卷帘门 = 贴面板（暗板）+ 叠层（几道横向门片）——贴在楼面上、用 rotZ 决定朝哪边。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    t, w, h = [float(v) for v in (b.get("size") or [0.12, 2.4, 2.4])]
    rot_z = b.get("rotZ") or 0.0
    dark = b.get("color") or [0.22, 0.22, 0.24]
    nm = str(b.get("name") or "卷帘门")
    _preset_panel({**b, "name": nm, "center": [cx, cy, cz], "size": [t, w, h], "color": dark, "rotZ": rot_z}, add)
    # 门片：6 道。用 stack 复刻旧门片口径（层厚 h/18、间距 h/6）：层数 6、缝 h/9、整体高 8h/9
    #   ⇒ 每片正好 h/18、首末正中对齐旧版（照等式算出来的，别手调）。
    _preset_stack({**b, "name": nm + "·门片", "center": [cx, cy, cz],
                   "size": [t * 1.35, w * 0.98, h * 8.0 / 9.0],
                   "layers": 6, "gap": h / 9.0, "color": [0.16, 0.16, 0.18], "rotZ": rot_z}, add)


def _preset_ac_unit(b, add):
    # 别名·空调外机 = 一个盒子 + 格栅（row 在正面立几根细条）——挂在楼面上，rotZ 决定朝哪边。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    t, w, h = [float(v) for v in (b.get("size") or [0.55, 0.9, 0.65])]
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "空调外机")
    add(nm, [cx, cy, cz], [t, w, h], b.get("color") or [0.58, 0.58, 0.6], rot_z=rot_z)
    # 格栅：在盒子**朝镜头那一面（-X）**用 row 立 4 根细条（杆沿 Y、条往上立）。
    _preset_row({**b, "name": nm + "·格栅", "center": [cx - t * 0.55, cy, cz - h * 0.5],
                 "size": [0.06, w * 0.86, 0.06], "count": 4, "itemSize": [t * 0.12, w * 0.16, h * 0.9],
                 "axis": "y", "orient": "up", "color": [0.4, 0.4, 0.42], "itemColor": [0.4, 0.4, 0.42],
                 "rotZ": rot_z}, add)


# 别名·台子/床（**台面 + 四条腿，台面底下是空的**）——2026-11-03 job-c47d50 实障：
#   解剖台/停尸床一律建成 0→0.75 的**实心方盒**，于是"她躲到台子底下 / 从台底爬出来"这段
#   在预演里根本没法演（人只能嵌在实心盒子里，渲出来是穿模）。参考图里的台子本来就是
#   "厚台面 + 四条腿、底下能过人"。形状归程序，尺寸/位置/颜色仍来自 agent。
def _preset_table(b, add):
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [0.8, 2.0, 0.75])]
    color = b.get("color") or [0.62, 0.65, 0.68]
    rot_z = float(b.get("rotZ") or 0.0)
    nm = str(b.get("name") or "台子")
    top = max(0.05, min(0.14, abs(h) * 0.2))          # 台面厚（≤0.14m，底下留出净空）
    leg = max(0.04, min(0.1, min(abs(w), abs(d)) * 0.09))
    a = math.radians(rot_z)

    def put(dx, dy, dz, sx, sy, sz, tag, col=None):
        # 偏移按 rotZ 转到世界（腿才不会转到台面外面去）
        wx = cx + dx * math.cos(a) - dy * math.sin(a)
        wy = cy + dx * math.sin(a) + dy * math.cos(a)
        add(nm + tag, [wx, wy, cz + dz], [sx, sy, sz], col or color, rot_z=rot_z)

    put(0.0, 0.0, h / 2.0 - top / 2.0, w, d, top, "·台面")
    lh = max(0.05, abs(h) - top)
    for dx, tx in ((-1, "左"), (1, "右")):
        for dy, ty in ((-1, "前"), (1, "后")):
            put(dx * (w / 2.0 - leg / 2.0 - 0.03), dy * (d / 2.0 - leg / 2.0 - 0.03),
                -h / 2.0 + lh / 2.0, leg, leg, lh, f"·腿{tx}{ty}")


def _preset_sofa(b, add):
    # 别名·沙发/长椅（用户 2026-10-21：「沙发弄的就不对，实在不行你弄个方块跟那示意我也能看出来」）：
    #   座面 + 靠背 + 两侧扶手 + 坐垫——一眼能认出是沙发，而不是一块方砖。
    #   靠背放在 **+Y 一侧**（默认开口朝 -Y＝朝门外/朝镜头）；要换朝向用 rotZ。
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    w, d, h = [float(v) for v in (b.get("size") or [1.8, 0.85, 0.8])]
    color = b.get("color") or [0.5, 0.25, 0.15]
    rot_z = b.get("rotZ") or 0.0
    nm = str(b.get("name") or "沙发")
    add(nm + "·座", [cx, cy, cz - h * 0.5 + h * 0.22], [w, d, h * 0.45], color, rot_z=rot_z)
    add(nm + "·靠背", [cx, cy + d * 0.42, cz - h * 0.5 + h * 0.48], [w, d * 0.16, h * 0.95], color, rot_z=rot_z)
    for sx, tag in ((-1, "左"), (1, "右")):
        add(nm + f"·扶手{tag}", [cx + sx * w * 0.44, cy, cz - h * 0.5 + h * 0.36], [w * 0.12, d, h * 0.72], color, rot_z=rot_z)
    c3 = _color3(color, (0.5, 0.25, 0.15))
    add(nm + "·坐垫", [cx, cy - d * 0.08, cz - h * 0.5 + h * 0.47], [w * 0.7, d * 0.7, h * 0.1],
        [min(1.0, c3[0] * 1.1), min(1.0, c3[1] * 1.1), min(1.0, c3[2] * 1.1)], rot_z=rot_z)


# 原语·带洞墙体（用户 2026-10-21 点名的那条：**该是门的地方必须真的空出来**）。
# 为什么要有（实测事故）：让 agent 自己拿几个盒子"拼一个门洞"，它就会把整面墙写成一块大方盒，
#   门洞位置被墙自己封死（job-ed4254「主楼外墙」14m×9m 整面横在门道上）。
#   所以把"开洞"收进程序：agent 只给**洞在哪、多宽多高**，墙段/过梁/窗下墙由程序拆——程序不会把洞封上。
# 规格：size=[墙宽(局部X), 墙厚(局部Y), 墙高]；openings=[{type,x,width,height,sill}]，
#   x＝洞中心相对墙中心、**沿墙走向的世界偏移**（后墙/前墙＝世界 X，左墙/右墙＝世界 Y；左负右正）；
#   sill＝洞底离墙底的高度（门默认 0，窗给 1.0 左右）。
def _wall_openings(b):
    # 把 openings 夹进墙内并按 x 排好（预设与门洞自检**共用这一份**，两边算出来的洞必须一模一样）。
    size = [float(v) for v in (b.get("size") or [4, 0.3, 3])]
    w, h = max(0.1, size[0]), max(0.1, size[2])
    # **openings.x 是"世界坐标里沿墙走向的偏移"，不是墙的局部 X**（2026-10-30 根因）：
    #   墙带 rotZ 时局部 X 与世界的左右是反的（后墙 180°、右墙 270°）。实测 job-88f313：
    #   后墙 rotZ=180、门洞写 x=-2（参考图上在墙的左半），按局部 X 处理 → 洞落在世界 x=+2
    #   （渲出来在画面右侧），而门扇在 x=-2（被埋进墙体里）→ 看着就是"门左右反了"。
    #   这里统一折算：局部 X 的世界单位向量＝(cos a, sin a)；墙沿世界 X 取 x 分量，沿世界 Y 取 y 分量。
    a = math.radians(float(b.get("rotZ") or 0.0))
    ux, uy = math.cos(a), math.sin(a)
    along_y = abs(uy) > abs(ux)
    ops = []
    for o in (b.get("openings") or []):
        try:
            ow = float(o.get("width") or 0.0)
            oh = float(o.get("height") or 0.0)
            ocx = float(o.get("x") or 0.0) * (uy if along_y else ux)
            sill = max(0.0, float(o.get("sill") or 0.0))
        except Exception:
            continue
        if ow <= 0 or oh <= 0:
            continue
        x0, x1 = max(-w / 2.0, ocx - ow / 2.0), min(w / 2.0, ocx + ow / 2.0)
        top = min(h, sill + oh)
        if x1 - x0 < 0.05 or top - sill < 0.05:
            continue
        kind = str(o.get("type") or "door")
        ops.append({"type": kind, "x0": x0, "x1": x1, "sill": sill, "top": top})
    ops.sort(key=lambda o: o["x0"])
    return ops


def _preset_wall(b, add):
    size = [float(v) for v in (b.get("size") or [4, 0.3, 3])]
    w, t, h = max(0.1, size[0]), max(0.05, size[1]), max(0.1, size[2])
    cx, cy, cz = [float(v) for v in (b.get("center") or [0, 0, 0])]
    rot_z = float(b.get("rotZ") or 0.0)
    color = b.get("color") or [0.8, 0.78, 0.72]
    trim = max(0.0, float(b.get("trim") if b.get("trim") is not None else 0.08))
    trim_col = b.get("trimColor") or color
    nm = str(b.get("name") or "墙")
    a = math.radians(rot_z)

    def put(label, dx, zc, sx, sz, depth, col):
        # 洞/墙段都在**墙的局部 X 轴**上排布；rotZ 把局部偏移旋到世界坐标（尺寸仍是局部轴）。
        add(f"{nm}·{label}", [cx + dx * math.cos(a), cy + dx * math.sin(a), zc], [sx, depth, sz], col, rot_z=rot_z)

    ops = _wall_openings(b)
    # ① 先按洞口把墙"切开"：只砌洞与洞之间的**实心墙段**——洞的位置程序从不砌墙，所以门洞一定通。
    cursor = -w / 2.0
    seg = 0
    for o in ops:
        if o["x0"] - cursor > 0.02:
            seg += 1
            put(f"墙段{seg}", (cursor + o["x0"]) / 2.0, cz, o["x0"] - cursor, h, t, color)
        cursor = max(cursor, o["x1"])
    if w / 2.0 - cursor > 0.02:
        seg += 1
        put(f"墙段{seg}", (cursor + w / 2.0) / 2.0, cz, w / 2.0 - cursor, h, t, color)
    # ② 每个洞：窗下墙（sill>0）、过梁（洞顶到墙顶）、门套/窗套（凸出墙面 0.05–0.3m）。
    for i, o in enumerate(ops):
        ow = o["x1"] - o["x0"]
        ox = (o["x0"] + o["x1"]) / 2.0
        if o["sill"] > 0.02:
            put(f"窗下墙{i + 1}", ox, cz - h / 2.0 + o["sill"] / 2.0, ow, o["sill"], t, color)
        if h - o["top"] > 0.02:
            put(f"过梁{i + 1}", ox, cz + h / 2.0 - (h - o["top"]) / 2.0, ow, h - o["top"], t, color)
        if trim > 0.005:
            jh = o["top"] - o["sill"]
            depth = t + 2.0 * trim
            put(f"套左{i + 1}", o["x0"] - trim / 2.0, cz - h / 2.0 + o["sill"] + jh / 2.0, trim, jh, depth, trim_col)
            put(f"套右{i + 1}", o["x1"] + trim / 2.0, cz - h / 2.0 + o["sill"] + jh / 2.0, trim, jh, depth, trim_col)
            put(f"套上{i + 1}", ox, cz - h / 2.0 + o["top"] + trim / 2.0, ow + 2.0 * trim, trim, depth, trim_col)
            if o["sill"] > 0.02:
                put(f"窗台{i + 1}", ox, cz - h / 2.0 + o["sill"] - 0.03, ow + 2.0 * trim, 0.06, depth + 0.06, trim_col)


# 原语（6 个，能用它们拼出大多数物件）：frame / array / row / stack / panel / wall（带门洞窗洞）。
# 别名（6 个，把常见物件一步到位）：screen-wall（=frame+array）、stall（柜体+台面+垂布+果筐）、
#   hanging-row（=row）、rollup-door（=panel+stack）、ac-unit（=盒子+row）、sofa（座面+靠背+扶手+坐垫）。
_PRESETS = {
    "frame": _preset_frame,
    "array": _preset_array,
    "row": _preset_row,
    "stack": _preset_stack,
    "panel": _preset_panel,
    "wall": _preset_wall,
    "screen-wall": _preset_screen_wall,
    "stall": _preset_stall,
    "hanging-row": _preset_hanging_row,
    "rollup-door": _preset_rollup_door,
    "ac-unit": _preset_ac_unit,
    "sofa": _preset_sofa,
    "table": _preset_table,
}


def _group_bbox(objects):
    import mathutils
    lo = [1e9, 1e9, 1e9]
    hi = [-1e9, -1e9, -1e9]
    for o in objects:
        if o.type not in {"MESH", "CURVE", "SURFACE", "META"}:
            continue
        for corner in o.bound_box:
            w = o.matrix_world @ mathutils.Vector(corner)
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
    return lo, hi


def _eval_bbox(objects):
    # 量**实际看得见的几何**（套上动作之后的求值结果），不是"绑定姿势"的包围盒。
    #   带骨骼的模型这两者差很多：HVGirl 的绑定姿势包围盒比真人高一大截，按它缩放人就成了小孩。
    dg = bpy.context.evaluated_depsgraph_get()
    lo = [1e9, 1e9, 1e9]
    hi = [-1e9, -1e9, -1e9]
    for o in objects:
        if o.type != "MESH":
            continue
        try:
            ev = o.evaluated_get(dg)
            me = ev.to_mesh()
        except Exception:
            continue
        if me is None:
            continue
        mw = ev.matrix_world
        for v in me.vertices:
            w = mw @ v.co
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
        try:
            ev.to_mesh_clear()
        except Exception:
            pass
    if lo[0] > hi[0]:                      # 求值拿不到网格 → 退回绑定姿势的包围盒
        return _group_bbox(objects)
    return lo, hi


def _import_glb(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    bpy.context.view_layer.update()
    return [o for o in bpy.data.objects if o not in before]


# ── 货架类家具：**拼接，不拉伸**（用户 2026-10-28 实障：货架被拉成一面横墙）──
#   Blender 对家具是"按盒体尺寸非均匀缩放"，一个 3.33m×0.6m×3m 的盒子会把 0.4m 宽的书柜
#   横向拉 8 倍、纵向拉 3 倍 → 渲染出来就是一面实心墙（还会挡住机位）。
#   正确做法：模型**等比**放到盒体高度，然后沿盒体长边/短边**复制若干份**把盒子填满——
#   一排看着是"一排货架"，而不是"一整面墙"。
_RACK_RE = re.compile(r"(货架|置物架|储物架|储物柜|层架|书架|书柜|柜|架子|shelf|bookcase|rack|cabinet)", re.I)


def _is_rack_asset(name, path):
    return bool(_RACK_RE.search(str(name or ""))) or bool(_RACK_RE.search(os.path.basename(str(path or ""))))


def _clone_asset_hierarchy(root):
    # 复制一整棵资产树（root + 所有后代）；网格/材质数据**共享**，只复制对象与变换。
    #   货架是静态模型（无骨骼/动作），共享数据安全。
    #   注意：Object.copy() **会保留 parent**——复制出来会立刻挂回原树，导致第二次遍历时把副本也当原对象。
    #   所以先把副本的 parent 清掉、用**快照**（children 列表）遍历，再按快照重建父子关系。
    children = list(root.children_recursive)
    new = root.copy()
    new.data = None
    new.name = root.name + "-copy"
    new.parent = None
    bpy.context.scene.collection.objects.link(new)
    mapping = {}
    for child in children:
        c = child.copy()
        try:
            c.data = child.data
        except Exception:
            c.data = None
        c.parent = None
        c.matrix_world = child.matrix_world.copy()
        bpy.context.scene.collection.objects.link(c)
        mapping[child] = c
    for child in children:
        c = mapping[child]
        p = child.parent
        if p in mapping:
            c.parent = mapping[p]
        elif p is root:
            c.parent = new
        else:
            c.parent = None
        c.matrix_parent_inverse = child.matrix_parent_inverse.copy()
        c.matrix_basis = child.matrix_basis.copy()
    new.rotation_euler = root.rotation_euler.copy()
    new.scale = root.scale.copy()
    new.location = root.location.copy()
    return new


def _is_helper(o):
    # Blender 的 glTF 导入器会给**骨骼**生成一个显示用的球（对象名 Icosphere，被骨骼当 custom shape 用）；
    #   它不是模型的一部分，量包围盒时必须排掉（否则人会被缩到很小、或者浮空）。
    if o.type == "MESH" and o.hide_render and o.hide_viewport:
        return True
    for arm in bpy.data.objects:
        if arm.type != "ARMATURE":
            continue
        for pb in arm.pose.bones:
            if pb.custom_shape is o:
                return True
    return False


def _body(imported):
    # 量"这个人"用哪一堆网格：**有骨骼（ARMATURE）时只量它这一支**——
    #   有些模型（如 CesiumMan）额外带了个无关的球体，一起量会把包围盒撑大 → 缩放和落地全歪。
    objs = [o for o in imported if not _is_helper(o)]
    arms = [o for o in objs if o.type == "ARMATURE"]
    if not arms:
        return objs
    keep = set()
    for a in arms:
        keep.add(a)
        for o in a.children_recursive:
            keep.add(o)
    return [o for o in objs if o in keep]


def _has_texture(objs):
    # 模型"自带外观"吗？三种都算，**缺一种就会被我们按角色配色整个盖掉**（人就成一块纯色了）：
    #   ① 贴图；② 顶点色（低模常用）；③ **材质基色不是默认灰**（Mixamo 低模常给每个部位一个纯色材质）。
    for o in objs:
        if o.type != "MESH":
            continue
        try:
            if len(o.data.color_attributes) > 0:
                return True
        except Exception:
            pass
        for m in (o.data.materials or []):
            if not m or not m.use_nodes:
                continue
            for n in m.node_tree.nodes:
                if n.bl_idname == "ShaderNodeTexImage" and n.image:
                    return True
                if n.bl_idname in {"ShaderNodeVertexColor", "ShaderNodeAttribute"}:
                    return True
                if n.bl_idname == "ShaderNodeBsdfPrincipled":
                    c = n.inputs["Base Color"].default_value
                    if any(abs(float(c[i]) - 0.8) > 0.06 for i in range(3)):
                        return True
    return False


def _apply_tint(objs, name, color):
    # **没贴图的模型 → 按这个角色的配色上色**（人形模型多半是灰白素模；不上色几个角色就分不清谁是谁）。
    m = _material(name + "·tint", color, rough=0.65)
    for o in objs:
        if o.type == "MESH":
            o.data.materials.clear()
            o.data.materials.append(m)


def _norm_action(name):
    # 动作名规范化：去掉 Blender 导入时加的 `_Rig` 后缀和 `.001` 这种重名后缀，好做"精确匹配"。
    n = str(name or "").lower()
    n = n.rsplit(".", 1)[0] if n.rsplit(".", 1)[-1].isdigit() else n
    return n[:-4] if n.endswith("_rig") else n


def _apply_pose(arms, actions, pose_name=None, at=0.5):
    # 给人物套上**模型自带的动作**（有就套）：白模里人也该**站得自然**，而不是张着手臂的 T-pose；
    #   套上之后打开 .blend 按空格还能看动作。挑法：**精确名 > 前缀 > 名字里带 idle > 最长的那条**。
    #   （别只用子串：`Idle_Loop` 会被 `Crouch_Idle_Loop` 抢先命中，人就蹲下了。）
    #   **只在"这个模型自己带来的动作"里挑**（否则会给 A 套上 B 的动作）。
    acts = [a for a in (actions or []) if a]
    if not acts or not arms:
        return None
    pick = None
    want = _norm_action(pose_name)
    if want:
        pick = next((a for a in acts if _norm_action(a.name) == want), None)
        if pick is None:
            pick = next((a for a in acts if _norm_action(a.name).startswith(want)), None)
        if pick is None:
            pick = next((a for a in acts if want in _norm_action(a.name)), None)
    if pick is None:
        pick = next((a for a in acts if _norm_action(a.name).startswith("idle")), None)
    if pick is None:
        pick = max(acts, key=lambda a: (a.frame_range[1] - a.frame_range[0]))
    f0, f1 = float(pick.frame_range[0]), float(pick.frame_range[1])
    for arm in arms:
        if arm.animation_data is None:
            arm.animation_data_create()
        arm.animation_data.action = pick
    return {"action": pick.name, "start": f0, "end": f1, "frame": f0 + (f1 - f0) * float(at)}


def _drop_helpers(objs):
    # Blender 的 glTF 导入器会给**骨骼**造一个显示用的小球（对象名 Icosphere，塞在 glTF_not_exported 集合里，
    #   并挂成每根骨骼的 custom shape）。**它不是模型的一部分**：留着会在视图和渲染里露出来（之前渲图顶上那块黑的就是它）。
    #   只"隐藏"不够稳（集合/对象的隐藏状态容易在别处被翻出来），这里**直接删掉**，顺手清掉那个空集合。
    keep = []
    for o in objs:
        if _is_helper(o):
            try:
                bpy.data.objects.remove(o, do_unlink=True)
            except Exception:
                pass
        else:
            keep.append(o)
    for c in list(bpy.data.collections):
        if c.name.startswith("glTF_not_exported") and not c.objects and not c.children:
            try:
                bpy.data.collections.remove(c)
            except Exception:
                pass
    return keep


def _freeze_pose(objects):
    # 把**当前姿态**烘进网格并去掉骨架（用户 2026-10-23：躺/趴的人整段保持不动）。
    #   为什么要烘：动作库里没有"躺"的循环动作；留着骨架的话，预演视频那一侧只要套/清动作，
    #   骨骼就会退回站姿（实测：躺的人变成"站在台面上、腿伸出画面"）。烘成静态网格后，谁都没法再把它拉起来。
    dg = bpy.context.evaluated_depsgraph_get()
    bpy.context.view_layer.update()
    arms = []
    kept = []
    frozen = 0
    for o in list(objects):
        if o.type == "ARMATURE":
            arms.append(o)
            continue
        kept.append(o)
        if o.type != "MESH":
            continue
        try:
            mw = o.matrix_world.copy()
            ev = o.evaluated_get(dg)
            me = bpy.data.meshes.new_from_object(ev, preserve_all_data_layers=True, depsgraph=dg)
            o.modifiers.clear()
            o.data = me
            o.parent = None
            o.matrix_world = mw
            frozen += 1
        except Exception as error:
            print("FREEZE-FAIL", o.name, error)
    for a in arms:
        try:
            bpy.data.objects.remove(a, do_unlink=True)
        except Exception as error:
            print("FREEZE-ARM-FAIL", a.name, error)
    print("FROZEN", frozen, "meshes; removed", len(arms), "armatures")
    return kept


def _point_bone(pb, target_world):
    # 把一根骨骼的"朝向"（局部 +Y）指到世界坐标里的某点——用来把手臂收到身体两侧（不依赖具体绑定轴向）。
    #   **只做"最小旋转"**（当前朝向 → 目标朝向的四元数差）：这样骨骼的**滚转（扭手/膝盖朝哪）保持原样**。
    #   以前是用固定的 up 向量重建整套旋转矩阵 → 左右两侧的 roll 变成同一个世界方向，
    #   实测（用户 2026-10-23）"一只胳膊外翻、一只内翻，两条腿朝同一边翻"。
    import mathutils
    m = pb.matrix.copy()
    head = m.to_translation()
    cur = m.to_quaternion() @ mathutils.Vector((0.0, 1.0, 0.0))
    d = mathutils.Vector(target_world) - head
    if d.length < 1e-6 or cur.length < 1e-6:
        return
    cur.normalize()
    d.normalize()
    q = cur.rotation_difference(d)
    rot = q.to_matrix().to_4x4() @ m.to_3x3().to_4x4()
    rot.translation = head
    pb.matrix = rot


def _relax_arms(arm, side_offset=0.14):
    # **尸体式平躺**（用户 2026-10-23）：动作库的倒地动作（Death01）收尾时双手会举到头顶/摊开，
    #   下游视频模型会照着这个姿势编。这里把两条手臂**收到身体两侧、指向脚的方向**（略向外偏，避免插进躯干），
    #   腿保持倒地动作的姿势。判据只用手臂/髋骨的世界坐标，不假设绑定的旋转轴。
    #   2026-10-23 二次调：外偏量 0.10 → 0.22 —— 太小的时候两条小臂贴着身体、双手并在胯前，看着像"被绑起来"。
    import mathutils
    bones = arm.pose.bones
    hips = bones.get("DEF-hips") or bones.get("hips")
    if hips is None:
        return False
    hip_pos = hips.matrix.to_translation()          # 统一用**骨架空间**（pb.matrix 就是骨架空间）
    # 躯干朝向（肩 → 髋）＝"往脚的方向"
    shoulder = bones.get("DEF-spine.003") or bones.get("DEF-spine.002")
    if shoulder is None:
        return False
    shoulder_pos = shoulder.matrix.to_translation()
    down = (hip_pos - shoulder_pos)
    if down.length < 1e-6:
        return False
    down.normalize()
    side = down.cross(mathutils.Vector((0.0, 0.0, 1.0)))
    if side.length < 1e-6:
        side = mathutils.Vector((1.0, 0.0, 0.0))
    side.normalize()
    touched = 0
    for suffix, sign in ((".L", 1.0), (".R", -1.0)):
        upper = bones.get("DEF-upper_arm" + suffix)
        fore = bones.get("DEF-forearm" + suffix)
        hand = bones.get("DEF-hand" + suffix)
        if upper is None:
            continue
        up_head = upper.matrix.to_translation()
        # 目标：从肩出发、朝脚的方向 + 略微向外
        t_up = up_head + (down * 0.32 + side * (side_offset * sign))
        _point_bone(upper, t_up)
        bpy.context.view_layer.update()
        if fore is not None:
            f_head = fore.matrix.to_translation()
            _point_bone(fore, f_head + (down * 0.26 + side * (side_offset * 0.8 * sign)))
            bpy.context.view_layer.update()
        if hand is not None:
            h_head = hand.matrix.to_translation()
            _point_bone(hand, h_head + down * 0.10)
            bpy.context.view_layer.update()
        touched += 1
    # 腿也伸直（倒地动作收尾常有一条腿屈膝/外翻——尸体不该是那个姿势）：大腿/小腿/脚顺着"往脚的方向"摆直。
    for suffix, sign in ((".L", 1.0), (".R", -1.0)):
        thigh = bones.get("DEF-thigh" + suffix)
        shin = bones.get("DEF-shin" + suffix)
        foot = bones.get("DEF-foot" + suffix)
        if thigh is None:
            continue
        _point_bone(thigh, thigh.matrix.to_translation() + (down * 0.42 + side * (0.045 * sign)))
        bpy.context.view_layer.update()
        if shin is not None:
            _point_bone(shin, shin.matrix.to_translation() + down * 0.42)
            bpy.context.view_layer.update()
        if foot is not None:
            _point_bone(foot, foot.matrix.to_translation() + down * 0.14)
            bpy.context.view_layer.update()
        touched += 1
    return touched > 0


def _bake_sit_straight(arm, actions, name="Sit_Legs_Straight", at=0.5):
    # **程序姿势「坐在台面/地面上、双腿伸直平放」**（用户 2026-11-08）：
    #   用户原话：「不是坐在台沿——坐台沿是弯着腿的；直接坐在台面上，应该和坐在地上一个效果」。
    #   动作库只有"坐椅子"（大腿水平、小腿垂下、脚悬空：实测髋在根上方 0.68m、脚离"地"0.28m），
    #   没有"坐在地上两腿平摊"。做法：
    #     ① 以 Sitting_Idle_Loop 的坐姿为底（有现成的"坐下"身形，比从 T-pose 硬掰自然）；
    #     ② 两条**小腿顺着大腿方向**掰直（膝盖伸直）、脚背放平 → 两腿平摊在身前；
    #     ③ 整体**下沉到髋关节≈骨架原点上方 0.10m**（臀部落座的厚度）——于是调用方按
    #        "承载面高度"放人时，人是**坐在承载面上**，不会像坐椅子那样浮在半空；
    #     ④ 烘成一条静态 action（第 1、12 帧同姿势），挂在一条**静音** NLA 轨道上：
    #        白模静帧仍用默认 idle，预演（previsvideo._apply_blocking）按动作名从"这个骨架自己的动作"里取到它。
    #   只在"同一个骨架、同一份动作列表"里操作，绝不碰别的角色（同名动作会带 .001 后缀）。
    import mathutils
    if arm is None:
        return None
    # 隐藏的对象在 depsgraph 里**不求值**（姿势会停在存盘那一帧）→ 先解除隐藏，量到的/摆出来的才是当下的。
    try:
        for o in [arm] + list(arm.children_recursive):
            o.hide_viewport = False
            try:
                o.hide_set(False)
            except Exception:
                pass
    except Exception:
        pass
    # **原始动作要在改姿势之前记下来**：下面第一件事就是把骨架套成 Sitting_Idle_Loop 作底，
    #   若等到烘焙时再记 `prev`，记到的已经是坐姿了 —— 还原回去就是"所有人坐着"
    #   （用户 2026-11-14 报障「人物怎么都是坐姿」的根因）。
    orig_ad = arm.animation_data or arm.animation_data_create()
    orig_action = orig_ad.action
    orig_slot = getattr(orig_ad, "action_slot", None)
    info = _apply_pose([arm], actions, "Sitting_Idle_Loop", at) or _apply_pose([arm], actions, "Sitting_Enter", at)
    if info is None:
        print("SIT-STRAIGHT-SKIP 没有坐姿动作可作底")
        return None
    bpy.context.scene.frame_set(int(info["frame"]))
    bpy.context.view_layer.update()
    bones = arm.pose.bones
    straight = 0
    for suffix in (".L", ".R"):
        thigh = bones.get("DEF-thigh" + suffix)
        shin = bones.get("DEF-shin" + suffix)
        foot = bones.get("DEF-foot" + suffix)
        if thigh is None or shin is None:
            continue
        thigh_vec = shin.matrix.to_translation() - thigh.matrix.to_translation()
        if thigh_vec.length < 1e-6:
            continue
        thigh_dir = thigh_vec.normalized()          # 大腿指向（＝膝盖该往哪边伸）
        shin_len = max(1e-4, float((shin.tail - shin.head).length))
        _point_bone(shin, shin.matrix.to_translation() + thigh_dir * shin_len)
        bpy.context.view_layer.update()
        if foot is not None:
            foot_len = max(1e-4, float((foot.tail - foot.head).length))
            up = mathutils.Vector((0.0, 0.0, 1.0))
            _point_bone(foot, foot.matrix.to_translation() + thigh_dir * foot_len + up * (foot_len * 0.25))
            bpy.context.view_layer.update()
        straight += 1
    # 整体下沉：髋关节落到"座面 + 0.10m"（臀部是有厚度的，直接按髋关节对齐会陷进台面）。
    drop = 0.0
    hips = bones.get("DEF-hips") or bones.get("hips")
    root_bone = bones.get("root")
    if hips is not None and root_bone is not None:
        drop = float(hips.matrix.to_translation().z) - 0.10
        if abs(drop) > 1e-4:
            m = root_bone.matrix.copy()
            m.translation.z -= drop
            root_bone.matrix = m
            bpy.context.view_layer.update()
    ad = arm.animation_data or arm.animation_data_create()
    prev = orig_action
    # **Blender 4.4+ 的 action slot**：只换 action 不换 slot，骨架会停在"上一帧的姿势"上——
    #   实测后果：`_bake_sit_straight` 把所有人摆成坐姿后切回 idle，slot 没跟着回去，**整场假人全坐着**
    #   （用户 2026-11-14 报障「人物怎么都是坐姿」）。这里把旧 slot 记下来，结束时原样还回去。
    prev_slot = orig_slot
    act = bpy.data.actions.new(name)
    ad.action = act
    try:
        if hasattr(act, "slots"):
            if not len(act.slots):
                act.slots.new(id_type="OBJECT", name=arm.name)
            ad.action_slot = act.slots[0]
    except Exception as error:
        print("SIT-STRAIGHT-SLOT-FAIL", error)
    for frame in (1, 12):
        bpy.context.scene.frame_set(frame)
        try:
            for pb in arm.pose.bones:
                pb.keyframe_insert("location", frame=frame, group=pb.name)
                if pb.rotation_mode == "QUATERNION":
                    pb.keyframe_insert("rotation_quaternion", frame=frame, group=pb.name)
                else:
                    pb.keyframe_insert("rotation_euler", frame=frame, group=pb.name)
                pb.keyframe_insert("scale", frame=frame, group=pb.name)
        except Exception as error:
            print("SIT-STRAIGHT-KEY-FAIL", error)
    ad.action = prev
    # 把 action slot 一并还回去（见上面的注释）：只还 action 不还 slot，姿势会冻在坐姿上。
    try:
        if prev is not None and hasattr(ad, "action_slot"):
            slots = getattr(prev, "slots", None)
            if prev_slot is not None:
                ad.action_slot = prev_slot
            elif slots is not None and len(slots):
                ad.action_slot = slots[0]
    except Exception as error:
        print("SIT-STRAIGHT-SLOT-RESTORE-FAIL", error)
    # 还回 action 之后**必须强制重算一次**：烘焙时手动改过 pose.bones，而"设成同一个帧"不会触发重算，
    #   骨架就停在坐姿上（用户 2026-11-14「人物怎么都是坐姿」）。先跳一帧再跳回来。
    try:
        cur = int(bpy.context.scene.frame_current)
        bpy.context.scene.frame_set(cur + 1)
        bpy.context.scene.frame_set(cur)
        bpy.context.view_layer.update()
    except Exception as error:
        print("SIT-STRAIGHT-REFRESH-FAIL", error)
    try:
        track = ad.nla_tracks.new()
        track.name = "PROGRAM-" + name
        track.strips.new(name, 1, act)
        track.mute = True
    except Exception as error:
        print("SIT-STRAIGHT-TRACK-FAIL", error)
    print("SIT-STRAIGHT-BAKED", arm.name, name, "legs", straight, "drop", round(drop, 3))
    return act


def _roll_supine(objects):
    # Death01 的末帧是**趴着**的（用户 2026-10-23：「人物还是朝下的」）→ 沿**身体长轴**翻 180°，翻成仰躺。
    #   长轴＝放倒之后水平包围盒更长的那一根；绕它转 180° 只把肚子翻上来，不改变"躺在哪儿、头朝哪"。
    import mathutils
    lo, hi = _eval_bbox(_body(objects))
    if lo[0] > hi[0]:
        return objects
    axis = "X" if (hi[0] - lo[0]) >= (hi[1] - lo[1]) else "Y"
    pivot = mathutils.Vector(((lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0))
    rot = mathutils.Matrix.Translation(pivot) @ mathutils.Matrix.Rotation(math.radians(180.0), 4, axis) @ mathutils.Matrix.Translation(-pivot)
    for o in list(objects):
        if o.parent is not None:
            continue
        o.matrix_world = rot @ o.matrix_world
    bpy.context.view_layer.update()
    return objects


def _roll_body_world(objects, deg=180.0):
    # **放倒之后**绕身体长轴翻 `deg` 度（仰面 ↔ 趴着）。
    #   与 _roll_supine 同一判据（长轴＝水平包围盒更长的那一根），区别是**不受父子关系限制**：
    #   这里人已经挂到 root 下（root 上带着 -90° 放倒角），_roll_supine 会因为 parent 非空跳过全部网格。
    #   为什么需要（用户 2026-10-24 报障）：姿势库素模放倒后渲出来是**趴着**（看见背和臀），
    #   翻 180° 只把肚子翻上来，不改变"躺在哪、头朝哪"。
    #   `deg` 由躺姿校正档案给（见 LIE_FIX_DEFAULTS）：0＝不翻（趴姿），180＝仰面。
    import mathutils
    if abs(deg) < 1e-6:
        return 0
    lo, hi = _eval_bbox(_body(objects))
    if lo[0] > hi[0]:
        return 0
    axis = "X" if (hi[0] - lo[0]) >= (hi[1] - lo[1]) else "Y"
    pivot = mathutils.Vector(((lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0))
    rot = (mathutils.Matrix.Translation(pivot)
           @ mathutils.Matrix.Rotation(math.radians(float(deg)), 4, axis)
           @ mathutils.Matrix.Translation(-pivot))
    for o in _body(objects):
        o.matrix_world = rot @ o.matrix_world
    bpy.context.view_layer.update()
    return 1


def _lie_fix_for(pose, lie_fix, cache):
    # 取这个躺姿的**校正参数**：档案里有就照档案（`from="档案"`），没有就按默认口径推（`from="现推"`，
    #   推完由 main 写回档案）。`cache` 用来避免同一个姿势在多角色上重复打印"现推"。
    name = str(pose or "").strip()
    rec = ((lie_fix or {}).get("poses") or {}).get(name)
    base = LIE_FIX_DEFAULTS.get(name) or {
        "rotX": -90.0,
        "rollDeg": 180.0 if name.lower().startswith("lie_sup") else 0.0,
        "relaxArms": True, "sideOffset": 0.22, "contactPct": 0.05,
    }
    if not isinstance(rec, dict):
        params, source = dict(base), "现推"
    else:
        params, source = dict(base), "档案"
        for k in ("rotX", "rollDeg", "relaxArms", "sideOffset", "contactPct"):
            if rec.get(k) is not None:
                params[k] = rec[k]
    params["rotX"] = float(params["rotX"])
    params["rollDeg"] = float(params["rollDeg"])
    params["sideOffset"] = float(params["sideOffset"])
    params["contactPct"] = max(0.0, min(0.5, float(params["contactPct"])))
    params["relaxArms"] = bool(params["relaxArms"])
    cache[name] = {**params, "from": source}
    return params, source


def _place_asset(path, name, center, size, rot_z=0.0, fit="height", tint=None, pose=None, force_tint=False,
                 lie=False, ground_z=None, lie_fix=None, lie_cache=None):
    # 用**下载的模型**占位：导入 → 套动作 → 归一化（脚/底落到地面上、按目标高度等比缩放）→ 摆到 (x,y) → 转朝向。
    # 缩放与旋转都绕**模型底面中心**做，所以"脚站在 slot 上、朝向 heading"是准的。
    # lie=True（用户 2026-10-23）：躺/趴——把人形**整体放倒 90°（绕 X）**，再按实测包围盒把背面贴到承载面
    #   （ground_z，默认取 center.z）；躺的人**不出"倒下"过程**，就保持这个静态姿势。
    #   **放倒角/纠偏滚转/收臂参数一律取自躺姿校正档案**（`lie_fix`，用户 2026-10-25）：
    #   以前这些常量散在函数里、每次运行时现推，调好的结果留不下来。
    import mathutils
    fix = None
    fix_source = ""
    if lie:
        fix, fix_source = _lie_fix_for(pose, lie_fix, lie_cache if lie_cache is not None else {})
    try:
        before_actions = set(bpy.data.actions)
        imported = _import_glb(path)
    except Exception as error:      # 导入失败 → 如实返回 None，调用方退回参数化体量
        print("ASSET-IMPORT-FAIL", path, error)
        return None
    if not imported:
        return None
    new_actions = [a for a in bpy.data.actions if a not in before_actions]
    imported = _drop_helpers(imported)
    if not imported:
        return None
    if tint and (force_tint or not _has_texture(imported)):
        # force_tint：素模（如动作库里的 Mannequin，整身一个米色）**按角色配色刷**——不然几个角色长得一模一样。
        _apply_tint(imported, name, tint)
    # **先套动作再量尺寸**：量的是"套上动作之后实际看得见的几何"（见 _eval_bbox）。
    arms = [o for o in imported if o.type == "ARMATURE"]
    for arm in arms:
        # 骨骼的**显示**收拾干净：①这套模型的骨骼在**局部空间是厘米级**（骨头几千单位长），画出来是一副
        #   撑满视口的大骨架（"抽象版海星"）；②导入器还默认把它画在所有模型**前面**。
        #   所以：**视图里直接隐藏**（eye，不是 monitor——monitor 会把骨架变形一起关掉），渲染不受影响。
        arm.show_in_front = False
        try:
            arm.data.display_type = "WIRE"
        except Exception:
            pass
        try:
            arm.hide_set(True)
        except Exception:
            arm.hide_viewport = True
    # **先量"站姿身高"，再摆真姿势**（用户 2026-10-15 指出：蹲着的被放大成了巨人）：
    #   缩放基准必须用**站着的高度**——否则"蹲姿只有 1.1m"会被当成"这人 1.1m 高"，按目标身高一放，人就成了巨人。
    ref_h = 0.0
    ref = _apply_pose(arms, new_actions, "tpose") or _apply_pose(arms, new_actions, "idle") if arms else None
    if ref:
        bpy.context.scene.frame_set(int(ref["frame"]))
        bpy.context.view_layer.update()
        rlo, rhi = _eval_bbox(_body(imported))
        ref_h = max(0.0, rhi[2] - rlo[2])
    info = _apply_pose(arms, new_actions, None if lie else pose) if arms else None
    # 躺/趴：**不用动作库的倒地动作**（Death01 的末帧是"趴着 + 四肢蜷着"，想变仰躺得先翻转、再一根根掰四肢，
    #   怎么摆都别扭——用户 2026-10-23：「这个动作太扯淡了，去找个素材」）。改成干净的做法：
    #   **以 T-pose 为基准 → 整体放倒 90°（root，见下）→ 用 _relax_arms 把双臂收到身侧、双腿摆直**，
    #   得到"仰面、双臂贴身体、腿伸直"的躺姿；整套只依赖骨骼世界坐标，不依赖任何具体动作。
    lie_rigid = False
    if lie and arms:
        lie_rigid = True
        tpose = _apply_pose(arms, new_actions, "tpose")
        if tpose:
            info = tpose
    if info:
        bpy.context.scene.frame_set(int(info["frame"]))
        bpy.context.view_layer.update()
    # 躺/趴：把"摆好"的那一帧**烘成静态网格**（见 _freeze_pose 头注）——之后不再有骨架/动作，整段就是这个姿势。
    if lie and info:
        if arms and fix.get("relaxArms"):
            try:
                _relax_arms(arms[0], side_offset=float(fix["sideOffset"]))
            except Exception as error:
                print("RELAX-ARMS-FAIL", error)
        imported = _freeze_pose(imported)
        arms = []
        # lie_rigid 靠 root 的 -90° 放倒（仰面）；非 rigid 的路径留作兜底，翻成仰躺。
        if not lie_rigid:
            try:
                _roll_supine(imported)
            except Exception as error:
                print("ROLL-SUPINE-FAIL", error)
    top = [o for o in imported if o.parent is None]
    root = bpy.data.objects.new(name + "·asset", None)
    bpy.context.scene.collection.objects.link(root)
    for o in top:                    # 挂到 root 下（保持世界变换）
        mw = o.matrix_world.copy()
        o.parent = root
        o.matrix_world = mw
    bpy.context.view_layer.update()
    # **量的是"这个人/这个体的所有网格"**（不能只看顶层对象）：Kenney 的人物 GLB 顶层是个空物体（EMPTY），
    #   网格挂在它下面——只看顶层就会量出空盒子 → 缩放算出天文数字（或直接判失败）。
    lo, hi = _eval_bbox(_body(imported))
    if lo[0] > hi[0]:
        return None
    cx, cy = (lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0
    for o in top:                    # 把"底面中心"挪到 root 原点
        w = o.matrix_world.copy()
        w.translation = w.translation - mathutils.Vector((cx, cy, lo[2]))
        o.matrix_world = w
    bpy.context.view_layer.update()
    posed_h = max(1e-4, hi[2] - lo[2])
    model_h = ref_h if ref_h > 0.05 else posed_h     # **缩放基准＝站姿身高**（量不到才退回当前姿势高度）
    target_h = max(0.05, float(size[2]))
    k = target_h / model_h
    # 货架类家具：**等比缩放 + 复制拼接**（不拉伸成墙，见 _is_rack_asset 头注）。
    tile = bool(fit == "ground" and not lie and _is_rack_asset(name, path))
    if fit == "ground":
        # **家具/建筑这类"按体量占位"的模型：按 [X, Y, Z] 分别缩放**（用户 2026-10-23）。
        #   以前只按高度等比缩放 → 让 agent 写 9m 长的货架，实际只得到 1m 的小柜子、方向还是模型自带的那一边
        #   （用户看到"货架横着放、和停尸床不是一个方向"）。按请求的尺寸拉伸后，长轴方向就与清单一致。
        #   **例外**：货架/柜（tile=True）不拉伸，改用等比缩放 + 复制（否则会变成一面实心墙）。
        fx = max(1e-4, hi[0] - lo[0])
        fy = max(1e-4, hi[1] - lo[1])
        root.scale = (k, k, k) if tile else (max(1e-3, float(size[0]) / fx), max(1e-3, float(size[1]) / fy), k)
    else:
        root.scale = (k, k, k)
    # 朝向：与**参数化人形代理**同一套口径——rotZ 0＝朝 +Y、90＝朝 +X、180＝朝 -Y、270＝朝 -X。
    #   站着的人形**原身朝 -Y**，要补 180°，故用 -(rotZ-180)。
    #   **躺着的不能再补这 180°**：整体已绕 X 放倒 -90°，头/脚方向相对"朝向"是反的；补了 180° 就成"头冲镜头"
    #   （实测 rotZ=0 → 头朝 +Y＝房间内侧；rotZ=180 → 头冲镜头）。故躺着用 -(rotZ)。
    z_deg = float(rot_z or 0.0)
    if lie and lie_rigid:
        # 放倒角也取自档案（默认 -90°＝仰面/趴面朝上/下，绕身体长轴的 180° 纠偏在下面单独做）。
        root.rotation_euler = (math.radians(float(fix["rotX"])), 0.0, -math.radians(z_deg))
    else:
        root.rotation_euler = (0.0, 0.0, -math.radians(z_deg - 180.0))
    bpy.context.view_layer.update()
    # **仰躺要翻成脸朝上**（用户 2026-10-24 报障：白模里人是趴着的，看见的是背和臀）：
    #   姿势库素模放倒后是趴姿 → 沿身体长轴翻 `rollDeg`（档案里 Lie_Supine=180、Lie_Prone=0）。
    if lie and lie_rigid:
        try:
            _roll_body_world(imported, float(fix.get("rollDeg") or 0.0))
        except Exception as error:
            print("ROLL-SUPINE-FAIL", error)
    if lie:
        # 放倒后**重新量一次**：身体中心对到 (x,y)；贴面高度取**身体竖向分布的第 10 百分位**，不是"最低点"——
        #   最低点常常是脚跟/手指尖，按它对齐会把整个人（尤其腹部）**架在半空**（用户 2026-10-23：
        #   「身体腹部再放下一点、和台子齐平，这就是标准躺姿了」）。取百分位＝让背着地、脚跟着一点点陷进台面。
        blo, bhi = _eval_bbox(_body(imported))
        gz = float(ground_z) if ground_z is not None else float(center[2])
        zs = []
        for o in _body(imported):
            if o.type != "MESH":
                continue
            mw = o.matrix_world
            for v in o.data.vertices:
                zs.append((mw @ v.co).z)
        zs.sort()
        pct = float(fix.get("contactPct") if fix else 0.05)
        contact = zs[min(len(zs) - 1, max(0, int(len(zs) * pct)))] if zs else blo[2]
        root.location = (float(center[0]) - (blo[0] + bhi[0]) / 2.0,
                         float(center[1]) - (blo[1] + bhi[1]) / 2.0,
                         gz - contact - 0.02)
        # **记下"root 原点 → 身体中心"的世界偏移**（用户 2026-10-25 报障：预演视频里人上半身出台子）。
        #   躺着的人的 root 原点是**脚底**（白模为了把身体中心对齐站位，把 root 挪到了 center - 中心偏移）。
        #   预演视频（previsvideo._apply_blocking）拿走位表的 pos 去设 root.location 时，若不知道这个偏移，
        #   整个人会被再往一头推 ~0.87m → 实测头出台 0.73m。这里把偏移和当时的 heading 记在 root 上，
        #   视频那边就能按"身体中心 = pos"换算回来。
        root["wm_center_offset"] = [(blo[0] + bhi[0]) / 2.0, (blo[1] + bhi[1]) / 2.0]
        root["wm_heading_deg"] = float(rot_z or 0.0)
        # **躺/趴的人也能"下台"**（2026-11-03 job-c47d50 实障：她躲到台子底下后视频里仍悬在台面高度）：
        #   记下"摆位时的承载面高度 gz"，预演视频就按 走位 pos.z − gz 的差值上下平移 root——
        #   于是"从台面滑到地面躲进台底 / 再爬出来"能真的落下去，而不是永远钉在台面那一层。
        root["wm_lie_ground_z"] = float(gz)
    else:
        base_z = float(center[2]) - target_h / 2.0 if fit != "ground" else 0.0
        root.location = (float(center[0]), float(center[1]), base_z)
    root["wm_role"] = "asset"
    # **货架拼接**：按等比缩放后的实际占地，沿盒体长/短边复制若干份把盒子填满。
    #   例：0.4×0.25×0.88 的书柜放进 3.33×0.6×3 的盒子 → k=3.41、单份 1.36m 宽 → 3 份并排（重叠 0.25m），
    #   渲出来是"一排三格货架"，不是一整面墙。
    if tile:
        fx = max(1e-4, hi[0] - lo[0])
        fy = max(1e-4, hi[1] - lo[1])
        sx, sy = max(0.01, float(size[0])), max(0.01, float(size[1]))
        nx = max(1, min(12, int(math.ceil(sx / max(1e-4, fx * k) - 1e-6))))
        ny = max(1, min(12, int(math.ceil(sy / max(1e-4, fy * k) - 1e-6))))
        if nx * ny > 1:
            tz = float(root.rotation_euler[2])
            ct, st = math.cos(tz), math.sin(tz)
            bx, by = float(root.location[0]), float(root.location[1])
            base_z = float(root.location[2])
            root.location = (bx + (0 - (nx - 1) / 2.0) * (sx / nx) * ct - (0 - (ny - 1) / 2.0) * (sy / ny) * st,
                             by + (0 - (nx - 1) / 2.0) * (sx / nx) * st + (0 - (ny - 1) / 2.0) * (sy / ny) * ct,
                             base_z)
            copies = 0
            for i in range(nx):
                for j in range(ny):
                    if i == 0 and j == 0:
                        continue
                    ox = (i - (nx - 1) / 2.0) * (sx / nx)
                    oy = (j - (ny - 1) / 2.0) * (sy / ny)
                    clone = _clone_asset_hierarchy(root)
                    clone.location = (bx + ox * ct - oy * st, by + ox * st + oy * ct, base_z)
                    copies += 1
            print("TILED", name, os.path.basename(path), "grid", nx, "x", ny, "copies", copies)
    print("PLACED", name, os.path.basename(path), "站姿高", round(model_h, 3), "当前姿势高", round(posed_h, 3),
          "-> target", round(target_h, 3), "feet_z", round(lo[2], 3), "lie", bool(lie),
          "根位置", [round(v, 3) for v in root.location],
          ("躺姿参数=" + str(fix) + "（" + fix_source + "）") if lie else "")
    return {"root": root, "actions": new_actions, "pose": info,
            **({"lieFix": {"pose": str(pose or "").strip(), **fix, "from": fix_source}} if lie and fix else {})}


def _add_person(name, center, size, color, rot_z=0.0, lie=False, ground_z=None):
    # **退路**：不给 `asset`（或模型导入失败）时用参数化人形代理（头 + 躯干 + 双臂 + 双腿 + 朝向标记）。
    #   来源：旧项目 scripts/_scene_humanoid.py 的 person()。按身高参数化，颜色＝该角色的 legend 配色。
    #   朝向 rotZ：0＝朝 +Y（纵深/正对屏）、90＝朝 +X（画面右）、180＝朝 -Y（朝镜头/巷口）、270＝朝 -X（画面左）。
    #   lie=True（用户 2026-10-23）：躺/趴——同样参数化，但**横着摆**（头在朝向那一端，背面贴承载面）。
    h = max(0.6, float(size[2]))
    x, y = float(center[0]), float(center[1])
    a = math.radians(float(rot_z or 0.0))
    fx, fy = math.sin(a), math.cos(a)
    px, py = -fy, fx
    limb = max(0.035, h * 0.042)
    if lie:
        gz = float(ground_z) if ground_z is not None else float(center[2])
        z = gz + max(0.10, h * 0.07)
        thick = max(0.10, h * 0.14)

        def put_lie(part, along, side, length, width):
            c = [x + fx * along + px * side, y + fy * along + py * side, z]
            obj = _add_shape(f"{name}·{part}", c, [width, length, thick], color, role="actor", rot_z=rot_z)
            # wm_character＝这具网格属于哪个角色（previsvideo 按 cast 显隐时认这个标记，认不出名字也能认出人）。
            obj["wm_character"] = name
            return obj
        put_lie("头", h * 0.42, 0.0, h * 0.16, h * 0.14)
        put_lie("躯干", 0.02, 0.0, h * 0.36, h * 0.22)
        put_lie("腿", -h * 0.31, 0.0, h * 0.60, h * 0.17)
        put_lie("臂左", 0.05, -h * 0.14, h * 0.42, limb * 1.8)
        put_lie("臂右", 0.05, h * 0.14, h * 0.42, limb * 1.8)
        return None
    hip, head_r = h * 0.50, h * 0.072

    def put(part, along, side, z, sx, sy, sz, shape="box"):
        c = [x + fx * along + px * side, y + fy * along + py * side, z]
        obj = _add_shape(f"{name}·{part}", c, [sx, sy, sz], color, role="actor", rot_z=rot_z, shape=shape)
        obj["wm_character"] = name
        return obj

    put("腿左", 0.0, -h * 0.055, hip * 0.50, limb * 2.0, limb * 2.0, hip, "cylinder")
    put("腿右", 0.0, h * 0.055, hip * 0.50, limb * 2.0, limb * 2.0, hip, "cylinder")
    put("躯干", 0.0, 0.0, h * 0.66, h * 0.21, h * 0.13, h * 0.34)
    put("臂左", 0.0, -h * 0.135, h * 0.62, limb * 1.8, limb * 1.8, h * 0.36, "cylinder")
    put("臂右", 0.0, h * 0.135, h * 0.62, limb * 1.8, limb * 1.8, h * 0.36, "cylinder")
    put("头", 0.0, 0.0, h * 0.94, head_r * 2.0, head_r * 2.0, head_r * 2.2)
    put("面朝", h * 0.10, 0.0, h * 0.94, h * 0.07, h * 0.07, h * 0.07)
    return None


def _add_camera(scene, cam):
    data = bpy.data.cameras.new(cam["id"])
    data.lens = float(cam.get("lens") or 50.0)
    obj = bpy.data.objects.new(cam["id"], data)
    scene.collection.objects.link(obj)
    pos = cam.get("pos") or [0.0, -6.0, 1.6]
    obj.location = (pos[0], pos[1], pos[2])
    look = cam.get("lookAt")
    if look:
        target = bpy.data.objects.new(cam["id"] + "-look", None)
        target.location = (look[0], look[1], look[2])
        scene.collection.objects.link(target)
        con = obj.constraints.new(type="TRACK_TO")
        con.target = target
        con.track_axis = "TRACK_NEGATIVE_Z"
        con.up_axis = "UP_Y"
    else:
        obj.rotation_euler = (1.4, 0.0, 0.0)
    return obj


def _setup_lights(scene):
    if bpy.data.objects.get("wm-sun") is None:
        bpy.ops.object.light_add(type="SUN", location=(0.0, 0.0, 30.0))
        sun = bpy.context.active_object
        sun.name = "wm-sun"
        # 白模是"结构参考图"，不是成片打光：主光压低、太阳角调大（软阴影），
        #   避免一道硬阴影把半面墙/半个人物吃掉（用户 2026-12-05 报障：白模光源不对）。
        sun.data.energy = 2.2
        sun.data.angle = math.radians(6.0)
        sun.rotation_euler = (math.radians(55), 0.0, math.radians(35))
    if bpy.data.objects.get("wm-key") is None:
        bpy.ops.object.light_add(type="AREA", location=(0.0, 18.0, 10.0))
        key = bpy.context.active_object
        key.name = "wm-key"
        key.data.energy = 700.0
        key.data.size = 26.0
        key.rotation_euler = (math.radians(60), 0.0, 0.0)


def _add_fixture_lights(scene, boxes):
    # **灯要真的照亮场景**（用户 2026-10-23：「灯并没有起到一个光源的效果」）：
    #   emit 以前只改材质自发光——EEVEE 没有间接光，白模上看不出"哪儿被灯照到"。
    #   这里给每个带 emit 的体量在**底面下方**放一盏朝下的面光源，能量按"发光面积 × 强度"折算；
    #   同时把补光压暗（见调用处），灯下才有亮斑、灯外才有明暗差。
    made = 0
    for b in boxes or []:
        try:
            e = float(b.get("emit") or 0.0)
        except Exception:
            e = 0.0
        if e <= 0:
            continue
        try:
            c = [float(v) for v in (b.get("center") or [0, 0, 0])]
            s = [abs(float(v)) for v in (b.get("size") or [0.6, 0.6, 0.1])]
        except Exception:
            continue
        area = max(0.06, s[0] * s[1])
        # row 配方的 `size[0]` 是**这一排的长度**（沿 axis 摆），不是 X 向宽度——灯带/挂杆要按这个口径铺光，
        #   否则 12m 长的一排灯会变成"横跨整个房间的一道 12m 宽光墙"。
        sx, sy = s[0], s[1]
        if str(b.get("preset") or "") == "row":
            if str(b.get("axis") or "x").lower() == "y":
                sx, sy = s[1], s[0]
        bpy.ops.object.light_add(type="AREA", location=(c[0], c[1], max(0.2, c[2] - s[2] / 2.0 - 0.06)))
        lt = bpy.context.active_object
        lt.name = "wm-fixture-%03d" % made
        lt.data.shape = "RECTANGLE"
        lt.data.size = max(0.2, sx * 0.85)
        lt.data.size_y = max(0.2, sy * 0.85)
        lt.data.energy = min(1200.0, 14.0 * area * max(0.4, min(e, 3.0)))
        col = b.get("screenColor") or b.get("itemColor") or [1.0, 0.98, 0.94]
        c3 = _color3(col, (1.0, 0.98, 0.94))
        try:
            lt.data.color = (c3[0], c3[1], c3[2])
        except Exception:
            pass
        made += 1
    return made


def _setup_render(scene, w, h):
    # EEVEE Next：能吃模型自带贴图/材质（导入的 GLB 才有颜色），也支持自发光。
    try:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
    except Exception:
        scene.render.engine = "BLENDER_EEVEE"
    scene.render.resolution_x = int(w)
    scene.render.resolution_y = int(h)
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    world = bpy.data.worlds.new("wm-world")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        # 环境光抬到"能看清结构"的水平（原来是近黑 0.045/0.7，暗部整片看不出物件）。
        #   白模只取位置/体量关系，不该做成夜景；灯带/机位照明的明暗差仍保留。
        bg.inputs[0].default_value = (0.20, 0.21, 0.23, 1.0)
        bg.inputs[1].default_value = 0.9
    scene.world = world


# ── 深度图（给"合成成片分镜图"当结构条件；用户 2026-10-15 提）──
# 为什么需要：白模渲出来是一层平灰，扩散模型"看不出前后关系"，锁不住机位；深度图把**每台机位看到的前后**
#   摆成灰阶（近＝白、远＝黑），条件强得多。产物：`<机位>-depth.png`，与白模图同尺寸同取景。
def _depth_far(cam, boxes):
    # 远界＝"这台机位到场景最远点"的距离（按体量中心＋半对角线估）。为什么必须有它：
    #   Z 通道里**天空**不是 inf，而是个极大的假值（实测 1000.5m）——按 min/max 归一化会被它拉平成一团。
    pos = cam.get("pos") or [0.0, -10.0, 1.6]
    far = 1.0
    for b in boxes or []:
        c = b.get("center") or [0, 0, 0]
        s = b.get("size") or [0, 0, 0]
        d = math.sqrt(sum((float(c[i]) - float(pos[i])) ** 2 for i in range(3)))
        half = 0.5 * math.sqrt(sum(float(v) ** 2 for v in s))
        far = max(far, d + half)
    return max(5.0, far * 1.05)


def _render_depth(scene, out_path, far_limit):
    # 做法：把 RenderLayers.Depth 接到 Composite，**先原样渲成 32bit EXR**（不映射——量程要靠这张图自己算），
    #   读回来后按**这一张实际出现的最近点 + 场景远界**自动归一化，再自己写灰阶 PNG（近＝白、远＝黑；天空＝黑）。
    # 两个坑（都踩过）：
    #   · 用 MapRange 固定量程直接出图 ⇒ 场景纵深只占一小段，渲出来一片惨白，条件强度≈0；
    #   · 想用 Viewer Node 在后台读 Z ⇒ 拿到的是一张 256×256 的空图（组合器的 Viewer 在后台不出数）。
    import numpy as np
    tmp_exr = out_path + ".z.exr"
    scene.use_nodes = True
    tree = scene.node_tree
    for node in list(tree.nodes):
        tree.nodes.remove(node)
    rl = tree.nodes.new("CompositorNodeRLayers")
    comp = tree.nodes.new("CompositorNodeComposite")
    depth_out = rl.outputs.get("Depth") or rl.outputs.get("Z")
    tree.links.new(depth_out, comp.inputs["Image"])
    fmt, depth_bits = scene.render.image_settings.file_format, scene.render.image_settings.color_depth
    scene.render.image_settings.file_format = "OPEN_EXR"
    scene.render.image_settings.color_depth = "32"
    scene.render.filepath = tmp_exr
    bpy.ops.render.render(write_still=True)
    scene.render.image_settings.file_format = fmt
    scene.render.image_settings.color_depth = depth_bits
    scene.use_nodes = False
    if not os.path.exists(tmp_exr):
        print("DEPTH-SKIP 没写出 Z 图")
        return False
    z_img = None
    try:
        z_img = bpy.data.images.load(tmp_exr)
        w, h = int(z_img.size[0]), int(z_img.size[1])
        raw = np.empty(w * h * 4, dtype=np.float32)
        z_img.pixels.foreach_get(raw)
        depth = raw[0::4]
        # 只认"真在场景里"的深度：天空是假值（约 1000m），按 far_limit 一刀切掉 ⇒ 天空＝黑。
        finite = np.isfinite(depth) & (depth > 0.0) & (depth < float(far_limit))
        if not finite.any():
            print("DEPTH-SKIP Z 图里没有有效值")
            return False
        near, far = float(depth[finite].min()), float(far_limit)
        span = max(1e-4, far - near)
        gray = np.zeros(w * h, dtype=np.float32)
        gray[finite] = (1.0 - (depth[finite] - near) / span).astype(np.float32)   # 近＝白、远＝黑
        out = np.empty(w * h * 4, dtype=np.float32)
        out[0::4] = gray
        out[1::4] = gray
        out[2::4] = gray
        out[3::4] = 1.0
        pic = bpy.data.images.new("depth_out", w, h, alpha=False, float_buffer=False)
        pic.pixels.foreach_set(out)
        pic.filepath_raw = out_path
        pic.file_format = "PNG"
        pic.save()
        print(f"DEPTH-OK {os.path.basename(out_path)} 深度 {near:.1f}–{far:.1f}m")
    except Exception as error:
        print("DEPTH-SKIP", error)
        return False
    finally:
        if z_img is not None:
            bpy.data.images.remove(z_img)
        try:
            os.remove(tmp_exr)
        except Exception:
            pass
    return os.path.exists(out_path)


def _save_blend(out_path, scene):
    # 给人**直接打开 Blender 自己转着看**用：贴图**打包进 .blend**（自包含，换台机器也看得到），
    #   默认相机＝第一台机位（打开后按小键盘 0 就是那台机位的取景）。
    try:
        bpy.ops.file.pack_all()
    except Exception as error:
        print("PACK-FAIL", error)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=out_path)
    return os.path.exists(out_path)


# ── 机位几何自检（真实射线，只报不改）──
# 为什么必须真检测（用户 2026-10-16 原话）："机位这个必须要准确，和可以拍到想要的运镜，如果被后面的物体挡住，
#   这个肯定是不行的。"——旧的判法在 JS 侧拿**规格里的 center/size 当实心盒**做 slab 求交，而 asset 体量（遮阳伞）
#   的 size 是"把模型按高度缩放到 3m"留下的大空盒（4.2×4.2×3.0），frame（门洞＝四条边条、中间空）也被当实心块，
#   于是 5 台正常机位被误判成"被遮阳伞挡住/落在伞内部"。这里改用 Blender 的**真实几何**：
#     · 视线遮挡 → scene.ray_cast 取第一个命中；
#     · 机位落内部 → 真实网格包围盒初筛 + 最近点法线朝向细判。
# 口径细节写在各个函数里；本段**只读几何、不改任何东西**（不动机位、不删物体）。
def _inside_mesh(obj, world_pos):
    # 判"世界坐标点是否在这个网格**体积内部**"：点换算到物体本地空间 → 取网格上最近点 → 看最近点法线朝向。
    #   · 为什么用"法线朝向"而不是"最近点距离 < 阈值"：机位可能埋在**大实体（楼、柜体）深处**，那时最近点距离是几米，
    #     按距离阈值就漏报了；而闭合网格内部点的最近点法线朝外、点在内侧 ⇒ 点乘 < 0，这个判据与"埋多深"无关。
    #   · 中空的 frame（四条边条、中间空）在这里天然判成"不在内部"：中点落在空腔里，最近点在边条**朝腔**的那面上、
    #     法线朝腔，与"点-最近点"同向 ⇒ 点乘 > 0 ⇒ 判外部（这正是我们要的，旧按规格空盒判会把它误判成实心）。
    import mathutils
    try:
        local = obj.matrix_world.inverted() @ mathutils.Vector((world_pos[0], world_pos[1], world_pos[2]))
        ok, loc, normal, _idx = obj.closest_point_on_mesh(local)
    except Exception:
        return False
    if not ok:
        return False
    return (local - loc).dot(normal) < 0.0


def _space_solids():
    # 预计算"space 体量"的**真实网格**世界包围盒（每个物体只求值一次，供机位内部判定做初筛）。
    #   为什么先用真实包围盒初筛：asset 规格里的 size 是大空盒（误报的根源），而真实网格包围盒贴合实际几何，
    #   初筛几乎不会把空腔圈进来；真正判内外再交给 _inside_mesh。
    solids = []
    for o in bpy.data.objects:
        # 机位落内部：space（墙/盒）+ asset（楼体/家具都算实体）——相机埋进楼里同样是"一片黑"。
        if o.type != "MESH" or o.get("wm_role") not in ("space", "asset"):
            continue
        lo, hi = _eval_bbox([o])
        if lo[0] <= hi[0]:
            solids.append((o, lo, hi))
    return solids


def _unmodeled_ratio(scene, obj, cam):
    # "机位有没有看向没建模的地方"（用户 2026-10-21）：水平方向上扇形打 7 条射线，
    #   40m 内什么都没打到的比例 > 25% → 说明这一侧根本没有体量，视频模型会照着"空白"瞎编。
    #   只测水平方向：往天上打不到东西是正常的（天空），不算未建模。
    import mathutils
    dg = bpy.context.evaluated_depsgraph_get()
    bpy.context.view_layer.update()
    try:
        pos = obj.matrix_world.translation.copy()
        quat = obj.matrix_world.to_quaternion()
        forward = (quat @ mathutils.Vector((0.0, 0.0, -1.0)))
        right = (quat @ mathutils.Vector((1.0, 0.0, 0.0)))
        forward.z = 0.0
        right.z = 0.0
        if forward.length < 1e-6 or right.length < 1e-6:
            return 0.0
        forward.normalize()
        right.normalize()
        try:
            hfov = float(obj.data.angle_x)
        except Exception:
            hfov = float(obj.data.angle)
        samples = 7
        miss = 0
        for i in range(samples):
            t = (-0.5 + (i + 0.5) / samples) * hfov
            direction = (forward * math.cos(t) + right * math.sin(t)).normalized()
            hit, loc, _n, _i, _o, _m = scene.ray_cast(dg, pos + direction * 0.15, direction)
            if not hit:
                miss += 1
                continue
            if float((loc - pos).length) > 40.0:
                miss += 1
        return miss / samples
    except Exception as error:
        print("UNMODELED-CHECK-FAIL", error)
        return 0.0


def _doorway_checks(spec):
    # 门洞/窗洞自检（用户 2026-10-21 最担心的一条："该是门的地方需要空出来，结果一面墙挡在那"）：
    #   wall 配方保证"这面墙自己不会把洞封上"，这一条兜住**别的东西**压在洞口里（楼体附属几何、多摆的墙板…）。
    #   做法：把每个声明的洞当成一个"必须空着"的盒子，逐个实心网格量世界包围盒，三个轴都重叠 > 0.15m ＝ 堵住了。
    #   排除：这面墙自己的墙段/门套、人物（人本来就要从门里过）、门扇/卷帘门（名字里带"门"的体量）。
    #   只报事实、不改场景；结论交给 JS 侧出告警、下一轮喂回给 agent 挪开。
    import mathutils
    boxes = spec.get("boxes") or []
    openings = []
    for box in boxes:
        # 有 openings 的墙（哪怕没写 preset）也要进洞口自检——否则"洞口被货架挡住"这类问题永远报不出来。
        if str(box.get("preset") or "").strip() != "wall" and not box.get("openings"):
            continue
        name = str(box.get("name") or "墙")
        size = [float(v) for v in (box.get("size") or [4, 0.3, 3])]
        w, t, h = max(0.1, size[0]), max(0.05, size[1]), max(0.1, size[2])
        cx, cy, cz = [float(v) for v in (box.get("center") or [0, 0, 0])]
        rot_z = float(box.get("rotZ") or 0.0)
        a = math.radians(rot_z)
        for i, o in enumerate(_wall_openings(box)):
            dx = (o["x0"] + o["x1"]) / 2.0
            openings.append({
                "wall": name, "index": i + 1, "type": o["type"],
                "center": [cx + dx * math.cos(a), cy + dx * math.sin(a),
                           cz - h / 2.0 + (o["sill"] + o["top"]) / 2.0],
                "size": [o["x1"] - o["x0"], t, o["top"] - o["sill"]],
                "rotZ": rot_z,
            })
    if not openings:
        return []
    # 排除名单：角色、门扇、所有 wall 配方自己的体量（墙段/过梁/门套），以及**可动件**。
    #   可动件（pivot/spin）本身就是"该堵在洞口里的那扇门"——它被关着是正常状态，不能报成"洞口被挡"。
    skip_prefixes = [str(a.get("name") or "") for a in (spec.get("actors") or [])]
    skip_prefixes += [str(b.get("name") or "") for b in boxes
                      if "门" in str(b.get("name") or "") or str(b.get("preset") or "") == "rollup-door"]
    skip_prefixes += [str(b.get("name") or "") for b in boxes
                      if str(b.get("preset") or "").strip() == "wall"]
    skip_prefixes += [str(b.get("name") or "") for b in boxes if b.get("pivot") and b.get("spin")]
    skip_prefixes = [p for p in skip_prefixes if p]

    def excluded(obj_name):
        for p in skip_prefixes:
            if obj_name == p or obj_name.startswith(p + "·"):
                return True
        return False

    solids = []
    for o in bpy.data.objects:
        if o.type != "MESH" or o.get("wm_role") not in ("space", "asset"):
            continue
        if excluded(str(o.name)):
            continue
        lo, hi = _eval_bbox([o])
        if lo[0] > hi[0]:
            continue
        solids.append((str(o.name), lo, hi))
    checks = []
    for op in openings:
        c, s = op["center"], op["size"]
        a = math.radians(op["rotZ"])
        pts = []
        for sx in (-0.5, 0.5):
            for sy in (-0.5, 0.5):
                dx, dy = s[0] * sx, s[1] * sy
                pts.append((c[0] + dx * math.cos(a) - dy * math.sin(a),
                            c[1] + dx * math.sin(a) + dy * math.cos(a)))
        ox0, ox1 = min(p[0] for p in pts) + 0.12, max(p[0] for p in pts) - 0.12
        # 沿"过洞方向"（墙厚那根轴）两侧各放宽 0.8m：门洞正前方/正后方贴着的一块墙板同样算堵门。
        oy0, oy1 = min(p[1] for p in pts) + 0.12 - 0.8, max(p[1] for p in pts) - 0.12 + 0.8
        oz0, oz1 = c[2] - s[2] / 2.0 + 0.15, c[2] + s[2] / 2.0 - 0.15
        # 判"堵"用**盖住面"**而不是"挨着就算"：横向要盖住洞口 ≥85% 宽、竖向 ≥80% 高。
        #   这样椅子/货筐/门框这类只挡住一部分的东西不会误报，而"一整块墙/板横在门口"一定跑不掉。
        for name, lo, hi in solids:
            ix = min(ox1, hi[0]) - max(ox0, lo[0])
            iy = min(oy1, hi[1]) - max(oy0, lo[1])
            iz = min(oz1, hi[2]) - max(oz0, lo[2])
            if iy > 0.02 and ix >= max(0.2, 0.85 * (ox1 - ox0)) and iz >= max(0.2, 0.80 * (oz1 - oz0)):
                checks.append({"wall": op["wall"], "index": op["index"], "type": op["type"],
                               "blockedBy": name, "overlap": [round(ix, 2), round(iy, 2), round(iz, 2)]})
                break
    return checks


def _camera_checks(scene, cam_objs, solids):
    # 对每台机位做两件事，产出 {id, ok, blockedBy, hitDistance, targetDistance, insideBy, note}：
    #   ① 视线遮挡：从机位位置朝 lookAt（没有 lookAt 就用相机朝向）发一条射线，取**第一个命中**。
    #      容差：命中点比"到目标的距离"近 tol 以上才算真被挡——否则命中的多半是目标本身/主体表面（正常）。
    #      **tol 不能是固定 1.0m**（2026-10-16 修一条实测漏报）：机位贴得近时（院子 cam-C 到 lookAt 仅 0.93m），
    #      固定 1.0m 比整条视线还长 ⇒ 任何命中都被当成"目标自身"吞掉，机位其实已经埋进主体、整幅被一个面糊满也报不出来。
    #      改成"随到目标距离缩放、上限仍 1.0m"（tol = min(1.0, 0.35×到目标距离)）：远机位口径不变（≥2.86m 时仍是 1.0m），
    #      近机位容差收窄，命中就能被如实报出来。
    #      **注意**：射线从机位自身位置出发时，若机位正好贴着/落在某个物体内部，射线可能直接命中它自己所在的那块——
    #      这一条也如实记进 blockedBy/hitDistance（别当成"验证通过"）；机位落内部另由 ② 单独报。
    #   ② 机位落内部：在真实网格包围盒内初筛，再用 _inside_mesh 判是否真在体积内部。
    import mathutils
    dg = bpy.context.evaluated_depsgraph_get()
    bpy.context.view_layer.update()
    checks = []
    for cid, obj, cam in cam_objs:
        pos = cam.get("pos") or [obj.location.x, obj.location.y, obj.location.z]
        origin = mathutils.Vector((float(pos[0]), float(pos[1]), float(pos[2])))
        look = cam.get("lookAt")
        if look:
            target = mathutils.Vector((float(look[0]), float(look[1]), float(look[2])))
        else:
            # 没给 lookAt：用相机自身朝向（相机看 -Z），取 10m 外一点当目标，只用来定方向。
            forward = obj.matrix_world.to_quaternion() @ mathutils.Vector((0.0, 0.0, -1.0))
            target = origin + forward * 10.0
        delta = target - origin
        target_distance = float(delta.length)
        if target_distance < 1e-6:
            checks.append({"id": cid, "ok": True, "blockedBy": "", "hitDistance": None,
                           "targetDistance": 0.0, "insideBy": "", "unmodeledRatio": 0.0, "unmodeled": False,
                           "note": "机位与目标几乎重合，无法做射线判定"})
            continue
        direction = delta.normalized()
        hit, hit_loc, _hit_nor, _idx, hit_obj, _mat = scene.ray_cast(dg, origin, direction)
        blocked_by = ""
        hit_distance = None
        if hit:
            hit_distance = float((hit_loc - origin).length)
            blocked_by = hit_obj.name if hit_obj is not None else ""
        tol = min(1.0, 0.35 * target_distance)     # 容差随距离缩放（理由见函数头注释）
        blocked = bool(hit) and hit_distance is not None and hit_distance < target_distance - tol
        inside_by = ""
        for o, lo, hi in solids:
            if not (lo[0] - 0.05 <= origin.x <= hi[0] + 0.05
                    and lo[1] - 0.05 <= origin.y <= hi[1] + 0.05
                    and lo[2] - 0.05 <= origin.z <= hi[2] + 0.05):
                continue
            if _inside_mesh(o, (origin.x, origin.y, origin.z)):
                inside_by = o.name
                break
        parts = []
        if inside_by:
            parts.append(f"机位落在实体「{inside_by}」内部")
        if blocked:
            parts.append(f"视线首个命中「{blocked_by}」@ {hit_distance:.2f}m（< 到目标 {target_distance:.2f}m − 容差 {tol:.2f}m）")
        elif hit:
            parts.append(f"视线首命中「{blocked_by}」@ {hit_distance:.2f}m（≥ 到目标 {target_distance:.2f}m − 容差 {tol:.2f}m，视为未挡）")
        else:
            parts.append("视线无命中")
        unmodeled = _unmodeled_ratio(scene, obj, cam)
        checks.append({"id": cid, "ok": (not inside_by and not blocked),
                       "blockedBy": blocked_by if blocked else "", "hitDistance": hit_distance,
                       "targetDistance": target_distance, "insideBy": inside_by,
                       "unmodeledRatio": round(unmodeled, 2),
                       "unmodeled": unmodeled > 0.25,
                       "note": "；".join(parts)})
    return checks


# ── 结果兜底探针：读回渲出来的 PNG，判它是不是"几乎整幅同一个颜色"（空白/被糊满）──
# 为什么要有这一条（用户 2026-10-16："机位这个必须要准确"）：几何判定（射线遮挡/落体内）**有推不出来的情况**——
#   实测院子 cam-C：机位到 lookAt 只有 0.93m、50mm 焦距下可见宽仅约 0.67m，整幅被「电动三轮车-车身」的一个平面糊满，
#   渲出来是整幅一色；但它既不在实体内（机位在车身顶面之上），首命中又恰是"目标自己"⇒ 几何判定可能判它"没问题"。
#   这一条**不依赖几何推断、直接看结果图**，所以能兜住所有推不出来的情况（渲完每张图后立刻读回来量一次）。
# 判据：把图像按 **16×16 像素分块**，逐块算块内**亮度方差**，再取所有块方差的**均值** `within`；`within < 1e-05` 判"空白/被糊满"。
#   阈值依据（2026-10-16 实测本仓库多张白模图）：整幅一色的院子 cam-C 的 within≈2e-06（块内几乎无起伏）；
#   而**正常**图最低也有 4.3e-05（门口 cam-B 的暗楼道），市场西口最暗的 cam-E 是 1.9e-04——两端差 20 倍以上，
#   取中间量级 1e-05 作界，两侧都留够余量。亮度＝0.2126R+0.7152G+0.0722B（只比"有没有起伏"，不做色彩判断）。
_BLANK_BLOCK = 16
_BLANK_VAR_T = 1e-5


def _blank_metric(path):
    # 返回 within（块内亮度方差的均值）或 None（读不到图就返回 None——调用方当作"没测出来"，不据此报警、不猜）。
    #   读 PNG 用 Blender 自带 numpy（bpy.data.images.load + pixels.foreach_get），**不引入新依赖**。
    import numpy as np
    img = None
    try:
        img = bpy.data.images.load(path)
        w, h = int(img.size[0]), int(img.size[1])
        if w <= 0 or h <= 0:
            return None
        raw = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(raw)
        lum = raw[0::4] * 0.2126 + raw[1::4] * 0.7152 + raw[2::4] * 0.0722
        lum = lum.reshape(h, w)
        b = _BLANK_BLOCK
        hh, ww = (h // b) * b, (w // b) * b
        if hh < b or ww < b:                       # 图比一个块还小：退回"整幅方差"
            return float(lum.var())
        blocks = lum[:hh, :ww].reshape(hh // b, b, ww // b, b).transpose(0, 2, 1, 3).reshape(-1, b * b)
        return float(blocks.var(axis=1).mean())
    except Exception as error:
        print("BLANK-SKIP", os.path.basename(path), error)
        return None
    finally:
        if img is not None:
            try:
                bpy.data.images.remove(img)
            except Exception:
                pass


def main():
    args = _args()
    # `--lie-fix <path>` 是**旗标参数**，可以和位置参数混着写（位置参数仍是 spec / outDir / blendOut）。
    lie_fix_path = ""
    # `--only-actors "甲,乙"`＝本镜 cast（这一镜该出现谁）：名单外的人**不放进这一镜的可见白模**。
    #   同一场的 .blend 被所有镜头共用，所以名单外的人**仍然建出来**、只是默认隐藏（否则后面的镜头会缺根物体）；
    #   渲染时由 previsvideo.py 按同一份 cast 显式露出。
    only_actors_arg = ""
    rest = []
    i = 0
    while i < len(args):
        if args[i] == "--lie-fix" and i + 1 < len(args):
            lie_fix_path = args[i + 1]
            i += 2
            continue
        if args[i] == "--only-actors" and i + 1 < len(args):
            only_actors_arg = args[i + 1]
            i += 2
            continue
        rest.append(args[i])
        i += 1
    args = rest
    if len(args) < 2:
        _say({"ok": False, "error": "用法：-- <spec.json> <outDir> [blendOut] [--lie-fix <lie-fix.json>] [--only-actors \"甲,乙\"]"})
        return
    spec_path, out_dir = args[0], args[1]
    blend_out = args[2] if len(args) > 2 else ""
    with open(spec_path, "r", encoding="utf-8") as fh:
        spec = json.load(fh)
    os.makedirs(out_dir, exist_ok=True)
    # 躺姿校正档案（读；渲完把这次实际用的参数写回去）。
    lie_fix_doc = _lie_fix_load(lie_fix_path)
    lie_fix_cache = {}

    _reset()
    scene = bpy.context.scene

    used_assets = []
    unknown_presets = []

    def _add_space(name, center, size, color, **kw):
        # preset 内部只用这一个入口落体量（role 固定 space，跟普通盒子一致）。
        return _add_shape(name, center, size, color, role="space", **kw)

    for box in spec.get("boxes") or []:
        name = str(box.get("name") or "box")
        center = box.get("center") or [0, 0, 0]
        size = box.get("size") or [1, 1, 1]
        before_names = {o.name for o in bpy.data.objects}
        preset = str(box.get("preset") or "").strip()
        # **带 openings 的墙必须走 wall 配方**（2026-11-03 实障 job-c47d50 停尸场拆解间）：
        #   后墙只写了 openings、没写 preset，以前当普通盒子落 → 门洞被整面实墙盖掉，
        #   模型以为开了洞、图上是实墙。这里只要有 openings 就按 wall 落，不要求额外写 preset。
        if not preset and box.get("openings"):
            preset = "wall"
        if preset:
            fn = _PRESETS.get(preset)
            if fn:
                fn(box, _add_space)
                _make_movable(box, before_names)
                continue
            # 认不出的配方**如实记一条**，再按普通盒子落（不静默、也不让整轮失败）。
            unknown_presets.append(f"{name}:{preset}")
        asset = str(box.get("asset") or "")
        placed = None
        if asset and os.path.exists(asset):
            # assetTint：给家具模型**按参考图改色**（旧皮沙发是红棕色，模型自带贴图是别的颜色）。
            #   只在家具这类"改了颜色更像参考图"的模型上显式给；楼体不要给（会毁掉贴图）。
            tint = box.get("assetTint")
            placed = _place_asset(asset, name, center, size, rot_z=box.get("rotZ") or 0.0, fit="ground",
                                  tint=tint, force_tint=bool(tint))
            if placed is not None:
                used_assets.append({"name": name, "asset": os.path.basename(asset)})
        if placed is None:
            _add_shape(name, center, size, box.get("color") or [0.7, 0.7, 0.7], role="space",
                       rot_x=box.get("rotX") or 0.0, rot_z=box.get("rotZ") or 0.0,
                       shape=str(box.get("shape") or "box"), emit=box.get("emit") or 0.0)
        _make_movable(box, before_names)

    poses = []
    # cast（这一镜该出现谁）：--only-actors 优先，其次环境变量 PREVIS_CAST（Node 侧按镜传下来）。
    #   都没有＝旧行为（全员可见）。名字与 spec.actors[].name 逐字对应。
    cast_raw = only_actors_arg or os.environ.get("PREVIS_CAST") or ""
    cast_only = {x.strip() for x in str(cast_raw).split(",") if x.strip()}
    for actor in spec.get("actors") or []:
        name = str(actor.get("name") or "actor")
        center = actor.get("center") or [0, 0, 0]
        size = actor.get("size") or [0.5, 0.5, 1.7]
        asset = str(actor.get("asset") or "")
        placed = None
        if asset and os.path.exists(asset):
            placed = _place_asset(asset, name, center, size, rot_z=actor.get("rotZ") or 0.0, fit="height",
                                  tint=actor.get("color"), pose=actor.get("pose"),
                                  force_tint=bool(actor.get("forceTint")),
                                  lie=bool(actor.get("lie")), ground_z=actor.get("groundZ"),
                                  lie_fix=lie_fix_doc, lie_cache=lie_fix_cache)
            if placed is not None:
                used_assets.append({"name": name, "asset": os.path.basename(asset)})
                # **角色标记**（2026-11-16）：previsvideo 按 cast 显隐时靠这两个自定义属性认出"这具是谁、是什么变体"
                #   （main＝主模型；stand/lie＝替身/躺姿变体，由走位动作切可见性，不参与 cast 统一显隐）。
                placed["root"]["wm_character"] = name
                placed["root"]["wm_variant"] = "main"
                if placed["pose"]:
                    poses.append({"name": name, **placed["pose"]})
                if placed.get("lieFix"):
                    print("LIE-FIX-USED", name, placed["lieFix"])
                # **躺姿角色的"站立替身"**（2026-11-04 用户报障：「翻身下床之后姿势没有改变，应该是蹲着了」）：
                #   躺姿是烘死的静态网格、换不了动作；所以在同一位置再放一具**能动的同角色**（同一个 glb、
                #   同一配色，默认隐藏），预演视频按走位动作名在两具之间切可见性（见 previsvideo._apply_blocking）。
                if actor.get("lie"):
                    before_twin = {o.name for o in bpy.data.objects}
                    twin = _place_asset(asset, name + "·stand", center, size,
                                        rot_z=actor.get("rotZ") or 0.0, fit="height",
                                        tint=actor.get("color"), pose="Idle_Loop",
                                        force_tint=bool(actor.get("forceTint")), lie=False,
                                        ground_z=actor.get("groundZ"))
                    if twin is not None:
                        twin_root = bpy.data.objects.get(name + "·stand·asset")
                        if twin_root is not None:
                            twin_root["wm_stand_for"] = str(name)
                            twin_root["wm_character"] = name
                            twin_root["wm_variant"] = "stand"
                            # 程序姿势「坐在台面/地面、双腿伸直平放」：动作库只有"坐椅子"（腿垂着），
                            #   剧情要的是"直接坐在台面上"（用户 2026-11-08）→ 在替身骨架上烘一条静态动作。
                            try:
                                twin_arm = next((o for o in twin_root.children_recursive if o.type == "ARMATURE"), None)
                                if twin_arm is not None:
                                    _bake_sit_straight(twin_arm, twin.get("actions") or [])
                            except Exception as error:
                                print("SIT-STRAIGHT-FAIL", error)
                            for o in bpy.data.objects:
                                if o.name in before_twin:
                                    continue
                                o.hide_render = True
                                o.hide_viewport = True
                            print("STAND-TWIN", name)
                elif str(actor.get("pose") or "").strip().lower() == "sit_legs_straight":
                    # **不躺、直接坐**的角色也要这条程序姿势（动作库没有）→ 同一个烘法，烘完直接套上，
                    #   白模静帧就是"坐在承载面上、两腿平摊"。
                    try:
                        arm = next((o for o in placed["root"].children_recursive if o.type == "ARMATURE"), None)
                        act = _bake_sit_straight(arm, placed.get("actions") or [])
                        if act is not None and arm is not None and arm.animation_data:
                            arm.animation_data.action = act
                            arm.animation_data.action_slot = act.slots[0] if len(act.slots) else None
                            poses.append({"name": name, "action": act.name,
                                          "start": 1, "end": 12, "frame": 1})
                    except Exception as error:
                        print("SIT-STRAIGHT-FAIL", error)
                else:
                    # **非躺姿角色也备一具"躺的变体"**（用户 2026-11-09：要从根上解决——
                    #   "位置关系图/预演渲染必须能表达本段真实姿势"，不能因为站位表选的是蹲姿就丢掉躺姿）。
                    #   做法：主模型保持"站/坐/蹲"的能动模型；另放一具**隐藏**的躺姿静态网格 `<角色>·lie`，
                    #   预演渲染按每一帧的动作名在两具之间切可见性（见 previsvideo._apply_blocking 的 lie_variant）。
                    #   这样白模一次建成后，同一场的"躺/坐/站"都能渲，**不再依赖站位表只能有一个姿势**。
                    before_lie = {o.name for o in bpy.data.objects}
                    liev = _place_asset(asset, name + "·lie", center, size,
                                        rot_z=actor.get("rotZ") or 0.0, fit="height",
                                        tint=actor.get("color"), pose="Lie_Supine",
                                        force_tint=bool(actor.get("forceTint")), lie=True,
                                        ground_z=actor.get("groundZ"),
                                        lie_fix=lie_fix_doc, lie_cache=lie_fix_cache)
                    if liev is not None:
                        lie_root = bpy.data.objects.get(name + "·lie·asset")
                        if lie_root is not None:
                            lie_root["wm_lie_for"] = str(name)
                            lie_root["wm_character"] = name
                            lie_root["wm_variant"] = "lie"
                        # 主模型也要有"坐在承载面上、双腿伸直"的程序姿势（动作库没有坐台面这一条）。
                        try:
                            arm = next((o for o in placed["root"].children_recursive if o.type == "ARMATURE"), None)
                            if arm is not None:
                                _bake_sit_straight(arm, placed.get("actions") or [])
                        except Exception as error:
                            print("SIT-STRAIGHT-FAIL", error)
                        for o in bpy.data.objects:
                            if o.name in before_lie:
                                continue
                            o.hide_render = True
                            o.hide_viewport = True
                        print("LIE-VARIANT", name)
        if placed is None:
            _add_person(name, center, size, actor.get("color") or [0.9, 0.4, 0.35], rot_z=actor.get("rotZ") or 0.0,
                        lie=bool(actor.get("lie")), ground_z=actor.get("groundZ"))

    # **本镜 cast 之外的人：不放进这一镜的可见白模**（用户 2026-11-16）。
    #   为什么不直接"不建"：同一场的 .blend 被**所有镜头共用**（--reuse-blend），删掉会让后面的镜头缺角色根物体
    #   （previs-video.mjs 会判"白模里没有这些角色的根物体"而硬失败）。所以仍然建出来，只是默认 hide_render；
    #   渲这一镜时 previsvideo.py 按同一份 cast 把 cast 内的人显式露出来。
    #   没有 cast（旧任务 / 没传）＝不做任何隐藏，与旧行为一致。
    if cast_only:
        for ob in bpy.data.objects:
            who = str(ob.get("wm_character") or "").strip()
            if not who or who in cast_only:
                continue
            try:
                for o in [ob] + list(ob.children_recursive):
                    o.hide_render = True
            except Exception as error:
                print("CAST-HIDE-FAIL", who, error)
        all_names = [str(a.get("name") or "").strip() for a in (spec.get("actors") or [])]
        omitted = sorted({n for n in all_names if n and n not in cast_only})
        print("CAST-ONLY", ",".join(sorted(cast_only)), "| hidden:", ",".join(omitted) or "(none)")

    # 人物套上动作后，把场景停在（第一条动作的）一个中间帧上：这样**渲出来的图是站自然的姿势**，
    #   同时 .blend 里的时间轴是活的（人打开就能拖/按空格看动作）。
    if poses:
        scene.frame_start = int(min(p["start"] for p in poses))
        scene.frame_end = int(max(p["end"] for p in poses))
        scene.frame_set(int(poses[0]["frame"]))
        bpy.context.view_layer.update()

    render_cfg = spec.get("render") or {}
    _setup_render(scene, render_cfg.get("width") or 1280, render_cfg.get("height") or 720)
    if (spec.get("lights") or {}).get("sun", True):
        _setup_lights(scene)
        # 场景里**有真的光源（灯/灯箱/屏）**时：给它们配面光源，并把补光压暗，灯下才有亮斑（用户 2026-10-23 报障）。
        fixtures = _add_fixture_lights(scene, spec.get("boxes") or [])
        if fixtures:
            for nm, ratio in (("wm-key", 0.5), ("wm-sun", 0.6)):
                ob = bpy.data.objects.get(nm)
                if ob and ob.data:
                    ob.data.energy = float(ob.data.energy) * ratio
            try:
                bg = scene.world.node_tree.nodes.get("Background")
                if bg:
                    # 有真实灯带时仍压一点环境光（保留灯下亮斑），但不再压到 0.45 那么黑。
                    bg.inputs[1].default_value = 0.65
            except Exception:
                pass
            print("FIXTURE-LIGHTS", fixtures)

    # 门洞/窗洞自检（用户 2026-10-21）：wall 配方保证墙自己不开错洞，这一条兜住**别的东西**压在洞口里。
    #   失败只记一笔、不拖垮整轮（白模图仍照常渲，图上看得到洞口被堵成什么样）。
    doorway_checks = []
    try:
        doorway_checks = _doorway_checks(spec)
        print("DOORWAY-CHECKS", len(doorway_checks))
    except Exception as error:
        print("DOORWAY-CHECK-FAIL", error)

    cams = spec.get("cameras") or []
    if not cams:
        _say({"ok": False, "error": "规格里没有 cameras（没有机位就渲不出图）"})
        return

    # 先把所有机位建出来（这样 .blend 里每台机位都是现成的相机对象，打开就能逐个看）。
    cam_objs = []
    for cam in cams:
        cid = str(cam.get("id") or "cam")
        cam_objs.append((cid, _add_camera(scene, {"id": cid, **cam}), cam))
    scene.camera = cam_objs[0][1]

    # 机位几何自检（真实射线）：在渲染之前做，**只报不改**，结论随末行 JSON 的 cameraChecks 交给 JS 侧出告警文案。
    #   失败只记一笔、不拖垮整轮（白模图仍照常渲）——自检是"给人看的提示"，不该成为渲染的硬依赖。
    camera_checks = []
    try:
        camera_checks = _camera_checks(scene, cam_objs, _space_solids())
        print("CAMERA-CHECKS", len(camera_checks))
    except Exception as error:
        print("CAMERA-CHECK-FAIL", error)

    # 人物可见性自检（真实射线）：人物被场景完全挡住＝不合格，结论随末行 JSON 交回 JS 侧出告警。
    actor_checks = []
    try:
        actor_checks = _actor_visibility(scene, cam_objs, spec.get("actors") or [])
        print("ACTOR-CHECKS", len(actor_checks))
    except Exception as error:
        print("ACTOR-CHECK-FAIL", error)

    blend_ok = False
    if blend_out:
        blend_ok = _save_blend(blend_out, scene)

    renders = []
    for cid, obj, cam in cam_objs:
        scene.camera = obj
        # 机位补光（2026-10-21 用户报障：摄像机经常拍到一片黑）：在相机位置挂一盏向前的面光，
        #   保证"镜头看到的东西一定被照亮"；室内/背光/贴墙机位都不会再是整片黑。只影响渲染，不改几何。
        try:
            fill = bpy.data.objects.get("wm-camfill")
            if fill is None:
                bpy.ops.object.light_add(type="AREA", location=(0.0, 0.0, 0.0))
                fill = bpy.context.active_object
                fill.name = "wm-camfill"
                fill.data.energy = 90.0
                fill.data.size = 2.5
                fill.data.color = (1.0, 0.96, 0.9)
            fill.matrix_world = obj.matrix_world
        except Exception as error:
            print("CAMFILL-FAIL", error)
        out_path = os.path.join(out_dir, cid + ".png")
        scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        if os.path.exists(out_path):
            renders.append({"id": cid, "file": out_path, "desc": str(cam.get("desc") or "")})
        else:
            renders.append({"id": cid, "file": out_path, "error": "渲染后没有产出文件"})

    # **结果兜底探针**（见 _blank_metric 的注释）：渲完每张图**立刻读回来**，整幅一色就补一条 cameraChecks
    #   （ok:false，note 写清事实）——这条**不依赖几何推断**，能兜住"几何判定推不出来"的漏报（实测院子 cam-C）。
    #   失败只记一笔、不拖垮整轮（图已经出来了；探针读不到图就当"没测出来"，不瞎报）。
    try:
        for entry, (cid, obj, cam) in zip(renders, cam_objs):
            if entry.get("error") or not entry.get("file"):
                continue
            within = _blank_metric(entry["file"])
            if within is None:
                continue
            entry["blankVariance"] = round(within, 8)
            if within < _BLANK_VAR_T:
                camera_checks.append({
                    "id": cid, "ok": False, "blank": True,
                    "blockedBy": "", "hitDistance": None, "targetDistance": None, "insideBy": "",
                    "variance": within,
                    "note": "渲出来是空白/整幅一色（16×16 分块的亮度方差均值 %.2e < 1e-05），多半是机位落在实体内或被糊满" % within,
                })
        print("BLANK-CHECKS", sum(1 for c in camera_checks if c.get("blank")))
    except Exception as error:
        print("BLANK-CHECK-FAIL", error)

    # 深度图（默认开，可用 render.depth=false 关）：同一批机位再渲一遍灰阶深度。
    # 失败**只记一笔、不拖垮整轮**（白模图已经出来了，缺深度图不影响人确认）。
    if render_cfg.get("depth", True):
        try:
            scene.view_layers[0].use_pass_z = True
            for entry, (cid, obj, cam) in zip(renders, cam_objs):
                scene.camera = obj
                dpath = os.path.join(out_dir, cid + "-depth.png")
                if _render_depth(scene, dpath, _depth_far(cam, spec.get("boxes") or [])):
                    entry["depth"] = dpath
            scene.view_layers[0].use_pass_z = False
        except Exception as error:
            print("DEPTH-FAIL", error)

    # 躺姿校正**落盘**（用户 2026-10-25：「调整后的数据你也没有保存」）：
    #   这次用到的每个躺姿，把**实际参数**写回档案（只写有变化的，避免每次渲都重写同一个文件）。
    #   下次渲直接按档案摆；人要微调就改这个 JSON（rotX 放倒角 / rollDeg 长轴纠偏角 /
    #   sideOffset 收臂外偏 / contactPct 贴面高度百分位 / relaxArms 是否收臂）。
    lie_fix_keys = ("rotX", "rollDeg", "relaxArms", "sideOffset", "contactPct")
    lie_fix_written = []
    if lie_fix_path and lie_fix_cache:
        poses_doc = lie_fix_doc.setdefault("poses", {})
        now = datetime.datetime.now().isoformat(timespec="seconds")
        for pname, rec in lie_fix_cache.items():
            if not pname:
                continue
            cur = poses_doc.get(pname) if isinstance(poses_doc.get(pname), dict) else {}
            if all(cur.get(k) == rec[k] for k in lie_fix_keys):
                continue
            poses_doc[pname] = {**{k: rec[k] for k in lie_fix_keys}, "at": now}
            lie_fix_written.append(pname)
        if lie_fix_written:
            lie_fix_doc["version"] = LIE_FIX_VERSION
            lie_fix_doc["updatedAt"] = now
            _lie_fix_save(lie_fix_path, lie_fix_doc)

    _say({"ok": len(renders) > 0, "scene": spec.get("scene") or "", "renders": renders,
          "blend": (blend_out if blend_ok else ""),
          "cameraChecks": camera_checks,
          "actorChecks": actor_checks,
          "doorwayChecks": doorway_checks,
          "boxes": len(spec.get("boxes") or []), "actors": len(spec.get("actors") or []),
          "unknownPresets": unknown_presets,
          "assets": used_assets, "poses": poses,
          "lieFixes": [{"pose": k, **v} for k, v in lie_fix_cache.items()],
          "lieFixFile": lie_fix_path,
          "lieFixWritten": lie_fix_written})


main()
