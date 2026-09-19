// 整章 3D 装配：世界摆放（小地图拓扑）+ 空间几何 + 剧情时间轴（角色的走位/瞬移/切镜）。
//
// 三份数据的来源（都不在客户端里猜）：
//   · sceneMapWorld：世界布局（每个场景的方位 + 场景之间的通路：经什么、朝哪走）
//   · sceneLayouts：空间几何（场景卡的自然语言 → 米制尺寸/门洞/家具）
//   · segments：分段（每段在哪个场景、谁在场、多长）→ **时间轴**
//
// 时间轴是权威（用户 2026-09-17 指正："你并没有真的参考目前已生成的时间轴，人物动作也对应不上"）：
// 播放到第 t 秒，角色位置由"该秒属于哪一段"决定，而不是按米数积分。
import 'dart:math' as math;

import 'previz_math.dart';
import 'previz_rig.dart';
import 'previz_scene.dart';
import 'previz_shots.dart';
import 'previz_world.dart';

/// 角色配色（同屏多人靠颜色区分）
const List<int> kActorColors = <int>[
  0xFFFF6B6B,
  0xFF4D9DE0,
  0xFF57CC99,
  0xFFE8A33D,
  0xFFB983FF,
  0xFFF2C14E,
  0xFF7FD4F5,
  0xFFE07A9A,
];

/// 一段路怎么走（用户口径：不是所有走位都是连续的）
enum RouteLegKind {
  /// 连续走过去（同层相邻场景）
  walk,

  /// 瞬移：闪回/回忆是眼前闪过，硬切，不演过程
  teleport,

  /// 切镜：有落差（下管道这类）—— 走到入口，切镜后人从上方落下来
  cut,
}

/// 动作 → 移动速度（米/秒）。待机/坐卧类返回 0：这类动作不产生位移。
/// 位置推进用它来算，所以"跑"一定比"走"快，不会被段的时长摊平。
double actorSpeedMetersPerSecond(String action) {
  final name = action.toLowerCase();
  if (name.contains('sprint')) return 5.0;
  if (name.contains('run')) return 3.6;
  if (name.contains('jog')) return 2.6;
  if (name.contains('sneak') || name.contains('crouch')) return 1.0;
  if (name.contains('walk')) return 1.35;
  return 0;
}

/// 时间轴上的一段（每个分段在全局时间里的位置）
class SegmentSlot {
  SegmentSlot({
    required this.index,
    required this.startSec,
    required this.endSec,
    required this.scene,
    required this.title,
    required this.cast,
    required this.visitName,
    required this.raw,
  });

  final int index;
  final double startSec;
  final double endSec;
  final String scene;
  final String title;
  final List<String> cast;

  /// 段 ↔ 位置图的对应键（分段自带的 sceneVisitName，如「拆解铺台面·第2次」）。
  /// 同一场景可能到访多次，姿势完全不同（第 1 次是趴伏在铁台上，第 2 次是坐在台边），
  /// 所以位置图必须**按段**对应，不能按场景名取"最后一张"（实测踩过）。
  final String visitName;

  /// 该段原始数据（体位、分镜、原文都要用）
  final Map<String, dynamic> raw;

  double get duration => endSec - startSec;
}

/// 角色时间轴上的一程
class ScheduledLeg {
  ScheduledLeg({
    required this.startSec,
    required this.endSec,
    required this.scene,
    required this.fromScene,
    required this.kind,
    required this.from,
    required this.to,
    required this.action,
    required this.posture,
    required this.surfaceY,
    List<V3>? path,
  }) : path = path ?? <V3>[from, to];

  double startSec;
  double endSec;

  /// 这一程**去哪个场景**（末态）
  final String scene;

  /// 这一程**从哪个场景出发**（用来判断"是不是走出了自己的空间"）
  final String fromScene;
  final RouteLegKind kind;
  final V3 from;
  final V3 to;

  /// 这一程**实际走的路线**：沿路的折线（见 roadRoute）。直走/切镜时就是起止两点。
  /// 人沿它按弧长推进 —— 这就是"有没有路不一样"的地方。
  final List<V3> path;

  /// 该段该用的动作（行走时按剧情节奏选：走/小跑/冲刺）
  String action;

  /// 该段的体位与所在平面（"趴伏在拆解台上" → faceDown + 台面高度）
  PrevizPosture posture;

  /// 所在平面高度（站在地上 0、躺在台面上 0.8…）
  double surfaceY;

  double? _length;

  /// 路线总长（米）
  double get pathLength {
    if (_length != null) return _length!;
    var total = 0.0;
    for (var i = 0; i + 1 < path.length; i += 1) {
      total += (path[i + 1] - path[i]).length;
    }
    _length = total;
    return total;
  }

  /// 沿路线走 [travelled] 米之后的位置与朝向（朝向跟着当前这一小段路的走向）
  ({V3 point, double yawDeg}) pointAt(double travelled) {
    var remaining = travelled.clamp(0.0, pathLength);
    for (var i = 0; i + 1 < path.length; i += 1) {
      final step = path[i + 1] - path[i];
      final len = step.length;
      if (len < 1e-4) continue;
      if (remaining <= len) {
        return (
          point: path[i].lerp(path[i + 1], remaining / len),
          yawDeg: step.yaw * 180 / math.pi,
        );
      }
      remaining -= len;
    }
    final last = path.last;
    final previous = path.length > 1 ? path[path.length - 2] : last;
    final tail = last - previous;
    return (
      point: last,
      yawDeg: tail.length > 1e-3 ? tail.yaw * 180 / math.pi : 0,
    );
  }
}

/// 装配结果
class ChapterScene {
  ChapterScene({
    required this.scene,
    required this.worldByScene,
    required this.roomByScene,
    required this.layoutNotes,
    required this.region,
    required this.segments,
    required this.schedules,
    required this.actorsByScene,
    required this.shots,
    required this.shotPlans,
  });

  final PrevizScene scene;
  final Map<String, V3> worldByScene;
  final Map<String, PrevizRoom> roomByScene;

  /// 摆放说明（谁挨着谁、经什么、走多远、往下几米）—— 面板上给用户核对
  final List<String> layoutNotes;
  final String region;

  /// 时间轴（按分段真实时长累计）
  final List<SegmentSlot> segments;

  /// 角色 → 时间轴上的一程程走位
  final Map<String, List<ScheduledLeg>> schedules;
  final Map<String, List<String>> actorsByScene;

  /// 镜头序列：每段的分镜铺到全局时间轴上（按它逐镜切镜，不再一个机位拍到底）
  final List<ShotSlot> shots;

  /// scene_plan：每段"每镜要发生什么"的结构化版本（切镜依据 + 将来接 AI 视频模型的接口）
  final List<ShotPlan> shotPlans;

  double get totalSeconds => segments.isEmpty ? 0 : segments.last.endSec;

  /// 当前时刻落在第几段（返回 0 基下标）
  int segmentIndexAt(double seconds) {
    for (var i = 0; i < segments.length; i += 1) {
      if (seconds < segments[i].endSec) return i;
    }
    return math.max(0, segments.length - 1);
  }

  /// 当前时刻在第几镜（没有分镜数据时返回 null）
  ShotSlot? shotAt(double seconds) {
    if (shots.isEmpty) return null;
    for (final shot in shots) {
      if (seconds < shot.endSec) return shot;
    }
    return shots.last;
  }

  /// 第几镜（1 基，给界面显示"第 N 段 · 镜 2/5"）
  int shotNumberAt(double seconds) {
    final shot = shotAt(seconds);
    if (shot == null) return 0;
    final sameSegment = shots.where((item) => item.segmentIndex == shot.segmentIndex).toList();
    return sameSegment.indexOf(shot) + 1;
  }

  /// 该段的镜头数
  int shotCountOf(int segmentIndex) =>
      shots.where((shot) => shot.segmentIndex == segmentIndex).length;

  /// 按剧情时间摆放所有角色（面板每帧调用）。
  /// 这是"人物动作能对上时间轴"的关键：位置由时间决定，不看积分的米数。
  void updateActors(double seconds) {
    for (final actor in scene.actors) {
      final legs = schedules[actor.name];
      if (legs == null || legs.isEmpty) {
        actor.hidden = true;
        continue;
      }
      // 角色只在**出场时段**显示：不然开场就有人杵在后面的场景里（用户指正过：
      // "除了主角按时间轴移动，其他的就不管了是吗"）
      if (seconds < legs.first.startSec || seconds >= legs.last.endSec) {
        actor.hidden = true;
        continue;
      }
      actor.hidden = false;
      var leg = legs.last;
      for (final candidate in legs) {
        if (seconds < candidate.endSec) {
          leg = candidate;
          break;
        }
      }
      // 体位与所在平面按"当前这一程属于哪一段"应用（同一角色在不同段的姿势可能完全不同：
      // 第 1 段趴伏在铁台上，第 2 段撑起坐起，第 4 段坐在台边）
      actor.posture = leg.posture;
      actor.surfaceY = leg.surfaceY;
      final span = math.max(0.001, leg.endSec - leg.startSec);
      final elapsed = (seconds - leg.startSec).clamp(0.0, span);
      // **按真实速度沿路线推进**：这一程要走多远由路线的弧长决定（沿路走，不是两点直线），
      // 用多久由动作速度决定（走路 1.35 / 小跑 2.6 / 冲刺 5 m/s）。摊平会让"跑"因为路程短
      // 比"走"还慢（用户指正："现在是虚假的移动速度，他妈跑路比走路都慢"）。
      // 段内时间不够走完时按段时长压着走（保证这一段之内到得了）。
      final speed = actorSpeedMetersPerSecond(leg.action);
      final travelSeconds = speed <= 0.01 ? 0.0 : leg.pathLength / speed;
      final progress = travelSeconds <= 0.001
          ? 1.0
          : (elapsed / math.min(travelSeconds, span)).clamp(0.0, 1.0);
      // 切镜那一程不按走速算：它是"跑到入口 → 落下"两段表演，按整段时长分配
      final timeProgress = (elapsed / span).clamp(0.0, 1.0);
      switch (leg.kind) {
        case RouteLegKind.walk:
          // 沿路走：位置与朝向都取自路线本身
          final at = leg.pointAt(progress * leg.pathLength);
          actor.position = at.point;
          actor.yawDeg = at.yawDeg;
          actor.action = leg.action;
        case RouteLegKind.teleport:
          // 闪回：位置瞬间到位，不演过程（眼前闪过）
          actor.position = leg.to;
          final flashed = leg.to - leg.from;
          if (flashed.length > 1e-3) actor.yawDeg = flashed.yaw * 180 / math.pi;
          actor.action = leg.action;
        case RouteLegKind.cut:
          // 切镜：前半段走到入口（**沿路/沿地面走，不能斜着往地底下钻**），
          // 后半段从上方落到目标点（"切镜看到人物从上面落下来"）
          if (timeProgress < 0.45) {
            final at = leg.pointAt((timeProgress / 0.45) * leg.pathLength);
            actor.position = at.point;
            actor.yawDeg = at.yawDeg;
            actor.action = leg.action;
          } else {
            final q = (timeProgress - 0.45) / 0.55;
            const fallHeight = 4.6;
            actor.position = V3(leg.to.x, leg.to.y + (1 - q) * fallHeight, leg.to.z);
            actor.action = q >= 1 ? 'Idle_Loop' : 'Jog_Fwd_Loop';
          }
      }
      actor.clock = seconds;
    }
  }
}

class ChapterBuilder {
  static ChapterScene? build({required Map<String, dynamic>? job, PoseLibrary? lib}) {
    if (job == null) return null;
    final world = _asMap(job['sceneMapWorld']);
    final layouts = _asMap(job['sceneLayouts']);
    final segments = _asList(job['segments']);
    final places = _asList(world?['places']);
    if (places.isEmpty || segments.isEmpty) return null;

    // ---- ① 空间几何：场景卡解析出来的尺寸/门洞/家具 + 类型判定 ----
    final cardByName = <String, String>{};
    for (final card in _asList(_asMap(job['registries'])?['sceneRegistry']?['scenes'])) {
      cardByName['${card['name'] ?? ''}'.trim()] = '${card['space'] ?? ''}';
    }
    final roomByScene = <String, PrevizRoom>{};
    for (final room in _asList(layouts?['rooms'])) {
      final name = '${room['name'] ?? ''}'.trim();
      if (name.isEmpty) continue;
      roomByScene[name] = PrevizRoom(
        name: name,
        kind: classifySpaceKind(name, space: cardByName[name] ?? ''),
        width: _num(room['width'], 6),
        depth: _num(room['depth'], 6),
        height: _num(room['height'], 3),
        openings: _asList(room['openings'])
            .map((opening) => PrevizOpening(
                  side: '${opening['side'] ?? 'north'}',
                  offset: _num(opening['offset'], 0),
                  width: _num(opening['width'], 1.2),
                  height: _num(opening['height'], 2.1),
                ))
            .toList(),
        props: _asList(room['props'])
            .map((prop) => PrevizProp(
                  name: '${prop['name'] ?? '道具'}',
                  center: V3(_num(prop['x'], 0), _num(prop['h'], 0.8) / 2, _num(prop['z'], 0)),
                  size: V3(_num(prop['w'], 1), _num(prop['h'], 0.8), _num(prop['d'], 1)),
                ))
            .toList(),
      );
    }
    // 场景卡里有、但几何没解析出来的场景：兜一个默认空间
    for (final segment in segments) {
      final name = '${segment['scene'] ?? ''}'.trim();
      if (name.isEmpty) continue;
      roomByScene.putIfAbsent(
        name,
        () => PrevizRoom(
          name: name,
          kind: classifySpaceKind(name, space: cardByName[name] ?? ''),
          width: 6,
          depth: 6,
          height: 3,
        ),
      );
    }

    // ---- ② 剧情场景顺序（定摆放起点与走位次序） ----
    final sceneOrder = <String>[];
    for (final segment in segments) {
      final name = '${segment['scene'] ?? ''}'.trim();
      if (name.isEmpty || sceneOrder.contains(name)) continue;
      sceneOrder.add(name);
    }

    // ---- ③ 时间轴：分段真实时长累计（在场角色按原文补全）----
    final castRegistry = _asList(job['cast']);
    final timeline = <SegmentSlot>[];
    var cursor = 0.0;
    for (var i = 0; i < segments.length; i += 1) {
      final segment = segments[i];
      final sceneName = '${segment['scene'] ?? ''}'.trim();
      final duration = _num(segment['durationSeconds'], 15).clamp(2.0, 600.0);
      timeline.add(SegmentSlot(
        index: i,
        startSec: cursor,
        endSec: cursor + duration,
        scene: sceneName,
        title: '${segment['title'] ?? segment['summary'] ?? ''}'.trim(),
        cast: _castOf(segment, castRegistry),
        visitName: '${segment['sceneVisitName'] ?? sceneName}'.trim(),
        raw: segment,
      ));
      cursor += duration;
    }

    // ---- ④ 每段**实际该走多远**：动作速度 × 该段时长 − 进出场景的那一小段 ----
    // 这是场景间距的唯一依据。拍脑袋给常数就会出现"跑得比走还慢"（用户指正过）。
    // 还要扣掉"站位 → 门 → 路面"这一截（约 8m）：这段距离不花在场景之间，
    // 不扣的话 15 秒的戏会排出 40 米的路，人只能靠加速赶戏（实测）。
    const overheadMeters = 8.0;
    final legDistances = <String, double>{};
    for (var i = 0; i + 1 < timeline.length; i += 1) {
      final from = timeline[i].scene;
      final to = timeline[i + 1].scene;
      if (from.isEmpty || to.isEmpty || from == to) continue;
      final speed = actorSpeedMetersPerSecond(_actionFor(timeline[i + 1]));
      final distance = math.max(speed * timeline[i + 1].duration * 0.9 - overheadMeters, 6.0);
      final key = '$from→$to';
      final previous = legDistances[key];
      if (previous == null || distance > previous) legDistances[key] = distance;
    }

    // ---- ⑤ 按拓扑摆放（先小地图、再放模具）+ 场景之间的道路 ----
    final plan = buildWorldPlan(
      roomByScene: roomByScene,
      links: _asList(world?['links']),
      places: places,
      sceneOrder: sceneOrder,
      legDistances: legDistances,
    );
    if (plan.rooms.isEmpty) return null;
    final placedByName = <String, PrevizRoom>{
      for (final room in plan.rooms) room.name: room,
    };
    final worldByScene = <String, V3>{
      for (final room in plan.rooms) room.name: room.worldOffset,
    };

    // ---- ⑥ 每个角色的走位：同场景合并，换场景时判 walk / teleport / cut ----
    final schedules = <String, List<ScheduledLeg>>{};
    final actorsByScene = <String, List<String>>{};
    // 座位号：同一场景里多人错开站位。**按角色在场景里的固定座位**算，
    // 不能按"当前已经登记了几个人"算 —— 那样同一角色第二次回到同一场景会被当成新人再挪 1.2m（实测踩过）。
    final seatsByScene = <String, Map<String, int>>{};
    // 位置图（P4 产出）：体位/动作/站位的来源。段自带的 sceneVisitName 是它的对应键。
    final anchorData = _asMap(job['scenePositionAnchors']);
    for (final slot in timeline) {
      for (final name in slot.cast) {
        if (!worldByScene.containsKey(slot.scene)) continue;
        final seats = seatsByScene.putIfAbsent(slot.scene, () => <String, int>{});
        final seat = seats.putIfAbsent(name, () => seats.length);
        final legs = schedules.putIfAbsent(name, () => <ScheduledLeg>[]);
        // 体位与所在平面：位置图按**该段的到访键**取（不是按场景名）
        final layout = _positionLayoutFor(anchorData, slot.visitName);
        final entry = _characterEntry(layout, name);
        // 动作：优先用该段位置图给的动作（它天然对得上这一段），否则按该段标题的关键词选
        final layoutAction = '${entry?['action'] ?? ''}'.trim();
        final action = (layoutAction.isNotEmpty &&
                layoutAction != 'undefined' &&
                (lib == null || lib.actions.containsKey(layoutAction)))
            ? layoutAction
            : _actionFor(slot);
        final postureKind = _stanceFor(slot.raw, entry);
        final posture = postureKind ?? PrevizPosture.standing;
        final roomInUse = placedByName[slot.scene]!;
        // 躺/趴在某件家具（铁台、床、桌）上时：**人要在那件家具的顶面上**，不是躺在家具旁边的半空
        // （用户指正："这是趴着？说了多久了应该是躺着，然后还趴在半空中"）
        final surfaceProp = posture == PrevizPosture.standing
            ? null
            : _surfaceProp(_stanceText(slot.raw, entry), roomInUse.props);
        // 人要躺上去，那件家具就得托得住人：场景卡给的尺寸常常只是"一个台子"的估摸
        // （实测拆解台只有 0.75m 宽，人躺上去两条胳膊全悬在外面），有人躺上去才把它撑开。
        final surface = surfaceProp == null ? null : _fitLyingSurface(roomInUse, surfaceProp);
        final surfaceY = surface?.size.y ?? 0.0;
        // 位置永远是**脚点在地面**（y=0），"在台面上"由 surfaceY 表达。
        // 之前这里直接用了家具中心（y = 半高），人就凭空被抬起半米 —— "趴在半空中"。
        final point = _placePoint(
          room: roomInUse,
          placement: '${entry?['placement'] ?? ''}',
          seat: seat,
          surfaceProp: surface,
          doorPoint: plan.attach[slot.scene]?.inDoor,
        );
        if (legs.isEmpty) {
          // 第一次出现：直接在这里（可能本来就是镜头切进来的）
          legs.add(ScheduledLeg(
            startSec: slot.startSec,
            endSec: slot.endSec,
            scene: slot.scene,
            fromScene: slot.scene,
            kind: RouteLegKind.teleport,
            from: point,
            to: point,
            action: action,
            posture: posture,
            surfaceY: surfaceY,
          ));
        } else {
          final last = legs.last;
          if (last.scene == slot.scene) {
            last.endSec = slot.endSec;
            last.action = action;
            // 体位只在**这一段明确判出来**时才覆盖：第 1 段是趴伏在铁台上、第 2 段镜头没提体位，
            // 直接覆盖会把"趴伏"冲掉变成站着（实测踩过）
            if (postureKind != null) {
              last.posture = postureKind;
              last.surfaceY = surfaceY;
            }
          } else {
            last.endSec = slot.startSec; // 上一程到此为止
            final kind = _legKind(last.scene, slot.scene, placedByName);
            legs.add(ScheduledLeg(
              startSec: slot.startSec,
              endSec: slot.endSec,
              scene: slot.scene,
              fromScene: last.scene,
              kind: kind,
              from: last.to,
              to: point,
              action: action,
              posture: posture,
              surfaceY: surfaceY,
              path: _pathFor(
                kind: kind,
                from: last.to,
                to: point,
                fromScene: last.scene,
                toScene: slot.scene,
                plan: plan,
              ),
            ));
          }
        }
        actorsByScene.putIfAbsent(slot.scene, () => <String>[]);
        if (!actorsByScene[slot.scene]!.contains(name)) actorsByScene[slot.scene]!.add(name);
      }
    }

    // ---- ⑥ 组装场景：起始位置用第一程的落点 ----
    final actors = <PrevizActor>[];
    var colorIndex = 0;
    for (final entry in schedules.entries) {
      final legs = entry.value;
      if (legs.isEmpty) continue;
      actors.add(PrevizActor(
        name: entry.key,
        color: kActorColors[colorIndex % kActorColors.length],
        position: legs.first.to,
        heightMeters: 1.72,
        action: legs.first.action,
        routeMode: RouteMode.once,
      ));
      colorIndex += 1;
    }
    if (actors.isEmpty) return null;

    // 位置图的体位/动作/站位在 ⑤ 里**按段**应用（每段的姿势都可能不同），这里不再统一处理。

    final scene = PrevizScene(
      rooms: plan.rooms,
      roads: plan.roads,
      actors: actors,
    );
    if (lib != null) scene.attachLibrary(lib);

    // ---- ⑦ 镜头序列 + scene_plan：每段的分镜铺到全局时间轴，并结构化"每镜要发生什么" ----
    final shotSlots = buildShotSlots(<ShotSource>[
      for (final slot in timeline)
        ShotSource(
          index: slot.index,
          startSec: slot.startSec,
          endSec: slot.endSec,
          scene: slot.scene,
          visitName: slot.visitName,
          title: slot.title,
          cast: slot.cast,
          raw: slot.raw,
        ),
    ]);
    final shotPlans = <ShotPlan>[];
    for (final slot in timeline) {
      final segmentShots = shotSlots.where((shot) => shot.segmentIndex == slot.index).toList();
      if (segmentShots.isEmpty) continue;
      final plans = <ShotActorPlan>[];
      for (final name in slot.cast) {
        final legs = schedules[name];
        if (legs == null || legs.isEmpty) continue;
        var leg = legs.last;
        for (final candidate in legs) {
          if (slot.startSec < candidate.endSec) {
            leg = candidate;
            break;
          }
        }
        plans.add(ShotActorPlan(
          name: name,
          action: leg.action,
          posture: leg.posture,
          surfaceY: leg.surfaceY,
          from: leg.from,
          to: leg.to,
        ));
      }
      shotPlans.add(ShotPlan(
        segmentIndex: slot.index,
        scene: slot.scene,
        visitName: slot.visitName,
        title: slot.title,
        startSec: slot.startSec,
        endSec: slot.endSec,
        shots: segmentShots,
        actors: plans,
      ));
    }

    return ChapterScene(
      scene: scene,
      worldByScene: worldByScene,
      roomByScene: placedByName,
      layoutNotes: plan.notes,
      region: '${world?['region'] ?? ''}',
      segments: timeline,
      schedules: schedules,
      actorsByScene: actorsByScene,
      shots: shotSlots,
      shotPlans: shotPlans,
    );
  }

  /// 换场景时怎么走：
  ///   · 闪回/回忆/想象 → 瞬移（眼前闪过，硬切）
  ///   · 有落差（下管道这类）→ 切镜（跑到入口，切过去后人从上面落下来）
  ///   · 其余 → 连续走过去
  static RouteLegKind _legKind(String fromScene, String toScene, Map<String, PrevizRoom> rooms) {
    final memory = RegExp(r'回忆|闪回|想象|梦境');
    if (memory.hasMatch(toScene) || memory.hasMatch(fromScene)) return RouteLegKind.teleport;
    final from = rooms[fromScene];
    final to = rooms[toScene];
    if (from != null && to != null && (to.worldOffset.y - from.worldOffset.y).abs() > 1.0) {
      return RouteLegKind.cut;
    }
    return RouteLegKind.walk;
  }

  /// 这一程**实际怎么走**（位置沿它推进）：
  ///   · 走：沿路网走 —— 出起点场景的门 → 路面折线 → 进目标场景的门 → 站位（不再直线穿墙）
  ///   · 切镜：先在地面层横向走到入口，再垂直落下去（不能斜着往地底下钻）
  ///   · 瞬移：起止两点（不演过程）
  static List<V3> _pathFor({
    required RouteLegKind kind,
    required V3 from,
    required V3 to,
    required String fromScene,
    required String toScene,
    required WorldPlan plan,
  }) {
    switch (kind) {
      case RouteLegKind.walk:
        return roadRoute(
          from: from,
          to: to,
          fromScene: fromScene,
          toScene: toScene,
          roads: plan.roads,
          attach: plan.attach,
        );
      case RouteLegKind.cut:
        return <V3>[from, V3(to.x, from.y, to.z)];
      case RouteLegKind.teleport:
        return <V3>[from, to];
    }
  }

  /// 该段用什么动作：追捕/逃跑这类连续动作按小跑，其余走路（跑/走/蹲等细分后续按分镜再精修）
  static String _actionFor(SegmentSlot slot) {
    final text = slot.title;
    if (RegExp(r'追|逃|奔|冲|跑|逃命|疾').hasMatch(text)) return 'Jog_Fwd_Loop';
    if (RegExp(r'蹲|潜|藏|躲').hasMatch(text)) return 'Sneak_Loop';
    return 'Walk_Loop';
  }

  /// 站位：优先按位置图的**落位描述**算（"坐在轮椅上""站在拆解台后方""靠左侧墙根"），
  /// 算不出来才退回"场景中心 + 座位偏移"。位置图的 placement 是自然语言，这里做规则翻译。
  static V3 _placePoint({
    required PrevizRoom room,
    required String placement,
    required int seat,
    PrevizProp? surfaceProp,
    V3? doorPoint,
  }) {
    // 躺/坐在某件家具上：就用那件家具的位置（脚点仍在地面，高度交给 surfaceY）
    if (surfaceProp != null) {
      // 但**不能把脚点放在家具中心** —— 躺下时脚点是身体的一端，整具身子会往 -Z 探出去
      // （实测：人躺在台面边上、头穿进后墙里）。把"身体中心"对到家具中心。
      const halfBody = 0.85; // 人体半长（脚点 → 身体中心），1.7m 上下的人
      final yaw = surfaceProp.yawDeg * math.pi / 180;
      final alongBody = V3(math.sin(yaw), 0, math.cos(yaw)); // 家具长轴（局部 +Z）在世界里的方向
      final center = V3(surfaceProp.center.x, 0, surfaceProp.center.z) + alongBody * halfBody;
      return room.toWorld(center);
    }
    final local = _placementLocal(room, placement);
    if (local != null) return room.toWorld(local);
    return _seatPoint(room, seat, toward: doorPoint);
  }

  /// 把落位描述翻译成房间内的局部坐标（靠哪面墙、在哪件家具旁）
  static V3? _placementLocal(PrevizRoom room, String placement) {
    final text = placement.trim();
    if (text.isEmpty) return null;
    // ① 命中某件家具 → 站在它旁边（按"后方/前面/左/右"再让开一点）
    for (final prop in room.props) {
      if (!text.contains(prop.name)) continue;
      var offset = V3.zero;
      if (RegExp(r'后方|背后|身后').hasMatch(text)) offset = const V3(0, 0, -0.9);
      if (RegExp(r'前方|面前|前面').hasMatch(text)) offset = const V3(0, 0, 0.9);
      if (RegExp(r'右侧|右边').hasMatch(text)) offset = const V3(0.9, 0, 0);
      if (RegExp(r'左侧|左边').hasMatch(text)) offset = const V3(-0.9, 0, 0);
      return V3(prop.center.x + offset.x, 0, prop.center.z + offset.z);
    }
    // ② 靠某面墙 / 场景深处或近处
    final halfX = math.max(0.6, room.width / 2 - 0.8);
    final halfZ = math.max(0.6, room.depth / 2 - 0.8);
    if (RegExp(r'左侧墙|左墙|左边墙').hasMatch(text)) return V3(-halfX, 0, 0);
    if (RegExp(r'右侧墙|右墙|右边墙').hasMatch(text)) return V3(halfX, 0, 0);
    if (RegExp(r'深处|里侧|靠后|远端').hasMatch(text)) return V3(0, 0, -halfZ);
    if (RegExp(r'近处|靠前|近前|边缘').hasMatch(text)) return V3(0, 0, halfZ);
    // ③ 画面中央
    if (RegExp(r'中央|正中间|中心').hasMatch(text)) return V3.zero;
    return null;
  }

  /// 场景内的站位：按座位号错开（0 号在场景中心偏门口一侧），避免多人叠在一个点上。
  ///
  /// **默认靠门那头**：位置图没给落位时，站位放在"从中心往门口方向走 35% 处"——
  /// 不然一条 15m 长的街巷，人每次都要横穿整条街才出得来，走位距离全耗在屋里
  /// （实测：一段 15 秒的戏走出 40 多米）。
  static V3 _seatPoint(PrevizRoom room, int seat, {V3? toward}) {
    var origin = room.worldOffset;
    if (toward != null) {
      final toDoor = toward - room.worldOffset;
      origin = room.worldOffset + toDoor * 0.35;
    }
    if (seat <= 0) return origin;
    final angle = seat * 2.399; // 黄金角散开
    return origin + V3(math.cos(angle) * 1.2, 0, math.sin(angle) * 1.2);
  }

  /// 位置图：**只按该段的到访键精确匹配**（"拆解铺台面·第2次"）。
  /// 不能按场景名兜底取"最后一张"——第 1 次到访是趴伏在铁台上，第 2 次是坐在台边，
  /// 拿错会让开场躺在台子上的人变成坐着（实测踩过）。
  static Map<String, dynamic>? _positionLayoutFor(Map<String, dynamic>? anchors, String visitName) {
    if (anchors == null || visitName.isEmpty) return null;
    final value = anchors[visitName];
    if (value is! Map) return null;
    final layout = value['positionLayout'];
    return layout is Map ? layout.cast<String, dynamic>() : null;
  }

  static Map<String, dynamic>? _characterEntry(Map<String, dynamic>? layout, String name) {
    if (layout == null) return null;
    final characters = _asList(layout['characters']);
    for (final item in characters) {
      if ('${item['name'] ?? ''}'.trim() == name) return item;
    }
    // 称呼不一致时按包含关系兜底（数据里有"磨刀的男人"/"男人"这类不同写法）
    for (final item in characters) {
      final other = '${item['name'] ?? ''}'.trim();
      if (other.isNotEmpty && (other.contains(name) || name.contains(other))) return item;
    }
    return null;
  }

  /// 该段该角色的体位文案（第一个镜头的描述 + 位置图的落位描述）
  static String _stanceText(Map<String, dynamic> segment, Map<String, dynamic>? entry) {
    final shots = _asList(segment['shots']);
    final firstShot = shots.isEmpty
        ? ''
        : '${shots.first['description'] ?? shots.first['action'] ?? shots.first['visual'] ?? ''}';
    return '$firstShot ${segment['summary'] ?? ''} ${entry?['placement'] ?? ''}';
  }

  /// 体位判定：只认明确写的，判不出来返回 null（**不要瞎猜**）。
  ///   俯卧：趴/伏/面朝下/脸朝下/蜷缩贴地
  ///   仰卧：仰卧/平躺/仰面/躺/卧，以及**"脊椎·后背·后脑贴着X"**这类接触描写
  ///         （项目既定口径：这类写法就是仰卧，不是非要有"躺"字）
  /// 注意别把"脸埋进阴影里"这种**动作描述**当成俯卧（曾经匹配"脸埋"把人判成趴着）。
  static PrevizPosture? _postureKind(String text) {
    if (text.trim().isEmpty) return null;
    if (RegExp(r'俯卧|趴|伏|面朝下|脸朝下|蜷缩贴地').hasMatch(text)) {
      return PrevizPosture.faceDown;
    }
    if (RegExp(r'仰卧|平躺|仰面|躺着|躺|卧|脊椎贴|后背贴|后脑贴|脊背贴|脊背抵|背抵').hasMatch(text)) {
      return PrevizPosture.faceUp;
    }
    return null;
  }

  /// 该段的体位（判不出来返回 null，不要瞎猜）：
  ///   ① **只看原文（storyText）的接触描写** —— 项目既定口径：卧姿以原文为准、不得自行转换
  ///   ② 原文没写清 → 看该段位置图的 pose/placement
  ///
  /// **不拿分镜描述（shots）判体位**：它是二传手，实测写成"从趴伏状态被呛醒"，
  /// 而原文是"脊椎贴着台面"＝仰卧 —— 照分镜判就把躺着的人判成趴着（用户指正过）。
  static PrevizPosture? _stanceFor(Map<String, dynamic> segment, Map<String, dynamic>? entry) {
    final byStory = _postureKind('${segment['storyText'] ?? ''}');
    if (byStory != null) return byStory;
    final pose = '${entry?['pose'] ?? ''}'.trim().toLowerCase();
    final placement = '${entry?['placement'] ?? ''}';
    if (pose.isNotEmpty && pose != 'undefined') {
      return _postureKind('$pose $placement') ?? PrevizPosture.standing;
    }
    return null;
  }

  /// 躺上去的家具必须托得住人：太小就撑到能容下一个人（只在真的有人躺上去时撑）。
  /// 台面尺寸取场景卡给的高度不变，只把横向/纵向撑开 —— 高度是"台子有多高"，那个是原文信息。
  static PrevizProp _fitLyingSurface(PrevizRoom room, PrevizProp prop) {
    const minWidth = 1.1; // 一个人（不含手臂全展）躺下要的横向空间
    const minLength = 2.0;
    if (prop.size.x >= minWidth && prop.size.z >= minLength) return prop;
    final grown = PrevizProp(
      name: prop.name,
      center: prop.center,
      size: V3(math.max(prop.size.x, minWidth), prop.size.y, math.max(prop.size.z, minLength)),
      yawDeg: prop.yawDeg,
      color: prop.color,
    );
    final index = room.props.indexOf(prop);
    if (index >= 0) room.props[index] = grown;
    return grown;
  }

  /// 躺/趴在什么东西上（返回**那件家具**：位置用它、高度用它的顶面）。
  /// 返回 null 表示在地上。
  static PrevizProp? _surfaceProp(String text, List<PrevizProp> props) {
    if (text.trim().isEmpty) return null;
    for (final prop in props) {
      if (text.contains(prop.name)) return prop;
    }
    // 关键词兜底："台面/台上" → 找名字带"台"的家具；"床上" → 带"床"的
    for (final entry in <List<String>>[
      <String>['台面', '台上', '台边', '铁台', '拆解台'],
      <String>['桌面', '桌上', '桌'],
      <String>['床上', '床面', '床'],
    ]) {
      if (!entry.any(text.contains)) continue;
      final keyword = entry.first.substring(0, 1);
      for (final prop in props) {
        if (prop.name.contains(keyword)) return prop;
      }
      return null;
    }
    return null;
  }

  /// 该段的在场角色。
  ///
  /// **以分段自己的 `characters` 字段为准**（那是 A8 逐段给的，是唯一权威）。
  /// 只有该字段为空时，才拿角色表（cast，含 aliases）在**该段原文/摘要/镜头描述里逐字找名字**补一次。
  ///
  /// 两条纪律（都是踩过的坑）：
  ///   · **不做泛称猜想**：曾经写过"文里出现『追兵/安保』就把名字里带『安保』的人全拉进来"，
  ///     结果给一部只有一个角色的片子凭空造出"安保甲/乙/丙"（用户当场拆穿："全程就一个角色，
  ///     哪他妈来的安保"）。泛称不等于某个具名角色，宁缺毋滥。
  ///   · **只闻其声的角色（voiceOnly）一律不进 3D**（观澜是 `voiceOnly: true`，场景里看不到人）。
  static List<String> _castOf(Map<String, dynamic> segment, List<Map<String, dynamic>> cast) {
    bool invisible(String name) {
      for (final person in cast) {
        if ('${person['name'] ?? ''}'.trim() == name) return person['voiceOnly'] == true;
      }
      return false;
    }

    final out = <String>[];
    for (final name in _asStrings(segment['characters'])) {
      final normalized = kAliasToRegistryName[name] ?? name;
      if (invisible(normalized) || out.contains(normalized)) continue;
      out.add(normalized);
    }
    if (out.isNotEmpty) return out;

    // 该段没写在场角色 → 拿原文逐字找（只认名字/别名逐字出现，不做泛称猜想）
    final text = '${segment['storyText'] ?? ''} ${segment['summary'] ?? ''} '
        '${segment['title'] ?? ''} '
        '${_asList(segment['shots']).map((shot) => '${shot['description'] ?? ''}').join(' ')}';
    for (final person in cast) {
      final name = '${person['name'] ?? ''}'.trim();
      if (name.isEmpty || person['voiceOnly'] == true) continue;
      final aliases = _asStrings(person['aliases']);
      if ((text.contains(name) || aliases.any(text.contains)) && !out.contains(name)) {
        out.add(name);
      }
    }
    return out;
  }

  /// 分段里出现、但不在角色表里的称呼 → 角色表正式名。
  ///
  /// 依据用户口径（2026-09-17）："一共两个磨刀人，一个是初始房间里面的（追着主角的那个），
  /// 另外一个是其他地方碰到的"。**这张表待用户确认**（第 12 段"追兵抓脚踝"的主角归属还没定）。
  static const Map<String, String> kAliasToRegistryName = <String, String>{
    '磨刀的男人': '磨刀人甲', // 第 8、10 段，在拆解铺/门口一带（追主角的那个）
    '男人': '磨刀人乙', // 第 12、13 段，在巷子一带（其他地方碰到的）
  };

  static Map<String, dynamic>? _asMap(dynamic value) =>
      value is Map ? value.cast<String, dynamic>() : null;

  static List<Map<String, dynamic>> _asList(dynamic value) => value is List
      ? value.whereType<Map>().map((item) => item.cast<String, dynamic>()).toList()
      : const <Map<String, dynamic>>[];

  /// 字符串数组（分段里的 characters 就是这个形态）
  static List<String> _asStrings(dynamic value) => value is List
      ? value
          .map((item) => '$item'.trim())
          .where((item) => item.isNotEmpty && item != 'null')
          .toList()
      : const <String>[];

  static double _num(dynamic value, double fallback) {
    if (value is num) return value.toDouble();
    return double.tryParse('$value') ?? fallback;
  }
}
