// 开源人形底模的渲染：用**现有动作库**的关节位置驱动 Mixamo Xbot 网格。
//
// 数据来自 three.js 官方示例库的 Xbot.glb（Mixamo 底模），由 scripts/build-xbot.mjs 转成
// assets/models/xbot_rig.json（顶点 + 每顶点所属骨骼 + 静止偏移 + 骨骼树）。
//
// 不搬整套蒙皮矩阵体系，而是"**骨骼朝向对齐**"的刚体蒙皮：
//   静止时每根骨骼有一个方向（自身 → 子骨骼）；运行时动作库给出新的关节位置，
//   于是每根骨骼有一个"从静止方向转到当前方向"的旋转 + 平移，顶点按所属骨骼这么一变就是人形。
// 好处：网格、动作库、渲染管线都不用改，CPU 也就一万多个顶点一次旋转的量。
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/services.dart' show rootBundle;

import 'previz_math.dart';
import 'previz_rig.dart';

/// 一根骨骼在这一帧的变换（从静止到当前）
class _BoneXform {
  V3 position = V3.zero;
  V3 axis = const V3(0, 1, 0);
  double angle = 0;
}

class CharacterMesh {
  CharacterMesh({
    required this.bones,
    required this.boneRest,
    required this.boneParent,
    required this.vertexBone,
    required this.vertexOffset,
    required this.indices,
  }) {
    _restDir = List<V3>.filled(bones.length, const V3(0, 1, 0));
    for (var i = 0; i < bones.length; i += 1) {
      final child = _firstChild(i);
      if (child < 0) continue;
      final d = boneRest[child] - boneRest[i];
      if (d.length > 1e-4) _restDir[i] = d.normalized;
    }
    // 骨架自身的身高基准与脚底高度：顶点静止位置 = 所属骨骼静止位置 + 偏移。
    // 有了这两个数，"按角色身高缩放"才能和胶囊人用同一把尺（同一个人不能一会儿高一会儿矮）。
    var minY = double.infinity;
    var maxY = -double.infinity;
    for (var v = 0; v < vertexBone.length; v += 1) {
      final y = boneRest[vertexBone[v]].y + vertexOffset[v * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    floorY = minY.isFinite ? minY : 0;
    restHeight = (maxY - minY).isFinite && maxY > minY ? maxY - minY : 1.8;
  }

  /// 骨架原始身高（米）与脚底高度 —— 用来把网格缩放到角色身高
  late final double restHeight;
  late final double floorY;

  final List<String> bones;
  final List<V3> boneRest;
  final List<int> boneParent;
  final Uint8List vertexBone;
  final Float32List vertexOffset;
  final Uint16List indices;

  late final List<V3> _restDir;

  static CharacterMesh? _cached;

  static Future<CharacterMesh?> load() async {
    if (_cached != null) return _cached;
    try {
      final raw = await rootBundle.loadString('assets/models/xbot_rig.json');
      final map = jsonDecode(raw) as Map<String, dynamic>;
      final rest = (map['boneRest'] as List)
          .map((item) => V3((item as List)[0].toDouble(), item[1].toDouble(), item[2].toDouble()))
          .toList();
      final offsets = map['vertexOffset'] as List;
      final buffer = Float32List(offsets.length);
      for (var i = 0; i < offsets.length; i += 1) {
        buffer[i] = (offsets[i] as num).toDouble();
      }
      final rawIndices = map['indices'] as List;
      final indexBuffer = Uint16List(rawIndices.length);
      for (var i = 0; i < rawIndices.length; i += 1) {
        indexBuffer[i] = (rawIndices[i] as num).toInt();
      }
      final rawBones = map['vertexBone'] as List;
      final boneBuffer = Uint8List(rawBones.length);
      for (var i = 0; i < rawBones.length; i += 1) {
        boneBuffer[i] = (rawBones[i] as num).toInt();
      }
      _cached = CharacterMesh(
        bones: (map['bones'] as List).map((item) => '$item').toList(),
        boneRest: rest,
        boneParent: (map['boneParent'] as List).map((item) => (item as num).toInt()).toList(),
        vertexBone: boneBuffer,
        vertexOffset: buffer,
        indices: indexBuffer,
      );
      return _cached;
    } catch (_) {
      return null; // 没有网格就退回胶囊人，不阻断
    }
  }

  int _firstChild(int index) {
    for (var i = 0; i < boneParent.length; i += 1) {
      if (boneParent[i] == index) return i;
    }
    return -1;
  }

  /// Mixamo 骨骼名 → 动作库（Rigify 的 DEF 骨）骨骼名。
  ///
  /// 两份开源素材来自不同骨架：网格是 Mixamo 的 Xbot，动作库是 Rigify 导出的 DEF 骨，
  /// **名字对不上**。不对齐的话 `lib.indexOf` 全部落空 → 所有骨骼退化到站位点，
  /// 网格永远是一具静止的 T 姿（实测就是这个问题）。两边都是标准人形骨架，逐一对上即可。
  static const Map<String, String> boneAlias = <String, String>{
    'mixamorig:Hips': 'DEF-hips',
    'mixamorig:Spine': 'DEF-spine.001',
    'mixamorig:Spine1': 'DEF-spine.002',
    'mixamorig:Spine2': 'DEF-spine.003',
    'mixamorig:Neck': 'DEF-neck',
    'mixamorig:Head': 'DEF-head',
    'mixamorig:HeadTop_End': 'DEF-head',
    'mixamorig:LeftShoulder': 'DEF-shoulder.L',
    'mixamorig:LeftArm': 'DEF-upper_arm.L',
    'mixamorig:LeftForeArm': 'DEF-forearm.L',
    'mixamorig:LeftHand': 'DEF-hand.L',
    'mixamorig:RightShoulder': 'DEF-shoulder.R',
    'mixamorig:RightArm': 'DEF-upper_arm.R',
    'mixamorig:RightForeArm': 'DEF-forearm.R',
    'mixamorig:RightHand': 'DEF-hand.R',
    'mixamorig:LeftUpLeg': 'DEF-thigh.L',
    'mixamorig:LeftLeg': 'DEF-shin.L',
    'mixamorig:LeftFoot': 'DEF-foot.L',
    'mixamorig:LeftToeBase': 'DEF-toe.L',
    'mixamorig:RightUpLeg': 'DEF-thigh.R',
    'mixamorig:RightLeg': 'DEF-shin.R',
    'mixamorig:RightFoot': 'DEF-foot.R',
    'mixamorig:RightToeBase': 'DEF-toe.R',
  };

  /// 这根网格骨骼对应动作库里的第几根（-1＝动作库里没有，沿父链上溯）
  int libraryIndexOf(PoseLibrary lib, String bone) {
    final direct = lib.indexOf(bone);
    if (direct >= 0) return direct;
    final alias = boneAlias[bone];
    if (alias != null) {
      final index = lib.indexOf(alias);
      if (index >= 0) return index;
    }
    // 兜底：去掉 "mixamorig:" 之类的命名空间前缀再试一次（换底模时不用改代码）
    final bare = bone.contains(':') ? bone.split(':').last : bone;
    return lib.indexOf(bare);
  }

  int get vertexCount => vertexBone.length;

  /// 按当前动作摆出这一帧的人形三角形（世界坐标）。
  ///
  /// 体位（站/仰卧/俯卧）与身高缩放都走 [actorBodyTransform] —— 与胶囊人**同一份**变换，
  /// 所以"宗馨薇躺在台面上"这件事在两种底模下表现一致（此前躺/趴退回胶囊，两套长得不一样）。
  List<V3> skin({
    required PoseLibrary lib,
    required String action,
    required double clock,
    required V3 root,
    required double yawDeg,
    required double heightMeters,
    required double surfaceY,
    PrevizPosture posture = PrevizPosture.standing,
  }) {
    final pose = lib.pose(action, clock);
    final count = bones.length;
    final xforms = List<_BoneXform>.generate(count, (_) => _BoneXform(), growable: false);
    final resolved = List<bool>.filled(count, false, growable: false);
    // 解析结果要**存下来**（不能只标记"已解析"）：手指/眼睛这些细骨骼不在动作库里，
    // 它们的父骨骼往往也不在（同一条手上链），只标记不存值的话第二次查就返回 null ——
    // 表现是一整块网格（实测 7000 个三角面）被丢到站位点上，人形当场散架。
    final resolvedPos = List<V3?>.filled(count, null, growable: false);

    // 当前关节位置：先按名字取，取不到就沿父链上溯（手指等细骨骼不在动作库里）
    final current = List<V3?>.filled(count, null, growable: false);
    for (var i = 0; i < count; i += 1) {
      // 动作库里没有这根骨骼（手指等细骨骼）→ 留空，沿父链上溯
      final index = libraryIndexOf(lib, bones[i]);
      if (index < 0 || index >= pose.length) continue;
      current[i] = pose[index].translation;
    }
    V3? resolve(int index) {
      if (index < 0) return null;
      if (resolved[index]) return resolvedPos[index];
      final value = current[index] ?? resolve(boneParent[index]);
      resolved[index] = true;
      resolvedPos[index] = value;
      return value;
    }

    // 姿态解算：位置来自动作库（取不到就沿父链上溯）；旋转来自"静止方向 → 当前方向"。
    //
    // 两种情况下**继承父骨骼的旋转**（而不是留成静止朝向）：
    //   ① 这根骨骼不在动作库里（手指、眼睛这类细骨骼）；
    //   ② 它的子骨骼落在同一个点上（动作库没细分，方向算不出来）。
    // 不继承的话，手臂一放下来，手掌和手指会留在原地朝侧面戳出去 —— 网格看着就是撕碎的
    // （实测踩过：躺姿套动作后一堆碎片挂在身体边上）。
    final solved = List<bool>.filled(count, false, growable: false);
    void solve(int index) {
      if (index < 0 || solved[index]) return;
      final parent = boneParent[index];
      solve(parent);
      final point = resolve(index) ?? root;
      xforms[index].position = point;
      var axis = const V3(0, 1, 0);
      var angle = 0.0;
      final child = _firstChild(index);
      final childPoint = child >= 0 ? resolve(child) : null;
      final dir = childPoint == null ? null : childPoint - point;
      if (dir != null && dir.length >= 1e-4) {
        final to = dir.normalized;
        final from = _restDir[index];
        final cross = from.cross(to);
        final sinA = cross.length;
        final cosA = from.dot(to).clamp(-1.0, 1.0);
        if (sinA < 1e-5) {
          if (cosA < 0) {
            angle = math.pi;
            axis = _anyPerpendicular(from);
          }
        } else {
          axis = cross * (1 / sinA);
          angle = math.atan2(sinA, cosA);
        }
      } else if (parent >= 0) {
        axis = xforms[parent].axis;
        angle = xforms[parent].angle;
      }
      xforms[index].axis = axis;
      xforms[index].angle = angle;
      solved[index] = true;
    }

    for (var i = 0; i < count; i += 1) {
      solve(i);
    }

    // 尺寸与朝向：按骨架自身身高换算成角色身高，再套体位（躺着转平）、朝向与落点
    final transform = actorBodyTransform(
      position: root,
      yawDeg: yawDeg,
      heightMeters: heightMeters,
      posture: posture,
      surfaceY: surfaceY,
      rigHeight: restHeight,
    );
    // 网格的脚底不在 y=0 时先挪到 0，否则缩放后人会飘着或陷进地面
    final lift = V3(0, floorY, 0);

    final out = <V3>[];
    final buffer = List<V3>.filled(4, V3.zero);
    for (var t = 0; t < indices.length; t += 3) {
      for (var k = 0; k < 3; k += 1) {
        final vertex = indices[t + k];
        final xform = xforms[vertexBone[vertex]];
        final offset = V3(
          vertexOffset[vertex * 3],
          vertexOffset[vertex * 3 + 1],
          vertexOffset[vertex * 3 + 2],
        );
        final rotated = _rotateAround(offset, xform.axis, xform.angle);
        // 根骨骼位置是"骨盆"；网格原点在脚底，两者相加才是模型空间坐标
        buffer[k] = transform.transformPoint(xform.position + rotated - lift);
      }
      out..add(buffer[0])..add(buffer[1])..add(buffer[2]);
    }
    return out;
  }

  static V3 _rotateAround(V3 v, V3 axis, double angle) {
    if (angle.abs() < 1e-6) return v;
    final c = math.cos(angle);
    final s = math.sin(angle);
    return v * c + axis.cross(v) * s + axis * (axis.dot(v) * (1 - c));
  }

  static V3 _anyPerpendicular(V3 v) {
    final helper = v.y.abs() > 0.9 ? const V3(1, 0, 0) : const V3(0, 1, 0);
    return v.cross(helper).normalized;
  }
}
