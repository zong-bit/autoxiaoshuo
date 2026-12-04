# 白模多镜预演视频（headless）——把「镜头表」渲成一段带硬切的 mp4。
#
# 来历：这段能力原先是一次性临时脚本（`%TEMP%\previs-video\`，已删），做法被用户验收有效
#   （三镜硬切 + 特写，喂给视频模型 MiniMax H3 后成片对得上）。现在把它搬进仓库当**正式工具**——
#   调用方是 v2/tools/previs-video.mjs（Node 侧 CLI）。
#
# 口径（沿用铁律）：
#   · 这个脚本**只做结构**：读「镜头表」shots.json + 打开白模 .blend → 按表渲动画 → 写 mp4。
#     它**不判断**"这个场景该有哪些镜头、每个镜头拍几帧"——那是 agent / 人给的表（Node 侧校验/生成）。
#   · 白模 .blend 由 tools/blender/whitemodel.py 生成（第三个参数 blendOut）；里面各机位就是现成的相机对象，
#     相机名＝机位 id（cam-A / cam-MS / cam-CU-1 …）。
#
# 用法（由 previs-video.mjs 调用，不手工跑）：
#   blender --background --factory-startup --python previsvideo.py -- <blend> <outDir> <shots.json>
# 镜头表 shots.json（由 Node 侧写；`frames` 是每镜帧数，本脚本自己累加成起点，总帧数＝各镜之和）：
# {
#   "name": "seg1-8s", "width": 608, "height": 352, "fps": 24,
#   "shots": [ { "camera": "cam-A", "frames": 60, "move": "pushin", "amount": 0.12 },
#              { "camera": "cam-MS", "frames": 72, "move": "none" },
#              { "camera": "cam-HAND", "frames": 60, "move": "panleft", "amount": 0.12 } ]
# }
# 运镜（move）清单见下面 POSITION_MOVES / ROTATION_MOVES 的注释；未实现的取值原样保留、按固定镜头出。
# 产物：<outDir>/<name><起始帧>-<结束帧>.mp4（Blender 渲动画会自己给文件名补帧号，Node 侧再自己找/搬）。
# 末行打印 __PREVISVIDEO__ {json}，供调用方解析。
import bpy
import glob
import json
import math
import mathutils
import os
import sys


def _args():
    argv = list(sys.argv)
    return argv[argv.index("--") + 1:] if "--" in argv else []


def _say(payload):
    # 末行 JSON：调用方只解析最后一行（Blender 自己会打很多日志）。
    sys.stdout.write("\n__PREVISVIDEO__ " + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _action_fcurves(act):
    # Blender 5 的动作是分层/slot 结构，**不一定有 .fcurves**（段内动作库 append 进来就会碰这个）：
    #   老代码直接读 act.fcurves，一挂上 Kimodo 动作就 AttributeError（实测）。
    if hasattr(act, "fcurves"):
        yield from act.fcurves
        return
    for layer in getattr(act, "layers", []):
        for strip in layer.strips:
            for cb in getattr(strip, "channelbags", []):
                yield from cb.fcurves


def _loop_actions():
    # **人物动作必须循环**（实测踩过的坑）：姿势库/模型自带的动作只有一段（60/70 帧），
    #   一次预演里各镜加起来往往 190 帧上下——不给曲线加 CYCLES，动作跑到自己末尾就**僵住**，
    #   后半段人一动不动。所以给**每条 fcurve** 挂一个 CYCLES modifier，让它无缝循环下去。
    #   注意顺序：必须在**给相机打推镜关键帧之前**做——否则相机自己那条 location 曲线也会被套上 CYCLES，
    #   推镜就会反复来回跳（镜内抖动），不是我们要的。
    count = 0
    for obj in bpy.data.objects:
        ad = obj.animation_data
        if not ad or not ad.action:
            continue
        for fc in _action_fcurves(ad.action):
            if any(m.type == "CYCLES" for m in fc.modifiers):
                continue
            fc.modifiers.new("CYCLES")
            count += 1
    return count


def _look_target_obj(cam_obj, cam_id):
    # 相机盯着看的那个对象：whitemodel.py 给每台机位建了一个 look 空物体（命名口径 <id>-look），
    #   相机的 TRACK_TO 约束就指着它——优先取它；取不到再退到约束里的 target。
    tgt = bpy.data.objects.get(str(cam_id) + "-look")
    if tgt is not None:
        return tgt
    for con in cam_obj.constraints:
        if con.type == "TRACK_TO" and con.target:
            return con.target
    return None


def _look_at_point(cam_obj, cam_id):
    tgt = _look_target_obj(cam_obj, cam_id)
    return mathutils.Vector(tgt.location) if tgt is not None else None


# ── 镜内运镜（move）─────────────────────────────────────────────────────────
# 口径（简单、可预期）：
#   · 每镜只在**它自己的帧区间 [start, end]** 内做一次「起始状态 → 结束状态」的线性过渡（两处关键帧，Blender 默认线性插值）；
#     镜与镜之间是硬切（marker 绑相机），互不干扰。
#   · `amount`（默认 0.12，夹到 0–0.3）＝**相对量**：
#       - 位移类（推/拉/升降/横移）：位移 = 「该镜起点机位到 lookAt 的距离」× amount；
#       - 旋转类（摇/俯仰）：转角 = amount × 90°。
#   · 相机带 TRACK_TO 约束、一直盯着 lookAt 空物体，所以：
#       - 位移类只动**相机 location**（朝向由约束自动跟，边移边看你原来要看的点）；
#       - 旋转类只动**lookAt 空物体**（等效于"转朝向"：绕相机自身竖轴＝横摇，绕相机自身横轴＝俯仰）。
#   · **固定镜头（none）绝不被动**；未实现的取值**原样保留、按固定镜头出**并在 note 里说明（不假装做了）。
POSITION_MOVES = ("pushin", "pullout", "trackleft", "trackright", "rise", "lower")
ROTATION_MOVES = ("panleft", "panright", "tiltup", "tiltdown")
SUPPORTED_MOVES = ("none",) + POSITION_MOVES + ROTATION_MOVES


def _clamp_amount(raw):
    a = 0.12 if raw is None else float(raw)
    if a != a:                      # NaN 兜底
        return 0.12
    return max(0.0, min(0.3, a))


def _pin_look(look_obj, base, start, end, scene):
    # 把 look 空物体在该镜区间**钉在 base**（首末各一帧）——用于给"有旋转类运镜的机位"在**非旋转镜**里归位：
    #   否则它在别的镜里被转过之后，本镜（尤其是 none 固定镜）会残留之前的角度（look 是**跨镜共享**的同一个空物体）。
    if look_obj is None:
        return
    scene.frame_set(int(start))
    look_obj.location = base
    look_obj.keyframe_insert(data_path="location", frame=int(start))
    scene.frame_set(int(end))
    look_obj.location = base
    look_obj.keyframe_insert(data_path="location", frame=int(end))


def _position_move(cam_obj, cam_id, look, start, end, move, amount, scene):
    # 位移类：起帧＝该镜起点原位置、末帧＝按 move 方向偏移「到 lookAt 距离 × amount」。朝向不用管（TRACK_TO 自动跟）。
    if look is None:
        print("MOVE-SKIP 机位「%s」没有 lookAt 点 → 「%s」这一镜按固定镜头出" % (cam_id, move))
        return False
    scene.frame_set(int(start))
    bpy.context.view_layer.update()
    start_loc = cam_obj.location.copy()
    vec = look - start_loc
    dist = vec.length
    if dist <= 1e-4:
        print("MOVE-SKIP 机位「%s」到 lookAt 的距离≈0 → 「%s」这一镜按固定镜头出" % (cam_id, move))
        return False
    step = dist * amount
    fwd = vec.normalized()
    right = fwd.cross(mathutils.Vector((0.0, 0.0, 1.0)))
    right = right.normalized() if right.length > 1e-6 else mathutils.Vector((1.0, 0.0, 0.0))
    up = mathutils.Vector((0.0, 0.0, 1.0))
    offset = {
        "pushin": fwd * step,
        "pullout": fwd * -step,
        "trackright": right * step,
        "trackleft": right * -step,
        "rise": up * step,
        "lower": up * -step,
    }[move]
    scene.frame_set(int(start))
    cam_obj.location = start_loc
    cam_obj.keyframe_insert(data_path="location", frame=int(start))
    scene.frame_set(int(end))
    cam_obj.location = start_loc + offset
    cam_obj.keyframe_insert(data_path="location", frame=int(end))
    return True


def _rotation_move(cam_obj, cam_id, look_obj, start, end, move, amount, scene):
    # 旋转类：以"相机自身"为轴转朝向——横摇绕**竖轴**（世界 Z）、俯仰绕**横轴**（视线×竖直的右向）。
    #   做法：把 look 空物体在该镜内沿"以相机位置为圆心的圆弧"挪到新方向（保持到相机距离不变）→ 相机因 TRACK_TO
    #   跟着转。这样不必去动相机自身的 rotation（TRACK_TO 会覆盖它），也不会破坏"始终盯 lookAt"的约束。
    if look_obj is None:
        print("MOVE-SKIP 机位「%s」没有 lookAt 空物体 → 「%s」这一镜按固定镜头出" % (cam_id, move))
        return False
    scene.frame_set(int(start))
    bpy.context.view_layer.update()
    cam_pos = cam_obj.location.copy()
    base = look_obj.location.copy()
    vec = base - cam_pos
    dist = vec.length
    if dist <= 1e-4:
        print("MOVE-SKIP 机位「%s」到 lookAt 的距离≈0 → 「%s」这一镜按固定镜头出" % (cam_id, move))
        return False
    d = vec / dist
    pitch = math.asin(max(-1.0, min(1.0, d.z)))
    horiz = mathutils.Vector((d.x, d.y, 0.0))
    if horiz.length < 1e-6:                     # 纯垂直视线：给个基准水平方向，免得归零
        horiz = mathutils.Vector((0.0, 1.0, 0.0))
    h = horiz.normalized()
    deg = amount * 90.0
    yaw = {"panleft": deg, "panright": -deg, "tiltup": 0.0, "tiltdown": 0.0}[move]
    dpitch = {"tiltup": deg, "tiltdown": -deg, "panleft": 0.0, "panright": 0.0}[move]
    if yaw:
        r = math.radians(yaw)                   # 绕世界 Z：**逆时针为正**＝朝自身左侧转（panleft→+）
        c, s = math.cos(r), math.sin(r)
        h = mathutils.Vector((h.x * c - h.y * s, h.x * s + h.y * c, 0.0))
    npitch = max(-math.pi / 2 + 1e-3, min(math.pi / 2 - 1e-3, pitch + math.radians(dpitch)))
    nd = h * math.cos(npitch) + mathutils.Vector((0.0, 0.0, 1.0)) * math.sin(npitch)
    end_look = cam_pos + nd * dist
    scene.frame_set(int(start))
    look_obj.location = base
    look_obj.keyframe_insert(data_path="location", frame=int(start))
    scene.frame_set(int(end))
    look_obj.location = end_look
    look_obj.keyframe_insert(data_path="location", frame=int(end))
    return True


# ── 走位表（blocking）：按「哪个角色、什么时刻、站在哪、朝哪、摆什么动作」给人物打关键帧 ──
# 用户 2026-10-16 原话：「不是让镜头运动，我是说 3D 预演里面人物要移动啊，动作之类的可以做个大概，
#   剩下的让模型来补」——所以这一段把 Node 侧给的走位表**粗略**落到白模人物上：
#   · 每个 actor 的**根物体**（whitemodel.py 放的 `<occupant>·asset` 空物体）按 `keys` 的 `t*fps` 帧打
#     `location` 与 `rotation_euler.z`（heading，度→弧度，与 whitemodel 的 rotZ 同一口径）；
#   · 动作（action）在关键帧处**切换**：用 **NLA strip** 把指定动作铺在那一段帧区间上（循环铺满）——
#     为什么不用"直接改 arm.animation_data.action"：那样只是改了**全局**赋值，渲出来的每一帧都会用最后那条动作，
#     根本切不动；NLA strip 才能让"这一段播 A、下一段播 B"真正按时间轴生效。
#   · 动作取不到就**如实记一条 note**（哪个角色、哪个 action 缺失、退化成什么），不静默、不假装做了。
#   · 关键帧之间的位移让 Blender 插值；**走路段还要按"步频配速"匹配动作回放速度**（见下面 WALK_PACE
#     与 _match_walk_pace）——agent 给的位移多了/少了，就靠**改该段动作的回放倍率**去贴合，脚才不会在地上滑。
#     而预演会被当运动参考喂给视频模型，滑步会被照抄进正片（用户 2026-10-16：「滑步已经影响到正片了」）。
def _norm_action(name):
    # 动作名规范化（与 whitemodel.py 同一口径）：去掉 Blender 导入时加的 `_Rig` 后缀和 `.001` 这种重名后缀。
    n = str(name or "").lower()
    n = n.rsplit(".", 1)[0] if n.rsplit(".", 1)[-1].isdigit() else n
    return n[:-4] if n.endswith("_rig") else n


# ── 走路配速（root motion）：按"步频"匹配**动作回放速度**，别让脚在地上滑 ──────────────
# 病根（用户 2026-10-16：「滑步已经影响到正片了」）：走路动作**自带步频/步幅**（脚在原地按固定节奏前后摆），
#   而根物体位移是 agent 按剧情直接给的——两者**没有配速** ⇒ 脚在地上蹭、身体平移（滑步）。
#   预演又会被当运动参考喂给视频模型（`ref_videos.ref_video_0`），于是这个滑步被**照抄进正片**。
# 办法（root motion 的简化做法，**双向严格匹配**）：给每个走路类动作定一个「配速」＝每循环地面位移 ÷ 每循环时长（米/秒）；
#   某段走路时长 dt 秒、agent 给了位移 d_given 米 ⇒ 这段需要的**动作回放倍率** rate = d_given ÷（配速 × dt）；
#   用 NLA strip 的 scale（回放比例）把**该段动作按 rate 播放**（见 _add_nla_strip）——**不改 agent 的位移**
#   （导演的走位优先）。这样**给多了、给少了都不滑**（上一轮只压上限，治不了"走得比步频慢"那一半）。
#   rate 夹在 [WALK_RATE_MIN, WALK_RATE_MAX]；夹住时如实记 note（步频到极限、还差多少）。
#
# **配速数据＝实测**（探针 `%TEMP%\previs-pilot\probe_walk_pace2.py`：打开白模→清 NLA→逐帧求值走路动作→
#   量脚趾尖(DEF-toe)相对根的位移；2026-10-16 在 `雨夜老城南巷口-白模.blend` 上跑成）：
#   · 每循环时长 = **1.333 s**（32 帧 @24fps）——**硬数据**：先由姿势库 .gltf 的走路动画时间轴 max=1.3333333s、
#     33 个采样@24fps 核出，本轮探针又在 Blender 侧逐帧求值复核（action.frame_range = 0..32）。
#   · 每循环地面位移＝**实测**，量法：确认这条动作是**原地动作**（探针 dump 的根骨 root 一个循环内位移=0.0、
#     髋骨漂移≈0.0003m）后，取「支撑脚沿运动轴相对根的**向后速度中位数**」＝隐含地面速度（＝身体前进速度），
#     再 ×每循环秒数 ⇒ 每循环地面位移。Walk_Loop 实测地面速度 ≈0.977 m/s ⇒ ≈1.30 m/循环；
#     Walk_Formal_Loop 实测 ≈0.978 m/s ⇒ ≈1.30 m/循环（两段几乎同速——原"正式步步幅偏小"的假设**不成立**）。
#   · **不确定性**：另两个口径与上面不一致，一并记录（口径不同、非可直接平均）：① 步幅法（2×每只脚相对根
#     的水平行程）给 ≈1.58/1.65 m（偏大，因为它把双脚重叠的支撑段重复计了）；② 旧 v1 的"最低脚逐帧累加"给
#     ≈0.81/1.19 m（偏小，因为脚趾尖 z 不是干净的落地指示）。三口径取中位数附近 ⇒ 真值落在 1.2–1.6 m/循环
#     ≈0.90–1.20 m/s；下面填**支撑脚速度法**的 1.30（口径最贴近"脚踩住地面不滑"的物理意义）。
WALK_PACE = {                       # 规范化动作名 → (每循环秒数, 每循环米数)【实测 2026-10-16，见上】
    "walk_loop": (1.333, 1.30),
    "walk_formal_loop": (1.333, 1.30),  # 实测与 Walk_Loop 几乎同速（≈0.978 m/s）
    # 跑动（2026-11-04 补，**估算值**、非实测）：只用于"最后逃命要跑起来"这种段落，
    #   目的是让配速不把跑动段当"非走路"压到 0.3m（用户 2026-11-04：「最后跑的速度有点慢」）。
    "jog_fwd_loop": (1.0, 1.9),
    "sprint_loop": (0.8, 2.6),
}
WALK_PACE_FALLBACK = (1.333, 1.30)  # 走路类但没实测到的动作 → 退回 Walk_Loop 的实测口径
# 回放倍率的合理范围（步频极限）：超出就夹住并如实记 note（见 _match_walk_pace）。
WALK_RATE_MIN = 0.6
WALK_RATE_MAX = 1.6
# 非走路动作（Idle/Crouch…）却带位移 → 人不可能蹲着滑两米：压到这个上限（米）。
NON_WALK_MAX_MOVE_M = 0.30


def _is_locomotion(name):
    # 走路/跑动类动作：名字里含 walk / run / jog / sprint（规范化后）。这些段才按配速走。
    n = _norm_action(name)
    return ("walk" in n) or ("run" in n) or ("jog" in n) or ("sprint" in n)


def _pace_of(name):
    # 配速（米/秒）+ 该动作的 (每循环秒数, 每循环米数)：没实测到的退回 Walk_Loop 口径。
    sec, meters = WALK_PACE.get(_norm_action(name), WALK_PACE_FALLBACK)
    return (meters / sec if sec > 0 else 0.0), sec, meters


def _floor_bounds():
    # 可站区域＝白模里「地面」体量的世界包围盒（没有就不动，行为与旧版一致）。
    best = None
    for ob in bpy.data.objects:
        if ob.type != "MESH" or "地面" not in ob.name:
            continue
        pts = [ob.matrix_world @ mathutils.Vector(c) for c in ob.bound_box]
        box = (min(p.x for p in pts), max(p.x for p in pts), min(p.y for p in pts), max(p.y for p in pts))
        best = box if best is None else (min(best[0], box[0]), max(best[1], box[1]), min(best[2], box[2]), max(best[3], box[3]))
    return best


def _auto_aim(scene, root, arm, pos_xy, total, landed, name):
    """把整段朝向校正到"实际迈步方向"上。

    为什么不能只靠公式（用户 2026-11-13 连续两次报障）：走位表的 heading 不可靠（同一 heading 下有人往 +Y、
    有人往 -Y），而姿势库动作和 Kimodo 动作的"正面"还不一样。这里直接量**迈步轴**（脚相对髋的位移主方向），
    把根物体的 Z 旋转整体平移一个角度，让"人往哪走"和"人朝哪"一致。
    """
    if arm is None or len(pos_xy) < 2:
        return
    travel = math.atan2(pos_xy[-1][1] - pos_xy[0][1], pos_xy[-1][0] - pos_xy[0][0])
    # 前进方向 = **支撑脚相对身体往后走的反方向**（跑步/走路时脚踩住地面往后蹬）。
    #   比"脚尖朝向"稳（Kimodo 的 toe 骨朝向和姿势库不是一套口径，实测它会给出 90° 的假偏差）。
    prev = None
    acc = mathutils.Vector((0.0, 0.0))
    step = max(1, total // 24)
    for f in range(1, total + 1, step):
        scene.frame_set(f)
        bpy.context.view_layer.update()
        hips = arm.matrix_world @ arm.pose.bones["DEF-hips"].head
        cand = []
        for b in ("DEF-toe.L", "DEF-toe.R"):
            p = (arm.matrix_world @ arm.pose.bones[b].head) - hips
            p.z = 0.0
            cand.append(p)
        foot = min(cand, key=lambda v: (v.length, v.x))
        if prev is not None:
            acc += (foot - prev)
        prev = foot
    if acc.length < 1e-3:
        return
    forward = math.atan2(-acc.y, -acc.x)
    delta = travel - forward
    while delta > math.pi:
        delta -= 2 * math.pi
    while delta < -math.pi:
        delta += 2 * math.pi
    if abs(math.degrees(delta)) < 5:
        return
    act = root.animation_data.action if root.animation_data else None
    if act is None:
        return
    for fc in _action_fcurves(act):
        if fc.data_path != "rotation_euler" or fc.array_index != 2:
            continue
        for kp in fc.keyframe_points:
            kp.co.y += delta
            kp.handle_left.y += delta
            kp.handle_right.y += delta
    scene.frame_set(1)
    bpy.context.view_layer.update()
    landed["notes"].append("角色「%s」朝向按迈步方向自动校正 %.1f°（走位表 heading 与实际走向不一致）"
                           % (name, math.degrees(delta)))


def _actor_armature(root):
    # 从角色根空物体往下找骨架（whitemodel.py 把模型挂到 `<name>·asset` 根下；素模/GLB 都带 ARMATURE）。
    for o in root.children_recursive:
        if o.type == "ARMATURE":
            return o
    return None


def _load_motion_actions(items):
    # 段内动作库（Kimodo 生成、原地烘焙）：append 进当前文件 → [{actor, action, t0, t1, offset, meters}]。
    #   取不到就打印出来（不静默改成别的动作），上层照旧退回姿势库动作。
    #   **跨镜动作**（用户 2026-11-29）：JS 侧会把一个动作按镜头切成多段（t0/t1 是**镜头内**时间，
    #   offset＝这一镜从动作的第几秒开始播）；这里全部收下，由 _apply_blocking 决定是"对关键帧对"还是"单独铺一条"。
    out = []
    cache = {}
    for m in items or []:
        try:
            f = str(m.get("actionBlend") or "")
            name = str(m.get("action") or "")
            actor = str(m.get("actor") or "")
            t0 = round(float(m.get("t0")), 2)
            t1 = round(float(m.get("t1")), 2)
            offset = max(0.0, float(m.get("offset") or 0.0))
        except Exception:
            continue
        if not (f and name and actor):
            continue
        if not os.path.exists(f):
            print("MOTION-MISSING", actor, name, f)
            continue
        if f not in cache:
            try:
                with bpy.data.libraries.load(f, link=False) as (src, dst):
                    dst.actions = [n for n in src.actions if n == name] or list(src.actions)
                cache[f] = list(dst.actions)
            except Exception as error:
                print("MOTION-LOAD-FAIL", actor, name, error)
                cache[f] = []
        acts = cache[f]
        if not acts:
            continue
        out.append({
            "actor": actor, "action": acts[0], "meters": float(m.get("meters") or 0.0),
            "t0": t0, "t1": t1, "offset": offset,
        })
    print("MOTION-ACTIONS", len(out))
    return out


def _actor_own_actions(arm):
    # **只认属于这个骨架自己的动作**：glTF 导入器把每条动画塞进该骨架的 NLA 轨道 / 活动 action 里。
    #   为什么不能全局按名字搜 bpy.data.actions：两个角色用同一个姿势库 → 动作名带 `.001`（Rig 的 `Idle_Loop_Rig`
    #   vs Rig.001 的 `Idle_Loop_Rig.001`），全局搜会张冠李戴（A 套上 B 的动作）。
    out = []
    ad = arm.animation_data
    if ad:
        if ad.action and ad.action not in out:
            out.append(ad.action)
        for t in ad.nla_tracks:
            for s in t.strips:
                if s.action and s.action not in out:
                    out.append(s.action)
    return out


def _find_own_action(acts, want):
    w = _norm_action(want)
    if not w:
        return None
    for a in acts:
        if _norm_action(a.name) == w:
            return a
    return None


def _add_nla_strip(arm, action, start, end, rate=1.0, action_start=0.0):
    # 把一条动作铺在 [start, end] 帧上（不够长就**循环铺满**——沿用"人物动作必须循环"的老口径）。
    #   action_start＝**从动作的第几秒开始播**（跨镜切片用：后面那一镜要跳过前面已经播过的部分）。
    #   rate＝**回放速度倍率**（1＝原速；>1 更快、<1 更慢）：走路段按配速算出的倍率就落在这里——
    #   用 NLA strip 的 scale（**回放比例**：scale<1 更快、>1 更慢）改速度，**而不是**去改 agent 的位移。
    #   口径（Blender 官方：Playback Scale / Repeat）：速度倍率 rate ⇒ scale = 1/rate；再令
    #   repeat = (length/span)×rate ⇒（sync_length 开时）strip 长度 = span×scale×repeat = length（正好铺满这段、不漫出去）。
    ad = arm.animation_data
    track = ad.nla_tracks.new()
    strip = track.strips.new(action.name, int(start), action)
    a0, a1 = float(action.frame_range[0]), float(action.frame_range[1])
    if action_start and action_start > 0:
        off = float(action_start) * float(bpy.context.scene.render.fps or 24)
        a0 = min(a1 - 1.0, a0 + off)
    span = max(1.0, a1 - a0)
    length = max(1.0, float(end) - float(start) + 1.0)
    strip.action_frame_start = a0
    strip.action_frame_end = a1
    strip.frame_start = float(start)
    strip.use_auto_blend = False
    strip.blend_type = "REPLACE"
    # **别让 strip 往区间外"外溢"**（2026-11-08 实障）：API 造出来的 strip 默认 extrapolation="HOLD"，
    #   意思是**区间前后都保持**——上层轨道后段那条 strip（如"最后一段坐姿"从第 181 帧起）会把它的姿势
    #   **一直保持到第 1 帧**，压住下面所有轨道，于是整段都播同一个姿势（实测：躺→坐那一段从头到尾一个样）。
    #   HOLD_FORWARD＝只在**区间之后**保持到下一段开始，区间之前不参与（这才是我们要的"切到下一段为止"）。
    try:
        strip.extrapolation = "HOLD_FORWARD"
    except Exception:
        pass
    r = float(rate)
    if not (r > 0.0) or r != r:                 # 兜底：非法/NaN 倍率 → 按原速
        r = 1.0
    try:
        strip.scale = 1.0 / r                   # 先设回放比例（决定速度）
        strip.repeat = max(1.0, (length / span) * r)   # 再设重复数（sync_length 开 → frame_end = start + length）
    except Exception:
        strip.scale = 1.0
        strip.repeat = max(1.0, length / span)  # 万一 setter 报错 → 退回原速铺满
    return strip


def _match_walk_pace(name, keys, frames, pos_xy, fps, landed, rates, skip=None):
    # 逐段按「步频配速」处理（**治本＝改动作回放速度，而不是只压位移上限**）：原地改 pos_xy、写 rates，
    #   每条改动如实写进 landed（notes + distanceNotes）。
    #   · 走路段：算该段需要的**回放倍率** rate = d_given ÷（配速 × dt）写进 rates[i]，交给 NLA strip 按 rate 播放
    #     （见 _add_nla_strip 的 scale）——**不改 agent 的位移**（导演的走位优先）；rate 夹在
    #     [WALK_RATE_MIN, WALK_RATE_MAX]，被夹住如实记 note（步频到极限、还差多少）。
    #   · 位移太小（rate < 下限）的走路段：**不把动作缩成慢动作怪样**——改用「把这段位移抬到 配速×dt×下限」
    #     （二选一里选的它：走路动作照放、只是走慢一点，脚仍踩地不滑；换非走路动作需要一条 idle 不一定拿得到，
    #      冻结姿势更穿帮），其后关键帧整体前移相同向量（免得下一段再滑）。
    #   · 非走路段（Idle/Crouch…）却带位移 → 压到 NON_WALK_MAX_MOVE_M 以内（人不可能蹲着滑两米），同样平移其后关键帧。
    #   · 只动**水平位移**；**朝向（heading）与不超限的位置微调一律不碰**。
    def _t(i):
        return float((keys[i] or {}).get("t") or 0.0)

    def _shift_tail(i, sx, sy):
        # 第 i 段落点改了之后，把它**之后所有关键帧**整体平移 (sx, sy)，否则下一段会从旧落点再滑回来。
        for j in range(i + 2, len(keys)):
            pos_xy[j] = [pos_xy[j][0] + sx, pos_xy[j][1] + sy]

    for i in range(len(keys) - 1):
        # **这一段已经用段内动作库（Kimodo）了**：动作是按 agent 给的位移/时长烘的，**不能**再改位移
        #   （否则人会被抬到 4.79m、动作却原地，等于又滑回去）。
        if skip and i in skip:
            continue
        # **切镜跳变**（用户 2026-11-04）：这一帧标了 jump=true 就是"省略过程"的硬切——
        #   位置本来就是不连续的，不做配速/压缩（否则会被当成"瞬移"压回 0.3m）。
        if (keys[i] or {}).get("jump") is True:
            continue
        act_name = str((keys[i] or {}).get("action") or "").strip()
        dx = pos_xy[i + 1][0] - pos_xy[i][0]
        dy = pos_xy[i + 1][1] - pos_xy[i][1]
        d_given = math.hypot(dx, dy)
        walk = _is_locomotion(act_name)
        if d_given <= 1e-6:
            # 这段没有位移：走路动作会"原地踏步"（脚在原地前后摆、相对地面蹭）——如实记一条，但没方向可抬、不乱改。
            if walk:
                _pace, sec, meters = _pace_of(act_name)
                note = ("「%s」走路段 t=%.2f→%.2fs（动作「%s」）位移≈0（原地走路）：没有方向、也无从定回放倍率，"
                        "保持原样（步频每循环 %.2fs/%.2fm 在原地放）——这段脚会**在原地蹭**；建议给这段一个非零位移"
                        % (name, _t(i), _t(i + 1), act_name, sec, meters))
                landed["notes"].append(note)
                landed["distanceNotes"].append(note)
            continue
        dt = (frames[i + 1] - frames[i]) / float(fps) if fps else 0.0
        if dt <= 0:
            continue
        if walk:
            pace, sec, meters = _pace_of(act_name)
            d_natural = pace * dt                      # 这段时长里"自然步频"本就能走的距离
            rate = (d_given / d_natural) if d_natural > 1e-9 else 1.0
            if rate < WALK_RATE_MIN:
                # **不再改走位距离**（用户 2026-11-13："别拉伸，没有意义"）。
                #   以前这里把位移抬到 配速×时长×下限（实测 0.65m → 4.79m）：人会凭空多走四米、
                #   穿过门框/墙，看着就是"撞墙"。现在只把倍率夹到下限，位移原样保留，并如实记一条。
                rates[i] = WALK_RATE_MIN
                note = ("「%s」走路段 t=%.2f→%.2fs（动作「%s」）：agent 只让 TA 走 %.2fm（%.2fs，%.2f m/s），"
                        "按步频下限 %.2f 倍放会显得偏慢、脚会滑一点；**已按原距离保留、不再拉长位移**"
                        % (name, _t(i), _t(i + 1), act_name, d_given, dt, d_given / max(1e-6, dt), WALK_RATE_MIN))
                landed["notes"].append(note)
                landed["distanceNotes"].append(note)
            elif rate > WALK_RATE_MAX:
                rates[i] = WALK_RATE_MAX
                gap = d_given - pace * WALK_RATE_MAX * dt   # 超出步频上限、脚会滑掉的那点位移
                note = ("「%s」走路段 t=%.2f→%.2fs（动作「%s」）：agent 让 TA 走 %.2fm（%.2fs）＝必要回放倍率 %.2f，"
                        "超出上限 %.2f（步频已到极限）→ 倍率**夹到 %.2f**放；这段还有约 %.2fm 的位移超出步频，"
                        "脚仍会滑一点（已知残留，未改 agent 的位移）"
                        % (name, _t(i), _t(i + 1), act_name, d_given, dt, rate, WALK_RATE_MAX, WALK_RATE_MAX, gap))
                landed["notes"].append(note)
                landed["distanceNotes"].append(note)
            else:
                rates[i] = rate
                note = ("「%s」走路段 t=%.2f→%.2fs（动作「%s」）：d_given=%.2fm / %.2fs，按配速 %.2fm/s"
                        "（每循环 %.2fs 走 %.2fm）算出回放倍率 **%.2f**（在 [%.1f, %.1f] 内，位移保持不变、按此倍率放不滑）"
                        % (name, _t(i), _t(i + 1), act_name, d_given, dt, pace, sec, meters, rate, WALK_RATE_MIN, WALK_RATE_MAX))
                landed["notes"].append(note)
                landed["distanceNotes"].append(note)
        elif d_given <= NON_WALK_MAX_MOVE_M + 1e-6:
            note = ("「%s」非走路段 t=%.2f→%.2fs（动作「%s」）带 %.2fm 位移（≤%.2fm，视为位置微调，保留不动）"
                    % (name, _t(i), _t(i + 1), act_name, d_given, NON_WALK_MAX_MOVE_M))
            landed["notes"].append(note)
            landed["distanceNotes"].append(note)
        else:
            # 非走路动作却有位移：压到 0.3m 以内（并如实记一条——不静默）。
            ratio = NON_WALK_MAX_MOVE_M / d_given
            ndx, ndy = dx * ratio, dy * ratio
            pos_xy[i + 1] = [pos_xy[i][0] + ndx, pos_xy[i][1] + ndy]
            _shift_tail(i, ndx - dx, ndy - dy)
            note = ("「%s」非走路段 t=%.2f→%.2fs（动作「%s」）却给了 %.2fm 位移 → **已压到 %.2fm**"
                    "（人不可能蹲着/站着滑这么远；其后关键帧整体回退）"
                    % (name, _t(i), _t(i + 1), act_name, d_given, NON_WALK_MAX_MOVE_M))
            landed["notes"].append(note)
            landed["distanceNotes"].append(note)


def _hide_named(names):
    # 按镜渲时"这一镜不该出现"的人/物：名字对应白模里的角色根物体（`<名>·asset`）或体量对象。
    #   父物体隐藏**不会**自动隐藏子物体，所以连同 children_recursive 一起置 hide_render。
    hidden = 0
    for raw in (names or []):
        name = str(raw or "").strip()
        if not name:
            continue
        root = bpy.data.objects.get(name) or bpy.data.objects.get(name + "·asset")
        if root is None:
            print("HIDE-MISS", name)
            continue
        try:
            for o in [root] + list(root.children_recursive):
                o.hide_render = True
            # 躺姿角色的"站立替身"也要一起藏（否则她会同时出现两次）
            twin = bpy.data.objects.get(name + "·stand·asset")
            if twin is not None:
                for o in [twin] + list(twin.children_recursive):
                    o.hide_render = True
            # 非躺姿角色自带的"躺姿变体"也一样要藏。
            liev = bpy.data.objects.get(name + "·lie·asset")
            if liev is not None:
                for o in [liev] + list(liev.children_recursive):
                    o.hide_render = True
            hidden += 1
        except Exception as error:
            print("HIDE-ERR", name, error)
    return hidden


def _apply_cast(cast):
    # **每镜 cast 兜底显隐**（用户 2026-11-16：cast 是"这一镜该出现谁"的唯一事实源）：
    #   · 白模 .blend 被同一场所有镜头共用，whitemodel 可能把**别的镜头**才出场的人默认隐藏了
    #     （见 whitemodel.py 的 --only-actors），所以这里必须按本镜 cast 重新定一次可见性：
    #     cast 内的人显式露出、cast 外的角色藏掉（不依赖调用方另外传 hiddenActors）；
    #   · 只动带 `wm_character` 标记的**主模型**（wm_variant=main）；替身/躺姿变体由 _apply_blocking
    #     按每一帧的动作名切，不在这里统一显示（否则同一角色会同时出现两具）；
    #   · 旧 .blend 没有这个标记 → 这里什么都不做，隐藏仍由 spec.hiddenActors 兜底（旧行为不变）。
    want = set(str(x).strip() for x in (cast or []) if str(x).strip())
    if not want:
        return (0, 0)
    shown, hidden = set(), set()
    for ob in bpy.data.objects:
        who = str(ob.get("wm_character") or "").strip()
        if not who:
            continue
        if str(ob.get("wm_variant") or "main") != "main":
            continue
        vis = who in want
        try:
            for o in [ob] + list(ob.children_recursive):
                o.hide_render = not vis
            if vis:
                ob.hide_viewport = False
        except Exception as error:
            print("CAST-ERR", who, error)
            continue
        (shown if vis else hidden).add(who)
    return (len(shown), len(hidden))


_LIE_ACTION_PREFIX = ("lie", "lying", "death", "sleep")


def _is_lie_action(action):
    # 这一帧的动作用的是不是"躺/趴"类（Lie_Supine / Lie_Prone / Death01 / Sleeping…）。
    a = str(action or "").strip().lower()
    return bool(a) and a.startswith(_LIE_ACTION_PREFIX)


def _visibility_key(ob, visible, frame):
    # 给"这具模型（含子物体）"在第 frame 帧打可见性关键帧（CONSTANT 插值，避免半帧闪）。
    #   父物体隐藏不会自动隐藏子物体，所以逐个打。
    try:
        for o in [ob] + list(ob.children_recursive):
            o.hide_render = not visible
            o.keyframe_insert(data_path="hide_render", frame=int(frame))
            ad = o.animation_data
            if ad and ad.action:
                for fc in _action_fcurves(ad.action):
                    if fc.data_path == "hide_render":
                        for kp in fc.keyframe_points:
                            kp.interpolation = "CONSTANT"
    except Exception as error:
        print("VIS-KEY-FAIL", getattr(ob, "name", "?"), error)


def _make_animatable(ob):
    # **让这具模型"能求值动画"**（2026-11-08 实障 job-49e157 seg3）：
    #   白模里的"站立替身"是**隐藏着放的**（whitemodel 给整具替身置 hide_viewport=True / hide_render=True）。
    #   被 hide_viewport（监视器图标）关掉的对象在 depsgraph 里**不求值**——它的 NLA 动画根本不动，
    #   网格就一直停在白模存盘时那个姿势（实测：替身的 Sitting_Idle_Loop 已经铺上、画面里人却一直"站在台面上"）。
    #   这里把"视图/本视图层隐藏"清掉、让骨架回到可求值状态；**渲染可见性仍然只由 hide_render 关键帧控制**
    #   （见 _visibility_key），所以不会因此多出一个人。
    n = 0
    try:
        for o in [ob] + list(ob.children_recursive):
            try:
                o.hide_viewport = False
            except Exception:
                pass
            try:
                o.hide_set(False)
            except Exception:
                pass
            n += 1
    except Exception as error:
        print("ANIMATABLE-FAIL", getattr(ob, "name", "?"), error)
    return n


def _freeze_movables():
    # 把可动件（wm_role=="movable"，例如门板）固定在**动画末态**。
    #   为什么：预演逐镜独立渲染，每条片段都从第 1 帧开始 → 开合动画每镜重播一次，整场看着"门一直在开合"。
    out = 0
    for ob in bpy.data.objects:
        try:
            if str(ob.get("wm_role") or "") != "movable":
                continue
        except Exception:
            continue
        ad = ob.animation_data
        last = None
        if ad and ad.action:
            for fc in _action_fcurves(ad.action):
                if fc.data_path == "rotation_euler" and fc.array_index == 2 and fc.keyframe_points:
                    last = float(fc.keyframe_points[-1].co[1])
        if last is not None:
            ob.rotation_euler = (0.0, 0.0, last)
        if ad:
            ad.action = None
        out += 1
    return out


def _apply_blocking(scene, blocking, fps, total, keep_distance=False, lying=None, motion_actions=None):
    # 返回 landed = {applied, missingActions, actors, notes, distanceNotes, keepDistance}，原样进末行 JSON（供 Node 侧如实转述）。
    #   keep_distance=True ⇒ **完全不改 agent 给的位移**（旧行为，用于对照/回退；见 tools/previs-video.mjs 的
    #   --keep-blocking-distance）。默认 False ⇒ 按配速（WALK_PACE）修正走路段位移。
    #   lying＝本场景里**躺/趴**的角色名（用户 2026-10-23）：这些人**保持白模里的躺姿**，不放倒/不套站坐动作，
    #     否则预演视频里"躺着的人"会被动画拉回站立或坐姿（正是 job-c9aafe 里视频模型瞎猜躺姿的源头）。
    lying_set = set(lying or [])
    landed = {"applied": 0, "missingActions": [], "missingRoots": [], "actors": [], "notes": [], "distanceNotes": [],
              "keepDistance": bool(keep_distance), "motionSpans": 0}
    if not isinstance(blocking, dict):
        return landed
    actors = blocking.get("actors") or []
    if not isinstance(actors, list) or not actors:
        return landed
    # 段内动作库（列表）：先做一份"按关键帧对"的索引（原地动作恰好覆盖两个关键帧时走老路径），
    #   剩下的（跨镜切片）在后面按 [t0,t1] 单独铺一条，并用 offset 从动作中段接上。
    motion_items = list(motion_actions or [])
    motion_by_key = {}
    for m in motion_items:
        motion_by_key[(m["actor"], round(float(m["t0"]), 2), round(float(m["t1"]), 2))] = m
    for a in actors:
        if not isinstance(a, dict):
            continue
        name = str(a.get("occupant") or "").strip()
        keys = a.get("keys") or []
        if not name or not isinstance(keys, list) or not keys:
            continue
        root = bpy.data.objects.get(name + "·asset")
        if root is None:
            landed["notes"].append("角色「%s」在白模里找不到根物体（%s·asset）→ 这一位的走位没打上（可能它不是用模型/姿势库放的）" % (name, name))
            landed.setdefault("missingRoots", []).append(str(name))
            continue
        # **躺姿角色的"站立替身"**（2026-11-04 用户报障："翻身下床之后姿势没有改变，应该是蹲着了"）：
        #   躺姿在白模里是烘死的静态网格（换不了动作），所以 whitemodel 另放了一具**能动的同角色**
        #   （名字 `<角色>·stand·asset`，默认隐藏）。这里按每一帧的动作名在"躺的那具 / 站的那具"之间切可见性——
        #   翻下床、蹲起、爬出台底、跑动都由站立的那具来演。
        twin = bpy.data.objects.get(name + "·stand·asset")
        # **非躺姿角色自带的"躺的变体"**（用户 2026-11-09）：白模对每个非躺姿角色都藏了一具 `<角色>·lie`，
        #   这里按每一帧的动作名在"能动的那具 / 躺的那具"之间切可见性——不再因为站位表是蹲姿就渲不出躺姿。
        liev = bpy.data.objects.get(name + "·lie·asset")
        try:
            keys = sorted(keys, key=lambda k: float((k or {}).get("t") or 0.0))
        except Exception:
            pass

        def _frame_of(k):
            return max(1, min(int(total), 1 + int(round(float((k or {}).get("t") or 0.0) * float(fps)))))

        frames = [_frame_of(k) for k in keys]

        # ① 根物体：位置 + 朝向（heading 度→弧度；口径与 whitemodel 的 rotZ 一致：0=+Y/90=+X/180=-Y/270=-X）。
        #   **首帧补齐**：若第一个关键帧不在 t=0（如"从门里走出来"的人 t=3s 才有第一个关键帧），
        #   就在第 1 帧也补一个"＝第一个关键帧"的姿势——否则第 1..首帧之间没有关键帧，根物体会停在**白模初始位置**，
        #   到首帧再**瞬间跳**到关键帧位置（人物会闪一下）；补上之后就是"从第一个关键帧的位置开始走"。
        base_z = float(root.location.z)
        # 躺/趴的人的**放倒角在根物体上**（whitemodel 把 -90° 打在 root，不只在网格里）：打朝向关键帧时必须原样留着。
        base_rot = tuple(root.rotation_euler)
        is_lying = name in lying_set
        dual = bool(twin is not None and twin is not root)
        lie_variant = bool(liev is not None and liev is not root)
        if dual:
            # 替身是"隐藏着放"的 → 先解除隐藏，否则它的动画不求值（见 _make_animatable 头注）。
            _make_animatable(twin)
        if lie_variant:
            # 躺的变体也是隐藏着放的（静态网格，没有动画）→ 清掉视图隐藏，渲染可见性只由 hide_render 关键帧控制。
            _make_animatable(liev)
        # **躺/趴的人：root 原点在脚底，走位表的 pos 是"身体中心"**（与白模站位同一口径）。
        #   白模为了让身体中心对齐站位，把 root 挪到了 `center - 中心偏移`；这里若直接把 root.location 设成 pos，
        #   整具身体会再往一头推 ~0.87m（实测：头出台 0.73m，用户 2026-10-25 报障「上半身已经出台子」）。
        #   偏移和当时的 heading 由 whitemodel 记在 root 上（wm_center_offset / wm_heading_deg）。
        off = root.get("wm_center_offset") or [0.0, 0.0]
        h0 = float(root.get("wm_heading_deg") or 0.0)
        # 位移（x,y）：先按"走路配速"处理（keep_distance=True 时原样不动），再逐帧打关键帧。
        pos_xy = []
        for k in keys:
            p = (k or {}).get("pos") or [root.location.x, root.location.y, base_z]
            pos_xy.append([float(p[0]), float(p[1])])
        # **别把人摆进墙里**（用户 2026-11-13 报障：两个追兵一直在墙里/看不见）。
        #   走位表给的 x 常常贴着墙面（实测 x=-2，墙内表面 -2.195、人半宽 0.25 → 嵌进去 5cm）。
        #   按地面包围盒夹到"半身宽 + 5cm 余量"以内，并如实记一条。
        bounds = _floor_bounds()
        if bounds and pos_xy:
            # 0.45m ＝ 半身宽 0.25 + 手臂摆动余量 0.20：贴墙 0.30m 时摆臂会"穿墙"，看着就是撞墙。
            margin = 0.45
            clamped = 0
            for i, (x, y) in enumerate(pos_xy):
                cx = min(max(x, bounds[0] + margin), bounds[1] - margin)
                cy = min(max(y, bounds[2] + margin), bounds[3] - margin)
                if abs(cx - x) > 1e-4 or abs(cy - y) > 1e-4:
                    pos_xy[i] = [cx, cy]
                    clamped += 1
            if clamped:
                landed["notes"].append(
                    "角色「%s」有 %d 个关键帧落在墙里/贴墙，已按地面范围夹到离墙 %.2fm（半身宽+余量）"
                    % (name, clamped, margin))
        # 每段走路动作的**回放倍率**（默认 1.0＝原速）；keep_distance=True 时全保持 1.0（旧行为，逐帧一致）。
        rates = [1.0] * max(0, len(keys) - 1)
        if not keep_distance:
            skip = set()
            for i in range(len(keys) - 1):
                k0 = round(float((keys[i] or {}).get("t") or 0.0), 2)
                k1 = round(float((keys[i + 1] or {}).get("t") or 0.0), 2)
                entry = motion_by_key.get((name, k0, k1))
                if entry is None and motion_by_key and abs(k1 - total / fps) < 0.2:
                    entry = motion_by_key.get((name, k0, round(total / fps, 2)))
                if entry is not None:
                    skip.add(i)
            _match_walk_pace(name, keys, frames, pos_xy, fps, landed, rates, skip=skip)
        root_keys = [(keys[i], frames[i], pos_xy[i]) for i in range(len(keys))]
        if frames and frames[0] > 1:
            root_keys.insert(0, (keys[0], 1, pos_xy[0]))
        # **jump＝真的硬切**（用户 2026-11-07）：标了 `jump` 的那一帧，在它**前一帧**再打一个"保持上一帧"的关键帧，
        #   让姿势/高度在 1 帧内完成跳变。否则 Blender 会把 0.85m→0m 插值成"滑下来"，看起来就是人飘起来。
        #   （以前 jump 只用来免掉配速判定，渲染照旧插值——所以"省略过程"从来没真正生效过。）
        _snapped = []
        for _idx, (_k, _fr, _xy) in enumerate(root_keys):
            if (_k or {}).get("jump") is True and _idx > 0:
                _pk, _pfr, _pxy = root_keys[_idx - 1]
                _hold = max(1, int(_fr) - 1)
                if _hold > int(_pfr):
                    _snapped.append((_pk, _hold, _pxy))
            _snapped.append((_k, _fr, _xy))
        root_keys = _snapped
        # **替身的朝向口径**（用户 2026-11-08 实障）：躺着的 `heading` 是"头朝哪"，白模摆位时躺姿旋转是 `-heading`；
        #   替身（坐/站）若照站姿口径 `-(heading-180)` 去转，同一个 heading 会整整差 180°——人一坐起来就背对镜头。
        #   判定"这个 heading 是不是在说'身体没转身'"用**白模摆位时记下的 `wm_heading_deg`**（同一具身体的躺姿朝向），
        #   不能用"上一帧是不是躺姿"：预演是**按镜切块**渲的，坐起那一镜的第一帧就已经是坐姿，没有上一帧可参考
        #   （实测：那个判断在切片里不触发 → 仍然背对镜头）。
        #   · heading == 摆位朝向 ⇒ 没转身 ⇒ 用躺姿口径 `-heading`（＝面朝脚的方向，不会背对镜头）；
        #   · heading 变了 ⇒ 走位表在写"面朝哪"（站姿口径），按 `-(heading-180)` 转。
        prev_lie = None
        prev_heading = None

        def _path_heading(i):
            # 面向跟着**实际往哪走**：实测同一段 heading=270 里，女人往 +Y、两个追兵往 -Y——
            #   照 heading 转必然有一半是反的（用户 2026-11-13："两个追兵撞墙/面向不对"）。
            #   有位移就用路径方向（+180 是这套 rig 的口径），确实原地不动才退回 heading。
            xy_i = root_keys[i][2]
            for j in (i + 1, i - 1):
                if 0 <= j < len(root_keys):
                    xj, yj = root_keys[j][2][0], root_keys[j][2][1]
                    if abs(xj - xy_i[0]) + abs(yj - xy_i[1]) > 0.05:
                        dx, dy = (xj - xy_i[0], yj - xy_i[1]) if j > i else (xy_i[0] - xj, xy_i[1] - yj)
                        # 实测标定（4 个 yaw 各渲一张肉眼比对）：姿势库动作是 `root = 前进方向 + 90`
                        #   （previs 里 root = 90 - heading ⇒ heading = -前进方向）；Kimodo 动作已按同一正面口径烘平。
                        return -math.degrees(math.atan2(dy, dx))
            # **原地不动的 key：blocking heading 要换算成"行进方向"口径**（2026-12-02 实障 job-fc7b90 第13段）：
            #   下面的旋转公式是按 `_h = -行进方向角` 标定的；直接拿 heading（0=+Y / 90=+X）套进去会整体差 90°，
            #   实测：男人 heading 90（该朝东）渲成朝南、女人 heading 270（该朝西）渲成朝北（背面）。
            #   换算：heading→等价 _h = heading - 90，于是 rot = 180 - heading（0=南、90=东、180=北、270=西）。
            return float((root_keys[i][0] or {}).get("heading") or 0.0) - 90.0

        for _i, (k, fr, xy) in enumerate(root_keys):
            heading = float((k or {}).get("heading") or 0.0)
            scene.frame_set(int(fr))
            act = str((k or {}).get("action") or "").strip()
            lie_here = _is_lie_action(act) or (not act and is_lying)
            if dual:
                _visibility_key(root, lie_here, fr)
                _visibility_key(twin, not lie_here, fr)
                pz = float(((k or {}).get("pos") or [0.0, 0.0, base_z])[2])
                twin.location = (float(xy[0]), float(xy[1]), pz)
                no_turn = abs(((heading - h0 + 180.0) % 360.0) - 180.0) < 1e-3
                twin.rotation_euler = (0.0, 0.0, -math.radians(heading if no_turn else heading - 180.0))
                twin.keyframe_insert(data_path="location", frame=int(fr))
                twin.keyframe_insert(data_path="rotation_euler", index=2, frame=int(fr))
            if lie_variant:
                # **主模型 ↔ 躺姿变体**按这一帧的动作名切可见性；躺姿变体按躺姿口径摆位（身体中心对齐 pos）。
                _visibility_key(root, not lie_here, fr)
                _visibility_key(liev, lie_here, fr)
                loff = liev.get("wm_center_offset") or [0.0, 0.0]
                lh0 = float(liev.get("wm_heading_deg") or 0.0)
                lz_base = float(liev.location.z)
                lh = math.radians(float(heading) - lh0)
                lox = float(loff[0]) * math.cos(lh) - float(loff[1]) * math.sin(lh)
                loy = float(loff[0]) * math.sin(lh) + float(loff[1]) * math.cos(lh)
                lz = lz_base
                l_ground = liev.get("wm_lie_ground_z")
                if l_ground is not None:
                    lpz = (k or {}).get("pos") or [0.0, 0.0, float(l_ground)]
                    lz = lz_base + (float(lpz[2]) - float(l_ground))
                liev.location = (float(xy[0]) - lox, float(xy[1]) - loy, lz)
                liev.rotation_euler = (float(liev.rotation_euler[0]), float(liev.rotation_euler[1]), -math.radians(float(heading)))
                liev.keyframe_insert(data_path="location", frame=int(fr))
                for _axis in (0, 1, 2):
                    liev.keyframe_insert(data_path="rotation_euler", index=_axis, frame=int(fr))
            prev_lie = lie_here
            prev_heading = heading
            # **躺/趴这具整段都按躺姿口径摆**（2026-11-08 实障）：以前只在"这一帧演的是躺姿"时才用躺姿口径，
            #   替身接管的那一帧换成站姿口径 → 可见的那两秒里，躺着的人会**一边滑移 0.9m、一边转 180°**，
            #   最后滑出画（用户看到的是"人飘着/不对劲"）。这具在被替身接管时是隐藏的，位置/朝向无所谓，
            #   保持同一口径即可让切换瞬间"零位移、零转向"。
            if is_lying:
                # 身体中心 = pos ⇒ root（脚底）= pos − 中心偏移；heading 变了就把偏移一起转。
                dh = math.radians(float(heading) - h0)
                ox = float(off[0]) * math.cos(dh) - float(off[1]) * math.sin(dh)
                oy = float(off[0]) * math.sin(dh) + float(off[1]) * math.cos(dh)
                # **承载面高度跟着走位 pos.z 走**（2026-11-03）：白模摆位时记了当时的承载面 gz
                #   （wm_lie_ground_z，台面 0.755 / 地面 0）；这里把 root 按 (pos.z − gz) 平移——
                #   于是"从台面滑到地面、躲进台底、再爬出来"能真的落到那一层。
                #   老白模没有这个属性 ⇒ 保持原行为（z 固定 = 白模摆位高度），不会把旧场景里的人挪走。
                z = base_z
                lie_ground = root.get("wm_lie_ground_z")
                if lie_ground is not None:
                    pz = (k or {}).get("pos") or [0.0, 0.0, float(lie_ground)]
                    z = base_z + (float(pz[2]) - float(lie_ground))
                root.location = (float(xy[0]) - ox, float(xy[1]) - oy, z)
                # 白模把 **-90° 放倒打在根物体上**（躺姿再烘进网格）——X 角必须原样保留。
                #   **X 必须一起打关键帧**（2026-11-08 实障）：以前只插 index=2（Z），X 没有被任何曲线驱动，
                #   而循环里最后那个"坐姿"key 会把对象上的 X 写回 0 → **整段时间轴**躺着的网格都是立着的
                #   （用户看到的就是"一开始人物站着飘在台面上"）。三个通道一起插，X 才真正按躺姿保持 -90°。
                root.rotation_euler = (base_rot[0], base_rot[1], -math.radians(float(heading)))
            else:
                root.location = (float(xy[0]), float(xy[1]), base_z)   # pos.z 就当"站在地面"，用根物体原来的 z（＝0）
                # **朝向差 90° 的校正 + 面向跟着路径走**（用户 2026-11-13 实障：两个追兵"撞墙/横着跑"）。
                #   实测：heading 270 时，脚尖量出来是 -179.7°；减 90° 后 = +90.3° ＝ 前进方向。
                #   heading 用 `_path_heading`（路径方向），不用走位表里那个不可靠的 heading 字段。
                _h = _path_heading(_i)
                root.rotation_euler = (0.0, 0.0, -math.radians(_h - 180.0) - math.pi / 2)
            root.keyframe_insert(data_path="location", frame=int(fr))
            for _axis in (0, 1, 2):
                root.keyframe_insert(data_path="rotation_euler", index=_axis, frame=int(fr))
        # 位移要**恒速**：Blender 默认关键帧是 Bezier（缓入缓出），会让根物体在每段开头/结尾减速——
        #   脚还在按步频走、人却在减速 ⇒ 又滑一点。把根物体的 location 曲线改成 LINEAR，全程匀速（配速才有意义）。
        #   只动 location（**不碰** heading 曲线）：朝向该变还得变，只是不让位移忽快忽慢。
        #   keep_distance=True 时**整段跳过**（连同配速修正）⇒ 与旧行为逐帧一致，方便对照。
        if not keep_distance:
            try:
                ad = root.animation_data
                if ad and ad.action:
                    for fc in _action_fcurves(ad.action):
                        if fc.data_path.endswith("location"):
                            for kp in fc.keyframe_points:
                                kp.interpolation = "LINEAR"
            except Exception as error:
                landed["notes"].append("角色「%s」根位移曲线没能设成恒速（LINEAR）：%s（位移仍按关键帧走，可能略有缓入缓出）" % (name, error))

        # 躺/趴：白模里已经把"躺好"的姿势**烘成静态网格**（whitemodel._freeze_pose，没有骨架了）→
        #   这里只打走位/朝向，**不套任何站、坐动作**（套了就会把人从台面上拉起来）。
        if name in lying_set and not dual:
            landed["notes"].append("角色「%s」是躺/趴姿：预演视频里保持静态躺姿（不套站/坐动作）" % name)
            landed["applied"] += 1
            landed["actors"].append(name)
            continue
        # ② 骨架：按关键帧切动作（NLA strip）。没有骨架就只留走位，如实记一条。
        arm = _actor_armature(twin if dual else root)
        if arm is None:
            landed["notes"].append("角色「%s」没有骨架 → 只打了走位（位置/朝向），动作没切" % name)
            landed["applied"] += 1
            landed["actors"].append(name)
            continue
        own = _actor_own_actions(arm)
        default = arm.animation_data.action if arm.animation_data else None
        if arm.animation_data is None:
            arm.animation_data_create()
        # 清掉导入器 stash 的一堆 NLA 轨道 + 活动 action：否则它们会和我们的 strip 叠着算/抢着驱动。
        for tr in list(arm.animation_data.nla_tracks):
            arm.animation_data.nla_tracks.remove(tr)
        arm.animation_data.action = None
        # 逐段决定用哪条动作：缺失 → 退回上一条 / 角色默认动作，并**如实记 note**。
        eff = []
        used_motion = set()
        prev = default
        for k in keys:
            want = str((k or {}).get("action") or "").strip()
            # **"坐在抬高的承载面上"不许用坐椅子动作**（用户 2026-11-08：坐在台面上应该和坐在地上一个效果）：
            #   动作库的 `Sitting_*` 是**坐椅子**——髋比座面高 0.68m、小腿垂下、脚悬空，用在台面上就是"飘在台上"。
            #   替身（躺→坐/站的那具）身上备着程序姿势 `Sit_Legs_Straight`（坐在面上、双腿伸直平放），这里直接换掉，
            #   并如实记一条（不静默替换）。
            seat_z = float(((k or {}).get("pos") or [0.0, 0.0, 0.0])[2] or 0.0)
            straight_sit = _find_own_action(own, "Sit_Legs_Straight") if dual else None
            if want and dual and straight_sit is not None and seat_z > 0.3 and _norm_action(want).startswith("sitting"):
                landed["notes"].append("角色「%s」坐在抬高的承载面（z=%.2fm）上，动作「%s」是坐椅子（小腿垂下、人会浮空）"
                                       " → 换成程序姿势「%s」（坐在面上、双腿伸直平放）"
                                       % (name, seat_z, want, straight_sit.name))
                act = straight_sit
                eff.append(act)
                prev = act or prev
                continue
            act = _find_own_action(own, want) if want else None
            if act is None:
                act = prev
                # **替身不认"躺姿动作"是正常的**（不是缺失）：这一段画面上是躺姿那具（见上面的可见性切换），
                #   替身这时候本来就该闲着——报成"缺失"会误导人以为动作库没这个动作（实测日志里每次都在报）。
                if want and not (dual and _is_lie_action(want)):
                    landed["missingActions"].append({"actor": name, "action": want})
                    landed["notes"].append("角色「%s」要的动作「%s」在白模里找不到 → 这一段退化为「%s」"
                                           % (name, want, act.name if act is not None else "（无，保持默认姿势）"))
            prev = act or prev
            eff.append(act)
        # **首帧到首个关键帧之间**（t=0 → frames[0]）这段"空格子"要填什么——这是本轮修掉的坑（用户 2026-10-16）：
        #   病状：某角色的**首个关键帧在 t=3s**、且那条动作是走路类（如宗馨薇"从卷帘门阴影里走出来"＝Walk_Loop）
        #     时，旧代码把**第一段动作从第 1 帧往前铺**（f0=1）——于是第 1–72 帧也铺上 Walk_Loop：
        #     可那段里**根物体还没开始位移**（位移从首个关键帧才开始），结果就是"人不动、脚在原地走"的**原地踏步**；
        #     而预演会被当运动参考喂给视频模型 → 这段假踏步被照抄进正片。
        #   口径（治本）：**走路类动作只在它自己的区间 [frames[i], frames[i+1]] 内铺**，绝不提前铺；
        #     首帧前那段改铺**该角色自己的静止动作**（优先 whitemodel 给他套的默认 idle/crouch，否则他动作里第一个非走路动作）——
        #     人"还没走过去"时就该站着/蹲着，而不是原地踏步。取不到静止动作就**保持默认姿势也不铺走路**，并如实记一条。
        def _rest_action():
            # 给"首帧前那段"选静止动作：**只认非走路动作**（否则等于换个名字继续原地踏步）。
            if default is not None and not _is_locomotion(default.name):
                return default
            for a in eff:
                if a is not None and not _is_locomotion(a.name):
                    return a
            return None

        for i, act in enumerate(eff):
            if act is None:
                continue
            loco = _is_locomotion(act.name)
            # 段内动作（Kimodo）：这一段的关键帧时间窗对上动作库就直接用它，倍率 1.0（动作本身就是按这段时长烘的）。
            mot = None
            if motion_items and i < len(keys) - 1:
                k0 = round(float((keys[i] or {}).get("t") or 0.0), 2)
                k1 = round(float((keys[i + 1] or {}).get("t") or 0.0), 2)
                mot = motion_by_key.get((name, k0, k1))
                if mot is None and abs(k1 - total / fps) < 0.2:
                    mot = motion_by_key.get((name, k0, round(total / fps, 2)))
            if mot is not None:
                act = mot["action"]
                loco = True
                used_motion.add((name, round(float(mot.get("t0")), 2), round(float(mot.get("t1")), 2)))
                landed["motionSpans"] = int(landed.get("motionSpans") or 0) + 1
                landed["notes"].append("角色「%s」第 %d 段用**段内动作库**「%s」（Kimodo 生成、原地烘焙，按 %d 帧原速播放）"
                                       % (name, i + 1, act.name,
                                          int((frames[i + 1] if i + 1 < len(frames) else total) - frames[i])))
            if i == 0:
                # 第一段：走路类**不从第 1 帧往前铺**（前面那段交给下面的静止动作 strip）；非走路类照旧从第 1 帧铺起。
                f0 = int(frames[0]) if loco else 1
                if loco and f0 > 1:
                    t0 = float((keys[0] or {}).get("t") or 0.0)
                    rest = _rest_action()
                    if rest is not None:
                        try:
                            _add_nla_strip(arm, rest, 1, f0 - 1, 1.0)
                            landed["notes"].append(
                                "角色「%s」首个关键帧（t=%.2fs）是走路动作「%s」：第 1–%d 帧不铺走路、改铺静止动作「%s」"
                                "（避免「人还没走起来、脚已经原地踏步」被当运动参考喂给视频模型）"
                                % (name, t0, act.name, f0 - 1, rest.name))
                        except Exception as error:
                            landed["notes"].append("角色「%s」首帧前那段没能铺静止动作「%s」：%s" % (name, rest.name, error))
                    else:
                        landed["notes"].append(
                            "角色「%s」首个关键帧（t=%.2fs）是走路动作「%s」，但找不到可用的非走路动作 → 第 1–%d 帧保持默认姿势"
                            "（**不铺走路**，宁可不铺也不铺出原地踏步）" % (name, t0, act.name, f0 - 1))
            else:
                f0 = frames[i]
            f1 = int(total) if i == len(eff) - 1 else max(frames[i], frames[i + 1] - 1)
            # 只在这段**真播的是走路动作**时才用倍率（避免"要的动作缺失、退化成非走路动作"时错套走路倍率）。
            rate = rates[i] if (i < len(rates) and loco) else 1.0
            try:
                _add_nla_strip(arm, act, f0, f1, rate)
            except Exception as error:
                landed["notes"].append("角色「%s」第 %d 段动作「%s」没能铺到时间轴：%s" % (name, i + 1, act.name, error))
        # **跨镜切片动作**（用户 2026-11-29）：没对上关键帧对的那几条，按 [t0,t1] 单独铺在更高轨道上，
        #   并用 offset 从动作中段接上（下床 2.8s 会跨 2–3 个镜头，不切就永远播不到）。
        try:
            fps_now = float(fps or 24)
        except Exception:
            fps_now = 24.0
        for m in motion_items:
            if m.get("actor") != name:
                continue
            key = (name, round(float(m.get("t0")), 2), round(float(m.get("t1")), 2))
            if key in used_motion:
                continue
            mt0 = float(m.get("t0") or 0.0)
            mt1 = float(m.get("t1") or 0.0)
            if mt1 <= mt0:
                continue
            mf0 = max(1, int(round(mt0 * fps_now)) + 1)
            mf1 = max(mf0 + 1, int(round(mt1 * fps_now)))
            try:
                _add_nla_strip(arm, m["action"], mf0, mf1, 1.0, action_start=float(m.get("offset") or 0.0))
                landed["motionSpans"] = int(landed.get("motionSpans") or 0) + 1
                landed["notes"].append("角色「%s」用段内动作库「%s」覆盖 %d–%d 帧（从动作 %.2fs 处接，跨镜切片）"
                                       % (name, m["action"].name, mf0, mf1, float(m.get("offset") or 0.0)))
            except Exception as error:
                landed["notes"].append("角色「%s」段内动作「%s」没能铺到时间轴：%s" % (name, m["action"].name, error))
        landed["applied"] += 1
        landed["actors"].append(name)
    print("BLOCKING", json.dumps(landed, ensure_ascii=False))
    return landed


# 机位补光的能量（与 whitemodel.py 的 wm-camfill 一致）。
_CAMFILL_ENERGY = 90.0


def _ensure_shot_camera(cid, cdef):
    # 按**这一镜自带的机位定义**建/改一台相机（用户 2026-10-25 定：机位按每段拍摄内容决定，不从固定池里挑）。
    #   每一镜都是一个独立的 Blender 进程（只渲这一镜），所以同名覆盖是安全的。
    name = cid or "shot-cam"
    obj = bpy.data.objects.get(name)
    if obj is None or obj.type != "CAMERA":
        data = bpy.data.cameras.new(name)
        obj = bpy.data.objects.new(name, data)
        bpy.context.scene.collection.objects.link(obj)
    obj.data.lens = float(cdef.get("lens") or 50.0)
    pos = cdef.get("pos") or []
    if len(pos) == 3:
        obj.location = (float(pos[0]), float(pos[1]), float(pos[2]))
    for con in list(obj.constraints):
        if con.type == "TRACK_TO":
            obj.constraints.remove(con)
    look = cdef.get("lookAt") or []
    if len(look) == 3:
        target = bpy.data.objects.get(name + "-look")
        if target is None:
            target = bpy.data.objects.new(name + "-look", None)
            bpy.context.scene.collection.objects.link(target)
        target.location = (float(look[0]), float(look[1]), float(look[2]))
        con = obj.constraints.new(type="TRACK_TO")
        con.target = target
        con.track_axis = "TRACK_NEGATIVE_Z"
        con.up_axis = "UP_Y"
    bpy.context.view_layer.update()
    return obj


def _setup_camera_fill(resolved, plan, total):
    # 机位补光（用户 2026-10-21 报障：摄像机经常拍到一片黑）——与 whitemodel.py 的 wm-camfill 同一口径：
    #   在相机位置挂一盏向前的面光，保证"镜头看到的东西一定被照亮"，室内/背光/贴墙机位都不再整片黑。
    # 与白模渲染的差别：这里一次要渲很多镜、镜头之间靠 marker **硬切相机**（渲染过程中没有"当前相机"可挂），
    #   所以**每台机位各挂一盏、父级绑到该相机上跟着它走**（运镜时也跟着动）；
    #   并且只在**它自己的镜头区间点亮**、其余帧能量为 0（多盏同时亮会整场过曝）。
    ranges = {}
    for p in plan:
        ranges.setdefault(p["camera"], []).append((int(p["start"]), int(p["start"]) + int(p["frames"]) - 1))
    made = 0
    for r in resolved:
        cid, obj = r["cam_id"], r["obj"]
        spans = ranges.get(cid) or []
        if not spans:
            continue
        name = "wm-camfill-" + str(cid)
        try:
            fill = bpy.data.objects.get(name)
            if fill is None:
                bpy.ops.object.light_add(type="AREA", location=(0.0, 0.0, 0.0))
                fill = bpy.context.active_object
                fill.name = name
                fill.data.energy = 0.0
                fill.data.size = 2.5
                fill.data.color = (1.0, 0.96, 0.9)
            fill.parent = obj
            bpy.context.view_layer.update()
            fill.matrix_world = obj.matrix_world
            fill.data.energy = 0.0
            fill.data.keyframe_insert(data_path="energy", frame=1)
            for start, end in spans:
                if start > 1:
                    fill.data.energy = 0.0
                    fill.data.keyframe_insert(data_path="energy", frame=start - 1)
                fill.data.energy = _CAMFILL_ENERGY
                fill.data.keyframe_insert(data_path="energy", frame=start)
                fill.data.keyframe_insert(data_path="energy", frame=end)
                if end < total:
                    fill.data.energy = 0.0
                    fill.data.keyframe_insert(data_path="energy", frame=end + 1)
            made += 1
        except Exception as error:
            print("CAMFILL-FAIL", cid, error)
    print("CAMFILL", made)


def _render_settings(scene, w, h, fps):
    # 分辨率与帧率按镜头表来；编码口径＝H.264 / MP4 / CRF HIGH / preset GOOD（画质够用、体积可控）。
    scene.render.resolution_x = int(w)
    scene.render.resolution_y = int(h)
    scene.render.resolution_percentage = 100
    scene.render.fps = int(fps)
    scene.render.fps_base = 1.0
    # Blender 5：图像/视频分成两个 media_type，不先切 VIDEO 的话 file_format 的枚举里**没有 FFMPEG**
    #   （实测 5.1.2：直接设 FFMPEG 报 enum not found，旧代码在这台机器上根本渲不出 mp4）。
    try:
        scene.render.image_settings.media_type = "VIDEO"
    except Exception:
        pass
    scene.render.image_settings.file_format = "FFMPEG"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "HIGH"
    scene.render.ffmpeg.ffmpeg_preset = "GOOD"


def _find_output(out_dir, name):
    # Blender 渲动画会给文件名**自动补一段帧号**（如 seg1-8s0001-0192.mp4）——这里自己找出来，
    #   找不到就退回目录里任意一个 mp4（Node 侧还会再结构校验一次）。
    cands = sorted(glob.glob(os.path.join(out_dir, str(name) + "*.mp4")))
    if not cands:
        cands = sorted(glob.glob(os.path.join(out_dir, "*.mp4")))
    return cands[0] if cands else ""


# ── 镜头自检（与 whitemodel.py 的机位自检**同一口径**：真实射线 + 落体内 + 结果兜底）──
# 为什么静态机位检了、运镜还要再检（用户 2026-10-16 原话）："机位这个必须要准确，**和可以拍到想要的运镜**，
#   如果被后面的物体挡住，这个肯定是不行的。" ——静态机位在 whitemodel.py 已检；但**运镜是镜内的运动**：
#   推镜会朝 lookAt 推进，末帧机位可能推进墙里/推进主体，首帧看不见的东西末帧可能挡上。所以这里对
#   **每一镜的首帧与末帧**各跑一次同样的几何检测（射线遮挡 + 落体内），结论随末行 JSON 的 shotChecks 交给 Node 侧出告警。
# 判定口径**只看几何、只报事实**（与 whitemodel.py 一致，见那边的注释）：容差随到目标距离缩放、上限 1.0m。
def _inside_mesh(obj, world_pos):
    # 判"世界坐标点是否在这个网格**体积内部**"：点换算到物体本地空间 → 取网格上最近点 → 看最近点法线朝向。
    #   （与 whitemodel.py 同一实现：闭合网格内部点的最近点法线朝外、点在内侧 ⇒ 点乘 < 0；中空的 frame 天然判外部。）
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
    #   space（墙/盒）+ asset（楼体/家具都算实体）——相机埋进楼/家具里同样是"一片黑/穿模"（与 whitemodel.py 同一口径）。
    solids = []
    for o in bpy.data.objects:
        if o.type != "MESH" or o.get("wm_role") not in ("space", "asset"):
            continue
        lo, hi = _space_solids_bbox(o)
        if lo[0] <= hi[0]:
            solids.append((o, lo, hi))
    return solids


def _space_solids_bbox(o):
    # 单个网格对象的世界包围盒（按求值结果量——贴图/骨骼/约束后的真实几何）。
    import mathutils
    dg = bpy.context.evaluated_depsgraph_get()
    lo = [1e9, 1e9, 1e9]
    hi = [-1e9, -1e9, -1e9]
    try:
        ev = o.evaluated_get(dg)
        me = ev.to_mesh()
    except Exception:
        me = None
    if me is None:
        return lo, hi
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
    return lo, hi


def _unmodeled_ratio(scene, obj):
    # "机位有没有看向没建模的地方"（用户 2026-10-21，与 whitemodel.py 同一实现/同一阈值）：
    #   水平方向上扇形打 7 条射线，40m 内什么都没打到的比例 > 25% → 这一侧根本没有体量，
    #   视频模型会照着"空白"瞎编。只测水平：往天上打不到东西是正常的（天空），不算未建模。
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
            if not hit or float((loc - pos).length) > 40.0:
                miss += 1
        return miss / samples
    except Exception as error:
        print("UNMODELED-CHECK-FAIL", error)
        return 0.0


def _check_at(scene, dg, solids, pos, target, cam_obj=None):
    # 对"一个机位位置 + 一个目标点"做几何自检，返回 {ok, blockedBy, hitDistance, targetDistance, insideBy, unmodeledRatio, unmodeled, note}。
    import mathutils
    origin = mathutils.Vector((float(pos[0]), float(pos[1]), float(pos[2])))
    tv = mathutils.Vector((float(target[0]), float(target[1]), float(target[2])))
    delta = tv - origin
    td = float(delta.length)
    if td < 1e-6:
        return {"ok": True, "blockedBy": "", "hitDistance": None, "targetDistance": 0.0,
                "insideBy": "", "unmodeledRatio": 0.0, "unmodeled": False,
                "note": "机位与目标几乎重合，无法做射线判定"}
    hit, hit_loc, _n, _i, hit_obj, _m = scene.ray_cast(dg, origin, delta.normalized())
    blocked_by, hit_distance = "", None
    if hit:
        hit_distance = float((hit_loc - origin).length)
        blocked_by = hit_obj.name if hit_obj is not None else ""
    tol = min(1.0, 0.35 * td)
    blocked = bool(hit) and hit_distance is not None and hit_distance < td - tol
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
        parts.append("机位落在实体「%s」内部" % inside_by)
    if blocked:
        parts.append("视线首个命中「%s」@ %.2fm（< 到目标 %.2fm − 容差 %.2fm）" % (blocked_by, hit_distance, td, tol))
    elif hit:
        parts.append("视线首命中「%s」@ %.2fm（≥ 到目标 %.2fm − 容差 %.2fm，视为未挡）" % (blocked_by, hit_distance, td, tol))
    else:
        parts.append("视线无命中")
    unmodeled = _unmodeled_ratio(scene, cam_obj) if cam_obj is not None else 0.0
    if unmodeled > 0.25:
        parts.append("横向视野有 %d%% 打不到任何体量（40m 内无命中）＝看向未建模区域" % round(unmodeled * 100))
    return {"ok": (not inside_by and not blocked), "blockedBy": blocked_by if blocked else "",
            "hitDistance": hit_distance, "targetDistance": td, "insideBy": inside_by,
            "unmodeledRatio": round(unmodeled, 2), "unmodeled": unmodeled > 0.25,
            "note": "；".join(parts)}


# 结果兜底探针（与 whitemodel.py 的 _blank_metric 同一实现/同一阈值）：读回渲出来的 PNG，判"整幅一色"。
#   为什么镜头这边也留它：推镜末帧最可能就是"被糊满"的那一帧，而它同样可能推不出来（几何判定判"没问题"）。
_BLANK_BLOCK = 16
_BLANK_VAR_T = 1e-5


def _blank_metric(path):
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
        if hh < b or ww < b:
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
    if len(args) < 3:
        _say({"ok": False, "error": "用法：-- <blend> <outDir> <shots.json>"})
        sys.exit(1)
    blend_path, out_dir, shots_path = args[0], args[1], args[2]
    # 第 4 个参数（可选）：`stills` = **只按镜各渲一张关键帧**（给分镜师"看实际画面"用），不渲整段视频。
    mode = str(args[3] if len(args) > 3 else "video").strip().lower()
    if not os.path.exists(blend_path):
        _say({"ok": False, "error": "打不开白模：文件不存在 %s" % blend_path})
        sys.exit(1)
    with open(shots_path, "r", encoding="utf-8") as fh:
        spec = json.load(fh)

    shots = spec.get("shots") or []
    if not shots:
        _say({"ok": False, "error": "镜头表里没有 shots（没镜头就渲不出视频）"})
        sys.exit(1)
    name = str(spec.get("name") or "previs")
    width = int(spec.get("width") or 608)
    height = int(spec.get("height") or 352)
    fps = int(spec.get("fps") or 24)

    # 打开白模（相机/灯光/世界/人物动作都在里面）。用 open_mainfile 覆盖掉 --factory-startup 的空白场景。
    bpy.ops.wm.open_mainfile(filepath=blend_path)
    scene = bpy.context.scene
    # 段内动作库（Kimodo）：先 append 进当前文件，_apply_blocking 里按角色+时间窗挂上去。
    motion_actions = _load_motion_actions(spec.get("motion") or [])

    # **先校验全部机位都在**（缺一台就如实报错退出，别渲到一半才发现）：按 id 找白模里的相机对象。
    #   · 镜头自带 `cameraDef`（按这一段内容定的 pos/lookAt/lens，用户 2026-10-25 定）→ 就地建/改这台相机；
    #   · 没带定义 → 才按 id 去白模里找（复用检查机位）。
    resolved = []
    missing = []
    for s in shots:
        cid = str(s.get("camera") or "").strip()
        cdef = s.get("cameraDef") if isinstance(s.get("cameraDef"), dict) else None
        obj = bpy.data.objects.get(cid) if cid else None
        if cdef and isinstance(cdef.get("pos"), list) and isinstance(cdef.get("lookAt"), list):
            try:
                obj = _ensure_shot_camera(cid, cdef)
            except Exception as error:
                print("SHOT-CAMERA-FAIL", cid, error)
                obj = None
        if obj is None or obj.type != "CAMERA":
            missing.append(cid or "(空)")
            continue
        resolved.append({"cam_id": cid, "obj": obj, "shot": s})
    if missing:
        _say({"ok": False, "error": "白模里找不到这些机位相机：%s（相机名＝机位 id）" % "、".join(missing)})
        sys.exit(1)

    # **机位不能埋在墙里**（用户 2026-11-13 报障：两个追兵一直看不见——实测这一镜的机位落在
    #   「左墙·墙段2」内部，画面里当然只有墙）。按墙面体量的包围盒判定，沿"朝向目标"方向挪出来，
    #   挪动的量如实写进末尾 JSON 的 notes（不静默改构图）。
    wall_boxes = []
    for ob in bpy.data.objects:
        if ob.type != "MESH" or "墙" not in ob.name:
            continue
        pts = [ob.matrix_world @ mathutils.Vector(c) for c in ob.bound_box]
        wall_boxes.append((ob.name,
                           min(p.x for p in pts) - 0.02, max(p.x for p in pts) + 0.02,
                           min(p.y for p in pts) - 0.02, max(p.y for p in pts) + 0.02,
                           min(p.z for p in pts) - 0.02, max(p.z for p in pts) + 0.02))
    cam_notes = []

    def _inside_any_wall(p):
        for _n, x0, x1, y0, y1, z0, z1 in wall_boxes:
            if x0 <= p.x <= x1 and y0 <= p.y <= y1 and z0 <= p.z <= z1:
                return _n
        return ""

    for r in resolved:
        obj = r["obj"]
        shot = r["shot"]
        # **穿墙/剖面镜头**（用户 2026-11-19）：机位是故意放在墙外/墙里的，不许把它挪出来；
        #   挡在前面的体量由 hiddenBoxes 按镜隐藏。XRAY 标记优先看 spec.xrayCameras，其次看镜头自带。
        if str(r.get("cam_id") or "") in set(str(x) for x in (spec.get("xrayCameras") or [])) \
                or shot.get("xray"):
            print("CAMERA-XRAY", r.get("cam_id"))
            continue
        look = (shot.get("cameraDef") or {}).get("lookAt") or []
        if len(look) != 3:
            continue
        hit_name = _inside_any_wall(obj.location)
        if not hit_name:
            continue
        target = mathutils.Vector(look)
        step = (target - obj.location)
        if step.length < 1e-4:
            continue
        step.normalize()
        moved = 0.0
        for _ in range(60):                      # 最多挪 6m，够了就停
            obj.location = obj.location + step * 0.1
            moved += 0.1
            if not _inside_any_wall(obj.location):
                break
        cam_notes.append("机位「%s」原本落在实体「%s」内部 → 已沿视线朝目标挪出 %.1fm" % (r["cam_id"], hit_name, moved))
        print("CAMERA-OUT", r["cam_id"], hit_name, round(moved, 2))

    # 第一人称 POV：相机就在头/眼位附近，近裁剪面调小，避免把"自己的脸/头"裁成一块肉色糊屏。
    pov_cams = 0
    for r in resolved:
        if str(r["shot"].get("pov") or "").strip():
            try:
                r["obj"].data.clip_start = 0.02
                pov_cams += 1
            except Exception as error:
                print("POV-CLIP-FAIL", r["cam_id"], error)
    if pov_cams:
        print("POV-CAMERAS", pov_cams)

    # 人物动作循环（必须在给相机打关键帧之前）。
    _loop_actions()

    # 先抓每台机位的 lookAt **基准**（必须在给任何 look 空物体打关键帧之前抓到）——
    #   旋转类运镜要把它挪到新方向；非旋转镜还要把它钉回基准（look 是**跨镜共享**的同一个空物体，
    #   被转过之后若不归位，后面同机位的固定镜会残留之前的角度）。
    base_look, look_objs, look_animated = {}, {}, set()
    for r in resolved:
        cid = r["cam_id"]
        if cid in base_look:
            continue
        tgt = _look_target_obj(r["obj"], cid)
        look_objs[cid] = tgt
        base_look[cid] = mathutils.Vector(tgt.location) if tgt is not None else None
    for r in resolved:
        if str(r["shot"].get("move") or "none") in ROTATION_MOVES and look_objs.get(r["cam_id"]) is not None:
            look_animated.add(r["cam_id"])

    # 时间轴：清掉旧 marker，逐镜累加起点，用 **marker 绑相机** 做镜间硬切（marker 到点即切那台相机）。
    for m in list(scene.timeline_markers):
        scene.timeline_markers.remove(m)
    frame = 1
    marker_names = set()
    plan = []
    for r in resolved:
        s = r["shot"]
        cid = r["cam_id"]
        frames = int(s.get("frames") or 0)
        if frames <= 0:
            _say({"ok": False, "error": "机位「%s」的 frames 必须是正整数（收到 %s）" % (cid, s.get("frames"))})
            sys.exit(1)
        start = frame
        end = frame + frames - 1
        move = str(s.get("move") or "none")
        # marker 名要唯一（同名会被 Blender 加 .001 后缀）——用「序号-机位」拼。
        mname = "%d-%s" % (len(plan) + 1, cid)
        while mname in marker_names:
            mname += "_"
        marker_names.add(mname)
        mk = scene.timeline_markers.new(mname, frame=start)
        mk.camera = r["obj"]
        # 按 move 落关键帧：**固定镜头（none）不动**；未知取值原样保留、按固定镜头出（不许假装做了）。
        applied = True
        if move == "none":
            applied = False                             # 本来就不动，无需"实现"
        elif move in POSITION_MOVES:
            amount = _clamp_amount(s.get("amount"))
            applied = _position_move(r["obj"], cid, base_look.get(cid), start, end, move, amount, scene)
        elif move in ROTATION_MOVES:
            amount = _clamp_amount(s.get("amount"))
            applied = _rotation_move(r["obj"], cid, look_objs.get(cid), start, end, move, amount, scene)
        else:
            applied = False
            print("MOVE-UNSUPPORTED 机位「%s」的运镜「%s」未实现 → 原样保留、这一镜按固定镜头出" % (cid, move))
        # 这台机位若在别的镜里被"转过头"，非旋转镜要把 look 钉回基准，避免残留角度。
        if cid in look_animated and move not in ROTATION_MOVES:
            _pin_look(look_objs.get(cid), base_look.get(cid), start, end, scene)
        entry = {"camera": cid, "start": start, "frames": frames, "move": move}
        if move != "none" and not applied:
            entry["note"] = ("运镜「%s」这一镜未能实现（机位缺 lookAt 点），按固定镜头出" % move) if move in SUPPORTED_MOVES \
                else ("运镜「%s」超出下游能力（未实现），原样保留、这一镜按固定镜头出" % move)
        plan.append(entry)
        frame = end + 1

    total = frame - 1
    scene.frame_start = 1
    scene.frame_end = total

    # 走位表（可选）：给了才动人物——**不给就与现在完全一致**（人物照旧只有 slot 给的那一个姿势在循环）。
    #   必须在 _loop_actions()（相机/人物动作循环）之后、且在渲之前做：这样给人物根物体打的 location/rotation 关键帧
    #   不会被 CYCLES modifier 套上（否则根物体自己那条曲线也会循环，走位就会反复来回跳）。
    #   keepBlockingDistance=true ⇒ 不改 agent 给的位移（旧行为，对照/回退用）；默认按配速修正走路段位移。
    #   lying＝白模里 `lie:true` 的角色（躺/趴）：这些人保持躺姿，不套站/坐动作（用户 2026-10-23）。
    lying_names = list(spec.get("lyingActors") or [])
    if not lying_names:
        lying_names = [str(a.get("name") or "") for a in (spec.get("actors") or []) if isinstance(a, dict) and a.get("lie")]
    # **可动件固定在动画末态**（2026-11-04 用户报障："那个门一直在开合"）：预演是**逐镜独立渲**的，
    #   每条片段都从第 1 帧开始 → 门（wm_role=movable）的开合动画每镜重播一次，整场看着就是门不停开合。
    #   预演里没有"整场连续时间"可对齐，所以统一停在末态（开到位），整场不再重播。
    try:
        frozen = _freeze_movables()
        if frozen:
            print("MOVABLES-FROZEN", frozen)
    except Exception as error:
        print("MOVABLE-FREEZE-FAIL", error)
    blocking_landed = _apply_blocking(scene, spec.get("blocking"), fps, total,
                                      bool(spec.get("keepBlockingDistance")), lying=lying_names,
                                      motion_actions=motion_actions)

    # **朝向自动对准**（用户 2026-11-13）：走位表 heading 不可靠、两套动作的正面也不同，
    #   所以按"实际迈步方向"把每个站着的人整体转到位（结论写进 blocking.notes）。
    try:
        for _a in ((spec.get("blocking") or {}).get("actors") or []):
            _nm = str(_a.get("occupant") or "").strip()
            _keys = _a.get("keys") or []
            if not _nm or len(_keys) < 2:
                continue
            _r = bpy.data.objects.get(_nm + "·asset")
            if _r is None or _r.get("wm_lie_ground_z") is not None:
                continue
            _pos = []
            for _k in _keys:
                _p = _k.get("pos") or [0, 0, 0]
                _pos.append([float(_p[0]), float(_p[1])])
            _auto_aim(scene, _r, _actor_armature(_r), _pos, total, blocking_landed, _nm)
    except Exception as _e:
        print("AUTO-AIM-FAIL", _e)

    # **机位自动取景**（用户 2026-11-13："这两个人我就没看到"——投影实测 0/31 帧在画内）。
    #   做法：把这一镜所有角色的走位点算成包围范围 → 机位改瞄它们的重心，镜头焦距收到"刚好都框进去"，
    #   焦距夹在 [12, 24]mm（只允许变广，不替换原构图意图），每次改动如实记一条。
    try:
        _actors = (spec.get("blocking") or {}).get("actors") or []
        # **单拍某人 / 切镜镜头可以关掉自动取景**（用户 2026-11-14：「追/逃用切镜表现距离，别把所有人塞进一个画面」）：
        #   镜头写成 `"autoFit": false` 就完全按镜头表给的机位/焦距出，不改成"全员重心 + 广角"。
        #   不写＝保持旧行为（默认把本镜所有角色都框进来）。
        _shot0 = (spec.get("shots") or [{}])[0] if isinstance(spec.get("shots"), list) else {}
        _pts = []
        if _shot0.get("autoFit") is False:
            print("CAMERA-FIT-SKIP 按镜头要求保持原机位")
        else:
            for _a in _actors:
                for _k in (_a.get("keys") or []):
                    _p = _k.get("pos") or [0, 0, 0]
                    _pts.append([float(_p[0]), float(_p[1]), 1.05])
        if _pts:
            _cen = mathutils.Vector((sum(p[0] for p in _pts) / len(_pts),
                                     sum(p[1] for p in _pts) / len(_pts), 1.05))
            _sensor = 36.0
            for _r in resolved:
                _cam = _r["obj"]
                _look = bpy.data.objects.get(str(_r["cam_id"]) + "-look")
                if _look is None:
                    continue
                _look.location = _cen
                bpy.context.view_layer.update()
                _fwd = (_cen - _cam.location)
                if _fwd.length < 0.3:
                    continue
                _fwd.normalize()
                _right = _fwd.cross(mathutils.Vector((0, 0, 1)))
                if _right.length < 1e-4:
                    continue
                _right.normalize()
                _up = _right.cross(_fwd)
                _ha = _va = 0.0
                for _p in _pts:
                    _v = mathutils.Vector(_p) - _cam.location
                    _z = _v.dot(_fwd)
                    if _z <= 0.2:
                        continue
                    _ha = max(_ha, abs(_v.dot(_right) / _z))
                    _va = max(_va, abs(_v.dot(_up) / _z))
                _need_h = (_sensor / 2.0) / (_ha * 1.15) if _ha > 1e-4 else 99.0
                _need_v = ((_sensor * height / width) / 2.0) / (_va * 1.15) if _va > 1e-4 else 99.0
                _lens = max(12.0, min(24.0, _need_h, _need_v))
                if abs(_lens - _cam.data.lens) > 0.5:
                    cam_notes.append("机位「%s」按本镜全部角色重新取景：焦距 %.1f → %.1fmm，瞄准点改为三人重心"
                                     % (_r["cam_id"], _cam.data.lens, _lens))
                    print("CAMERA-FIT", _r["cam_id"], round(_cam.data.lens, 1), "->", round(_lens, 1))
                    _cam.data.lens = _lens
    except Exception as _e:
        print("CAMERA-FIT-FAIL", _e)

    # **每镜 cast**（2026-11-16）：cast 来自 `shots-<段>.json` 的 `shot.cast`；Node 侧（tools/previs-video.mjs）
    #   只转发固定参数，所以按镜 cast 走**环境变量 PREVIS_CAST**（Blender 子进程继承）——两种都认，spec 优先。
    try:
        cast = spec.get("cast")
        if not isinstance(cast, list) or not cast:
            cast = [x.strip() for x in str(os.environ.get("PREVIS_CAST") or "").split(",") if x.strip()]
        shown, gone = _apply_cast(cast)
        if shown or gone:
            print("CAST-APPLY shown=%d hidden=%d" % (shown, gone))
    except Exception as error:
        print("CAST-FAIL", error)

    # 按镜渲（用户 2026-10-24 定）：这一镜**不该出现**的人/物直接隐藏（后段才出场的人、后段才出现的物件）。
    #   按镜切分后每镜独立渲，所以"还没登场"用隐藏表达最直接，不需要给物体加时间关键帧。
    #   2026-11-16 起这只是**兜底**（主判据是上面的 cast）；没有 cast 的旧调用仍靠它。
    try:
        hid_a = _hide_named(spec.get("hiddenActors"))
        hid_b = _hide_named(spec.get("hiddenBoxes"))
        if hid_a or hid_b:
            print("HIDDEN actors=%d boxes=%d" % (hid_a, hid_b))
    except Exception as error:
        print("HIDE-FAIL", error)

    # 机位补光（保证"不黑"）：每台机位一盏、跟着该相机走，只在它自己的镜头区间点亮。
    try:
        _setup_camera_fill(resolved, plan, total)
    except Exception as error:
        print("CAMFILL-SETUP-FAIL", error)

    # 镜头自检（**渲之前**算：这样"看向未建模又没有辅助环境图"可以**直接拒渲**，不白渲一遍；
    #   运镜末帧的关键帧此时已插好、拖帧即可求值，拖帧本身不影响之后的动画渲染）。
    #   对每一镜的**首帧与末帧**各跑一次几何检测（射线遮挡 + 落体内 + 是否看向未建模）。
    shot_checks = []
    try:
        solids = _space_solids()
        for i, r in enumerate(resolved):
            cam_obj, cid = r["obj"], r["cam_id"]
            start = int(plan[i]["start"])
            end = start + int(plan[i]["frames"]) - 1
            look = _look_at_point(cam_obj, cid)
            for at, fr in (("start", start), ("end", end)):
                scene.frame_set(int(fr))
                bpy.context.view_layer.update()
                dg = bpy.context.evaluated_depsgraph_get()
                pos = cam_obj.location.copy()
                if look is not None:
                    target = look
                else:                              # 没给 lookAt 点：用相机自身朝向（相机看 -Z），10m 外一点定方向。
                    fwd = cam_obj.matrix_world.to_quaternion() @ mathutils.Vector((0.0, 0.0, -1.0))
                    target = pos + fwd * 10.0
                shot_checks.append({"camera": cid, "shotIndex": i + 1, "at": at,
                                    **_check_at(scene, dg, solids, pos, target, cam_obj)})
        print("SHOT-CHECKS", len(shot_checks))
    except Exception as error:
        print("SHOT-CHECK-FAIL", error)

    # 看向未建模区域**只记进 shot_checks、照常渲**（用户 2026-10-21 二次定稿）：
    #   程序不判室内外、不拒渲、不强求补环境图——要不要补建 / 改机位 / 挂辅助环境图，由总控按当轮事实决定。

    scene.frame_set(1)

    _render_settings(scene, width, height, fps)
    os.makedirs(out_dir, exist_ok=True)
    # ── stills 模式：每镜渲**一张关键帧**（取该镜的中间帧），给分镜师"看实际拍到什么"。
    #    为什么取中间帧：镜内运镜（推/摇）的中间帧最能代表这一镜的构图；首帧/末帧分别是运镜两端。
    if mode == "stills":
        fmt_bak = scene.render.image_settings.file_format
        scene.render.image_settings.file_format = "PNG"
        stills = []
        for i, r in enumerate(resolved):
            start = int(plan[i]["start"])
            frames = int(plan[i]["frames"])
            mid = start + max(0, frames // 2)
            scene.camera = r["obj"]
            scene.frame_set(mid)
            bpy.context.view_layer.update()
            sp = os.path.join(out_dir, "%s-shot%d.png" % (name, i + 1))
            scene.render.filepath = sp
            bpy.ops.render.render(write_still=True)
            stills.append({"camera": r["cam_id"], "shotIndex": i + 1, "frame": mid, "file": sp})
        scene.render.image_settings.file_format = fmt_bak
        print("STILLS %d" % len(stills))
        _say({"ok": True, "mode": "stills", "fps": fps, "frames": total, "size": [width, height],
              "shots": plan, "stills": stills, "out": (stills[0]["file"] if stills else "")})
        return

    scene.render.filepath = os.path.join(out_dir, name)
    bpy.ops.render.render(animation=True)

    out = _find_output(out_dir, name)

    # 结果兜底探针：对**每一镜的末帧**各渲一张静帧、判"整幅一色"（与 whitemodel.py 同一实现/同一阈值）。
    #   为什么只渲末帧、每镜一次（用户 2026-10-16："空白兜底可只对最终成片做一次"）：推镜的末帧是镜内最靠里的取景，
    #   最可能就是"被糊满"的那一帧；每镜渲末帧一张已能兜住，不必首末两帧都渲（省时间）。失败只记一笔、不拖垮整轮。
    try:
        blank_dir = os.path.join(out_dir, "_blankcheck")
        os.makedirs(blank_dir, exist_ok=True)
        fmt_bak, path_bak = scene.render.image_settings.file_format, scene.render.filepath
        scene.render.image_settings.file_format = "PNG"
        for i, r in enumerate(resolved):
            end = int(plan[i]["start"]) + int(plan[i]["frames"]) - 1
            scene.camera = r["obj"]
            scene.frame_set(end)
            bpy.context.view_layer.update()
            sp = os.path.join(blank_dir, "%d-%s.png" % (i + 1, r["cam_id"]))
            scene.render.filepath = sp
            bpy.ops.render.render(write_still=True)
            within = _blank_metric(sp)
            if within is not None and within < _BLANK_VAR_T:
                shot_checks.append({"camera": r["cam_id"], "shotIndex": i + 1, "at": "end", "ok": False, "blank": True,
                                    "blockedBy": "", "hitDistance": None, "targetDistance": None, "insideBy": "",
                                    "note": "渲出来是空白/整幅一色（16×16 分块的亮度方差均值 %.2e < 1e-05），多半是机位落在实体内或被糊满" % within})
        scene.render.image_settings.file_format = fmt_bak
        scene.render.filepath = path_bak
        print("SHOT-BLANK-CHECKS", sum(1 for c in shot_checks if c.get("blank")))
    except Exception as error:
        print("SHOT-BLANK-FAIL", error)

    _say({"ok": True, "fps": fps, "frames": total, "size": [width, height], "shots": plan,
          "shotChecks": shot_checks, "cameraNotes": cam_notes, "blocking": blocking_landed, "out": out})


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:      # 任何未预料的错都**如实报一行 JSON**（Node 侧好解析），再抛出去留痕。
        _say({"ok": False, "error": "previsvideo 出错：%s" % error})
        raise
