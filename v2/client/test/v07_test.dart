// 0.7.0（用户 7 条）新增断言的单元/组件测试：
//   ① 设置分组（可折叠 + 组说明 + 同一项只出现一次）
//   ② 倍率↔像素换算（取 32 的倍数、迁移往返一致）
//   ③ 画幅预设（含 2.35:1 如实标注模板不支持）
//   ④ 删除二次确认（取消不删、确认才删）
//   ⑤ 主视图零 JSON（各 agent 的会话消息都不裸放 JSON）
//   ⑥ 消息来源中文化（导演 / 用户 / 工具结果 / 中文 agent 名）+ 不闪（结构签名比较）
//   ⑦ 统一预览窗（两档、默认正片档、未产出如实）+ 资产集列表渲染/空态
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/names.dart';
import 'package:xiaoshuo_v2_client/resolution.dart';
import 'package:xiaoshuo_v2_client/session_mapper.dart';
import 'package:xiaoshuo_v2_client/sync.dart';
import 'package:xiaoshuo_v2_client/widgets/assets_view.dart';
import 'package:xiaoshuo_v2_client/widgets/jobs_list.dart';
import 'package:xiaoshuo_v2_client/widgets/new_job.dart';
import 'package:xiaoshuo_v2_client/widgets/preview_panel.dart';
import 'package:xiaoshuo_v2_client/widgets/sessions_panel.dart';
import 'package:xiaoshuo_v2_client/widgets/settings_panel.dart';

Widget _host(Widget child) => MaterialApp(home: Scaffold(body: child));

Job _job(String id, {bool running = false, List<Segment> segments = const []}) => Job(
      id: id, mtime: '2026-10-04T10:00:00+08:00', hasStory: true, sessionCount: 1,
      segmented: segments.isNotEmpty, segmentError: segments.isEmpty ? '读不到 segments.json' : '',
      videoCount: segments.where((s) => s.hasVideo).length, segments: segments, running: running,
    );

SegmentTier _tier(String t, {required bool exists, double mp = 0.4, String px = '832×480', int steps = 10, int bytes = 0, String legacy = ''}) =>
    SegmentTier.fromJson({
      'tier': t, 'exists': exists, 'megapixels': mp, 'approxPixels': px, 'width': 832, 'height': 480,
      'steps': steps, 'file': t == 'draft' ? 'segments/1/video.draft.mp4' : 'segments/1/video.final.mp4',
      'resolutionNode': t == 'draft' ? '26' : '27', 'stepsNode': t == 'draft' ? '22' : '23',
      'bytes': bytes, 'legacyFile': legacy,
    });

Segment _segment({required SegmentTier draft, required SegmentTier finalTier}) => Segment.fromJson({
      'index': 1, 'scene': '修表摊棚子', 'estSeconds': 15, 'stage': 'video', 'stageLabel': '已出片', 'step': 'x',
      'has': {'prompt': true, 'video': finalTier.exists, 'tail': false, 'refsReady': true},
      'files': {'video': 'segments/1/video.final.mp4'},
      'tiers': {'draft': null, 'final': null}, 'images': [],
    });

Segment _segmentWith({required SegmentTier draft, required SegmentTier finalTier}) {
  final base = _segment(draft: draft, finalTier: finalTier);
  return Segment.fromJson({
    'index': base.index, 'scene': base.scene, 'estSeconds': base.estSeconds, 'stage': base.stage,
    'stageLabel': base.stageLabel, 'step': base.step,
    'has': {'prompt': true, 'video': base.hasVideo, 'tail': false, 'refsReady': true},
    'files': {'video': base.videoRel}, 'images': [],
    'tiers': {
      'draft': {'tier': 'draft', 'exists': draft.exists, 'megapixels': draft.megapixels, 'approxPixels': draft.approxPixels, 'steps': draft.steps, 'file': draft.file, 'resolutionNode': '26', 'stepsNode': '22', 'bytes': draft.bytes},
      'final': {'tier': 'final', 'exists': finalTier.exists, 'megapixels': finalTier.megapixels, 'approxPixels': finalTier.approxPixels, 'steps': finalTier.steps, 'file': finalTier.file, 'resolutionNode': '27', 'stepsNode': '23', 'bytes': finalTier.bytes, 'legacyFile': finalTier.legacyFile},
    },
  });
}

void main() {
  // ───────── ② 倍率 ↔ 像素换算 ─────────
  test('倍率↔像素换算：取 32 的倍数；迁移往返一致（1920×1024 @1.97MP 换算回原值）', () {
    final p1 = pixelsForMegapixels(0.6, 16, 9);
    expect(p1.width, 1024);
    expect(p1.height, 576);
    // 迁移往返：1920×1024 = 1.97MP，按同比例换算回来仍是 1920×1024
    final p2 = pixelsForMegapixels(1.97, 1920, 1024);
    expect('${p2.width}×${p2.height}', '1920×1024');
    // 标注带上 ≈ 与「取 32 的倍数」
    expect(megapixelsLabel(0.6, '16:9 (Widescreen)'), contains('≈1024×576'));
    expect(megapixelsLabel(0.6, '16:9 (Widescreen)'), contains('取 32 的倍数'));
    // 32 的倍数
    for (final v in [0.3, 0.6, 0.9, 1.2]) {
      final p = pixelsForMegapixels(v, 16, 9);
      expect(p.width % resolutionMultiple, 0);
      expect(p.height % resolutionMultiple, 0);
    }
  });

  // ───────── ③ 画幅预设 ─────────
  test('画幅预设：含用户点名的常用档（16:9/9:16/4:3/3:4/1:1/21:9 等）+ 2.35:1 如实标注不支持', () {
    final supported = aspectPresets.where((p) => p.supported).map((p) => p.ratio).toSet();
    for (final r in ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9']) {
      expect(supported.contains(r), isTrue, reason: '缺常用画幅 $r');
    }
    final v235 = aspectPresets.firstWhere((p) => p.ratio == '2.35:1');
    expect(v235.supported, isFalse);
    expect(v235.note.isNotEmpty, isTrue);
    expect(aspectPresets.length, greaterThanOrEqualTo(9));
    expect(aspectPresets.where((p) => p.supported).length, 8);
  });

  // ───────── ⑤ 主视图零 JSON ─────────
  test('主视图零 JSON：各 agent 的 assistant 消息都不裸放 JSON（含认不出/数组）', () {
    final samples = <String, String>{
      'roles': '{"foo":"bar"}',
      'scenes': '[{"a":1}]',
      'props': '{"unexpected":true}',
      'segment': '{"nope":[1,2]}',
      'enrich': '{"x":{"y":1}}',
      'transitions': '{"z":1}',
      'qc:extract': '{"unknown":1}',
      'qc:segment': '{"q":1}',
      'conductor': '```json\n{"c":1}\n```',
      'some-agent': '{"whatever":1}',
    };
    for (final e in samples.entries) {
      final r = renderSessionEntry(agent: e.key, role: 'assistant', text: e.value);
      expect(r.headline.contains('{'), isFalse, reason: '${e.key} 主视图出现 {：${r.headline}');
      expect(r.headline.contains('"'), isFalse, reason: '${e.key} 主视图出现 "：${r.headline}');
      expect(r.hasRaw, isTrue, reason: '${e.key} 应可通过「查看原始内容」核对');
    }
    // user 侧的裸 JSON 同样不裸放
    final u = renderSessionEntry(agent: 'roles', role: 'user', text: '{"a":1}');
    expect(u.headline.contains('{'), isFalse);
    // 能翻译的照常翻译成人话
    final roles = renderSessionEntry(agent: 'roles', role: 'assistant', text:
        '{"characters":[{"name":"老周","appearanceAnchor":"中年男性"}],"skipped":[]}');
    expect(roles.headline, contains('角色 1 个'));
    expect(roles.headline.contains('{'), isFalse);
  });

  // ───────── ⑥ 消息来源中文化 ─────────
  test('消息来源中文化：子 agent 的 user＝导演；总控按结构分用户/工具结果；assistant＝中文 agent 名', () {
    expect(messageSourceLabel(agent: 'roles', role: 'user', text: '【任务】提取角色'), '导演');
    expect(messageSourceLabel(agent: 'enrich', role: 'user', text: '第 2 段材料'), '导演');
    expect(messageSourceLabel(agent: 'conductor', role: 'user', text: '【用户原文】雨下了一整夜'), '用户');
    expect(messageSourceLabel(agent: 'conductor', role: 'user', text: '【上一轮工具结果】- x → y'), '工具结果');
    expect(messageSourceLabel(agent: 'conductor', role: 'assistant', text: '{}'), '总控（导演）');
    expect(messageSourceLabel(agent: 'roles', role: 'assistant', text: '{}'), '角色提取');
    expect(messageSourceLabel(agent: 'props', role: 'assistant', text: '{}'), '道具提取');
    expect(messageSourceLabel(agent: 'qc:segment', role: 'assistant', text: '{}'), '段产物质检');
    expect(messageSourceLabel(agent: 'x', role: 'system', text: 'y'), '系统');
    // 认不出的 agent 如实回原 id，不瞎编
    expect(agentName('weird-role'), 'weird-role');
  });

  // ───────── ⑥ 不闪：结构签名比较 ─────────
  test('不闪（结构签名）：数据没变→签名相同（不重建）；追加消息→签名变化', () {
    final seg = _segmentWith(draft: _tier('draft', exists: true), finalTier: _tier('final', exists: false));
    final a = [_job('j1', segments: [seg])];
    final b = [_job('j1', segments: [seg])];
    expect(jobsChanged(a, b), isFalse);
    expect(jobsChanged(a, [_job('j1', running: true, segments: [seg])]), isTrue);

    final ag1 = [AgentInfo(id: 'roles', entries: 4, chars: 10, lastAt: 'T1', lastRole: 'assistant', lastText: 'x')];
    final ag2 = [AgentInfo(id: 'roles', entries: 4, chars: 10, lastAt: 'T1', lastRole: 'assistant', lastText: 'x')];
    expect(agentsChanged(ag1, ag2), isFalse);
    final ag3 = [AgentInfo(id: 'roles', entries: 5, chars: 12, lastAt: 'T2', lastRole: 'assistant', lastText: 'y')];
    expect(agentsChanged(ag1, ag3), isTrue);
    final e1 = [SessionEntry(role: 'assistant', at: 'T1', text: 'abc')];
    final e2 = [SessionEntry(role: 'assistant', at: 'T1', text: 'abc')];
    expect(entriesChanged(e1, e2), isFalse);
    final e3 = [...e1, SessionEntry(role: 'assistant', at: 'T2', text: 'de')];
    expect(entriesChanged(e1, e3), isTrue);
  });

  // ───────── ④ 删除二次确认 ─────────
  testWidgets('删除任务：二次确认——取消不删、确认才删', (tester) async {
    var deleted = 0;
    await tester.pumpWidget(_host(JobsList(
      jobs: [_job('job-abc')],
      selectedId: null, loading: false, error: '', dir: 'E:/autoxiaoshuo/v2/data',
      onSelect: (_) {}, onRefresh: () {}, onDelete: (job) async { deleted += 1; },
    )));
    await tester.pump();
    await tester.tap(find.byIcon(Icons.delete_outline));
    await tester.pumpAndSettle();
    expect(find.text('删除任务'), findsOneWidget);
    expect(find.textContaining('直接删除，不可恢复'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(deleted, 0);

    await tester.tap(find.byIcon(Icons.delete_outline));
    await tester.pumpAndSettle();
    await tester.tap(find.text('删除'));
    await tester.pumpAndSettle();
    expect(deleted, 1);
  });

  // ───────── ⑥ 不闪：补新消息时滚动位置保持 ─────────
  testWidgets('不闪：会话补新消息时滚动位置保持（局部追加，不整树重置）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(520, 380));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    List<SessionEntry> entries(int n) => [
          for (var i = 0; i < n; i += 1)
            SessionEntry(role: 'assistant', at: 'T$i', text: '第 $i 条消息，用于撑高会话流以便验证滚动位置保持不变。'),
        ];

    Widget panel(int n) => _host(SessionsPanel(
          hasJob: true,
          agents: [AgentInfo(id: 'conductor', entries: n, chars: 100, lastAt: 'T$n', lastRole: 'assistant', lastText: 'x')],
          selectedAgent: 'conductor',
          entries: entries(n),
          agentsLoading: false, agentsError: '', entriesLoading: false, entriesError: '',
          onSelectAgent: (_) {}, onRefresh: () {},
        ));

    await tester.pumpWidget(panel(40));
    await tester.pump();
    // 消息流＝SessionsPanel 下的最后一个 ListView（第一个是左侧 agent 列表）；它的 controller 即面板持有的滚动控制器
    Finder messageList() => find.descendant(of: find.byType(SessionsPanel), matching: find.byType(ListView)).last;
    final controller = tester.widget<ListView>(messageList()).controller!;
    controller.jumpTo(300);
    await tester.pump();
    final before = controller.offset;
    expect(before, greaterThan(0), reason: '应先滚动出可视区');

    // 追加一条（模拟"有新消息"）：重建同一棵面板 → 同一个 controller 保留 → 滚动位置保持
    await tester.pumpWidget(panel(41));
    await tester.pump();
    final controller2 = tester.widget<ListView>(messageList()).controller!;
    expect(identical(controller, controller2), isTrue, reason: '同一状态复用同一个滚动控制器');
    expect(controller2.offset, before, reason: '补新消息不应把滚动位置重置回顶部');
  });

  // ───────── ③/② 设置分组里画幅与倍率都渲染 ─────────
  testWidgets('设置面板渲染：画幅预设下拉 + 2.35:1 标注不可选 + 自定义', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 5000));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final settings = {
      'generation': {'aspectRatio': '16:9 (Widescreen)', 'draft': {'megapixels': 0.4, 'steps': 10}, 'final': {'megapixels': 0.59, 'steps': 2}, 'renderPlan': 'final-only', 'transitions': true, 'fps': 24, 'defaultDuration': 15},
      'image': {'upscale': true, 'steps': 8, 'sizes': {'character': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'scene': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'prop': {'megapixels': 1.97, 'width': 1920, 'height': 1024}}},
      'llm': {'apiFormat': 'anthropic', 'model': 'M', 'baseUrl': 'http://x/v1'},
      'compute': {'nodes': []}, 'other': {},
    };
    await tester.pumpWidget(_host(SettingsPanel(settings: settings, sources: const {}, onSave: (p) async {})));
    await tester.pump();
    // 画幅下拉当前选中值 + 标注模板不支持 2.35:1
    expect(find.textContaining('16:9 横屏宽幅'), findsWidgets);
    expect(find.textContaining('2.35:1'), findsWidgets);
    expect(find.textContaining('模板不支持'), findsOneWidget);
    // 倍率输入的 ≈ 像素标注
    expect(find.textContaining('≈ 1024×576'), findsWidgets);
  });

  // ───────── ① 设置分组（可折叠） ─────────
  testWidgets('设置分组：6 个可折叠分组（ExpansionTile）+ 组说明；同一项只出现一次', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 5000));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final settings = {
      'llm': {'baseUrl': 'http://x/v1', 'apiKey': 'k', 'apiFormat': 'anthropic', 'model': 'M', 'logicModel': 'M', 'timeoutMs': 1000, 'maxConcurrency': 2, 'disableThinking': false, 'mainReasoning': false, 'logicReasoning': true},
      'image': {'upscale': true, 'steps': 8, 'sizes': {'character': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'scene': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'prop': {'megapixels': 1.97, 'width': 1920, 'height': 1024}}},
      'generation': {'defaultDuration': 15, 'aspectRatio': '16:9 (Widescreen)', 'draft': {'megapixels': 0.4, 'steps': 10}, 'final': {'megapixels': 0.59, 'steps': 2, 'latentUpscale': 1.5, 'denoise': 0.2}, 'renderPlan': 'final-only', 'transitions': true, 'fps': 24},
      'compute': {'nodes': []},
      'other': {'seed': null, 'logLevel': 'info'},
    };
    await tester.pumpWidget(_host(SettingsPanel(settings: settings, sources: const {}, onSave: (p) async {})));
    await tester.pump();
    // 模型 / 出图 / 出片 / 算力节点 / 上下文 / 其他 ＝ 6 组
    expect(find.byType(ExpansionTile), findsNWidgets(6));
    // 新增「上下文」分组：导演与子 agent 分别显示，且缺键时默认值可见（口径＝字符近似）
    expect(find.text('上下文'), findsOneWidget);
    expect(find.text('导演上下文上限（字符，默认 131072）'), findsOneWidget);
    expect(find.text('子 agent 压缩起点（字符，默认 50000）'), findsOneWidget);
    expect(find.textContaining('1 汉字 ≈ 1 token 的保守估计'), findsOneWidget);
    // 同一项只出现一次（一份实现）
    expect(find.text('正片档 倍率(MP)'), findsOneWidget);
    // 可折叠：点分组标题后组内字段消失（offstage 被 finder 跳过）
    expect(find.text('主模型'), findsOneWidget);
    await tester.tap(find.text('模型'));
    await tester.pumpAndSettle();
    expect(find.text('主模型'), findsNothing);
    await tester.tap(find.text('模型'));
    await tester.pumpAndSettle();
    expect(find.text('主模型'), findsOneWidget);
  });

  // ───────── ⑦ 预览（0.7.6 起＝任务视图顶部常驻面板，不再弹窗）─────────
  testWidgets('顶部预览面板：成片默认选正片档；两档都在时无「未产出」', (tester) async {
    final seg = _segmentWith(draft: _tier('draft', exists: true, mp: 0.4, px: '832×480', bytes: 4772409), finalTier: _tier('final', exists: true, mp: 0.59, px: '1024×576', steps: 2, bytes: 5729529));
    await tester.pumpWidget(_host(PreviewPanel(api: Api('http://127.0.0.1:9'), jobId: 'job-x', dir: '', segments: [seg], segment: seg)));
    await tester.pump();
    expect(find.textContaining('第 1 段 · 场景：修表摊棚子'), findsOneWidget);
    expect(find.text('正片档'), findsWidgets);
    expect(find.text('草稿档'), findsWidgets);
    expect(find.text('未开始播放'), findsOneWidget);
    expect(find.textContaining('未产出'), findsNothing);
  });

  testWidgets('顶部预览面板：只有草稿档时，正片档如实标未产出', (tester) async {
    final seg = _segmentWith(draft: _tier('draft', exists: true), finalTier: _tier('final', exists: false, steps: 2));
    await tester.pumpWidget(_host(PreviewPanel(api: Api('http://127.0.0.1:9'), jobId: 'job-x', dir: '', segments: [seg], segment: seg)));
    await tester.pump();
    expect(find.textContaining('未产出（video.final.mp4'), findsOneWidget);
  });

  // ───────── 资产集（全局素材库，与任务解耦）─────────
  LibraryAsset libAsset({
    required String id,
    required String name,
    String kind = 'character',
    String kindLabel = '角色',
    String note = '',
    String filename = '',
    String sourceJobId = '',
    List<String> usedBy = const [],
    bool ready = true,
    int bytes = 16310172,
    int width = 1920,
    int height = 1024,
  }) =>
      LibraryAsset.fromJson({
        'id': id, 'name': name, 'kind': kind, 'kindLabel': kindLabel, 'note': note,
        'filename': filename.isEmpty ? '$id.png' : filename, 'width': width, 'height': height, 'bytes': bytes,
        'createdAt': '2026-10-04T12:00:00+08:00', 'updatedAt': '2026-10-04T12:00:00+08:00',
        'sourceJobId': sourceJobId, 'ready': ready, 'usedBy': usedBy,
      });

  testWidgets('资产集列表：缩略图/名字/类型/用途备注/尺寸/时间/引用/下载/编辑/删除；无引用如实显示"暂无引用记录"', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final items = [
      libAsset(id: 'asset-1', name: '年轻女人', note: '全片引用', usedBy: ['t5-live']),
      libAsset(id: 'asset-2', name: '市场口', kind: 'scene', kindLabel: '场景', note: '第二段换场'),
    ];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: (kind) async => LibraryResult(count: items.length, total: items.length, truncated: false, dir: 'E:/autoxiaoshuo/v2/data/_assets', items: items),
    )));
    await tester.pump();
    await tester.pump();
    expect(find.text('年轻女人'), findsOneWidget);
    expect(find.text('市场口'), findsOneWidget);
    expect(find.textContaining('全片引用'), findsOneWidget);
    expect(find.textContaining('被任务引用：t5-live'), findsOneWidget);
    expect(find.text('暂无引用记录'), findsOneWidget);
    expect(find.textContaining('1920×1024'), findsWidgets);
    // 两张都在 → 两条下载 + 两条编辑 + 两条删除（网格卡片上的图标按钮）
    expect(find.byTooltip('下载'), findsNWidgets(2));
    expect(find.byTooltip('编辑'), findsNWidgets(2));
    expect(find.byTooltip('删除'), findsNWidgets(2));
    expect(find.text('上传素材'), findsOneWidget);
  });

  testWidgets('资产集空态：如实显示"还没有素材，点上传添加"', (tester) async {
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: (kind) async => LibraryResult(count: 0, total: 0, truncated: false, dir: '', items: const []),
    )));
    await tester.pump();
    await tester.pump();
    expect(find.text('还没有素材，点上传添加'), findsOneWidget);
    expect(find.textContaining('新建任务时可从这里一次性多选'), findsOneWidget);
  });

  testWidgets('资产集编辑：改名/改类型/改用途备注 → PATCH 收到三字段', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    String? gotName; String? gotKind; String? gotNote;
    final items = [libAsset(id: 'asset-1', name: '年轻女人', note: '旧用途')];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: (kind) async => LibraryResult(count: 1, total: 1, truncated: false, dir: '', items: items),
      patcher: (id, name, kind, note) async { gotName = name; gotKind = kind; gotNote = note; },
    )));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byTooltip('编辑'));
    await tester.pumpAndSettle();
    expect(find.textContaining('编辑素材'), findsOneWidget);
    await tester.enterText(find.widgetWithText(TextField, '年轻女人'), '年轻女人-改名');
    await tester.enterText(find.widgetWithText(TextField, '旧用途'), '新用途：全片引用');
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(gotName, '年轻女人-改名');
    expect(gotKind, 'character');
    expect(gotNote, '新用途：全片引用');
  });

  testWidgets('资产集删除：二次确认——取消不删、确认才删', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    var deleted = 0;
    final items = [libAsset(id: 'asset-1', name: '年轻女人')];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: (kind) async => LibraryResult(count: 1, total: 1, truncated: false, dir: '', items: items),
      deleter: (id) async { deleted += 1; },
    )));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byTooltip('删除'));
    await tester.pumpAndSettle();
    expect(find.text('从素材库删除'), findsOneWidget);
    expect(find.textContaining('直接删除，不可恢复'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(deleted, 0);

    await tester.tap(find.byTooltip('删除'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await tester.pumpAndSettle();
    expect(deleted, 1);
  });

  testWidgets('任务参考图与资产集分区：两个页签 + 文案说清区别 + 收纳入口', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    var collected = 0;
    final items = [
      AssetItem.fromJson({'type': 'upload', 'typeLabel': '用户上传素材', 'name': 'ref-a.png', 'owner': '', 'usage': '从资产集引用（年轻女人）', 'imageId': '', 'file': 'uploads/ref-a.png', 'ready': true, 'bytes': 2048, 'note': '素材 id=asset-1', 'jobId': 'job-x'}),
    ];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'), jobId: 'job-x',
      libraryLoader: (kind) async => LibraryResult(count: 0, total: 0, truncated: false, dir: '', items: const []),
      jobLoader: () async => AssetResult(count: items.length, items: items, note: '', libraryRefs: [
        {'assetId': 'asset-1', 'name': '年轻女人', 'kind': 'character', 'kindLabel': '角色', 'file': 'uploads/ref-a.png'},
      ]),
      collector: () async { collected += 1; return {'ok': true, 'added': const [], 'skipped': const [], 'note': '已收纳：新增 0、跳过 0'}; },
    )));
    await tester.pump();
    await tester.pump();
    // 切到「任务参考图」
    await tester.tap(find.text('任务参考图'));
    await tester.pumpAndSettle();
    expect(find.textContaining('任务参考图：本任务 uploads/'), findsOneWidget);
    expect(find.textContaining('**不是**资产集'), findsWidgets);
    expect(find.textContaining('本任务引用了 1 张资产集素材'), findsOneWidget);
    expect(find.textContaining('年轻女人'), findsWidgets);
    expect(find.textContaining('ref-a.png'), findsWidgets);
    await tester.tap(find.text('收纳进素材库'));
    await tester.pumpAndSettle();
    expect(collected, 1);
  });

  // ───────── 新建任务：从资产集多选 + 筛选 ─────────
  testWidgets('新建任务：从资产集多选（缩略图卡片 + 已选计数）→ 选中的素材进入表单', (tester) async {
    // 表单比早期更高（加了「总体风格指导」多行输入），900 高会把「从资产集选图」顶到视口外。
    await tester.binding.setSurfaceSize(const Size(1000, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final items = [
      libAsset(id: 'asset-1', name: '年轻女人', note: '全片引用'),
      libAsset(id: 'asset-2', name: '市场口', kind: 'scene', kindLabel: '场景'),
    ];
    await tester.pumpWidget(_host(NewJobDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: () async => LibraryResult(count: items.length, total: items.length, truncated: false, dir: '', items: items),
    )));
    await tester.pump();
    await tester.tap(find.text('从资产集选图'));
    await tester.pumpAndSettle();
    expect(find.text('年轻女人'), findsOneWidget);
    expect(find.text('市场口'), findsOneWidget);
    // 选中一张
    await tester.tap(find.text('年轻女人'));
    await tester.pump();
    expect(find.textContaining('已选 1 张'), findsOneWidget);
    await tester.tap(find.text('确定'));
    await tester.pumpAndSettle();
    // 回到表单：如实显示已选素材
    expect(find.textContaining('素材 1 张'), findsOneWidget);
    expect(find.text('年轻女人·角色'), findsOneWidget);
  });

  testWidgets('新建任务：素材选择器支持类型筛选与关键字搜索', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    // 只看 Text（不要被搜索框里的 EditableText 干扰）
    Finder textExact(String s) => find.byWidgetPredicate((w) => w is Text && w.data == s);
    final items = [
      libAsset(id: 'asset-1', name: '年轻女人', note: '全片引用'),
      libAsset(id: 'asset-2', name: '市场口', kind: 'scene', kindLabel: '场景', note: '第二段换场'),
    ];
    await tester.pumpWidget(_host(NewJobDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: () async => LibraryResult(count: items.length, total: items.length, truncated: false, dir: '', items: items),
    )));
    await tester.pump();
    await tester.tap(find.text('从资产集选图'));
    await tester.pumpAndSettle();
    // 关键字搜索：只剩「市场口」
    await tester.enterText(find.byType(TextField).last, '市场口');
    await tester.pump();
    expect(textExact('市场口'), findsOneWidget);
    expect(textExact('年轻女人'), findsNothing);
    // 清空后按类型筛选：打开下拉选「场景」→ 剩「市场口」
    await tester.enterText(find.byType(TextField).last, '');
    await tester.pump();
    await tester.tap(find.byType(DropdownButton<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('场景').last);
    await tester.pumpAndSettle();
    expect(textExact('市场口'), findsOneWidget);
    expect(textExact('年轻女人'), findsNothing);
  });
}
