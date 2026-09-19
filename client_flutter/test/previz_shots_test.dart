// 镜头序列（分镜 → 全局时间轴 → 机位）与 scene_plan 的单元测试。
//
// 为什么必须有：这里把**摄影语言翻译成米**（景别→距离、焦段→视场角、运镜→时长内的位移），
// 判错一个关键词就会"特写拍成全景""该切镜没切"。用户口径是"按分镜逐镜切镜"，所以
// 镜头表铺到时间轴上的位置、以及"有台词要给正脸"这类硬规则都要锁死。
import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_client/previz/previz_chapter.dart';
import 'package:xiaoshuo_client/previz/previz_math.dart';
import 'package:xiaoshuo_client/previz/previz_rig.dart';
import 'package:xiaoshuo_client/previz/previz_scene.dart';
import 'package:xiaoshuo_client/previz/previz_shots.dart';

Map<String, dynamic> jobWithShots() => <String, dynamic>{
      'sceneMapWorld': <String, dynamic>{
        'region': '测试区',
        'places': <Map<String, dynamic>>[
          <String, dynamic>{'name': 'A铺', 'x': 0.2, 'y': 0.3},
          <String, dynamic>{'name': 'B街', 'x': 0.25, 'y': 0.35},
        ],
        'links': <Map<String, dynamic>>[
          <String, dynamic>{'from': 'A铺', 'to': 'B街', 'direction': '南', 'via': '卷帘门'},
        ],
      },
      'sceneLayouts': <String, dynamic>{
        'rooms': <Map<String, dynamic>>[
          <String, dynamic>{'name': 'A铺', 'width': 5, 'depth': 6, 'height': 3, 'props': <dynamic>[]},
          <String, dynamic>{'name': 'B街', 'width': 8, 'depth': 15, 'height': 4, 'props': <dynamic>[]},
        ],
      },
      'segments': <Map<String, dynamic>>[
        <String, dynamic>{
          'scene': 'A铺',
          'characters': <String>['主角'],
          'durationSeconds': 10,
          'title': '开场',
          'shots': <Map<String, dynamic>>[
            <String, dynamic>{
              'camera': 'A机',
              'cameraDesc': '侧面45°中景，拍到主角全身',
              'lens': '40mm 标准',
              'startTime': '00:00',
              'endTime': '00:04',
              'action': '主角站在台边',
              'dialogue': '',
            },
            <String, dynamic>{
              'camera': 'B机',
              'cameraDesc': '低角度特写（面部）',
              'lens': '85mm 中长焦',
              'startTime': '00:04',
              'endTime': '00:10',
              'action': '主角抬头',
              'dialogue': '主角：谁在那里？',
            },
          ],
        },
        <String, dynamic>{
          'scene': 'B街',
          'characters': <String>['主角'],
          'durationSeconds': 8,
          'title': '出门',
          // 故意不写时间码：要按段时长平分，不能因此丢掉镜头
          'shots': <Map<String, dynamic>>[
            <String, dynamic>{'camera': 'A机', 'cameraDesc': '缓推近，中景', 'lens': '50mm 标准'},
            <String, dynamic>{'camera': 'B机', 'cameraDesc': '远景，固定镜头', 'lens': '24mm 广角'},
          ],
        },
      ],
    };

void main() {
  test('镜头铺到全局时间轴：镜内时间码 + 段起点，缺时间码按段平分', () {
    final chapter = ChapterBuilder.build(job: jobWithShots())!;
    expect(chapter.shots.length, 4);
    final first = chapter.shots[0];
    expect(first.startSec, closeTo(0, 0.01));
    expect(first.endSec, closeTo(4, 0.01));
    expect(chapter.shots[1].startSec, closeTo(4, 0.01));
    expect(chapter.shots[1].endSec, closeTo(10, 0.01), reason: '第一段 10 秒，第二镜到段尾');
    // 第二段从 10 秒起；两个镜头没写时间码 → 按 8 秒平分
    expect(chapter.shots[2].startSec, closeTo(10, 0.01));
    expect(chapter.shots[2].endSec, closeTo(14, 0.01));
    expect(chapter.shots[3].startSec, closeTo(14, 0.01));
    expect(chapter.shots[3].endSec, closeTo(18, 0.01));
    // 定位：第 5 秒落在第 2 镜，第 15 秒落在第 4 镜
    expect(chapter.shotAt(5)!.index, 1);
    expect(chapter.shotAt(15)!.index, 1);
    expect(chapter.shotAt(15)!.segmentIndex, 1);
    // 段内镜号与镜头数
    expect(chapter.shotCountOf(0), 2);
    expect(chapter.shotNumberAt(5), 2);
  });

  test('景别与焦段翻译成米：特写比全景近，长焦比广角视场角小', () {
    final scene = PrevizScene(
      rooms: <PrevizRoom>[PrevizRoom(name: 'A铺', width: 6, depth: 6, height: 3)],
      actors: <PrevizActor>[
        PrevizActor(name: '主角', color: 0xFFFF0000, position: V3(0, 0, 0), yawDeg: 0),
      ],
    );
    final director = ShotDirector();
    PrevizCamera shoot(String desc, String lens, {String dialogue = ''}) {
      final shot = ShotSlot(
        segmentIndex: 0,
        index: 0,
        startSec: 0,
        endSec: 4,
        scene: 'A铺',
        cast: <String>['主角'],
        camera: 'A机',
        cameraDesc: desc,
        lens: lens,
        action: '',
        dialogue: dialogue,
        performance: '',
        space: '',
      );
      return director.cameraFor(shot: shot, scene: scene, seconds: 0);
    }

    // 主体在 (0,0,0)，机位到主体的水平距离＝景别距离
    double distance(PrevizCamera camera) =>
        V3(camera.eye.x, 0, camera.eye.z).length;

    expect(shoot('中景', '40mm 标准').fovDeg, greaterThan(shoot('中景', '85mm 中长焦').fovDeg));
    expect(
      distance(shoot('特写（面部）', '85mm 中长焦')),
      lessThan(distance(shoot('远景', '24mm 广角'))),
      reason: '特写必须比远景近',
    );
    expect(distance(shoot('大特写', '100mm')), lessThan(distance(shoot('特写', '85mm'))));
  });

  test('机位规则：有台词且没写方位 → 给正脸（机位在人物朝向前方）', () {
    final scene = PrevizScene(
      rooms: <PrevizRoom>[PrevizRoom(name: 'A铺', width: 8, depth: 8, height: 3)],
      actors: <PrevizActor>[
        PrevizActor(name: '主角', color: 0xFFFF0000, position: V3(0, 0, 0), yawDeg: 0),
      ],
    );
    final shot = ShotSlot(
      segmentIndex: 0,
      index: 0,
      startSec: 0,
      endSec: 3,
      scene: 'A铺',
      cast: <String>['主角'],
      camera: 'A机',
      cameraDesc: '近景',
      lens: '50mm 标准',
      action: '',
      dialogue: '主角：谁在那里？',
      performance: '',
      space: '',
    );
    final camera = ShotDirector().cameraFor(shot: shot, scene: scene, seconds: 0);
    // 人物朝向 +Z（yaw=0 即面向 +Z），正脸机位应该在 +Z 一侧
    final toEye = V3(camera.eye.x, 0, camera.eye.z).normalized;
    expect(toEye.z, greaterThan(0.5), reason: '有台词要给正脸，不能拍后背');
  });

  test('运镜：推近让镜头在时长内越来越近，固定镜头不动', () {
    final scene = PrevizScene(
      rooms: <PrevizRoom>[PrevizRoom(name: 'A铺', width: 8, depth: 8, height: 3)],
      actors: <PrevizActor>[
        PrevizActor(name: '主角', color: 0xFFFF0000, position: V3(0, 0, 0), yawDeg: 0),
      ],
    );
    ShotSlot shot(String desc) => ShotSlot(
          segmentIndex: 0,
          index: 0,
          startSec: 0,
          endSec: 4,
          scene: 'A铺',
          cast: <String>['主角'],
          camera: 'A机',
          cameraDesc: desc,
          lens: '50mm 标准',
          action: '',
          dialogue: '',
          performance: '',
          space: '',
        );
    final director = ShotDirector();
    double distance(PrevizCamera camera) => (camera.eye - camera.target).length;

    final push = shot('缓推近，中景');
    final a = director.cameraFor(shot: push, scene: scene, seconds: 0);
    final b = director.cameraFor(shot: push, scene: scene, seconds: 4);
    expect(distance(b), lessThan(distance(a)), reason: '推近＝距离变短');

    final still = shot('中景，固定镜头');
    final c = director.cameraFor(shot: still, scene: scene, seconds: 0);
    final d = director.cameraFor(shot: still, scene: scene, seconds: 4);
    expect(distance(d), closeTo(distance(c), 0.001), reason: '固定镜头不动');
  });

  test('逐镜切镜：同一段里两个镜头给出不同的机位', () {
    final chapter = ChapterBuilder.build(job: jobWithShots())!;
    final director = ShotDirector();
    final first = director.cameraFor(shot: chapter.shots[0], scene: chapter.scene, seconds: 1);
    final second = director.cameraFor(shot: chapter.shots[1], scene: chapter.scene, seconds: 6);
    expect((first.eye - second.eye).length, greaterThan(0.5), reason: '两个镜头不能是同一个机位');
    // 同一镜在不同时刻是连续变化的（不是每帧乱跳）
    final third = director.cameraFor(shot: chapter.shots[0], scene: chapter.scene, seconds: 3);
    expect((first.eye - third.eye).length, lessThan(3.0));
  });

  test('scene_plan：每段"每镜要发生什么"结构化，能导出 JSON', () {
    final chapter = ChapterBuilder.build(job: jobWithShots())!;
    expect(chapter.shotPlans.length, 2);
    final plan = chapter.shotPlans.first;
    expect(plan.scene, 'A铺');
    expect(plan.shots.length, 2);
    expect(plan.actors.map((actor) => actor.name), contains('主角'));
    final json = plan.toJson();
    expect(json['segment'], 1);
    expect((json['shots'] as List).length, 2);
    final shot = (json['shots'] as List).first as Map<String, dynamic>;
    expect(shot['camera'], 'A机');
    expect(shot['start'], closeTo(0, 0.01));
    expect(shot['end'], closeTo(4, 0.01), reason: 'scene_plan 里的时间是段内相对时间');
    final actor = (json['actors'] as List).first as Map<String, dynamic>;
    expect(actor['name'], '主角');
    expect(actor['posture'], isNotEmpty);
    expect((actor['from'] as List).length, 3);
  });
}
