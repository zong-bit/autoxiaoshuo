"""把 Kimodo 的 glTF 动作重定向到白模场景里某个 Rigify 角色的 DEF 骨上。

用法（Blender）：
  blender -b -P retarget.py -- \
      --scene "E:/.../停尸场外走廊-白模.blend" \
      --gltf "F:/t2m/x.gltf" [--gltf "F:/t2m/y.gltf"] \
      --rig Rig --mesh Mannequin \
      --out-blend "E:/.../motion.blend" --out-json "E:/.../motion.json" \
      [--start 0,0.6,0] [--facing 180] [--move-k 0.85] [--scale 1.1647] \
      [--blend-frames 5] [--render-dir "..."] [--render-frames 1,30,60]

要点（都是实测踩出来的，别改回去）：
  · 导入的 Kimodo 骨架只设 hide_render，**不能设 hide_viewport**（否则姿态不评估，帧完全不动）；
  · 重定向用「静置基差补偿」：C = 目标骨静置基⁻¹ · 源骨静置基，q_t = C·q_s·C⁻¹（直接复制四元数会让肘/膝反折）；
  · Blender 5 的 action 有 slot：先 animation_data_clear()，让 keyframe_insert 自动建 action；
  · 根位移按 SCALE*MOVE_K 缩放，逐帧按网格最低点贴地。
输出：一行 `RESULT_JSON {...}`，含帧数、脚最低点、x 范围、位移、膝角差等，供 Node 侧质检。
"""
import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Matrix, Vector

MAP = {
    "Hips": "DEF-hips", "Spine1": "DEF-spine.001", "Spine2": "DEF-spine.002", "Chest": "DEF-spine.003",
    "Neck1": "DEF-neck", "Head": "DEF-head",
    "LeftShoulder": "DEF-shoulder.L", "LeftArm": "DEF-upper_arm.L", "LeftForeArm": "DEF-forearm.L", "LeftHand": "DEF-hand.L",
    "RightShoulder": "DEF-shoulder.R", "RightArm": "DEF-upper_arm.R", "RightForeArm": "DEF-forearm.R", "RightHand": "DEF-hand.R",
    "LeftLeg": "DEF-thigh.L", "LeftShin": "DEF-shin.L", "LeftFoot": "DEF-foot.L", "LeftToeBase": "DEF-toe.L",
    "RightLeg": "DEF-thigh.R", "RightShin": "DEF-shin.R", "RightFoot": "DEF-foot.R", "RightToeBase": "DEF-toe.R",
}
FOOT_BONES = ["DEF-foot.L", "DEF-foot.R", "DEF-toe.L", "DEF-toe.R"]


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--scene", required=True)
    p.add_argument("--gltf", action="append", required=True)
    p.add_argument("--rig", default="Rig")
    p.add_argument("--mesh", default="Mannequin")
    # 角色名（白模里的 `<名字>·asset` 根物体）：给了就自动找骨架/网格，不写死 Rig/Mannequin。
    p.add_argument("--actor", default="")
    # 原地动作（不烘焙根位移）：走位由走位表(blocking)负责，这里只出"原地迈步"，两层各管一段不会打架。
    p.add_argument("--in-place", action="store_true")
    # 只导出动作库（写到 --action-blend，供预演渲染 append），不保存整场 .blend。
    p.add_argument("--out-action", default="")
    p.add_argument("--action-blend", default="")
    # 输出帧率：预演是 24fps，动作帧要按 24 重采样，否则挂上时间轴会慢 30/24。
    p.add_argument("--fps", type=float, default=30.0)
    # 整体偏航（度）：Kimodo 骨架和 Rigify 的"正面"差 90°（实测：动作对但人横着跑）。
    #   作为刚体旋转烘进动作里（key 在 rig 的 rotation_euler 上），不影响骨骼姿态。
    p.add_argument("--object-yaw", type=float, default=0.0)
    p.add_argument("--out-blend", default="")
    p.add_argument("--out-json", default="")
    p.add_argument("--start", default="0,0.6,0")
    p.add_argument("--facing", type=float, default=None)
    # 行进方向（场景 XY 平面，0=+X，90=+Y）。给了就把源动作的根位移整体旋到这个方向，
    # 这样 Kimodo 生成的动作方向不必和场景走廊方向一致（实测它默认往 -Y 走）。
    p.add_argument("--heading", type=float, default=None)
    p.add_argument("--move-k", type=float, default=0.85)
    p.add_argument("--scale", type=float, default=1.98 / 1.70)
    p.add_argument("--blend-frames", type=int, default=5)
    p.add_argument("--render-dir", default="")
    p.add_argument("--render-frames", default="1,30,60")
    return p.parse_args(argv)


def bone_w(rig, name):
    return (rig.matrix_world @ rig.pose.bones[name].matrix).to_translation().copy()


def flat(v):
    v = v.copy()
    v.z = 0.0
    return v


def vang(a, b):
    if a.length < 1e-6 or b.length < 1e-6:
        return 0.0
    return math.degrees(a.angle(b))


def main():
    a = parse_args()
    if a.facing is None:
        a.facing = 180.0
    bpy.ops.wm.open_mainfile(filepath=a.scene)
    scene = bpy.context.scene
    # 采样按 30fps（Kimodo 的 glTF 就是 30fps）；输出前再按 --fps 重采样。
    scene.render.fps = 30

    if a.actor:
        # **优先挑"带骨架"的那个变体**（用户 2026-11-29 实障）：白模里躺/坐的主变体（`<角色>·asset`）
        #   常常是把摆好的姿势**冻结成静态网格**（没有骨架）；能播动作的是站姿变体 `<角色>·stand·asset`。
        #   以前只取 `·asset` → 下床/翻身这类动作一概报"下面没有骨架"。
        cands = []
        exact = bpy.data.objects.get(a.actor + "·asset")
        if exact is not None:
            cands.append(exact)
        cands += [o for o in bpy.data.objects
                  if o.type == "EMPTY" and o.name.startswith(a.actor + "·") and o not in cands]
        if not cands:
            raise SystemExit("找不到角色「%s」的根物体（%s·asset）" % (a.actor, a.actor))
        root = None
        arm = None
        for c in cands:
            ar = next((o for o in c.children_recursive if o.type == "ARMATURE"), None)
            if ar is not None:
                root, arm = c, ar
                break
        if arm is None:
            raise SystemExit("角色「%s」下面没有骨架（试过：%s）" % (a.actor, "、".join(o.name for o in cands)))
        a.rig = arm.name
        target = None
        for o in arm.children_recursive:
            if o.type != "MESH":
                continue
            if any(m.type == "ARMATURE" and m.object and m.object.name == arm.name for m in o.modifiers):
                if target is None or len(o.data.vertices) > len(target.data.vertices):
                    target = o
        a.mesh = (target or next(o for o in root.children_recursive if o.type == "MESH")).name

    rig = bpy.data.objects[a.rig]
    mesh = bpy.data.objects[a.mesh]

    # 只让这台 Rig 驱动的人偶参与渲染
    for ob in [o for o in bpy.data.objects if o.type == "MESH"]:
        if ob is mesh:
            continue
        mod = next((m for m in ob.modifiers if m.type == "ARMATURE"), None)
        if ob.name.startswith("Mannequin") or (mod and mod.object and mod.object.name.startswith("Rig")):
            ob.hide_render = True
            ob.hide_viewport = True
    for n in ("Rig.001", "Rig.002"):
        o = bpy.data.objects.get(n)
        if o and o is not rig:
            o.hide_render = True

    # 导入源动作
    imported = []
    for path in a.gltf:
        before = set(bpy.data.objects.keys())
        bpy.ops.import_scene.gltf(filepath=path)
        new = [bpy.data.objects[n] for n in set(bpy.data.objects.keys()) - before]
        arm = next(o for o in new if o.type == "ARMATURE")
        for o in new:
            o.hide_render = True
        imported.append(arm)

    # 清目标 rig 的约束/驱动/动作
    rig.animation_data_clear()
    for pb in rig.pose.bones:
        for c in list(pb.constraints):
            pb.constraints.remove(c)
        for p in ("rotation_quaternion", "location", "scale"):
            try:
                pb.driver_remove(p)
            except Exception:
                pass
        pb.rotation_mode = "QUATERNION"
        pb.matrix_basis = Matrix.Identity(4)
    rig.rotation_mode = "XYZ"
    base_loc = rig.location.copy()
    if a.actor:
        # 角色模式：姿态一律在「世界朝向 270°」下烘焙（这是实测唯一正确的配置，见上），
        #   导出的只是**局部动作**，挂回场景后由走位表决定朝向——刚体旋转不会再把姿态转坏。
        root = rig.parent
        if root is not None and root.type == "EMPTY":
            root.rotation_euler = (0.0, 0.0, 0.0)
        rig.rotation_euler = (0.0, 0.0, 0.0)
    else:
        rig.rotation_euler = (0.0, 0.0, math.pi / 2 + math.radians(a.facing))
    rig.location = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    # 骨架坐标系对齐：**按每根骨骼的静置姿态**把「源骨骼相对静置的旋转增量」搬到目标骨骼上。
    #   W_t = (W_s_pose · R_s_rest⁻¹) · R_t_rest —— 只搬"相对自己静置的转了多少"，因此
    #   不受两套骨架骨骼朝向/roll 约定不同的影响，也不依赖 rig 的世界朝向。
    #   以前用四元数共轭逐骨换算：同一动作 bake 在 270° 正常、bake 在 0° 双臂朝天（实测），方向错被藏进了补偿里。
    src0 = imported[0]
    R_S = {s: src0.data.bones[s].matrix_local.to_3x3() for s in MAP}
    R_T = {t: rig.data.bones[t].matrix_local.to_3x3() for t in MAP.values()}

    def bone_depth(name):
        d, b = 0, rig.data.bones[name]
        while b.parent:
            d += 1
            b = b.parent
        return d

    order = sorted(MAP.items(), key=lambda kv: bone_depth(kv[1]))
    # 整体偏航**烘进骨骼旋转**（不是物体 rotation 通道）：实测 NLA strip 不应用动作里的物体旋转通道，
    #   写成物体旋转在预演里等于没做（画面一模一样）。乘在每根骨骼的骨架空间朝向上＝整具身体刚体转。
    YAW = Matrix.Rotation(math.radians(a.object_yaw), 3, "Z") if a.actor else Matrix.Identity(3)

    def apply_pose(mats, loc):
        rig.location = loc
        bpy.context.view_layer.update()
        for src_name, tgt_name in order:
            pb = rig.pose.bones[tgt_name]
            rot = YAW @ (mats[src_name].to_matrix() @ R_S[src_name].inverted() @ R_T[tgt_name])
            pb.matrix = Matrix.LocRotScale(pb.head.copy(), rot.to_quaternion(), None)
            bpy.context.view_layer.update()

    # 逐段采样（每段独立帧数）：存**骨架空间**的骨骼旋转（不存局部四元数）。
    segs = []
    for arm in imported:
        act = arm.animation_data.action
        n = int(round(act.frame_range[1])) + 1
        scene.frame_start, scene.frame_end = 0, n - 1
        hips, quats = [], []
        for i in range(n):
            scene.frame_set(i)
            bpy.context.view_layer.update()
            hips.append((arm.matrix_world @ arm.pose.bones["Hips"].matrix).to_translation().copy())
            quats.append({k: arm.pose.bones[k].matrix.to_quaternion().copy() for k in MAP})
        segs.append({"n": n, "hips": hips, "quats": quats})

    # **起手站姿要裁掉多少秒**（用户 2026-11-29）：Kimodo 只吃文本、没有"从坐姿开始"的约束，
    #   生成的片段常常先站 0.5–0.8s 才真正下台/翻身。这里按源动作的髋部高度找"开始下降"的那一帧，
    #   记成 head_seconds；预演切片时把这一段让给坐/躺的姿势库动作（否则人先站起来再滚）。
    head_seconds = 0.0
    try:
        zs = [float(h.z) for h in segs[0]["hips"]] if segs else []
        if len(zs) >= 6:
            base = max(zs[:max(1, len(zs) // 8)])
            if base > 1e-3:
                drop = 0
                for i, z in enumerate(zs):
                    if z < 0.85 * base:
                        drop = i
                        break
                total_n = sum(int(s["n"]) for s in segs) or len(zs)
                drop = max(0, min(drop, int(total_n * 0.5)))
                head_seconds = drop / 30.0
    except Exception:
        head_seconds = 0.0

    # 拼接（段间 blend 帧：对相邻两端做 slerp）
    merged = []
    for si, seg in enumerate(segs):
        if si == 0:
            merged.extend(list(zip(seg["hips"], seg["quats"])))
            continue
        prev = merged[-1]
        k = max(0, min(a.blend_frames, seg["n"]))
        for i in range(k):
            t = (i + 1) / (k + 1)
            h = prev[0].lerp(seg["hips"][i], t)
            q = {name: prev[1][name].slerp(seg["quats"][i][name], t) for name in MAP}
            merged.append((h, q))
        merged.extend(list(zip(seg["hips"][k:], seg["quats"][k:])))

    hips0 = merged[0][0]
    start = Vector([float(x) for x in a.start.split(",")])
    apply_pose(merged[0][1], Vector((0, 0, 0)))
    hips_origin = bone_w(rig, "DEF-hips")
    parent_scale = rig.parent.matrix_world.to_3x3() if rig.parent else Matrix.Identity(3)
    parent_inv = parent_scale.inverted()

    # 输出帧率重采样：源 30fps → 预演 24fps。不做重采样的话，动作挂上 24fps 时间轴会整体慢 25%。
    out_fps = max(1.0, float(a.fps))
    if abs(out_fps - 30.0) > 1e-6 and len(merged) > 1:
        duration = (len(merged) - 1) / 30.0
        out_n = max(2, int(round(duration * out_fps)) + 1)
        resampled = []
        for j in range(out_n):
            src = j * (30.0 / out_fps)
            i0 = min(len(merged) - 1, int(math.floor(src)))
            i1 = min(len(merged) - 1, i0 + 1)
            t = src - i0
            h = merged[i0][0].lerp(merged[i1][0], t)
            q = {name: merged[i0][1][name].slerp(merged[i1][1][name], t) for name in MAP}
            resampled.append((h, q))
        merged = resampled

    if a.in_place and a.actor:
        # 原地：人的 XY 固定在白模里的站位（走位由 blocking 那层负责），只保留纵向贴地。
        start = (hips_origin + (parent_inv.inverted() @ base_loc)).copy()
    elif a.in_place:
        start = hips_origin.copy()

    # 把源动作的行进方向旋到场景 heading 上（根位移整体旋转，姿态四元数不动）
    rot = 0.0
    if a.heading is not None and not a.in_place and len(merged) > 1:
        dx = merged[-1][0].x - hips0.x
        dy = merged[-1][0].y - hips0.y
        if math.hypot(dx, dy) > 1e-4:
            rot = math.radians(a.heading) - math.atan2(dy, dx)
    cos_r, sin_r = math.cos(rot), math.sin(rot)

    positions = []
    for h, _ in merged:
        d = (h - hips0) * (a.scale * a.move_k)
        if a.in_place:
            positions.append(Vector((start.x, start.y, hips_origin.z)))
        else:
            positions.append(Vector((start.x + d.x * cos_r - d.y * sin_r,
                                     start.y + d.x * sin_r + d.y * cos_r,
                                     hips_origin.z)))

    # 贴地：正常模式按世界地面 0 贴；原地模式只做**相对**补偿（人本来就站在台面上时不能被压回地面）。
    zmins = []
    for pos, (_, qs) in zip(positions, merged):
        apply_pose(qs, parent_inv @ (pos - hips_origin))
        dg = bpy.context.evaluated_depsgraph_get()
        ev = mesh.evaluated_get(dg)
        me = ev.to_mesh()
        zmins.append(min((ev.matrix_world @ v.co).z for v in me.vertices))
        ev.to_mesh_clear()
    zref = zmins[0] if a.in_place else 0.0
    for pos, zmin in zip(positions, zmins):
        pos.z -= (zmin - zref)

    # 烘焙（自动建 action + slot）
    rig.animation_data_create()
    action_name = a.out_action or "KimodoRetarget"
    action = bpy.data.actions.new(action_name)
    rig.animation_data.action = action
    for g, (pos, (_, qs)) in enumerate(zip(positions, merged), 1):
        apply_pose(qs, parent_inv @ (pos - hips_origin))
        rig.keyframe_insert("location", frame=g)
        # 整体偏航也要 key 进去（动作库是"局部动作"，物体旋转不 key 就会丢，回到场景又变成横着跑）。
        rig.keyframe_insert("rotation_euler", frame=g)
        # **每个受控骨骼都要显式 key 位置/缩放**：只 key 旋转的话，白模里上一个动作留在这些通道上的值
        #   会继续生效（实测：DEF-hips 残留位移 (0,-0.43,-0.18)，人整体下沉 0.33 m、横移 0.25 m）。
        if "root" in rig.pose.bones:
            rb = rig.pose.bones["root"]
            rb.location = (0.0, 0.0, 0.0)
            rb.scale = (1.0, 1.0, 1.0)
            rb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            rb.keyframe_insert("location", frame=g)
            rb.keyframe_insert("scale", frame=g)
            rb.keyframe_insert("rotation_quaternion", frame=g)
        for b in MAP.values():
            pb = rig.pose.bones[b]
            pb.location = (0.0, 0.0, 0.0)
            pb.scale = (1.0, 1.0, 1.0)
            pb.keyframe_insert("location", frame=g)
            pb.keyframe_insert("scale", frame=g)
            pb.keyframe_insert("rotation_quaternion", frame=g)

    def fcurves(act):
        if hasattr(act, "fcurves"):
            yield from act.fcurves
            return
        for layer in act.layers:
            for strip in layer.strips:
                for cb in getattr(strip, "channelbags", []):
                    yield from cb.fcurves

    for fc in fcurves(action):
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"
    scene.frame_start, scene.frame_end = 1, len(merged)

    # 绕 Z 整体转到目标行进方向。必须在烘焙之后做（刚体旋转）：
    # 改 facing 会让静置基差补偿跟着变，实测 facing=0 时双臂朝天（手高 1.7 m vs 正常 0.8 m），姿态直接废掉。
    if a.heading is not None:
        scene.frame_set(1)
        bpy.context.view_layer.update()
        pre = bone_w(rig, "DEF-hips").copy()
        rig.rotation_euler[2] = math.radians(a.heading)
        bpy.context.view_layer.update()
        post = bone_w(rig, "DEF-hips")
        # 旋转是绕 rig 原点做的，人的起点会被带偏（实测 0.088 m）；把整条位移补回去。
        pdelta = parent_inv @ (pre - post)
        for fc in fcurves(action):
            if fc.data_path != "location":
                continue
            d = pdelta[fc.array_index]
            for kp in fc.keyframe_points:
                kp.co.y += d
                kp.handle_left.y += d
                kp.handle_right.y += d
        bpy.context.view_layer.update()

    # ---- 质检指标 ----
    toe_z = {"L": [], "R": []}
    xs_min, xs_max, zmin_all = 1e9, -1e9, 1e9
    knee_diffs, knee_neg = [], 0
    for g in range(1, len(merged) + 1):
        scene.frame_set(g)
        bpy.context.view_layer.update()
        for side in ("L", "R"):
            toe_z[side].append(bone_w(rig, f"DEF-toe.{side}").z)
            hip, knee, ank = (bone_w(rig, f"DEF-thigh.{side}"), bone_w(rig, f"DEF-shin.{side}"),
                              bone_w(rig, f"DEF-foot.{side}"))
            ang = vang(knee - hip, ank - knee)
            if ang < 0:
                knee_neg += 1
        dg = bpy.context.evaluated_depsgraph_get()
        ev = mesh.evaluated_get(dg)
        me = ev.to_mesh()
        ws = [ev.matrix_world @ v.co for v in me.vertices]
        ev.to_mesh_clear()
        xs_min, xs_max = min(xs_min, min(w.x for w in ws)), max(xs_max, max(w.x for w in ws))
        zmin_all = min(zmin_all, min(w.z for w in ws))

    scene.frame_set(1)
    bpy.context.view_layer.update()
    p0 = bone_w(rig, "DEF-hips")
    scene.frame_set(len(merged))
    bpy.context.view_layer.update()
    p1 = bone_w(rig, "DEF-hips")
    net = flat(p1 - p0)
    dur = (len(merged) - 1) / out_fps
    # 落点校验用：起点/终点在场景世界坐标里的平面位置（X=左右、Y=纵深）
    start_xy = [round(p0.x, 3), round(p0.y, 3)]
    end_xy = [round(p1.x, 3), round(p1.y, 3)]
    x_lo, x_hi = xs_min, xs_max
    if a.in_place:
        x_lo -= start.x
        x_hi -= start.x

    result = {
        "ok": True,
        "frames": len(merged),
        "fps": round(out_fps, 2),
        "duration_s": round(dur, 3),
        "foot_min_z": round(min(min(toe_z["L"]), min(toe_z["R"])), 4),
        "mesh_min_z": round(zmin_all, 4),
        "x_range": [round(x_lo, 4), round(x_hi, 4)],
        "x_violation": 0 if (a.in_place or (xs_min >= -1.6 and xs_max <= 1.6)) else 1,
        "travel_m": round(net.length, 3),
        "start_xy": start_xy,
        "end_xy": end_xy,
        "speed_mps": round(net.length / dur, 3) if dur > 0 else 0,
        "lift_L_frames": sum(1 for z in toe_z["L"] if z > 0.05),
        "lift_R_frames": sum(1 for z in toe_z["R"] if z > 0.05),
        "knee_negative": knee_neg,
        "segments": [s["n"] for s in segs],
        # 起手站姿时长（秒）：预演从这一秒之后才开始播这条动作，前面保持坐/躺姿势。
        "head_seconds": round(head_seconds, 3),
        "in_place": bool(a.in_place),
        "actor": a.actor or "",
        "rig": rig.name,
        "mesh": mesh.name,
        "action": action_name,
    }

    if a.action_blend:
        os.makedirs(os.path.dirname(a.action_blend), exist_ok=True)
        # 只写动作库（不含场景）：预演渲染时 append 进白模，挂到该角色的 NLA 上。
        bpy.data.libraries.write(a.action_blend, {action}, fake_user=True)

    if a.out_blend:
        os.makedirs(os.path.dirname(a.out_blend), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=a.out_blend)

    if a.render_dir:
        os.makedirs(a.render_dir, exist_ok=True)
        cam = bpy.data.objects.get("cam-A")
        if cam:
            for c in list(cam.constraints):
                cam.constraints.remove(c)
            cam.data.lens = 24
            scene.camera = cam
            scene.render.resolution_x = 640
            scene.render.resolution_y = 360
            scene.render.image_settings.file_format = "PNG"
            try:
                scene.render.engine = "BLENDER_EEVEE_NEXT"
                scene.eevee.taa_render_samples = 16
            except Exception:
                pass
            frames = [int(x) for x in a.render_frames.split(",") if x.strip()]
            for g in frames:
                if g > len(merged):
                    continue
                scene.frame_set(g)
                bpy.context.view_layer.update()
                root = bone_w(rig, "DEF-hips")
                cam.location = (root.x + 1.25, root.y - 2.35, 1.45)
                look = Vector((root.x, root.y + 0.15, 1.0))
                cam.rotation_euler = (look - cam.location).to_track_quat("-Z", "Y").to_euler()
                scene.render.filepath = os.path.join(a.render_dir, f"f_{g:04d}.png")
                bpy.ops.render.render(write_still=True)
        result["render_dir"] = a.render_dir

    if a.out_json:
        os.makedirs(os.path.dirname(a.out_json), exist_ok=True)
        with open(a.out_json, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
    print("RESULT_JSON " + json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
