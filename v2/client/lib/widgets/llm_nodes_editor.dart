// 「推理节点」编辑器：LLM 端点增删改（与「算力节点」同一套列表风格，可无限添加）。
// 保存走服务端 PUT /api/settings 的 llm.nodes（唯一结构校验在服务端 settings.js）；
// 本文件只做表单与展示，**选哪个节点由服务端 llmRouting.selectLlmNode 按结构事实决定**。
//
// 口径（2026-12-03 统一）：主/备/额外不再分三套字段——所有端点都在这一张列表里：
//   · 主节点（primary）永远承接 conductor / 上下文压缩（前缀缓存）；
//   · 其余节点按 agents 过滤 + 同机互斥 + 容量 + 优先级 + 粘性参与分流；
//   · 总并发上限＝所有启用节点的 maxConcurrency 之和（这里直接显示，方便核对）。
import 'package:flutter/material.dart';

class LlmNodesEditor extends StatefulWidget {
  const LlmNodesEditor({
    super.key,
    required this.nodes,
    required this.onChanged,
  });

  final List<Map<String, dynamic>> nodes;
  final ValueChanged<List<Map<String, dynamic>>> onChanged;

  @override
  State<LlmNodesEditor> createState() => _LlmNodesEditorState();
}

class _LlmDraft {
  _LlmDraft({
    required this.id,
    required this.name,
    required this.baseUrl,
    required this.apiKey,
    required this.model,
    required this.logicModel,
    required this.maxConcurrency,
    required this.timeoutMs,
    required this.maxTokens,
    required this.agents,
    required this.priority,
    required this.apiFormat,
    required this.enabled,
    required this.primary,
    required this.supportsImages,
    required this.dropImages,
    required this.unloadCommand,
  });

  final TextEditingController id;
  final TextEditingController name;
  final TextEditingController baseUrl;
  final TextEditingController apiKey;
  final TextEditingController model;
  final TextEditingController logicModel;
  final TextEditingController maxConcurrency;
  final TextEditingController timeoutMs;
  final TextEditingController maxTokens;
  final TextEditingController agents;
  final TextEditingController priority;
  String apiFormat;
  bool enabled;
  bool primary;
  bool supportsImages;
  bool dropImages;
  // 本机推理端第一阶段结束后的卸载命令（只读透传；界面不编辑）。
  final List<String> unloadCommand;

  void dispose() {
    for (final c in [id, name, baseUrl, apiKey, model, logicModel, maxConcurrency, timeoutMs, maxTokens, agents, priority]) {
      c.dispose();
    }
  }
}

class _LlmNodesEditorState extends State<LlmNodesEditor> {
  late List<_LlmDraft> _drafts;

  @override
  void initState() {
    super.initState();
    _drafts = widget.nodes.map(_draftOf).toList();
    _ensurePrimary();
  }

  _LlmDraft _draftOf(Map<String, dynamic> n) => _LlmDraft(
        id: TextEditingController(text: (n['id'] ?? '').toString()),
        name: TextEditingController(text: (n['name'] ?? '').toString()),
        baseUrl: TextEditingController(text: (n['baseUrl'] ?? '').toString()),
        apiKey: TextEditingController(text: (n['apiKey'] ?? '').toString()),
        model: TextEditingController(text: (n['model'] ?? '').toString()),
        logicModel: TextEditingController(text: (n['logicModel'] ?? '').toString()),
        maxConcurrency: TextEditingController(text: (n['maxConcurrency'] ?? 1).toString()),
        timeoutMs: TextEditingController(text: (n['timeoutMs'] ?? 600000).toString()),
        maxTokens: TextEditingController(text: (n['maxTokens'] ?? 8192).toString()),
        agents: TextEditingController(text: ((n['agents'] as List?) ?? const []).join('，')),
        priority: TextEditingController(text: (n['priority'] ?? 0).toString()),
        apiFormat: (n['apiFormat'] ?? 'openai').toString(),
        enabled: n['enabled'] != false,
        primary: n['primary'] == true,
        supportsImages: n['supportsImages'] != false,
        dropImages: n['dropImages'] == true,
        unloadCommand: ((n['unloadCommand'] as List?) ?? const []).map((e) => e.toString()).toList(),
      );

  void _ensurePrimary() {
    if (_drafts.isEmpty) return;
    final hits = _drafts.where((d) => d.primary).toList();
    if (hits.length == 1) return;
    final firstEnabled = _drafts.indexWhere((d) => d.enabled);
    final keep = firstEnabled >= 0 ? firstEnabled : 0;
    for (var i = 0; i < _drafts.length; i += 1) {
      _drafts[i].primary = i == keep;
    }
  }

  @override
  void dispose() {
    for (final d in _drafts) {
      d.dispose();
    }
    super.dispose();
  }

  int _num(TextEditingController c, int fallback) => int.tryParse(c.text.trim()) ?? fallback;

  List<Map<String, dynamic>> _snapshot() => _drafts
      .map((d) => <String, dynamic>{
            'id': d.id.text.trim(),
            'name': d.name.text.trim(),
            'baseUrl': d.baseUrl.text.trim(),
            'apiKey': d.apiKey.text,
            'apiFormat': d.apiFormat,
            'model': d.model.text.trim(),
            'logicModel': d.logicModel.text.trim(),
            'maxConcurrency': _num(d.maxConcurrency, 1),
            'timeoutMs': _num(d.timeoutMs, 600000),
            'maxTokens': _num(d.maxTokens, 8192),
            'supportsImages': d.supportsImages,
            'dropImages': d.dropImages,
            'agents': d.agents.text
                .split(RegExp(r'[,，\s]+'))
                .map((s) => s.trim())
                .where((s) => s.isNotEmpty)
                .toList(),
            'priority': int.tryParse(d.priority.text.trim()) ?? 0,
            'enabled': d.enabled,
            'primary': d.primary,
            if (d.unloadCommand.isNotEmpty) 'unloadCommand': d.unloadCommand,
          })
      .toList();

  void _changed() {
    setState(() {});
    widget.onChanged(_snapshot());
  }

  void _setPrimary(int index) {
    for (var i = 0; i < _drafts.length; i += 1) {
      _drafts[i].primary = i == index;
    }
    _changed();
  }

  void _add() {
    final used = _drafts.map((d) => d.id.text.trim()).toSet();
    var i = _drafts.length + 1;
    while (used.contains('llm-node-$i')) {
      i += 1;
    }
    setState(() {
      _drafts.add(_LlmDraft(
        id: TextEditingController(text: 'llm-node-$i'),
        name: TextEditingController(text: '推理端 $i'),
        baseUrl: TextEditingController(text: 'http://127.0.0.1:8081/v1'),
        apiKey: TextEditingController(text: ''),
        model: TextEditingController(text: ''),
        logicModel: TextEditingController(text: ''),
        maxConcurrency: TextEditingController(text: '1'),
        timeoutMs: TextEditingController(text: '600000'),
        maxTokens: TextEditingController(text: '8192'),
        agents: TextEditingController(text: ''),
        priority: TextEditingController(text: '0'),
        apiFormat: 'openai',
        enabled: true,
        primary: _drafts.isEmpty,
        supportsImages: true,
        dropImages: false,
        unloadCommand: const [],
      ));
    });
    _ensurePrimary();
    widget.onChanged(_snapshot());
  }

  void _remove(int index) {
    setState(() {
      final d = _drafts.removeAt(index);
      d.dispose();
    });
    _ensurePrimary();
    widget.onChanged(_snapshot());
  }

  Widget _field(String label, TextEditingController c, {double width = 200, bool numeric = false}) {
    return SizedBox(
      width: width,
      child: TextField(
        controller: c,
        keyboardType: numeric ? TextInputType.number : TextInputType.text,
        onChanged: (_) => _changed(),
        decoration: InputDecoration(isDense: true, labelText: label, border: const OutlineInputBorder()),
        style: const TextStyle(fontSize: 12.5),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final total = _drafts
        .where((d) => d.enabled)
        .fold<int>(0, (sum, d) => sum + _num(d.maxConcurrency, 1));
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 6, 14, 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(
            child: Text(
              '所有 LLM 端点都在这张列表里：主节点（primary）永远承接总控与上下文压缩；其余节点按「分流名单 / 同机互斥 / 容量 / 优先级 / 粘性」自动分配。'
              '总并发上限＝所有启用节点的并发之和：当前 $total 路。',
              style: TextStyle(fontSize: 11.5, color: scheme.outline),
            ),
          ),
          const SizedBox(width: 8),
          OutlinedButton.icon(
            onPressed: _add,
            icon: const Icon(Icons.add, size: 15),
            label: const Text('添加推理节点', style: TextStyle(fontSize: 12)),
          ),
        ]),
        for (var i = 0; i < _drafts.length; i += 1) _nodeCard(scheme, i, _drafts[i]),
        if (_drafts.isEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text('没有配置任何推理节点（至少保留一个；否则所有 agent 都无法调用 LLM）。',
                style: TextStyle(fontSize: 12, color: scheme.error)),
          ),
      ]),
    );
  }

  Widget _nodeCard(ColorScheme scheme, int index, _LlmDraft d) {
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(6),
        border: d.primary ? Border.all(color: scheme.primary.withValues(alpha: 0.6)) : null,
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          ChoiceChip(
            label: Text(d.primary ? '主节点' : '设为主节点', style: const TextStyle(fontSize: 12)),
            selected: d.primary,
            onSelected: (_) => _setPrimary(index),
            visualDensity: VisualDensity.compact,
          ),
          const SizedBox(width: 8),
          Expanded(child: _field('编号 id', d.id, width: 160)),
          const SizedBox(width: 8),
          Expanded(child: _field('名字', d.name)),
          const SizedBox(width: 8),
          Expanded(child: _field('地址 baseUrl', d.baseUrl, width: 260)),
          const SizedBox(width: 8),
          Switch(value: d.enabled, onChanged: (v) { d.enabled = v; _changed(); }),
          IconButton(icon: const Icon(Icons.delete_outline, size: 18), tooltip: '删除节点', onPressed: () => _remove(index)),
        ]),
        const SizedBox(height: 6),
        Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
          _formatDropdown(d),
          _field('模型名', d.model, width: 220),
          _field('逻辑模型（可空）', d.logicModel, width: 200),
          _field('接口密钥（可空）', d.apiKey, width: 200),
          _field('并发', d.maxConcurrency, width: 90, numeric: true),
          _field('超时（毫秒）', d.timeoutMs, width: 140, numeric: true),
          _field('最大输出 token', d.maxTokens, width: 150, numeric: true),
          _field('优先级（大者先用）', d.priority, width: 150, numeric: true),
        ]),
        const SizedBox(height: 6),
        _field('分流名单（逗号分隔，留空＝所有 agent；支持 前缀*）', d.agents, width: 520),
        const SizedBox(height: 6),
        Wrap(spacing: 10, crossAxisAlignment: WrapCrossAlignment.center, children: [
          Row(mainAxisSize: MainAxisSize.min, children: [
            Switch(value: d.supportsImages, onChanged: (v) { d.supportsImages = v; _changed(); }),
            const Text('支持图片', style: TextStyle(fontSize: 12)),
          ]),
          Row(mainAxisSize: MainAxisSize.min, children: [
            Switch(value: d.dropImages, onChanged: (v) { d.dropImages = v; _changed(); }),
            const Text('带图调用时去掉图再发', style: TextStyle(fontSize: 12)),
          ]),
          if (d.unloadCommand.isNotEmpty)
            Text('已带卸载命令：${d.unloadCommand.join(" ")}（本机推理端第一阶段结束后执行）',
                style: TextStyle(fontSize: 11, color: scheme.outline)),
        ]),
      ]),
    );
  }

  Widget _formatDropdown(_LlmDraft d) {
    return SizedBox(
      width: 150,
      child: DropdownButtonFormField<String>(
        initialValue: d.apiFormat,
        isDense: true,
        decoration: const InputDecoration(labelText: '接口格式', border: OutlineInputBorder(), isDense: true),
        items: const [
          DropdownMenuItem(value: 'openai', child: Text('openai', style: TextStyle(fontSize: 12.5))),
          DropdownMenuItem(value: 'anthropic', child: Text('anthropic', style: TextStyle(fontSize: 12.5))),
        ],
        onChanged: (v) {
          d.apiFormat = v ?? 'openai';
          _changed();
        },
      ),
    );
  }
}
