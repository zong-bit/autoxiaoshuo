// 俯视小地图：自由漫游时的"我在哪、朝哪看"。
//
// 画在视口角落：房间轮廓、家具、人物（带朝向）、相机位置与视锥。
// 世界 +X 向右、+Z 向下，就是最直白的俯视图，不旋转（转视角时地图不动，人才不会晕）。
import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'previz_math.dart';
import 'previz_scene.dart';

/// 小地图画布尺寸（正方形）与四周留白
const double minimapSize = 200;
const double minimapPadding = 14;

/// 世界坐标 → 小地图屏幕坐标的映射（等比、居中）
class _MinimapProjection {
  _MinimapProjection({
    required this.minX,
    required this.minZ,
    required this.scale,
    required this.origin,
  });

  final double minX;
  final double minZ;
  final double scale;
  final Offset origin;

  Offset call(double x, double z) => Offset(
        origin.dx + (x - minX) * scale,
        origin.dy + (z - minZ) * scale,
      );

  Offset of(V3 p) => call(p.x, p.z);
}

/// 把整张地图（所有房间 + 人物 + 相机）画进右下角的小方块。
void drawMinimap({
  required Canvas canvas,
  required Size viewport,
  required PrevizScene scene,
  required PrevizCamera camera,
  double size = minimapSize,
}) {
  // ---- 世界包围盒（房间四角 + 家具 + 人物 + 相机）----
  var minX = double.infinity, minZ = double.infinity;
  var maxX = -double.infinity, maxZ = -double.infinity;
  void eat(V3 p) {
    minX = math.min(minX, p.x);
    maxX = math.max(maxX, p.x);
    minZ = math.min(minZ, p.z);
    maxZ = math.max(maxZ, p.z);
  }

  for (final room in scene.rooms) {
    for (final sx in <double>[-1, 1]) {
      for (final sz in <double>[-1, 1]) {
        eat(room.toWorld(V3(room.width / 2 * sx, 0, room.depth / 2 * sz)));
      }
    }
    for (final prop in room.props) {
      eat(prop.center + V3(prop.size.x / 2, 0, prop.size.z / 2));
      eat(prop.center - V3(prop.size.x / 2, 0, prop.size.z / 2));
    }
  }
  for (final actor in scene.actors) {
    eat(actor.position);
  }
  eat(camera.eye);
  if (minX > maxX) return;

  final worldW = math.max(1.0, maxX - minX);
  final worldH = math.max(1.0, maxZ - minZ);
  final inner = size - 20; // 框内留白
  final scale = math.min(inner / worldW, inner / worldH);
  final origin = Offset(
    viewport.width - size + 10 + (inner - worldW * scale) / 2,
    viewport.height - size + 10 + (inner - worldH * scale) / 2,
  );
  final projection = _MinimapProjection(minX: minX, minZ: minZ, scale: scale, origin: origin);

  // ---- 底板 ----
  final frame = Rect.fromLTWH(viewport.width - size - minimapPadding, viewport.height - size - minimapPadding, size, size);
  canvas.drawRRect(
    RRect.fromRectAndRadius(frame, const Radius.circular(8)),
    Paint()..color = const Color(0xCC0E1216),
  );
  canvas.drawRRect(
    RRect.fromRectAndRadius(frame, const Radius.circular(8)),
    Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1
      ..color = const Color(0x55FFFFFF),
  );
  canvas.save();
  canvas.clipRRect(RRect.fromRectAndRadius(frame, const Radius.circular(8)));

  // ---- 房间与家具 ----
  for (final room in scene.rooms) {
    final corners = <Offset>[
      projection.of(room.toWorld(V3(-room.width / 2, 0, -room.depth / 2))),
      projection.of(room.toWorld(V3(room.width / 2, 0, -room.depth / 2))),
      projection.of(room.toWorld(V3(room.width / 2, 0, room.depth / 2))),
      projection.of(room.toWorld(V3(-room.width / 2, 0, room.depth / 2))),
    ];
    final path = Path()..addPolygon(corners, true);
    canvas.drawPath(path, Paint()..color = const Color(0x334FC3F7));
    canvas.drawPath(
      path,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.2
        ..color = const Color(0xAA7FD4F5),
    );

    for (final prop in room.props) {
      final half = prop.size.x / 2;
      final halfD = prop.size.z / 2;
      final pts = <Offset>[
        projection.of(room.toWorld(V3(prop.center.x - half, 0, prop.center.z - halfD))),
        projection.of(room.toWorld(V3(prop.center.x + half, 0, prop.center.z - halfD))),
        projection.of(room.toWorld(V3(prop.center.x + half, 0, prop.center.z + halfD))),
        projection.of(room.toWorld(V3(prop.center.x - half, 0, prop.center.z + halfD))),
      ];
      canvas.drawPath(
        Path()..addPolygon(pts, true),
        Paint()..color = const Color(0x99A98A63),
      );
    }
  }

  // ---- 人物：点 + 朝向短线（朝向朝哪看一目了然）----
  for (final actor in scene.actors) {
    final p = projection.of(actor.position);
    final yaw = actor.yawDeg * math.pi / 180;
    final dir = Offset(math.sin(yaw), math.cos(yaw));
    final color = Color(actor.color);
    canvas.drawLine(p, p + dir * 9, Paint()..color = color..strokeWidth = 2);
    canvas.drawCircle(p, 4, Paint()..color = color);
    canvas.drawCircle(
      p,
      4,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1
        ..color = const Color(0xCC000000),
    );
  }

  // ---- 相机：位置 + 视锥（看的是哪个方向）----
  final camPoint = projection.of(camera.eye);
  final yaw = math.atan2(camera.forward.x, camera.forward.z);
  final halfFov = camera.fovDeg * math.pi / 360;
  final reach = 60.0; // 屏幕上 60px 长的视锥
  final left = Offset(math.sin(yaw - halfFov), math.cos(yaw - halfFov)) * reach;
  final right = Offset(math.sin(yaw + halfFov), math.cos(yaw + halfFov)) * reach;
  final cone = Path()
    ..moveTo(camPoint.dx, camPoint.dy)
    ..lineTo(camPoint.dx + left.dx, camPoint.dy + left.dy)
    ..lineTo(camPoint.dx + right.dx, camPoint.dy + right.dy)
    ..close();
  canvas.drawPath(cone, Paint()..color = const Color(0x44FFD54F));
  canvas.drawCircle(camPoint, 3.5, Paint()..color = const Color(0xFFFFD54F));

  canvas.restore();

  // ---- 说明文字 ----
  final label = TextPainter(
    text: const TextSpan(
      text: '小地图（俯视）',
      style: TextStyle(fontSize: 10, color: Color(0x88FFFFFF)),
    ),
    textDirection: TextDirection.ltr,
  )..layout();
  label.paint(canvas, Offset(frame.left + 8, frame.top + 5));
}
