// v0.9.11 断言：
//   ③ 一键填表：在「新建任务」里选一个任务集 → **真被填入**原文 / 起始时间 / 勾选图；
//      被删的素材**如实标「素材已删除」且不勾选**（不静默忽略）；任务集为空时如实显示空态。
//   ④ 一键复跑：客户端真打到 `POST /api/jobs/<id>/rerun`（本地 HttpServer 起真服务，贴命中路径）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/new_job.dart';

const _story = '任务集原文：第一句，雨夜。\n第二句，老周抬头。';

Preset _preset() => Preset.fromJson({
      'id': 'preset-aaaa1111',
      'name': '雨夜修表摊',
      'storyChars': _story.length,
      'assetCount': 2,
      'assetIds': const ['asset-keep', 'asset-gone'],
      'thumbAssetId': 'asset-keep',
      'missingAssetCount': 1,
      'storyStartTime': '雨夜',
      'createdAt': '2026-10-06T10:00:00+08:00',
      'updatedAt': '2026-10-06T10:00:00+08:00',
      'lastUsedAt': '',
      'useCount': 0,
    });

PresetDetail _detail() => PresetDetail.fromJson({
      'id': 'preset-aaaa1111',
      'name': '雨夜修表摊',
      'storyChars': _story.length,
      'assetCount': 2,
      'assetIds': const ['asset-keep', 'asset-gone'],
      'thumbAssetId': 'asset-keep',
      'missingAssetCount': 1,
      'storyStartTime': '雨夜',
      'createdAt': '2026-10-06T10:00:00+08:00',
      'updatedAt': '2026-10-06T10:00:00+08:00',
      'lastUsedAt': '',
      'useCount': 0,
      'story': _story,
      'assets': const [
        {'id': 'asset-keep', 'exists': true, 'name': '素材仍在', 'kind': 'character', 'kindLabel': '角色'},
        {'id': 'asset-gone', 'exists': false, 'name': '', 'kind': '', 'kindLabel': ''},
      ],
    });

Future<void> _pump(WidgetTester tester, {required Future<PresetListResult> Function() presetsLoader}) async {
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: NewJobDialog(
        api: Api('http://127.0.0.1:9'),
        presetsLoader: presetsLoader,
        presetDetailLoader: (_) async => _detail(),
        libraryLoader: () async => LibraryResult(count: 0, total: 0, truncated: false, dir: '', items: const []),
      ),
    ),
  ));
  for (var i = 0; i < 4; i += 1) {
    await tester.pump();
  }
}

void main() {
  testWidgets('③ 任务集为空 → 如实显示空态（还没有任务集）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await _pump(tester, presetsLoader: () async => PresetListResult(count: 0, dir: '', items: const []));
    expect(find.textContaining('还没有任务集'), findsOneWidget);
  });

  testWidgets('③ 选任务集 → 原文/起始时间/勾选图真被填入；已删素材如实标「素材已删除」且不勾选', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1100, 1000));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await _pump(tester, presetsLoader: () async => PresetListResult(count: 1, dir: '', items: [_preset()]));

    // 打开下拉 → 选中该任务集
    await tester.tap(find.byType(DropdownButton<String?>));
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('雨夜修表摊').last);
    await tester.pumpAndSettle();

    // 原文真被填入（EditableText 文本）
    expect(find.textContaining('任务集原文：第一句'), findsOneWidget, reason: '原文应被自动填入');
    // 起始时间真被填入
    expect(find.text('雨夜'), findsOneWidget, reason: '起始时间应被自动填入');
    // 存在的素材被勾上（表单里的已选素材 chip）
    expect(find.textContaining('素材仍在'), findsWidgets, reason: '存在的那张素材应被勾上');
    expect(find.text('本地 0 张 · 素材 1 张'), findsOneWidget, reason: '只勾上仍存在的那张（1 张）');
    // 被删的素材如实标注、未勾选
    expect(find.textContaining('素材已删除'), findsWidgets, reason: '被删素材如实标「素材已删除」（不静默忽略）');
    expect(find.textContaining('已被删除（如实标注、不勾选）'), findsOneWidget);
  });

  test('④ 一键复跑接口真跑：POST /api/jobs/<id>/rerun（客户端 URL/解析对得上）', () async {
    final hits = <String>[];
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      hits.add('${req.method} ${req.uri.path}');
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode({
        'ok': true,
        'jobId': 'job-new1',
        'sourceJobId': 'job-old1',
        'name': 'job-old1 · 复跑',
        'note': '已用任务 job-old1 的同一套（原文＋图）新建任务 job-new1 并开始',
      }));
      await req.response.close();
    });
    final prev = HttpOverrides.current;
    HttpOverrides.global = null; // 关掉 flutter_test 的 400 桩，真连本地端口
    addTearDown(() {
      HttpOverrides.global = prev;
      server.close(force: true);
    });

    final api = Api('http://127.0.0.1:${server.port}');
    final res = await api.rerunJob('job-old1');
    expect(res['jobId'], 'job-new1');
    expect((res['name'] ?? '').toString(), contains('复跑'));
    expect(hits, contains('POST /api/jobs/job-old1/rerun'));
    debugPrint('[verify] 复跑接口真跑命中：$hits');
  });

  // 回归（2026-10-06 真机 bug）：任务集**详情**必须按服务端真实形状解析。
  // 服务端 `GET /api/presets/<id>` 返回 { ok, preset: { ...摘要..., story, assets } }——原文与素材明细都在 preset 里。
  // 曾经按扁平读 → 界面只显示得出列表带来的名字，原文与图全空（"只能保存个任务名"）。
  test('任务集详情按服务端嵌套形状解析（原文/图都不丢）', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final hits = <String>[];
    server.listen((req) async {
      hits.add('${req.method} ${req.uri.path}');
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode({
        'ok': true,
        'preset': {
          'id': 'preset-1',
          'name': '第二章 失窃物',
          'storyChars': 5918,
          'assetCount': 2,
          'assetIds': ['asset-a', 'asset-gone'],
          'thumbAssetId': 'asset-a',
          'missingAssetCount': 1,
          'storyStartTime': '雨夜',
          'notes': '',
          'createdAt': '2026-10-06T07:12:32.135Z',
          'updatedAt': '2026-10-06T07:12:32.135Z',
          'lastUsedAt': '',
          'useCount': 0,
          'story': '酸雨打下来，细得几乎看不见。',
          'assets': [
            {'id': 'asset-a', 'name': '雾港街道', 'kind': 'scene', 'kindLabel': '场景', 'exists': true},
            {'id': 'asset-gone', 'name': '已删素材', 'kind': 'character', 'kindLabel': '角色', 'exists': false},
          ],
        },
      }));
      await req.response.close();
    });
    final prev = HttpOverrides.current;
    HttpOverrides.global = null; // 关掉 flutter_test 的 400 桩，真连本地端口
    addTearDown(() {
      HttpOverrides.global = prev;
      server.close(force: true);
    });

    final api = Api('http://127.0.0.1:${server.port}');
    final d = await api.preset('preset-1');
    expect(d.preset.id, 'preset-1');
    expect(d.preset.name, '第二章 失窃物');
    expect(d.preset.storyChars, 5918);
    expect(d.preset.storyStartTime, '雨夜');
    expect(d.story, contains('酸雨')); // ← 关键：原文不再为空
    expect(d.assets.length, 2); // ← 关键：素材明细不再为空
    expect(d.assets[0].name, '雾港街道');
    expect(d.assets[0].exists, isTrue);
    expect(d.assets[1].exists, isFalse); // 被删素材如实标（不静默忽略）
    debugPrint('[verify] 任务集详情真跑命中：$hits；原文 ${d.story.length} 字、素材 ${d.assets.length} 条');
  });
}
