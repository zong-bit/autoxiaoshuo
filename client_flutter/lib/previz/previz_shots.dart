// 镜头序列（搬 CozyClay 那套"镜头 + 时间轴 + 切换"的组织方式，接我们自己已有的分镜数据）。
//
// 数据来源是**已有的分镜（shots）**，不是新编的：每段的分镜本来就写着机位（camera）、
// 机位描述（cameraDesc，含景别与方位）、焦段（lens）、时间码（startTime—endTime）、
// 动作/台词/表演。这里只做两件事：
//   ① 把每段的镜内时间码铺到**全局时间轴**上（第几段从第几秒开始 + 镜内偏移）；
//   ② 把摄影语言翻译成**米**：景别 → 机位距离、焦段 → 视场角、机位描述 → 方位与高度、
//      运镜词 → 镜头时长内的连续位移（推/拉/摇/移/跟/升降）。
//
// 用户口径（2026-09-17）：镜头这件事"让模型自己判断"（景别/切镜都是分镜里写好的），
// 预演要**按分镜逐镜切镜**，不要一个机位拍到底；录像也按这条序列出片。
//
// 另外产出 scene_plan（OpenMontage 的思路）：把"每镜要发生什么"结构化成一份 JSON ——
// 既是切镜的依据，也是将来交给 AI 视频模型的接口（谁在场、在哪、什么动作、什么体位）。
import 'dart:math' as math;

import 'previz_math.dart';
import 'previz_rig.dart';
import 'previz_scene.dart';

/// 建镜头表需要的分段信息（只取用得上的字段，避免与 previz_chapter 互相依赖）
class ShotSource {
  ShotSource({
    required this.index,
    required this.startSec,
    required this.endSec,
    required this.scene,
    required this.visitName,
    required this.title,
    required this.cast,
    required this.raw,
  });

  final int index;
  final double startSec;
  final double endSec;
  final String scene;
  final String visitName;
  final String title;
  final List<String> cast;

  /// 该段原始数据（分镜就在这里）
  final Map<String, dynamic> raw;

  double get duration => endSec - startSec;
}

/// 一个镜头（分镜表里的一行）落到全局时间轴上
class ShotSlot {
  ShotSlot({
    required this.segmentIndex,
    required this.index,
    required this.startSec,
    required this.endSec,
    required this.scene,
    required this.cast,
    required this.camera,
    required this.cameraDesc,
    required this.lens,
    required this.action,
    required this.dialogue,
    required this.performance,
    required this.space,
  });

  /// 属于第几段（0 基）
  final int segmentIndex;

  /// 段内第几个镜头（0 基）
  final int index;
  final double startSec;
  final double endSec;
  final String scene;
  final List<String> cast;

  /// 机位名（A机 / B机）
  final String camera;

  /// 机位描述：景别 + 方位 + 高度都写在里面（"侧面45°中景，拍到两人全身"）
  final String cameraDesc;

  /// 焦段（"85mm 中长焦"）
  final String lens;
  final String action;
  final String dialogue;
  final String performance;

  /// 空间类型（S1/S2…，与原文明细对应）
  final String space;

  double get duration => math.max(0.04, endSec - startSec);

  /// 这一镜有没有台词（有台词的镜头要给正脸，机位别摆到背后去）
  bool get hasDialogue => dialogue.trim().isNotEmpty;

  int get lensMillimeters {
    final match = RegExp(r'(\d{2,3})\s*mm').firstMatch(lens);
    if (match != null) return int.tryParse(match.group(1)!) ?? 50;
    return _framingOf(_sizeText).lens;
  }

  String get _sizeText => '$cameraDesc $action $performance';

  /// "00:03" / "01:02:03" → 秒
  static double parseClock(String text) {
    final parts = text.trim().split(':');
    if (parts.isEmpty) return 0;
    var seconds = 0.0;
    for (final part in parts) {
      final value = double.tryParse(part.trim());
      if (value == null) return seconds;
      seconds = seconds * 60 + value;
    }
    return seconds;
  }
}

/// 景别 → **主体要在画面里占多高（米）** / 默认焦段。
///
/// 为什么要给"占多高"而不是"离多远"：距离必须和焦段一起算 —— 85mm 长焦在 1.4m 处
/// 只能拍到 40cm 宽的一条（实测：画面里只有一个手肘，看着像几个红球），
/// 而 24mm 广角在同样距离能拍下整间屋。真实摄影是"先定景别（画面里人多大）、
/// 再按焦段算距离"：距离 = 主体高度 ÷ (2·tan(视场角/2))。
({double extent, int lens}) _framingOf(String text) {
  for (final entry in _sizePresets) {
    if (entry.pattern.hasMatch(text)) {
      return (extent: entry.extent, lens: entry.lens);
    }
  }
  return (extent: 1.9, lens: 40); // 判不出来按中景
}

class _SizePreset {
  _SizePreset(this.pattern, this.extent, this.lens);
  final RegExp pattern;

  /// 主体在画面竖向占多高（米）：特写＝一张脸 0.5m、中景＝上半身 1.9m、全景＝整个人 4m（含环境）
  final double extent;
  final int lens;
}

/// **顺序有意义**：大特写在特写之前、中近景在中景之前、大远景在远景之前
final List<_SizePreset> _sizePresets = <_SizePreset>[
  _SizePreset(RegExp(r'大特写|极特写|微距'), 0.25, 100),
  _SizePreset(RegExp(r'特写|面部|手部细节'), 0.55, 85),
  _SizePreset(RegExp(r'近景'), 0.95, 50),
  _SizePreset(RegExp(r'中近景'), 1.35, 50),
  _SizePreset(RegExp(r'中景'), 1.9, 40),
  _SizePreset(RegExp(r'中全景'), 2.8, 35),
  _SizePreset(RegExp(r'大远景|极远景'), 22.0, 24),
  _SizePreset(RegExp(r'远景'), 12.0, 24),
  _SizePreset(RegExp(r'全景|全身|wide'), 4.2, 28),
];

/// 运镜：镜头时长内镜头怎么动（用户口径：每个镜头只允许 1 种运镜）
enum ShotMove { static, push, pull, pan, track, crane }

ShotMove shotMoveOf(String text) {
  if (RegExp(r'推近|推镜|缓推|推入|zoom in|缓推近').hasMatch(text)) return ShotMove.push;
  if (RegExp(r'拉远|拉镜|后拉|拉开|zoom out').hasMatch(text)) return ShotMove.pull;
  if (RegExp(r'横摇|摇镜|摇过|摇摄|pan').hasMatch(text)) return ShotMove.pan;
  if (RegExp(r'跟拍|跟随|横移|平移|轨道|推轨|track|移动镜头').hasMatch(text)) return ShotMove.track;
  if (RegExp(r'升镜|降镜|升起|下降|升降|crane|吊臂').hasMatch(text)) return ShotMove.crane;
  if (RegExp(r'固定|静止|不动|定机位').hasMatch(text)) return ShotMove.static;
  return ShotMove.static;
}

/// 把每段的分镜铺到全局时间轴上（没有分镜的段，按整段给一个中景镜头）
List<ShotSlot> buildShotSlots(List<ShotSource> segments) {
  final out = <ShotSlot>[];
  for (final segment in segments) {
    final rawShots = segment.raw['shots'];
    final shots = rawShots is List ? rawShots.whereType<Map>().toList() : const <Map>[];
    if (shots.isEmpty) {
      out.add(ShotSlot(
        segmentIndex: segment.index,
        index: 0,
        startSec: segment.startSec,
        endSec: segment.endSec,
        scene: segment.scene,
        cast: segment.cast,
        camera: '主视角',
        cameraDesc: '中景，固定镜头',
        lens: '',
        action: segment.title,
        dialogue: '',
        performance: '',
        space: '',
      ));
      continue;
    }
    // 镜内时间码可能是相对该段的（00:00 起），也可能是整段连续；统一成"相对段首"
    for (var i = 0; i < shots.length; i += 1) {
      final shot = shots[i];
      var start = ShotSlot.parseClock('${shot['startTime'] ?? ''}');
      var end = ShotSlot.parseClock('${shot['endTime'] ?? ''}');
      if (end <= start) {
        // 时间码缺失或写坏：按段时长平分（不能因此丢掉一个镜头）
        final step = segment.duration / shots.length;
        start = i * step;
        end = (i + 1) * step;
      }
      out.add(ShotSlot(
        segmentIndex: segment.index,
        index: i,
        startSec: segment.startSec + start,
        endSec: segment.startSec + end,
        scene: segment.scene,
        cast: segment.cast,
        camera: '${shot['camera'] ?? ''}'.trim(),
        cameraDesc: '${shot['cameraDesc'] ?? ''}'.trim(),
        lens: '${shot['lens'] ?? ''}'.trim(),
        action: '${shot['action'] ?? ''}'.trim(),
        dialogue: '${shot['dialogue'] ?? ''}'.trim(),
        performance: '${shot['performance'] ?? ''}'.trim(),
        space: '${shot['spaceType'] ?? ''}'.trim(),
      ));
    }
  }
  return out;
}

/// scene_plan：一段的"每镜要发生什么"（结构化）。
///
/// OpenMontage 的思路：把剧本拆成逐镜的 scene_plan（谁、在哪、做什么），下游渲染/视频模型
/// 都吃这份结构化数据。我们也照这么做 —— 它是切镜的依据，也是将来接 AI 视频模型的接口。
class ShotPlan {
  ShotPlan({
    required this.segmentIndex,
    required this.scene,
    required this.visitName,
    required this.title,
    required this.startSec,
    required this.endSec,
    required this.shots,
    required this.actors,
  });

  final int segmentIndex;
  final String scene;
  final String visitName;
  final String title;
  final double startSec;
  final double endSec;
  final List<ShotSlot> shots;
  final List<ShotActorPlan> actors;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'segment': segmentIndex + 1,
        'scene': scene,
        'visit': visitName,
        'title': title,
        'start': startSec,
        'end': endSec,
        'actors': actors.map((actor) => actor.toJson()).toList(),
        'shots': shots
            .map((shot) => <String, dynamic>{
                  'index': shot.index + 1,
                  'start': shot.startSec - startSec,
                  'end': shot.endSec - startSec,
                  'camera': shot.camera,
                  'cameraDesc': shot.cameraDesc,
                  'lens': shot.lens,
                  'space': shot.space,
                  'action': shot.action,
                  'dialogue': shot.dialogue,
                  'performance': shot.performance,
                })
            .toList(),
      };
}

/// scene_plan 里的一个角色：这一段他在哪、什么动作、什么体位
class ShotActorPlan {
  ShotActorPlan({
    required this.name,
    required this.action,
    required this.posture,
    required this.surfaceY,
    required this.from,
    required this.to,
  });

  final String name;
  final String action;
  final PrevizPosture posture;

  /// 所在平面高度（躺台面上时不为 0）
  final double surfaceY;
  final V3 from;
  final V3 to;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'name': name,
        'action': action,
        'posture': '$posture'.split('.').last,
        'surfaceY': double.parse(surfaceY.toStringAsFixed(3)),
        'from': <double>[from.x, from.y, from.z].map((v) => double.parse(v.toStringAsFixed(2))).toList(),
        'to': <double>[to.x, to.y, to.z].map((v) => double.parse(v.toStringAsFixed(2))).toList(),
      };
}

/// 镜头导演：给定某一镜 + 当前时间，算出这一帧的机位。
///
/// 为什么是"算"而不是摆：分镜的摄影语言（景别/方位/焦段/运镜）本来就是可计算的 ——
/// 景别决定多远、焦段决定视场角、方位决定从哪边拍、运镜决定这一镜里镜头怎么动。
/// 摆位细节（机位在左边还是右边）分镜没写，就按**镜号的确定性偏角**错开，
/// 保证同一个人物反复出现时不会每镜都是同一个正脸角度，但每次播放都一样。
class ShotDirector {
  /// 某一镜在 [seconds] 时刻的机位
  PrevizCamera cameraFor({
    required ShotSlot shot,
    required PrevizScene scene,
    required double seconds,
    bool throughWall = false,
  }) {
    final actors = <PrevizActor>[];
    for (final actor in scene.actors) {
      if (actor.hidden) continue;
      if (shot.cast.isEmpty || shot.cast.contains(actor.name)) actors.add(actor);
    }
    final text = '${shot.cameraDesc} ${shot.action} ${shot.performance}';
    final framing = _framingOf(text);
    final move = shotMoveOf(text);
    final focus = _focusPoint(shot, scene, actors, closeUp: framing.extent <= 0.95);
    final facingDeg = actors.isEmpty ? 0.0 : actors.first.yawDeg;

    // 机位方位：分镜写了就听分镜，没写按镜号错开（±35°/±75°/180°，确定性，不随机）
    final azimuth = _azimuthDegrees(shot, facingDeg);
    final height = _heightMeters(shot.cameraDesc);

    final span = math.max(0.04, shot.endSec - shot.startSec);
    final p = ((seconds - shot.startSec) / span).clamp(0.0, 1.0);

    // 运镜：在镜头时长内连续变化（推近→距离缩短，横移→机位平移…）
    var azimuthRad = azimuth * math.pi / 180;
    var lateral = 0.0;
    var lift = 0.0;
    var distanceFactor = 1.0;
    switch (move) {
      case ShotMove.push:
        distanceFactor = 1 - 0.28 * p;
      case ShotMove.pull:
        distanceFactor = 1 + 0.35 * p;
      case ShotMove.pan:
        azimuthRad += (p - 0.5) * 30 * math.pi / 180; // ±15°
      case ShotMove.track:
        lateral = (p - 0.5) * 1.8;
      case ShotMove.crane:
        lift = (p - 0.5) * 1.6;
      case ShotMove.static:
        break;
    }

    // 距离＝主体高度 ÷ (2·tan(视场角/2))：先定景别（画面里人多大）、再按焦段算离多远。
    // 焦段越长看得越窄，同样的景别就得站得更远 —— 这两件事必须一起算，
    // 各算各的就会得到"85mm 贴在 1.4m 处拍"，画面里只有一个手肘（实测踩过）。
    final fovDeg = PrevizCamera.fovFromLens(shot.lensMillimeters.toDouble());
    final wanted = framing.extent / (2 * math.tan(fovDeg * math.pi / 360)) * distanceFactor;

    final dir = V3(math.sin(azimuthRad), 0, math.cos(azimuthRad));
    final side = V3(-dir.z, 0, dir.x);
    final enclosure = scene.enclosedRoomAt(focus);
    // 相机穿墙：只有分镜**明说要穿**才让机位留在墙外（门外拍/走廊/从外面看/航拍/俯拍），
    // 光写"全景""远景"不算 —— 那只是取景宽，不是让摄影师跑到屋外去。
    final allowThrough = throughWall ||
        RegExp(r'门外|墙外|窗外|走廊|穿过|从外面|航拍|俯拍|鸟瞰|高空|俯视').hasMatch(shot.cameraDesc);
    final targetY = focus.y;
    V3 eyeFor(double d) => V3(
          focus.x + dir.x * d + side.x * lateral,
          math.max(0.3, targetY + height - 1.1 + lift),
          focus.z + dir.z * d + side.z * lateral,
        );

    var distance = wanted;
    if (enclosure != null && !allowThrough) {
      // 屋里拍：机位必须真的在屋里、且不能落在家具里 —— 收近到能放下为止。
      // （直接把机位夹到墙边会把镜头杵在墙角，画面就是一堵墙 —— 实测踩过）
      distance = _fitDistance(
        wanted: wanted,
        limit: math.min(enclosure.width, enclosure.depth) / 2 - 0.5,
        place: eyeFor,
        room: enclosure,
      );
    }
    final camera = PrevizCamera(eye: eyeFor(distance), target: focus, fovDeg: fovDeg);
    return camera;
  }

  /// 在"屋里放得下"的前提下取最大的机位距离：逐步收近，直到机位在房间内侧、且不在家具里。
  double _fitDistance({
    required double wanted,
    required double limit,
    required V3 Function(double) place,
    required PrevizRoom room,
  }) {
    final ceiling = room.height - 0.35;
    for (var d = math.min(wanted, math.max(limit, 1.2)); d >= 0.8; d -= 0.25) {
      final eye = place(d);
      if (eye.y > ceiling) continue; // 别顶到天花板里
      if (!room.contains(eye, margin: 0.45)) continue; // 别贴在墙上/穿出去
      var blocked = false;
      for (final prop in room.props) {
        if (room.pointInsideProp(prop, eye, margin: 0.12)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      return d;
    }
    return 0.8; // 兜底：贴脸拍（总比拍到墙里强）
  }

  /// 主体：台词/动作/表演里点名的人优先，其次该段在场的人，都没有就用场景中心。
  /// [closeUp] 为真时（特写/近景）看向脸，否则看向胸口 —— 特写对着胸口拍就成了拍肚子。
  V3 _focusPoint(ShotSlot shot, PrevizScene scene, List<PrevizActor> actors, {bool closeUp = false}) {
    final text = '${shot.action} ${shot.dialogue} ${shot.performance} ${shot.cameraDesc}';
    final named = actors.where((actor) => text.contains(actor.name)).toList();
    final chosen = named.isNotEmpty ? named : actors;
    if (chosen.isEmpty) {
      for (final room in scene.rooms) {
        if (room.name == shot.scene) return room.worldOffset + V3(0, 1.25, 0);
      }
      return V3(0, 1.25, 0);
    }
    var x = 0.0, y = 0.0, z = 0.0;
    for (final actor in chosen) {
      // 躺着的人主体在所在平面之上一点；站着的人按景别看脸或胸
      final lift = actor.posture == PrevizPosture.standing
          ? (closeUp ? 1.55 : 1.2)
          : actor.surfaceY + 0.30;
      x += actor.position.x;
      y += actor.position.y + lift;
      z += actor.position.z;
    }
    final n = chosen.length.toDouble();
    return V3(x / n, y / n, z / n);
  }

  /// 机位方位（度）：以人物朝向为 0°，+为人物左手边、−为右手边、180 为背后。
  /// 分镜写得含糊（"略低""近身"）时按镜号错开，避免每个镜头都一个角度。
  double _azimuthDegrees(ShotSlot shot, double facingDeg) {
    final text = '${shot.cameraDesc} ${shot.space}';
    double? offset;
    if (RegExp(r'主观|第一人称|POV|过肩|肩上|背后视角').hasMatch(text)) {
      offset = 35;
    } else if (RegExp(r'背面|背后|身后|从后').hasMatch(text)) {
      offset = 168;
    } else if (RegExp(r'正侧|侧面45|侧后|斜侧|45°').hasMatch(text)) {
      offset = 52;
    } else if (RegExp(r'侧面|侧拍|侧向').hasMatch(text)) {
      offset = 78;
    } else if (RegExp(r'正面|正对|前方|正前').hasMatch(text)) {
      offset = 0;
    } else if (RegExp(r'左侧|左边').hasMatch(text)) {
      offset = 62;
    } else if (RegExp(r'右侧|右边').hasMatch(text)) {
      offset = -62;
    }
    // 有台词但机位没写明 → 给正脸（别拍后背）
    if (offset == null && shot.hasDialogue) offset = 12;
    // 确定性错开：同一段的相邻镜头左右交替，跨段再散一点（每次播放都一样，不乱跳）
    final spread = <double>[0, 24, -24, 40, -40, 150, 190, 96, -96];
    final slot = (shot.segmentIndex * 3 + shot.index) % spread.length;
    return facingDeg + (offset ?? spread[slot]);
  }

  /// 机位高度：低角度贴地、俯拍在高处，没写就是常规平视
  double _heightMeters(String desc) {
    if (RegExp(r'俯拍|鸟瞰|高处|高角度|从上方').hasMatch(desc)) return 5.0;
    if (RegExp(r'低角度|仰拍|贴地|地面|低位').hasMatch(desc)) return 0.55;
    if (RegExp(r'略高|稍高').hasMatch(desc)) return 2.4;
    if (RegExp(r'略低|稍低').hasMatch(desc)) return 0.95;
    return 1.6;
  }
}
