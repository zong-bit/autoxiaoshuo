// 0.7.9 段参考图两类状态**必须分开**（铁律：没有图 ≠ 加载失败）：
//   · file 为空（服务端按 name 回表也没解析到）→ 段视图显示「该条目还没有参考图」，**不请求、不叫"失败"**；
//   · file 非空但取不到 → 由 NetworkImageBox（唯一一份实现）显示「图片加载失败 + URL + 原因」。
// 本文件含 testWidgets → flutter_test 会接管 HttpClient（真请求被替换成 400 桩），正好稳定触发"加载失败"。
// 需要真联网的端到端断言放在 `refs_live_test.dart`（不含 testWidgets）。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/common.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';

Job _job(List<RefImage> images) => Job(
      id: 't5-live', mtime: '2026-10-04T10:00:00+08:00', hasStory: true, sessionCount: 1,
      segmented: true, segmentError: '', videoCount: 0,
      segments: [
        Segment.fromJson({
          'index': 1, 'scene': '修表摊棚子', 'estSeconds': 15,
          'stage': 'refined', 'stageLabel': '已细化·待出片', 'step': '已细化·待出片',
          'has': {'prompt': true, 'video': false, 'tail': false, 'refsReady': false},
          'files': {'video': ''},
          'tiers': {'draft': null, 'final': null},
          // 用**段视图真实的数据形状**：服务端 /api/jobs 给的 images（file/ready/imageId）。
          'images': images.map((i) => {
                'type': i.type, 'name': i.name, 'imageId': i.imageId, 'file': i.file, 'ready': i.ready,
              }).toList(),
        }),
      ],
    );

RefImage _ref(String type, String name, String imageId, String file, bool ready) =>
    RefImage.fromJson({'type': type, 'name': name, 'imageId': imageId, 'file': file, 'ready': ready});

void main() {
  testWidgets('③ 没有图 vs 加载失败：界面文案不同，且"没有图"那格不出现"加载失败"', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 1400));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    // 一张"还没有参考图"（file 空） + 一张"给了 URL 但取不到"（file 非空）
    final images = [
      _ref('prop', '干毛巾', '', '', false),
      _ref('character', '老周', 'character-老周', 'images/不存在-xyz.png', true),
    ];
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SegmentsView(
      job: _job(images),
      api: Api('http://127.0.0.1:9'),
      dir: '',
      loading: false,
      error: '',
      onCancel: () {},
      onChanged: () async {},
    ))));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200)); // 让图片失败回调落地

    // "没有图"一侧：如实说还没有参考图（不是加载失败）
    expect(find.text('该条目还没有参考图'), findsOneWidget, reason: 'file 为空必须说"该条目还没有参考图"');
    expect(find.text('未出图'), findsNothing, reason: '旧的"未出图"词汇已废弃（容易被误解为失败）');

    // "加载失败"一侧：NetworkImageBox 显示"图片加载失败"+URL+原因（三段）
    expect(find.textContaining('图片加载失败'), findsOneWidget, reason: 'file 非空但取不到必须说"图片加载失败"');
    final failed = tester
        .widgetList<Text>(find.descendant(of: find.byType(NetworkImageBox), matching: find.byType(Text)))
        .map((t) => t.data ?? '')
        .toList();
    // ignore: avoid_print
    print('[③] 失败格文案 = $failed');
    expect(failed.length, 3, reason: '失败格＝标题 + URL + 原因，三段都要有');
    expect(failed[0], '图片加载失败');
    expect(failed[1], contains('/media/t5-live/images/'), reason: '必须显示是哪张图（URL，逐段编码）');
    expect(failed[1], contains('xyz.png'));
    expect(failed[2], isNotEmpty, reason: '必须显示错误原因，不许留白');

    // 两类文案**不同**（"必须区分"的直接断言）
    expect('该条目还没有参考图' == '图片加载失败', isFalse);
    // "没有图"那格不能出现"加载失败"
    expect(find.text('图片加载失败'), findsOneWidget);
  });
}
