// 开源底模（道具网格 + 人形网格）的加载与匹配测试。
//
// 为什么必须有：这两份素材是"从外部搬进来的"，接错一步是**静默**的 ——
// 道具匹配不上就悄悄退回方块（看不出来）；人形骨骼名对不上就永远是一具静止 T 姿
// （实测踩过：动作库是 Rigify 的 DEF 骨、网格是 Mixamo 骨，名字对不上，
//  `lib.indexOf` 全部落空 → 网格根本没有被动作驱动）。所以这里把两件事都锁死。
import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_prop_mesh.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_skin.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('道具底模', () {
    test('素材库加载：模型数量与关键形态都在', () async {
      final lib = await PropMeshLibrary.load();
      expect(lib, isNotNull, reason: 'assets/models/props.json 必须能被读到');
      expect(lib!.count, greaterThan(20));
      for (final key in <String>['Table_RoundLarge', 'Chair_1', 'Shelf_Tall', 'Fence_Metal', 'Bed_Single']) {
        expect(lib.models.containsKey(key), isTrue, reason: '缺 $key');
      }
    });

    test('按道具名匹配：认识的认出来，不认识的返回 null（退回部件拼装）', () async {
      final lib = (await PropMeshLibrary.load())!;
      expect(lib.match('拆解台', V3(2.4, 0.9, 1.1))?.name, isNotNull);
      expect(lib.match('金属零件架', V3(1.2, 2.0, 0.6))?.name, 'Shelf_Tall');
      expect(lib.match('木椅', V3(0.5, 0.9, 0.5))?.name, 'Chair_1');
      expect(lib.match('铁丝网围栏', V3(0.7, 1.2, 0.2))?.name, 'Fence_Metal');
      expect(lib.match('长货架', V3(2.6, 1.8, 0.6))?.name, 'Shelf_Large');
      expect(lib.match('垃圾桶', V3(0.6, 1.2, 0.6))?.name, 'Trashcan_Large');
      // 场景卡里会出现、但素材里没有对应形态的 → 必须返回 null（调用方退回部件拼装）
      expect(lib.match('铁栅井盖', V3(0.8, 0.1, 0.8)), isNull);
      expect(lib.match('破雨棚', V3(2.4, 2.2, 1.6)), isNull);
    });

    test('摆进房间：等比缩放不超出包围盒、底面贴着给定平面', () async {
      final lib = (await PropMeshLibrary.load())!;
      final mesh = lib.match('木桌', V3(1.6, 0.8, 1.0))!;
      const center = V3(2, 0.4, -3); // props 的 center 是"高度中心"
      final target = V3(1.6, 0.8, 1.0);
      final solids = mesh.build(center: center, targetSize: target, yawDeg: 0);
      expect(solids, isNotEmpty);
      var minX = double.infinity, maxX = -double.infinity;
      var minY = double.infinity, maxY = -double.infinity;
      var minZ = double.infinity, maxZ = -double.infinity;
      for (final solid in solids) {
        for (final p in solid.triangles) {
          minX = p.x < minX ? p.x : minX;
          maxX = p.x > maxX ? p.x : maxX;
          minY = p.y < minY ? p.y : minY;
          maxY = p.y > maxY ? p.y : maxY;
          minZ = p.z < minZ ? p.z : minZ;
          maxZ = p.z > maxZ ? p.z : maxZ;
        }
      }
      // 等比缩放 ⇒ 三个方向都不超出包围盒（宁可小一点，也不把圆桌压成椭圆）
      expect(maxX - minX, lessThanOrEqualTo(target.x + 0.02));
      expect(maxY - minY, lessThanOrEqualTo(target.y + 0.02));
      expect(maxZ - minZ, lessThanOrEqualTo(target.z + 0.02));
      // **高度必须精确**：台面是拿来站/躺的，矮一截人就悬在半空（实测：被缩成 0.34m 高的桌子
      // 上躺着按场景卡 0.8m 算的人）。顶面＝高度中心 + 半高。
      expect(maxY - minY, closeTo(target.y, 0.02), reason: '家具高度必须与场景卡一致');
      expect(maxY, closeTo(center.y + target.y / 2, 0.02));
      // 底面贴地：y 最小处＝高度中心 − 半高
      expect(minY, closeTo(center.y - target.y / 2, 0.02));
      // 水平居中在 center 上
      expect((minX + maxX) / 2, closeTo(center.x, 0.05));
      expect((minZ + maxZ) / 2, closeTo(center.z, 0.05));
      // 长轴要对齐场景卡的长轴（不然一张长桌会被挤成方桌）
      expect(
        (maxX - minX >= maxZ - minZ),
        target.x >= target.z,
        reason: '家具的长边要与场景卡的长边同向',
      );
      // 至少有一个方向撑满（否则说明缩放算错了，道具会缩成一粒）
      final spanX = maxX - minX, spanZ = maxZ - minZ;
      expect(
        spanX > target.x * 0.8 || spanZ > target.z * 0.8 || (maxY - minY) > target.y * 0.8,
        isTrue,
        reason: '等比缩放至少要有一个方向填满包围盒',
      );
    });

    test('模型自带基色（不是一片黑）：转过的 sRGB 木色/金属色都在合理区间', () async {
      final lib = (await PropMeshLibrary.load())!;
      final chair = lib.models['Chair_1']!;
      expect(chair.parts, isNotEmpty);
      final color = chair.parts.first.color;
      final luma = 0.299 * (color.r * 255) + 0.587 * (color.g * 255) + 0.114 * (color.b * 255);
      expect(luma, greaterThan(20), reason: '线性色没做 sRGB 转换的话会渲染成近黑');
    });
  });

  group('人形底模', () {
    test('骨骼名对齐：Mixamo 网格骨 → Rigify/DEF 动作库骨', () async {
      final raw = await CharacterMesh.load();
      final lib = await PoseLibrary.load();
      expect(raw, isNotNull);
      final mesh = raw!;
      expect(CharacterMesh.boneAlias['mixamorig:Hips'], 'DEF-hips');
      // 关键骨骼必须都能落到动作库上，否则网格永远是一具静止的 T 姿
      for (final bone in <String>[
        'mixamorig:Hips',
        'mixamorig:Spine2',
        'mixamorig:Head',
        'mixamorig:LeftArm',
        'mixamorig:RightUpLeg',
      ]) {
        expect(mesh.libraryIndexOf(lib, bone), greaterThanOrEqualTo(0), reason: '$bone 没对上动作库');
      }
      expect(mesh.restHeight, greaterThan(1.4), reason: '骨架身高基准要合理');
      expect(mesh.restHeight, lessThan(2.2));
      // 顶点挂错骨骼是**看不出来**的：静止姿态下每个顶点都回到自己原位，一摆动作整个人散架。
      // （真实踩过：JOINTS_0 存的是关节序号，被当成节点序号查表 → 手掌飞到一米外。）
      var worstOffset = 0.0;
      for (var v = 0; v < mesh.vertexBone.length; v += 1) {
        final mag = V3(
          mesh.vertexOffset[v * 3].toDouble(),
          mesh.vertexOffset[v * 3 + 1].toDouble(),
          mesh.vertexOffset[v * 3 + 2].toDouble(),
        ).length;
        if (mag > worstOffset) worstOffset = mag;
      }
      expect(worstOffset, lessThan(0.6), reason: '顶点到所属骨骼的距离过大 = 骨骼配错了');
    });

    test('真的被动作驱动：不同动作/时刻给出不同的网格', () async {
      final mesh = (await CharacterMesh.load())!;
      final lib = await PoseLibrary.load();
      List<V3> skin(String action, double clock, {V3 root = V3.zero}) => mesh.skin(
            lib: lib,
            action: action,
            clock: clock,
            root: root,
            yawDeg: 0,
            heightMeters: 1.72,
            surfaceY: 0,
          );
      final idle = skin('Idle_Loop', 0);
      final walk = skin('Walk_Loop', 0.4);
      expect(idle, isNotEmpty);
      expect(idle.length, walk.length);
      var moved = 0.0;
      for (var i = 0; i < idle.length; i += 1) {
        moved += (idle[i] - walk[i]).length;
      }
      expect(moved, greaterThan(1.0), reason: '动作没生效时两套顶点会几乎重合（静止 T 姿）');

      // 站位平移必须**线性**作用在整具网格上。
      // 踩过的坑：手指/眼睛这些不在动作库里的细骨骼，解析缓存只标"已解析"不存结果，
      // 第二次查返回 null → 整整 7000 个三角面被丢到站位点上，人形当场散架（只有挪动角色才看得出来）。
      const shift = V3(3, 0, -2);
      final here = skin('Idle_Loop', 0);
      final moved10 = skin('Idle_Loop', 0, root: shift);
      var scattered = 0;
      for (var i = 0; i < here.length; i += 1) {
        if (((moved10[i] - here[i]) - shift).length > 1e-3) scattered += 1;
      }
      expect(scattered, 0, reason: '整具网格必须整体跟着站位平移，不能有碎片留在原地');
    });

    test('比例正常：站着是一个身高 1.7m 的人，不是被拉扁/散架的', () async {
      final mesh = (await CharacterMesh.load())!;
      final lib = await PoseLibrary.load();
      final tris = mesh.skin(
        lib: lib,
        action: '',
        clock: 0,
        root: V3.zero,
        yawDeg: 0,
        heightMeters: 1.72,
        surfaceY: 0,
      );
      var minX = double.infinity, maxX = -double.infinity;
      var minY = double.infinity, maxY = -double.infinity;
      var minZ = double.infinity, maxZ = -double.infinity;
      for (final p in tris) {
        minX = p.x < minX ? p.x : minX;
        maxX = p.x > maxX ? p.x : maxX;
        minY = p.y < minY ? p.y : minY;
        maxY = p.y > maxY ? p.y : maxY;
        minZ = p.z < minZ ? p.z : minZ;
        maxZ = p.z > maxZ ? p.z : maxZ;
      }
      expect(maxY - minY, closeTo(1.72, 0.15), reason: '身高要对得上角色身高');
      expect(minY, closeTo(0, 0.06), reason: '脚底要落在地面');
      expect(maxX - minX, greaterThan(0.8), reason: 'T 姿的臂展不能塌成一根杆');
      expect(maxX - minX, lessThan(2.6), reason: '臂展不该被拉长');
      expect(maxZ - minZ, lessThan(1.2), reason: '人没有 1 米厚');
    });

    test('体位：躺下要放平（Y 跨度小、水平跨度大）且不悬空', () async {
      final mesh = (await CharacterMesh.load())!;
      final lib = await PoseLibrary.load();
      ({double spanX, double spanY, double spanZ, double minY, double centroidY}) measure(
        PrevizPosture posture,
      ) {
        final tris = mesh.skin(
          lib: lib,
          // 躺姿用"放松静置"（手在身侧），不是静置 T 姿 —— T 姿躺下来两臂平举，不像躺着的人
          action: posture == PrevizPosture.standing ? '' : kLiePose,
          clock: 0,
          root: V3(3, 0, -2),
          yawDeg: 0,
          heightMeters: 1.72,
          surfaceY: 0.9,
          posture: posture,
        );
        var minX = double.infinity, maxX = -double.infinity;
        var minY = double.infinity, maxY = -double.infinity;
        var minZ = double.infinity, maxZ = -double.infinity;
        for (final p in tris) {
          minX = p.x < minX ? p.x : minX;
          maxX = p.x > maxX ? p.x : maxX;
          minY = p.y < minY ? p.y : minY;
          maxY = p.y > maxY ? p.y : maxY;
          minZ = p.z < minZ ? p.z : minZ;
          maxZ = p.z > maxZ ? p.z : maxZ;
        }
        var sumY = 0.0;
        for (final p in tris) {
          sumY += p.y;
        }
        return (
          spanX: maxX - minX,
          spanY: maxY - minY,
          spanZ: maxZ - minZ,
          minY: minY,
          centroidY: sumY / tris.length,
        );
      }

      final standing = measure(PrevizPosture.standing);
      expect(standing.spanY, greaterThan(1.2), reason: '站着时身高体现在 Y 上');
      expect(standing.minY, closeTo(0.9, 0.06), reason: '脚底落在所在平面（台面 0.9）');

      for (final posture in <PrevizPosture>[PrevizPosture.faceUp, PrevizPosture.faceDown]) {
        final lying = measure(posture);
        expect(lying.spanY, lessThan(standing.spanY * 0.6), reason: '$posture 应该被放平');
        expect(lying.spanZ, greaterThan(lying.spanY), reason: '$posture 身体沿水平方向伸展');
        // 不悬空：身体贴着所在平面（抬"人体半厚"），不能飘到台面上方半米
        expect(lying.minY, greaterThan(0.9 - 0.1), reason: '$posture 不能陷进台面');
        expect(lying.minY, lessThan(0.9 + 0.35), reason: '$posture 不能悬空');
        // 躺姿的横向宽度：手在身侧（放松静置）≈ 躯干宽，不该是平举的臂展
        expect(lying.spanX, lessThan(1.0), reason: '$posture 的手臂该落在身侧，不是平举的 T 姿');
        expect(lying.spanX, greaterThan(0.3), reason: '$posture 也不能缩成一根杆');
        // 身长（沿水平方向）要像个人：1.5—1.9m
        final bodyLength = lying.spanZ > lying.spanX ? lying.spanZ : lying.spanX;
        expect(bodyLength, greaterThan(1.4), reason: '$posture 的身长太短');
        expect(bodyLength, lessThan(2.0), reason: '$posture 的身长太长（顶点怕是飞出去了）');
      }
      // 仰卧与俯卧是两种朝向，不能长一样（背贴地 vs 腹贴地，重心高度不同）
      final faceUp = measure(PrevizPosture.faceUp);
      final faceDown = measure(PrevizPosture.faceDown);
      expect((faceUp.spanX - faceDown.spanX).abs(), lessThan(0.5));
      expect(
        (faceUp.centroidY - faceDown.centroidY).abs(),
        greaterThan(0.005),
        reason: '仰卧和俯卧必须真的不一样（不能两种体位画成同一个姿态）',
      );
    });
  });
}
