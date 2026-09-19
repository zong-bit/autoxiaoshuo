// 胶囊人形：把动作库（pose_library.json）里的骨骼姿态，变成一段段可渲染的胶囊。
//
// 为什么不需要蒙皮：胶囊人形做成「一堆刚体部件」——每根骨头带一个圆柱/球，
// 关节处靠球体遮住接缝。这样只吃动作库里的**骨骼旋转关键帧**，不用网格权重，
// 动作照样准（坐/蹲/跑/翻滚的关节角度就是原库的数据）。
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/services.dart' show rootBundle;

import 'previz_math.dart';

class PoseBone {
  const PoseBone({
    required this.name,
    required this.parent,
    required this.restT,
    required this.restR,
  });

  final String name;
  final int parent;
  final V3 restT;
  final Quat restR;
}

class PoseAction {
  PoseAction({
    required this.name,
    required this.label,
    required this.frames,
    required this.duration,
    required this.moved,
    required this.rot,
    required this.trans,
  });

  final String name;
  final String label;
  final int frames;
  final double duration;

  /// 该动作里有骨头带位移（比如髋部上下起伏）——给"原地播"以外的用法留的判据
  final bool moved;

  /// frames × bones × 4，四元数按 quant 量化后的整数
  final Int16List rot;

  /// frames × bones × 3
  final Float32List trans;
}

/// 动作库（一次性加载，全局复用）
class PoseLibrary {
  PoseLibrary._({
    required this.fps,
    required this.quant,
    required this.bones,
    required this.actions,
  });

  final int fps;
  final int quant;
  final List<PoseBone> bones;
  final Map<String, PoseAction> actions;

  int indexOf(String name) => _index[name] ?? -1;
  final Map<String, int> _index = {};

  static PoseLibrary? _cached;

  static Future<PoseLibrary> load() async {
    if (_cached != null) return _cached!;
    final raw = await rootBundle.loadString('assets/pose_library.json');
    final map = json.decode(raw) as Map<String, dynamic>;
    final bones = <PoseBone>[];
    for (final item in (map['bones'] as List)) {
      final b = item as Map<String, dynamic>;
      final t = (b['t'] as List).cast<num>();
      final r = (b['r'] as List).cast<num>();
      bones.add(PoseBone(
        name: '${b['name']}',
        parent: (b['parent'] as num).toInt(),
        restT: V3(t[0].toDouble(), t[1].toDouble(), t[2].toDouble()),
        restR: Quat(r[0].toDouble(), r[1].toDouble(), r[2].toDouble(), r[3].toDouble()),
      ));
    }
    final quant = (map['quant'] as num).toInt();
    final actions = <String, PoseAction>{};
    (map['actions'] as Map<String, dynamic>).forEach((name, value) {
      final a = value as Map<String, dynamic>;
      actions[name] = PoseAction(
        name: name,
        label: '${a['label'] ?? name}',
        frames: (a['frames'] as num).toInt(),
        duration: (a['duration'] as num).toDouble(),
        moved: a['moved'] == true,
        rot: Int16List.fromList((a['rot'] as List).cast<int>()),
        trans: Float32List.fromList(
          (a['trans'] as List).map((v) => (v as num).toDouble()).toList(),
        ),
      );
    });
    final lib = PoseLibrary._(
      fps: (map['fps'] as num).toInt(),
      quant: quant,
      bones: bones,
      actions: actions,
    );
    for (var i = 0; i < bones.length; i += 1) {
      lib._index[bones[i].name] = i;
    }
    _cached = lib;
    return lib;
  }

  /// 静置姿态（没选动作时用）的骨骼世界矩阵
  List<M4> restPose() => _solve(null, 0);

  /// 躺姿用的"放松静置"：在静置骨架上把两条手臂绕肩关节转下来（手落到身侧）。
  ///
  /// 为什么不是直接套待机动画：人形网格是靠"骨骼朝向对齐"驱动的（见 previz_skin.dart），
  /// 这套办法对**小幅度**的姿态变化很好用，但对整套动作的幅度扛不住 —— 实测套 Idle_Loop
  /// 会把网格撕成碎片。这里只做一次**刚体旋转**（在动作库自己的坐标系里、绕肩关节转），
  /// 不涉及两套骨架的换算，所以既得到"手在身侧"的躺姿，又不会散架。
  List<M4>? _relaxed;

  List<M4> relaxedPose() {
    if (_relaxed != null) return _relaxed!;
    final pose = List<M4>.of(restPose());
    for (final side in <String>['L', 'R']) {
      final shoulder = indexOf('DEF-upper_arm.$side');
      if (shoulder < 0) continue;
      final pivot = pose[shoulder].translation;
      // 该手臂的整条链（上臂 → 前臂 → 手…）：沿父链能追到肩的都算
      final chain = <int>[];
      for (var i = 0; i < bones.length; i += 1) {
        var cursor = i;
        while (cursor >= 0 && cursor != shoulder) {
          cursor = bones[cursor].parent;
        }
        if (cursor == shoulder) chain.add(i);
      }
      // 静置里上臂指向 ±X，绕 Z 轴转下来：左臂 −、右臂 +，手就落到身侧
      final angle = (side == 'L' ? -1 : 1) * 78 * math.pi / 180;
      final rot = M4.fromRotationTranslation(
        Quat.fromAxisAngle(const V3(0, 0, 1), angle).toMatrix(),
        V3.zero,
      );
      final about = M4.translate(pivot) * rot * M4.translate(-pivot);
      for (final index in chain) {
        pose[index] = about * pose[index];
      }
    }
    _relaxed = pose;
    return pose;
  }

  /// 某动作某帧的骨骼世界矩阵（局部 T×R 逐级累乘）。
  /// 特殊动作名 [kLiePose] 取"放松静置"（躺姿用）。
  List<M4> pose(String actionName, double seconds) {
    if (actionName == kLiePose) return relaxedPose();
    final action = actions[actionName];
    if (action == null) return restPose();
    var frame = (seconds * fps).round();
    if (!action.moved) {
      // 不循环的动作停在最后一帧（翻滚、坐下、被击中这类单次动作）
      frame = frame.clamp(0, action.frames - 1);
    } else {
      frame = frame % action.frames;
      if (frame < 0) frame += action.frames;
    }
    return _solve(action, frame);
  }

  List<M4> _solve(PoseAction? action, int frame) {
    final out = List<M4>.filled(bones.length, M4.identity());
    for (var i = 0; i < bones.length; i += 1) {
      final bone = bones[i];
      List<double> rot;
      V3 trans;
      if (action != null) {
        final rb = (frame * bones.length + i) * 4;
        rot = Quat(
          action.rot[rb] / quant,
          action.rot[rb + 1] / quant,
          action.rot[rb + 2] / quant,
          action.rot[rb + 3] / quant,
        ).toMatrix();
        final tb = (frame * bones.length + i) * 3;
        trans = V3(action.trans[tb], action.trans[tb + 1], action.trans[tb + 2]);
      } else {
        rot = bone.restR.toMatrix();
        trans = bone.restT;
      }
      final local = M4.fromRotationTranslation(rot, trans);
      out[i] = bone.parent >= 0 ? out[bone.parent] * local : local;
    }
    return out;
  }

  /// 该骨头的世界位置（某姿态下）
  static V3 boneAt(List<M4> pose, PoseLibrary lib, String name) {
    final i = lib.indexOf(name);
    return i < 0 ? V3.zero : pose[i].translation;
  }
}

/// 一段胶囊：从 p0 到 p1，两端半径。渲染器按这个画圆柱+球帽。
class CapsuleSegment {
  const CapsuleSegment(this.p0, this.p1, this.r0, this.r1, this.tag);

  final V3 p0;
  final V3 p1;
  final double r0;
  final double r1;
  final String tag;
}

/// 人体部件表：骨头 → 一根胶囊。半径按部位给（躯干粗、前臂细）。
/// 手指骨已在导出时裁掉（预演不需要），所以这里没有手部细节。
class _PartSpec {
  const _PartSpec(this.from, this.to, this.r0, this.r1, this.tag, {this.extendTo = 0});

  final String from;
  final String to;
  final double r0;
  final double r1;
  final String tag;

  /// 终点骨头到部件末端的额外长度（脚掌、头这类终端部件要靠它补出长度）
  final double extendTo;
}

const List<_PartSpec> _parts = <_PartSpec>[
  _PartSpec('DEF-hips', 'DEF-spine.003', 0.14, 0.15, 'torso'),
  _PartSpec('DEF-spine.003', 'DEF-neck', 0.11, 0.05, 'neck'),
  _PartSpec('DEF-neck', 'DEF-head', 0.05, 0.05, 'neck', extendTo: 0.10),
  _PartSpec('DEF-shoulder.L', 'DEF-upper_arm.L', 0.07, 0.06, 'arm'),
  _PartSpec('DEF-upper_arm.L', 'DEF-forearm.L', 0.055, 0.048, 'arm'),
  _PartSpec('DEF-forearm.L', 'DEF-hand.L', 0.045, 0.035, 'arm', extendTo: 0.06),
  _PartSpec('DEF-shoulder.R', 'DEF-upper_arm.R', 0.07, 0.06, 'arm'),
  _PartSpec('DEF-upper_arm.R', 'DEF-forearm.R', 0.055, 0.048, 'arm'),
  _PartSpec('DEF-forearm.R', 'DEF-hand.R', 0.045, 0.035, 'arm', extendTo: 0.06),
  _PartSpec('DEF-thigh.L', 'DEF-shin.L', 0.085, 0.07, 'leg'),
  _PartSpec('DEF-shin.L', 'DEF-foot.L', 0.065, 0.05, 'leg'),
  _PartSpec('DEF-foot.L', 'DEF-toe.L', 0.05, 0.04, 'foot', extendTo: 0.04),
  _PartSpec('DEF-thigh.R', 'DEF-shin.R', 0.085, 0.07, 'leg'),
  _PartSpec('DEF-shin.R', 'DEF-foot.R', 0.065, 0.05, 'leg'),
  _PartSpec('DEF-foot.R', 'DEF-toe.R', 0.05, 0.04, 'foot', extendTo: 0.04),
];

/// 走位路点：走到这里、这一程用什么动作、走多快。
/// 用户口径（2026-09-17）：「只需要确定两点位置，让人物自动移动过去，和游戏里的自动移动一个套路，
/// 可以设置多个点位来让人物移动，每个移动的动作都可以有差别，比如小跑、快跑、走路。」
/// 所以移动＝一串路点，**一程一个动作**；程序不做寻路，路点由摆位的人（或模型）给。
class RouteStop {
  const RouteStop(this.point, {this.action = 'Walk_Loop', this.speed = 1.2});

  final V3 point;

  /// 走到这个点的这一程播什么动作（Walk_Loop / Jog_Fwd_Loop / Sprint_Loop / Crouch_Fwd_Loop…）
  final String action;

  /// 这一程的速度（米/秒）
  final double speed;
}

/// 体位：站着 / 仰卧 / 俯卧。
/// 为什么需要它（用户 2026-09-17）：「物体碰撞肯定是要有的，不然躺在床上的、
/// 或者第一段那种在拆解台上的要怎么弄？」——躺姿在动作库里没有（躺姿本来就不套动画），
/// 只能由程序把整具骨架转平，再把人抬到所在平面（地面/台面/床面）上。
enum PrevizPosture { standing, faceUp, faceDown }

/// 躺下时整具骨架抬高的量（人体半厚）：让背/腹**贴着**所在平面，而不是陷进去。
const double kLieLift = 0.15;

/// 躺/趴时用的姿态：**不用静置姿态**（那是一具双臂平举的 T 姿，躺下来像被钉在台上），
/// 也不是动作库里的待机动作（跨骨架驱动扛不住大动作，实测网格会散架）。
/// 用 [PoseLibrary.relaxedPose]：在静置骨架上把两条手臂绕肩关节转下来，手落在身侧。
const String kLiePose = 'Lie_Pose';

/// 体位姿态：仰卧绕局部 X 轴 −90°（头朝 −Z、面朝上），俯卧 +90°（头朝 +Z、面朝下）。
/// 胶囊人与开源人形网格**共用这一份** —— 两套渲染必须躺得一样，否则换个底模姿势就变了。
M4 postureLie(PrevizPosture posture) {
  switch (posture) {
    case PrevizPosture.faceUp:
      return M4.fromRotationTranslation(
        Quat.fromAxisAngle(const V3(1, 0, 0), -math.pi / 2).toMatrix(),
        V3.zero,
      );
    case PrevizPosture.faceDown:
      return M4.fromRotationTranslation(
        Quat.fromAxisAngle(const V3(1, 0, 0), math.pi / 2).toMatrix(),
        V3.zero,
      );
    case PrevizPosture.standing:
      return M4.identity();
  }
}

/// 一个"人"的身体变换：缩放（身高）→ 体位（躺着要转平）→ 转向（yaw）→ 平移到站位与所在平面。
/// [rigHeight] 是骨架自身的身高基准（动作库骨架 1.72m、Xbot 网格自有高度），
/// 两种底模靠它换算成同一个"米"。
M4 actorBodyTransform({
  required V3 position,
  required double yawDeg,
  required double heightMeters,
  required PrevizPosture posture,
  required double surfaceY,
  double rigHeight = 1.72,
}) {
  final s = heightMeters / rigHeight;
  final yaw = M4.fromRotationTranslation(
    Quat.fromYaw(yawDeg * math.pi / 180).toMatrix(),
    V3.zero,
  );
  final lift = posture == PrevizPosture.standing ? 0.0 : kLieLift;
  return M4.translate(V3(position.x, surfaceY + lift, position.z)) *
      yaw *
      postureLie(posture) *
      M4.scale(s, s, s);
}

/// 走位方式：
///   pingPong＝走到头原路返回（单点演示用）；
///   once＝沿路线单向走完就停（**按剧情推进用这个**：从第一个场景一路走到最后一个）；
///   loop＝走完回到起点重来（反复看）。
enum RouteMode { pingPong, once, loop }

/// 一个"人"在预演里的完整形态：站位 + 朝向 + 身高 + 当前动作
class PrevizActor {
  PrevizActor({
    required this.name,
    required this.color,
    required this.position,
    this.yawDeg = 0,
    this.heightMeters = 1.7,
    this.action = 'Idle_Loop',
    this.clock = 0,
    this.posture = PrevizPosture.standing,
    this.surfaceY = 0,
    List<RouteStop>? route,
    this.routeMode = RouteMode.pingPong,
  }) : route = route ?? const <RouteStop>[] {
    _pts = <V3>[position, ...this.route.map((stop) => stop.point)];
    _ring = _buildRing(_pts, routeMode);
  }

  final String name;

  /// 角色主色（同屏多人靠颜色区分，也是位置标记的延续）
  final int color;
  V3 position;
  double yawDeg;
  double heightMeters;
  String action;

  /// 该角色自己的播放时钟（秒）；不同角色可以错开相位
  double clock;

  /// 体位（站/仰卧/俯卧）
  PrevizPosture posture;

  /// 所在平面的高度（米）：地板 0、拆解台面 0.9、床面 0.5…
  /// 这就是"承托"：人躺在台面上时整具骨架抬到台面高度，而不是陷进台子里。
  double surfaceY;

  /// 走位路线：从当前位置依次走到这些点，走完原路返回（演示用往返）。
  /// 一程一个动作 —— 走路过去、小跑追出去，都是在这里定的。
  final List<RouteStop> route;

  /// 起点 + 各路点（起点固定为初始站位）
  late final List<V3> _pts;

  /// 往返环：起点 → 各点 → 原路回到起点。沿它单向走，就不用分正反两套逻辑。
  late final List<V3> _ring;

  int _seg = 0;
  double _segT = 0;

  /// 该角色此刻是否在场（不在场时彻底不画 —— 免得开场就有个人杵在不该在的地方）
  bool hidden = false;

  /// 重播：走位回到起点（剧情推进单向走完后，用户点重播用）
  void resetRoute() {
    _seg = 0;
    _segT = 0;
    if (_ring.isNotEmpty) position = _ring.first;
    if (route.isNotEmpty) action = 'Idle_Loop';
  }

  /// 走位方式（剧情推进用 once）
  final RouteMode routeMode;

  static List<V3> _buildRing(List<V3> pts, RouteMode mode) {
    if (pts.length < 2) return const <V3>[];
    if (mode == RouteMode.once) return <V3>[...pts];
    if (mode == RouteMode.loop) return <V3>[...pts, pts.first];
    final ring = <V3>[...pts];
    for (var i = pts.length - 2; i >= 0; i -= 1) {
      ring.add(pts[i]);
    }
    return ring;
  }

  /// 环上的第 seg 段，对应 route 里的哪一程（往返模式下去程正序、回程倒序）
  int _stopIndexFor(int seg) {
    final n = _pts.length;
    if (routeMode != RouteMode.pingPong) return seg.clamp(0, n - 2);
    return seg <= n - 2 ? seg : (2 * n - 3 - seg);
  }

  /// 沿路线推进走位（面板每帧调用）。
  /// 朝向必须按**当前行进方向**算 —— 按固定的"去程方向"算，回程时人会倒着走（实测踩过）。
  void advance(double dt) {
    if (_ring.length < 2) return;
    final lastSeg = _ring.length - 2;
    // once 模式：走到最后一程末尾就停住（剧情推进是单向的，不该倒回来）
    if (routeMode == RouteMode.once && _seg >= lastSeg && _segT >= 1) {
      position = _ring.last;
      return;
    }
    final stop = route[_stopIndexFor(_seg).clamp(0, route.length - 1)];
    final a = _ring[_seg];
    final b = _ring[_seg + 1];
    final legLength = (b - a).length;
    _segT = legLength < 1e-3 ? 1.0 : _segT + (stop.speed * dt) / legLength;
    if (_segT >= 1) {
      _segT = 0;
      _seg = (_seg + 1) % (_ring.length - 1);
    }
    final from = _ring[_seg];
    final to = _ring[_seg + 1];
    position = from.lerp(to, _segT.clamp(0.0, 1.0));
    final direction = to - from;
    if (direction.length > 1e-4) yawDeg = direction.yaw * 180 / math.pi;
    if (route.isNotEmpty) {
      action = route[_stopIndexFor(_seg).clamp(0, route.length - 1)].action;
    }
  }

  /// 世界变换：先缩放（身高）→ 体位（躺着要转平）→ 转向（yaw）→ 平移到站位与所在平面。
  /// 躺下后身体沿骨架的 -Z 方向伸展（脚在站位点、头朝 yaw 的背面），
  /// 再整体抬高"人体半厚"，让背/腹贴着所在平面。
  M4 get worldTransform => actorBodyTransform(
        position: position,
        yawDeg: yawDeg,
        heightMeters: heightMeters,
        posture: posture,
        surfaceY: surfaceY,
      );

  /// 生成这个人的全部胶囊（已应用站位/朝向/体位/身高，坐标为世界坐标）
  List<CapsuleSegment> segments(PoseLibrary lib) {
    // 躺姿用定格的自然姿态（手在身侧），不套动画：套上待机动画会变成躺着抽动
    final pose = posture == PrevizPosture.standing
        ? lib.pose(action, clock)
        : lib.pose(kLiePose, 0);
    final world = worldTransform;
    final out = <CapsuleSegment>[];
    for (final spec in _parts) {
      final from = PoseLibrary.boneAt(pose, lib, spec.from);
      var to = PoseLibrary.boneAt(pose, lib, spec.to);
      if (spec.extendTo > 0) {
        to = to + (to - from).normalized * spec.extendTo;
      }
      // 头部件：颈末端往上补一段，成一个球（渲染器按两端半径画胶囊，看起来就是头）
      if (spec.tag == 'neck' && spec.to == 'DEF-head') {
        final headR = 0.105;
        final headFrom = to + (to - from).normalized * 0.02;
        final headTo = headFrom + (to - from).normalized * 0.16;
        out.add(CapsuleSegment(
          world.transformPoint(headFrom),
          world.transformPoint(headTo),
          headR,
          headR,
          'head',
        ));
        continue;
      }
      out.add(CapsuleSegment(
        world.transformPoint(from),
        world.transformPoint(to),
        spec.r0,
        spec.r1,
        spec.tag,
      ));
    }
    return out;
  }
}
