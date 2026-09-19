// 整章装配（ChapterBuilder / WorldPlan / 时间轴走位）的单元测试。
//
// 为什么必须有：这里全是"从 job 的嵌套结构里取值 + 按拓扑摆放 + 按时间定位角色"的代码，
// 取错一个字段、判错一次类型都会静默走偏（实测踩过：分段里的 characters 是字符串数组，
// 被"只认 Map 元素"的解析函数过滤成空，整个装配判定失败，面板只报一句"没有数据"）。
import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_chapter.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_scene.dart';
import 'package:xiaoshuo_client/previz/previz_world.dart';

/// 点到线段的水平距离（贴路断言用）
double _distanceToSegment(V3 point, V3 a, V3 b) {
  final ab = b - a;
  final length2 = ab.x * ab.x + ab.z * ab.z;
  if (length2 < 1e-6) return math.sqrt(math.pow(point.x - a.x, 2) + math.pow(point.z - a.z, 2));
  final t = (((point.x - a.x) * ab.x + (point.z - a.z) * ab.z) / length2).clamp(0.0, 1.0);
  return math.sqrt(math.pow(point.x - (a.x + ab.x * t), 2) + math.pow(point.z - (a.z + ab.z * t), 2));
}

Map<String, dynamic> sampleJob() => <String, dynamic>{
      'sceneMapWorld': <String, dynamic>{
        'region': '测试区',
        'places': <Map<String, dynamic>>[
          <String, dynamic>{'name': 'A铺', 'x': 0.20, 'y': 0.30},
          <String, dynamic>{'name': 'B街', 'x': 0.24, 'y': 0.28},
          <String, dynamic>{'name': 'C巷', 'x': 0.60, 'y': 0.55},
          <String, dynamic>{'name': '下水道', 'x': 0.62, 'y': 0.57},
          <String, dynamic>{'name': '回忆·出租屋', 'x': 0.22, 'y': 0.30},
        ],
        'links': <Map<String, dynamic>>[
          <String, dynamic>{'from': 'A铺', 'to': '回忆·出租屋', 'direction': '西', 'via': '闪回'},
          <String, dynamic>{'from': 'A铺', 'to': 'B街', 'direction': '南', 'via': '液压卷帘门'},
          <String, dynamic>{'from': 'B街', 'to': 'C巷', 'direction': '东', 'via': '沿着墙根走'},
          <String, dynamic>{'from': 'C巷', 'to': '下水道', 'direction': '北', 'via': '掀开铁栅井盖垂直下入'},
        ],
      },
      'sceneLayouts': <String, dynamic>{
        'rooms': <Map<String, dynamic>>[
          <String, dynamic>{
            'name': 'A铺',
            'width': 4.5,
            'depth': 6,
            'height': 3,
            'openings': <Map<String, dynamic>>[],
            'props': <Map<String, dynamic>>[
              <String, dynamic>{'name': '拆解台', 'x': 0, 'z': 1, 'w': 2.4, 'd': 1.1, 'h': 0.9},
            ],
          },
          <String, dynamic>{
            'name': 'B街',
            'width': 8,
            'depth': 15,
            'height': 4,
            'openings': <Map<String, dynamic>>[
              <String, dynamic>{'side': 'west', 'offset': 0, 'width': 2.1, 'height': 2.4},
            ],
            'props': <Map<String, dynamic>>[],
          },
          <String, dynamic>{'name': 'C巷', 'width': 3, 'depth': 8, 'height': 2.5, 'openings': <dynamic>[], 'props': <dynamic>[]},
          <String, dynamic>{'name': '下水道', 'width': 2, 'depth': 20, 'height': 2.2, 'openings': <dynamic>[], 'props': <dynamic>[]},
          <String, dynamic>{'name': '回忆·出租屋', 'width': 5, 'depth': 4, 'height': 2.8, 'openings': <dynamic>[], 'props': <dynamic>[]},
        ],
      },
      'segments': <Map<String, dynamic>>[
        <String, dynamic>{'scene': 'A铺', 'characters': <String>['主角'], 'durationSeconds': 10, 'title': '开场'},
        <String, dynamic>{'scene': '回忆·出租屋', 'characters': <String>['主角'], 'durationSeconds': 8, 'title': '回忆'},
        <String, dynamic>{'scene': 'A铺', 'characters': <String>['主角'], 'durationSeconds': 12, 'title': '回到铺子'},
        <String, dynamic>{'scene': 'B街', 'characters': <String>['主角', '追捕者'], 'durationSeconds': 15, 'title': '追捕'},
        <String, dynamic>{'scene': 'C巷', 'characters': <String>['主角'], 'durationSeconds': 9, 'title': '逃'},
        <String, dynamic>{'scene': '下水道', 'characters': <String>['主角'], 'durationSeconds': 11, 'title': '落下'},
      ],
    };

void main() {
  test('空间类型判定：不是所有场景都是房间', () {
    expect(classifySpaceKind('拆解铺台面'), PrevizSpaceKind.room);
    expect(classifySpaceKind('回忆·出租屋'), PrevizSpaceKind.room);
    expect(classifySpaceKind('拆解铺门口街道'), PrevizSpaceKind.street);
    expect(classifySpaceKind('街边墙根洞口'), PrevizSpaceKind.street);
    expect(classifySpaceKind('拐角墙后'), PrevizSpaceKind.street);
    expect(classifySpaceKind('桥洞下地面'), PrevizSpaceKind.bridge);
    expect(classifySpaceKind('西区下水道管道内'), PrevizSpaceKind.pipe);
  });

  test('时间轴：按分段真实时长累计，段号定位正确', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    expect(chapter.totalSeconds, closeTo(10 + 8 + 12 + 15 + 9 + 11, 0.01));
    expect(chapter.segments.length, 6);
    expect(chapter.segmentIndexAt(0), 0);
    expect(chapter.segmentIndexAt(9.9), 0);
    expect(chapter.segmentIndexAt(11), 1, reason: '10—18s 是回忆段');
    expect(chapter.segmentIndexAt(19), 2);
  });

  test('走位三态：闪回瞬移、落差切镜、其余连续走过去', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    final legs = chapter.schedules['主角']!;
    expect(legs.length, 6, reason: 'A铺(10) 回忆(8) A铺(12) B街(15) C巷(9) 下水道(11)');
    expect(legs[1].kind, RouteLegKind.teleport, reason: '进回忆是眼前闪过，硬切');
    expect(legs[2].kind, RouteLegKind.teleport, reason: '出回忆同样是瞬移');
    expect(legs[3].kind, RouteLegKind.walk, reason: '铺子→街上连续走过去');
    expect(legs[4].kind, RouteLegKind.walk);
    expect(legs[5].kind, RouteLegKind.cut, reason: '下管道有落差 → 切镜（人从上面落下来）');
  });

  test('先有路、场景贴着路长出来：路段首尾相接、场景都有朝路的门、落差在下方', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    final roads = chapter.scene.roads;
    // 一条连续的折线：后一段的起点就是前一段的终点
    expect(roads.length, greaterThanOrEqualTo(2));
    for (var i = 1; i < roads.length; i += 1) {
      expect((roads[i].from - roads[i - 1].to).length, lessThan(0.05), reason: '路段必须首尾相接');
    }
    // 场景贴在路两侧：每个场景都要有门（门朝路面）
    for (final room in chapter.scene.rooms) {
      if (room.kind == PrevizSpaceKind.pipe) continue; // 管道：出口是顶板上的竖井
      if (RegExp(r'回忆|闪回|想象|梦境').hasMatch(room.name)) continue; // 闪回：瞬移，不占路
      expect(room.openings, isNotEmpty, reason: '${room.name} 应该有朝路的门');
    }
    // 落差：管道在下方
    expect(chapter.roomByScene['下水道']!.worldOffset.y, lessThan(-1));
    // 闪回场景不占路：贴在起点背后（路从起点的"出门"走，背后永远扫不到）
    final memory = chapter.roomByScene['回忆·出租屋']!.worldOffset;
    final start = chapter.roomByScene['A铺']!.worldOffset;
    expect((memory - start).length, greaterThan(4), reason: '闪回和起点不该叠在一起');
    for (final road in roads) {
      expect(
        _distanceToSegment(memory, road.from, road.to),
        greaterThan(road.width / 2 + 1),
        reason: '闪回压在路上了，会被走路的人穿过',
      );
    }
  });

  test('按时间摆放角色：位置由剧情时间决定，且瞬移段不演过程', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    final hero = chapter.scene.actors.firstWhere((a) => a.name == '主角');

    // t=5s：还在 A 铺（站位在场景中心偏门口一侧，见 _seatPoint，故容差放到 1.5m）
    chapter.updateActors(5);
    expect((hero.position - chapter.roomByScene['A铺']!.worldOffset).length, lessThan(1.5));

    // t=12s：已经在回忆里的出租屋（瞬移，不演过程）
    chapter.updateActors(12);
    expect(
      (hero.position - chapter.roomByScene['回忆·出租屋']!.worldOffset).length,
      lessThan(1.5),
      reason: '闪回是瞬移，不该在路上',
    );

    // t=25s：还在铺子里（回忆进出都是瞬移，18—30s 是"回到铺子"那一段）
    chapter.updateActors(25);
    expect((hero.position - chapter.roomByScene['A铺']!.worldOffset).length, lessThan(1.5));

    // t=44s：走在去 B 街的路上（该段 30—45s，位置由时间决定而不是积分出来的）
    chapter.updateActors(44);
    final a = chapter.roomByScene['A铺']!.worldOffset;
    final b = chapter.roomByScene['B街']!.worldOffset;
    final travelled = (hero.position - a).length;
    final span = (b - a).length;
    expect(travelled, greaterThan(0.5), reason: '已经在路上');
    expect(travelled, lessThan(span + 0.01), reason: '还没走过头');
    expect((hero.position - b).length, lessThan(span * 0.25), reason: 't=44 应已接近 B 街');

    // t=62s：下管道（该段 54—65s，切镜后人从上方落下来 → Y 高于管道地面）
    chapter.updateActors(62);
    final pipeRoom = chapter.roomByScene['下水道']!;
    expect(hero.position.y, greaterThan(pipeRoom.worldOffset.y + 0.2), reason: '切镜后人还在往下落');
    expect(hero.position.y, lessThan(pipeRoom.worldOffset.y + 4.6), reason: '落差高度是有限的');
  });

  test('走位沿路走：出自己场景的门 → 沿路面 → 进目标场景的门（不再两点直线穿墙）', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    final legs = chapter.schedules['主角']!;
    final walks = legs.where((leg) => leg.kind == RouteLegKind.walk).toList();
    expect(walks, isNotEmpty);
    for (final walk in walks) {
      // 路线一定是"起点 → 起点场景的门 → 路面… → 目标场景的门 → 终点"
      expect(walk.path.length, greaterThanOrEqualTo(4), reason: '沿路走至少要有 门/路面 这两跳');
      expect((walk.path.first - walk.from).length, lessThan(0.01));
      expect((walk.path.last - walk.to).length, lessThan(0.01));
      // 沿路一定不短于直线
      expect(
        walk.pathLength,
        greaterThanOrEqualTo((walk.to - walk.from).length - 0.01),
        reason: '绕路走不可能比直线还短',
      );
      // **不允许穿过第三个房间**：沿途采样（每 0.5m 一个点），落在起点/终点以外的房间里就是穿墙
      final steps = (walk.pathLength / 0.5).ceil().clamp(2, 400);
      for (var s = 1; s < steps; s += 1) {
        final point = walk.pointAt(walk.pathLength * s / steps).point;
        for (final room in chapter.scene.rooms) {
          if (room.name == walk.scene || room.name == walk.fromScene) continue;
          // 只比同一层：管道在脚下 3.4m，二维上跟上层场景重叠不算穿墙
          if ((room.worldOffset.y - point.y).abs() > 2.0) continue;
          expect(
            room.contains(point, margin: -0.3),
            isFalse,
            reason: '${walk.fromScene}→${walk.scene} 的路上穿过了「${room.name}」的墙',
          );
        }
      }
    }
  });

  test('场景压在路线上：场景中心就在路面走廊里（路与场景重叠，不是摆在路一边）', () {
    final chapter = ChapterBuilder.build(job: sampleJob())!;
    expect(chapter.scene.roads, isNotEmpty);
    for (final room in chapter.scene.rooms) {
      // 闪回不进路网、管道在下方 —— 这两种本来就不在路线上
      if (RegExp(r'回忆|闪回|想象|梦境').hasMatch(room.name)) continue;
      if (room.kind == PrevizSpaceKind.pipe) continue;
      var best = double.infinity;
      for (final road in chapter.scene.roads) {
        final d = _distanceToSegment(room.worldOffset, road.from, road.to);
        if (d < best) best = d;
      }
      expect(best, lessThan(1.0), reason: '「${room.name}」的中心不在路线上，路没有从场景中间穿过');
    }
    // 路全是轴向直线：要么直行、要么90度左/右转，不许有斜路（用户口径："全程就一条直线"）
    for (final road in chapter.scene.roads) {
      final dx = (road.to.x - road.from.x).abs();
      final dz = (road.to.z - road.from.z).abs();
      expect(dx < 0.01 || dz < 0.01, isTrue, reason: '路段是斜的：${road.from} → ${road.to}');
    }
  });

  test('数据不齐时返回 null（面板据此给提示），且不抛异常', () {
    expect(ChapterBuilder.build(job: null), isNull);
    expect(ChapterBuilder.build(job: <String, dynamic>{'segments': <dynamic>[]}), isNull);
    expect(
      ChapterBuilder.build(job: <String, dynamic>{
        'sceneMapWorld': <String, dynamic>{'places': <dynamic>[]},
      }),
      isNull,
    );
  });
}
