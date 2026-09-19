// 录像链路测试：渲染 → ffmpeg → mp4 真的写出来。
//
// 为什么必须测：录像要跨三段（Flutter 画布 → RGBA → ffmpeg stdin），任何一段接错都表现为
// "点了没反应"或者"文件是空的"，而这只有把整条链路跑一遍才能发现。
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_painter.dart';
import 'package:xiaoshuo_client/previz/previz_record.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_scene.dart';
import 'package:xiaoshuo_client/previz/previz_skin.dart';

void main() {
  // 画布转图片（Canvas.toImage）要靠引擎绑定，不初始化的话会一直挂着
  TestWidgetsFlutterBinding.ensureInitialized();

  test('录像链路：渲染 → ffmpeg → mp4 文件写出来', () async {
    final room = PrevizRoom(
      name: '测试间',
      width: 6,
      depth: 8,
      height: 3,
      kind: PrevizSpaceKind.room,
      props: <PrevizProp>[
        PrevizProp(name: '拆解台', center: const V3(0, 0.45, -1), size: const V3(2, 0.9, 1.2)),
        PrevizProp(name: '金属零件架', center: const V3(-2, 0.9, 1), size: const V3(0.9, 1.8, 1.2)),
      ],
    );
    final scene = PrevizScene(rooms: <PrevizRoom>[room], actors: const <PrevizActor>[]);
    final camera = PrevizCamera(eye: const V3(5, 3, 7), target: const V3(0, 1, 0), fovDeg: 50);
    final out = '${Directory.systemTemp.path}\\previz_record_test.mp4';
    final file = File(out);
    if (file.existsSync()) file.deleteSync();

    var lastSeek = -1.0;
    final result = await recordPreviz(
      scene: scene,
      camera: camera,
      renderer: PrevizRenderer(),
      seek: (seconds) => lastSeek = seconds,
      startSec: 0,
      endSec: 1,
      outPath: out,
      fps: 8,
      width: 320,
      height: 180,
    );

    expect(result.ok, isTrue, reason: result.message);
    expect(file.existsSync(), isTrue, reason: 'mp4 没写出来');
    expect(file.lengthSync(), greaterThan(1024), reason: 'mp4 是空的（ffmpeg 没收到帧？）');
    expect(lastSeek, greaterThan(0), reason: '每一帧都要按剧情时间摆位');
    file.deleteSync();
  }, timeout: const Timeout(Duration(minutes: 3)));

  test('按分镜逐镜切镜出片：机位随时间变（cameraAt 真的被用了）', () async {
    final room = PrevizRoom(
      name: '测试间',
      width: 8,
      depth: 8,
      height: 3,
      kind: PrevizSpaceKind.room,
      props: <PrevizProp>[PrevizProp(name: '木桌', center: const V3(0, 0.4, 0), size: const V3(1.6, 0.8, 1))],
    );
    final scene = PrevizScene(
      rooms: <PrevizRoom>[room],
      actors: <PrevizActor>[
        PrevizActor(name: '主角', color: 0xFFFF0000, position: const V3(0, 0, 0), yawDeg: 0),
      ],
    );
    // 挂上动作库与开源底模：这条用例顺带验证"录像这条路上人也是被画出来的"
    scene.attachLibrary(await PoseLibrary.load());
    final mesh = await CharacterMesh.load();
    if (mesh != null) scene.attachCharacterMesh(mesh);
    final out = '${Directory.systemTemp.path}\\previz_record_shots_test.mp4';
    final file = File(out);
    if (file.existsSync()) file.deleteSync();

    // 第一秒在左边、第二秒在右边：用来证明每帧都按时间取机位（不是全程一个机位）
    final eyes = <V3>[];
    final result = await recordPreviz(
      scene: scene,
      renderer: PrevizRenderer(),
      seek: (_) {},
      cameraAt: (seconds) {
        final eye = V3(seconds < 1 ? -6 : 6, 2.5, 5);
        eyes.add(eye);
        return PrevizCamera(eye: eye, target: const V3(0, 1, 0), fovDeg: 40);
      },
      startSec: 0,
      endSec: 2,
      outPath: out,
      fps: 6,
      width: 320,
      height: 180,
    );

    expect(result.ok, isTrue, reason: result.message);
    expect(eyes.length, 12, reason: '每一帧都要问一次机位');
    expect(eyes.first.x, lessThan(0));
    expect(eyes.last.x, greaterThan(0), reason: '时间一到就该切到下一镜的机位');
    file.deleteSync();
  }, timeout: const Timeout(Duration(minutes: 3)));

  test('没给任何机位时明确报错，不静默录出一段空片', () async {
    final scene = PrevizScene(rooms: <PrevizRoom>[], actors: const <PrevizActor>[]);
    final result = await recordPreviz(
      scene: scene,
      renderer: PrevizRenderer(),
      seek: (_) {},
      startSec: 0,
      endSec: 1,
      outPath: '${Directory.systemTemp.path}\\previz_record_none.mp4',
    );
    expect(result.ok, isFalse);
    expect(result.message, contains('机位'));
  });
}
