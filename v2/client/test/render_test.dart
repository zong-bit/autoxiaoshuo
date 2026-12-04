// 渲染断言（不联网）：列表 / 会话 / 人话映射 / 空态。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/models.dart';
import 'package:xiaoshuo_v2_client/session_mapper.dart';
import 'package:xiaoshuo_v2_client/widgets/jobs_list.dart';
import 'package:xiaoshuo_v2_client/widgets/new_job.dart';
import 'package:xiaoshuo_v2_client/widgets/segments_view.dart';
import 'package:xiaoshuo_v2_client/widgets/sessions_panel.dart';
import 'package:xiaoshuo_v2_client/widgets/settings_panel.dart';
import 'package:xiaoshuo_v2_client/api.dart';

Widget _host(Widget child) => MaterialApp(
      home: Scaffold(body: SizedBox(width: 900, height: 700, child: child)),
    );

// 设置表单很高（4 组 30 项），用不固定高度的宿主，测试里再把画布调大让各组都构建出来。
Widget _fillHost(Widget child) => MaterialApp(home: Scaffold(body: child));

Job _job(String id, {required bool segmented, int video = 0, List<Segment> segments = const []}) => Job(
      id: id,
      mtime: '2026-10-04T10:00:00+08:00',
      hasStory: true,
      sessionCount: 3,
      segmented: segmented,
      segmentError: segmented ? '' : '读不到 segments.json',
      videoCount: video,
      segments: segments,
    );

Widget _panel({required String agent, required List<SessionEntry> entries}) => SessionsPanel(
      hasJob: true,
      agents: [AgentInfo(id: agent, entries: entries.length, chars: 1, lastAt: '2026-10-04T14:51:55+08:00', lastRole: 'assistant', lastText: 'x')],
      selectedAgent: agent,
      entries: entries,
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    );

// 真实形状（取自 data/t5-live 的会话，字段一致、内容截短）。
const _rolesJson = '''
{
  "characters": [
    {"name": "老周", "aliases": ["修表匠老周"], "appearanceAnchor": "中年男性，面容带有常年伏案工作的疲惫感。", "wardrobe": "旧式工装夹克", "age": "中年", "height": "", "build": "中等身材", "voiceOnly": false, "image": {"id": "character-老周", "kind": "角色参考图", "usage": "全片引用", "prompt": "中年男性三视图"}},
    {"name": "年轻女人", "aliases": ["女人"], "appearanceAnchor": "年轻女性，右眼蓝灰色，左眼泛黄色。", "wardrobe": "灰色外套", "age": "年轻", "height": "", "build": "体型偏瘦", "voiceOnly": false, "image": {"id": "character-年轻女人", "kind": "角色参考图", "usage": "全片引用", "prompt": "年轻女性三视图"}}
  ],
  "skipped": [{"name": "那帮人", "reason": "群体指代"}]
}
''';

const _segmentsJson = '''
{
  "segments": [
    {"index": 1, "startUnit": 1, "endUnit": 7, "scene": "修表摊棚子", "title": "雨夜棚中热汤与低语", "summary": "女人躲雨，老周递毛巾热汤。", "estSeconds": 15},
    {"index": 2, "startUnit": 8, "endUnit": 15, "scene": "市场口", "title": "屏幕亮起赏金遭围视", "summary": "市场口旧屏幕亮起。", "estSeconds": 15}
  ]
}
''';

const _toolResults = '''
【上一轮工具结果】
- call_media({"kind":"image","type":"character","name":"年轻女人"}) → {"ok":true,"tool":"call_media","kind":"image","type":"character","name":"年轻女人","label":"角色定妆图","bytes":16307282}
- call_media({"kind":"video","segment":1}) → {"ok":true,"tool":"call_media","kind":"video","segment":1,"durationSeconds":15,"file":"segments/1/video.mp4","bytes":5752894}
- call_media({"kind":"video","segment":2}) → {"ok":false,"tool":"call_media","kind":"video","segment":2,"error":"参考图引用对不上：scene:市场口（没有已生成的参考图）"}
''';

void main() {
  testWidgets('列表渲染：任务名/段数/未分段原因都在', (tester) async {
    final jobs = [
      _job('t5-live', segmented: true, video: 2, segments: [
        Segment.fromJson({
          'index': 1, 'scene': '修表摊棚子', 'estSeconds': 15,
          'stage': 'tail', 'stageLabel': '已出片·尾帧就绪', 'step': 'x',
          'has': {'prompt': true, 'video': true, 'tail': true, 'refsReady': true},
          'files': {'video': 'segments/1/video.mp4'}, 'images': [],
        }),
      ]),
      _job('t8-live', segmented: false),
    ];
    await tester.pumpWidget(_host(JobsList(
      jobs: jobs,
      selectedId: 't5-live',
      loading: false,
      error: '',
      dir: 'E:/autoxiaoshuo/v2/data',
      onSelect: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.text('t5-live'), findsOneWidget);
    expect(find.text('t8-live'), findsOneWidget);
    expect(find.textContaining('1 段 · 2 成片 · 3 会话'), findsOneWidget);
    expect(find.textContaining('未分段'), findsOneWidget);
    expect(find.textContaining('读不到 segments.json'), findsOneWidget);
  });

  testWidgets('会话渲染：system 正文不渲染，但如实提示已省略 N 条', (tester) async {
    await tester.pumpWidget(_host(SessionsPanel(
      hasJob: true,
      agents: [
        AgentInfo(id: 'conductor', entries: 41, chars: 27397, lastAt: '2026-10-04T15:46:03+08:00', lastRole: 'assistant', lastText: 'done'),
        AgentInfo(id: 'enrich', entries: 31, chars: 29752, lastAt: '2026-10-04T15:45:56+08:00', lastRole: 'assistant', lastText: 'x'),
      ],
      selectedAgent: 'conductor',
      entries: [
        SessionEntry(role: 'system', at: '2026-10-04T14:50:04+08:00', text: '你是总控 agent（这段系统注入的提示词不该显示正文）'),
        SessionEntry(role: 'user', at: '2026-10-04T14:50:50+08:00', text: '【用户原文】雨下了一整夜'),
        SessionEntry(role: 'assistant', at: '2026-10-04T14:50:50+08:00', text: '{"say":"启动：并行起三张表","calls":[],"done":false}'),
      ],
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    // agent 列表用中文名（映射在 names.dart 一处）
    expect(find.text('总控（导演）'), findsWidgets);
    expect(find.text('段内细化'), findsOneWidget);
    expect(find.text('41 条 · 27397 字'), findsOneWidget);
    // system 正文不渲染；但事实提示在
    expect(find.textContaining('你是总控 agent'), findsNothing);
    expect(find.text('system'), findsNothing);
    expect(find.text('已省略 1 条系统注入内容（role=system）——如需核对，请查看该 agent 的 sessions/*.jsonl'), findsOneWidget);
    // 其它角色照常；user 来源中文化（导演 / 用户）
    expect(find.textContaining('【用户原文】'), findsOneWidget);
    expect(find.text('用户'), findsOneWidget);
    // assistant 消息标来源＝该 agent（总控）；system 一律不显示裸 role
    expect(find.text('总控（导演）'), findsWidgets);
    expect(find.textContaining('启动：并行起三张表'), findsOneWidget);
  });

  testWidgets('人话渲染：assistant 默认不含原始字段名，展开后能看到原始 JSON', (tester) async {
    await tester.pumpWidget(_host(_panel(
      agent: 'roles',
      entries: [SessionEntry(role: 'assistant', at: '2026-10-04T14:51:55+08:00', text: _rolesJson)],
    )));
    await tester.pump();
    // 人话摘要（角色 N 个 / 名字 / 非角色提示）
    expect(find.textContaining('角色 2 个'), findsOneWidget);
    expect(find.textContaining('老周'), findsOneWidget);
    expect(find.textContaining('年轻女人'), findsOneWidget);
    expect(find.textContaining('判定为非角色'), findsOneWidget);
    // 默认视图不含原始字段名
    expect(find.textContaining('appearanceAnchor'), findsNothing);
    expect(find.textContaining('voiceOnly'), findsNothing);
    // 默认折叠，可展开核对原始 JSON
    expect(find.text('查看原始内容'), findsOneWidget);
    await tester.tap(find.text('查看原始内容'));
    await tester.pump();
    expect(find.textContaining('appearanceAnchor'), findsOneWidget);
    expect(find.text('收起原始内容'), findsOneWidget);
  });

  testWidgets('人话渲染：分段默认不含 estSeconds', (tester) async {
    await tester.pumpWidget(_host(_panel(
      agent: 'segment',
      entries: [SessionEntry(role: 'assistant', at: '2026-10-04T14:53:45+08:00', text: _segmentsJson)],
    )));
    await tester.pump();
    expect(find.textContaining('切成 2 段'), findsOneWidget);
    expect(find.textContaining('约 15 秒'), findsWidgets);
    expect(find.textContaining('estSeconds'), findsNothing);
  });

  testWidgets('人话渲染：工具结果里的媒体结果可读', (tester) async {
    await tester.pumpWidget(_host(_panel(
      agent: 'conductor',
      entries: [SessionEntry(role: 'user', at: '2026-10-04T15:02:41+08:00', text: _toolResults)],
    )));
    await tester.pump();
    expect(find.textContaining('出图：年轻女人'), findsOneWidget);
    expect(find.textContaining('16.3 MB'), findsOneWidget);
    expect(find.textContaining('出片：第 1 段 ✔'), findsOneWidget);
    expect(find.textContaining('出片：第 2 段 ✘'), findsOneWidget);
  });

  test('映射规则：质检结论按 pass/fixed/escalated 说人话', () {
    final pass = renderSessionEntry(agent: 'qc:extract', role: 'assistant', text: '{"verdict":"pass","summary":"ok","fixes":[],"escalations":[]}');
    expect(pass.headline, contains('质检：通过'));
    final fixed = renderSessionEntry(agent: 'qc:extract', role: 'assistant', text:
        '{"verdict":"fixed","fixes":[{"type":"character","name":"年轻女人","field":"appearanceAnchor","problem":"为空","value":"年轻女性，右眼蓝灰色。"}],"escalations":[]}');
    expect(fixed.headline, contains('自己修好了 1 处'));
    expect(fixed.headline, contains('外貌锚点'));
    expect(fixed.headline, isNot(contains('appearanceAnchor')));
    final esc = renderSessionEntry(agent: 'qc:extract', role: 'assistant', text:
        '{"verdict":"escalated","fixes":[],"escalations":[{"problem":"角色表缺失老周","needs":"rerun:roles","reason":"需重跑"}]}');
    expect(esc.headline, contains('改不动'));
    expect(esc.headline, contains('重跑角色提取'));
  });

  test('映射规则：qc:video 结论（ok/confident/issues/promptFeedback）说人话，主视图零 JSON', () {
    final bad = renderSessionEntry(agent: 'qc:video', role: 'assistant', text:
        '{"ok":false,"confident":true,"issues":"第 1 张图（约 0 秒）人物有 3 条腿","description":"","promptFeedback":"该人物只有两条腿","anchors":[],"keepMemory":null}');
    expect(bad.headline, contains('成片校验：判定不合格'));
    expect(bad.headline, contains('3 条腿'));
    expect(bad.headline, contains('提示词需修正：该人物只有两条腿'));
    expect(bad.headline.contains('{'), isFalse);
    expect(bad.headline.contains('"'), isFalse);
    expect(bad.hasRaw, isTrue);
    final ok = renderSessionEntry(agent: 'qc:video', role: 'assistant', text:
        '{"ok":true,"confident":false,"issues":"","description":"画面很糊，看不清朝向","promptFeedback":"","anchors":[{"kind":"panorama"}],"keepMemory":true}');
    expect(ok.headline, contains('成片校验：判定合格'));
    expect(ok.headline, contains('confident=false'));
    expect(ok.headline, contains('图片记忆 1 条'));
    expect(ok.headline, contains('保留上一段图片记忆'));
    expect(ok.headline.contains('{'), isFalse);
  });

  test('映射规则：QC 人话映射只写一处（会话与运行日志共用同一份说法）', () {
    // 会话消息
    final viaSession = renderSessionEntry(agent: 'qc:segment', role: 'assistant', text:
        '{"verdict":"fixed","fixes":[{"target":"section","section":"summary","problem":"空","value":"改好的摘要"}],"escalations":[]}');
    expect(viaSession.headline, contains('段产物质检：自己修好了 1 处'));
    expect(viaSession.headline, contains('小节「摘要」'));
    // 同一份实现（同一函数）直接调用 → 说法一致
    expect(renderQcConclusion(agent: 'qc:segment', fixes: [{'target': 'section', 'section': 'summary', 'value': '改好的摘要'}]), viaSession.headline);
    expect(renderQcConclusion(agent: 'qc:extract', fixes: const [], escalations: const []), '提取质检：通过（未发现问题，无需修改）。');
  });

  test('映射规则：被截断的 JSON / 工具调用 / 子 agent 工具结果 —— 主视图都不裸放 JSON', () {
    // 截断的 JSON（少一个 }）：认不出 → 提示可展开，主视图无裸 JSON
    final truncated = renderSessionEntry(agent: 'qc:segment', role: 'assistant', text: '{"verdict":"escalated","summary":"第6段');
    expect(truncated.headline.contains('{'), isFalse);
    expect(truncated.hasRaw, isTrue);
    // 子 agent 的「要调工具」回复
    final tc = renderSessionEntry(agent: 'qc:video', role: 'assistant', text:
        '{"tool_calls":[{"tool":"read_file","args":{"path":"segments/6/frames/d_005.png"}},{"tool":"list_state","args":{}}]}');
    expect(tc.headline, contains('要调工具（2 个）'));
    expect(tc.headline, contains('读文件 segments/6/frames/d_005.png'));
    expect(tc.headline, contains('查看现有产物'));
    expect(tc.headline.contains('{'), isFalse);
    // 子 agent 的工具结果（含二进制乱码原文）：翻成人话，绝不把乱码铺出来
    final tool = renderSessionEntry(agent: 'qc:video', role: 'user', text:
        '【工具结果（第 1 轮；已由程序执行）】\n[{"tool":"read_file","ok":true,"result":{"ok":true,"tool":"read_file","path":"segments/3/tail.png","bytes":613659,"text":"\u{FFFD}PNG\u{FFFD}"}}]');
    expect(tool.headline, contains('工具结果（1 个）'));
    expect(tool.headline.contains('\u{FFFD}'), isFalse);
    expect(tool.hasRaw, isTrue);
  });

  test('映射规则：system 一律由调用方隐藏，工具结果不含原始 JSON', () {
    final tool = renderSessionEntry(agent: 'conductor', role: 'user', text: _toolResults);
    expect(tool.headline, contains('上一轮工具结果'));
    expect(tool.headline, isNot(contains('"ok"')));
    expect(tool.headline, isNot(contains('call_media')));
  });

  testWidgets('空态：无任务列表 = 没有任何任务', (tester) async {
    await tester.pumpWidget(_host(JobsList(
      jobs: const [],
      selectedId: null,
      loading: false,
      error: '',
      dir: 'E:/autoxiaoshuo/v2/data',
      onSelect: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.text('没有任何任务'), findsOneWidget);
    expect(find.textContaining('数据目录'), findsOneWidget);
  });

  testWidgets('空态：没有智能体会话 = 明确文案', (tester) async {
    await tester.pumpWidget(_host(SessionsPanel(
      hasJob: true,
      agents: const [],
      selectedAgent: null,
      entries: const [],
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.text('没有智能体会话'), findsOneWidget);
  });

  testWidgets('空态：没选任务但有 job = 请选择一个任务', (tester) async {
    await tester.pumpWidget(_host(SessionsPanel(
      hasJob: false,
      agents: const [],
      selectedAgent: null,
      entries: const [],
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.text('请选择一个任务'), findsOneWidget);
  });

  testWidgets('异常态：服务端错误原样显示', (tester) async {
    await tester.pumpWidget(_host(JobsList(
      jobs: const [],
      selectedId: null,
      loading: false,
      error: '无法连接服务端 http://127.0.0.1:8790：Connection refused',
      dir: '',
      onSelect: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.textContaining('无法连接服务端'), findsOneWidget);
  });

  testWidgets('列表：运行中的任务如实标「运行中」', (tester) async {
    final running = Job(
      id: 'job-abc123', mtime: '2026-10-04T10:00:00+08:00', hasStory: true, sessionCount: 1,
      segmented: false, segmentError: '读不到 segments.json', videoCount: 0, segments: const [], running: true,
    );
    await tester.pumpWidget(_host(JobsList(
      jobs: [running],
      selectedId: null,
      loading: false,
      error: '',
      dir: 'E:/autoxiaoshuo/v2/data',
      onSelect: (_) {},
      onRefresh: () {},
    )));
    await tester.pump();
    expect(find.textContaining('运行中'), findsOneWidget);
    expect(find.textContaining('读不到 segments.json'), findsOneWidget);
  });

  testWidgets('新建任务表单：原文为空点「开始」→ 如实提示必填、不提交', (tester) async {
    await tester.pumpWidget(_host(NewJobDialog(
      api: Api('http://127.0.0.1:9'),
      libraryLoader: () async => LibraryResult(count: 0, total: 0, truncated: false, dir: '', items: const []),
    )));
    await tester.pump();
    expect(find.text('新建任务'), findsOneWidget);
    expect(find.text('开始'), findsOneWidget);
    expect(find.text('从资产集选图'), findsOneWidget);
    await tester.tap(find.text('开始'));
    await tester.pump();
    expect(find.textContaining('原文必填'), findsOneWidget);
  });

  testWidgets('两档状态显示：按段组织（段号+场景作属性+两档徽标）+ 倍率与≈像素 + 对应节点 + 上方预览入口', (tester) async {
    final segment = Segment.fromJson({
      'index': 1, 'scene': '修表摊棚子', 'estSeconds': 15,
      'stage': 'tail', 'stageLabel': '已出片·尾帧就绪', 'step': 'x',
      'has': {'prompt': true, 'video': true, 'tail': true, 'refsReady': true},
      'files': {'video': 'segments/1/video.final.mp4', 'videoFinal': 'segments/1/video.final.mp4', 'videoDraft': 'segments/1/video.draft.mp4'},
      'tiers': {
        'draft': {'tier': 'draft', 'exists': true, 'megapixels': 0.4, 'approxPixels': '832×480', 'width': 832, 'height': 480, 'steps': 10, 'file': 'segments/1/video.draft.mp4', 'resolutionNode': '26', 'stepsNode': '22', 'bytes': 4772409},
        'final': {'tier': 'final', 'exists': false, 'megapixels': 0.59, 'approxPixels': '1024×576', 'width': 1024, 'height': 576, 'steps': 2, 'file': 'segments/1/video.final.mp4', 'resolutionNode': '27', 'stepsNode': '23'},
      },
      'images': [],
    });
    await tester.pumpWidget(_host(SegmentsView(
      job: _job('t5-live', segmented: true, video: 1, segments: [segment]),
      api: Api('http://127.0.0.1:9'),
      dir: 'E:/autoxiaoshuo/v2/data',
      loading: false,
      error: '',
      onCancel: () {},
      onChanged: () async {},
    )));
    await tester.pump();
    // 按段组织：段号为主，场景作属性
    expect(find.text('第 1 段'), findsOneWidget);
    expect(find.textContaining('场景：修表摊棚子'), findsWidgets);
    // 两档状态徽标一眼可见（哪档出了、哪档没有）
    expect(find.text('草稿档 已出'), findsOneWidget);
    expect(find.text('正片档 未产出'), findsOneWidget);
    expect(find.text('出片两档（各自独立、产物分开）'), findsOneWidget);
    expect(find.text('正片档（成片）'), findsOneWidget);
    // 倍率(MP) + ≈像素 + 步数 + 写进的模板节点号
    expect(find.textContaining('0.4 MP ≈832×480 · 10 步 · 节点 26(倍率)/22(步数)'), findsOneWidget);
    expect(find.textContaining('0.59 MP ≈1024×576 · 2 步 · 节点 27(倍率)/23(步数)'), findsOneWidget);
    // 哪档出了、哪档没有，如实显示
    expect(find.text('草稿档已出'), findsOneWidget);
    expect(find.text('正片档未出'), findsOneWidget);
    // 每段有「在上方预览」入口（点它/展开即选中该段，顶部预览面板切换）
    expect(find.text('在上方预览'), findsOneWidget);
    // 单段下载＝次要入口：按**实际存在**的档给按钮（本例只有草稿档；主入口是上方打包下载）
    expect(find.text('下载本段·草稿档'), findsOneWidget);
    expect(find.text('下载本段·正片档'), findsNothing);
    expect(find.textContaining('主入口＝上方「打包下载」整任务包'), findsOneWidget);
  });

  // —— 设置面板（模型 / 出图 / 出片 / 其他 + 来源标注 + 保存反馈）——
  Map<String, dynamic> settingsSample() => {
        'llm': {
          'baseUrl': 'http://127.0.0.1:8123/v1', 'apiKey': 'sk-x', 'apiFormat': 'anthropic',
          'model': 'M-1', 'logicModel': 'M-1',
          'timeoutMs': 1800000, 'maxConcurrency': 4, 'disableThinking': false, 'mainReasoning': false, 'logicReasoning': true,
        },
        'imageComfyui': {'baseUrl': 'http://127.0.0.1:8188'},
        'image': {'upscale': true, 'steps': 8, 'sizes': {'character': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'scene': {'megapixels': 1.97, 'width': 1920, 'height': 1024}, 'prop': {'megapixels': 1.97, 'width': 1920, 'height': 1024}}},
        'comfyui': {'baseUrl': 'http://127.0.0.1:8188'},
        'generation': {
          'defaultDuration': 15, 'aspectRatio': '16:9 (Widescreen)',
          'draft': {'megapixels': 0.4, 'width': 832, 'height': 480, 'steps': 10},
          'final': {'megapixels': 0.59, 'width': 1024, 'height': 576, 'steps': 3, 'latentUpscale': 1.5, 'denoise': 0.2},
          'renderPlan': 'final-only', 'transitions': true, 'fps': 24,
        },
        'compute': {
          'nodes': [
            {'id': 'node-1', 'name': '默认算力节点', 'baseUrl': 'http://127.0.0.1:8188', 'roles': ['draft', 'final', 'image'], 'enabled': true, 'maxConcurrency': 1},
          ],
        },
        'other': {'seed': null, 'logLevel': 'info'},
      };

  testWidgets('设置表单：五个分组（含算力节点）/ 组说明 / 倍率字段 / 来源标注都在', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 4600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_fillHost(SettingsPanel(
      settings: settingsSample(),
      sources: const {'llm.model': 'migrated', 'generation.fps': 'default', 'llm.baseUrl': 'edited'},
      onSave: (patch) async {},
    )));
    await tester.pump();
    // 五个分组（含「算力节点」独立分组）+ 每组的组说明
    expect(find.text('模型'), findsOneWidget);
    expect(find.textContaining('LLM 接口与采样参数'), findsOneWidget);
    // 「出图」既是分组名，也是节点用途筛选项之一 → 至少各出现
    expect(find.text('出图'), findsWidgets);
    expect(find.textContaining('参考图的生成尺寸（倍率）'), findsOneWidget);
    expect(find.text('出片'), findsOneWidget);
    expect(find.textContaining('每段时长 / 画幅'), findsOneWidget);
    expect(find.text('算力节点'), findsOneWidget);
    expect(find.textContaining('多台 ComfyUI'), findsOneWidget);
    expect(find.text('其他'), findsOneWidget);
    expect(find.text('主模型'), findsOneWidget);
    expect(find.text('默认每段时长（秒）'), findsOneWidget);
    expect(find.text('固定随机种子（留空=随机）'), findsOneWidget);
    // 倍率口径：出图三类图 + 出片两档都是「倍率(MP)」
    expect(find.text('角色定妆图 倍率(MP)'), findsOneWidget);
    expect(find.text('场景底图 倍率(MP)'), findsOneWidget);
    expect(find.text('道具单品图 倍率(MP)'), findsOneWidget);
    expect(find.text('草稿档 倍率(MP)'), findsOneWidget);
    expect(find.text('正片档 倍率(MP)'), findsOneWidget);
    // 倍率旁如实标注 ≈ 实际像素（取 32 的倍数）
    expect(find.textContaining('取 32 的倍数'), findsWidgets);
    // 旧的宽/高不再展示（改为倍率口径）
    expect(find.text('正片档 宽'), findsNothing);
    expect(find.text('正片档 高'), findsNothing);
    // 画幅下拉：常用预设（含 2.35:1 标注模板不支持）+ 自定义
    expect(find.textContaining('16:9 横屏宽幅'), findsWidgets);
    expect(find.textContaining('模板不支持'), findsOneWidget);
    expect(find.textContaining('2.35:1'), findsWidgets);
    // 出片计划可配
    expect(find.text('出片计划（只跑正片 / 先草稿后正片）'), findsOneWidget);
    expect(find.text('正片档 潜空间放大倍率'), findsOneWidget);
    expect(find.text('正片档 二次采样 denoise'), findsOneWidget);
    // 两处「放大」讲清区别：出图＝SeedVR 超分；出片正片档＝潜空间放大/二次采样（可选增强，不是正片定义）
    expect(find.text('出图 · SeedVR 放大'), findsOneWidget);
    expect(find.text('正片档 · 潜空间放大（可选增强，1.5×）'), findsOneWidget);
    expect(find.text('正片档 · 二次采样（可选增强）'), findsOneWidget);
    expect(find.text('已关闭，本项不生效'), findsNothing);
    expect(find.text('启用转场（设计 + 转场图）'), findsOneWidget);
    expect(find.textContaining('采样档'), findsNothing);
    expect(find.text('生图步数（三类图统一）'), findsOneWidget);
    expect(find.text('默认算力节点'), findsOneWidget);
    expect(find.textContaining('视觉模型'), findsNothing);
    // 来源标注：迁移初值 / v2 默认 / v2 自己 各出现
    expect(find.text('迁移初值'), findsWidgets);
    expect(find.text('v2 默认'), findsWidgets);
    expect(find.text('v2 自己'), findsWidgets);
  });

  testWidgets('设置保存成功：改动项被提交、提示「已保存」', (tester) async {
    Map<String, dynamic>? saved;
    await tester.pumpWidget(_host(SettingsPanel(
      settings: settingsSample(),
      sources: const {},
      onSave: (patch) async { saved = patch; },
    )));
    await tester.pump();
    await tester.enterText(find.byType(TextField).first, 'http://127.0.0.1:9000/v1');
    await tester.tap(find.text('保存'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('已保存'), findsOneWidget);
    expect(saved, isNotNull);
    expect(saved!['llm']['baseUrl'], 'http://127.0.0.1:9000/v1');
    // 只提交改动项：未动的 generation.fps 不在 patch 里
    expect(saved!.containsKey('generation'), isFalse);
  });

  testWidgets('设置保存失败：把服务端原因如实显示', (tester) async {
    await tester.pumpWidget(_host(SettingsPanel(
      settings: settingsSample(),
      sources: const {},
      onSave: (patch) async {
        throw ApiException('设置校验未通过（1 项）：generation.fps：generation.fps必须在 1~120 之间（实际 999）');
      },
    )));
    await tester.pump();
    await tester.enterText(find.byType(TextField).first, 'http://127.0.0.1:9000/v1');
    await tester.tap(find.text('保存'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('保存失败'), findsOneWidget);
    expect(find.textContaining('generation.fps'), findsOneWidget);
  });

  testWidgets('设置面板：正片档开关关掉 → 对应参数置灰并注明「已关闭，本项不生效」+ 两个都关标「等同直出」', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 4400));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final s = settingsSample();
    (s['generation'] as Map)['final'] = {
      'width': 1280, 'height': 720, 'steps': 3, 'latentUpscale': 1.5, 'denoise': 0.2,
      'useLatentUpscale': false, 'useSecondPass': false,
    };
    await tester.pumpWidget(_fillHost(SettingsPanel(
      settings: s,
      sources: const {},
      onSave: (patch) async {},
    )));
    await tester.pump();
    // 两个开关都在（二次采样未被倍率动态标签影响）
    expect(find.text('正片档 · 二次采样（可选增强）'), findsOneWidget);
    // 关掉的两项各有一句「已关闭，本项不生效」
    expect(find.text('已关闭，本项不生效'), findsNWidgets(2));
    // 倍率 / denoise 输入确实被置灰（enabled=false）
    final upField = tester.widget<TextField>(find.byWidgetPredicate((w) => w is TextField && w.controller?.text == '1.5'));
    expect(upField.enabled, isFalse);
    final dnField = tester.widget<TextField>(find.byWidgetPredicate((w) => w is TextField && w.controller?.text == '0.2'));
    expect(dnField.enabled, isFalse);
    // 两个都关 → 如实标注这一档「不放大、不精修，等同直出」
    expect(find.textContaining('不放大、不精修'), findsOneWidget);
  });

  testWidgets('设置面板：正片档倍率可见可改并提交（final.megapixels 是生效入口）', (tester) async {
    Map<String, dynamic>? saved;
    await tester.binding.setSurfaceSize(const Size(1000, 4600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_fillHost(SettingsPanel(
      settings: settingsSample(),
      sources: const {},
      onSave: (patch) async { saved = patch; },
    )));
    await tester.pump();
    expect(find.text('正片档 倍率(MP)'), findsOneWidget);
    expect(find.text('草稿档 倍率(MP)'), findsOneWidget);
    // sample 里正片档倍率=0.59（唯一值）→ 精准定位该输入框并改掉
    final mpField = find.byWidgetPredicate((w) => w is TextField && w.controller?.text == '0.59');
    expect(mpField, findsOneWidget);
    await tester.enterText(mpField, '0.9');
    await tester.tap(find.text('保存'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('已保存'), findsOneWidget);
    expect(saved?['generation']?['final']?['megapixels'], 0.9);
    // 旧的宽/高键不随倍率改动提交（倍率是唯一入口）
    expect(saved?['generation']?['final']?.containsKey('width'), isFalse);
  });

  testWidgets('窄宽 320px：会话条头部不 overflow（来源标签+时间+N字）', (tester) async {
    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SessionsPanel(
      hasJob: true,
      agents: [AgentInfo(id: 'conductor', entries: 1, chars: 1, lastAt: 'x', lastRole: 'assistant', lastText: 'x')],
      selectedAgent: 'conductor',
      entries: [
        SessionEntry(role: 'assistant', at: '2026-10-06T10:00:00+08:00', text: '{"say":"启动：并行起三张表","calls":[],"done":false}'),
      ],
      agentsLoading: false,
      agentsError: '',
      entriesLoading: false,
      entriesError: '',
      onSelectAgent: (_) {},
      onRefresh: () {},
    ))));
    await tester.pump();
    final w = tester.getSize(find.byType(SessionsPanel)).width;
    debugPrint('[verify-窄宽] SessionsPanel 实测宽度=${w}px；takeException=${tester.takeException()}');
    expect(tester.takeException(), isNull, reason: '320px 宽下会话条头部不得 RenderFlex overflow');
  });
}
