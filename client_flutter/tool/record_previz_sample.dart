// 3D 预演样片的"完整流程"脚本：不经 UI 一次跑通「读任务 → 装配 → 分镜切镜 → 逐帧渲染 → mp4」。
//
// 为什么要有它：面板里的「录整片 / 录本段」是交互用的，出样片要人坐在那儿点。
// 这个脚本让整条流程**无人值守**地跑一遍，顺便把装配结果打进日志（场景数、段数、镜头数、
// 走位体检），出片可以直接对着分镜核。
//
// 用法（在 client_flutter 目录下）：
//   flutter test tool/record_previz_sample.dart
//   flutter test tool/record_previz_sample.dart --dart-define=PREVIZ_JOB=33c142e0
//   flutter test tool/record_previz_sample.dart --dart-define=PREVIZ_FPS=15 --dart-define=PREVIZ_ONLY=1
//
// 输出的 mp4 落在「视频」目录（与面板里的录像同一个去处）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_chapter.dart';
import 'package:xiaoshuo_client/previz/previz_painter.dart';
import 'package:xiaoshuo_client/previz/previz_prop_mesh.dart';
import 'package:xiaoshuo_client/previz/previz_record.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_shots.dart';
import 'package:xiaoshuo_client/previz/previz_skin.dart';

/// 任务目录（服务端把每个任务写在自己的目录下）
const String jobId = String.fromEnvironment('PREVIZ_JOB', defaultValue: '33c142e0');
const String jobsRoot = String.fromEnvironment('PREVIZ_JOBS_ROOT', defaultValue: r'E:\autoxiaoshuo\data\jobs');
const int fps = int.fromEnvironment('PREVIZ_FPS', defaultValue: 15);
const String only = String.fromEnvironment('PREVIZ_ONLY', defaultValue: '');

/// 要录的样片：段号区间（1 基，含首尾）。默认先来一段单场景的（躺台面 → 坐起 + 换镜），
/// 再来一段跨场景的（换场走路 + 街道 + 追兵），这两种覆盖了大部分流程分支。
final List<({String label, int from, int to})> samples = <({String label, int from, int to})>[
  (label: 'seg01_铁台上惊醒', from: 1, to: 1),
  (label: 'seg09-10_夺棒冲出卷帘门', from: 9, to: 10),
];

String videosDir() {
  final home = Platform.environment['USERPROFILE'] ?? Directory.systemTemp.path;
  final videos = Directory('$home\\Videos');
  return videos.existsSync() ? videos.path : Directory.systemTemp.path;
}

void main() {
  // Canvas.toImage 需要引擎绑定
  TestWidgetsFlutterBinding.ensureInitialized();

  test('按分镜录样片：整条流程走一遍', () async {
    final jobPath = '$jobsRoot\\$jobId\\job.json';
    final jobFile = File(jobPath);
    expect(jobFile.existsSync(), isTrue, reason: '读不到任务数据：$jobPath');
    final job = jsonDecode(jobFile.readAsStringSync()) as Map<String, dynamic>;

    // ---- ① 装配（世界摆放 + 场景几何 + 时间轴走位）----
    final lib = await PoseLibrary.load();
    final chapter = ChapterBuilder.build(job: job, lib: lib);
    expect(chapter, isNotNull, reason: '装配失败：缺 sceneMapWorld / sceneLayouts / segments');
    final mesh = await CharacterMesh.load();
    if (mesh != null) chapter!.scene.attachCharacterMesh(mesh);
    final propMeshes = await PropMeshLibrary.load();
    if (propMeshes != null) chapter!.scene.attachPropMeshes(propMeshes);

    final lines = <String>[
      '任务 $jobId：${chapter!.segments.length} 段 / ${chapter.shots.length} 镜 / '
          '${chapter.totalSeconds.toStringAsFixed(0)} 秒',
      '场景 ${chapter.roomByScene.length} 个：${chapter.roomByScene.keys.join("、")}',
      '底模：人形 ${mesh == null ? "缺（退回胶囊人）" : "${mesh.vertexCount} 顶点"}'
          '｜道具素材 ${propMeshes?.count ?? 0} 件',
    ];
    final issues = chapter.scene.routeIssues();
    lines.add('走位体检：${issues.isEmpty ? "没有路点落在家具里" : issues.join("；")}');
    for (final note in chapter.layoutNotes.take(20)) {
      lines.add('摆放：$note');
    }
    // ignore: avoid_print
    print(lines.join('\n'));

    // ---- ② 逐段录（机位由分镜决定：每镜一个机位，按时间码切）----
    final director = ShotDirector();
    final renderer = PrevizRenderer();
    final stamp = DateTime.now().toIso8601String().replaceAll(RegExp(r'[:.]'), '-').substring(0, 19);
    final outputs = <String>[];

    for (final sample in samples) {
      if (only.isNotEmpty && !sample.label.startsWith(only)) continue;
      final from = chapter.segments[sample.from - 1];
      final to = chapter.segments[sample.to - 1];
      final startSec = from.startSec;
      final endSec = to.endSec;
      final shots = chapter.shots.where((s) => s.startSec < endSec && s.endSec > startSec).toList();
      final out = '${videosDir()}\\h3previz_${jobId}_${stamp}_${sample.label}.mp4';

      // ignore: avoid_print
      print('\n▶ ${sample.label}  ${startSec.toStringAsFixed(1)}—${endSec.toStringAsFixed(1)}s  '
          '${shots.length} 镜  →  $out');
      for (final shot in shots) {
        // ignore: avoid_print
        print('   镜 ${shot.index + 1}  ${shot.camera}｜${shot.cameraDesc}'
            '${shot.lens.isEmpty ? "" : "｜${shot.lens}"}'
            '${shot.dialogue.isEmpty ? "" : "｜台词：${shot.dialogue}"}');
      }
      // 出片前先体检这一段的角色几何（顶点飞出去/姿势散架这类问题，看数字最快）
      chapter.updateActors((startSec + endSec) / 2);
      for (final actor in chapter.scene.actors) {
        if (actor.hidden || mesh == null) continue;
        final tris = mesh.skin(
          lib: lib,
          action: actor.posture == PrevizPosture.standing ? actor.action : kLiePose,
          clock: actor.posture == PrevizPosture.standing ? actor.clock : 0,
          root: actor.position,
          yawDeg: actor.yawDeg,
          heightMeters: actor.heightMeters,
          surfaceY: actor.surfaceY,
          posture: actor.posture,
        );
        var sx = 1e9, tx = -1e9, sy = 1e9, ty = -1e9, sz = 1e9, tz = -1e9;
        for (final p in tris) {
          sx = p.x < sx ? p.x : sx; tx = p.x > tx ? p.x : tx;
          sy = p.y < sy ? p.y : sy; ty = p.y > ty ? p.y : ty;
          sz = p.z < sz ? p.z : sz; tz = p.z > tz ? p.z : tz;
        }
        // ignore: avoid_print
        print('   体检 ${actor.name}（${actor.posture} ${actor.action}）'
            ' 宽 ${(tx - sx).toStringAsFixed(2)} 高 ${(ty - sy).toStringAsFixed(2)} '
            '长 ${(tz - sz).toStringAsFixed(2)} 脚点y ${sy.toStringAsFixed(2)}');
      }

      final watch = Stopwatch()..start();
      final result = await recordPreviz(
        scene: chapter.scene,
        renderer: renderer,
        seek: chapter.updateActors,
        cameraAt: (seconds) => director.cameraFor(
          shot: chapter.shotAt(seconds) ?? shots.first,
          scene: chapter.scene,
          seconds: seconds,
        ),
        startSec: startSec,
        endSec: endSec,
        outPath: out,
        fps: fps,
        width: 1280,
        height: 720,
      );
      watch.stop();
      // ignore: avoid_print
      print('   ${result.message}（${watch.elapsed.inSeconds}s）');
      expect(result.ok, isTrue, reason: result.message);
      outputs.add(out);
    }

    // ---- ③ 顺手导出 scene_plan（每镜要发生什么的结构化版本，也是接 AI 视频模型的接口）----
    final planPath = '${videosDir()}\\h3previz_${jobId}_$stamp.scene_plan.json';
    await File(planPath).writeAsString(const JsonEncoder.withIndent('  ').convert(<String, dynamic>{
      'jobId': jobId,
      'totalSeconds': chapter.totalSeconds,
      'segments': chapter.shotPlans.map((plan) => plan.toJson()).toList(),
    }));

    for (final path in outputs) {
      final file = File(path);
      expect(file.existsSync(), isTrue);
      expect(file.lengthSync(), greaterThan(10 * 1024), reason: '样片太小，八成没录进去画面');
      // ignore: avoid_print
      print('\n✔ ${file.path}  ${(file.lengthSync() / 1024 / 1024).toStringAsFixed(1)} MB');
    }
    // ignore: avoid_print
    print('✔ scene_plan：$planPath');
  }, timeout: const Timeout(Duration(minutes: 30)));
}
