// 开源道具底模（Quaternius CC0 素材包）的渲染：按道具名挑一个网格，缩放到场景卡给的真实尺寸。
//
// 数据来自 github.com/trebeljahr/quaternius-showcase（CC0 授权），由 scripts/build-props.mjs
// 提取成 assets/models/props.json（三角形 + 基色，坐标量化到毫米）。
// 为什么自己提取：渲染管线是自绘的（不引 3D 引擎），只需要"三角形 + 基色 + 原始包围盒"，
// 从 glb 里直接取比引一个 glTF 运行时小两个数量级。
//
// **匹配不到就退回 previz_props.dart 的部件拼装低模** —— 场景卡里的道具名是自由的
// （井盖 / 雨棚 / 铁栅…），不可能样样都有素材。有素材的用素材，没有的照旧拼，这条底线要守住。
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;

import 'previz_math.dart';
import 'previz_painter.dart';

/// 一份材质（同一材质的三角形合并在一起，基色相同）
class PropMeshPart {
  PropMeshPart({required this.color, required this.positions, required this.indices});

  final Color color;

  /// 模型局部坐标（毫米整数；底面 y=0、水平居中）
  final Int32List positions;
  final Uint16List indices;
}

class PropMesh {
  PropMesh({required this.name, required this.size, required this.parts});

  final String name;

  /// 原始包围盒（米）—— 客户端据此把它缩放到场景卡给的真实尺寸
  final V3 size;
  final List<PropMeshPart> parts;

  int get triangleCount => parts.fold(0, (sum, part) => sum + part.indices.length ~/ 3);

  /// 摆到房间里：返回**房间局部坐标**的三角形（与 buildPropSolids 同一份契约）。
  ///
  /// 缩放规则（三条都踩过坑）：
  ///   ① **高度精确**：台面是拿来站/躺的，高度差一截人就悬在半空（实测：拆解台被缩成 0.34m 高，
  ///      人按场景卡给的 0.8m 躺上去，看着像浮在桌面上）；
  ///   ② **横向等比**：宁可小一点也不把圆桌压成椭圆；
  ///   ③ **长轴对齐**：模型的长边对到场景卡的长边（不然一张长桌会被挤成方桌），差 90° 就自动转过来。
  List<PrevizSolid> build({required V3 center, required V3 targetSize, double yawDeg = 0}) {
    final swap = (size.x > size.z) != (targetSize.x > targetSize.z);
    final footprintX = swap ? size.z : size.x;
    final footprintZ = swap ? size.x : size.z;
    final targetX = swap ? targetSize.z : targetSize.x;
    final targetZ = swap ? targetSize.x : targetSize.z;
    final horizontal = math.min(targetX / math.max(footprintX, 1e-3), targetZ / math.max(footprintZ, 1e-3));
    final vertical = targetSize.y / math.max(size.y, 1e-3);

    // 底面贴地：props 传进来的 center 是"高度中心"
    final base = V3(center.x, center.y - targetSize.y / 2, center.z);
    final yaw = (yawDeg + (swap ? 90 : 0)) * math.pi / 180;
    final cosY = math.cos(yaw);
    final sinY = math.sin(yaw);
    final out = <PrevizSolid>[];
    for (final part in parts) {
      final tris = <V3>[];
      for (var i = 0; i + 2 < part.indices.length; i += 3) {
        for (var k = 0; k < 3; k += 1) {
          final v = part.indices[i + k] * 3;
          final lx = part.positions[v] * 0.001 * horizontal;
          final ly = part.positions[v + 1] * 0.001 * vertical;
          final lz = part.positions[v + 2] * 0.001 * horizontal;
          tris.add(V3(
            base.x + lx * cosY + lz * sinY,
            base.y + ly,
            base.z - lx * sinY + lz * cosY,
          ));
        }
      }
      out.add(PrevizSolid(triangles: tris, color: part.color));
    }
    return out;
  }
}

/// 素材库：道具名 → 网格（匹配不到返回 null，调用方退回部件拼装低模）
class PropMeshLibrary {
  PropMeshLibrary(this.models);

  final Map<String, PropMesh> models;

  static PropMeshLibrary? _cached;

  static Future<PropMeshLibrary?> load() async {
    if (_cached != null) return _cached;
    try {
      final raw = await rootBundle.loadString('assets/models/props.json');
      final map = jsonDecode(raw) as Map<String, dynamic>;
      final models = <String, PropMesh>{};
      map.forEach((key, value) {
        final item = value as Map<String, dynamic>;
        final size = item['size'] as List;
        final parts = <PropMeshPart>[];
        for (final rawPart in item['parts'] as List) {
          final part = rawPart as Map<String, dynamic>;
          final rawPositions = part['positions'] as List;
          final positions = Int32List(rawPositions.length);
          for (var i = 0; i < rawPositions.length; i += 1) {
            positions[i] = (rawPositions[i] as num).toInt();
          }
          final rawIndices = part['indices'] as List;
          final indices = Uint16List(rawIndices.length);
          for (var i = 0; i < rawIndices.length; i += 1) {
            indices[i] = (rawIndices[i] as num).toInt();
          }
          final rgb = (part['color'] as List).map((v) => (v as num).toInt()).toList();
          parts.add(PropMeshPart(
            color: Color.fromARGB(255, rgb[0], rgb[1], rgb[2]),
            positions: positions,
            indices: indices,
          ));
        }
        models[key] = PropMesh(
          name: key,
          size: V3(
            (size[0] as num).toDouble(),
            (size[1] as num).toDouble(),
            (size[2] as num).toDouble(),
          ),
          parts: parts,
        );
      });
      _cached = PropMeshLibrary(models);
      return _cached;
    } catch (_) {
      return null; // 没有素材就全体退回部件拼装低模，不阻断
    }
  }

  int get count => models.length;

  /// 按道具名挑素材。场景卡里的名字是自由的，所以这里按**关键词 + 尺寸**判形态。
  PropMesh? match(String name, V3 size) {
    final key = _keyOf(name, size);
    return key == null ? null : models[key];
  }

  String? _keyOf(String name, V3 size) {
    // 横向铺开＝又长又扁（长桌/长货架）。只按"x 比 z 大"判的话，一个 1.2m 宽的高货架
    // 也会被判成长货架（尺寸比例才是形态，名字只给类别）。
    final wide = size.x >= 1.8 && size.x >= size.z * 1.6;
    final tall = size.y >= 1.2;
    final longSide = math.max(size.x, size.z);

    // —— 先判容易和别的词打架的：垃圾桶别被"桶"抢走、书架别被"架"抢走 ——
    if (RegExp(r'垃圾|废物|废料|纸篓|袋|篓').hasMatch(name)) {
      if (name.contains('绿')) return 'Trashcan_Green';
      return size.y >= 1.0 ? 'Trashcan_Large' : 'Trashcan_Cylindric';
    }
    if (RegExp(r'书架|书柜').hasMatch(name)) return wide ? 'Shelf_Large' : 'Bookshelf';
    if (RegExp(r'货架|铁架|零件架|托盘架|棚架|置物|架子|架').hasMatch(name)) {
      return wide ? 'Shelf_Large' : (tall ? 'Shelf_Tall' : 'Shelf_1');
    }

    if (RegExp(r'床').hasMatch(name)) {
      return RegExp(r'高低|上下|双层').hasMatch(name) ? 'Bed_Bunk' : 'Bed_Single';
    }
    if (RegExp(r'床头柜|边几|角几').hasMatch(name)) return 'NightStand_1';
    if (RegExp(r'冰箱|冰柜').hasMatch(name)) return 'Kitchen_Fridge';
    if (RegExp(r'水槽|水池|洗碗|洗菜|洗涤').hasMatch(name)) return 'Sink';
    if (RegExp(r'马桶|便池|蹲坑').hasMatch(name)) return 'Toilet';
    if (RegExp(r'柜|抽屉|橱').hasMatch(name)) return 'Drawer_1';

    if (RegExp(r'椅|轮椅|座位|靠椅').hasMatch(name)) return 'Chair_1';
    if (RegExp(r'凳|板凳|马扎|墩子').hasMatch(name)) return 'Stool';
    if (RegExp(r'长凳|条凳|条椅|长椅').hasMatch(name)) return 'Bench';

    if (RegExp(r'台|桌|案').hasMatch(name)) {
      if (RegExp(r'长|方|条|会议|操作').hasMatch(name)) return 'Table_Big';
      return longSide >= 1.4 ? 'Table_RoundLarge' : 'Table_RoundSmall';
    }

    if (RegExp(r'双开|卷帘|铁门|大门|闸门').hasMatch(name) || size.x >= 1.6) {
      if (RegExp(r'门|卷帘|闸').hasMatch(name)) return 'Door_Double';
    }
    if (RegExp(r'门|卷帘|闸|门板').hasMatch(name)) return 'Door_1';
    if (RegExp(r'窗|玻璃').hasMatch(name)) return 'Window_Large1';
    if (RegExp(r'柱|墩|立柱|桥墩|杆柱').hasMatch(name)) return 'Column_SquareSmall';

    if (RegExp(r'铁丝|围栏|栅栏|栏杆|隔离|隔断|护栏').hasMatch(name)) {
      return longSide >= 2.0 ? 'Fence_Rail' : 'Fence_Metal';
    }
    if (RegExp(r'油桶|铁桶|汽油桶|储油').hasMatch(name)) return 'Barrel';
    if (RegExp(r'木箱|货箱|板条箱|周转箱|箱子|木条箱').hasMatch(name)) return 'Crate';
    if (RegExp(r'货堆|垛|料堆|堆').hasMatch(name)) return 'Crate_Stack';
    if (RegExp(r'梯|爬梯|扶梯').hasMatch(name)) return 'Ladder';
    if (RegExp(r'台阶|阶梯|踏步|楼梯').hasMatch(name)) return 'Stairs';
    if (RegExp(r'管道|水管|管线|涵管|管子').hasMatch(name)) return 'Pipe';
    if (RegExp(r'石块|石头|岩石|碎石|大石').hasMatch(name)) return 'Rock_1';

    if (RegExp(r'地毯|地垫|草席|垫子').hasMatch(name)) return 'Carpet_1';
    if (RegExp(r'路灯|街灯|灯杆|电线杆').hasMatch(name)) return 'Streetlight_Single';
    if (RegExp(r'吊灯|顶灯|灯泡|日光灯|灯管|照明').hasMatch(name)) return 'Light_Ceiling';
    if (RegExp(r'原木|木料|圆木|枕木|木头|木柴').hasMatch(name)) return 'WoodLog';

    return null; // 井盖 / 雨棚 / 铁丝网以外的杂项 → 调用方退回部件拼装
  }
}
