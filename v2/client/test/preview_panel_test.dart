// 0.9.1 预览 + 打包断言：
//   ① 整片连播（默认）：播放列表＝已出片的段（按段号升序）；缺段如实标注「第 N 段未出片，已跳过」；
//      「下一段」到头禁用（不越界）、「上一段」开头禁用。
//   ② 单段模式仍可用（点某段 → 面板切到该段）。
//   ③ 视频区域尺寸 > 0 + 状态行如实 + 不再弹窗（0.7.6 回归）。
//   ④ 打包默认档按实际产出选（只有草稿/只有正片/两档都有）+ 无成片禁用并如实说明。
//   ⑤ 打包入口紧挨预览面板下方。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/media_facts.dart';
import 'package:xiaoshuo_v2_client/widgets/packaging_bar.dart';
import 'package:xiaoshuo_v2_client/widgets/preview_panel.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';

Future<void> _pumpView(WidgetTester tester, Widget child) async {
  await tester.binding.setSurfaceSize(const Size(1200, 1600));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: child)));
  await tester.pump();
}

Future<void> _pumpBar(WidgetTester tester, Widget child) async {
  await tester.binding.setSurfaceSize(const Size(1200, 700));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: child)));
  await tester.pump();
}

const _videoAreaKey = ValueKey('preview-video-area');
final _api = Api('http://127.0.0.1:9');

Job _job(List<Segment> segments) => Job(
      id: 't5-live', mtime: '2026-10-04T10:00:00+08:00', hasStory: true, sessionCount: 3,
      segmented: segments.isNotEmpty, segmentError: segments.isEmpty ? '读不到 segments.json' : '',
      videoCount: segments.where((s) => s.hasVideo).length, segments: segments,
    );

Segment _segment({
  required int index,
  required String scene,
  required bool draftExists,
  required bool finalExists,
  bool hasVideo = true,
  int draftBytes = 4772409,
  int finalBytes = 5729529,
}) =>
    Segment.fromJson({
      'index': index, 'scene': scene, 'estSeconds': 15, 'stage': 'tail', 'stageLabel': '已出片·尾帧就绪', 'step': 'x',
      'has': {'prompt': true, 'video': hasVideo, 'tail': true, 'refsReady': true},
      'files': {'video': 'segments/$index/video.final.mp4'},
      'images': [],
      'tiers': {
        'draft': {'tier': 'draft', 'exists': draftExists, 'megapixels': 0.4, 'approxPixels': '832×480', 'width': 832, 'height': 480, 'aspectRatio': '16:9', 'steps': 10, 'file': 'segments/$index/video.draft.mp4', 'resolutionNode': '26', 'stepsNode': '22', 'bytes': draftBytes},
        'final': {'tier': 'final', 'exists': finalExists, 'megapixels': 0.59, 'approxPixels': '1024×576', 'width': 1024, 'height': 576, 'aspectRatio': '16:9', 'steps': 2, 'file': 'segments/$index/video.final.mp4', 'resolutionNode': '27', 'stepsNode': '23', 'bytes': finalBytes},
      },
    });

Widget _view(List<Segment> segments) => SegmentsView(
      job: _job(segments),
      api: _api,
      dir: 'E:/autoxiaoshuo/v2/data',
      loading: false,
      error: '',
      onCancel: () {},
      onChanged: () async {},
    );

void main() {
  final segsBoth = [
    _segment(index: 1, scene: '修表摊棚子', draftExists: true, finalExists: true),
    _segment(index: 2, scene: '市场口', draftExists: false, finalExists: false, hasVideo: false),
  ];
  // 造「第 1、2、4 段有草稿档、第 3 段无」的夹具（用户报的正是这种一段一段 / 缺段情形）。
  final segsDraftOnly = [
    _segment(index: 1, scene: '修表摊棚子', draftExists: true, finalExists: false),
    _segment(index: 2, scene: '市场口', draftExists: true, finalExists: false),
    _segment(index: 3, scene: '码头', draftExists: false, finalExists: false, hasVideo: false),
    _segment(index: 4, scene: '雨巷', draftExists: true, finalExists: false),
  ];
  // 造「混合档」夹具：第 1 段两档都有、第 2 段只有草稿、第 3 段只有正片。
  final segsMixed = [
    _segment(index: 1, scene: 'A', draftExists: true, finalExists: true),
    _segment(index: 2, scene: 'B', draftExists: true, finalExists: false),
    _segment(index: 3, scene: 'C', draftExists: false, finalExists: true),
  ];
  // 造「第 2 段两档都缺」夹具（整片连播应跳过第 2 段并在状态行如实标注）。
  final segsGapMid = [
    _segment(index: 1, scene: 'A', draftExists: false, finalExists: true),
    _segment(index: 2, scene: 'B', draftExists: false, finalExists: false, hasVideo: false),
    _segment(index: 3, scene: 'C', draftExists: false, finalExists: true),
  ];

  // ① 视频区域有非零尺寸 + 状态行如实 + 不再弹窗。
  testWidgets('预览面板：视频区域尺寸 > 0 + 状态行如实 + 不弹窗', (tester) async {
    await _pumpView(tester, _view(segsBoth));
    final size = tester.getSize(find.byKey(_videoAreaKey));
    expect(size.width, greaterThan(0));
    expect(size.height, greaterThan(0), reason: '旧的"只有声音看不到画面"就是这里塌成 0');
    expect(find.text('未开始播放'), findsOneWidget);
    expect(find.byType(Dialog), findsNothing);
  });

  // ① 整片连播（默认）：播放列表 + 缺段如实标注 + 上一段/下一段边界。
  testWidgets('整片连播：默认整片模式，播放列表=[1,2,4]，缺段如实标注「第 3 段未出片，已跳过」', (tester) async {
    await _pumpView(tester, _view(segsDraftOnly));
    // 默认整片模式
    expect(tester.widget<SegmentedButton<String>>(find.byKey(previewModeKey)).selected, {'whole'});
    expect(find.textContaining('整片连播'), findsOneWidget);
    // 缺段如实：第 3 段未出片，已跳过
    expect(find.text('第 3 段未出片，已跳过'), findsOneWidget);
    // 播放列表长度＝3（缺段被跳过）→ 第 1/3 片
    expect(find.textContaining('第 1/3 片'), findsOneWidget);
    // 段号仍如实（本段＝第 1 段）
    expect(find.textContaining('第 1 段 · 场景：修表摊棚子'), findsOneWidget);
    // 开头：上一段禁用、下一段可用
    expect(tester.widget<OutlinedButton>(find.byKey(previewPrevKey)).onPressed, isNull);
    expect(tester.widget<OutlinedButton>(find.byKey(previewNextKey)).onPressed, isNotNull);

    // 下一段 ×2 → 到第 3/3 片（第 4 段）；再下一段应到头（禁用，不越界）
    await tester.tap(find.byKey(previewNextKey));
    await tester.pump();
    expect(find.textContaining('第 2/3 片'), findsOneWidget);
    await tester.tap(find.byKey(previewNextKey));
    await tester.pump();
    expect(find.textContaining('第 3/3 片'), findsOneWidget);
    expect(find.textContaining('第 4 段 · 场景：雨巷'), findsOneWidget);
    expect(tester.widget<OutlinedButton>(find.byKey(previewNextKey)).onPressed, isNull, reason: '到头必须禁用，不许越界');
    // 上一段回到第 2 片
    await tester.tap(find.byKey(previewPrevKey));
    await tester.pump();
    expect(find.textContaining('第 2/3 片'), findsOneWidget);
  });

  // ② 单段模式仍可用：点某段 → 面板切到该段（缺档如实「未产出」）。
  testWidgets('单段模式：切到单段后点第 2 段 → 面板切到该段并如实标未产出', (tester) async {
    await _pumpView(tester, _view(segsBoth));
    await tester.tap(find.text('单段'));
    await tester.pump();
    expect(tester.widget<SegmentedButton<String>>(find.byKey(previewModeKey)).selected, {'single'});
    await tester.tap(find.text('第 2 段'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.textContaining('第 2 段 · 场景：市场口'), findsOneWidget);
    expect(find.textContaining('未产出（video.final.mp4'), findsOneWidget);
    expect(find.byType(Dialog), findsNothing);
  });

  // ①【纯口径】整片连播列表：正片优先；只有草稿的段播草稿；两档都缺的段列为缺段。
  test('wholePlaylist：正片优先 → 只有草稿的段播草稿 → 两档都缺的段列入缺段', () {
    final w = wholePlaylist(segsMixed, 'final');
    expect(w.items.map((e) => '${e.seg.index}:${e.tier}').toList(), ['1:final', '2:draft', '3:final']);
    expect(w.missing, isEmpty);
    // 切到草稿偏好：列表成员不变（保持连播），只是两档都有的段改播草稿。
    final wd = wholePlaylist(segsMixed, 'draft');
    expect(wd.items.map((e) => '${e.seg.index}:${e.tier}').toList(), ['1:draft', '2:draft', '3:final']);
    // 第 2 段两档都缺 → 不入列表、如实列入 missing。
    final gap = wholePlaylist(segsGapMid, 'final');
    expect(gap.items.map((e) => e.seg.index).toList(), [1, 3]);
    expect(gap.missing, [2]);
  });

  // ①【UI】整片连播：正片优先；只有草稿的段照样播草稿并在状态行标「草稿档」；切档保持连播、列表不变。
  testWidgets('整片连播：只有草稿的段播草稿并标「草稿档」，切档后列表不变（保持连播）', (tester) async {
    await _pumpView(tester, _view(segsMixed));
    // 入口明确：整片模式 + 「连续播放整片」按钮；列表 3 段（任一档有片即入列）。
    expect(find.text('连续播放整片'), findsOneWidget);
    expect(find.textContaining('第 1/3 片（第 1 段'), findsOneWidget);
    // 第 1 段两档都有 → 默认正片档，状态行不带「草稿档」标记。
    expect(find.textContaining('第 1 段 · 草稿档'), findsNothing);
    // 下一段 → 第 2 段（只有草稿）→ 照样入列并播草稿，状态行如实标「第 2 段 · 草稿档」。
    await tester.tap(find.byKey(previewNextKey));
    await tester.pump();
    expect(find.textContaining('第 2/3 片（第 2 段'), findsOneWidget);
    expect(find.textContaining('第 2 段 · 草稿档'), findsOneWidget);
    // 切到草稿偏好 → 列表成员不变（仍 3 段、仍在第 2 段），保持连播。
    await tester.tap(find.descendant(of: find.byKey(previewTierKey), matching: find.text('草稿档')));
    await tester.pump();
    expect(find.textContaining('第 2/3 片（第 2 段'), findsOneWidget);
    expect(find.textContaining('第 2 段 · 草稿档'), findsOneWidget);
  });

  // ①【UI】整片连播：第 2 段缺 → 如实标注跳过 + 下一段直达第 3 段 + 播到末尾停下并提示。
  testWidgets('整片连播：缺段如实标注、下一段直达、播到末尾停下提示「已播完全部已出片子」', (tester) async {
    await _pumpView(tester, _view(segsGapMid));
    // 缺段如实（不静默跳过）
    expect(find.text('第 2 段未出片，已跳过'), findsOneWidget);
    expect(find.textContaining('第 1/2 片（第 1 段'), findsOneWidget);
    // 下一段 → 自动跨过缺的第 2 段，直达第 3 段
    await tester.tap(find.byKey(previewNextKey));
    await tester.pump();
    expect(find.textContaining('第 2/2 片（第 3 段 · 场景：C）'), findsOneWidget);
    expect(tester.widget<OutlinedButton>(find.byKey(previewNextKey)).onPressed, isNull, reason: '到头禁用');
    // 播到末尾 → 停下并如实提示（同一入口：播放器 completed）
    tester.state<PreviewPanelState>(find.byType(PreviewPanel)).debugOnCompleted();
    await tester.pump();
    expect(find.text('已播完全部已出片子（2 段）'), findsOneWidget);
  });

  // ⑤ 打包入口紧挨预览面板下方。
  testWidgets('打包下载：入口紧挨预览面板下方', (tester) async {
    await _pumpView(tester, _view(segsBoth));
    expect(find.byType(PreviewPanel), findsOneWidget);
    expect(find.byType(PackagingBar), findsOneWidget);
    expect(find.text('打包下载'), findsOneWidget);
    expect(find.text('打包下载全部成片'), findsOneWidget);
    final panelBottom = tester.getBottomLeft(find.byType(PreviewPanel)).dy;
    final barTop = tester.getTopLeft(find.byType(PackagingBar)).dy;
    expect(barTop, greaterThanOrEqualTo(panelBottom - 0.5));
    expect(barTop - panelBottom, lessThan(4));
    expect(find.byType(Dialog), findsNothing);
  });

  // ④ 打包默认档＝auto（**全部已出片子**）：正片优先、只有草稿的段含草稿；另给显式档选项。
  testWidgets('打包默认档：只有草稿档时默认「默认（全部已出）」，含全部草稿段并如实标缺段', (tester) async {
    final segs = [
      _segment(index: 1, scene: 'A', draftExists: true, finalExists: false),
      _segment(index: 2, scene: 'B', draftExists: true, finalExists: false),
      _segment(index: 3, scene: 'C', draftExists: false, finalExists: false, hasVideo: false),
    ];
    await _pumpBar(tester, PackagingBar(api: _api, jobId: 'job-x', segments: segs));
    expect(tester.widget<SegmentedButton<String>>(find.byKey(packTierKey)).selected, {'auto'});
    expect(find.text('默认（全部已出）'), findsOneWidget);
    expect(find.text('仅正片'), findsNothing, reason: '没有正片档就不该给这个选项');
    expect(find.textContaining('全部已出 2 段（正片优先，只有草稿的段含草稿）'), findsOneWidget);
    expect(find.textContaining('第 3 段未出片'), findsOneWidget);
  });

  testWidgets('打包默认档：只有正片档时仍是「默认（全部已出）」（内容＝正片）', (tester) async {
    final segs = [
      _segment(index: 1, scene: 'A', draftExists: false, finalExists: true),
      _segment(index: 2, scene: 'B', draftExists: false, finalExists: false, hasVideo: false),
    ];
    await _pumpBar(tester, PackagingBar(api: _api, jobId: 'job-x', segments: segs));
    expect(tester.widget<SegmentedButton<String>>(find.byKey(packTierKey)).selected, {'auto'});
    expect(find.text('仅草稿'), findsNothing);
    expect(find.textContaining('全部已出 1 段'), findsOneWidget);
  });

  testWidgets('打包：两档都有时默认「全部已出」（正片优先+草稿兜底），并提供显式档选项', (tester) async {
    final segs = [
      _segment(index: 1, scene: 'A', draftExists: true, finalExists: true),
      _segment(index: 2, scene: 'B', draftExists: true, finalExists: false),
    ];
    await _pumpBar(tester, PackagingBar(api: _api, jobId: 'job-x', segments: segs));
    expect(tester.widget<SegmentedButton<String>>(find.byKey(packTierKey)).selected, {'auto'});
    expect(find.text('仅正片'), findsOneWidget);
    expect(find.text('仅草稿'), findsOneWidget);
    expect(find.text('两档都要'), findsOneWidget);
    // auto：第 1 段取正片、第 2 段只有草稿取草稿 → 2 段全含，无缺段。
    expect(find.textContaining('全部已出 2 段（正片优先，只有草稿的段含草稿）'), findsOneWidget);
  });

  testWidgets('打包：一段成片都没有 → 按钮禁用 + 如实说明', (tester) async {
    final segs = [
      _segment(index: 1, scene: 'A', draftExists: false, finalExists: false, hasVideo: false),
      _segment(index: 2, scene: 'B', draftExists: false, finalExists: false, hasVideo: false),
    ];
    await _pumpBar(tester, PackagingBar(api: _api, jobId: 'job-x', segments: segs));
    expect(find.textContaining('该任务还没有成片可打包'), findsOneWidget);
    expect(tester.widget<FilledButton>(find.byKey(packButtonKey)).onPressed, isNull, reason: '不许给点了没反应的按钮');
  });

  // 整片模式：一段成片都没有 → 如实空态（不是空白）。
  testWidgets('整片连播：无任何成片时如实空态', (tester) async {
    final segs = [
      _segment(index: 1, scene: 'A', draftExists: false, finalExists: false, hasVideo: false),
    ];
    await _pumpView(tester, _view(segs));
    expect(find.text('该任务还没有任何成片'), findsOneWidget);
  });
}
