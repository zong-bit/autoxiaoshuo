# 人物自动绑定 v2（权重转移方案）
# 角色 GLB(静态网格,A-pose) + Quaternius 动作库(Mannequin+DEF-*骨骼+46动画) → 带骨骼+动画的 GLB
# 原理：角色网格非流形(TRELLIS2 开放表面)，ARMATURE_AUTO 会失败；
#       改用 Data Transfer 把 Mannequin 的蒙皮权重转移到角色网格。
#       权重转移时临时把 Mannequin 摆成 A-pose 匹配角色，转移完恢复 T-pose rest，
#       动画键帧无需重定位，原样保留。
# 用法: blender -b -P auto-rig-character.py -- <input.glb> <output.glb> <anim.gltf> [身高m=1.75]
import bpy
import sys
import math
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index("--") + 1:]
if len(argv) < 3:
    print("用法: blender -b -P auto-rig-character.py -- <input.glb> <output.glb> <anim.gltf> [height]")
    sys.exit(1)
INPUT_GLB = argv[0]
OUTPUT_GLB = argv[1]
ANIM_GLTF = argv[2]
TARGET_HEIGHT = float(argv[3]) if len(argv) > 3 else 1.75

bpy.ops.wm.read_factory_settings(use_empty=True)

# 1. 导入角色 GLB
bpy.ops.import_scene.gltf(filepath=INPUT_GLB)
char = next(o for o in bpy.context.scene.objects if o.type == "MESH")
bpy.context.view_layer.objects.active = char
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
print(f"角色: {char.name} 顶点 {len(char.data.vertices)}")

# 2. 导入动作库（Mannequin + 骨骼 + 46 动画）
bpy.ops.import_scene.gltf(filepath=ANIM_GLTF)
mannequin = next(o for o in bpy.context.scene.objects if o.type == "MESH" and o is not char)
arm = next(o for o in bpy.context.scene.objects if o.type == "ARMATURE")
print(f"动作库: {arm.name} 骨数 {len(arm.data.bones)} 动画轨道 {len(arm.animation_data.nla_tracks) if arm.animation_data else 0}")

# 3. 删除多余网格（Icosphere 等），只留 Mannequin 和角色
for o in list(bpy.context.scene.objects):
    if o.type == "MESH" and o is not char and o is not mannequin:
        bpy.data.objects.remove(o, do_unlink=True)

# 4. 暂停动画驱动（保留 NLA 轨道供导出，仅停用求值）
ad = arm.animation_data
if ad:
    ad.action = None
    for t in ad.nla_tracks:
        t.mute = True

# 5. 对齐 Mannequin 到角色（缩放身高 + 脚底 + XY 居中）
def bbox_z(obj):
    zs = [(obj.matrix_world @ v.co).z for v in obj.data.vertices]
    return min(zs), max(zs)

def bbox_xy(obj):
    vs = [obj.matrix_world @ v.co for v in obj.data.vertices]
    xs = [v.x for v in vs]; ys = [v.y for v in vs]
    return (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2

char_zmin, char_zmax = bbox_z(char)
char_h = char_zmax - char_zmin
mn_zmin, mn_zmax = bbox_z(mannequin)
mn_h = mn_zmax - mn_zmin
s = char_h / mn_h if mn_h > 0 else 1.0
print(f"角色高 {char_h:.3f} Mannequin高 {mn_h:.3f} 缩放 {s:.4f}")

for obj in (mannequin, arm):
    obj.scale = (s, s, s)
bpy.context.view_layer.objects.active = mannequin
mannequin.select_set(True)
arm.select_set(True)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

mn_zmin, _ = bbox_z(mannequin)
dz = char_zmin - mn_zmin
mn_cx, mn_cy = bbox_xy(mannequin)
char_cx, char_cy = bbox_xy(char)
delta = Vector((char_cx - mn_cx, char_cy - mn_cy, dz))
print(f"对齐偏移 {tuple(round(v, 4) for v in delta)}")
for obj in (mannequin, arm):
    obj.location += delta
mannequin.select_set(True)
arm.select_set(True)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

# 6. 临时摆 Mannequin 到 A-pose（匹配角色手臂）
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode="POSE")
for side, ang in [('R', 45), ('L', -45)]:
    pb = arm.pose.bones['DEF-upper_arm.' + side]
    pb.rotation_mode = 'QUATERNION'
    pb.matrix_basis = Matrix.Rotation(math.radians(ang), 4, 'Z')
bpy.context.scene.frame_set(bpy.context.scene.frame_start)
bpy.ops.object.mode_set(mode="OBJECT")

# 7. Data Transfer 权重转移：Mannequin → 角色（active=源, selected=目标）
bpy.context.view_layer.update()
bpy.context.view_layer.objects.active = mannequin
mannequin.select_set(False)
char.select_set(True)
bpy.ops.object.data_transfer(
    data_type='VGROUP_WEIGHTS',
    use_object_transform=False,
    vert_mapping='POLYINTERP_NEAREST',
    use_create=True,
    layers_select_src='ALL',
    layers_select_dst='NAME',
)
groups = len(char.vertex_groups)
verts_w = sum(1 for v in char.data.vertices if v.groups)
print(f"权重转移完成: 角色顶点组 {groups}, 有权重顶点 {verts_w}/{len(char.data.vertices)}")
if groups == 0:
    print("ERROR: 权重转移未产生顶点组")
    sys.exit(1)

# 8. 恢复 Mannequin 姿势（回 T-pose rest）
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode="POSE")
for side in ['R', 'L']:
    pb = arm.pose.bones['DEF-upper_arm.' + side]
    pb.matrix_basis = Matrix.Identity(4)
bpy.context.scene.frame_set(bpy.context.scene.frame_start)
bpy.ops.object.mode_set(mode="OBJECT")

# 9. 恢复动画驱动（取消静音，供导出）
if ad:
    for t in ad.nla_tracks:
        t.mute = False

# 10. 绑定角色到骨骼（用已有顶点组）
bpy.context.view_layer.objects.active = arm
char.select_set(True)
arm.select_set(True)
bpy.ops.object.parent_set(type="ARMATURE_NAME")
print("绑定完成")

# 11. 删除 Mannequin 网格
bpy.data.objects.remove(mannequin, do_unlink=True)

# 12. 缩放整体到目标身高
char_zmin, char_zmax = bbox_z(char)
cur_h = char_zmax - char_zmin
if abs(cur_h - TARGET_HEIGHT) > 0.01:
    s2 = TARGET_HEIGHT / cur_h
    print(f"缩放整体到 {TARGET_HEIGHT}m (x{s2:.4f})")
    char.select_set(True)
    arm.select_set(True)
    bpy.context.view_layer.objects.active = char
    bpy.ops.transform.resize(value=(s2, s2, s2))
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

# 13. 导出 GLB（含骨骼+动画）
bpy.ops.object.mode_set(mode="OBJECT")
for o in bpy.context.scene.objects:
    o.select_set(False)
char.select_set(True)
arm.select_set(True)
bpy.ops.export_scene.gltf(
    filepath=OUTPUT_GLB,
    export_format="GLB",
    use_selection=True,
    export_animations=True,
    export_animation_mode="ACTIONS",
    export_anim_single_armature=True,
    export_yup=True,
)
print(f"导出完成: {OUTPUT_GLB}")
