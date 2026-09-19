// 预演几何的绕序测试：所有面的三角形必须**逆时针朝外**。
//
// 为什么专门测这个：背面剔除靠绕序判断正反面，只要有一个面绕反了，
// 表现就是"转到某个角度物体缺一块"——而且转回去又好了，极难靠肉眼定位（实测踩过：
// 球面三角形全部朝内，人形球帽被剔掉，看着像身上破了个洞）。
import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_painter.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_scene.dart';

/// 逐个三角形检查：法线是否背离内部点（内积为正＝朝外）
void expectOutward(List<V3> tris, V3 inside, {required String label, int? triangles}) {
  final count = tris.length ~/ 3;
  if (triangles != null) {
    expect(count, triangles, reason: '$label 的三角形数量变了');
  }
  for (var t = 0; t < count; t += 1) {
    final a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
    final normal = (b - a).cross(c - a);
    if (normal.length < 1e-12) continue; // 退化三角形（极点）不参与
    final outward = normal.normalized.dot((a - inside).normalized);
    expect(
      outward,
      greaterThan(0.0),
      reason: '$label 第 $t 个三角形朝内（内积 $outward）——背面剔除会把这个面剔掉',
    );
  }
}

void main() {
  test('盒子：12 个面三角形全部朝外', () {
    final tris = <V3>[];
    const center = V3(1, 2, 3);
    addBox(tris, center, const V3(2, 1, 3));
    expectOutward(tris, center, label: '盒子', triangles: 12);
  });

  test('盒子带转向后仍然朝外', () {
    final tris = <V3>[];
    const center = V3(-0.5, 0, 1.2);
    addBox(tris, center, const V3(1.4, 0.9, 0.6), yawDeg: 37);
    expectOutward(tris, center, label: '转向盒子', triangles: 12);
  });

  test('球：所有三角形朝外', () {
    final tris = <V3>[];
    const center = V3(0, 1.7, 0);
    addSphere(tris, center, 0.11);
    expectOutward(tris, center, label: '球');
  });

  test('胶囊：圆柱段朝外（用轴线上的点判断）', () {
    final tris = <V3>[];
    const p0 = V3(0, 0.9, 0);
    const p1 = V3(0, 1.6, 0);
    addCapsule(tris, p0, p1, 0.08, 0.06);
    // 圆柱段在最前面（sides × 2 个三角形），内部点取轴线中点
    final sideTriangles = 8 * 2;
    final cylinder = <V3>[];
    for (var i = 0; i < sideTriangles * 3; i += 1) {
      cylinder.add(tris[i]);
    }
    expectOutward(
      cylinder,
      p0.lerp(p1, 0.5),
      label: '胶囊圆柱段',
      triangles: sideTriangles,
    );
  });

  test('胶囊：两端球帽朝外（各自球心判断）', () {
    final tris = <V3>[];
    const p0 = V3(0, 0.9, 0);
    const p1 = V3(0, 1.6, 0);
    addCapsule(tris, p0, p1, 0.08, 0.06);
    final sideTriangles = 8 * 2;
    final sphereTriangles = tris.length ~/ 3 - sideTriangles;
    expect(sphereTriangles % 2, 0, reason: '两端球帽的三角形数应该相等');
    final perCap = sphereTriangles ~/ 2;

    final capA = <V3>[];
    for (var i = sideTriangles * 3; i < (sideTriangles + perCap) * 3; i += 1) {
      capA.add(tris[i]);
    }
    final capB = <V3>[];
    for (var i = (sideTriangles + perCap) * 3; i < tris.length; i += 1) {
      capB.add(tris[i]);
    }
    expectOutward(capA, p0, label: '胶囊起点球帽');
    expectOutward(capB, p1, label: '胶囊终点球帽');
  });

  test('零长度胶囊退化成球也能朝外', () {
    final tris = <V3>[];
    const p = V3(0, 1, 0);
    addCapsule(tris, p, p, 0.1, 0.1);
    expectOutward(tris, p, label: '退化胶囊');
  });

  test('投影：相机正前方的点落在画面水平中线上', () {
    final camera = PrevizCamera(eye: const V3(0, 1, 5), target: const V3(0, 1, 0));
    final view = camera.toView(const V3(0, 1, 0));
    expect(view.z, lessThan(0), reason: '相机看向 -Z，目标点应该在负 z 侧');
    final p = camera.project(view, 800, 600);
    expect(p.x, closeTo(400, 0.5));
    expect(p.y, closeTo(300, 0.5));
  });

  test('走位：朝向跟着行进方向（回程不能倒着走）', () {
    final actor = PrevizActor(
      name: '测试',
      color: 0xFFFFFFFF,
      position: const V3(0, 0, 0),
      route: const <RouteStop>[RouteStop(V3(0, 0, 4), speed: 1.0)],
    );
    actor.advance(1.0);
    expect(actor.position.z, closeTo(1.0, 0.01));
    expect(actor.yawDeg.abs(), lessThan(0.5),
        reason: '去程朝 +Z（yaw≈0）——骨架正面朝 +Z，写成 atan2(-x,-z) 会变成倒着走');

    // 走完剩下三米并越过终点，进入回程
    for (var i = 0; i < 4; i += 1) {
      actor.advance(1.0);
    }
    expect(actor.yawDeg.abs(), greaterThan(179.0),
        reason: '回程朝 -Z（yaw≈180）；朝向若按"去程方向"算就会倒着走（实测踩过）');

    final before = actor.position.z;
    actor.advance(1.0);
    expect(actor.position.z, lessThan(before), reason: '回程位置应当往回缩');
    expect(actor.action, 'Walk_Loop');
  });

  test('走位：一程一个动作（走路过去、小跑回来）', () {
    final actor = PrevizActor(
      name: '测试',
      color: 0xFFFFFFFF,
      position: const V3(0, 0, 0),
      route: const <RouteStop>[
        RouteStop(V3(0, 0, 1), action: 'Walk_Loop', speed: 1.0),
        RouteStop(V3(0, 0, 3), action: 'Sprint_Loop', speed: 1.0),
      ],
    );
    actor.advance(0.5);
    expect(actor.action, 'Walk_Loop');
    // 走完第一程，进入第二程
    actor.advance(0.6);
    expect(actor.action, 'Sprint_Loop', reason: '换程要换动作');
    // 走到头再往回，动作应回到对应那一程
    for (var i = 0; i < 4; i += 1) {
      actor.advance(1.0);
    }
    expect(actor.action, 'Walk_Loop', reason: '回程最后一段对应第一程的动作');
  });

  test('房间：地板与四面墙的面都朝向房间内部（含门洞切分）', () {
    final room = PrevizRoom(
      name: '测试房间',
      width: 4.2,
      depth: 5.6,
      height: 3.0,
      openings: const <PrevizOpening>[
        PrevizOpening(side: 'north', offset: -1.1, width: 1.6, height: 2.2),
        PrevizOpening(side: 'east', offset: 1.2, width: 0.9, height: 2.1),
        PrevizOpening(side: 'south', offset: 0.0, width: 1.0, height: 1.2, sill: 0.9),
      ],
      // 家具不参与"围护面朝内"这一条（家具是独立凸体、法线朝外才对），所以这里不放家具；
      // 家具的低模由 previz_props.dart 自己保证（台面朝上、侧面朝外）
      props: const <PrevizProp>[],
    );
    final solids = room.solids();
    // 房间围护（地板 + 四面墙）：法线必须朝向房间内部，否则背面剔除会把内表面剔掉。
    // 家具不参与这一条 —— 家具是独立凸体，法线朝外才对（下面单独判）。
    final roomSolids = solids.sublist(0, solids.length - room.props.length);
    const inside = V3(0, 1.2, 0);
    var triangles = 0;
    for (final solid in roomSolids) {
      final tris = solid.triangles;
      for (var t = 0; t + 2 < tris.length; t += 3) {
        final a = tris[t], b = tris[t + 1], c = tris[t + 2];
        final normal = (b - a).cross(c - a);
        if (normal.length < 1e-12) continue;
        final toInside = (inside - a).normalized;
        expect(
          normal.normalized.dot(toInside),
          greaterThan(0.0),
          reason: '围护面的三角形朝向房间外 —— 背面剔除会把它剔掉（顶点 $a）',
        );
        triangles += 1;
      }
    }
    // 细分过才不会被画家算法排错（整块地板/整面墙只有一个大三角形就是"人缺半截"的根因）
    expect(triangles, greaterThan(80), reason: '地板与墙应当被细分成许多小格（实际 $triangles 个三角形）');

    // 家具：逐件按"法线背离家具中心"判
    final propSolids = solids.sublist(solids.length - room.props.length);
    for (var i = 0; i < propSolids.length; i += 1) {
      expectOutward(
        propSolids[i].triangles,
        room.props[i].center,
        label: '家具「${room.props[i].name}」',
      );
    }
  });

  test('躺姿：身体被放平到所在平面高度，并沿水平方向伸展开', () {
    final actor = PrevizActor(
      name: '测试',
      color: 0xFFFFFFFF,
      position: const V3(1.05, 0, 0.5),
      yawDeg: 90,
      posture: PrevizPosture.faceUp,
      surfaceY: 0.9,
    );
    final world = actor.worldTransform;
    // 站姿的头顶位置（0, 1.7, 0）经过变换后：应当躺在台面高度上、而不是竖着
    final head = world.transformPoint(const V3(0, 1.7, 0));
    expect(head.y, closeTo(0.9 + 0.15, 0.06), reason: '仰卧时头顶应与台面同高（不再竖着立起来）');
    expect((head.x - 1.05).abs(), greaterThan(1.2), reason: 'yaw=90 时身体应沿 X 方向躺开');

    // 脚底（骨架原点）应落在站位点附近
    final foot = world.transformPoint(V3.zero);
    expect(foot.x, closeTo(1.05, 0.06));
    expect(foot.z, closeTo(0.5, 0.06));
  });
}
