// 闸门确认卡必须**看得见图**（用户 2026-10-11 报障：「出了一堆让我确认，但是图呢，我也没看到」）。
// 根因：服务端 `lib/gates.js` 早就把 `artifacts:[{kind,path,editTarget}]` 存在卡上并随
// `GET /api/jobs/<id>/gates` 返回，**是客户端 `JobGate` 没解析它、卡片只渲染文字** → 说"已出图"
// 却看不到图，人根本没法确认。
// 本文件锁两件事：① `JobGate.fromJson` 必须带上 artifacts；② 确认卡上真的把图渲染出来（URL 走
// `/media/<任务>/<path>`，与其他视图同一份 [mediaUrl]）。
// 注：含 testWidgets → flutter_test 接管 HttpClient（真请求被替换成 400 桩），图会走
// NetworkImageBox 的"加载失败"分支，但 `Image` 与其 `NetworkImage.url` 仍在树里——正好用来断言"绑的是哪张图"。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/gates_view.dart';

class _FakeApi extends Api {
  _FakeApi(this._gates) : super('http://127.0.0.1:0');
  final List<JobGate> _gates;
  int gatesCalls = 0;

  @override
  Future<GatesResult> gates(String jobId) async {
    gatesCalls += 1;
    return GatesResult(pendingCount: _gates.where((g) => g.pending).length, items: _gates);
  }
}

Job _job(String id) => Job(
      id: id, mtime: '2026-10-11T10:00:00+08:00', hasStory: true, sessionCount: 1,
      segmented: true, segmentError: '', videoCount: 0, segments: const [],
    );

// 服务端 /api/jobs 真实给的卡片形状（含 artifacts）——**别删 artifacts**，那正是这次要锁住的字段。
Map<String, dynamic> _gateJson() => {
      'gateId': 'character_image__高个赏金猎人',
      'step': 'character_image',
      'scope': '高个赏金猎人',
      'status': 'pending',
      'explain': '角色定妆图「高个赏金猎人」已出图，请确认',
      'note': '',
      'askedAt': '2026-10-11T10:00:00+08:00',
      'decidedAt': '',
      'artifacts': [
        {'kind': 'image', 'path': 'images/character-高个赏金猎人.png', 'editTarget': '高个赏金猎人'},
      ],
    };

void main() {
  test('① JobGate.fromJson 带上 artifacts（漏了它 → 卡片就没图）', () {
    final g = JobGate.fromJson(_gateJson());
    expect(g.imageArtifacts.length, 1);
    expect(g.imageArtifacts.first.path, 'images/character-高个赏金猎人.png');
    expect(g.stepLabel, '角色定妆图');
  });

  test('② 没有 artifacts 的卡片不崩、也不当作有图', () {
    final j = _gateJson()..remove('artifacts');
    final g = JobGate.fromJson(j);
    expect(g.artifacts, isEmpty);
    expect(g.imageArtifacts, isEmpty);
  });

  testWidgets('③ 确认卡上真的渲染出产物图，且绑的是 /media/<任务>/<path>', (tester) async {
    await tester.binding.setSurfaceSize(const Size(900, 1400));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final api = _FakeApi([JobGate.fromJson(_gateJson())]);
    final job = _job('job-gatetest');

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (ctx) => TextButton(
            onPressed: () => showGatesDialog(ctx, api: api, job: job, onChanged: () async {}),
            child: const Text('开卡'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('开卡'));
    for (var i = 0; i < 5; i += 1) {
      await tester.pump();
    }

    expect(api.gatesCalls, greaterThan(0));
    // 卡片文字（工序名 + 针对谁）在
    expect(find.text('角色定妆图「高个赏金猎人」已出图，请确认'), findsWidgets);
    // 图在：Image 的 provider 必须是该产物的 mediaUrl
    final images = tester.widgetList<Image>(find.byType(Image)).toList();
    expect(images, isNotEmpty, reason: '确认卡上必须显示产物图');
    final wantUrl = api.mediaUrl(job.id, 'images/character-高个赏金猎人.png');
    final urls = images.map((e) => e.image).whereType<NetworkImage>().map((e) => e.url).toList();
    expect(urls, contains(wantUrl));
  });

  // 2026-10-21 报障：「3D 预演的，让我看啥，什么都不显示，完事还弹出来让我确认」——
  //   3D 预演视频卡的产物是 `kind:"video"`，旧卡片只渲染图片 → 卡上空白。这里锁住"必须有播放入口"。
  test('④ 视频产物归到 videoArtifacts，不被当成图/其它', () {
    final j = _gateJson()
      ..['step'] = 'previs_video'
      ..['scope'] = 'seg-1'
      ..['artifacts'] = [
        {'kind': 'video', 'path': 'scene3d/十七号楼门口/video/seg1-10s.mp4', 'segment': 1, 'bytes': 422764},
      ];
    final g = JobGate.fromJson(j);
    expect(g.videoArtifacts.length, 1);
    expect(g.imageArtifacts, isEmpty);
    expect(g.otherArtifacts, isEmpty);
    expect(g.stepLabel, '3D 预演视频');
  });

  testWidgets('⑤ 3D 预演视频卡上有「播放」入口 + 产物名（不再是什么都不显示）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(900, 1400));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final videoGate = JobGate.fromJson(_gateJson()
      ..['gateId'] = 'gate-previs_video-seg-1'
      ..['step'] = 'previs_video'
      ..['scope'] = 'seg-1'
      ..['explain'] = '第 1 段 3D 预演视频已出，请确认机位/运镜/走位'
      ..['artifacts'] = [
        {'kind': 'video', 'path': 'scene3d/十七号楼门口/video/seg1-10s.mp4', 'segment': 1, 'bytes': 422764},
      ]);
    final api = _FakeApi([videoGate]);
    final job = _job('job-videotest');

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (ctx) => TextButton(
            onPressed: () => showGatesDialog(ctx, api: api, job: job, onChanged: () async {}),
            child: const Text('开卡'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('开卡'));
    for (var i = 0; i < 5; i += 1) {
      await tester.pump();
    }

    expect(find.text('播放'), findsOneWidget, reason: '视频产物必须有播放入口');
    expect(find.textContaining('seg1-10s.mp4'), findsWidgets, reason: '要能看出播的是哪个产物');
  });
}
