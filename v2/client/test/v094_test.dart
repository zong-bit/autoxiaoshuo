// v0.9.4 断言：
//   ① agent 会话：打开即停在最新（底部）；追加新消息后仍跟随在底部；
//      模拟用户上滚 → 停跟随且出现「回到最新」按钮；点它 → 回底部。
//   ② 「介入」聊天窗：发送走既有 directive 接口（POST /api/jobs/<id>/directives）；
//      成功后出现**如实**文案「已送达，将在下一轮交给总控」；渲染列表同时有「你」与「导演（总控）」两侧；
//      总控未运行时发送 → 出现如实文案「当前未运行…指令已记录」。
//   ②″ 聊天窗轮询自适应（v0.9.7）：连续无新内容降频；有新内容立即恢复基准；
//      窗口不可见/已关闭不轮询；基准间隔来自设置 ui.intervenePollSeconds。
//
// 说明：聊天窗的联网断言用**纯 test**（不含 testWidgets）真起一个本地 HttpServer，证明客户端真的打到
// `/api/jobs/<id>/directives`（GET+POST）；widget 层用**注入 Api**（子类 override）避免 flutter_test 的
// fake-async 卡住真实 I/O（既有约定，见 server_address_test.dart）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/widgets/intervene_chat.dart';
import 'package:xiaoshuo_v2_client/widgets/sessions_panel.dart';

// ───────────────────────── ① 会话滚动 ─────────────────────────

String _longText() => List.filled(30, '内容').join();

List<SessionEntry> _entries(int n) => [
      for (var i = 0; i < n; i += 1)
        SessionEntry(role: 'assistant', at: '2026-10-06T10:${i.toString().padLeft(2, '0')}:00+08:00', text: '第 $i 条：${_longText()}'),
    ];

Widget _sessionHost(List<SessionEntry> entries) => MaterialApp(
      home: Scaffold(
        body: SizedBox(
          width: 900,
          height: 380,
          child: SessionsPanel(
            hasJob: true,
            agents: [AgentInfo(id: 'conductor', entries: entries.length, chars: 1, lastAt: 'x', lastRole: 'assistant', lastText: 'x')],
            selectedAgent: 'conductor',
            entries: entries,
            agentsLoading: false,
            agentsError: '',
            entriesLoading: false,
            entriesError: '',
            onSelectAgent: (_) {},
            onRefresh: () {},
          ),
        ),
      ),
    );

ScrollableState _messagesScrollable(WidgetTester tester) => tester.state<ScrollableState>(
      find.descendant(of: find.byKey(const Key('session-messages')), matching: find.byType(Scrollable)).first,
    );

bool _atBottom(WidgetTester tester) {
  final p = _messagesScrollable(tester).position;
  return p.maxScrollExtent - p.pixels <= 1;
}

// ───────────────────────── ② 聊天窗 ─────────────────────────

Job _job({bool running = false}) => Job.fromJson({
      'id': 'job-1',
      'mtime': '2026-10-06T10:00:00+08:00',
      'hasStory': true,
      'sessionCount': 1,
      'segmented': true,
      'segmentError': '',
      'videoCount': 0,
      'running': running,
      'segments': const [],
      'stopReason': {'running': running, 'stopped': true, 'code': 'stopped', 'label': '连续无进展', 'reason': '连续 6 轮没有新的结构性进展', 'at': '2026-10-06T09:00:00+08:00'},
      'attention': [
        {'kind': 'conductor-escalated', 'at': '2026-10-06T09:00:00+08:00', 'segment': null, 'text': '连续无进展，需要人工决定'},
      ],
      'directives': {'count': 0, 'pendingCount': 0, 'items': const []},
    });

const _directive = {'id': 'd1', 'text': '这一段白天改成夜里', 'at': '2026-10-06T10:00:00+08:00', 'by': 'user', 'consumedAt': ''};
const _conductorSay = '{"say":"先起三张表","calls":[{"tool":"call_agent","args":{"role":"roles"}}],"done":false}';

/// 注入式 Api：只 override 聊天窗用到的方法，记录 addDirective 的入参（＝调用的是 directive 接口）。
class _FakeApi extends Api {
  _FakeApi({required this.running, this.settingsPollSeconds}) : super('http://127.0.0.1:0');
  final bool running;
  /// 假设置里 ui.intervenePollSeconds 的值（null＝不给）。
  final int? settingsPollSeconds;
  final List<String> posted = [];
  int directiveCalls = 0; // 轮询次数（directives 被调了几次）
  int contentVersion = 0; // 改它＝「有新内容」（text 变了 → 结构签名变了）

  @override
  Future<Map<String, dynamic>> getSettings() async => {
        'settings': {'ui': {'intervenePollSeconds': settingsPollSeconds ?? 4}},
        'sources': const {},
        'meta': const {},
      };

  @override
  Future<DirectivesResult> directives(String jobId) async {
    directiveCalls += 1;
    // contentVersion=0 → 与原断言一致的原文；改它（>0）＝出现「新内容」（text 变 → 结构签名变）。
    final text = contentVersion == 0 ? '这一段白天改成夜里' : '这一段白天改成夜里-v$contentVersion';
    return DirectivesResult(
      count: 1,
      pendingCount: 1,
      items: [JobDirective.fromJson({'id': 'd1', 'text': text, 'at': '2026-10-06T10:00:00+08:00', 'by': 'user', 'consumedAt': ''})],
    );
  }

  @override
  Future<SessionResult> session(String jobId, String agent) async => SessionResult(
        entries: [SessionEntry(role: 'assistant', at: '2026-10-06T10:01:00+08:00', text: _conductorSay)],
        badLines: 0,
        missing: false,
      );

  @override
  Future<Job> job(String jobId) async => _job(running: running);

  @override
  Future<Map<String, dynamic>> addDirective(String jobId, String text) async {
    posted.add('$jobId|$text');
    return {'ok': true, 'running': running, 'note': running ? '指令已落盘：下一轮总控输入会带上它' : '任务当前没在跑：指令已存着'};
  }
}

Future<void> _pumpChat(WidgetTester tester, Api api, Job job, {int pollSeconds = 4}) async {
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: InterveneChatDialog(api: api, job: job, pollSeconds: pollSeconds))));
  for (var i = 0; i < 4; i += 1) {
    await tester.pump();
  }
}

void main() {
  // ── ① 会话默认看最新 + 跟随 ──
  testWidgets('会话：打开在底部 / 追加后仍在底部 / 上滚停跟随并出现「回到最新」→ 点它回底部', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 420));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    // ⓵ 初始打开：应在底部（最新一条）
    await tester.pumpWidget(_sessionHost(_entries(25)));
    await tester.pump();
    await tester.pump();
    expect(_atBottom(tester), isTrue, reason: '初始打开后滚动位置应在底部（最新一条）');
    var s = _messagesScrollable(tester).position;
    debugPrint('[verify-①] 初始打开：pixels=${s.pixels} / maxScrollExtent=${s.maxScrollExtent}');

    // ⓶ 追加新消息：仍跟随在底部
    await tester.pumpWidget(_sessionHost(_entries(30)));
    await tester.pump();
    await tester.pump();
    expect(_atBottom(tester), isTrue, reason: '追加新消息后应仍跟随在底部');
    s = _messagesScrollable(tester).position;
    debugPrint('[verify-①] 追加新消息：pixels=${s.pixels} / maxScrollExtent=${s.maxScrollExtent}');

    // ⓷ 模拟用户上滚 → 停跟随 + 出现「回到最新」
    final rect = tester.getRect(find.byKey(const Key('session-messages')));
    await tester.dragFrom(Offset(rect.right - 6, rect.center.dy), const Offset(0, 500));
    await tester.pump();
    expect(_atBottom(tester), isFalse, reason: '上滚后不应在底部');
    expect(find.textContaining('回到最新'), findsOneWidget, reason: '停跟随后应出现「回到最新」按钮');
    s = _messagesScrollable(tester).position;
    debugPrint('[verify-①] 用户上滚后：pixels=${s.pixels} / maxScrollExtent=${s.maxScrollExtent}（停跟随、「回到最新」已出现）');

    // ⓸ 点「回到最新」→ 回底部并恢复跟随（按钮消失）
    await tester.tap(find.textContaining('回到最新'));
    await tester.pump();
    await tester.pump();
    expect(_atBottom(tester), isTrue, reason: '点「回到最新」后应回到底部');
    expect(find.textContaining('回到最新'), findsNothing, reason: '恢复跟随后按钮应消失');
    s = _messagesScrollable(tester).position;
    debugPrint('[verify-①] 点「回到最新」后：pixels=${s.pixels} / maxScrollExtent=${s.maxScrollExtent}（已恢复跟随）');
  });

  // ── ② 聊天窗：合成对话（两侧）+ 发送如实 ──
  test('对话合并：用户指令（你）与总控回应（导演）按时间合成，两侧都在', () {
    final convo = buildConversation(
      directives: [JobDirective.fromJson(Map<String, dynamic>.from(_directive))],
      conductorEntries: [SessionEntry(role: 'assistant', at: '2026-10-06T10:01:00+08:00', text: _conductorSay)],
    );
    expect(convo.length, 2);
    expect(convo.any((m) => m.isYou), isTrue, reason: '有「你」这一侧');
    expect(convo.any((m) => !m.isYou), isTrue, reason: '有「导演」这一侧');
    expect(convo.first.isYou, isTrue, reason: '10:00 的指令排在 10:01 的回应之前');
    expect(convo.last.headline.contains('先起三张表'), isTrue, reason: '导演回应用人话呈现');
  });

  testWidgets('聊天窗：两侧气泡都在；回车发送 → 调 directive 接口并出现「已送达，将在下一轮交给总控」', (tester) async {
    final api = _FakeApi(running: true);
    await _pumpChat(tester, api, _job(running: true));

    // 两侧气泡
    expect(find.text('你'), findsOneWidget, reason: '有「你」侧气泡标签');
    expect(find.text('导演（总控）'), findsOneWidget, reason: '有「导演」侧气泡标签');
    expect(find.textContaining('这一段白天改成夜里'), findsOneWidget, reason: '「你」发的指令在对话里');
    expect(find.textContaining('先起三张表'), findsOneWidget, reason: '导演的回应用人话在对话里');

    // 回车发送
    await tester.enterText(find.byKey(const Key('chat-input')), '把第 2 段改成雨夜');
    await tester.testTextInput.receiveAction(TextInputAction.send);
    await tester.pump();
    await tester.pump();

    expect(api.posted, contains('job-1|把第 2 段改成雨夜'), reason: '发送调用的是 directive 接口（带 jobId + 原文）');
    expect(find.textContaining('已送达'), findsOneWidget);
    expect(find.textContaining('下一轮交给总控'), findsOneWidget);
    expect(find.textContaining('已完成'), findsNothing, reason: '不许把「已送达」说成「已完成」');

    await tester.pumpWidget(const SizedBox()); // 关闭：dispose 取消轮询定时器
  });

  testWidgets('聊天窗：总控未运行时也能发 → 出现「当前未运行…指令已记录」的如实文案', (tester) async {
    final api = _FakeApi(running: false);
    await _pumpChat(tester, api, _job(running: false));

    expect(find.textContaining('总控当前未运行'), findsWidgets, reason: '未运行时状态如实显示');

    await tester.enterText(find.byKey(const Key('chat-input')), '先停下等我确认');
    await tester.testTextInput.receiveAction(TextInputAction.send);
    await tester.pump();
    await tester.pump();

    expect(api.posted, contains('job-1|先停下等我确认'), reason: '未运行时发送仍走 directive 接口（落盘）');
    expect(find.textContaining('当前未运行'), findsWidgets);
    expect(find.textContaining('指令已记录'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  // ── ②′ 真起本地服务端：证明客户端真的打到 directive 接口（GET+POST） ──
  test('directive 接口真跑：POST 落盘 + GET 读回（客户端 URL/解析对得上）', () async {
    final hits = <String>[];
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      hits.add('${req.method} ${req.uri.path}');
      req.response.headers.contentType = ContentType.json;
      Map<String, dynamic> body;
      if (req.method == 'POST') {
        body = {'ok': true, 'running': false, 'jobId': 'job-1', 'note': '任务当前没在跑：指令已存着'};
      } else if (req.uri.path.endsWith('/sessions/conductor')) {
        body = {'ok': true, 'entries': [{'role': 'assistant', 'at': '2026-10-06T10:01:00+08:00', 'text': _conductorSay}], 'badLines': [], 'missing': false};
      } else {
        body = {'ok': true, 'count': 1, 'pendingCount': 1, 'directives': [_directive]};
      }
      req.response.write(jsonEncode(body));
      await req.response.close();
    });
    final prev = HttpOverrides.current;
    HttpOverrides.global = null; // 关掉 flutter_test 的 400 桩，真连本地端口
    addTearDown(() {
      HttpOverrides.global = prev;
      server.close(force: true);
    });

    final api = Api('http://127.0.0.1:${server.port}');
    final res = await api.addDirective('job-1', '改成夜里');
    expect(res['ok'], true);
    expect(res['running'], false, reason: '未运行如实回');

    final dirs = await api.directives('job-1');
    expect(dirs.items.single.text, '这一段白天改成夜里');

    final sess = await api.session('job-1', 'conductor');
    expect(sess.entries.single.role, 'assistant');

    expect(hits, contains('POST /api/jobs/job-1/directives'));
    expect(hits, contains('GET /api/jobs/job-1/directives'));
    expect(hits, contains('GET /api/jobs/job-1/sessions/conductor'));
    debugPrint('[verify] directive 接口真跑命中：$hits');
  });

  // ── ②″ 轮询自适应（唯一一份实现，在 widgets/intervene_chat.dart）──
  testWidgets('轮询：连续无新内容 → 降频（10 秒内调用次数明显少于定频）', (tester) async {
    final api = _FakeApi(running: false);
    await _pumpChat(tester, api, _job(), pollSeconds: 1);
    expect(api.directiveCalls, greaterThanOrEqualTo(1), reason: '打开会先拉一次');
    for (var i = 0; i < 10; i += 1) {
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
    }
    final calls = api.directiveCalls;
    debugPrint('[verify-②] 轮询自适应（基准 1s，内容不变，10s 内）：directives 调用 $calls 次（定频应为 11 次）');
    expect(calls, lessThanOrEqualTo(8), reason: '降频后 10 秒内调用次数应明显少于定频（≈11 次）');
    expect(calls, greaterThanOrEqualTo(5), reason: '仍应持续轮询（不是停了）');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('轮询：一旦有新内容 → 立即恢复到基准间隔（不等 15s 封顶）', (tester) async {
    final api = _FakeApi(running: false);
    await _pumpChat(tester, api, _job(), pollSeconds: 2);
    for (var i = 0; i < 8; i += 1) {
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
    }
    final before = api.directiveCalls;
    api.contentVersion = 99; // 出现新内容
    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
    debugPrint('[verify-②] 有新内容后：$before → ${api.directiveCalls}（基准 2s，3s 内应恢复轮询）');
    expect(api.directiveCalls, greaterThan(before), reason: '有新内容后应尽快再拉一次');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('轮询：窗口不可见（生命周期非 resumed）→ 停止；回到前台 → 恢复', (tester) async {
    final api = _FakeApi(running: false);
    await _pumpChat(tester, api, _job(), pollSeconds: 1);
    // 合法状态迁移到 paused（resumed→inactive→hidden→paused），再回到 resumed。
    for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await tester.pump();
    final pausedAt = api.directiveCalls;
    for (var i = 0; i < 20; i += 1) {
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
    }
    debugPrint('[verify-②] 不可见（paused）20s：directives 调用 $pausedAt → ${api.directiveCalls}（应不变）');
    expect(api.directiveCalls, pausedAt, reason: '不可见时不轮询');
    for (final s in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    await tester.pump();
    debugPrint('[verify-②] 回到前台后：directives 调用 ${api.directiveCalls}');
    expect(api.directiveCalls, greaterThan(pausedAt), reason: '回到前台恢复轮询');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('轮询：窗口关闭（dispose）→ 停止轮询', (tester) async {
    final api = _FakeApi(running: false);
    await _pumpChat(tester, api, _job(), pollSeconds: 1);
    await tester.pumpWidget(const SizedBox()); // 关闭
    final closedAt = api.directiveCalls;
    for (var i = 0; i < 10; i += 1) {
      await tester.pump(const Duration(seconds: 1));
    }
    debugPrint('[verify-②] 关闭后 10s：directives 调用 $closedAt → ${api.directiveCalls}（应不变）');
    expect(api.directiveCalls, closedAt, reason: '关闭后不再轮询');
  });

  testWidgets('轮询：频率来自设置 ui.intervenePollSeconds（可配）', (tester) async {
    final api2 = _FakeApi(running: false, settingsPollSeconds: 2);
    await _pumpChat(tester, api2, _job(), pollSeconds: 0); // 0＝读服务端设置
    final boot = api2.directiveCalls;
    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
    debugPrint('[verify-②] 设置=2s：调用 $boot → ${api2.directiveCalls}（3s 内应 ≥1 次 tick）');
    expect(api2.directiveCalls, greaterThan(boot), reason: '基准间隔取自设置（2 秒）');
    await tester.pumpWidget(const SizedBox());

    final api4 = _FakeApi(running: false, settingsPollSeconds: 4);
    await _pumpChat(tester, api4, _job(), pollSeconds: 0);
    final boot4 = api4.directiveCalls;
    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
    debugPrint('[verify-②] 设置=4s：调用 $boot4 → ${api4.directiveCalls}（3s 内应仍为 1 次，未到间隔）');
    expect(api4.directiveCalls, boot4, reason: '4 秒基准：3 秒内不该 tick');
    await tester.pumpWidget(const SizedBox());
  });
}
