// 预演渲染器：把「方块 + 胶囊」渲染成画面（Flutter 自绘，不用 3D 引擎）。
//
// 做法：所有几何都是凸体（盒子 / 圆柱 + 球）→ 逐面背面剔除后，凸体内部的面片不会互相重叠，
// 剩下的只是「物体之间」的遮挡，用画家算法（按三角形质心深度排序）解决。
// 排序后的顶点按顺序展开到一个 Float32List，**一次 drawVertices 画完**——这是拖视角能跟手的关键
// （每帧只有 1 次 draw call，不做逐物体/逐三角形提交）。
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import 'previz_math.dart';

/// 一块可渲染的几何（世界坐标三角形已展开：每 3 个顶点一个面）
class PrevizSolid {
  PrevizSolid({required this.triangles, required this.color, this.alpha = 1.0});

  final List<V3> triangles;
  final Color color;
  final double alpha;
}

/// 圆柱 + 两端球 = 胶囊（人的四肢、躯干）
void addCapsule(List<V3> out, V3 p0, V3 p1, double r0, double r1, {int sides = 8}) {
  final axis = (p1 - p0);
  final len = axis.length;
  if (len < 1e-6) {
    addSphere(out, p0, math.max(r0, r1), sides: sides);
    return;
  }
  final dir = axis * (1 / len);
  // 与轴向正交的两个基向量
  final helper = dir.y.abs() > 0.9 ? const V3(1, 0, 0) : const V3(0, 1, 0);
  final u = dir.cross(helper).normalized;
  final v = dir.cross(u).normalized;

  for (var i = 0; i < sides; i += 1) {
    final a0 = i / sides * math.pi * 2;
    final a1 = (i + 1) / sides * math.pi * 2;
    final n0 = u * math.cos(a0) + v * math.sin(a0);
    final n1 = u * math.cos(a1) + v * math.sin(a1);
    final q0 = p0 + n0 * r0;
    final q1 = p0 + n1 * r0;
    final q2 = p1 + n1 * r1;
    final q3 = p1 + n0 * r1;
    out..add(q0)..add(q1)..add(q2)..add(q0)..add(q2)..add(q3);
  }
  addSphere(out, p0, r0, sides: sides);
  addSphere(out, p1, r1, sides: sides);
}

void addSphere(List<V3> out, V3 center, double radius, {int sides = 8, int rings = 3}) {
  // 绕序铁律：所有面的三角形必须**逆时针朝外**（与 addBox / addCapsule 一致），
  // 否则背面剔除会把朝外的面剔掉 —— 表现就是"转到某个角度物体缺一块"（实测踩过）。
  for (var r = 0; r < rings; r += 1) {
    final t0 = r / rings * math.pi;
    final t1 = (r + 1) / rings * math.pi;
    for (var s = 0; s < sides; s += 1) {
      final a0 = s / sides * math.pi * 2;
      final a1 = (s + 1) / sides * math.pi * 2;
      final p00 = _spherePoint(center, radius, t0, a0);
      final p01 = _spherePoint(center, radius, t0, a1);
      final p10 = _spherePoint(center, radius, t1, a0);
      final p11 = _spherePoint(center, radius, t1, a1);
      if (r == 0) {
        out..add(p00)..add(p11)..add(p10);
      } else if (r == rings - 1) {
        out..add(p00)..add(p01)..add(p10);
      } else {
        out..add(p00)..add(p11)..add(p10)..add(p00)..add(p01)..add(p11);
      }
    }
  }
}

V3 _spherePoint(V3 c, double r, double theta, double phi) => V3(
      c.x + r * math.sin(theta) * math.cos(phi),
      c.y + r * math.cos(theta),
      c.z + r * math.sin(theta) * math.sin(phi),
    );

/// 细分矩形面：a 为起点，u / v 为两条边向量，按 cellSize 切成小格。
///
/// 为什么要细分：排序用的是**画家算法**（三角形质心深度），一块 4×5 米的地板如果只用一个
/// 大三角形，它的质心在房间中央，跟人物的三角形一比就会排错 —— 表现成"人躺着被地板盖掉半截，
/// 转个角度又好了"（实测踩过）。格子切小，排序误差就降到厘米级。
///
/// 绕序：生成的法线方向 = u × v（调用方靠这个决定面朝哪边）。
void addQuadGrid(
  List<V3> out,
  V3 a,
  V3 u,
  V3 v, {
  double cellSize = 0.6,
  bool Function(V3 center)? skip,
}) {
  final nu = math.max(1, (u.length / cellSize).round());
  final nv = math.max(1, (v.length / cellSize).round());
  for (var i = 0; i < nu; i += 1) {
    for (var j = 0; j < nv; j += 1) {
      final p00 = a + u * (i / nu) + v * (j / nv);
      final p10 = a + u * ((i + 1) / nu) + v * (j / nv);
      final p11 = a + u * ((i + 1) / nu) + v * ((j + 1) / nv);
      final p01 = a + u * (i / nu) + v * ((j + 1) / nv);
      // skip：这一格不要（例如路面已经压在某个场景的房间里了，两块地面同高会打架）
      if (skip != null && skip((p00 + p11) * 0.5)) continue;
      out..add(p00)..add(p10)..add(p11)..add(p00)..add(p11)..add(p01);
    }
  }
}

/// 轴对齐盒（可绕 Y 轴转向）——房间的家具块。
/// cellSize 不为空时每个面再细分（大件家具也要细分，否则同样会被排序吃掉）。
void addBox(List<V3> out, V3 center, V3 size, {double yawDeg = 0, double? cellSize}) {
  final rot = Quat.fromYaw(yawDeg * math.pi / 180).toMatrix();
  final hx = size.x / 2, hy = size.y / 2, hz = size.z / 2;
  final corners = <V3>[];
  for (final sx in <double>[-1, 1]) {
    for (final sy in <double>[-1, 1]) {
      for (final sz in <double>[-1, 1]) {
        final local = V3(hx * sx, hy * sy, hz * sz);
        final rotated = V3(
          rot[0] * local.x + rot[1] * local.y + rot[2] * local.z,
          rot[3] * local.x + rot[4] * local.y + rot[5] * local.z,
          rot[6] * local.x + rot[7] * local.y + rot[8] * local.z,
        );
        corners.add(center + rotated);
      }
    }
  }
  // 索引顺序：0(-,-,-) 1(-,-,+) 2(-,+,-) 3(-,+,+) 4(+,-,-) 5(+,-,+) 6(+,+,-) 7(+,+,+)
  const List<List<int>> quads = <List<int>>[
    <int>[0, 1, 3, 2], // -X
    <int>[4, 6, 7, 5], // +X
    <int>[0, 4, 5, 1], // -Y
    <int>[2, 3, 7, 6], // +Y
    <int>[0, 2, 6, 4], // -Z
    <int>[1, 5, 7, 3], // +Z
  ];
  for (final q in quads) {
    final a = corners[q[0]], b = corners[q[1]], c = corners[q[2]], d = corners[q[3]];
    if (cellSize == null) {
      out..add(a)..add(b)..add(c)..add(a)..add(c)..add(d);
    } else {
      // a→b 当作 u、a→d 当作 v：u × v 正是这个面的外法线（与上面的绕序一致）
      addQuadGrid(out, a, b - a, d - a, cellSize: cellSize);
    }
  }
}

/// 一次渲染的输入：相机 + 所有几何
class PrevizRenderInput {
  PrevizRenderInput({
    required this.camera,
    required this.solids,
    this.lightDirection = const V3(0.42, 0.78, 0.46),
    this.ambient = 0.42,
  });

  final PrevizCamera camera;
  final List<PrevizSolid> solids;
  final V3 lightDirection;
  final double ambient;
}

class PrevizRenderer {
  /// 渲染到 canvas。返回所有图元的屏幕包围盒（给"按内容自适应"用，可能为 null）。
  Rect? render(Canvas canvas, Size size, PrevizRenderInput input) {
    final cam = input.camera;
    cam.aspect = size.width / size.height;

    final screenX = <double>[];
    final screenY = <double>[];
    final colors = <int>[];
    final depths = <double>[];
    final triIndex = <int>[];

    final light = input.lightDirection.normalized;

    for (final solid in input.solids) {
      final tris = solid.triangles;
      for (var t = 0; t + 2 < tris.length; t += 3) {
        final w0 = tris[t], w1 = tris[t + 1], w2 = tris[t + 2];

        // 世界空间法线 → 平面着色（不随相机变化，转动视角时明暗稳定）
        final n = (w1 - w0).cross(w2 - w0);
        if (n.length < 1e-9) continue;
        final intensity = (input.ambient + (1 - input.ambient) * math.max(0.0, n.normalized.dot(light)))
            .clamp(0.0, 1.0);

        // 世界 → 相机空间，再做近平面裁剪
        final v0 = cam.toView(w0), v1 = cam.toView(w1), v2 = cam.toView(w2);
        final clipped = _clipNear(<V3>[v0, v1, v2], -cam.near);
        if (clipped.length < 3) continue;

        // 屏幕空间背面剔除（只对未裁剪的三角形做，裁剪过的自然是朝前的）
        if (clipped.length == 3) {
          final p0 = cam.project(clipped[0], size.width, size.height);
          final p1 = cam.project(clipped[1], size.width, size.height);
          final p2 = cam.project(clipped[2], size.width, size.height);
          final area = (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y);
          if (area >= 0) continue; // 背面（逆时针剔除，与下面的投影顺序一致）
        }

        final r = (solid.color.r * 255).round().clamp(0, 255);
        final g = (solid.color.g * 255).round().clamp(0, 255);
        final b = (solid.color.b * 255).round().clamp(0, 255);
        final alpha = (solid.alpha * 255).round().clamp(0, 255);
        final cr = (r * intensity).round().clamp(0, 255);
        final cg = (g * intensity).round().clamp(0, 255);
        final cb = (b * intensity).round().clamp(0, 255);
        final argb = (alpha << 24) | (cr << 16) | (cg << 8) | cb;

        // 扇形三角化（裁剪后 3 或 4 个顶点）
        for (var k = 1; k + 1 < clipped.length; k += 1) {
          final a = cam.project(clipped[0], size.width, size.height);
          final bb = cam.project(clipped[k], size.width, size.height);
          final c = cam.project(clipped[k + 1], size.width, size.height);
          screenX..add(a.x)..add(bb.x)..add(c.x);
          screenY..add(a.y)..add(bb.y)..add(c.y);
          colors..add(argb)..add(argb)..add(argb);
          depths.add((a.depth + bb.depth + c.depth) / 3);
          triIndex.add(depths.length - 1);
        }
      }
    }

    final count = triIndex.length;
    if (count == 0) return null;

    // 画家算法：远的先画。凸体内部已剔除背面，所以只需在三角形之间排序。
    triIndex.sort((a, b) => depths[b].compareTo(depths[a]));

    final positions = Float32List(count * 6);
    final vertexColors = Int32List(count * 3);
    Rect? bounds;
    for (var i = 0; i < count; i += 1) {
      final idx = triIndex[i];
      for (var v = 0; v < 3; v += 1) {
        final x = screenX[idx * 3 + v];
        final y = screenY[idx * 3 + v];
        positions[(i * 3 + v) * 2] = x;
        positions[(i * 3 + v) * 2 + 1] = y;
        vertexColors[i * 3 + v] = colors[idx * 3 + v];
        final p = Offset(x, y);
        bounds = bounds == null ? Rect.fromPoints(p, p) : bounds.expandToInclude(Rect.fromPoints(p, p));
      }
    }
    final vertices = ui.Vertices.raw(
      ui.VertexMode.triangles,
      positions,
      colors: vertexColors,
    );
    canvas.drawVertices(vertices, BlendMode.srcOver, Paint());
    return bounds;
  }
}

/// 近平面裁剪（Sutherland–Hodgman，单平面）：只保留 z ≤ nearZ 的部分。
/// nearZ 是负值（相机看向 -Z）。返回 0 / 3 / 4 个顶点。
List<V3> _clipNear(List<V3> poly, double nearZ) {
  final out = <V3>[];
  for (var i = 0; i < poly.length; i += 1) {
    final cur = poly[i];
    final next = poly[(i + 1) % poly.length];
    final curIn = cur.z <= nearZ;
    final nextIn = next.z <= nearZ;
    if (curIn) out.add(cur);
    if (curIn != nextIn) {
      final denom = next.z - cur.z;
      if (denom.abs() > 1e-9) {
        final t = (nearZ - cur.z) / denom;
        out.add(cur.lerp(next, t.clamp(0.0, 1.0)));
      }
    }
  }
  return out;
}
