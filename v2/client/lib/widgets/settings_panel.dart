// 「设置」面板（v2 客户端）：读当前设置、能改、能保存。
// 铁律：读到的原话/错误原样显示；每项标注来源（迁移初值 / v2 默认 / v2 自己）。
// 保存只提交**改动过的项**（部分更新），由服务端做唯一的结构校验；校验不过就把服务端逐项原因显示出来。
//
// 0.7.0 变化（用户 7 条里的 ①/②/③）：
//   · **分组可折叠**：模型 / 出图 / 出片 / 算力节点 / 上下文 / 其他，每组带一行说明；同一项只出现一次。
//   · **分辨率改成「倍率(megapixels)」口径**：出图三类图 + 出片两档都填倍率，旁边如实标「≈ 实际像素（取 32 的倍数）」。
//     旧 width/height 不再展示（服务端保留作比例锚/像素覆盖）。
//   · **画幅下拉**：常用画幅 + 自定义；模板节点不接受的（如 2.35:1）如实标注、不可选。
// 0.7.7：新增「上下文」分组（各 agent 上下文额度 / 压缩起点，单位＝字符近似）。
//
// 字段/分组定义拆在 part 文件 settings_fields.dart（同一份实现，只为单文件不超行数）。
import 'dart:convert';

import 'package:flutter/material.dart';

import '../api.dart';
import '../resolution.dart';
import '../server_address.dart';
import 'common.dart';
import 'compute_nodes_editor.dart';
import 'llm_nodes_editor.dart';
import 'server_address_dialog.dart';

part 'settings_fields.dart';

dynamic _getPath(Map<String, dynamic> root, String path) {
  dynamic cur = root;
  for (final key in path.split('.')) {
    if (cur is Map && cur.containsKey(key)) {
      cur = cur[key];
    } else {
      return null;
    }
  }
  return cur;
}

Map<String, dynamic> _setPath(Map<String, dynamic> root, List<String> parts, dynamic value) {
  if (parts.length == 1) return {...root, parts.first: value};
  final child = root[parts.first];
  final childMap = child is Map ? Map<String, dynamic>.from(child) : <String, dynamic>{};
  return {...root, parts.first: _setPath(childMap, parts.sublist(1), value)};
}

double? _numOf(dynamic v) => v is num ? v.toDouble() : double.tryParse('$v');

/// 纯展示 + 本地编辑态；保存交给 onSave（抛错即视为失败，错误原样显示）。
class SettingsPanel extends StatefulWidget {
  const SettingsPanel({
    super.key,
    required this.settings,
    required this.sources,
    required this.onSave,
    this.loadStatus,
    this.serverAddress = '',
    this.serverSource = '',
    this.onEditServerAddress,
  });

  final Map<String, dynamic> settings;
  final Map<String, dynamic> sources;
  final Future<void> Function(Map<String, dynamic> patch) onSave;
  // GET /api/compute/nodes（算力节点实测状态 + 利用率）；为空则不显示「刷新实测状态」。
  final Future<Map<String, dynamic>> Function()? loadStatus;
  // 服务端地址（客户端本地）：地址与来源由调用方传入；「修改」走 onEditServerAddress（顶栏同一份实现）。
  final String serverAddress;
  final String serverSource;
  final Future<ServerAddressState?> Function()? onEditServerAddress;

  @override
  State<SettingsPanel> createState() => _SettingsPanelState();
}

class _SettingsPanelState extends State<SettingsPanel> {
  final Map<String, TextEditingController> _controllers = {};
  final Map<String, dynamic> _values = {};
  bool _saving = false;
  String _message = '';
  bool _messageIsError = false;

  late List<Map<String, dynamic>> _origNodes;
  late List<Map<String, dynamic>> _nodes;
  late List<Map<String, dynamic>> _origLlmNodes;
  late List<Map<String, dynamic>> _llmNodes;
  late String _srvAddr;
  late String _srvSrc;

  Iterable<_Field> get _allFields => _groups.expand((g) => g.fields);

  static List<Map<String, dynamic>> _nodesOf(Map<String, dynamic> settings) {
    final raw = (settings['compute'] as Map?)?['nodes'];
    if (raw is! List) return [];
    return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static List<Map<String, dynamic>> _llmNodesOf(Map<String, dynamic> settings) {
    final raw = (settings['llm'] as Map?)?['nodes'];
    if (raw is! List) return [];
    return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  @override
  void initState() {
    super.initState();
    for (final f in _allFields) {
      final value = _getPath(widget.settings, f.path);
      if (f.kind == 'switch' || f.kind == 'select' || f.kind == 'aspect') {
        _values[f.path] = value ?? f.defaultValue;
      } else if (f.kind == 'csv') {
        // 逗号分隔的名单（agents / events 这类数组）：展示成一行，保存时再拆回数组。
        final list = value is List ? value.map((e) => '$e').toList() : const <String>[];
        _controllers[f.path] = TextEditingController(text: list.join('，'));
      } else {
        // 缺键时用该字段的默认值预填（如「上下文」各角色的默认额度），让默认值在面板上可见。
        final shown = value ?? f.defaultValue;
        _controllers[f.path] = TextEditingController(text: shown == null ? '' : '$shown');
      }
    }
    _origNodes = _nodesOf(widget.settings);
    _nodes = _nodesOf(widget.settings);
    _origLlmNodes = _llmNodesOf(widget.settings);
    _llmNodes = _llmNodesOf(widget.settings);
    _srvAddr = widget.serverAddress;
    _srvSrc = widget.serverSource;
  }

  @override
  void dispose() {
    for (final c in _controllers.values) {
      c.dispose();
    }
    super.dispose();
  }

  // 数字/种子/倍率：能解析就送数字，解析不了就**原样送**（由服务端 400 说清哪一项不合法）。
  dynamic _numberOrRaw(String path, {required bool seed}) {
    final text = _controllers[path]!.text.trim();
    if (seed) {
      if (text.isEmpty) return null;
      return int.tryParse(text) ?? text;
    }
    if (text.isEmpty) return text;
    return int.tryParse(text) ?? double.tryParse(text) ?? text;
  }

  Map<String, dynamic> _buildPatch() {
    var patch = <String, dynamic>{};
    for (final f in _allFields) {
      dynamic next;
      if (f.kind == 'text') {
        next = _controllers[f.path]!.text;
      } else if (f.kind == 'csv') {
        // 一行文本 → 数组（逗号/中文逗号/空白都算分隔；空＝空数组）。
        next = _controllers[f.path]!.text
            .split(RegExp(r'[,，\s]+'))
            .map((s) => s.trim())
            .where((s) => s.isNotEmpty)
            .toList();
      } else if (f.kind == 'number' || f.kind == 'megapixels') {
        next = _numberOrRaw(f.path, seed: false);
      } else if (f.kind == 'seed') {
        next = _numberOrRaw(f.path, seed: true);
      } else {
        next = _values[f.path];
      }
      final prev = _getPath(widget.settings, f.path) ?? f.defaultValue;
      // 数组按"内容"比（没配过＝空数组，不要因为 null 与 [] 的差别而误提交一份空名单）。
      final same = f.kind == 'csv'
          ? jsonEncode(prev is List ? prev.map((e) => '$e').toList() : const <String>[]) == jsonEncode(next as List)
          : '$next' == '$prev';
      if (!same) patch = _setPath(patch, f.path.split('.'), next);
    }
    // 算力节点是数组（不是普通字段）：整组有变动才提交。
    if (jsonEncode(_nodes) != jsonEncode(_origNodes)) {
      patch['compute'] = {'nodes': _nodes};
    }
    // 推理节点也是数组：与同组其它 llm 字段**合并**后再写（不能覆盖上面的采样/思考参数）。
    if (jsonEncode(_llmNodes) != jsonEncode(_origLlmNodes)) {
      final llmPatch = <String, dynamic>{...((patch['llm'] as Map?)?.cast<String, dynamic>() ?? const <String, dynamic>{})};
      llmPatch['nodes'] = _llmNodes;
      patch['llm'] = llmPatch;
    }
    return patch;
  }

  Future<void> _save() async {
    final patch = _buildPatch();
    if (patch.isEmpty) {
      setState(() {
        _message = '没有改动，无需保存';
        _messageIsError = false;
      });
      return;
    }
    setState(() {
      _saving = true;
      _message = '';
    });
    try {
      await widget.onSave(patch);
      setState(() {
        _message = '已保存';
        _messageIsError = false;
      });
    } catch (e) {
      setState(() {
        _message = '保存失败：$e';
        _messageIsError = true;
      });
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  // 「修改」服务端地址：走调用方给的**同一份实现**（顶栏同一个对话框 + 同一处落盘），回来同步展示。
  Future<void> _editAddress() async {
    final next = await widget.onEditServerAddress!();
    if (next == null || !mounted) return;
    setState(() {
      _srvAddr = next.current;
      _srvSrc = next.source;
    });
  }

  Widget _sourceChip(BuildContext context, String path) {
    final key = widget.sources[path]?.toString();
    final scheme = Theme.of(context).colorScheme;
    final color = key == 'edited' ? scheme.primary : (key == 'migrated' ? scheme.tertiary : scheme.outline);
    return Container(
      margin: const EdgeInsets.only(left: 6),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(8)),
      child: Text(_sourceLabel(key), style: TextStyle(fontSize: 10, color: color)),
    );
  }

  // 该字段的开关是否被关掉（关掉 → 输入置灰 + 注明不生效）。
  bool _fieldOff(_Field f) {
    final owner = _controlledBy[f.path];
    return owner != null && _values[owner] != true;
  }

  // 开关的人话标签：潜空间放大带上当前倍率，并**显式标「可选增强」**（区分：它不是正片的定义）。
  String _labelFor(_Field f) {
    if (f.path == 'generation.final.useLatentUpscale') {
      final up = _controllers['generation.final.latentUpscale']?.text.trim() ?? '';
      return up.isEmpty ? '正片档 · 潜空间放大（可选增强）' : '正片档 · 潜空间放大（可选增强，$up×）';
    }
    return f.label;
  }

  // 「倍率 → ≈实际像素」的**如实标注**（唯一换算式在 lib/resolution.dart）。
  String _pixelHint(_Field f) {
    final mp = double.tryParse(_controllers[f.path]?.text.trim() ?? '');
    if (mp == null || mp <= 0) return '';
    double w;
    double h;
    if (f.path.startsWith('generation.')) {
      final a = aspectKeyOf((_values['generation.aspectRatio'] ?? '').toString());
      w = a.w;
      h = a.h;
    } else {
      final base = f.path.substring(0, f.path.length - '.megapixels'.length);
      w = _numOf(_getPath(widget.settings, '$base.width')) ?? 1920;
      h = _numOf(_getPath(widget.settings, '$base.height')) ?? 1024;
    }
    final px = pixelsForMegapixels(mp, w, h);
    return '≈ $px（取 32 的倍数，实际像素由模板节点决定）';
  }

  Widget _fieldRow(BuildContext context, _Field f) {
    final off = _fieldOff(f);
    Widget control;
    if (f.kind == 'switch') {
      control = Switch(
        value: _values[f.path] == true,
        onChanged: (v) => setState(() => _values[f.path] = v),
      );
    } else if (f.kind == 'select') {
      control = DropdownButton<String>(
        isExpanded: true,
        value: (f.options ?? const []).contains(_values[f.path]) ? _values[f.path] as String : null,
        items: (f.options ?? const [])
            .map((o) => DropdownMenuItem<String>(value: o, child: Text(o, style: const TextStyle(fontSize: 13))))
            .toList(),
        onChanged: (v) => setState(() => _values[f.path] = v),
      );
    } else if (f.kind == 'aspect') {
      control = _aspectControl(context, f);
    } else {
      control = TextField(
        controller: _controllers[f.path],
        enabled: !off,
        onChanged: (f.kind == 'megapixels' || f.path == 'generation.final.latentUpscale') ? (_) => setState(() {}) : null,
        decoration: const InputDecoration(isDense: true, border: OutlineInputBorder()),
        style: const TextStyle(fontSize: 13),
      );
    }
    final hint = f.kind == 'megapixels' ? _pixelHint(f) : '';
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 14),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(
          width: 210,
          child: Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Wrap(crossAxisAlignment: WrapCrossAlignment.center, children: [
              Text(_labelFor(f), style: const TextStyle(fontSize: 13)),
              _sourceChip(context, f.path),
            ]),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Expanded(child: control),
              if (off)
                Padding(
                  padding: const EdgeInsets.only(left: 8),
                  child: Text('已关闭，本项不生效', style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
                ),
            ]),
            if (hint.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 3),
                child: Text(hint, style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
              ),
          ]),
        ),
      ]),
    );
  }

  // 画幅：常用预设下拉（模板不接受的项禁选并标注）+「自定义」文本。
  Widget _aspectControl(BuildContext context, _Field f) {
    final scheme = Theme.of(context).colorScheme;
    final current = (_values[f.path] ?? '').toString();
    final known = aspectPresetOf(current);
    const customValue = '__custom__';
    final dropdownValue = known != null ? current : customValue;
    final isCustom = dropdownValue == customValue;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      DropdownButton<String>(
        isExpanded: true,
        value: dropdownValue,
        items: [
          for (final p in aspectPresets)
            DropdownMenuItem<String>(
              value: p.value,
              enabled: p.supported,
              child: Text(
                p.supported ? '${p.label}  ·  ${p.ratio}' : '${p.label}（模板不支持，不可选）',
                style: TextStyle(fontSize: 13, color: p.supported ? null : scheme.outline),
              ),
            ),
          const DropdownMenuItem<String>(
            value: customValue,
            child: Text('自定义（填模板接受的取值）', style: TextStyle(fontSize: 13)),
          ),
        ],
        onChanged: (v) => setState(() {
          if (v == null) return;
          if (v == customValue) {
            if (aspectPresetOf(current) != null) _values[f.path] = '';
          } else {
            _values[f.path] = v;
          }
        }),
      ),
      if (isCustom)
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: TextField(
            controller: _controllers.putIfAbsent(f.path, () => TextEditingController(text: current)),
            onChanged: (v) => _values[f.path] = v,
            decoration: const InputDecoration(isDense: true, border: OutlineInputBorder(), hintText: '例如 16:9 (Widescreen)'),
            style: const TextStyle(fontSize: 13),
          ),
        ),
      Padding(
        padding: const EdgeInsets.only(top: 3),
        child: Text('模板 ResolutionSelector 只接受这 8 种取值：16:9 / 9:16 / 4:3 / 3:4 / 1:1 / 3:2 / 2:3 / 21:9；'
            '用户常点的 2.35:1 模板不支持（下拉里禁选并标注「模板不支持」）；其它值服务端会如实拒绝。',
            style: TextStyle(fontSize: 11, color: scheme.outline)),
      ),
    ]);
  }

  Widget _groupCard(BuildContext context, _Group g) {
    final scheme = Theme.of(context).colorScheme;
    return Card(
      margin: const EdgeInsets.fromLTRB(8, 6, 8, 6),
      clipBehavior: Clip.antiAlias,
      child: ExpansionTile(
        initiallyExpanded: true,
        tilePadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 0),
        childrenPadding: const EdgeInsets.only(bottom: 6),
        title: Text(g.title, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
        subtitle: Text(g.desc, style: TextStyle(fontSize: 11.5, color: scheme.outline)),
        children: [
          const Divider(height: 1),
          for (final f in g.fields) _fieldRow(context, f),
          if (g.title == '出片' && _values['generation.final.useLatentUpscale'] != true && _values['generation.final.useSecondPass'] != true)
            Container(
              width: double.infinity,
              color: scheme.errorContainer.withValues(alpha: 0.35),
              padding: const EdgeInsets.fromLTRB(14, 8, 14, 8),
              child: Text(
                '正片档：潜空间放大与二次采样都关 —— 不放大、不精修，等同按正片档分辨率粗采直出'
                '（这**不改变正片的定义**：正片＝按正片档倍率/步数出片；出片日志会如实标注）',
                style: TextStyle(fontSize: 12, color: scheme.onErrorContainer),
              ),
            ),
          if (g.special == 'compute')
            ComputeNodesEditor(
              nodes: _origNodes,
              onChanged: (list) => setState(() => _nodes = list),
              loadStatus: widget.loadStatus,
            ),
          if (g.special == 'llm')
            LlmNodesEditor(
              nodes: _origLlmNodes,
              onChanged: (list) => setState(() => _llmNodes = list),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Expanded(
        child: ListView(
          shrinkWrap: true,
          children: [
            if (_srvAddr.isNotEmpty) ...[
              ServerAddressCard(
                address: _srvAddr,
                source: _srvSrc,
                onEdit: widget.onEditServerAddress == null ? null : _editAddress,
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(22, 0, 22, 6),
                child: Text('上面是客户端本地保存的「服务端地址」；下面才是**服务端**的设置（写在服务端 settings.json），两者互不影响。',
                    style: TextStyle(fontSize: 11, color: scheme.outline)),
              ),
            ],
            for (final g in _groups) _groupCard(context, g),
          ],
        ),
      ),
      const Divider(height: 1),
      Padding(
        padding: const EdgeInsets.fromLTRB(14, 8, 14, 10),
        child: Row(children: [
          if (_message.isNotEmpty)
            Expanded(child: Text(_message, style: TextStyle(fontSize: 12, color: _messageIsError ? scheme.error : scheme.primary))),
          const Spacer(),
          FilledButton(onPressed: _saving ? null : _save, child: Text(_saving ? '保存中…' : '保存')),
        ]),
      ),
    ]);
  }
}

/// 设置对话框：自己拉 GET /api/settings，成功后渲染 SettingsPanel；失败如实显示。
class SettingsDialog extends StatefulWidget {
  const SettingsDialog({
    super.key,
    required this.api,
    this.serverAddress = '',
    this.serverSource = '',
    this.onEditServerAddress,
  });
  final Api api;
  final String serverAddress;
  final String serverSource;
  final Future<ServerAddressState?> Function()? onEditServerAddress;

  @override
  State<SettingsDialog> createState() => _SettingsDialogState();
}

class _SettingsDialogState extends State<SettingsDialog> {
  bool _loading = true;
  String _error = '';
  Map<String, dynamic> _settings = {};
  Map<String, dynamic> _sources = {};
  Map<String, dynamic> _meta = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      final body = await widget.api.getSettings();
      setState(() {
        _settings = Map<String, dynamic>.from((body['settings'] as Map?) ?? {});
        _sources = Map<String, dynamic>.from((body['sources'] as Map?) ?? {});
        _meta = Map<String, dynamic>.from((body['meta'] as Map?) ?? {});
        _error = '';
        _loading = false;
      });
    } on ApiException catch (e) {
      setState(() {
        _error = e.message;
        _loading = false;
      });
    }
  }

  Future<void> _save(Map<String, dynamic> patch) async {
    final body = await widget.api.putSettings(patch);
    // 用服务端返回的"写入后结果"刷新本地（来源标注也随之刷新）。
    setState(() {
      _settings = Map<String, dynamic>.from((body['settings'] as Map?) ?? _settings);
      _sources = Map<String, dynamic>.from((body['sources'] as Map?) ?? _sources);
      _meta = Map<String, dynamic>.from((body['meta'] as Map?) ?? _meta);
    });
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final migratedFrom = _meta['migratedFrom']?.toString() ?? '';
    final note = migratedFrom.isEmpty
        ? '设置文件：${_meta['file'] ?? 'v2/settings.json'}'
        : '设置文件：${_meta['file'] ?? 'v2/settings.json'}（首次运行时从旧配置迁移：$migratedFrom）';
    return Dialog(
      child: SizedBox(
        width: 820,
        height: 700,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 8, 6),
            child: Row(children: [
              const Text('设置', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 12),
              Expanded(child: Text(note, style: TextStyle(fontSize: 11, color: scheme.outline))),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error.isNotEmpty
                    ? EmptyNotice(_error, detail: '读不到设置（服务端返回的原话）', icon: Icons.cloud_off, color: scheme.error)
                    : SettingsPanel(
                        settings: _settings,
                        sources: _sources,
                        onSave: _save,
                        loadStatus: widget.api.computeStatus,
                        serverAddress: widget.serverAddress,
                        serverSource: widget.serverSource,
                        onEditServerAddress: widget.onEditServerAddress,
                      ),
          ),
        ]),
      ),
    );
  }
}
