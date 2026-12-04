// 会话渲染的**唯一一份**映射实现：把各 agent 返回的原始内容（JSON）映射成「人话」。
//
// 铁律：
//   · 程序只做「字段 → 人话」的映射，**不猜内容、不替事实说谎**；
//   · 映射不出来就如实保留原文（原始文本始终可展开核对），绝不假装看不见；
//   · 渲染规则只在这里一处，widget 不许各写一套。
import 'dart:convert';

import 'names.dart';
// QC 结论的人话映射**只写一处**（qc_mapper.dart）：会话渲染、运行日志、以及外面的调用都取同一份。
import 'qc_mapper.dart';

export 'qc_mapper.dart' show renderQcConclusion, renderQcVideo, renderToolCalls;

/// 一条会话消息渲染后的结果。
class RenderedEntry {
  RenderedEntry({required this.headline, this.detail = '', required this.raw, required this.hasRaw});

  final String headline; // 默认视图（人话）
  final String detail; // 人话补充（可为空）
  final String raw; // 原始文本（默认折叠）
  final bool hasRaw; // 是否显示「展开原始内容」
}

// ── 翻译表（只做标签翻译，不解读内容） ──
const Map<String, String> _kindLabels = {
  'prop': '道具',
  'worn': '穿戴在角色身上（不出单品图）',
  'dressing': '场景陈设（不出单品图）',
};

const Map<String, String> _refTypeLabels = {
  'character': '角色',
  'scene': '场景',
  'prop': '道具',
  'prevTail': '上一段尾帧',
};

String _s(dynamic v) => (v ?? '').toString().trim();
String _num(dynamic v) => v == null ? '' : v.toString();

String _clip(String s, [int n = 46]) {
  final one = s.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (one.length <= n) return one;
  return '${one.substring(0, n)}…';
}

String _mb(dynamic v) {
  if (v is num && v > 0) return '${(v / 1000000).toStringAsFixed(1)} MB';
  return '大小未知';
}

/// 宽松解析 JSON：容忍 ``` 围栏与前后解释文字，取第一个 `{` 到最后一个 `}`。
dynamic _parseJson(String t) {
  var s = t.trim();
  final i = s.indexOf('{');
  final j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  s = s.substring(i, j + 1);
  try {
    return jsonDecode(s);
  } catch (_) {
    return null;
  }
}

/// 唯一入口：把一条会话消息映射成人话。
/// - role=system：由调用方隐藏（这里不处理正文）。
/// - role=assistant：按所属 agent 映射；映射不出且像 JSON → **主视图不再显示裸 JSON**（改为提示 + 可展开原始内容）。
/// - role=user：工具结果映射成人话；其它（原文/材料）原样显示；若是裸 JSON → 同样不显示裸 JSON。
RenderedEntry renderSessionEntry({required String agent, required String role, required String text}) {
  final t = text.trim();
  if (t.isEmpty) return RenderedEntry(headline: '（空消息）', raw: text, hasRaw: false);

  if (role == 'assistant') {
    // 先取「第一个配平的 JSON 对象/数组」（容忍前后带分析文字、``` 围栏），再退回首尾括法。
    final slice = _balancedSlice(t);
    final parsed = (slice != null ? _parseJson(slice) : null) ?? _parseJson(t);
    if (parsed is Map) {
      final head = _renderAssistant(agent, Map<String, dynamic>.from(parsed));
      if (head != null && head.trim().isNotEmpty) {
        // 人话在主视图；JSON 前后的分析文字降为补充行；原始内容始终可展开
        final prose = slice == null ? '' : _clip(t.replaceFirst(slice, ''), 300);
        return RenderedEntry(headline: head, detail: prose, raw: text, hasRaw: true);
      }
    }
    if (_looksLikeJson(t)) {
      return RenderedEntry(
        headline: '（这段内容是结构化数据，暂无可读的中文翻译）——点「展开原始内容」核对原文',
        raw: text, hasRaw: true,
      );
    }
    return RenderedEntry(headline: t, raw: text, hasRaw: false);
  }

  if (role == 'user' && t.startsWith('【上一轮工具结果】')) {
    return RenderedEntry(headline: _renderToolResults(t), raw: text, hasRaw: true);
  }
  // 子 agent 的工具结果（【工具结果（第 N 轮…）】+ JSON 数组）：逐条翻成人话，原始内容可展开
  if (role == 'user' && t.startsWith('【工具结果')) {
    return RenderedEntry(headline: _renderSubAgentToolResults(t), raw: text, hasRaw: true);
  }

  // user / 其它角色：像 JSON 就不在主页裸放（如实提示 + 可展开）。
  if (_looksLikeJson(t)) {
    return RenderedEntry(
      headline: '（这段内容是结构化数据，暂无可读的中文翻译）——点「展开原始内容」核对原文',
      raw: text, hasRaw: true,
    );
  }
  return RenderedEntry(headline: t, raw: text, hasRaw: false);
}

/// 取字符串里第一个**配平**的 JSON 对象/数组（容忍前后解释文字与 ``` 围栏、字符串内的括号）。
/// 认不出（未配平，如被截断）→ 返回 null（如实认不出，不硬猜）。
String? _balancedSlice(String t) {
  final s = t.trim();
  var start = -1;
  for (var i = 0; i < s.length; i += 1) {
    if (s[i] == '{' || s[i] == '[') { start = i; break; }
  }
  if (start < 0) return null;
  final open = s[start];
  final close = open == '{' ? '}' : ']';
  var depth = 0;
  var inStr = false;
  var esc = false;
  for (var i = start; i < s.length; i += 1) {
    final c = s[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (c == '\\') { esc = true; }
      else if (c == '"') { inStr = false; }
      continue;
    }
    if (c == '"') { inStr = true; continue; }
    if (c == open) { depth += 1; }
    else if (c == close) {
      depth -= 1;
      if (depth == 0) return s.substring(start, i + 1);
    }
  }
  return null;
}

/// 粗判「像（或被截断的）JSON」：去掉 ``` 围栏后以 { 或 [ 开头（纯结构判断，不解读内容）。
/// 用"开头"而不是"首尾都要对"：被截断的 JSON（少一个 `}`）同样不许把裸 JSON 铺到主视图。
bool _looksLikeJson(String t) {
  var s = t.trim();
  final fence = RegExp(r'^```[a-zA-Z]*\s*([\s\S]*?)\s*```$').firstMatch(s);
  if (fence != null) s = fence.group(1)!.trim();
  if (s.length < 2) return false;
  return s.startsWith('{') || s.startsWith('[');
}

String? _renderAssistant(String agent, Map<String, dynamic> p) {
  switch (agent) {
    case 'roles':
      if (p['characters'] is List) return _renderRoles(p);
      return null;
    case 'scenes':
      if (p['scenes'] is List) return _renderScenes(p);
      return null;
    case 'props':
      if (p['props'] is List) return _renderProps(p);
      return null;
    case 'segment':
      if (p['segments'] is List) return _renderSegments(p);
      return null;
    case 'enrich':
      if (p['sections'] is Map || p['refImages'] is List || _s(p['promptH3']).isNotEmpty) return _renderEnrich(p);
      return null;
    case 'transitions':
      if (p['transitions'] is List) return _renderTransitions(p);
      return null;
    case 'conductor':
      if (p['say'] != null || p['calls'] is List) return _renderConductor(p);
      return null;
    default:
      final tc = renderToolCalls(p);
      if (tc != null) return tc;
      if (agent.startsWith('qc')) {
        if (p['verdict'] != null || p['fixes'] is List || p['escalations'] is List) {
          return renderQcConclusion(
            agent: agent,
            fixes: (p['fixes'] as List?) ?? const [],
            escalations: (p['escalations'] as List?) ?? const [],
          );
        }
        // qc:video 的结论形状（ok/confident/issues/promptFeedback…）：与 fixes/escalations 形状不同，单独映射
        if (p['ok'] != null || p['confident'] != null || p['issues'] != null || p['promptFeedback'] != null) return renderQcVideo(p);
      }
      return null;
  }
}

// ── 各 agent 的人话渲染 ──

String _renderRoles(Map<String, dynamic> p) {
  final chars = (p['characters'] as List?) ?? const [];
  final skipped = (p['skipped'] as List?) ?? const [];
  final b = StringBuffer();
  b.writeln('角色 ${chars.length} 个：');
  if (chars.isEmpty) b.writeln('（没有提取到角色）');
  for (final c in chars) {
    final m = Map<String, dynamic>.from(c as Map);
    final name = _s(m['name']);
    final bits = <String>[];
    final anchor = _clip(_s(m['appearanceAnchor']));
    if (anchor.isNotEmpty) bits.add(anchor);
    final wardrobe = _clip(_s(m['wardrobe']), 24);
    if (wardrobe.isNotEmpty) bits.add('着装：$wardrobe');
    final img = (m['image'] as Map?) ?? const {};
    final hasImg = _s(img['id']).isNotEmpty || _s(img['prompt']).isNotEmpty;
    if (m['voiceOnly'] == true) bits.add('仅声音出场');
    if (!hasImg) bits.add('不出参考图');
    b.writeln('· $name${bits.isEmpty ? '' : ' —— ${bits.join('；')}'}');
  }
  if (skipped.isNotEmpty) {
    final names = skipped.map((s) => _s((s as Map)['name'])).where((x) => x.isNotEmpty).toList();
    b.writeln('（另有 ${skipped.length} 条判定为非角色${names.isEmpty ? '' : '：${names.join('、')}'}）');
  }
  return b.toString().trimRight();
}

String _renderScenes(Map<String, dynamic> p) {
  final list = (p['scenes'] as List?) ?? const [];
  final b = StringBuffer('场景 ${list.length} 个：\n');
  if (list.isEmpty) b.writeln('（没有提取到场景）');
  for (final s in list) {
    final m = Map<String, dynamic>.from(s as Map);
    final name = _s(m['name']);
    final desc = _clip(_s(m['space']).isNotEmpty ? _s(m['space']) : _s(m['visualAnchor']));
    b.writeln('· $name${desc.isEmpty ? '' : ' —— $desc'}');
  }
  return b.toString().trimRight();
}

String _renderProps(Map<String, dynamic> p) {
  final list = (p['props'] as List?) ?? const [];
  final b = StringBuffer('道具 ${list.length} 个：\n');
  if (list.isEmpty) b.writeln('（没有提取到道具）');
  for (final s in list) {
    final m = Map<String, dynamic>.from(s as Map);
    final name = _s(m['name']);
    final kindKey = _s(m['kind']);
    final kind = _kindLabels[kindKey] ?? (kindKey.isEmpty ? '道具' : kindKey);
    final img = (m['image'] as Map?) ?? const {};
    final hasImg = _s(img['prompt']).isNotEmpty;
    final owner = _s(m['owner']);
    final bits = <String>['$kind${hasImg ? '，出单品图' : ''}'];
    if (owner.isNotEmpty) bits.add('归「$owner」');
    b.writeln('· $name —— ${bits.join('；')}');
  }
  return b.toString().trimRight();
}

String _renderSegments(Map<String, dynamic> p) {
  final list = (p['segments'] as List?) ?? const [];
  final b = StringBuffer('切成 ${list.length} 段：\n');
  if (list.isEmpty) b.writeln('（没有产出任何段）');
  const circles = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  for (var i = 0; i < list.length; i++) {
    final m = Map<String, dynamic>.from(list[i] as Map);
    final scene = _s(m['scene']);
    final title = _s(m['title']);
    final startU = _num(m['startUnit']);
    final endU = _num(m['endUnit']);
    final sec = _num(m['estSeconds']);
    final mark = i < circles.length ? circles[i] : '(${i + 1})';
    final head = '${scene.isEmpty ? '' : '【$scene】'}$title';
    final tailBits = <String>[
      if (startU.isNotEmpty && endU.isNotEmpty) '第 $startU–$endU 句',
      if (sec.isNotEmpty) '约 $sec 秒',
    ].join('，');
    b.writeln('$mark $head${tailBits.isEmpty ? '' : '（$tailBits）'}');
  }
  return b.toString().trimRight();
}

String _renderEnrich(Map<String, dynamic> p) {
  final seg = _num(p['segment']);
  final sections = (p['sections'] as Map?) ?? const {};
  final refs = (p['refImages'] as List?) ?? const [];
  final missing = (p['missing'] as List?) ?? const [];
  final b = StringBuffer('第 ${seg.isEmpty ? '?' : seg} 段 H3 分镜提示词：');
  if (sections.isNotEmpty) {
    final empty = kSectionLabels.keys.where((k) => _s(sections[k]).isEmpty).toList();
    if (empty.isEmpty) {
      b.write('六节正文齐全');
    } else {
      b.write('缺 ${empty.length} 节正文（${empty.map((k) => kSectionLabels[k]).join('、')}）');
    }
  } else if (_s(p['promptH3']).isNotEmpty) {
    b.write('整段提示词已给出');
  } else {
    b.write('未产出正文');
  }
  if (refs.isNotEmpty) {
    final rs = refs.map((r) {
      final m = Map<String, dynamic>.from(r as Map);
      final n = _s(m['name']);
      final t = _refTypeLabels[_s(m['type'])] ?? '';
      return t.isEmpty ? n : '$n（$t）';
    }).join('、');
    b.write('；引用参考图 ${refs.length} 张：$rs');
  } else {
    b.write('；未引用任何参考图');
  }
  if (missing.isEmpty) {
    b.write('；无缺失。');
  } else {
    final names = missing.map((m) => _s((m as Map)['name'])).where((x) => x.isNotEmpty).toList();
    b.write('；缺 ${missing.length} 项${names.isEmpty ? '' : '（${names.join('、')}）'}——已回给总控裁决。');
  }
  return b.toString();
}

String _renderTransitions(Map<String, dynamic> p) {
  final list = (p['transitions'] as List?) ?? const [];
  final b = StringBuffer('转场设计 ${list.length} 处：\n');
  if (list.isEmpty) b.writeln('（没有产出任何换场设计）');
  for (final t in list) {
    final m = Map<String, dynamic>.from(t as Map);
    final idx = _num(m['index']);
    final tech = _s(m['technique']);
    final need = _s(m['bridgeNeed']);
    final from = _s(m['fromScene']);
    final to = _s(m['toScene']);
    final head = (from.isNotEmpty && to.isNotEmpty) ? '$from→$to' : '第 $idx 处换场';
    final bits = <String>[
      if (tech.isNotEmpty) '手法：$tech',
      if (need.isNotEmpty) '转场图：$need',
    ];
    b.writeln('· $head${bits.isEmpty ? '' : ' —— ${bits.join('；')}'}');
  }
  return b.toString().trimRight();
}

/// 子 agent 的「工具结果」user 消息（【工具结果（第 N 轮…）】+ JSON 数组）→ 人话。
/// 逐条走 `_describeResult`（同一映射）；**绝不把工具结果里的原文/二进制原样铺在主视图**（那是乱码的来源）。
String _renderSubAgentToolResults(String text) {
  // 结果是一个 **JSON 数组**（顶层是数组），故用 `_balancedSlice` + jsonDecode（`_parseJson` 只认对象）。
  final slice = _balancedSlice(text);
  dynamic parsed;
  if (slice != null) {
    try { parsed = jsonDecode(slice); } catch (_) { parsed = null; }
  }
  final rows = <String>[];
  if (parsed is List) {
    for (final e in parsed) {
      if (e is! Map) { rows.add('· 一条工具结果'); continue; }
      final tool = _s(e['tool']);
      final inner = (e['result'] is Map) ? Map<String, dynamic>.from(e['result'] as Map) : const <String, dynamic>{};
      final described = _describeResult(jsonEncode(inner));
      if (described != null) { rows.add('· $described'); continue; }
      final path = _s(inner['path']);
      rows.add('· ${tool.isEmpty ? '工具' : tool}${path.isEmpty ? '' : ' $path'} ${inner['ok'] == false ? '✘ ${_clip(_s(inner['error']), 60)}' : '✔'}');
    }
  }
  final head = '工具结果（${parsed is List ? parsed.length : '?'} 个）';
  return rows.isEmpty ? '$head（内容不可读，见展开原文）' : '$head：\n${rows.join('\n')}';
}

String _callLabel(dynamic argsRaw, String tool) {
  final args = argsRaw is Map ? Map<String, dynamic>.from(argsRaw) : const <String, dynamic>{};
  if (tool == 'call_agent') {
    final role = _s(args['role']);
    return '起「${agentName(role)}」';
  }
  if (tool == 'call_media') {
    final kind = _s(args['kind']);
    if (kind == 'image') {
      final name = _s(args['name']);
      final type = _s(args['type']);
      return '出图：$name${type.isEmpty ? '' : '（${_refTypeLabels[type] ?? type}）'}';
    }
    if (kind == 'video') return '出片：第 ${_num(args['segment'] ?? args['index'])} 段';
  }
  if (tool == 'read_state') return '读 ${_s(args['path'])}';
  if (tool == 'list_state') return '查看现有产物';
  if (tool == 'segment_status') return '查看每段进度';
  return tool.isEmpty ? '工具调用' : tool;
}

String _renderConductor(Map<String, dynamic> p) {
  final say = _s(p['say']);
  final calls = (p['calls'] as List?) ?? const [];
  final done = p['done'] == true;
  final b = StringBuffer();
  if (say.isNotEmpty) b.write(say);
  if (calls.isEmpty) {
    if (b.isNotEmpty) b.write('\n');
    b.write(done ? '（本轮无动作，任务完成）' : '（本轮无动作）');
  } else {
    if (b.isNotEmpty) b.write('\n');
    b.write('本轮动作 ${calls.length} 个：');
    for (final c in calls) {
      final m = Map<String, dynamic>.from(c as Map);
      b.write('\n· ${_callLabel(m['args'], _s(m['tool']))}');
    }
    if (done) b.write('\n（已标记完成）');
  }
  return b.toString();
}

// ── 工具结果（user 消息里回灌给总控的【上一轮工具结果】） ──

String _renderToolResults(String text) {
  final out = <String>[];
  for (final line in text.split('\n')) {
    final l = line.trim();
    if (!l.startsWith('- ')) continue;
    final idx = l.indexOf(' → ');
    final callPart = idx > 0 ? l.substring(0, idx) : l;
    final resultPart = idx > 0 ? l.substring(idx + 3) : '';
    out.add('· ${_describeResult(resultPart) ?? _clip(callPart, 70)}');
  }
  if (out.isEmpty) return _clip(text, 120);
  return '上一轮工具结果（${out.length} 个）：\n${out.join('\n')}';
}

String? _describeResult(String resultPart) {
  final parsed = _parseJson(resultPart);
  if (parsed is! Map) return null;
  final p = Map<String, dynamic>.from(parsed);
  final tool = _s(p['tool']);
  final ok = p['ok'] == true;
  if (tool == 'call_media') {
    final kind = _s(p['kind']);
    if (kind == 'image') {
      final name = _s(p['name']);
      final label = _s(p['label']);
      final type = _s(p['type']);
      final head = '出图：$name${label.isEmpty ? '' : ' $label'}${type.isEmpty ? '' : '（${_refTypeLabels[type] ?? type}）'}';
      if (ok) return '$head ✔（${_mb(p['bytes'])}）';
      if (p['skipped'] == true) return '$head — 跳过：${_clip(_s(p['reason']), 60)}';
      return '$head ✘ ${_clip(_s(p['error']), 70)}';
    }
    if (kind == 'video') {
      final seg = _num(p['segment']);
      if (ok) return '出片：第 $seg 段 ✔（${_mb(p['bytes'])}，${_num(p['durationSeconds'])} 秒）';
      return '出片：第 $seg 段 ✘ ${_clip(_s(p['error']), 70)}';
    }
  }
  if (tool == 'call_agent') {
    final role = _s(p['role']);
    final label = agentName(role);
    if (ok) {
      final seg = _num(p['segment']);
      final count = _num(p['count']);
      final refCount = _num(p['refCount']);
      final out = _s(p['output']);
      final bits = <String>[
        if (seg.isNotEmpty) '第 $seg 段',
        if (refCount.isNotEmpty) '参考图 $refCount 张',
        if (count.isNotEmpty) '$count 条',
      ];
      return '$label ✔${out.isEmpty ? '' : ' → $out'}${bits.isEmpty ? '' : '（${bits.join('，')}）'}';
    }
    return '$label ✘ ${_clip(_s(p['error']), 70)}';
  }
  if (tool == 'read_state') {
    final path = _s(p['path']);
    return ok ? '读 $path ✔' : '读 $path ✘ ${_clip(_s(p['error']), 60)}';
  }
  if (tool == 'list_state') return '查看现有产物 ${ok ? '✔' : '✘'}';
  if (tool == 'segment_status') return '查看每段进度 ${ok ? '✔' : '✘'}';
  return '${tool.isEmpty ? '工具结果' : tool} ${ok ? '✔' : '✘'}';
}
