// 画布「文本类」的阅读窗：正文 / 剧本 / 角色表 / 场景表 / 道具表 / 分段表 / 逐段提示词。
// 只把服务端给的原样内容排版成人能读的样子——不改字、不总结、不补空。
import 'dart:convert';

import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';
import 'common.dart';

// 打开一份文本产物（分段的提示词另走 showCanvasPrompts）。
Future<void> showCanvasDoc(
  BuildContext context, {
  required String key,
  required String label,
  required Object? data,
}) {
  return showDialog<void>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: Text(label),
      content: SizedBox(
        width: 780,
        height: 580,
        child: _DocBody(kind: key, data: data),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(dialogContext), child: const Text('关闭'))],
    ),
  );
}

class _DocBody extends StatelessWidget {
  const _DocBody({required this.kind, required this.data});
  final String kind;
  final Object? data;

  @override
  Widget build(BuildContext context) {
    if (data == null) {
      return const EmptyNotice('这份产物还没读到', detail: '可能还没生成，或读取失败（卡片上写着原因）');
    }
    if (data is String) return _plainText(context, data as String);
    if (data is! Map) return _plainText(context, '$data');
    final doc = Map<String, dynamic>.from(data as Map);
    switch (kind) {
      case 'script':
        return _scriptView(context, doc);
      case 'roles':
        return _rolesView(context, doc);
      case 'scenes':
        return _scenesView(context, doc);
      case 'props':
        return _propsView(context, doc);
      case 'segments':
        return _segmentsView(context, doc);
      default:
        return _plainText(context, const JsonEncoder.withIndent('  ').convert(doc));
    }
  }

  Widget _plainText(BuildContext context, String text) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surfaceContainerHighest.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(8),
      ),
      child: SingleChildScrollView(
        child: SelectableText(
          text.isEmpty ? '（空）' : text,
          style: const TextStyle(fontSize: 13, height: 1.75),
        ),
      ),
    );
  }

  // —— 剧本：按场排，动作/台词分行 ——
  Widget _scriptView(BuildContext context, Map<String, dynamic> doc) {
    final scheme = Theme.of(context).colorScheme;
    final scenes = _rows(doc, 'scenes');
    if (scenes.isEmpty) return _plainText(context, 'script.json 里没有 scenes');
    return ListView.builder(
      padding: EdgeInsets.zero,
      itemCount: scenes.length,
      itemBuilder: (context, i) {
        final scene = scenes[i];
        final beats = _rows(scene, 'beats');
        return Padding(
          padding: const EdgeInsets.only(bottom: 20),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(
              '第 ${i + 1} 场 · ${_s(scene['intExt'])} · ${_s(scene['location'])} · ${_s(scene['timeOfDay'])}',
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800, color: scheme.primary),
            ),
            const SizedBox(height: 6),
            for (final beat in beats) _beatLine(context, beat),
          ]),
        );
      },
    );
  }

  Widget _beatLine(BuildContext context, Map<String, dynamic> beat) {
    final scheme = Theme.of(context).colorScheme;
    final kind = _s(beat['kind']);
    final text = _s(beat['text']);
    if (kind == 'dialogue') {
      final speaker = _s(beat['speaker']);
      final parenthetical = _s(beat['parenthetical']);
      final mode = _s(beat['mode']);
      return Padding(
        padding: const EdgeInsets.only(top: 3),
        child: Text.rich(
          TextSpan(children: [
            TextSpan(text: '$speaker${parenthetical.isEmpty ? '' : '（$parenthetical）'}：', style: const TextStyle(fontWeight: FontWeight.w700)),
            TextSpan(text: text),
            if (mode.isNotEmpty && mode != 'speech')
              TextSpan(text: '　[$mode]', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
          ]),
          style: const TextStyle(fontSize: 12.5, height: 1.6),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 3),
      child: Text(text, style: TextStyle(fontSize: 12.5, height: 1.6, color: scheme.onSurfaceVariant)),
    );
  }

  // —— 角色表 ——
  Widget _rolesView(BuildContext context, Map<String, dynamic> doc) {
    final rows = _rows(doc, 'characters');
    if (rows.isEmpty) return _plainText(context, 'roles.json 里没有 characters');
    return ListView.builder(
      padding: EdgeInsets.zero,
      itemCount: rows.length,
      itemBuilder: (context, i) {
        final r = rows[i];
        return _card(context, [
          Row(children: [
            Expanded(child: Text(_s(r['name']), style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700))),
            if (r['voiceOnly'] == true) _chip(context, '仅声音'),
          ]),
          _meta(context, [_s(r['age']), _s(r['height']), _s(r['build'])]),
          _field(context, '外观锚点', _s(r['appearanceAnchor'])),
          _field(context, '服装', _s(r['wardrobe'])),
        ]);
      },
    );
  }

  // —— 场景表 ——
  Widget _scenesView(BuildContext context, Map<String, dynamic> doc) {
    final rows = _rows(doc, 'scenes');
    if (rows.isEmpty) return _plainText(context, 'scenes.json 里没有 scenes');
    return ListView.builder(
      padding: EdgeInsets.zero,
      itemCount: rows.length,
      itemBuilder: (context, i) {
        final r = rows[i];
        return _card(context, [
          Text(_s(r['name']), style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
          _meta(context, [_s(r['timeOfDay']), _s(r['weather'])]),
          _field(context, '空间', _s(r['space'])),
          _field(context, '光线', _s(r['lighting'])),
          _field(context, '色彩', _s(r['palette'])),
          _field(context, '视觉锚点', _s(r['visualAnchor'])),
        ]);
      },
    );
  }

  // —— 道具表 ——
  Widget _propsView(BuildContext context, Map<String, dynamic> doc) {
    final rows = _rows(doc, 'props');
    if (rows.isEmpty) return _plainText(context, 'props.json 里没有 props');
    return ListView.builder(
      padding: EdgeInsets.zero,
      itemCount: rows.length,
      itemBuilder: (context, i) {
        final r = rows[i];
        return _card(context, [
          Row(children: [
            Expanded(child: Text(_s(r['name']), style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700))),
            if (_s(r['kind']).isNotEmpty) _chip(context, _s(r['kind'])),
          ]),
          _field(context, '外观', _s(r['appearanceAnchor'])),
          _field(context, '轨迹', _s(r['trajectory'])),
        ]);
      },
    );
  }

  // —— 分段表 ——
  Widget _segmentsView(BuildContext context, Map<String, dynamic> doc) {
    final rows = _rows(doc, 'segments');
    if (rows.isEmpty) return _plainText(context, 'segments.json 里没有 segments');
    return ListView.builder(
      padding: EdgeInsets.zero,
      itemCount: rows.length,
      itemBuilder: (context, i) {
        final r = rows[i];
        final index = (r['index'] as num?)?.toInt() ?? i + 1;
        final secs = r['estSeconds'];
        return _card(context, [
          Row(children: [
            Text('第 $index 段', style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700)),
            const SizedBox(width: 8),
            Expanded(child: Text(_s(r['scene']), style: const TextStyle(fontSize: 12), overflow: TextOverflow.ellipsis)),
            if (secs != null) _chip(context, '${secs}s'),
          ]),
        ]);
      },
    );
  }

  Widget _card(BuildContext context, List<Widget> lines) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(11, 9, 11, 9),
      decoration: BoxDecoration(
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.7)),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: lines),
    );
  }

  Widget _meta(BuildContext context, List<String> parts) {
    final text = parts.where((p) => p.isNotEmpty).join(' · ');
    if (text.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 2),
      child: Text(text, style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
    );
  }

  Widget _field(BuildContext context, String label, String value) {
    if (value.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 5),
      child: Text.rich(
        TextSpan(children: [
          TextSpan(text: '$label：', style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
          TextSpan(text: value),
        ]),
        style: const TextStyle(fontSize: 12, height: 1.55),
      ),
    );
  }

  Widget _chip(BuildContext context, String text) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(color: scheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(7)),
      child: Text(text, style: TextStyle(fontSize: 10.5, color: scheme.outline)),
    );
  }
}

// —— 逐段提示词（左选段、右看原文）——
Future<void> showCanvasPrompts(
  BuildContext context, {
  required Api api,
  required String jobId,
  required List<Segment> segments,
}) {
  return showDialog<void>(
    context: context,
    builder: (dialogContext) => _PromptsDialog(api: api, jobId: jobId, segments: segments),
  );
}

class _PromptsDialog extends StatefulWidget {
  const _PromptsDialog({required this.api, required this.jobId, required this.segments});
  final Api api;
  final String jobId;
  final List<Segment> segments;

  @override
  State<_PromptsDialog> createState() => _PromptsDialogState();
}

class _PromptsDialogState extends State<_PromptsDialog> {
  num? _selected;
  final Map<num, String> _texts = {};
  final Map<num, String> _errors = {};
  final Set<num> _loading = {};

  Future<void> _load(num index) async {
    if (_texts.containsKey(index) || _loading.contains(index)) return;
    setState(() => _loading.add(index));
    try {
      final text = await widget.api.textFile(widget.jobId, 'segments/$index/prompt.h3.txt');
      if (!mounted) return;
      setState(() {
        _texts[index] = text;
        _loading.remove(index);
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _errors[index] = e.message;
        _loading.remove(index);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final hasPrompt = widget.segments.where((s) => s.hasPrompt).length;
    return AlertDialog(
      title: Text('分段提示词（H3）· ${widget.segments.length} 段，已生成 $hasPrompt 段'),
      content: SizedBox(
        width: 880,
        height: 600,
        child: widget.segments.isEmpty
            ? const EmptyNotice('还没有分段', detail: '分段之后才有逐段提示词')
            : Row(children: [
                SizedBox(
                  width: 210,
                  child: ListView.builder(
                    padding: EdgeInsets.zero,
                    itemCount: widget.segments.length,
                    itemBuilder: (context, i) {
                      final seg = widget.segments[i];
                      return ListTile(
                        dense: true,
                        selected: _selected == seg.index,
                        title: Text('第 ${seg.label} 段${seg.hasPrompt ? '' : ' · 未生成'}',
                            style: TextStyle(fontSize: 12, color: seg.hasPrompt ? null : scheme.outline)),
                        subtitle: Text(seg.scene, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 10.5)),
                        onTap: () {
                          setState(() => _selected = seg.index);
                          _load(seg.index);
                        },
                      );
                    },
                  ),
                ),
                VerticalDivider(width: 1, color: scheme.outlineVariant),
                Expanded(child: _right(context)),
              ]),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭'))],
    );
  }

  Widget _right(BuildContext context) {
    final index = _selected;
    if (index == null) return const EmptyNotice('选左边一段看它的提示词', detail: '这是真正送进 H3 的那份文本（prompt.h3.txt）');
    final error = _errors[index];
    if (error != null) return EmptyNotice('这一段读不到提示词', detail: error, icon: Icons.error_outline);
    if (_loading.contains(index)) return const Center(child: CircularProgressIndicator());
    final text = _texts[index];
    if (text == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 4, 4),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('第 $index 段 · ${text.length} 字', style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
        const SizedBox(height: 6),
        Expanded(
          child: SingleChildScrollView(
            child: SelectableText(
              text.isEmpty ? '（空）' : text,
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12, height: 1.6),
            ),
          ),
        ),
      ]),
    );
  }
}

// —— 小工具 ——
String _s(Object? v) => v == null ? '' : v.toString();

List<Map<String, dynamic>> _rows(Map<String, dynamic> doc, String key) {
  final raw = doc[key];
  if (raw is! List) return const [];
  return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
}
