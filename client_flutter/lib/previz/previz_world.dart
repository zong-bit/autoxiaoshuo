// 世界摆放：**先有路，场景压着路长出来**（用户口径 2026-09-17）。
//
// 之前是反的：先按方位把场景推开，再在场景之间补一段路 —— 结果场景各自为政、朝向乱、
// 路短得像没有（用户："应该是先有路，场景是贴着路长出来的"）。
//
// 现在的顺序：
//   ① 从起点开始，沿剧情顺序铺一条**连续的路**（每段长度 = 该段的实际移动距离）
//   ② **路基本是一条直线**（用户 2026-09-17 再定稿："全程就一条直线，要么左转要么右转，
//      非必要不拐弯"）—— 方向一律取整到东/南/西/北四个轴向；没写方位就沿上一段直行，
//      原文方位词明确写了才 90 度转过去。不搞斜路。
//   ③ 每个场景**压在路线上**（中心就落在路的端点上，路从场景中间穿过去；
//      路两侧的街景块才是"周围环境"，不是把场景摆在路一边）
//   ④ 人物沿路走 —— 移动距离就是路的长度，好算，也不会再出现"场景分离"
//   ⑤ 两种例外不进路网：**闪回场景**（瞬移，眼前闪过）与**管道**（落在上一场景正下方）
//
// 本文件只做摆放与铺路，不出几何（几何在 previz_scene.dart）。
import 'dart:math' as math;

import 'previz_math.dart';
import 'previz_scene.dart';

/// 场景类型判定：**只按场景名**。
/// 不能拿空间描述全文匹配：描述里经常提到别处的"管道/街面/拱"，实测把「拆解铺台面」（室内）
/// 判成街巷、「街边墙根洞口」判成管道、「窄巷破雨棚下」判成桥洞 —— 类型一错，几何、落差、
/// 道路全跟着错（用户看到的"到处是桥、场景越摆越低"就是这个）。
PrevizSpaceKind classifySpaceKind(String name, {String space = ''}) {
  final text = name;
  if (RegExp(r'管道|下水道|涵洞|竖井|下水管').hasMatch(text)) return PrevizSpaceKind.pipe;
  if (RegExp(r'桥洞|桥下|桥底|桥面').hasMatch(text)) return PrevizSpaceKind.bridge;
  if (RegExp(r'街|巷|道|路|墙根|墙后|门口|路口|广场|码头|桥头').hasMatch(text)) {
    return PrevizSpaceKind.street;
  }
  return PrevizSpaceKind.room;
}

/// 方位词 → 单位方向向量（世界 +X 东、+Z 南、-Z 北）
V3? directionVector(String? text) {
  final t = (text ?? '').trim().toLowerCase();
  if (t.isEmpty) return null;
  final east = t.contains('东') || t.contains('east');
  final west = t.contains('西') || t.contains('west');
  final north = t.contains('北') || t.contains('north');
  final south = t.contains('南') || t.contains('south');
  final x = (east ? 1.0 : 0.0) - (west ? 1.0 : 0.0);
  final z = (south ? 1.0 : 0.0) - (north ? 1.0 : 0.0);
  if (x == 0 && z == 0) return null;
  final len = math.sqrt(x * x + z * z);
  return V3(x / len, 0, z / len);
}

/// 方向 → 墙名（north＝-Z，与 PrevizOpening.side 口径一致）
String sideOfDirection(V3 dir) {
  if (dir.z.abs() >= dir.x.abs()) return dir.z < 0 ? 'north' : 'south';
  return dir.x > 0 ? 'east' : 'west';
}

class WorldPlan {
  WorldPlan({required this.rooms, required this.roads, required this.notes, required this.attach});

  final List<PrevizRoom> rooms;
  final List<PrevizRoad> roads;

  /// 摆放说明（路怎么走、场景贴在哪侧、走多远），供面板显示与人工核对
  final List<String> notes;

  /// 每个场景**挂在路网的哪一点**（走位要沿路走，就靠这份对应关系）。
  /// 没有条目的场景（闪回/管道）不进路网 —— 它们是瞬移或垂直切镜。
  final Map<String, RoadAttach> attach;
}

/// 场景与路网的挂接点
class RoadAttach {
  const RoadAttach({
    required this.roadIndex,
    required this.point,
    required this.inDoor,
    required this.outDoor,
  });

  /// 挂在哪条路（0 基）
  final int roadIndex;

  /// 场景中心在路线上的位置（**场景就压在路线上**，不是摆在路一边）
  final V3 point;

  /// 进这个场景要从哪扇门（背对着来路那面墙的中心；世界坐标）
  final V3 inDoor;

  /// 出这个场景走哪扇门（朝着去路那面墙的中心；世界坐标）
  final V3 outDoor;
}

/// 路网：一条连续的折线（场景贴着它两侧长出来）
class RoadPlan {
  RoadPlan({required this.points, required this.width});

  final List<V3> points;
  final double width;
}

WorldPlan buildWorldPlan({
  required Map<String, PrevizRoom> roomByScene,
  required List<Map<String, dynamic>> links,
  required List<Map<String, dynamic>> places,
  required List<String> sceneOrder,

  /// "A→B" → 这一段**实际该走多远**（米）：该段的移动动作速度 × 段时长。
  /// 间距不再拍脑袋（拍小了就会出现"跑得比走还慢"，用户指正过）。
  Map<String, double> legDistances = const <String, double>{},
}) {
  final names = roomByScene.keys.toList();
  if (names.isEmpty) {
    return WorldPlan(
      rooms: const <PrevizRoom>[],
      roads: const <PrevizRoad>[],
      notes: const <String>[],
      attach: const <String, RoadAttach>{},
    );
  }

  final placed = <String, V3>{};
  final yawByName = <String, double>{};
  final userOpenings = <String, List<PrevizOpening>>{};
  final roads = <PrevizRoad>[];
  final notes = <String>[];
  final attach = <String, RoadAttach>{};
  // 闪回贴起点背后时第几个（多个闪回横向错开，不互相叠）
  var memoryCount = 0;
  // 场景挂在路网的哪一点、进/出各走哪扇门（等 rooms 建好、朝向定了再换算成世界坐标）
  final attachPointByName = <String, V3>{};
  final attachRoadByName = <String, int>{};
  final inSideByName = <String, String>{};
  final outSideByName = <String, String>{};

  // ---- 通路的方向与经由（原文写的方位优先）----
  final dirByPair = <String, V3>{};
  final viaByPair = <String, String>{};
  for (final link in links) {
    final a = '${link['from'] ?? ''}'.trim();
    final b = '${link['to'] ?? ''}'.trim();
    if (a.isEmpty || b.isEmpty) continue;
    final via = '${link['via'] ?? ''}'.trim();
    viaByPair['$a→$b'] = via;
    viaByPair['$b→$a'] = via;
    final raw = directionVector('${link['direction'] ?? ''}');
    if (raw == null) continue;
    // 方向一律**取整到四个正交轴向**（东/南/西/北）—— 用户口径："全程一条直线，
    // 要么左转要么右转，非必要不拐弯"，斜路/偏角会让路看着乱、还不连贯。
    final snapped = _snapAxis(raw);
    dirByPair['$a→$b'] = snapped;
    dirByPair['$b→$a'] = V3(-snapped.x, 0, -snapped.z);
  }

  final order = <String>[
    ...sceneOrder.where(roomByScene.containsKey),
    ...names.where((name) => !sceneOrder.contains(name)),
  ];

  // ---- 沿剧情顺序铺路，并把场景贴到路侧 ----
  var cursor = V3.zero;
  String? prev;
  // 上一个**在路网上**的场景：闪回/管道不占路，但它们夹在中间会把"上一站"搅乱——
  // 查通路时要用真正的前一站（否则 '闪回·出租屋→B街' 查不到，方向只能靠画布猜）
  String? prevMaterial;
  var lastDir = const V3(0, 0, 1);
  for (final name in order) {
    final room = roomByScene[name]!;
    final key = prevMaterial == null ? '' : '$prevMaterial→$name';
    final via = viaByPair[key] ?? '';

    if (prev == null) {
      // 起点场景：**场景压在路线的起点上**（不是摆在路一边），路从它的"出门"那面墙穿出去。
      // 出门方向由**第一个在路网上的下一站**决定 —— 闪回不进路网，不能拿它定路的方向
      // （实测：闪回在画布上位于起点北侧，结果出门朝北、路却朝南铺，出门和路对不上，
      // 闪回还被摆在朝南的路上、被走路的人穿过）。方向取正交轴向；都没有就朝南。
      final memoryPattern = RegExp(r'回忆|闪回|想象|梦境');
      final nextOnRoad = order
          .skip(1)
          .firstWhere((n) => !memoryPattern.hasMatch(n), orElse: () => order.length > 1 ? order[1] : '');
      placed[name] = V3.zero;
      yawByName[name] = 0;
      final fallback = _fallbackDirection(name, nextOnRoad, places);
      final firstDir = dirByPair['$name→$nextOnRoad'] ??
          (fallback == null ? const V3(0, 0, 1) : _snapAxis(fallback));
      final outSide = _doorSideFor(name, firstDir, yawByName);
      _ensureDoor(room, outSide, userOpenings);
      outSideByName[name] = outSide;
      attachPointByName[name] = V3.zero; // 本地＝世界（起点在原点）
      attachRoadByName[name] = 0;
      cursor = V3.zero;
      lastDir = firstDir;
      notes.add('起点：$name 的门朝${_dirWord(firstDir)}（路从这里穿出去）');
      prev = name;
      prevMaterial = name;
      continue;
    }

    final isMemory = RegExp(r'回忆|闪回|想象|梦境').hasMatch(name);
    final vertical = _isVerticalLink(via);
    if (isMemory || vertical) {
      // 闪回：瞬移，眼前闪过 —— 不进路网，贴在**起点场景的背后**（firstDir 的反方向那一侧）。
      // 不能贴侧面：侧面会被后续 90 度拐弯的路扫到（实测：路朝南走、闪回恰好贴在起点南边
      // 18m，被去 B 街的路从正中间穿过）。背后那侧路永远走不到 —— 路从起点的"出门"出发。
      // 管道：在上一场景**正下方**（人从井盖落下去）
      if (isMemory) {
        final startRoom = roomByScene[order.first]!;
        final base = placed[order.first] ?? V3.zero;
        final back = V3(-lastDir.x, 0, -lastDir.z); // 轴向，起点场景 yaw=0 ⇒ 本地=世界
        final startHalf = back.x.abs() > 0.5 ? startRoom.width / 2 : startRoom.depth / 2;
        final roomHalf = back.x.abs() > 0.5 ? room.width / 2 : room.depth / 2;
        final side = V3(lastDir.z, 0, -lastDir.x); // 多个闪回沿起点朝向的右侧横向错开
        placed[name] = base + back * (startHalf + roomHalf + 2.0) + side * (memoryCount * 9.0);
        memoryCount += 1;
        yawByName[name] = 0;
        notes.add('$name：闪回（瞬移，不占路，贴在起点 ${_dirWord(back)} 一侧）');
      } else {
        placed[name] = (placed[prev] ?? V3.zero) + V3(0, -3.4, 0);
        yawByName[name] = math.atan2(lastDir.x, lastDir.z) * 180 / math.pi;
        notes.add('$name：在 $prev 的正下方 3.4m（经「$via」垂直下来）');
      }
      prev = name;
      continue;
    }

    // **非必要不拐弯**（用户口径）：通路没写方位就沿上一段方向**直行** —— 一条直线是常态，
    // 只有方位词明确写了（且已取整到轴向）才左转/右转。画布坐标不再当中间路段的兜底，
    // 它会把直线搅出各种斜拐弯。
    final dir = dirByPair[key] ?? lastDir;
    lastDir = dir;
    final distance = math.max(legDistances[key] ?? 12.0, 4.0);
    final roadEnd = cursor + dir * distance;
    const roadHalf = 3.5; // 路面半宽（两侧的街景块是"周边环境"）

    // 场景的朝向：长条空间（街巷/桥洞/管道）的长边**顺着路**，室内房间也顺路摆。
    // 横过来就等于在路边竖了一堵墙，场景中心离路面十几米（用户指正过）。
    final yaw = _yawFor(room, dir, via);
    yawByName[name] = yaw;

    // **场景压在路线上**：中心就落在路的端点上，路从场景中间穿过去 ——
    // 路两边的东西（墙面/店铺）是**周边环境**，不是"把场景摆在路一边"
    // （用户："我说的是周围环境，场景是不是应该和路重叠"）。
    placed[name] = roadEnd;

    // 路：与上一段首尾相接，是一条连续的折线（路面/立面会在场景内部被跳过）
    // 路面比房间地面低 2cm：两者常常贴在一起，同一个高度上画家算法会来回输赢。
    roads.add(PrevizRoad(from: cursor, to: roadEnd, width: roadHalf * 2, baseY: -0.02));
    cursor = roadEnd;

    // 门开在**路穿过的那两面墙**上：进（背对着来路）与出（朝着去路）
    final inSide = _doorSideFor(name, V3(-dir.x, 0, -dir.z), yawByName);
    final outSide = _doorSideFor(name, dir, yawByName);
    _ensureDoor(room, inSide, userOpenings);
    if (outSide != inSide) _ensureDoor(room, outSide, userOpenings);
    inSideByName[name] = inSide;
    outSideByName[name] = outSide;
    attachPointByName[name] = roadEnd;
    attachRoadByName[name] = roads.length - 1;
    notes.add(
      '$prevMaterial → $name：沿${_dirWord(dir)} ${distance.round()}m'
      '（场景压在路线上，门朝${_dirWord(dir)}与${_dirWord(V3(-dir.x, 0, -dir.z))}，经「$via」）',
    );
    prev = name;
    prevMaterial = name;
  }

  final rooms = <PrevizRoom>[
    for (final entry in roomByScene.entries)
      PrevizRoom(
        name: entry.key,
        width: entry.value.width,
        depth: entry.value.depth,
        height: entry.value.height,
        kind: entry.value.kind,
        yawDeg: yawByName[entry.key] ?? 0,
        worldOffset: placed[entry.key] ?? entry.value.worldOffset,
        openings: <PrevizOpening>[
          ...entry.value.openings,
          ...(userOpenings[entry.key] ?? const <PrevizOpening>[]),
        ],
        props: entry.value.props,
      ),
  ];

  // 挂接点换算成世界坐标（此时朝向与位置都定了）：走位沿路走就靠它
  for (final room in rooms) {
    final point = attachPointByName[room.name];
    if (point == null) continue;
    // 起点场景的挂接点是**本地坐标**（那时房间还没建好），其余场景已经是世界坐标
    final worldPoint = room.name == order.first ? room.toWorld(point) : point;
    V3 doorOf(String? side) => side == null ? worldPoint : room.toWorld(_wallCenterLocal(room, side));
    attach[room.name] = RoadAttach(
      roadIndex: attachRoadByName[room.name] ?? 0,
      point: worldPoint,
      inDoor: doorOf(inSideByName[room.name]),
      outDoor: doorOf(outSideByName[room.name]),
    );
  }

  // 重叠体检：两个空间占同一块地 ⇒ 摆放冲突，报出来
  for (var i = 0; i < rooms.length; i += 1) {
    for (var j = i + 1; j < rooms.length; j += 1) {
      final a = rooms[i];
      final b = rooms[j];
      if ((a.worldOffset.y - b.worldOffset.y).abs() > 0.5) continue;
      final dx = (a.worldOffset.x - b.worldOffset.x).abs();
      final dz = (a.worldOffset.z - b.worldOffset.z).abs();
      if (dx < (a.width + b.width) / 2 - 0.2 && dz < (a.depth + b.depth) / 2 - 0.2) {
        notes.add('⚠ 「${a.name}」与「${b.name}」占位重叠（摆放需要复核）');
      }
    }
  }

  if (notes.isEmpty) notes.add('（没有可用的通路信息，全部按剧情顺序沿一条路铺开）');
  return WorldPlan(rooms: rooms, roads: roads, notes: notes, attach: attach);
}

/// 沿路走的一条路线：起点 → **出起点场景的门** → 沿路面走（穿过中间场景）→ **进目标场景的门** → 终点。
///
/// 场景压在路线上（中心就在路线拐点上），所以"出门"就是穿过朝去路那面墙，
/// "进门"就是穿过背对来路那面墙 —— 整条路线都在路面走廊里，不穿墙。
List<V3> roadRoute({
  required V3 from,
  required V3 to,
  required String fromScene,
  required String toScene,
  required List<PrevizRoad> roads,
  required Map<String, RoadAttach> attach,
}) {
  final a = attach[fromScene];
  final b = attach[toScene];
  if (a == null || b == null || roads.isEmpty) return <V3>[from, to];

  // 路网本身是一条连续折线：所有端点摊平，场景中心就是其中一个端点
  final polyline = <V3>[roads.first.from];
  for (final road in roads) {
    polyline.add(road.to);
  }
  int nearestIndex(V3 point) {
    var best = 0;
    var bestDistance = double.infinity;
    for (var i = 0; i < polyline.length; i += 1) {
      final d = (polyline[i] - point).length;
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    }
    return best;
  }

  final startIndex = nearestIndex(a.point);
  final endIndex = nearestIndex(b.point);
  final forward = startIndex <= endIndex;
  final path = <V3>[from, forward ? a.outDoor : a.inDoor];
  if (forward) {
    // 中间场景的中心也压在路上：路过就从它们中间穿过去
    for (var i = startIndex + 1; i < endIndex; i += 1) {
      path.add(polyline[i]);
    }
  } else {
    for (var i = startIndex - 1; i > endIndex; i -= 1) {
      path.add(polyline[i]);
    }
  }
  path..add(forward ? b.inDoor : b.outDoor)..add(to);
  return path;
}

// ---- 内部工具 ----

/// 某面墙中心的**本地坐标**（门就开在这里）
V3 _wallCenterLocal(PrevizRoom room, String side) => switch (side) {
      'north' => V3(0, 0, -room.depth / 2),
      'south' => V3(0, 0, room.depth / 2),
      'east' => V3(room.width / 2, 0, 0),
      _ => V3(-room.width / 2, 0, 0),
    };

bool _isVerticalLink(String via) =>
    RegExp(r'井盖|竖井|井口|跳下|坠落|落下|爬下|下到|下入|垂降').hasMatch(via);

/// 场景朝向：长条空间（街巷/桥洞/管道）的**长边顺着路** —— 街道是顺着走的，
/// 横过来就等于在路边竖了一堵墙，场景中心离路面十几米。
/// 室外房间也照"长边顺路"摆（沿街的建筑本来就是顺着街的）。
/// **返回单位是度**（此前返回弧度却被当度用，街巷等于没转 —— 用户看到的"朝向不对"）。
double _yawFor(PrevizRoom room, V3 dir, String via) {
  final angleDeg = math.atan2(dir.x, dir.z) * 180 / math.pi;
  // 房间的"长边"在本地 Z（depth）还是 X（width）
  final longIsDepth = room.depth >= room.width;
  if (room.kind == PrevizSpaceKind.room) return 0; // 室内：门朝路就行，朝向无所谓
  return longIsDepth ? angleDeg : angleDeg + 90;
}

String _dirWord(V3 dir) {
  if (dir.z.abs() >= dir.x.abs()) return dir.z < 0 ? '北' : '南';
  return dir.x > 0 ? '东' : '西';
}

/// 世界方向 → 某场景的**本地墙名**（房间旋转过就要转回去，否则门会跟着房间转走）
String _doorSideFor(String name, V3 worldDir, Map<String, double> yawByName) {
  final yaw = (yawByName[name] ?? 0) * math.pi / 180;
  return sideOfDirection(_rotateY(worldDir, -yaw));
}

/// 绕 Y 轴旋转一个水平方向
V3 _rotateY(V3 v, double radians) {
  final c = math.cos(radians);
  final s = math.sin(radians);
  return V3(v.x * c - v.z * s, 0, v.x * s + v.z * c);
}

/// 方向**取整到四个正交轴向**（东/南/西/北）——"全程一条直线，要么左转要么右转"的前提。
V3 _snapAxis(V3 dir) {
  if (dir.x.abs() >= dir.z.abs()) return V3(dir.x.sign, 0, 0);
  return V3(0, 0, dir.z.sign);
}

/// 画布方位兜底：**只在起点场景没有方位词时**给个初始方向（中间路段一律直行，不用它）。
V3? _fallbackDirection(String from, String to, List<Map<String, dynamic>> places) {
  Map<String, dynamic>? pick(String name) {
    for (final place in places) {
      if ('${place['name'] ?? ''}'.trim() == name) return place;
    }
    return null;
  }

  final a = pick(from);
  final b = pick(to);
  if (a == null || b == null) return null;
  final dx = _num(b['x'], 0.5) - _num(a['x'], 0.5);
  final dz = _num(b['y'], 0.5) - _num(a['y'], 0.5);
  if (dx.abs() < 1e-6 && dz.abs() < 1e-6) return null;
  final len = math.sqrt(dx * dx + dz * dz);
  return V3(dx / len, 0, dz / len);
}

/// 该侧没有门就补一扇（门对路的前提）
void _ensureDoor(PrevizRoom room, String side, Map<String, List<PrevizOpening>> out) {
  final existing = room.openings.any((opening) => opening.side == side);
  final added = (out[room.name] ?? const <PrevizOpening>[]).any((opening) => opening.side == side);
  if (existing || added) return;
  out.putIfAbsent(room.name, () => <PrevizOpening>[]).add(
        PrevizOpening(side: side, offset: 0, width: 1.8, height: 2.2),
      );
}

double _num(dynamic value, double fallback) {
  if (value is num) return value.toDouble();
  return double.tryParse('$value') ?? fallback;
}
