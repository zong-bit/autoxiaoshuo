// 预演场景：房间（墙 + 门洞 + 家具块）与里面的人。
//
// 数据分层（2026-09-17 定稿的顺序）：地图（方位）→ 房间小地图（摆家具、摆人）→ 3D 换算。
// 这个文件只管最后一步的几何生成：把「一个房间的平面布局」变成一堆盒子。
// 门洞不做布尔运算，而是把一面墙切成「左段 + 右段 + 门楣」几块盒子拼出来。
import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'previz_math.dart';
import 'previz_painter.dart';
import 'previz_props.dart';
import 'previz_prop_mesh.dart';
import 'previz_rig.dart';
import 'previz_skin.dart';

/// 墙上的洞（门/窗）：沿墙长度方向的位置与尺寸
class PrevizOpening {
  const PrevizOpening({
    required this.side,
    required this.offset,
    required this.width,
    this.height = 2.1,
    this.sill = 0,
  });

  /// 'north' | 'south' | 'east' | 'west'
  final String side;

  /// 沿墙方向、以墙中心为原点的偏移（米，正方向＝东/北）
  final double offset;
  final double width;
  final double height;

  /// 窗台高度（门为 0）
  final double sill;
}

/// 空间类型：**不是所有场景都是"四面墙的房间"**（用户 2026-09-17 指正：
/// 巷子、桥洞、下水道都不该套房间）。
///   room   室内：地面 + 四面墙（含门洞）+ 天花板
///   street 街巷：地面 + 两侧沿街立面 + 两端开口，没有天花板
///   bridge 桥洞：街巷之上压着桥体（桥面 + 桥墩），桥面沿走向延伸出去
///   pipe   管道：封闭管腔（地面 + 两墙 + 顶），位于地面之下，端部有竖井
enum PrevizSpaceKind { room, street, bridge, pipe }

/// 家具/道具：一个方块（够用就行——预演关心的是"这块地占住了"，不是长什么样）
class PrevizProp {
  const PrevizProp({
    required this.name,
    required this.center,
    required this.size,
    this.yawDeg = 0,
    this.color,
  });

  final String name;
  final V3 center;
  final V3 size;
  final double yawDeg;
  final Color? color;
}

class PrevizRoom {
  PrevizRoom({
    required this.name,
    required this.width,
    required this.depth,
    this.height = 2.8,
    this.yawDeg = 0,
    this.worldOffset = V3.zero,
    this.kind = PrevizSpaceKind.room,
    List<PrevizOpening>? openings,
    List<PrevizProp>? props,
  })  : openings = openings ?? const <PrevizOpening>[],
        props = props ?? const <PrevizProp>[];

  final String name;

  /// 空间类型（决定几何形态：房间/街巷/桥洞/管道）
  final PrevizSpaceKind kind;

  /// 房间净尺寸：width＝东西向（X），depth＝南北向（Z），height＝层高
  final double width;
  final double depth;
  final double height;

  /// 房间在世界里的朝向与位置（多房间摆到一张大地图时用）
  final double yawDeg;
  final V3 worldOffset;

  final List<PrevizOpening> openings;
  final List<PrevizProp> props;

  /// 房间地面中心的世界坐标（房间自身坐标系的原点在地面中心）
  M4 get worldTransform => M4.translate(worldOffset) *
      M4.fromRotationTranslation(Quat.fromYaw(yawDeg * math.pi / 180).toMatrix(), V3.zero);

  /// 世界坐标 → 房间局部坐标（只含绕 Y 的朝向与平移，够用）
  V3 toLocal(V3 world) {
    final d = world - worldOffset;
    final t = -yawDeg * math.pi / 180;
    final c = math.cos(t);
    final s = math.sin(t);
    return V3(d.x * c - d.z * s, d.y, d.x * s + d.z * c);
  }

  V3 toWorld(V3 local) {
    final t = yawDeg * math.pi / 180;
    final c = math.cos(t);
    final s = math.sin(t);
    return V3(
          local.x * c + local.z * s,
          local.y,
          -local.x * s + local.z * c,
        ) +
        worldOffset;
  }

  bool contains(V3 world, {double margin = 0}) =>
      (toLocal(world).x).abs() <= width / 2 + margin &&
      (toLocal(world).z).abs() <= depth / 2 + margin;

  /// 把相机位置收进房间内侧（相机不穿墙时用）。
  /// 用户口径：有些镜头（角色出门）相机就该穿墙，有些镜头（拍屋内）绝不能穿 ——
  /// 由镜头自己决定，程序只负责在"不许穿墙"时把机位按住。
  V3 clampInside(V3 world, {double margin = 0.35, double floorY = 0.2}) {
    final local = toLocal(world);
    final clamped = V3(
      local.x.clamp(-(width / 2 - margin), width / 2 - margin),
      local.y.clamp(floorY, height - 0.25),
      local.z.clamp(-(depth / 2 - margin), depth / 2 - margin),
    );
    return toWorld(clamped);
  }

  /// 某个世界点是否落在某件家具里（家具按它自己的朝向算包围盒）
  bool pointInsideProp(PrevizProp prop, V3 world, {double margin = 0.05}) {
    final d = world - prop.center;
    final t = -prop.yawDeg * math.pi / 180;
    final c = math.cos(t);
    final s = math.sin(t);
    final lx = d.x * c - d.z * s;
    final lz = d.x * s + d.z * c;
    return lx.abs() <= prop.size.x / 2 + margin && lz.abs() <= prop.size.z / 2 + margin;
  }

  /// 生成房间的墙体与地板（世界坐标三角形）。
  ///
  /// 墙和地板都是**朝房间内的细分单面**（不给厚度）：
  ///  1) 大面必须切小格，否则画家算法会把它们排在人物前面，人就"缺半截"；
  ///  2) 单面朝内 —— 相机在屋里时看到的是内墙；相机穿墙到屋外时墙自动"看不见"，方便看进去。
  List<PrevizSolid> solids({
    Color floorColor = const Color(0xFF3A3F46),
    Color wallColor = const Color(0xFF6E7681),
    PropMeshLibrary? propMeshes,
    double floorLift = 0,
  }) {
    final out = <PrevizSolid>[];

    // 地板：u=(0,0,depth) × v=(width,0,0) ⇒ 法线 +Y（朝上）。
    // floorLift 是给"两块地面同高"用的：相邻场景的地面常常叠在一起，同高时画家算法来回输赢，
    // 表现成地上一片交替的菱形花纹（每个房间抬 2mm 就够，肉眼看不出来）。
    final floor = <V3>[];
    addQuadGrid(floor, V3(-width / 2, floorLift, -depth / 2), V3(0, 0, depth), V3(width, 0, 0));
    out.add(PrevizSolid(triangles: _toWorld(floor), color: floorColor));

    // 墙与顶按空间类型出：室内四面封闭；街巷只留两侧沿街立面（两端开口、不封顶）；
    // 管道封闭但端部留竖井口；桥洞在街巷之上再压桥体。
    switch (kind) {
      case PrevizSpaceKind.room:
        for (final side in <String>['north', 'south', 'east', 'west']) {
          _emitWall(out, side, wallColor);
        }
        _emitCeiling(out, wallColor);
      case PrevizSpaceKind.street:
        _emitWall(out, 'east', wallColor);
        _emitWall(out, 'west', wallColor);
        _emitFacadeBands(out);
      case PrevizSpaceKind.bridge:
        _emitWall(out, 'east', wallColor);
        _emitWall(out, 'west', wallColor);
        _emitBridgeDeck(out);
        _emitBridgePiers(out);
      case PrevizSpaceKind.pipe:
        _emitWall(out, 'east', wallColor);
        _emitWall(out, 'west', wallColor);
        // 端部留竖井口：人是从上面掉下来的（用户口径："跳到下水道里，切镜看到人物从上面落下来"）
        _emitCeiling(out, wallColor, skipLocalZFrom: depth / 2 - shaftLength);
    }

    for (final prop in props) {
      // 有开源底模就用底模（Quaternius CC0 素材，见 previz_prop_mesh.dart）；
      // 匹配不到才退回部件拼装 —— 场景卡里的道具名是自由的，不可能样样都有素材。
      final mesh = propMeshes?.match(prop.name, prop.size);
      if (mesh != null) {
        final built = mesh.build(center: prop.center, targetSize: prop.size, yawDeg: prop.yawDeg);
        for (final part in built) {
          out.add(PrevizSolid(triangles: _toWorld(part.triangles), color: prop.color ?? part.color));
        }
        continue;
      }
      // 低模：按名字长成**有结构的物件**（台面＋四条腿 / 柜体＋层板 / 门框＋门板 / 桥墩＋基座…），
      // 而不是一块方块 —— 预演要让人一眼认出"那是拆解台、那是铁架"（见 previz_props.dart）
      final parts = buildPropSolids(
        name: prop.name,
        center: prop.center,
        size: prop.size,
        yawDeg: prop.yawDeg,
        color: prop.color,
      );
      for (final part in parts) {
        out.add(PrevizSolid(triangles: _toWorld(part.triangles), color: part.color));
      }
    }
    return out;
  }

  /// 竖井长度：管道靠"从上方落下来"那端留出的开口
  static const double shaftLength = 2.4;

  void _emitWall(List<PrevizSolid> out, String side, Color color) {
    final tris = <V3>[];
    _addWall(tris, side);
    if (tris.isNotEmpty) out.add(PrevizSolid(triangles: _toWorld(tris), color: color));
  }

  /// 天花板（朝下）。skipLocalZFrom 不为空时，本地 Z 从该值到 +depth/2 不封顶（竖井口）
  void _emitCeiling(List<PrevizSolid> out, Color color, {double? skipLocalZFrom}) {
    final zStart = skipLocalZFrom ?? -depth / 2;
    final span = depth / 2 - zStart;
    if (span <= 1e-3) return;
    final tris = <V3>[];
    addQuadGrid(tris, V3(-width / 2, height, zStart), V3(width, 0, 0), V3(0, 0, span));
    out.add(PrevizSolid(triangles: _toWorld(tris), color: color));
  }

  /// 沿街立面分层：底层（店铺）深、上层（住宅）浅 —— 让"两侧是建筑"一眼看出来
  void _emitFacadeBands(List<PrevizSolid> out) {
    const shopHeight = 3.2;
    for (final sign in <double>[-1, 1]) {
      final x = sign * (width / 2 - 0.05);
      for (final band in <List<double>>[
        <double>[0, shopHeight],
        <double>[shopHeight, height],
      ]) {
        final rise = band[1] - band[0];
        if (rise <= 1e-3) continue;
        final tris = <V3>[];
        final origin = V3(x, band[0], -depth / 2);
        final uVec = V3(0, rise, 0);
        final vVec = V3(0, 0, depth);
        // 朝内：东侧用 (v,u)、西侧用 (u,v)（与 _addWall 的朝向口径一致）
        if (sign > 0) {
          addQuadGrid(tris, origin, vVec, uVec);
        } else {
          addQuadGrid(tris, origin, uVec, vVec);
        }
        out.add(PrevizSolid(
          triangles: _toWorld(tris),
          color: band[0] == 0 ? const Color(0xFF5A5147) : const Color(0xFF6E7681),
        ));
      }
    }
  }

  /// 桥面：比通道宽、沿走向延伸出去（"上面应该有桥，而且要有走向"——用户原话）
  void _emitBridgeDeck(List<PrevizSolid> out) {
    final tris = <V3>[];
    addBox(tris, V3(0, height + 0.35, 0), V3(width + 9, 0.7, depth + 14), cellSize: 1.2);
    out.add(PrevizSolid(triangles: _toWorld(tris), color: const Color(0xFF6B6259)));
  }

  void _emitBridgePiers(List<PrevizSolid> out) {
    final tris = <V3>[];
    for (final sx in <double>[-1, 1]) {
      for (final sz in <double>[-1, 1]) {
        addBox(
          tris,
          V3(sx * (width / 2 + 2.2), (height + 0.7) / 2, sz * (depth / 4 + 1.2)),
          V3(1.6, height + 0.7, 1.6),
          cellSize: 0.8,
        );
      }
    }
    out.add(PrevizSolid(triangles: _toWorld(tris), color: const Color(0xFF565049)));
  }

  List<V3> _toWorld(List<V3> local) {
    final m = worldTransform;
    return local.map(m.transformPoint).toList();
  }

  /// 一面墙（含门洞切分）：把该墙上的洞按位置切开，剩下的部分才砌墙。
  /// 每段都按（u × v = 朝房间内）的方向生成，保证背面剔除剔掉的是墙背面。
  void _addWall(List<V3> out, String side) {
    final horizontal = side == 'north' || side == 'south';
    final length = horizontal ? width : depth;
    final half = length / 2;

    // 该墙上的洞（沿墙方向排序）
    final holes = openings.where((o) => o.side == side).toList()
      ..sort((a, b) => a.offset.compareTo(b.offset));

    // 沿墙方向的分段：洞之间是实墙，洞口上方是门楣
    var cursor = -half;
    final spans = <List<double>>[]; // [start, end, bottom, top]
    for (final hole in holes) {
      final start = (hole.offset - hole.width / 2).clamp(-half, half);
      final end = (hole.offset + hole.width / 2).clamp(-half, half);
      if (start > cursor) spans.add(<double>[cursor, start, 0, height]);
      if (hole.sill > 0) spans.add(<double>[start, end, 0, hole.sill]); // 窗台下的一段
      if (hole.height < height) spans.add(<double>[start, end, hole.height, height]); // 门楣
      cursor = math.max(cursor, end);
    }
    if (cursor < half) spans.add(<double>[cursor, half, 0, height]);

    for (final span in spans) {
      final segLen = span[1] - span[0];
      final segHeight = span[3] - span[2];
      if (segLen <= 1e-4 || segHeight <= 1e-4) continue;
      switch (side) {
        case 'north': // 朝 +Z
          addQuadGrid(out, V3(span[0], span[2], -depth / 2), V3(segLen, 0, 0), V3(0, segHeight, 0));
          break;
        case 'south': // 朝 -Z
          addQuadGrid(out, V3(span[0], span[2], depth / 2), V3(0, segHeight, 0), V3(segLen, 0, 0));
          break;
        case 'east': // 朝 -X
          addQuadGrid(out, V3(width / 2, span[2], span[0]), V3(0, 0, segLen), V3(0, segHeight, 0));
          break;
        default: // west 朝 +X
          addQuadGrid(out, V3(-width / 2, span[2], span[0]), V3(0, segHeight, 0), V3(0, 0, segLen));
      }
    }
  }
}

/// 整个预演现场：若干空间 + 若干道路 + 若干人
class PrevizScene {
  PrevizScene({required this.rooms, required this.actors, List<PrevizRoad>? roads})
      : roads = roads ?? const <PrevizRoad>[];

  final List<PrevizRoom> rooms;

  /// 场景之间的道路（地面 + 两侧沿街立面）——用户口径：**要有看得见的道路连接**
  final List<PrevizRoad> roads;
  final List<PrevizActor> actors;

  List<PrevizSolid> solids() {
    final out = <PrevizSolid>[];
    for (var i = 0; i < rooms.length; i += 1) {
      out.addAll(rooms[i].solids(propMeshes: _propMeshes, floorLift: i * 0.002));
    }
    for (final road in roads) {
      out.addAll(road.solids(avoid: rooms, propMeshes: _propMeshes));
    }
    for (final actor in actors) {
      if (actor.hidden) continue; // 不在场时段彻底不画
      // 没有动作库就画不出人（胶囊和网格都靠它摆姿势）—— 直接跳过而不是崩掉
      if (_lib == null) continue;
      // 有人形底模就用它（开源 Mixamo Xbot 网格，用同一套动作库驱动）；躺/趴也走网格 ——
      // 体位由 actorBodyTransform 统一处理，两种底模不该长得不一样（用户口径）。
      if (_charMesh != null && _lib != null) {
        final tris = _charMesh!.skin(
          lib: _lib!,
          // 躺姿用定格的自然姿态（手在身侧）而不是静置 T 姿，也不套动画（套上会"躺着抽动"）
          action: actor.posture == PrevizPosture.standing ? actor.action : kLiePose,
          clock: actor.posture == PrevizPosture.standing ? actor.clock : 0,
          root: actor.position,
          yawDeg: actor.yawDeg,
          heightMeters: actor.heightMeters,
          surfaceY: actor.surfaceY,
          posture: actor.posture,
        );
        if (tris.isNotEmpty) {
          out.add(PrevizSolid(triangles: tris, color: _partColor(actor.color, 'torso')));
          continue;
        }
      }
      for (final seg in actor.segments(_lib!)) {
        final tris = <V3>[];
        addCapsule(tris, seg.p0, seg.p1, seg.r0, seg.r1);
        out.add(PrevizSolid(triangles: tris, color: _partColor(actor.color, seg.tag)));
      }
    }
    return out;
  }

  PoseLibrary? _lib;
  CharacterMesh? _charMesh;
  PropMeshLibrary? _propMeshes;

  /// 渲染前必须先拿到动作库（加载一次，全局缓存）
  void attachLibrary(PoseLibrary lib) => _lib = lib;

  /// 挂上人形底模网格（有就用它画人，没有就退回胶囊人）
  void attachCharacterMesh(CharacterMesh mesh) => _charMesh = mesh;

  /// 挂上开源道具素材库（有就用底模画家具，没有就退回部件拼装低模）
  void attachPropMeshes(PropMeshLibrary lib) => _propMeshes = lib;

  Color _partColor(int base, String tag) {
    final color = Color(base);
    return switch (tag) {
      'head' => color,
      'torso' => Color.lerp(color, const Color(0xFF1B1F24), 0.25)!,
      'leg' => Color.lerp(color, const Color(0xFF1B1F24), 0.45)!,
      'foot' => Color.lerp(color, const Color(0xFF1B1F24), 0.6)!,
      _ => Color.lerp(color, const Color(0xFF1B1F24), 0.1)!,
    };
  }

  /// 走位体检：路点落在家具里 ⇒ 走位必然穿模。
  /// 穿模不靠寻路解决（用户口径：别把问题搞复杂），而是把路点摆对 —— 这里只负责把它点出来。
  List<String> routeIssues() {
    final issues = <String>[];
    for (final actor in actors) {
      for (var i = 0; i < actor.route.length; i += 1) {
        for (final room in rooms) {
          for (final prop in room.props) {
            if (room.pointInsideProp(prop, actor.route[i].point)) {
              issues.add('${actor.name} 第 ${i + 1} 个路点落在「${prop.name}」里');
            }
          }
        }
      }
    }
    return issues;
  }

  /// 点落在哪个**封闭空间**（室内/管道）里；开放空间（街巷/桥洞）返回 null。
  /// 相机约束与镜头机位都用这一份判据，别各写一遍。
  PrevizRoom? enclosedRoomAt(V3 point, {double margin = 0.8}) {
    for (final room in rooms) {
      if (room.kind != PrevizSpaceKind.room && room.kind != PrevizSpaceKind.pipe) continue;
      if (room.contains(point, margin: margin)) return room;
    }
    return null;
  }

  /// 相机不穿墙：把机位收进「目标点所在封闭空间」的内侧。
  /// **只在目标点确实落在某个封闭空间（室内/管道）里时才收** —— 否则相机被按到不相干的
  /// 房间里，画面就只剩那间屋子的墙（用户反馈："前面就有一层遮挡"）。
  /// 街巷、桥洞、道路都是开放空间，不做限制。
  void keepCameraInside(PrevizCamera camera) {
    final hit = enclosedRoomAt(camera.target);
    if (hit == null) return;
    camera.eye = hit.clampInside(camera.eye);
  }

  /// 全部几何的包围盒（用来把相机自适应到内容上）
  ({V3 center, double radius}) bounds() {
    var minX = double.infinity, minY = double.infinity, minZ = double.infinity;
    var maxX = -double.infinity, maxY = -double.infinity, maxZ = -double.infinity;
    void eat(V3 p) {
      minX = math.min(minX, p.x); maxX = math.max(maxX, p.x);
      minY = math.min(minY, p.y); maxY = math.max(maxY, p.y);
      minZ = math.min(minZ, p.z); maxZ = math.max(maxZ, p.z);
    }

    for (var i = 0; i < rooms.length; i += 1) {
      for (final solid in rooms[i].solids(propMeshes: _propMeshes, floorLift: i * 0.002)) {
        for (final p in solid.triangles) {
          eat(p);
        }
      }
    }
    for (final road in roads) {
      eat(road.from);
      eat(road.to);
    }
    for (final actor in actors) {
      eat(actor.position);
    }
    if (minX > maxX) return (center: V3.zero, radius: 5);
    final center = V3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
    final radius = math.max(
      1.0,
      math.sqrt(math.pow(maxX - center.x, 2) + math.pow(maxZ - center.z, 2)) + 1.0,
    );
    return (center: center, radius: radius);
  }
}

/// 场景之间的道路：地面 + 两侧街景块（沿路的房子 + 路灯/杂物点缀）。
///
/// 用户口径（2026-09-17）："周围街道建筑展示个大概就可以了""现在你就纯是一堵墙，
/// 而且还不连贯""要是有那种墙壁的模型直接用上也行" —— 所以两侧不再是两整片 9m 高的墙，
/// 而是沿路排列的**房子块**（高度/配色确定性变化、块间留缝，像街边的房子），
/// 场景压在路线上、落在场景里的那截不出房子；有开源底模（路灯/垃圾桶/木箱/油桶）
/// 就直接用上做点缀。地面只在**有道路的地方**生成，不做一整块无限大的平面。
class PrevizRoad {
  const PrevizRoad({
    required this.from,
    required this.to,
    this.width = 7,
    this.baseY = 0,
  });

  /// 两端（场景中心的地面点，世界坐标）
  final V3 from;
  final V3 to;
  final double width;
  final double baseY;

  /// [avoid] 里的空间不再铺路面：场景就压在路线上，
  /// 两块地面同高时（网格相位还不同）画面上会出一片来回输赢的菱形格子。
  List<PrevizSolid> solids({
    List<PrevizRoom> avoid = const <PrevizRoom>[],
    PropMeshLibrary? propMeshes,
  }) {
    final span = to - from;
    final length = span.length;
    if (length < 0.4) return const <PrevizSolid>[];
    final dir = V3(span.x / length, 0, span.z / length);
    final perp = V3(-dir.z, 0, dir.x);
    final out = <PrevizSolid>[];
    // 路都是轴向直线（世界层取整过），盒子可以直接按轴对齐摆
    final alongX = dir.x.abs() >= dir.z.abs();

    bool insideAnyRoom(V3 point, {double margin = 0.4}) {
      for (final room in avoid) {
        if (room.kind == PrevizSpaceKind.pipe) continue;
        if (room.contains(point, margin: margin)) return true;
      }
      return false;
    }

    // 路面：u=perp*w × v=dir*len ⇒ 法线 +Y
    final floor = <V3>[];
    addQuadGrid(
      floor,
      from + perp * (-width / 2) + V3(0, baseY, 0),
      perp * width,
      dir * length,
      skip: (cell) => insideAnyRoom(cell, margin: 0.1),
    );
    out.add(PrevizSolid(triangles: floor, color: const Color(0xFF44494F)));

    // ---- 两侧街景：沿路排房子块（周围环境，展示个大概） ----
    const blockLen = 5.0;
    const gap = 1.0;
    const blockDepth = 2.8;
    const step = blockLen + gap;
    for (final sign in <double>[1, -1]) {
      final edgeOffset = width / 2 + blockDepth / 2 + 0.35; // 块中心离路中线
      for (var t = gap / 2; t + blockLen <= length - 0.5; t += step) {
        final base = from + dir * t + perp * (sign * edgeOffset) + V3(0, baseY, 0);
        final mid = base + dir * (blockLen / 2);
        final end = base + dir * blockLen;
        // 场景占的那截不出房子：块的两端与中心任一落进场景就整块跳过
        if (insideAnyRoom(base, margin: 0.6) ||
            insideAnyRoom(mid, margin: 0.6) ||
            insideAnyRoom(end, margin: 0.6)) {
          continue;
        }
        // 高度/配色按位置做确定性变化（同一份数据每次渲染都一样）
        final seed = ((mid.x * 13.0 + mid.z * 7.0).round().abs()) & 0x7fffffff;
        final height = 3.2 + (seed % 5) * 0.9; // 3.2 ~ 6.8m
        final wall = switch (seed % 3) {
          0 => const Color(0xFF5A5147),
          1 => const Color(0xFF4E5560),
          _ => const Color(0xFF635B50),
        };
        final tris = <V3>[];
        addBox(
          tris,
          V3(mid.x, baseY + height / 2, mid.z),
          V3(
            alongX ? blockLen : blockDepth,
            height,
            alongX ? blockDepth : blockLen,
          ),
          cellSize: 1.6,
        );
        out.add(PrevizSolid(triangles: tris, color: wall));
      }
    }

    // ---- 点缀：路灯 + 杂物（有开源底模就用底模）----
    if (propMeshes != null) {
      // 路灯：每 ~16m 一盏、两侧交替，立在路缘（认路的参照物）
      const lampStep = 16.0;
      var lampIndex = 0;
      for (var t = 7.0; t < length - 2.0; t += lampStep) {
        final side = lampIndex.isEven ? 1.0 : -1.0;
        lampIndex += 1;
        final p = from + dir * t + perp * (side * (width / 2 - 0.6)) + V3(0, baseY, 0);
        if (insideAnyRoom(p)) continue;
        final lamp = propMeshes.match('路灯', const V3(0.5, 4.5, 0.5));
        if (lamp == null) continue;
        out.addAll(lamp.build(
          center: V3(p.x, baseY + lamp.size.y / 2, p.z),
          targetSize: lamp.size,
        ));
      }
      // 杂物：垃圾桶/木箱/油桶沿路点缀（确定性撒点，宁少勿密）
      const junkNames = <String>['垃圾桶', '木箱', '油桶'];
      const junkSizes = <String, V3>{
        '垃圾桶': V3(0.7, 1.0, 0.7),
        '木箱': V3(0.9, 0.8, 0.9),
        '油桶': V3(0.6, 0.95, 0.6),
      };
      for (var t = 4.0; t < length - 3.0; t += 9.0) {
        final seed = ((from.x * 3.0 + from.z * 11.0 + t * 17.0).round().abs()) & 0x7fffffff;
        if (seed % 3 != 0) continue; // 三分之一的间隔才放一件
        final name = junkNames[seed % junkNames.length];
        final mesh = propMeshes.match(name, junkSizes[name]!);
        if (mesh == null) continue;
        final side = seed % 2 == 0 ? 1.0 : -1.0;
        final p = from + dir * t + perp * (side * (width / 2 + 0.9)) + V3(0, baseY, 0);
        if (insideAnyRoom(p)) continue;
        out.addAll(mesh.build(
          center: V3(p.x, baseY + junkSizes[name]!.y / 2, p.z),
          targetSize: junkSizes[name]!,
        ));
      }
    }
    return out;
  }
}
