// 运行日志「翻译成人话」的**唯一一份**实现：把 log.ndjson 里的一条事件映射成中文句子。
//
// 铁律：
//   · 只做「字段 → 人话」的映射，**不猜内容、不替事实说谎**；
//   · 认不出的类型/字段**如实保留原文**（原始 JSON 始终可折叠展开核对），绝不假装看不见；
//   · 默认视图不出现原始字段名（不堆 {}）；空/异常照旧如实（"失败/没有/未知"都写出来）。
import 'dart:convert';

import 'names.dart';
// QC 结论的人话映射**只写一处**（qc_mapper.renderQcConclusion）：运行日志与会话消息共用同一份说法。
import 'qc_mapper.dart';

/// 一条日志翻译后的结果。
class LogLine {
  LogLine({required this.headline, this.detail = '', required this.raw, required this.hasRaw, required this.type});

  final String headline; // 默认视图（中文句子）
  final String detail; // 补充（可为空）
  final String raw; // 原始 JSON（默认折叠）
  final bool hasRaw; // 是否显示「展开原始日志」
  final String type; // 事件类型（仅用于着色/分组，不展示）
}

// —— 词表（只做标签翻译）——
const Map<String, String> _imageLabels = {
  'character': '角色定妆图',
  'scene': '场景底图',
  'prop': '道具单品图',
  'transition': '转场图',
  'layout': '位置关系图',
};
const Map<String, String> _typeLabels = {'character': '角色', 'scene': '场景', 'prop': '道具', 'transition': '转场', 'layout': '位置关系图', 'prevTail': '上一段尾帧'};
const Map<String, String> _phaseLabels = {'fast': '草稿档', 'final': '正片档', 'draft': '草稿档'};

String _agent(String id) => id.trim().isEmpty ? '某个智能体' : agentName(id);

String _s(dynamic v) => (v ?? '').toString().trim();
String _n(dynamic v) => v == null ? '' : v.toString();

// 段号展示：拆段后是 12.1 → `12-1`（与服务端 paths.segLabel 同口径）。只用于段号，不用于计数。
String _seg(dynamic v) {
  if (v is num) {
    final s = v.toString();
    final p = s.split('.');
    if (p.length == 2 && p[1].isNotEmpty) return '${p[0]}-${p[1].split('').join('-')}';
    return s;
  }
  final s = (v ?? '').toString();
  final m = RegExp(r'^(\d+)\.(\d+)$').firstMatch(s);
  return m == null ? s : '${m[1]}-${m[2]!.split('').join('-')}';
}

String _clip(String s, [int n = 60]) {
  final one = s.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (one.length <= n) return one;
  return '${one.substring(0, n)}…';
}

/// 时间戳 → **精简单一形状**：全客户端**只此一处**做时间格式化。
///   · 同一天 → `HH:mm`；跨天 → `MM-DD HH:mm`；去掉毫秒/ISO 的 `T`/时区后缀。
///   · 输入按本地时区显示（ISO 带 `Z` 的会换算成本地时间）；空串 → 空串。
///   · 认不出的串 → 原样返回去空白（认不出就说认不出，不编、不截断成假时间）。
/// `now` 仅供测试注入（默认取本机当前时间）。
String formatStamp(dynamic raw, {DateTime? now}) {
  final s = (raw ?? '').toString().trim();
  if (s.isEmpty) return '';
  final t = DateTime.tryParse(s);
  if (t == null) return s;
  final local = t.toLocal();
  final ref = (now ?? DateTime.now()).toLocal();
  String two(int v) => v.toString().padLeft(2, '0');
  final hm = '${two(local.hour)}:${two(local.minute)}';
  final sameDay = local.year == ref.year && local.month == ref.month && local.day == ref.day;
  return sameDay ? hm : '${two(local.month)}-${two(local.day)} $hm';
}

/// 毫秒 → 人话（<1s 显示毫秒，否则秒）。
String humanMs(dynamic v) {
  final ms = v is num ? v.toDouble() : double.tryParse('$v');
  if (ms == null || ms <= 0) return '';
  if (ms < 1000) return '${ms.round()} 毫秒';
  return '${(ms / 1000).toStringAsFixed(1)} 秒';
}

/// 毫秒 → 分钟（用于「排队 X 分钟 / 生成 Y 分钟」；不足 1 分钟显示秒）。
String minutesOf(dynamic v) {
  final ms = v is num ? v.toDouble() : double.tryParse('$v');
  if (ms == null || ms <= 0) return '';
  if (ms < 60000) return '${(ms / 1000).toStringAsFixed(0)} 秒';
  final m = ms / 60000;
  return '${m.toStringAsFixed(m >= 10 ? 0 : 1)} 分钟';
}

/// 「排队 X 分钟 → 生成 Y 分钟」（**排队与生成分开**，只有真有的部分才出现）。
String _stageBit(dynamic queueMs, dynamic generationMs) {
  final q = minutesOf(queueMs);
  final g = minutesOf(generationMs);
  return [if (q.isNotEmpty) '排队 $q', if (g.isNotEmpty) '生成 $g'].join(' → ');
}

/// 取事件里的排队/生成时长：新事件用顶层 queueMs/generationMs，失败事件包在 timing 里。
dynamic _queueMsOf(Map<String, dynamic> e) {
  final t = e['timing'];
  return e['queueMs'] ?? (t is Map ? t['queueMs'] : null);
}

dynamic _genMsOf(Map<String, dynamic> e) {
  final t = e['timing'];
  return e['generationMs'] ?? (t is Map ? t['generationMs'] : null);
}

String _bytes(dynamic v) {
  final b = v is num ? v.toDouble() : double.tryParse('$v');
  if (b == null || b <= 0) return '大小未知';
  if (b < 1024) return '${b.round()} 字节';
  if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
  return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
}

// 工具调用标签：接受「{tool, args:{…}}」整条（日志里的形状），tool 用外层、参数用 args。
String _callLabel(dynamic raw) {
  if (raw is! Map) return '工具调用';
  final outer = Map<String, dynamic>.from(raw);
  final tool = _s(outer['tool']);
  final m = (outer['args'] is Map) ? Map<String, dynamic>.from(outer['args'] as Map) : outer;
  if (tool == 'call_agent') return '起「${_agent(_s(m['role']))}」';
  if (tool == 'call_media') {
    final kind = _s(m['kind']);
    if (kind == 'image') {
      final t = _s(m['type']);
      return '出图（${_s(m['name'])}${t.isEmpty ? '' : '·${_typeLabels[t] ?? t}'}）';
    }
    if (kind == 'video') {
      final tier = _phaseLabels[_s(m['tier'])] ?? '';
      return '出片（第 ${_seg(m['segment'] ?? m['index'])} 段${tier.isEmpty ? '' : '·$tier'}）';
    }
  }
  if (tool == 'read_state') return '读 ${_s(m['path'])}';
  if (tool == 'list_state') return '查看现有产物';
  if (tool == 'segment_status') return '查看每段进度';
  if (tool == 'read_file') return '读文件 ${_s(m['path'])}';
  if (tool == 'list_dir') return '列目录 ${_s(m['path'])}';
  if (tool == 'write_file') return '写文件 ${_s(m['path'])}';
  if (tool == 'run_command') return '跑命令：${_clip(_s(m['cmd']), 60)}';
  if (tool == 'read_log') return '读日志${_s(m['jobId']).isEmpty ? '' : '（${_s(m['jobId'])}）'}';
  if (tool == 'read_session') return '读会话「${_agent(_s(m['agent']))}」';
  return tool.isEmpty ? '工具调用' : tool;
}

/// 唯一入口：把一条原始日志对象翻译成人话。
LogLine translateLogLine(Map<String, dynamic> e) {
  final raw = jsonEncode(e);
  final type = _s(e['type']);
  final out = _translate(type, e);
  // 文案里的段号也统一成拆段口径（`第 12.1 段` → `第 12-1 段`）：服务端 reason/note 里可能直接拼了数字。
  String fixSegRefs(String t) => t.replaceAllMapped(
        RegExp(r'第\s*(\d+)\.(\d+)\s*段'),
        (m) => '第 ${m[1]}-${m[2]!.split('').join('-')} 段',
      );
  final headline = fixSegRefs(out.$1.trim().isEmpty ? '（这条日志没有可读内容）' : out.$1.trim());
  return LogLine(headline: headline, detail: fixSegRefs(out.$2), raw: raw, hasRaw: true, type: type);
}

// 返回 (headline, detail)
(String, String) _translate(String type, Map<String, dynamic> e) {
  final phase = _s(e['phase']);
  switch (type) {
    case 'job':
      return _job(e, phase);
    case 'conductor':
      return _conductor(e, phase);
    case 'compute':
      return _compute(e, phase);
    case 'session-turn':
      return _sessionTurn(e);
    case 'facts-trimmed':
      return _factsTrimmed(e);
    case 'call_agent':
      return _callAgent(e, phase);
    case 'structure':
      return _structure(e);
    case 'call_media':
      return _callMedia(e, phase);
    case 'enrich':
      return _enrich(e, phase);
    case 'continuity':
      return _continuity(e, phase);
    case 'transitions':
      return _transitions(e, phase);
    case 'agent-tool':
      return _agentTool(e);
    case 'llm':
      return _llm(e, phase);
    // 3D 预演流水线（原先没有这一支 → 整屏「【未识别的日志类型：previs】… video-start」英文原文）
    case 'previs':
      return _previs(e, phase);
    case 'previs_scenes':
      return ('场景图九宫格已生成（${_bytes(e['bytes'])}${e['labels'] == true ? '，每张带场景标注' : ''}）：${_s(e['file'])}', '');
    case 'acting':
      return (phase == 'done'
          ? '第 ${_seg(e['segment'])} 段表演方案已写（${_n(e['chars'])} 字，${humanMs(e['elapsedMs'])}）→ ${_s(e['file'])}'
          : '第 ${_seg(e['segment'])} 段表演方案：${phase.isEmpty ? '(无 phase)' : phase}', '');
    // 单步执行（客户端「工序」按钮）：step 是英文 id，标题用日志里的中文 label
    case 'step':
      return _step(e, phase);
    // 待处置问题（只记不改）：kind/status 也是英文枚举 → 走词表
    case 'issue':
      return ('记下一条待办问题（${_issueKind(_s(e['kind']))}·${_issueStatus(_s(e['status']))}）：${_clip(_s(e['what']), 150)}', _s(e['id']));
    // 段循环
    case 'cycle':
      return _cycle(e, phase);
    case 'script-headers':
      return (
        e['applicable'] == false
            ? '剧本场次头核对：${_s(e['note'])}'
            : '剧本场次头核对：${e['ok'] == true ? '通过（${_n(e['headers'])} 处场次头）' : '${((e['violations'] as List?) ?? const []).length} 处与原文不一致'}',
        ''
      );
    case 'restructure':
      return _restructure(e, phase);
    case 'structure-drift':
      return ('段结构漂移：${_s(e['note'])}', '');
    case 'dialogue_asr':
      final seg = _seg(e['segment']);
      final tier = _phaseLabels[_s(e['tier'])] ?? _s(e['tier']);
      final expected = (e['expected'] as num?)?.toInt() ?? 0;
      if (e['ok'] != true) return ('第 $seg 段${tier.isEmpty ? '' : '（$tier）'}台词核对失败：${_clip(_s(e['error']), 140)}', '');
      return ('第 $seg 段${tier.isEmpty ? '' : '（$tier）'}台词核对：${expected == 0 ? '本段无台词' : '应有 $expected 句，识别结果「${_clip(_s(e['transcript']), 80)}」'}', '');
    case 'qc':
      return _qc(e, phase);
    case 'qc-escalation':
      final esc = (e['escalations'] as List?) ?? const [];
      final first = esc.isNotEmpty ? Map<String, dynamic>.from(esc.first as Map) : const <String, dynamic>{};
      final needs = _s(first['needs']);
      return ('质检改不动，升级给总控 ${esc.length} 条：${_clip(_s(first['problem']), 70)}${needs.isEmpty ? '' : '（需要：$needs）'}', '');
    case 'script-grounding':
      final sv = (e['violations'] as List?) ?? const [];
      if (e['ok'] == true) return ('脚本名字核对：说话人/地点都能在原文或三张表里找到（结构比对通过）', '');
      return ('脚本名字核对：${sv.length} 个名字既不在原文、也不在三张表 → 判需修正或升级',
          sv.map((x) => '· ${_s((x as Map)['kind'])}:${_s(x['name'])}').join('\n'));
    case 'segment-structure':
      final si = (e['issues'] as List?) ?? const [];
      return ('段结构硬判据：${si.length} 条 → 判需修正或升级（需 ${_s(e['needs'])}）', si.map((i) => _clip(_s(i), 120)).join('\n'));
    case 'tool':
      return ('未知工具：${_s(e['tool'])} —— ${_clip(_s(e['error']), 70)}', '');
    case 'character':
    case 'scene':
    case 'prop':
      // 兼容历史日志：早期图片事件直接以图片类型为 type（含 kind=image/seedNode/imageId）
      if (_s(e['kind']) == 'image' || e['seedNode'] != null || e['imageId'] != null) {
        return _callMedia({...e, 'kind': 'image'}, phase);
      }
      return ('【未识别的日志类型：$type】${phase.isEmpty ? '' : ' $phase'}', '');
    default:
      // 认不出的类型 **如实保留原文**（用最基本的事实复述，不猜）
      final hint = [if (_s(e['agent']).isNotEmpty) _agent(_s(e['agent'])), if (phase.isNotEmpty) phase].join(' · ');
      return ('【未识别的日志类型：${type.isEmpty ? '(无 type)' : type}】${hint.isEmpty ? '' : ' $hint'}', '');
  }
}

(String, String) _job(Map<String, dynamic> e, String phase) {
  switch (phase) {
    case 'start':
      return ('任务开始（${_n(e['storyChars'])} 字原文，${_turnLimitText(e)}）'
          '${(_s(e['storyStartTime'])).isEmpty ? '；正文起始时间未指定' : '；正文起始时间＝${_s(e['storyStartTime'])}'}', '');
    case 'finished':
      return ('任务完成', '');
    case 'stopped':
      return ('任务停止（未完成）：${_clip(_s(e['error']), 80)}', '');
    case 'crashed':
      return ('任务崩溃：${_clip(_s(e['error']), 100)}', '');
    case 'cancel':
      return (e['running'] == true ? '收到取消请求：已发出中断信号' : '收到取消请求，但当时没有在跑的总控', '');
    case 'resume':
      return ('继续任务：从当前状态接着跑（已有 ${_n(e['storyChars'])} 字原文；已完成产物不重做）', '');
    case 'watchdog-resume':
      return ('看护唤醒：任务停了 ${_n((e['idleMs'] ?? 0) ~/ 60000)} 分钟没人接 → 已自动续跑总控', _s(e['note']));
    case 'task-done-wake':
      return ('后台任务结束（${_s(e['kind'])} / ${_s(e['status'])}）→ 已叫醒总控接着跑', _s(e['note']));
    case 'resume-refused':
      return ('拒绝重复续跑：${_clip(_s(e['note']), 80)}', '');
    case 'directive':
      return ('人工介入指令已落盘（${_n(e['chars'])} 字）${e['running'] == true ? '，将在下一轮总控输入里带上' : '；任务没在跑，等「继续任务」后第一轮带上'}', '');
    case 'settings':
      final t = _s(e['storyStartTime']);
      return (t.isEmpty ? '正文起始时间已清空＝未指定（不会默认昼夜）' : '正文起始时间已设为「$t」', '');
    case 'uploads':
      return ('上传参考图 ${_n(e['count'])} 张：${(_list(e['files'])).join('、')}', '');
    default:
      return ('任务事件：${phase.isEmpty ? '(无 phase)' : phase}', '');
  }
}

List<String> _list(dynamic v) => (v is List) ? v.map((x) => _s(x)).where((s) => s.isNotEmpty).toList() : const [];

// 轮数上限的人话：0 或 unlimited=true ＝**不限制**（v0.8.3 起默认口径）。
String _turnLimitText(Map<String, dynamic> e) {
  if (e['unlimited'] == true || e['maxTurns'] == 0) return '轮数不限制';
  return '最多 ${_n(e['maxTurns'])} 轮';
}

(String, String) _conductor(Map<String, dynamic> e, String phase) {
  final turn = _n(e['turn']);
  switch (phase) {
    case 'start':
      return ('总控启动（开始前已有 ${_n(e['files'])} 个产物，${_turnLimitText(e)}，连续 ${_n(e['stallTurns'])} 轮无进展即停）', '');
    case 'directives':
      return ('总控第 $turn 轮：带入 ${_n(e['count'])} 条人工介入指令 —— ${(_list(e['texts'])).join('；')}', '');
    case 'action':
      final calls = (e['calls'] as List?) ?? const [];
      final say = _s(e['say']);
      final done = e['done'] == true;
      if (calls.isEmpty) {
        return ('总控第 $turn 轮：${done ? '任务完成' : '本轮没有动作'}${say.isEmpty ? '' : ' —— $say'}', '');
      }
      final items = calls.map((c) => _callLabel(c)).join('、');
      return ('总控第 $turn 轮：并发出 ${calls.length} 个动作 —— $items${say.isEmpty ? '' : '\n$say'}', '');
    case 'calls-done':
      return ('总控第 $turn 轮的 ${_n(e['count'])} 个动作已执行完（耗时 ${humanMs(e['wallMs'])}）', '');
    case 'done':
      return ('总控第 $turn 轮：任务完成${_s(e['say']).isEmpty ? '' : ' —— ${_clip(_s(e['say']), 120)}'}', '');
    case 'idle':
      return ('总控第 $turn 轮：既没调用工具也没完成（等它下一轮自己决定）', '');
    case 'parse-fail':
      return ('总控第 $turn 轮动作不是合法 JSON：${_clip(_s(e['error']), 100)}', _clip(_s(e['raw']), 300));
    case 'llm-fail':
      return ('总控第 $turn 轮调用模型失败：${_clip(_s(e['error']), 100)}', '');
    case 'turn-limit':
      return ('总控轮数口径：${_s(e['note'])}', '');
    case 'progress':
      return ('总控第 $turn 轮${e['progressed'] == true ? '有' : '无'}进展：${_s(e['evidence'])}（累计无进展 ${_n(e['stallRun'])}/${_n(e['stallTurns'])}）', '');
    case 'max-turns':
      return ('总控达到轮数上限 ${_n(e['maxTurns'])}（基线 ${_n(e['base'])}，段数 ${_n(e['segmentCount'])}）仍未完成', '');
    case 'escalated':
      return ('总控如实停下并升级（${_s(e['reason']).isEmpty ? '外部故障重复' : _s(e['reason'])}）：${_clip(_s(e['error']), 220)}', '');
    default:
      return ('总控事件：${phase.isEmpty ? '(无 phase)' : phase}', '');
  }
}

(String, String) _compute(Map<String, dynamic> e, String phase) {
  if (phase == 'facts') {
    final nodes = (e['nodes'] as List?) ?? const [];
    final parts = nodes.map((n) {
      final m = Map<String, dynamic>.from(n as Map);
      final state = m['online'] == false ? '离线' : (m['idle'] == true ? '空闲' : '忙');
      return '${_s(m['name'])} $state';
    }).join('；');
    return ('算力节点现状（第 ${_n(e['turn'])} 轮）：${nodes.isEmpty ? '没有任何节点' : parts}', '');
  }
  if (phase == 'select') {
    final node = (e['node'] as Map?) ?? const {};
    final role = _s(e['roleLabel']);
    final note = _s(e['note']);
    if (e['ok'] != true) return ('选节点失败（$role）：${_clip(_s(e['error'] ?? note), 120)}', '');
    final headline = '选节点（$role）：用「${_s(node['name'])}」${_s(node['baseUrl']).isEmpty ? '' : ' ${_s(node['baseUrl'])}'}${e['idle'] == true ? '（空闲）' : '（忙）'}';
    return (headline, note);
  }
  if (phase == 'probe-fail') return ('算力节点探测失败：${_clip(_s(e['error']), 100)}', '');
  return ('算力节点事件：${phase.isEmpty ? '(无 phase)' : phase}', '');
}

(String, String) _sessionTurn(Map<String, dynamic> e) {
  final who = _agent(_s(e['agent']));
  final ok = e['ok'] == true;
  final budgetStop = e['budgetStop'] == true;
  final trimmed = ((e['factsTrim'] is Map) ? ((e['factsTrim'] as Map)['count'] as num?)?.toInt() : null) ?? 0;
  final turnChars = (e['turnCharsBefore'] as num?)?.toInt();
  final limit = (e['contextChars'] as num?)?.toInt();
  final turnBit = turnChars == null ? '' : '本轮输入 $turnChars 字符${limit == null ? '' : ' / 上限 $limit'}';
  if (!ok && budgetStop) {
    return ('「$who」本轮输入超上下文上限，已如实停下并升级（未把超限请求发出去，$turnBit）', _clip(_s(e['error']), 400));
  }
  if (!ok) return ('「$who」这轮调用失败：${_clip(_s(e['error']), 100)}', '');
  final bits = <String>[
    if (humanMs(e['elapsedMs']).isNotEmpty) humanMs(e['elapsedMs']),
    if (turnBit.isNotEmpty) turnBit,
    if (e['compressTriggered'] == true) '达到压缩起点（已由该智能体自己写摘要）',
    if (trimmed > 0) '已降级 $trimmed 处大块产物为「摘要+路径」',
    if ((e['addedFacts'] as num?) != null && (e['addedFacts'] as num) > 0) '新增事实 ${_n(e['addedFacts'])} 条',
    if ((e['replyChars'] as num?) != null && (e['replyChars'] as num) > 0) '回复 ${_n(e['replyChars'])} 字',
    if ((e['images'] as List?)?.isNotEmpty == true) '随请求附带 ${(e['images'] as List).length} 张图',
  ];
  return ('「$who」第 ${_n(e['round'])} 轮对话完成${bits.isEmpty ? '' : '（${bits.join('，')}）'}', '');
}

// 「本轮输入被裁剪了什么」（翻成人话）：由 facts-trimmed 事件如实复述——省了多少、剩下多少、全文在哪。
(String, String) _factsTrimmed(Map<String, dynamic> e) {
  final who = _agent(_s(e['agent']));
  final trims = (e['trims'] as List?)?.whereType<Map>().toList() ?? const <Map>[];
  final omitted = trims.fold<int>(0, (sum, t) => sum + (((t['omittedChars'] as num?)?.toInt()) ?? 0));
  final names = trims.map((t) => _s(t['path'])).where((p) => p.isNotEmpty).toList();
  final head = '「$who」本轮输入 ${_n(e['turnCharsAfterTrim'])} 字符超上限（上限 ${_n(e['contextChars'])}）：'
      '已把 ${names.isEmpty ? '大块结构化产物' : names.join('、')} 全文换成「摘要+路径」'
      '（省下 $omitted 字符；事实 ${_n(e['factsCharsBefore'])} → ${_n(e['factsCharsAfter'])} 字符）'
      '${e['stillOver'] == true ? '，但仍超上限 → 如实停下' : ''}';
  final detail = trims
      .map((t) => '· ${_s(t['omitted'])}：省下 ${_n(t['omittedChars'])} 字符（原 ${_n(t['charsBefore'])} → ${_n(t['charsAfter'])}）；完整内容可用 read_file 读取 ${_s(t['path'])}')
      .join('\n');
  return (head, detail);
}

(String, String) _callAgent(Map<String, dynamic> e, String phase) {
  final who = _agent(_s(e['agent']));
  if (phase == 'start') return ('「$who」开始（第 ${_n(e['round'])} 轮）', _clip(_s(e['task']), 160));
  if (phase == 'fail') return ('「$who」失败：${_clip(_s(e['error']), 120)}', '');
  if (phase == 'segment-complete') {
    return ('「$who」交回**完整段表**，整表接收 ${_n(e['accepted'])} 段', _clip(_s(e['note']), 200));
  }
  if (phase == 'segment-deferred') {
    return ('「$who」本轮只收前 ${_n(e['keptNew'])} 段（其余 ${_n(e['deferred'])} 段留给下一轮）', _clip(_s(e['note']), 200));
  }
  if (phase == 'content-done') {
    return ('「$who」切段步完成（${_n(e['chars'])} 字）→ ${_s(e['file'])}', '');
  }
  if (phase == 'content-fail' || phase == 'struct-fail') {
    return ('「$who」${phase == 'content-fail' ? '切段步' : '标注步'}失败：${_clip(_s(e['error']), 120)}', '');
  }
  if (phase == 'done') {
    final out = _s(e['output']);
    final bits = <String>[
      if (out.isNotEmpty) '$out 已写入',
      if ((e['count'] as num?) != null) '${_n(e['count'])} 条',
      if ((e['skipped'] as num?) != null && (e['skipped'] as num) > 0) '跳过 ${_n(e['skipped'])} 条',
    ];
    return ('「$who」完成（${humanMs(e['elapsedMs'])}）：${bits.join('，')}', '');
  }
  return ('「$who」事件：${phase.isEmpty ? '(无 phase)' : phase}', '');
}

(String, String) _structure(Map<String, dynamic> e) {
  final who = _agent(_s(e['agent']));
  final issues = (e['issues'] as List?) ?? const [];
  final head = '结构校验：「$who」${_n(e['count'])} 条${e['ok'] == true ? '，通过' : '，有 ${issues.length} 条提示（不拦截）'}';
  return (head, issues.isEmpty ? '' : issues.map((i) => _clip(_s(i), 120)).join('\n'));
}

(String, String) _callMedia(Map<String, dynamic> e, String phase) {
  final kind = _s(e['kind']);
  final node = _s(e['nodeName']);
  final nodeNote = _s(e['nodeNote']);
  if (kind == 'image') {
    final name = _s(e['name']);
    final type = _s(e['type']);
    final label = _s(e['label']).isEmpty ? (_imageLabels[type] ?? '图') : _s(e['label']);
    final nodeBit = node.isEmpty ? '' : '，节点「$node」';
    if (phase == 'queue') return ('出图$label「$name」：已进入节点队列「$node」，排队中（等待前序任务）', '');
    if (phase == 'generating') {
      final q = minutesOf(_queueMsOf(e));
      return ('出图$label「$name」：排队结束、开始生成${q.isEmpty ? '' : '（排队 $q）'}$nodeBit', nodeNote);
    }
    if (phase == 'fail') {
      final stage = _stageBit(_queueMsOf(e), _genMsOf(e));
      return ('出图失败：$label「$name」—— ${_clip(_s(e['error']), 120)}${stage.isEmpty ? '' : '（$stage）'}', nodeNote);
    }
    if (phase == 'writeback-fail') return ('出图完成但回写失败：「$name」—— ${_clip(_s(e['error']), 120)}', '');
    if (e['skipped'] == true) return ('出图跳过：$label「$name」—— ${_clip(_s(e['reason']), 100)}', '');
    if (phase == 'done') {
      final stage = _stageBit(_queueMsOf(e), _genMsOf(e));
      // 出图放大＝SeedVR2 超分（与出片的「潜空间放大」是两回事）：sizeNote 由出图层按开关如实写，这里原样展示。
      final seedvr = _s(e['sizeNote']);
      final tail = seedvr.isEmpty ? '' : '｜$seedvr';
      return ('出图完成：$label「$name」（${_bytes(e['bytes'])}，${humanMs(e['elapsedMs'])}$nodeBit${stage.isEmpty ? '' : '；$stage'}）$tail', nodeNote);
    }
    return ('出图事件：$name ${phase.isEmpty ? '' : '($phase)'}', '');
  }
  if (kind == 'video') {
    final seg = _seg(e['segment']);
    final tier = _phaseLabels[_s(e['tier'])] ?? '';
    final nodeBit = node.isEmpty ? '' : '，节点「$node」';
    // 这次到底做了哪几步（放大/精修）——由出片层按结构拼好写进日志，这里原样展示，让用户一眼看出。
    final pipeline = _s(e['pipelineNote']);
    final pipeBit = pipeline.isEmpty ? '' : '｜$pipeline';
    if (phase == 'queue') return ('第 $seg 段出片${tier.isEmpty ? '' : '（$tier）'}：已进入节点队列「$node」，排队中（等待前序任务）$pipeBit', nodeNote);
    if (phase == 'generating') {
      final q = minutesOf(_queueMsOf(e));
      return ('第 $seg 段出片${tier.isEmpty ? '' : '（$tier）'}：排队结束、开始生成${q.isEmpty ? '' : '（排队 $q）'}$nodeBit$pipeBit', nodeNote);
    }
    if (phase == 'fail') {
      final stage = _stageBit(_queueMsOf(e), _genMsOf(e));
      return ('第 $seg 段出片失败${tier.isEmpty ? '' : '（$tier）'}：${_clip(_s(e['error']), 140)}${stage.isEmpty ? '' : '（$stage）'}', nodeNote);
    }
    if (phase == 'submitted-only') return ('第 $seg 段出片（$tier）已提交：promptId ${_s(e['promptId'])}$nodeBit —— 已取消（只验证路由，未出片）$pipeBit', nodeNote);
    if (phase == 'notice') return ('第 $seg 段出片提示：${_clip(_s(e['note']), 120)}', '');
    if (phase == 'done') {
      final stage = _stageBit(_queueMsOf(e), _genMsOf(e));
      return ('第 $seg 段出片完成${tier.isEmpty ? '' : '（$tier）'}（成片 ${_bytes(e['bytes'])}，本段 ${_n(e['durationSeconds'])} 秒，渲染 ${humanMs(e['elapsedMs'])}$nodeBit${stage.isEmpty ? '' : '；$stage'}）$pipeBit', nodeNote);
    }
    // 兜底：老日志没有 phase，当作失败/结果
    if (_s(e['file']).isNotEmpty) return ('第 $seg 段出片完成（${_bytes(e['bytes'])}）', '');
    if (_s(e['error']).isNotEmpty) return ('第 $seg 段出片失败：${_clip(_s(e['error']), 140)}', '');
    return ('第 $seg 段出片事件：${phase.isEmpty ? '(无 phase)' : phase}', '');
  }
  return ('媒体事件：${_clip(_s(e['error'] ?? e['note']), 120)}', '');
}

(String, String) _enrich(Map<String, dynamic> e, String phase) {
  final seg = _seg(e['segment']);
  if (phase == 'done') {
    return ('第 $seg 段细化完成：prompt.h3.txt ${_n(e['promptChars'])} 字，引用参考图 ${_n(e['refCount'])} 张（${humanMs(e['elapsedMs'])}）', '');
  }
  if (e['ok'] == false) return ('第 $seg 段细化失败：${_clip(_s(e['error']), 120)}', '');
  return ('第 $seg 段细化：${phase.isEmpty ? '' : phase}', '');
}

(String, String) _continuity(Map<String, dynamic> e, String phase) {
  if (phase == 'tail-extract') {
    return ('从第 ${_seg(e['segment'])} 段成片抽出真实尾帧（${_bytes(e['bytes'])}，${humanMs(e['elapsedMs'])}）', '');
  }
  if (phase == 'facts-ready') {
    return ('第 ${_seg(e['segment'])} 段承接材料已备好（上一段成片：${e['prevVideoReady'] == true ? '有' : '没有'}；尾帧：${e['prevTailOk'] == true ? '有' : '没有'}）', '');
  }
  if (phase == 'notice') return ('跨段接续提示', (_list(e['notes'])).join('\n'));
  return ('跨段连续性：${phase.isEmpty ? '' : phase}', '');
}

(String, String) _transitions(Map<String, dynamic> e, String phase) {
  if (phase == 'done') {
    final need = _list(e['needBridge']);
    final issues = (e['issues'] as List?) ?? const [];
    final head = '转场设计完成：${_n(e['count'])} 处换场设计（清单 ${_n(e['boundaryCount'])} 处）'
        '${need.isEmpty ? '' : '，需转场图 ${need.length} 处：${need.join('、')}'}';
    return (head, issues.isEmpty ? '' : issues.map((i) => _clip(_s(i), 120)).join('\n'));
  }
  if (e['ok'] == false) return ('转场设计失败：${_clip(_s(e['error']), 120)}', '');
  return ('转场设计：${phase.isEmpty ? '' : phase}', '');
}

(String, String) _agentTool(Map<String, dynamic> e) {
  final tool = _s(e['tool']);
  final ok = e['ok'] == true;
  // 谁在调工具（用户 2026-10-09 报障）：这类事件以前一律显示成「总控XXX」——
  //   子 agent（subagent:script 这种）读技能/读文件全被算到总控头上，看不出是谁、干了什么。
  //   by 的形状：'conductor'（总控自己）或 'subagent:<id>'（子 agent）。认不出就写「某 agent」。
  final by = _s(e['by']);
  final who = by.isEmpty || by == 'conductor'
      ? '总控'
      : (by.startsWith('subagent:') ? '「${_agent(by.substring('subagent:'.length))}」' : '「${_agent(by)}」');
  final denied = e['denied'] == true;
  if (tool == 'read_skill') {
    final name = _s(e['name']);
    if (denied || !ok) return ('$who读技能被拒：${name.isEmpty ? '(未指名)' : name} —— ${_clip(_s(e['error']), 120)}', '');
    return ('$who加载技能：${name.isEmpty ? '(未指名)' : name}（${_bytes(e['bytes'])}）', _s(e['path']));
  }
  if (tool == 'write_file') {
    final p = _s(e['path']);
    if (!ok) return ('$who改文件失败：$p —— ${_clip(_s(e['error']), 120)}', '');
    final d = (e['diff'] as Map?) ?? const {};
    final snapshot = _s(e['snapshot']) == 'created' ? '新建' : '修改';
    final backup = _s(e['backup']);
    return ('$who$snapshot文件：$p（+${_n(d['addedLines'])}/-${_n(d['removedLines'])} 行${backup.isEmpty ? '' : '；改前备份 $backup'}）', _clip(_s(e['reason']), 160));
  }
  if (tool == 'run_command') {
    if (e['refused'] == true) return ('$who命令被拒（危险命令）：${_clip(_s(e['cmd']), 80)}', _clip(_s(e['error']), 160));
    if (!ok) return ('$who命令失败（退出码 ${_n(e['exitCode'])}）：${_clip(_s(e['cmd']), 80)}', _clip(_s(e['stderrHead']), 200));
    return ('$who跑命令：${_clip(_s(e['cmd']), 80)} → 退出码 ${_n(e['exitCode'])}（stdout ${_n(e['stdoutChars'])} 字 / stderr ${_n(e['stderrChars'])} 字）', _clip(_s(e['stdoutHead']), 200));
  }
  if (tool == 'read_log') return ('$who读日志${_s(e['targetJobId']).isEmpty ? '' : '（${_s(e['targetJobId'])}）'}：共 ${_n(e['total'])} 条，返回 ${_n(e['returned'])} 条', '');
  if (tool == 'read_session') return ('$who读会话「${_agent(_s(e['agent']))}」${ok ? '：${_n(e['entries'])} 条' : ''}', ok ? '' : _clip(_s(e['error']), 120));
  if (tool == 'read_file') return ('$who读文件 ${_s(e['path'])}${ok ? '（${_n(e['bytes'])} 字节）' : ''}', ok ? '' : _clip(_s(e['error']), 120));
  if (tool == 'list_dir') return ('$who列目录 ${_s(e['path'])}${ok ? '：${_n(e['count'])} 项' : ''}', ok ? '' : _clip(_s(e['error']), 120));
  if (tool == 'read_state') return ('$who读产物 ${_s(e['path'] ?? e['rel'])}${ok ? '' : ' —— ${_clip(_s(e['error']), 120)}'}', '');
  if (tool == 'list_state') return ('$who查看现有产物${ok ? '' : ' —— ${_clip(_s(e['error']), 120)}'}', '');
  return ('$who工具 ${tool.isEmpty ? '(未知)' : tool}${ok ? '' : '失败'}', _clip(_s(e['error']), 120));
}

// 预演出片提示词的四个环节（预演流水线 previsVideo.js 的 stage id → 人话）
const Map<String, String> _previsStageLabels = {
  'scene': '空间光线',
  'performance': '表演',
  'voice': '声线台词',
  'assemble': '组装',
};

String _previsStage(String id) => _previsStageLabels[id] ?? (id.isEmpty ? '' : id);

(String, String) _llm(Map<String, dynamic> e, String phase) {
  final who = _agent(_s(e['agent']));
  final model = _s(e['model']);
  if (phase == 'request') {
    return ('「$who」请求模型${model.isEmpty ? '' : '（$model）'}：第 ${_n(e['round'])} 轮、输入 ${_n(e['chars'])} 字符', '');
  }
  return ('「$who」模型调用：${phase.isEmpty ? '(无 phase)' : phase}', '');
}

(String, String) _previs(Map<String, dynamic> e, String phase) {
  final who = _s(e['agent']).isEmpty ? '' : '「${_agent(_s(e['agent']))}」';
  final scene = _s(e['scene']);
  final sceneBit = scene.isEmpty ? '' : '「$scene」';
  final seg = _seg(e['segment']);
  final segBit = seg.isEmpty ? '' : '第 $seg 段';
  final warnings = (e['warnings'] as List?) ?? const [];
  final warnDetail = warnings.isEmpty ? '' : warnings.map((w) => _clip(_s(w), 240)).join('\n');
  switch (phase) {
    case 'start':
      return ('$who开始处理$sceneBit${(e['images'] as num?) != null ? '（看图 ${_n(e['images'])} 张）' : ''}', '');
    case 'pass':
      return ('$who$sceneBit复核通过：这一版不用第二轮', _clip(_s(e['why']), 240));
    case 'fixed':
      final fixedCount = e['boxes']
          ?? (e['cameras'] is List ? (e['cameras'] as List).length : null)
          ?? (e['slots'] is List ? (e['slots'] as List).length : null);
      return ('$who$sceneBit复核发现问题，已就地改掉（${_n(fixedCount)} 项）', _clip(_s(e['why']), 240));
    case 'done':
      if ((e['count'] as num?) != null && e['ids'] is List) {
        final ids = (e['ids'] as List).map((x) => _s(x)).where((x) => x.isNotEmpty).join('、');
        return ('$who$sceneBit已出 ${_n(e['count'])} 个${ids.isEmpty ? '' : '（$ids）'}', '');
      }
      if ((e['boxes'] as num?) != null) {
        return ('$who$sceneBit结构已定：体量 ${_n(e['boxes'])} 个、机位 ${_n(e['cameras'])} 台、站位 ${_n(e['slots'])} 个', _clip(_s(e['summary']), 300));
      }
      if ((e['renders'] as List?) != null) {
        final n = (e['renders'] as List).length;
        return ('$sceneBit白模已渲染 $n 个机位${warnings.isEmpty ? '' : '（${warnings.length} 条告警）'}', warnDetail);
      }
      if ((e['items'] as num?) != null) {
        return ('$who$sceneBit清单已出：${_n(e['items'])} 条（主要 ${_n(e['prominent'])} 条，异常 ${_n(e['badItems'])} 条）', '');
      }
      return ('$who$sceneBit处理完成', '');
    case 'render-start':
      return ('$sceneBit开始渲染白模（${_n(e['cameras'])} 个机位、${_n(e['actors'])} 个角色）', '');
    case 'prev-render-images':
      return ('第 ${_n(e['round'])} 轮白模图已备好（上一轮图在 ${_s(e['dir'])}${e['fellBack'] == true ? '；本轮渲图失败，回退用上一轮' : ''}）', '');
    case 'stage-start':
      return ('预演出片提示词·${_previsStage(_s(e['stage']))}环节开始', '');
    case 'stage-done':
      return ('预演出片提示词·${_previsStage(_s(e['stage']))}环节完成（${_n(e['chars'])} 字）', '');
    case 'shots-done':
      return ('$segBit镜头表已定，预演视频 → ${_s(e['videoRel']).isEmpty ? '（未渲）' : _s(e['videoRel'])}', warnDetail);
    case 'scene-video-done':
      final miss = (e['missingSegments'] as List?) ?? const [];
      return ('「$scene」整场预演视频已拼：${_n(e['clips'])} 条镜头 → ${_s(e['videoRel'])}'
          '${miss.isEmpty ? '' : '（缺第 ${miss.map((x) => _n(x)).join('、')} 段）'}', _clip(_s(e['note']), 200));
    case 'auto-pick':
      return ('$segBit拍板：用第 ${_n(e['picked'])} 套${e['byReview'] == true ? '（评审推荐）' : '（评审没给推荐，先取第 1 套）'}', _s(e['note']));
    case 'model-done':
      return ('$sceneBit白模完成（${_n(e['rounds'])} 轮）', '');
    // 单点改站位（用户 2026-10-25）：改了谁的朝向/姿势、只重渲了白模——网页端要说清"没整场重做"。
    case 'slots-patched':
      final ch = (e['changed'] as List?) ?? const [];
      final bits = ch.map((c) {
        final m = Map<String, dynamic>.from(c as Map);
        final f = ((m['fields'] as List?) ?? const []).map((x) => _s(x)).join('/');
        return '${_s(m['id'])}（$f${m['heading'] == null ? '' : '，朝 ${m['heading']}°'}${_s(m['pose']).isEmpty ? '' : '，${_s(m['pose'])}'}）';
      }).join('、');
      return ('$sceneBit人物站位已单独改：$bits', _clip(_s(e['note']), 160));
    case 'slots-rerendered':
      final rs = (e['renders'] as List?) ?? const [];
      return ('$sceneBit改完只重渲了白模（${rs.length} 张图，没重做体量/机位）', '');
    case 'slots-render-fail':
      return ('$sceneBit站位改动已落盘，但重渲失败：${_clip(_s(e['error']), 140)}', '');
    // 看图就地追加（用户 2026-10-25）：只往 boxes 里加、只重渲，原有体量一条不动。
    case 'added':
      final items = (e['added'] as List?) ?? const [];
      return ('$sceneBit就地补建：已追加 ${_n(e['ops'])} 处（${items.map((x) => _s(x)).join('、')}），boxes ${_n(e['boxes'])} 条',
          _clip(_s(e['why']), 200));
    case 'space-rerendered':
    case 'add-rerendered':
      final rs2 = (e['renders'] as List?) ?? const [];
      return ('$sceneBit改完只重渲了白模（${rs2.length} 张图，没跑 agent、没重排体量）', '');
    case 'space-render-fail':
      return ('$sceneBit规格改动已落盘，但重渲失败：${_clip(_s(e['error']), 140)}', '');
    // 躺姿校正落盘（用户 2026-10-25）：网页端要能看清"这次存的到底是什么"，不然又成了"没保存"。
    case 'lie-fix-saved':
      final poses = (e['poses'] as List?) ?? const [];
      final fixes = (e['lieFixes'] as List?) ?? const [];
      final detail = fixes.map((f) {
        final m = Map<String, dynamic>.from(f as Map);
        return '${_s(m['pose'])}：放倒 ${m['rotX']}°／纠偏 ${m['rollDeg']}°／收臂外偏 ${m['sideOffset']}／贴面 ${m['contactPct']}（${_s(m['from'])}）';
      }).join('；');
      return ('$sceneBit躺姿校正已存盘：${poses.map((p) => _s(p)).join('、')}',
          '${_s(e['note'])}${detail.isEmpty ? '' : '；$detail'}');
    case 'video-start':
      final size = (e['size'] is List && (e['size'] as List).length == 2) ? '${(e['size'] as List)[0]}×${(e['size'] as List)[1]}' : '';
      return ('$segBit开始渲预演视频（${_n(e['frames'])} 帧 @${_n(e['fps'])}fps${size.isEmpty ? '' : '，$size'}）', '');
    case 'video-done':
      return ('$segBit预演视频已出：${_s(e['file']).isEmpty ? _s(e['videoRel']) : _s(e['file'])}', '');
    case 'scenes-done':
      final missing = (e['missing'] as List?) ?? const [];
      return ('场景图收表：${_n(e['scenes'])} 个场景${missing.isEmpty ? '，都已有图' : '，缺图 ${missing.length} 个：${missing.map((m) => _s(m)).join('、')}'}', '');
    default:
      return ('预演事件${sceneBit.isEmpty ? '' : '（$sceneBit）'}：${phase.isEmpty ? '(无 phase)' : phase}', '');
  }
}

(String, String) _step(Map<String, dynamic> e, String phase) {
  final label = _s(e['label']).isEmpty ? _s(e['step']) : _s(e['label']);
  if (phase == 'run') return ('单步执行：$label（不自动往下）', _clip(_s(e['note']), 160));
  if (phase == 'done') {
    final changed = (e['changed'] as List?) ?? const [];
    final err = _s(e['error']);
    return ('「$label」跑完${e['ok'] == true ? '' : '（失败）'}：产物变动 ${changed.length} 个文件',
        _clip(err.isNotEmpty ? err : _s(e['note']), 220));
  }
  return ('单步：$label（${phase.isEmpty ? '(无 phase)' : phase}）', '');
}

const Map<String, String> _issueKindLabels = {
  'agent': '智能体',
  'qc': '质检',
  'media': '媒体',
  'previs': '预演',
  'structure': '结构',
  'conductor': '总控',
};
const Map<String, String> _issueStatusLabels = {'open': '待处理', 'closed': '已处理', 'resolved': '已处理'};

String _issueKind(String id) => _issueKindLabels[id] ?? (id.isEmpty ? '未知类别' : id);
String _issueStatus(String id) => _issueStatusLabels[id] ?? (id.isEmpty ? '状态未知' : id);

// 段循环里 stage 用的是工序 id（enrich / qc:segment / previs:video …）→ 人话。
// **名称只从 names.dart 取**（唯一一份）：这里只留 names.dart 没覆盖的"非 agent 工序"。
//   qc:xx / enrich / segment 等 agent id 全部交给 agentName(id)，不再另立第二份表。
const Map<String, String> _stageStepLabels = {
  'acting': '表演方案',
  'previs:model': '3D 白模',
  'previs:video': '预演视频/出片提示词',
  'media:video': '出片',
};

String _stageStep(String id) {
  final local = _stageStepLabels[id];
  if (local != null) return local;
  final named = agentName(id);
  if (named.isNotEmpty) return named;
  return id.isEmpty ? '未知工序' : id;
}

(String, String) _cycle(Map<String, dynamic> e, String phase) {
  final seg = _seg(e['segment']);
  switch (phase) {
    case 'blocked':
      return ('第 $seg 段准备受阻（${_stageStep(_s(e['stage']))}）：${_clip(_s(e['error']), 220)}', '');
    case 'ready':
    case 'ready-auto':
      return ('第 $seg 段准备完毕：${_n(e['shots'])} 镜、参考图 ${_n(e['refs'])} 张${phase == 'ready-auto' ? '，已自动通过' : '，等你确认'}', _s(e['note']));
    case 'draft':
    case 'draft-auto':
      return ('第 $seg 段草稿档已出（${_bytes(e['bytes'])}）${phase == 'draft-auto' ? '，已自动通过' : '，等你确认'}', _s(e['note']));
    case 'final':
    case 'final-auto':
      return ('第 $seg 段正片档已出（${_bytes(e['bytes'])}）${phase == 'final-auto' ? '，已自动通过' : '，等你确认'}', _s(e['note']));
    case 'qc-block':
      return ('第 $seg 段成片自检没过（${_s(e['status'])}）：没建确认卡，先按它指出的问题改', _clip(_s(e['note']), 240));
    case 'await-model':
      return ('第 $seg 段白模已出：停下等确认，通过后再排镜头/出预演', _s(e['note']));
    case 'prompt-after-previs':
      return ('第 $seg 段：预演视频比提示词新 → 已按预演重写提示词（绑 <Video 1>）', _s(e['note']));
    case 'prompt-after-previs-failed':
      return ('第 $seg 段：预演视频比提示词新，但重写提示词失败（已如实记下，仍按现有提示词出片）', _clip(_s(e['note']), 200));
    default:
      return ('段循环事件：${phase.isEmpty ? '(无 phase)' : phase}', _clip(_s(e['note']), 200));
  }
}

const Map<String, String> _restructureOpLabels = {
  'delete': '删除',
  'merge': '合并',
  'split': '拆分',
  'update': '修改',
  'insert': '新增',
};

(String, String) _restructure(Map<String, dynamic> e, String phase) {
  if (e['ok'] == false) return ('段结构调整失败：${_clip(_s(e['error']), 180)}', '');
  if (phase != 'done') return ('段结构调整：${phase.isEmpty ? '(无 phase)' : phase}', '');
  final s = (e['summary'] as Map?) ?? const {};
  final ops = (s['ops'] as List?) ?? const [];
  final kinds = ops
      .map((o) => _restructureOpLabels[_s((o is Map) ? o['op'] : '')] ?? _s((o is Map) ? o['op'] : ''))
      .where((x) => x.isNotEmpty)
      .toSet()
      .join('、');
  final reasons = ops.map((o) => _s((o is Map) ? o['reason'] : '')).where((x) => x.isNotEmpty).join('；');
  return ('段结构已调整：${_n(e['fromCount'])} 段 → ${_n(e['toCount'])} 段${ops.isEmpty ? '' : '（${ops.length} 处${kinds.isEmpty ? '' : '：$kinds'}）'}', _clip(reasons, 320));
}

(String, String) _qc(Map<String, dynamic> e, String phase) {
  final who = _agent(_s(e['agent']));
  if (phase == 'done') {
    // 结论人话**唯一一份**在 qc_mapper.renderQcConclusion（会话消息与日志共用；此处不另写一套）。
    final text = renderQcConclusion(
      agent: _s(e['agent']),
      fixes: (e['applied'] as List?) ?? const [],
      escalations: (e['escalations'] as List?) ?? const [],
    );
    return ('「$who」$text', _clip(_s(e['summary']), 300));
  }
  if (phase == 'fail') return ('质检「$who」失败：${_clip(_s(e['error']), 120)}', '');
  if (phase == 'start') return ('质检「$who」开始', '');
  return ('质检「$who」：${phase.isEmpty ? '' : phase}', '');
}
