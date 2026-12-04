// 质检（QC）结论 → 人话的**唯一一份**映射（会话消息渲染与运行日志翻译都取这里）。
//
// 为什么单独成文件：session_mapper（会话渲染）与 log_mapper（运行日志）都很长，为单文件行数拆出；
// **映射口径本身只此一处**——改说法只改这个文件，两边自动一致（不许各写一套）。
//
// 铁律：只做「字段 → 中文句子」的映射，**不猜内容、不替事实说谎**；认不出的字段如实原样保留。
//   · QC 结论有两套形状：① fixes/escalations（qc:extract、qc:segment）
//     ② ok/confident/issues/promptFeedback/description/anchors/keepMemory（qc:video）。
//   · qc:video 这份 JSON **没有段号/档位字段**，故不编"第 N 段（正片档）"，只按它真给的字段说。
//   · 各质检的**中文名**取自唯一一份名称表 names.dart（agentName），本文件**不再自带名称表**。
import 'names.dart';

// ── 标签表（只做标签翻译，不解读内容） ──
const Map<String, String> kNeedsLabels = {
  'rerun:roles': '重跑角色提取',
  'rerun:scenes': '重跑场景提取',
  'rerun:props': '重跑道具提取',
  'rerun:extract': '重跑提取',
  'rerun:segment': '重跑分段',
  'rerun:enrich': '重跑段内细化',
  'conflict:conductor': '交总控裁决',
  'conductor': '交总控裁决',
};

const Map<String, String> kSectionLabels = {
  'subject_definitions': '主体定义',
  'summary': '摘要',
  'retention_analysis': '保留分析',
  'detailed_description': '详细描述',
  'overall_soundscape': '整体声场',
  'non_diegetic_music': '非叙事音乐',
};

const Map<String, String> kFieldLabels = {
  'appearanceAnchor': '外貌锚点',
  'wardrobe': '着装',
  'build': '体型',
  'age': '年龄',
  'height': '身高',
  'space': '空间',
  'lighting': '光线',
  'palette': '色调',
  'materials': '材质',
  'visualAnchor': '视觉锚点',
  'image': '参考图',
  'usage': '参考图用途',
  'prompt': '生图提示词',
  'id': '参考图编号',
  'file': '参考图文件',
  'name': '名称',
  'aliases': '别名',
  'kind': '类型',
  'anchor': '出现方式',
  'scene': '场景',
  'owner': '归属',
  'trajectory': '轨迹',
  'interactive': '是否交互',
  'states': '状态',
  'summary': '摘要',
  'title': '标题',
  'estSeconds': '预估时长',
  'startUnit': '起始句',
  'endUnit': '结束句',
  'index': '序号',
  'problem': '问题描述',
  'value': '修正值',
};

String _s(dynamic v) => (v ?? '').toString().trim();
String _num(dynamic v) => v == null ? '' : v.toString();

String _clip(String s, [int n = 46]) {
  final one = s.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (one.length <= n) return one;
  return '${one.substring(0, n)}…';
}

/// 字段名 → 人话（支持点路径，如 image.usage → 参考图·参考图用途）。
String labelOfField(String field) {
  if (field.trim().isEmpty) return '';
  return field.split('.').map((p) => kFieldLabels[p] ?? p).join('·');
}

/// 升级去处 → 人话（认不出的原样保留）。
String needsNote(String needs) => needs.isEmpty ? '' : '（${kNeedsLabels[needs] ?? needs}）';

/// 一条修正 → 人话（字段/小节/参考图条目三种定位）。
String fixLabel(Map<String, dynamic> m) {
  final name = _s(m['name']);
  final field = _s(m['field']);
  final section = _s(m['section']);
  final target = _s(m['target']);
  final value = _clip(_s(m['value']), 40);
  final String head;
  if (name.isNotEmpty && field.isNotEmpty) {
    head = '$name · ${labelOfField(field)}';
  } else if (section.isNotEmpty) {
    head = '小节「${kSectionLabels[section] ?? section}」';
  } else if (field.isNotEmpty) {
    head = labelOfField(field);
  } else if (target == 'refs') {
    head = '参考图条目 ${_num(m['index'])}';
  } else {
    head = '一处修改';
  }
  return value.isEmpty ? head : '$head → 已改为：$value';
}

/// QC 结论（fixes / escalations）→ 人话（**唯一一份实现**：会话消息渲染与运行日志翻译都调它）。
String renderQcConclusion({
  required String agent,
  List<dynamic> fixes = const [],
  List<dynamic> escalations = const [],
}) {
  final who = _s(agent).isEmpty ? '质检' : agentName(_s(agent));
  if (fixes.isEmpty && escalations.isEmpty) return '$who：通过（未发现问题，无需修改）。';
  final b = StringBuffer();
  if (fixes.isNotEmpty) {
    b.write('$who：自己修好了 ${fixes.length} 处：');
    for (final f in fixes) {
      b.write('\n· ${fixLabel(Map<String, dynamic>.from(f as Map))}');
    }
  }
  if (escalations.isNotEmpty) {
    if (fixes.isNotEmpty) b.write('\n');
    b.write('$who：改不动，已升级 ${escalations.length} 条：');
    for (final e in escalations) {
      final m = Map<String, dynamic>.from(e as Map);
      final reason = _clip(_s(m['reason']), 70);
      b.write('\n· ${_clip(_s(m['problem']), 60)}${needsNote(_s(m['needs']))}${reason.isEmpty ? '' : '（原因：$reason）'}');
    }
  }
  return b.toString();
}

/// qc:video 的结论 JSON（ok/confident/issues/promptFeedback/description/anchors/keepMemory）→ 人话。
String renderQcVideo(Map<String, dynamic> p) {
  final ok = p['ok'] != false;
  final confident = p['confident'] != false;
  final issues = _s(p['issues']);
  final feedback = _s(p['promptFeedback']);
  final description = _s(p['description']);
  final anchors = (p['anchors'] as List?) ?? const [];
  final keep = p['keepMemory'];
  final b = StringBuffer('成片校验：判定${ok ? '合格' : '不合格'}${confident ? '' : '（confident=false：画面看不清，交复核）'}');
  final bits = <String>[
    if (issues.isNotEmpty) '问题：${_clip(issues, 100)}',
    if (feedback.isNotEmpty) '提示词需修正：${_clip(feedback, 100)}',
    if (anchors.isNotEmpty) '图片记忆 ${anchors.length} 条',
    if (keep == true) '保留上一段图片记忆',
    if (keep == false) '舍弃上一段图片记忆（已过时）',
    if (!confident && description.isNotEmpty) '实际画面：${_clip(description, 100)}',
  ];
  if (bits.isNotEmpty) b.write('｜${bits.join('｜')}');
  return b.toString();
}

/// 子 agent 的「要调工具」回复（assistant 里的 {"tool_calls":[...]}）→ 人话（主视图不裸放 JSON）。
/// 不是工具调用（或为空）→ 返回 null（由调用方继续按别的规则判）。
String? renderToolCalls(Map<String, dynamic> p) {
  final calls = p['tool_calls'];
  if (calls is! List || calls.isEmpty) return null;
  final items = calls.map((c) {
    if (c is! Map) return '工具调用';
    final tool = _s(c['tool']);
    final args = (c['args'] is Map) ? Map<String, dynamic>.from(c['args'] as Map) : const <String, dynamic>{};
    if (tool == 'read_file') return '读文件 ${_s(args['path'])}';
    if (tool == 'list_dir') return '列目录 ${_s(args['path'])}';
    if (tool == 'read_state') return '读产物 ${_s(args['path'])}';
    if (tool == 'list_state') return '查看现有产物';
    if (tool == 'write_file') return '写文件 ${_s(args['path'])}';
    return tool.isEmpty ? '工具调用' : tool;
  }).join('；');
  return '要调工具（${calls.length} 个）：$items';
}
