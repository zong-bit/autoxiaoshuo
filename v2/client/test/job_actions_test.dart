// 0.8.4 任务视图顶部（任务动作）断言：
//   ① 停止原因 + 「继续任务」+「对话」都显示（服务端给的只读汇总如实上屏）；
//   ② 正文起始时间：指定显示「夜晚（用户指定）」/ 未指定显示「未指定（不会默认昼夜）」；
//   ③ 待处置事项（升级事件）如实显示条数；
//   ④ 模型：Job.fromJson 解析 storyStartTime / stopReason / directives / attention；
//   ⑤ 续跑失败**如实提示**（服务端原话直接显示，不造成功）。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/job_actions.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';

Job _job({String startTime = '', bool running = false, bool stopped = true, List<Map<String, dynamic>> att = const [], int pending = 0}) =>
    Job.fromJson({
      'id': 'job-1',
      'mtime': '2026-10-05T02:00:00+08:00',
      'hasStory': true,
      'sessionCount': 1,
      'segmented': true,
      'segmentError': '',
      'videoCount': 0,
      'running': running,
      'segments': [
        {
          'index': 1, 'scene': '酸雨下的巷子', 'estSeconds': 15,
          'stage': 'refined', 'stageLabel': '已细化·待出片', 'step': '已细化·待出片',
          'has': {'prompt': true, 'video': false, 'tail': false, 'refsReady': true},
          'files': {}, 'images': [],
        },
      ],
      'storyStartTime': startTime,
      'storyStartTimeSpecified': startTime.isNotEmpty,
      'stopReason': {'running': running, 'stopped': stopped, 'code': 'stopped', 'label': '连续无进展', 'reason': '连续 6 轮没有新的结构性进展', 'at': '2026-10-05T01:00:00+08:00'},
      'directives': {'count': pending, 'pendingCount': pending, 'items': []},
      'attention': att,
    });

Future<void> _pump(WidgetTester tester, Job job) async {
  await tester.binding.setSurfaceSize(const Size(1400, 1200));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: SegmentsView(
    job: job,
    api: Api('http://127.0.0.1:9'),
    dir: '',
    loading: false,
    error: '',
    onCancel: () {},
    onChanged: () async {},
  ))));
  await tester.pump();
}

void main() {
  test('④ Job.fromJson 解析 起始时间/停止原因/人工指令/待处置事项', () {
    final job = _job(startTime: '夜晚', pending: 2, att: [
      {'kind': 'conductor-escalated', 'at': '2026-10-05T01:00:00+08:00', 'segment': null, 'text': '连续无进展'},
    ]);
    expect(job.storyStartTime, '夜晚');
    expect(job.storyStartTimeSpecified, true);
    expect(job.stopReason?.label, '连续无进展');
    expect(job.stopReason?.stopped, true);
    expect(job.pendingDirectiveCount, 2);
    expect(job.attention.length, 1);
    expect(job.attention.first.kind, 'conductor-escalated');
  });

  testWidgets('① 停止原因 + 继续任务 + 对话 都显示（未运行）', (tester) async {
    await _pump(tester, _job());
    expect(find.textContaining('停止原因：连续无进展'), findsOneWidget);
    expect(find.textContaining('继续任务'), findsWidgets);
    expect(find.textContaining('对话'), findsWidgets);
  });

  testWidgets('② 起始时间：未指定 vs 指定（用户指定）', (tester) async {
    await _pump(tester, _job());
    expect(find.textContaining('正文起始时间：未指定'), findsOneWidget);
    expect(find.textContaining('不会默认昼夜'), findsOneWidget);

    await _pump(tester, _job(startTime: '夜晚'));
    expect(find.textContaining('正文起始时间：夜晚（用户指定）'), findsOneWidget);
  });

  testWidgets('③ 待处置事项条数如实上屏', (tester) async {
    await _pump(tester, _job(att: [
      {'kind': 'qc-escalation', 'at': '2026-10-05T01:00:00+08:00', 'segment': 3, 'text': '[rerun:extract] 缺场景图'},
    ]));
    expect(find.textContaining('待处置事项 1 条'), findsOneWidget);
  });

  testWidgets('⑤ 续跑失败如实提示（服务端不可达原话直接显示）', (tester) async {
    // 直接调 job_actions 的续跑流程（api 指向不可达地址）→ 必须弹「续跑失败」而非假装成功。
    late BuildContext ctx;
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: Builder(builder: (c) { ctx = c; return const SizedBox(); }))));
    final ok = await resumeJobFlow(ctx, Api('http://127.0.0.1:9'), _job());
    await tester.pump();
    expect(ok, false);
    expect(find.textContaining('续跑失败'), findsOneWidget);
  });
}
