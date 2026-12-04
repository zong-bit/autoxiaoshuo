// v0.9.10 断言：agent 名称**唯一一份实现**（names.dart）+ 全部汉化 + 关键界面不露裸 id。
//
// 用户原话（2026-10-06）：「**好几个 agent 名称也没有汉化呢，你这是非要我一个个点吗？**」
// → 凡是显示 agent 标识的地方都走 names.dart 的 agentName()；这里把"不用一个个点"钉成断言：
//   ① 服务端**真实会出现**的 agent id 集合 → 全部有中文名（agentName(id) != id）；
//   ② 会话文件名形态（':'→'_'，如 qc_extract）同样汉化（服务端 paths.js:safeName 把 ':' 写成 '_'）；
//   ③ 客户端**只存在一份**名称表（qc_mapper.dart 不再自带 'qc:' 字面量表，且改调 agentName）；
//   ④ 关键界面文案（会话列表项 / 来源标签 / 段卡片「处理链」弹窗）中文名为主、不出现裸 id。
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/log_mapper.dart';
import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/names.dart';
import 'package:xiaoshuo_v2_client/session_mapper.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';
import 'package:xiaoshuo_v2_client/widgets/sessions_panel.dart';

// 服务端**真实会出现的** agent id 集合（逐一对齐，改服务端注册表时这里同步）：
//   · lib/tools.js  SUB_AGENTS 的键：roles / scenes / props / segment / enrich / script / style / sound / dialogue
//   · lib/materials.js 内容/结构两步：<表>:content / <表>:struct
//   · lib/tools.js  callAgent 专属分派：enrich / transitions / sound:patch
//   · lib/qc.js     QC_AGENTS：qc:extract / qc:segment
//   · lib/qcVideo.js qc:video；lib/qcImage.js qc:image / qc:transitions
//   · lib/agentContext.js CONDUCTOR_AGENT_ID：conductor
//   · 媒体层（lib/media.js，call_media 的日志/会话标识）：media
//   · 3D 预演流水线：previs:inventory / previs:space / previs:qc / previs:shots / previs:shots.review /
//     previs:video.scene / previs:video.performance / previs:video.voice / previs:video.assemble
const List<String> kServerAgentIds = [
  'roles', 'scenes', 'props', 'segment', 'enrich', 'script', 'style', 'sound', 'dialogue',
  'roles:content', 'roles:struct', 'scenes:content', 'scenes:struct', 'props:content', 'props:struct',
  'transitions', 'sound:patch',
  'qc:extract', 'qc:segment', 'qc:video', 'qc:image', 'qc:transitions',
  'conductor', 'media',
  'previs:inventory', 'previs:space', 'previs:qc', 'previs:shots', 'previs:shots.review',
  'previs:video.scene', 'previs:video.performance', 'previs:video.voice', 'previs:video.assemble',
];

Widget _host(Widget child) => MaterialApp(home: Scaffold(body: SizedBox(width: 1000, height: 700, child: child)));

String _plain(Widget w) => w is Text ? (w.data ?? w.textSpan?.toPlainText() ?? '') : '';
List<String> _texts(WidgetTester t) => t.widgetList<Text>(find.byType(Text)).map(_plain).toList();

void main() {
  test('① 服务端真实 agent id 全部已汉化（agentName(id) != id）', () {
    final table = <String, String>{};
    final missing = <String>[];
    for (final id in kServerAgentIds) {
      final name = agentName(id);
      table[id] = name;
      if (name == id) missing.add(id);
    }
    // ignore: avoid_print
    print('[verify-①] agentName 结果：${table.entries.map((e) => '${e.key}→${e.value}').join('，')}');
    expect(missing, isEmpty, reason: '这些 id 还没汉化：$missing');
  });

  test('② 会话文件名形态（id 里的 ":" 变 "_"）同样汉化', () {
    expect(agentName('qc_extract'), '提取质检');
    expect(agentName('qc_segment'), '段产物质检');
    expect(agentName('qc_video'), '成片校验');
    expect(agentName('qc_image'), '参考图质检');
    expect(agentName('qc_transitions'), '转场质检');
    expect(agentName('sound_patch'), '声线修补');
    // 内容/结构两步（materials.js）与 3D 预演流水线
    expect(agentName('roles_struct'), '角色·结构');
    expect(agentName('scenes_content'), '场景·内容');
    expect(agentName('previs_space'), '3D 空间与机位');
    expect(agentName('previs_inventory'), '预演清单');
    expect(agentName('previs_qc'), '白模质检');
    expect(agentName('previs_shots'), '预演镜头方案');
    // 会话文件带运行 id 尾巴（previs:video.assemble:<runTag> → previs_video.assemble_mv…）
    expect(agentName('previs_video.assemble_mvl36kf2hhzq'), '预演·出片提示词');
    expect(agentName('previs_video.voice_mvl36kf2hhzq'), '预演·声线台词');
    expect(agentName('previs_shots.review_mvktky2zb8k3'), '预演镜头评审');
    // 多方案会话：每套方案一个会话文件
    expect(agentName('previs_shots_2_mvl54iwubu3m'), '预演镜头方案（第 2 套）');
    // 认不出的仍如实原样（不假装认识、不编中文）
    expect(agentName('weird-role'), 'weird-role');
    expect(agentName('qc_unknown'), 'qc_unknown');
  });

  test('④ 运行日志：预演/模型/单步/待办/段循环都翻人话（不出现「未识别的日志类型」）', () {
    final space = translateLogLine({'type': 'previs', 'agent': 'previs:space', 'scene': '停尸场拆解间', 'phase': 'start', 'images': 1});
    final stage = translateLogLine({'type': 'previs', 'agent': 'previs:video.assemble', 'scene': '停尸场拆解间', 'segment': 2, 'phase': 'stage-start', 'stage': 'voice'});
    final pick = translateLogLine({'type': 'previs', 'scene': '停尸场拆解间', 'segment': 2, 'phase': 'auto-pick', 'picked': 2, 'byReview': true});
    final llm = translateLogLine({'type': 'llm', 'agent': 'conductor', 'round': 1, 'phase': 'request', 'model': 'm', 'chars': 100});
    final step = translateLogLine({'type': 'step', 'phase': 'run', 'step': 'previs:scenes', 'label': '3D 场景图收表'});
    final issue = translateLogLine({'type': 'issue', 'phase': 'logged', 'kind': 'agent', 'status': 'open', 'what': 'x'});
    final cycle = translateLogLine({'type': 'cycle', 'phase': 'blocked', 'segment': 1, 'stage': 'qc:segment', 'error': 'x'});
    for (final l in [space, stage, pick, llm, step, issue, cycle]) {
      expect(l.headline.contains('未识别的日志类型'), isFalse, reason: '应已翻译：${l.headline}');
    }
    expect(stage.headline, contains('声线台词'));
    expect(space.headline, contains('3D 空间与机位'));
    expect(pick.headline, contains('评审推荐'));
    expect(step.headline, contains('3D 场景图收表'));
    expect(issue.headline, contains('智能体·待处理'));
  });

  test('③ 只存在一份名称表：qc_mapper.dart 不再自带 qc 名称映射', () {
    final src = File('lib/qc_mapper.dart').readAsStringSync();
    expect(RegExp(r"'qc:[a-z]+'\s*:").hasMatch(src), isFalse,
        reason: "qc_mapper.dart 不该再有 'qc:xx': '…' 名称表（应取 names.dart）");
    expect(src.contains('_qcShortLabels'), isFalse, reason: '重复的短标签表必须删掉');
    expect(src.contains('agentName('), isTrue, reason: '应改调 names.dart 的 agentName()');
  });

  test('③ 名称中文串只以字面量出现在 names.dart（无第二份表）', () {
    final hits = <String>[];
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>()) {
      if (!f.path.endsWith('.dart')) continue;
      if (f.readAsStringSync().contains("'段产物质检'")) hits.add(f.path);
    }
    expect(hits.length, 1, reason: '「段产物质检」字面量应只出现在一处（names.dart），实为：$hits');
    expect(hits.single.replaceAll('\\', '/').endsWith('lib/names.dart'), isTrue);
  });

  test('① 会话消息 / 日志里的质检名也走同一份表（中文名，不再是裸 id / 旧译名）', () {
    final viaSegment = renderSessionEntry(agent: 'qc_segment', role: 'assistant',
        text: '{"verdict":"fixed","fixes":[{"target":"section","section":"summary","value":"改好的摘要"}],"escalations":[]}');
    expect(viaSegment.headline, contains('段产物质检'));
    expect(viaSegment.headline, isNot(contains('段质检')));
    expect(viaSegment.headline, isNot(contains('qc_segment')));

    final viaExtract = renderSessionEntry(
        agent: 'qc:extract', role: 'assistant', text: '{"verdict":"pass","fixes":[],"escalations":[]}');
    expect(viaExtract.headline, contains('提取质检'));

    final log = translateLogLine({'type': 'qc', 'agent': 'qc:segment', 'phase': 'start'});
    expect(log.headline, contains('段产物质检'));
    expect(log.headline, isNot(contains('qc:segment')));
  });

  test('④ 运行日志行：agent 一律中文名，不出现裸 id', () {
    final lines = [
      translateLogLine({'type': 'call_agent', 'agent': 'qc:segment', 'phase': 'start', 'round': 1, 'task': 'x'}),
      translateLogLine({'type': 'call_agent', 'agent': 'roles', 'phase': 'done', 'round': 1, 'output': 'roles.json', 'count': 2, 'elapsedMs': 1000}),
      translateLogLine({'type': 'session-turn', 'agent': 'enrich', 'round': 1, 'ok': true, 'replyChars': 10}),
      translateLogLine({'type': 'session-turn', 'agent': 'sound:patch', 'round': 1, 'ok': true, 'replyChars': 10}),
      translateLogLine({'type': 'conductor', 'phase': 'action', 'turn': 1, 'calls': [{'tool': 'call_agent', 'args': {'role': 'transitions'}}]}),
      translateLogLine({'type': 'agent-tool', 'tool': 'read_session', 'agent': 'qc:video', 'ok': true, 'entries': 3}),
    ];
    for (final l in lines) {
      for (final id in ['qc:segment', 'qc:video', 'enrich', 'sound:patch', 'transitions']) {
        expect(l.headline.contains(id), isFalse, reason: '日志人话不该含裸 id「$id」：${l.headline}');
      }
    }
  });

  testWidgets('④ 会话列表项 / 来源标签：中文名为主，不出现裸 id（含会话文件名形态）', (tester) async {
    await tester.pumpWidget(_host(SessionsPanel(
      hasJob: true,
      agents: [
        AgentInfo(id: 'qc_extract', entries: 1, chars: 10, lastAt: 'x', lastRole: 'assistant', lastText: 'x'),
        AgentInfo(id: 'enrich', entries: 1, chars: 10, lastAt: 'x', lastRole: 'assistant', lastText: 'x'),
        AgentInfo(id: 'conductor', entries: 1, chars: 10, lastAt: 'x', lastRole: 'assistant', lastText: 'x'),
      ],
      selectedAgent: 'qc_extract',
      entries: [
        SessionEntry(role: 'assistant', at: '2026-10-06T10:00:00+08:00', text: '{"verdict":"pass","fixes":[],"escalations":[]}'),
      ],
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();

    final texts = _texts(tester);
    expect(texts.any((s) => s.contains('提取质检')), isTrue, reason: '会话文件名形态 qc_extract 应显示中文名');
    expect(texts.any((s) => s.contains('段内细化')), isTrue);
    expect(texts.any((s) => s.contains('总控（导演）')), isTrue);
    for (final id in ['qc_extract', 'qc:extract', 'enrich', 'conductor']) {
      expect(texts.any((s) => s.contains(id)), isFalse, reason: '会话面板不该出现裸 id「$id」');
    }
  });

  testWidgets('④ 段卡片「处理链」弹窗：中文名为主，原始 id 只作附注（不裸露）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1400, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final job = Job.fromJson({
      'id': 'job-1', 'mtime': '2026-10-06T10:00:00+08:00', 'hasStory': true, 'sessionCount': 1,
      'segmented': true, 'segmentError': '', 'videoCount': 0, 'running': false, 'segments': [
        {
          'index': 1, 'scene': '酸雨下的巷子', 'estSeconds': 15, 'stage': 'video', 'stageLabel': '已出片',
          'step': 'x', 'has': {'prompt': true, 'video': true, 'tail': false, 'refsReady': true},
          'files': {}, 'images': [],
        },
      ],
      'handling': [
        {
          'segment': 1, 'agent': 'qc:video', 'status': 'escalated', 'targetLabel': '第 1 段正片',
          'summary': 's', 'verdictAt': '2026-10-06T04:00:00', 'escalations': [],
          'reout': {'done': false, 'ok': false, 'count': 0, 'at': '', 'detail': ''},
        },
      ],
    });
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SegmentsView(
      job: job, api: Api('http://127.0.0.1:9'), dir: '', loading: false, error: '', onCancel: () {}, onChanged: () async {},
    ))));
    await tester.pump();
    await tester.tap(find.textContaining('处理链 1 条'));
    await tester.pump();
    await tester.pump();

    final texts = _texts(tester);
    expect(texts.any((s) => s.contains('成片校验')), isTrue, reason: '处理链里应显示中文名');
    for (final t in texts) {
      expect(t.contains('qc:video'), isFalse, reason: '默认界面不显示原始 id（只在 tooltip 里）：$t');
    }
  });
}
