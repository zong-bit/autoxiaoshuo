// 临时体检：把世界布局与走位的数字全部摊开（场景到路的距离、走位有没有沿路、直线走位穿过哪些房间）。
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_chapter.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_scene.dart';

double distToSegment(V3 p, V3 a, V3 b) {
  final ab = b - a;
  final len2 = ab.x * ab.x + ab.z * ab.z;
  if (len2 < 1e-6) return math.sqrt(math.pow(p.x - a.x, 2) + math.pow(p.z - a.z, 2));
  var t = ((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / len2;
  t = t.clamp(0.0, 1.0);
  final q = V3(a.x + ab.x * t, a.y, a.z + ab.z * t);
  return math.sqrt(math.pow(p.x - q.x, 2) + math.pow(p.z - q.z, 2));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('布局与走位体检', () async {
    final job = jsonDecode(File(r'E:\autoxiaoshuo\data\jobs\33c142e0\job.json').readAsStringSync())
        as Map<String, dynamic>;
    final lib = await PoseLibrary.load();
    final chapter = ChapterBuilder.build(job: job, lib: lib)!;

    // ignore: avoid_print
    print('=== 道路（世界坐标，单位米）===');
    for (var i = 0; i < chapter.scene.roads.length; i += 1) {
      final r = chapter.scene.roads[i];
      final len = (r.to - r.from).length;
      // ignore: avoid_print
      print('路 ${i + 1}: ${r.from} → ${r.to}  长 ${len.toStringAsFixed(1)}m 宽 ${r.width.toStringAsFixed(1)}');
    }

    // ignore: avoid_print
    print('\n=== 场景（类型 / 尺寸 / 朝向 / 中心离路中心线的距离：≈0 才是"压在路线上"）===');
    for (final room in chapter.scene.rooms) {
      // 场景压在路线上：场景中心就落在路线折线上（用户口径："场景是不是应该和路重叠"）
      var best = double.infinity;
      for (final r in chapter.scene.roads) {
        final d = distToSegment(room.worldOffset, r.from, r.to);
        if (d < best) best = d;
      }
      // ignore: avoid_print
      print('${room.name.padRight(14)} ${room.kind.toString().split(".").last.padRight(7)}'
          ' ${room.width.toStringAsFixed(1)}×${room.depth.toStringAsFixed(1)}'
          ' 朝向${room.yawDeg.toStringAsFixed(0)}°'
          ' 位置(${room.worldOffset.x.toStringAsFixed(1)}, ${room.worldOffset.z.toStringAsFixed(1)})'
          ' 中心离路线 ${chapter.scene.roads.isEmpty ? "无路" : "${best.toStringAsFixed(2)}m"}'
          ' 门=${room.openings.map((o) => o.side).join("/")}');
    }

    // 路全是轴向直线（要么直行要么90度转弯）—— 斜路当场点名
    final skewed = chapter.scene.roads
        .where((r) => (r.to.x - r.from.x).abs() > 0.01 && (r.to.z - r.from.z).abs() > 0.01)
        .length;
    // ignore: avoid_print
    print('\n斜的路段数：$skewed（应为 0）');

    // ignore: avoid_print
    print('\n=== 走位（只查**走路**那一程：采样点落在起点/终点以外的房间净空里就是穿墙）===');
    var crossings = 0;
    for (final entry in chapter.schedules.entries) {
      for (var i = 0; i < entry.value.length; i += 1) {
        final leg = entry.value[i];
        final straight = (leg.to - leg.from).length;
        final crossed = <String>{};
        if (leg.kind == RouteLegKind.walk) {
          final steps = math.max(2, (leg.pathLength / 0.5).ceil());
          for (var s = 1; s < steps; s += 1) {
            final p = leg.pointAt(leg.pathLength * s / steps).point;
            for (final room in chapter.scene.rooms) {
              if (room.name == leg.scene || room.name == leg.fromScene) continue;
              if (room.kind != PrevizSpaceKind.room) continue;
              if (room.contains(p, margin: -0.3)) crossed.add(room.name);
            }
          }
        }
        if (crossed.isNotEmpty) crossings += 1;
        // ignore: avoid_print
        print('${entry.key.padRight(6)} 第${i + 1}程 ${leg.kind.toString().split(".").last.padRight(8)}'
            ' ${leg.fromScene}→${leg.scene} ${leg.startSec.toStringAsFixed(0)}-${leg.endSec.toStringAsFixed(0)}s'
            ' 路线 ${leg.pathLength.toStringAsFixed(1)}m（直线 ${straight.toStringAsFixed(1)}m）'
            '${crossed.isEmpty ? "" : "  ★穿过：${crossed.join("、")}"}');
      }
    }
    // ignore: avoid_print
    print('\n穿墙的程数：$crossings');
  }, timeout: const Timeout(Duration(minutes: 5)));
}
