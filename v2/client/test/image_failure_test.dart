// 0.7.8 ④ 失败如实：把**不存在**的图 URL 喂给图片组件（NetworkImageBox，唯一一份实现），
// 断言界面显示「图片加载失败」+ 该图 URL + 错误原因——**不许静默留白**。
// 单独成文件：本文件含 testWidgets，flutter_test 会全局接管 HttpClient（真请求被替换成 400 桩），
// 正好用来稳定触发加载失败；需要真联网的 URL 编码测试不放在这里。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/widgets/common.dart';

void main() {
  testWidgets('④ 图片加载失败：显示「图片加载失败」+ URL + 错误原因（不静默留白）', (tester) async {
    // 用一个「存在但取不到」的 URL（端口 9 无服务；测试环境更会直接 400）
    final url = Api('http://127.0.0.1:9').mediaUrl('t5-live', 'images/不存在-xyz.png');
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: Center(child: SizedBox(width: 160, height: 160, child: NetworkImageBox(url)))),
    ));
    await tester.pump(); // 触发加载
    await tester.pump(const Duration(milliseconds: 100)); // 让失败回调落地
    final texts = tester
        .widgetList<Text>(find.descendant(of: find.byType(NetworkImageBox), matching: find.byType(Text)))
        .map((t) => t.data ?? '')
        .toList();
    // ignore: avoid_print
    print('[④] errorBuilder 文案 = $texts');
    expect(texts.length, 3, reason: '标题 + URL + 原因，三段都要有');
    expect(texts[0], '图片加载失败');
    expect(texts[1], contains('/media/t5-live/images/'), reason: '必须显示是哪张图（URL）');
    expect(texts[1], contains('xyz.png'));
    expect(texts[2], isNotEmpty, reason: '必须显示错误原因，不许留白');
  });
}
