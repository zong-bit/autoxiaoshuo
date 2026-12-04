// 「算力节点」编辑器（多台 ComfyUI）：节点增删改 + 实测在线状态。
// 保存走服务端 PUT /api/settings 的 compute.nodes（唯一结构校验在服务端 settings.js）；
// 本文件只做表单与展示，**节点选择逻辑不在这里**（在 lib/nodes.js）。
import 'package:flutter/material.dart';

class ComputeNodesEditor extends StatefulWidget {
  const ComputeNodesEditor({
    super.key,
    required this.nodes,
    required this.onChanged,
    this.loadStatus,
  });

  final List<Map<String, dynamic>> nodes;
  final ValueChanged<List<Map<String, dynamic>>> onChanged;
  // GET /api/compute/nodes（在线/队列实测 + 利用率）；为空则不显示状态按钮。
  final Future<Map<String, dynamic>> Function()? loadStatus;

  @override
  State<ComputeNodesEditor> createState() => _ComputeNodesEditorState();
}

class _RoleDraft {
  _RoleDraft(this.id, this.name, this.baseUrl, this.maxConcurrency, this.roles, this.enabled);
  final TextEditingController id;
  final TextEditingController name;
  final TextEditingController baseUrl;
  final TextEditingController maxConcurrency;
  Set<String> roles;
  bool enabled;
}

class _ComputeNodesEditorState extends State<ComputeNodesEditor> {
  late List<_RoleDraft> _drafts;
  Map<String, Map<String, dynamic>> _status = {};
  Map<String, dynamic>? _llm;
  Map<String, dynamic>? _meta;
  bool _loadingStatus = false;
  String _statusError = '';

  @override
  void initState() {
    super.initState();
    _drafts = widget.nodes.map(_draftOf).toList();
  }

  _RoleDraft _draftOf(Map<String, dynamic> n) {
    final roles = (n['roles'] as List?)?.map((e) => e.toString()).toSet() ?? <String>{};
    return _RoleDraft(
      TextEditingController(text: (n['id'] ?? '').toString()),
      TextEditingController(text: (n['name'] ?? '').toString()),
      TextEditingController(text: (n['baseUrl'] ?? '').toString()),
      TextEditingController(text: (n['maxConcurrency'] ?? 1).toString()),
      roles.isEmpty ? {'draft', 'final', 'image'} : roles,
      n['enabled'] != false,
    );
  }

  @override
  void dispose() {
    for (final d in _drafts) {
      d.id.dispose();
      d.name.dispose();
      d.baseUrl.dispose();
      d.maxConcurrency.dispose();
    }
    super.dispose();
  }

  List<Map<String, dynamic>> _snapshot() => _drafts
      .map((d) => <String, dynamic>{
            'id': d.id.text.trim(),
            'name': d.name.text.trim(),
            'baseUrl': d.baseUrl.text.trim(),
            'roles': d.roles.toList()..sort(),
            'enabled': d.enabled,
            'maxConcurrency': int.tryParse(d.maxConcurrency.text.trim()) ?? 1,
          })
      .toList();

  void _changed() {
    setState(() {});
    widget.onChanged(_snapshot());
  }

  void _add() {
    final used = _drafts.map((d) => d.id.text.trim()).toSet();
    var i = _drafts.length + 1;
    while (used.contains('node-$i')) {
      i += 1;
    }
    setState(() {
      _drafts.add(_RoleDraft(
        TextEditingController(text: 'node-$i'),
        TextEditingController(text: '算力节点 $i'),
        TextEditingController(text: 'http://127.0.0.1:8188'),
        TextEditingController(text: '1'),
        {'draft', 'final', 'image'},
        true,
      ));
    });
    widget.onChanged(_snapshot());
  }

  void _remove(int index) {
    setState(() {
      final d = _drafts.removeAt(index);
      d.id.dispose();
      d.name.dispose();
      d.baseUrl.dispose();
      d.maxConcurrency.dispose();
    });
    widget.onChanged(_snapshot());
  }

  Future<void> _refreshStatus() async {
    if (widget.loadStatus == null) return;
    setState(() {
      _loadingStatus = true;
      _statusError = '';
    });
    try {
      final body = await widget.loadStatus!();
      final map = <String, Map<String, dynamic>>{};
      for (final n in (body['nodes'] as List?) ?? const []) {
        map[(n['id'] ?? '').toString()] = Map<String, dynamic>.from(n as Map);
      }
      setState(() {
        _status = map;
        _llm = body['llm'] is Map ? Map<String, dynamic>.from(body['llm'] as Map) : null;
        _meta = body['utilizationMeta'] is Map ? Map<String, dynamic>.from(body['utilizationMeta'] as Map) : null;
        _loadingStatus = false;
      });
    } catch (e) {
      setState(() {
        _statusError = '$e';
        _loadingStatus = false;
      });
    }
  }

  // 比例 → 百分比（未采到样本时如实显示 "—"）
  String _pct(dynamic ratio) {
    final v = ratio is num ? ratio.toDouble() : null;
    if (v == null) return '—';
    return '${(v * 100).round()}%';
  }

  String _dur(dynamic minutes) {
    final m = (minutes as num?)?.toInt();
    if (m == null) return '';
    return m < 60 ? '$m 分钟' : '${m ~/ 60} 小时 ${m % 60} 分钟';
  }

  // 自起算点以来的一句（节点＝第一次草稿，LLM＝任务开始；未起算如实说）
  String _sinceText(Map<String, dynamic>? util, String notStarted) {
    final since = util?['since'] is Map ? Map<String, dynamic>.from(util!['since'] as Map) : null;
    if (since == null || since['busyRatio'] == null) return notStarted;
    return '利用率 ${_pct(since['busyRatio'])}／空闲 ${_pct(since['idleRatio'])}'
        '（${_dur(since['minutes'])}，样本 ${since['samples'] ?? 0}）';
  }

  Widget _statusChip(ColorScheme scheme, _RoleDraft d) {
    final s = _status[d.id.text.trim()];
    if (s == null) return const SizedBox.shrink();
    final online = s['online'] == true;
    final idle = s['idle'] == true;
    final util = s['utilization'] is Map ? Map<String, dynamic>.from(s['utilization'] as Map) : null;
    final utilText = util == null ? '' : '｜${_sinceText(util, '利用率：等第一次草稿')}';
    final text = !online
        ? '离线：${(s['error'] ?? '').toString()}'
        : '${idle ? '在线·空闲' : '在线·在跑（运行 ${s['queueRunning']}／等待 ${s['queuePending']}）'}'
            '｜本进程在途 ${s['inFlight'] ?? 0}｜还能再排 ${s['spareSlots'] ?? 0}'
            '（每台上限 ${s['depthLimit'] ?? 2}＝1 跑 + 1 排）$utilText';
    final color = !online ? scheme.error : (idle ? scheme.primary : scheme.tertiary);
    return Container(
      margin: const EdgeInsets.only(top: 6),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(8)),
      child: Text(text, style: TextStyle(fontSize: 11, color: color)),
    );
  }

  // 备用推理端（3080）的利用率：和 ComfyUI 共用一块 GPU，所以必须显式看到它占了多少。
  Widget _llmChip(ColorScheme scheme) {
    final llm = _llm;
    if (llm == null || llm['enabled'] != true) return const SizedBox.shrink();
    final cur = llm['current'] is Map ? Map<String, dynamic>.from(llm['current'] as Map) : const <String, dynamic>{};
    final known = cur['known'] != false;
    final text = '备用推理端 ${llm['baseUrl'] ?? ''}：自任务开始 ${_sinceText(llm, '还没开始（任务未开始）')}'
        '｜当前 ${known ? 'state=${(cur['state'] ?? '').toString().isEmpty ? '?' : cur['state']}，排队 ${cur['queued'] ?? 0}' : '探测不到（/metrics 不通）'}';
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(color: scheme.secondaryContainer.withValues(alpha: 0.5), borderRadius: BorderRadius.circular(8)),
      child: Text(text, style: TextStyle(fontSize: 11, color: scheme.onSecondaryContainer)),
    );
  }

  Widget _field(String label, TextEditingController c, {double width = 210}) {
    return SizedBox(
      width: width,
      child: TextField(
        controller: c,
        onChanged: (_) => _changed(),
        decoration: InputDecoration(isDense: true, labelText: label, border: const OutlineInputBorder()),
        style: const TextStyle(fontSize: 12.5),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 6, 14, 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Text('节点选择：草稿档→“草稿”；正片档→“正片”；出图→“出图”；组内优先“还能再排”的节点（每台 1 跑 + 1 排）。',
              style: TextStyle(fontSize: 11.5, color: scheme.outline)),
          const Spacer(),
          OutlinedButton.icon(
            onPressed: _loadingStatus ? null : _refreshStatus,
            icon: _loadingStatus
                ? const SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.wifi_tethering, size: 15),
            label: const Text('刷新实测状态', style: TextStyle(fontSize: 12)),
          ),
          const SizedBox(width: 6),
          OutlinedButton.icon(
            onPressed: _add,
            icon: const Icon(Icons.add, size: 15),
            label: const Text('添加节点', style: TextStyle(fontSize: 12)),
          ),
        ]),
        if (_statusError.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text('读节点状态失败：$_statusError', style: TextStyle(fontSize: 11.5, color: scheme.error)),
          ),
        if (_meta != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              '利用率口径（仅本任务，不跨任务累计）：ComfyUI 自第一次草稿、3080 自任务开始；每 ${((_meta!['sampleMs'] ?? 10000) as num) ~/ 1000} 秒采一次；'
              '节点忙＝真在跑（running>0），排队不算忙；滚动样本 ${_meta!['samples'] ?? 0} 条、最近 ${_meta!['lastSampleAt'] ?? '—'}'
              '${(_meta!['lastError'] ?? '').toString().isEmpty ? '' : '；采样错误：${_meta!['lastError']}'}',
              style: TextStyle(fontSize: 11, color: scheme.outline),
            ),
          ),
        _llmChip(scheme),
        for (var i = 0; i < _drafts.length; i += 1) _nodeCard(scheme, i, _drafts[i]),
        if (_drafts.isEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text('没有配置任何算力节点（出图/出片会如实报“没有可用节点”）。', style: TextStyle(fontSize: 12, color: scheme.outline)),
          ),
      ]),
    );
  }

  Widget _nodeCard(ColorScheme scheme, int index, _RoleDraft d) {
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(child: _field('编号 id', d.id, width: 180)),
          const SizedBox(width: 8),
          Expanded(child: _field('名字', d.name)),
          const SizedBox(width: 8),
          Expanded(child: _field('地址 baseUrl', d.baseUrl, width: 260)),
          const SizedBox(width: 8),
          Expanded(child: _field('并发', d.maxConcurrency, width: 90)),
          Switch(value: d.enabled, onChanged: (v) { d.enabled = v; _changed(); }),
          IconButton(icon: const Icon(Icons.delete_outline, size: 18), tooltip: '删除节点', onPressed: () => _remove(index)),
        ]),
        const SizedBox(height: 6),
        Wrap(spacing: 8, children: [
          const Text('用途：', style: TextStyle(fontSize: 12)),
          for (final role in const ['draft', 'final', 'image'])
            FilterChip(
              label: Text(const {'draft': '草稿', 'final': '正片', 'image': '出图'}[role]!, style: const TextStyle(fontSize: 12)),
              selected: d.roles.contains(role),
              onSelected: (v) {
                if (v) {
                  d.roles.add(role);
                } else {
                  d.roles.remove(role);
                }
                _changed();
              },
            ),
        ]),
        _statusChip(scheme, d),
      ]),
    );
  }
}
