// 0.8.0 大图查看（唯一实现 image_lightbox）：
//   ① 点击即打开（资产集网格 / 任务参考图 / 段视图 / 新建任务选图 四处入口各断言）
//   ② 能放大（InteractiveViewer 存在 + maxScale>1）＋「适应窗口 / 1:1 原始像素」切换
//   ③ 左右切换（按钮 + 键盘 ←/→）
//   ④ 关闭三法（Esc / 点背景 / 关闭按钮）
//   ⑤ 另存为：断言下载接口 URL（含逐段编码）
// 本文件含 testWidgets → flutter_test 会接管 HttpClient（真请求被替换成 400 桩），正好稳定触发"加载中→失败"，不影响断言。
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/assets_view.dart';
import 'package:xiaoshuo_v2_client/widgets/common.dart';
import 'package:xiaoshuo_v2_client/widgets/image_lightbox.dart';
import 'package:xiaoshuo_v2_client/widgets/new_job.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';

Widget _host(Widget child) => MaterialApp(home: Scaffold(body: child));

LibraryAsset _lib(String id, String name, {bool ready = true}) => LibraryAsset.fromJson({
      'id': id, 'name': name, 'kind': 'character', 'kindLabel': '角色', 'note': '全片引用',
      'filename': '$id.png', 'width': 1920, 'height': 1024, 'bytes': 16310172,
      'createdAt': '2026-10-04T12:00:00+08:00', 'updatedAt': '2026-10-04T12:00:00+08:00',
      'sourceJobId': '', 'ready': ready, 'usedBy': const [],
    });

LibraryResult _libResult(List<LibraryAsset> items) =>
    LibraryResult(count: items.length, total: items.length, truncated: false, dir: 'E:/autoxiaoshuo/v2/data/_assets', items: items);

Job _job(List<RefImage> images) => Job(
      id: 't5-live', mtime: '2026-10-04T10:00:00+08:00', hasStory: true, sessionCount: 1,
      segmented: true, segmentError: '', videoCount: 0,
      segments: [
        Segment.fromJson({
          'index': 1, 'scene': '修表摊棚子', 'estSeconds': 15,
          'stage': 'refined', 'stageLabel': '已细化·待出片', 'step': '已细化·待出片',
          'has': {'prompt': true, 'video': false, 'tail': false, 'refsReady': false},
          'files': {'video': ''}, 'tiers': {'draft': null, 'final': null},
          'images': images.map((i) => {'type': i.type, 'name': i.name, 'imageId': i.imageId, 'file': i.file, 'ready': i.ready}).toList(),
        }),
      ],
    );

RefImage _ref(String type, String name, String file) =>
    RefImage.fromJson({'type': type, 'name': name, 'imageId': name, 'file': file, 'ready': true});

// 走真实打开路径（showImageLightbox → 一个被 push 的对话框路由），关闭/键盘才有可弹的路由与焦点域。
Future<void> _openLightbox(WidgetTester tester, {required List<LightboxImage> images, LightboxSaver? saver}) async {
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: Builder(builder: (context) => Center(child: ElevatedButton(
        onPressed: () => showImageLightbox(context, images: images, saver: saver),
        child: const Text('open'),
      ))),
    ),
  ));
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

void main() {
  // ───────── ② 能放大 + 适应窗口/1:1 切换 ─────────
  testWidgets('② 大图组件：InteractiveViewer 存在且 maxScale>1；有「适应窗口 / 1:1 原始像素」切换', (tester) async {
    final images = [
      const LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: 'A', width: 1920, height: 1024, bytes: 2048),
    ];
    await tester.pumpWidget(_host(ImageLightbox(images: images)));
    await tester.pump();

    final iv = tester.widget<InteractiveViewer>(find.byType(InteractiveViewer));
    // ignore: avoid_print
    print('[②] InteractiveViewer maxScale=${iv.maxScale} minScale=${iv.minScale}');
    expect(find.byType(InteractiveViewer), findsOneWidget);
    expect(iv.maxScale, greaterThan(1), reason: '必须能放大到 1 倍以上');
    expect(find.text('适应窗口'), findsOneWidget);
    expect(find.text('1:1 原始像素'), findsOneWidget);
    // 信息条：有尺寸/大小就显示（不编）
    expect(find.textContaining('1920×1024'), findsOneWidget);
    expect(find.textContaining('2.0 KB'), findsOneWidget);
  });

  testWidgets('② 尺寸未知时：不显示尺寸项（不编）', (tester) async {
    const images = [LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: 'A')];
    await tester.pumpWidget(_host(const ImageLightbox(images: images)));
    await tester.pump();
    expect(find.textContaining('尺寸：'), findsNothing, reason: '尺寸未知就不显示该项，绝不编');
    expect(find.textContaining('大小：'), findsNothing);
  });

  // ───────── ③ 左右切换（按钮 + 键盘）─────────
  testWidgets('③ 左右切换：点「下一张」显示第二张名字；键盘 ← / → 同样切换', (tester) async {
    const images = [
      LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: '第一张图'),
      LightboxImage(url: 'http://127.0.0.1:9/media/j/images/b.png', name: '第二张图'),
    ];
    await _openLightbox(tester, images: images);
    expect(find.text('第一张图'), findsOneWidget);
    expect(find.text('第 1/2 张'), findsOneWidget);

    await tester.tap(find.text('下一张'));
    await tester.pump();
    expect(find.text('第二张图'), findsOneWidget, reason: '下一张后应显示第二张的名字');
    expect(find.text('第 2/2 张'), findsOneWidget);

    await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
    await tester.pump();
    expect(find.text('第一张图'), findsOneWidget, reason: '键盘 ← 回到第一张');

    await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
    await tester.pump();
    expect(find.text('第二张图'), findsOneWidget, reason: '键盘 → 到第二张');

    await tester.tap(find.text('上一张'));
    await tester.pump();
    expect(find.text('第一张图'), findsOneWidget);
  });

  // ───────── ④ 关闭三法 ─────────
  testWidgets('④ 关闭一：Esc 关闭', (tester) async {
    const images = [LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: 'A')];
    await _openLightbox(tester, images: images);
    expect(find.byType(ImageLightbox), findsOneWidget);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsNothing);
  });

  testWidgets('④ 关闭二：点背景关闭', (tester) async {
    await tester.binding.setSurfaceSize(const Size(800, 600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    const images = [LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: 'A')];
    await _openLightbox(tester, images: images);
    expect(find.byType(ImageLightbox), findsOneWidget);
    // 点图片两侧的暗区（背景）
    await tester.tapAt(const Offset(20, 250));
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsNothing);
  });

  testWidgets('④ 关闭三：右上角关闭按钮', (tester) async {
    const images = [LightboxImage(url: 'http://127.0.0.1:9/media/j/images/a.png', name: 'A')];
    await _openLightbox(tester, images: images);
    await tester.tap(find.descendant(of: find.byType(ImageLightbox), matching: find.byIcon(Icons.close)));
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsNothing);
  });

  // ───────── ⑤ 另存为：下载接口 URL 正确（含逐段编码）─────────
  testWidgets('⑤ 另存为：调用下载接口 URL 正确（中文逐段编码）', (tester) async {
    final api = Api('http://127.0.0.1:9');
    final url = api.mediaUrl('t5-live', 'images/character-老周.png');
    final images = [LightboxImage(url: url, name: '老周', fileName: 'character-老周.png', downloadUrl: url)];
    String? gotUrl;
    String? gotName;
    await tester.pumpWidget(_host(ImageLightbox(
      images: images,
      saver: (u, n) async {
        gotUrl = u;
        gotName = n;
        return null;
      },
    )));
    await tester.pump();
    await tester.tap(find.text('另存为'));
    await tester.pumpAndSettle();
    // ignore: avoid_print
    print('[⑤] saver url = $gotUrl ; name = $gotName');
    expect(gotUrl, url);
    expect(gotUrl, contains('/media/t5-live/images/'));
    expect(gotUrl, contains('%E8%80%81%E5%91%A8'), reason: '中文文件名必须逐段百分号编码');
    expect(gotName, 'character-老周.png');
    expect(find.text('已取消保存'), findsOneWidget);
  });

  testWidgets('⑤ 另存为：资产集下载地址带 ?download=1（仍逐段编码）', (tester) async {
    final api = Api('http://127.0.0.1:9');
    final dl = api.assetFileUrl('asset-x', download: true);
    String? gotUrl;
    await tester.pumpWidget(_host(ImageLightbox(
      images: [LightboxImage(url: api.assetFileUrl('asset-x'), name: 'x', downloadUrl: dl)],
      saver: (u, n) async {
        gotUrl = u;
        return null;
      },
    )));
    await tester.pump();
    await tester.tap(find.text('另存为'));
    await tester.pumpAndSettle();
    // ignore: avoid_print
    print('[⑤] asset download url = $gotUrl');
    expect(gotUrl, dl);
    expect(gotUrl, contains('/api/assets/asset-x/file?download=1'));
  });

  // ───────── ① 点击即打开：四处入口 ─────────
  testWidgets('① 入口一：资产集网格点缩略图 → 大图组件出现', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final items = [_lib('asset-1', '年轻女人')];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: (kind) async => _libResult(items),
    )));
    await tester.pump();
    await tester.pump();
    expect(find.byType(ImageLightbox), findsNothing);
    await tester.tap(find.byType(NetworkImageBox).first);
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsOneWidget, reason: '点资产集缩略图必须打开大图查看');
    expect(find.text('年轻女人'), findsWidgets);
  });

  testWidgets('① 入口二：任务参考图点缩略图 → 大图组件出现', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final items = [
      AssetItem.fromJson({'type': 'upload', 'typeLabel': '用户上传素材', 'name': 'ref-a.png', 'owner': '', 'usage': '从资产集引用', 'imageId': '', 'file': 'uploads/ref-a.png', 'ready': true, 'bytes': 2048, 'note': '', 'jobId': 'job-x'}),
    ];
    await tester.pumpWidget(_host(AssetLibraryDialog(
      api: Api('http://127.0.0.1:9'), jobId: 'job-x',
      libraryLoader: (kind) async => _libResult(const []),
      jobLoader: () async => AssetResult(count: items.length, items: items, note: ''),
    )));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('任务参考图'));
    await tester.pumpAndSettle();
    await tester.tap(find.byType(NetworkImageBox).first);
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsOneWidget, reason: '任务参考图缩略图必须能打开大图查看');
  });

  testWidgets('① 入口三：段视图参考图点缩略图 → 大图组件出现', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 1400));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SegmentsView(
      job: _job([_ref('character', '老周', 'images/character-老周.png')]),
      api: Api('http://127.0.0.1:9'), dir: '', loading: false, error: '', onCancel: () {}, onChanged: () async {},
    ))));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    await tester.tap(find.byType(NetworkImageBox).first);
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsOneWidget, reason: '段视图参考图缩略图必须能打开大图查看');
  });

  testWidgets('① 入口四：新建任务「从资产集选图」点缩略图 → 大图组件出现（且不影响选中）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final items = [_lib('asset-1', '年轻女人')];
    await tester.pumpWidget(_host(NewJobDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: () async => _libResult(items),
    )));
    await tester.pump();
    await tester.tap(find.text('从资产集选图'));
    await tester.pumpAndSettle();
    await tester.tap(find.byType(NetworkImageBox).first);
    await tester.pumpAndSettle();
    expect(find.byType(ImageLightbox), findsOneWidget, reason: '选图缩略图必须能打开大图查看');
    // 关闭后：点图片仍是「预览」语义（未被选中），点卡片其余处才＝选中——不矛盾
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.textContaining('已选 0 张'), findsOneWidget, reason: '点缩略图是预览、不改变选中');
    await tester.tap(find.text('年轻女人'));
    await tester.pump();
    expect(find.textContaining('已选 1 张'), findsOneWidget, reason: '点卡片其余处仍＝选中（行为未退化）');
  });
}
