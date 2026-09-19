// 道具低模：把"一块方块"升级成**有结构的物件**（台面＋四条腿、柜体＋层板、门框＋门板…）。
//
// 为什么：预演里除了"这块地占住了"，还要让人一眼认出"那是拆解台、那是铁架、那是轮椅"——
// 可辨识度直接决定预演有没有用（用户口径："铁丝网这些是不是应该换个更直观的模型"）。
//
// 关于外部素材：原计划接 CC0 素材库（Kenney / Poly Pizza 的 glTF 底模），但那些站点的下载都是
// **交互式**的（官网是 JS 按钮、itch 要登录、Poly Pizza 要 API key、Sketchfab 要 OAuth），
// 直连拿不到文件。所以先按"部件拼装"生成低模 —— 好处是给定尺寸就能长出来、零体积、
// 零授权问题，而且能被场景卡里的真实尺寸直接驱动。将来拿到素材，替换本文件即可。
import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'previz_math.dart';
import 'previz_painter.dart';

/// 物件形态（按道具名判定 —— 场景卡里的名字就够用：拆解台 / 金属零件架 / 铁栅井盖 …）
enum PropShape { table, chair, cabinet, shelf, bin, frame, pier, cover, canopy, box, generic }

PropShape propShapeOf(String name) {
  if (RegExp(r'井盖|盖板|井口').hasMatch(name)) return PropShape.cover;
  if (RegExp(r'雨棚|棚|遮阳|雨布').hasMatch(name)) return PropShape.canopy;
  if (RegExp(r'桥墩|立柱|柱子|墩').hasMatch(name)) return PropShape.pier;
  if (RegExp(r'门|卷帘|闸').hasMatch(name)) return PropShape.frame;
  if (RegExp(r'椅|轮椅|凳|座位').hasMatch(name)) return PropShape.chair;
  if (RegExp(r'柜|书架|文件柜').hasMatch(name)) return PropShape.cabinet;
  if (RegExp(r'架|货架|零件架|托盘架|铁架|棚架').hasMatch(name)) return PropShape.shelf;
  if (RegExp(r'垃圾|袋|堆|桶|箱').hasMatch(name)) return PropShape.bin;
  if (RegExp(r'台|桌|案').hasMatch(name)) return PropShape.table;
  if (RegExp(r'块|料|零件|石').hasMatch(name)) return PropShape.box;
  return PropShape.generic;
}

/// 生成一件道具的三角形（**房间局部坐标**，调用方再用房间变换转到世界）
List<PrevizSolid> buildPropSolids({
  required String name,
  required V3 center,
  required V3 size,
  double yawDeg = 0,
  Color? color,
}) {
  final shape = propShapeOf(name);
  final base = color ?? _palette(shape);
  final dark = Color.lerp(base, const Color(0xFF14181C), 0.42)!;
  final mid = Color.lerp(base, const Color(0xFF14181C), 0.2)!;

  final parts = <PrevizSolid>[];
  void part(V3 offset, V3 partSize, {Color? partColor, double cell = 0.45}) {
    if (partSize.x <= 0.005 || partSize.y <= 0.005 || partSize.z <= 0.005) return;
    final tris = <V3>[];
    addBox(tris, center + offset, partSize, yawDeg: yawDeg, cellSize: cell);
    parts.add(PrevizSolid(triangles: tris, color: partColor ?? base));
  }

  // 底面在 center.y - size.y/2（props 传进来的 center 已经是"高度中心"，见 chapter）
  final halfY = size.y / 2;
  final thin = math.max(0.05, math.min(size.x, size.z) * 0.08);
  final legT = math.max(0.05, math.min(size.x, size.z) * 0.1);

  switch (shape) {
    case PropShape.table:
      final topH = math.max(0.06, size.y * 0.12);
      final legH = size.y - topH;
      part(V3(0, halfY - topH / 2, 0), V3(size.x, topH, size.z));
      for (final sx in <double>[-1, 1]) {
        for (final sz in <double>[-1, 1]) {
          part(
            V3(sx * (size.x / 2 - legT), -halfY + legH / 2, sz * (size.z / 2 - legT)),
            V3(legT, legH, legT),
            partColor: dark,
          );
        }
      }
    case PropShape.chair:
      final seatY = halfY - size.y * 0.12;
      final seatH = math.max(0.05, size.y * 0.1);
      part(V3(0, seatY, 0), V3(size.x, seatH, size.z)); // 座面
      part(V3(0, halfY - size.y * 0.05, -size.z / 2 + 0.05), V3(size.x * 0.92, size.y * 0.42, 0.07),
          partColor: mid); // 靠背
      final legH = seatY - seatH / 2 + halfY;
      for (final sx in <double>[-1, 1]) {
        for (final sz in <double>[-1, 1]) {
          part(
            V3(sx * (size.x / 2 - legT), -halfY + legH / 2, sz * (size.z / 2 - legT)),
            V3(legT * 0.8, legH, legT * 0.8),
            partColor: dark,
          );
        }
      }
    case PropShape.cabinet:
      part(V3.zero, size);
      final shelfCount = size.y > 1.2 ? 3 : 2;
      for (var i = 1; i < shelfCount; i += 1) {
        final y = -halfY + size.y * i / shelfCount;
        part(V3(0, y, size.z / 2 + 0.01), V3(size.x * 0.96, 0.03, 0.02), partColor: dark, cell: 0.3);
      }
      part(V3(0, 0, size.z / 2 + 0.015), V3(0.05, size.y * 0.5, 0.02), partColor: dark, cell: 0.3); // 门缝
    case PropShape.shelf:
      final postT = math.max(0.05, legT * 0.9);
      for (final sx in <double>[-1, 1]) {
        for (final sz in <double>[-1, 1]) {
          part(V3(sx * (size.x / 2 - postT), 0, sz * (size.z / 2 - postT)), V3(postT, size.y, postT),
              partColor: dark);
        }
      }
      final levels = size.y > 1.6 ? 3 : 2;
      for (var i = 0; i <= levels; i += 1) {
        part(V3(0, -halfY + size.y * i / levels + 0.03, 0), V3(size.x * 0.98, 0.05, size.z * 0.98),
            partColor: mid);
      }
    case PropShape.bin:
      part(V3(0, -size.y * 0.08, 0), V3(size.x * 0.94, size.y * 0.84, size.z * 0.94));
      part(V3(0, halfY - size.y * 0.05, 0), V3(size.x, size.y * 0.12, size.z), partColor: dark); // 盖
    case PropShape.frame:
      final postW = math.max(0.06, size.x * 0.1);
      part(V3(-size.x / 2 + postW / 2, 0, 0), V3(postW, size.y, size.z), partColor: dark);
      part(V3(size.x / 2 - postW / 2, 0, 0), V3(postW, size.y, size.z), partColor: dark);
      part(V3(0, halfY - postW / 2, 0), V3(size.x, postW, size.z), partColor: dark);
      part(V3(0, -halfY + size.y * 0.4, 0), V3(size.x * 0.78, size.y * 0.8, thin), partColor: mid);
    case PropShape.pier:
      part(V3(0, -halfY + size.y * 0.05, 0), V3(size.x * 1.25, size.y * 0.1, size.z * 1.25),
          partColor: dark); // 基座
      part(V3(0, 0, 0), V3(size.x, size.y * 0.8, size.z));
      part(V3(0, halfY - size.y * 0.05, 0), V3(size.x * 1.2, size.y * 0.1, size.z * 1.2),
          partColor: dark); // 柱头
    case PropShape.cover:
      part(V3(0, -halfY + size.y * 0.4, 0), V3(size.x * 0.92, size.y * 0.8, size.z * 0.92),
          partColor: mid);
      part(V3(0, halfY - size.y * 0.15, 0), V3(size.x, size.y * 0.3, size.z), partColor: dark);
    case PropShape.canopy:
      final slope = size.y * 0.25;
      part(V3(0, halfY - slope / 2, 0), V3(size.x, math.max(0.05, size.y * 0.1), size.z),
          partColor: mid); // 棚面
      for (final sx in <double>[-1, 1]) {
        for (final sz in <double>[-1, 1]) {
          part(
            V3(sx * (size.x / 2 - legT), -halfY + (size.y - slope) / 2, sz * (size.z / 2 - legT)),
            V3(legT * 0.7, size.y - slope, legT * 0.7),
            partColor: dark,
          );
        }
      }
    case PropShape.box:
    case PropShape.generic:
      part(V3.zero, size);
  }
  return parts;
}

Color _palette(PropShape shape) => switch (shape) {
      PropShape.table => const Color(0xFF8A7A63),
      PropShape.chair => const Color(0xFF7E7166),
      PropShape.cabinet => const Color(0xFF6F6A62),
      PropShape.shelf => const Color(0xFF5C6167),
      PropShape.bin => const Color(0xFF4F5A50),
      PropShape.frame => const Color(0xFF6B6259),
      PropShape.pier => const Color(0xFF565049),
      PropShape.cover => const Color(0xFF4A4F55),
      PropShape.canopy => const Color(0xFF6E5F52),
      _ => const Color(0xFF5A5F66),
    };
