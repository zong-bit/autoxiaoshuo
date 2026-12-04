// 「剧本化」独立工作台（2026-10-20 用户定：单独做一条剧本化流程，试用 Toonflow 那套方法）。
// 特点：与视频流水线完全分开；四步都落 Markdown、都要人确认，确认后才进下一步。
//   ① 章节事件（一章一行七字段） ② 故事骨架与分集大纲 ③ 改编策略 ④ 逐集剧本
// 铁律：内容全由模型写；界面只显示状态/正文/错误，不代写、不假装成功。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';

class ScriptLabDialog extends StatefulWidget {
  const ScriptLabDialog({super.key, required this.api});
  final Api api;

  @override
  State<ScriptLabDialog> createState() => _ScriptLabDialogState();
}

const _stageLabels = {
  'events': '① 章节事件',
  'skeleton': '② 故事骨架与分集大纲',
  'strategy': '③ 改编策略',
  'episodes': '④ 逐集剧本',
};
const _statusLabels = {
  'pending': '待开始',
  'running': '生成中',
  'ready': '待确认',
  'confirmed': '已确认',
  'failed': '失败',
};

class _ScriptLabDialogState extends State<ScriptLabDialog> {
  List<Map<String, dynamic>> _items = const [];
  String? _selectedId;
  Map<String, dynamic>? _detail;
  String _error = '';
  bool _busy = false;
  Timer? _poll;
  String _viewKey = 'events';
  // 台词差异清单里"要求改回原文"的条目：key=ep:<集号>，value=剧本台词原文（脚本行）。
  final Map<String, Set<String>> _revertLines = {};
  // 台词差异清单里"要求补回原文"的条目（原文有、剧本里缺的那类）：key=ep:<集号>，value=原文台词。
  final Map<String, Set<String>> _restoreLines = {};

  @override
  void initState() {
    super.initState();
    _loadList();
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _loadList() async {
    setState(() => _error = '');
    try {
      final res = await widget.api.scripts();
      final items = ((res['items'] as List?) ?? const []).map((e) => Map<String, dynamic>.from(e as Map)).toList();
      if (!mounted) return;
      setState(() => _items = items);
      if (_selectedId == null && items.isNotEmpty) await _open(items.first['id'].toString());
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = '读不到剧本项目：${e.message}');
    }
  }

  Future<void> _open(String id) async {
    _poll?.cancel();
    setState(() {
      _selectedId = id;
      _error = '';
      _detail = null;
      _viewKey = 'events';
    });
    await _refreshDetail(quiet: false);
    _ensurePoll();
  }

  Future<void> _refreshDetail({bool quiet = true}) async {
    final id = _selectedId;
    if (id == null) return;
    try {
      final res = await widget.api.script(id);
      if (!mounted || _selectedId != id) return;
      final first = _detail == null;
      setState(() {
        _detail = res;
        // 首次打开直接跳到「已生成的最新内容」：有剧本就看最后一集，别停在事件表。
        if (first) _viewKey = _firstAvailableView(res);
        // 其余情况不在这里改 _viewKey：由 _open / _run 决定看哪一步；轮询回来只更新状态与正文。
      });
    } on ApiException catch (e) {
      if (mounted && !quiet) setState(() => _error = '读不到项目详情：${e.message}');
    }
  }

  String _firstAvailableView(Map<String, dynamic> detail) {
    final outputs = (detail['outputs'] as Map?) ?? const {};
    // 有剧本就先看剧本（最后一集），其次策略/骨架/事件——别让"生成了第 2 集却还停在事件表"。
    final eps = (outputs['episodes'] as List?) ?? const [];
    if (eps.isNotEmpty) return 'ep:${(eps.last as Map)['index']}';
    for (final key in ['strategy', 'skeleton', 'events']) {
      if ((outputs[key] ?? '').toString().isNotEmpty) return key;
    }
    return 'events';
  }

  bool _hasRunning([Map<String, dynamic>? detail]) {
    final d = detail ?? _detail;
    final stages = (d?['project']?['stages'] as Map?) ?? const {};
    return stages.values.any((s) {
      if (s is! Map) return false;
      if (s['status'] == 'running') return true;
      final items = s['items'];
      return items is List && items.any((i) => i is Map && i['status'] == 'running');
    });
  }

  // 轮询：running 时自动刷新；force=true 时至少刷两轮（覆盖"后台刚启动、还没写 running"的竞态）。
  void _ensurePoll({bool force = false}) {
    _poll?.cancel();
    if (!force && !_hasRunning()) return;
    var ticks = 0;
    _poll = Timer.periodic(const Duration(seconds: 3), (_) async {
      ticks += 1;
      if (!mounted) { _poll?.cancel(); return; }
      await _refreshDetail(quiet: true);
      final stillRunning = _hasRunning();
      if (!stillRunning && ticks >= (force ? 2 : 1)) _poll?.cancel();
    });
  }

  Future<void> _create() async {
    final title = TextEditingController();
    final source = TextEditingController();
    final style = TextEditingController();
    final aspect = TextEditingController(text: '16:9');
    final size = MediaQuery.sizeOf(context);
    final action = await showDialog<String>(
      context: context,
      builder: (ctx) {
        final scheme = Theme.of(ctx).colorScheme;
        return AlertDialog(
          title: const Text('新建剧本化项目'),
          content: SizedBox(
            width: size.width < 720 ? size.width - 80 : 640,
            child: SingleChildScrollView(
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                TextField(controller: title, decoration: const InputDecoration(labelText: '标题（可空）', isDense: true)),
                const SizedBox(height: 10),
                TextField(
                  controller: source,
                  minLines: 8,
                  maxLines: 14,
                  decoration: const InputDecoration(
                    labelText: '小说 / 故事原文（必填）',
                    hintText: '把本次要改编的正文贴进来；单次上限 10 万字符',
                    border: OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  decoration: BoxDecoration(
                    color: scheme.surfaceContainerHighest.withValues(alpha: 0.4),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    '集数与单集时长不用填：创建后由程序按原文事件量自动算（每集约 180 秒），排好的集数显示在项目标题下。',
                    style: TextStyle(fontSize: 11.5, color: scheme.outline),
                  ),
                ),
                const SizedBox(height: 10),
                Row(children: [
                  Expanded(child: TextField(controller: aspect, decoration: const InputDecoration(labelText: '画幅（如 16:9）', isDense: true))),
                ]),
                const SizedBox(height: 10),
                TextField(controller: style, decoration: const InputDecoration(labelText: '风格（可空，如：90 年代写实、冷峻）', isDense: true)),
              ]),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, ''), child: const Text('取消')),
            OutlinedButton(onPressed: () => Navigator.pop(ctx, 'create'), child: const Text('仅创建')),
            FilledButton(onPressed: () => Navigator.pop(ctx, 'start'), child: const Text('创建并开始第 1 步')),
          ],
        );
      },
    );
    if (action == null || action.isEmpty) return;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final res = await widget.api.createScript(
        title: title.text,
        source: source.text,
        style: style.text,
        aspect: aspect.text,
      );
      final id = ((res['project'] as Map?) ?? const {})['id']?.toString();
      await _loadList();
      if (id != null && id.isNotEmpty) {
        await _open(id);
        if (action == 'start') await _run('events');
      }
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = '创建失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _viewLabel() {
    if (_viewKey.startsWith('ep:')) return '第 ${_viewKey.substring(3)} 集';
    return _stageLabels[_viewKey] ?? _viewKey;
  }

  Future<void> _runCurrent() async {
    if (_viewKey.startsWith('ep:')) {
      return _run('episodes', episode: NumberUtils.toInt(_viewKey.substring(3)));
    }
    return _run(_viewKey);
  }

  Future<void> _run(String stage, {int episode = 0, String note = ''}) async {
    final id = _selectedId;
    if (id == null) return;
    setState(() {
      _busy = true;
      _viewKey = stage == 'episodes' ? 'ep:$episode' : stage; // 生成哪一步就看哪一步
      if (stage == 'episodes') {
        _revertLines.remove('ep:$episode'); // 重新生成后清单会变，清掉旧勾选
        _restoreLines.remove('ep:$episode');
      }
    });
    try {
      await widget.api.runScriptStage(id, stage: stage, episode: episode, note: note);
      _snack('已开始生成「${_stageLabels[stage]}${episode > 0 ? " 第 $episode 集" : ""}」；跑完会自动刷新');
      await _refreshDetail(quiet: true);
      _ensurePoll(force: true);
    } on ApiException catch (e) {
      if (mounted) _snack('启动失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirm(String stage, {int episode = 0}) async {
    final id = _selectedId;
    if (id == null) return;
    setState(() => _busy = true);
    try {
      await widget.api.confirmScriptStage(id, stage: stage, episode: episode);
      _snack('已确认');
      await _refreshDetail(quiet: true);
    } on ApiException catch (e) {
      if (mounted) _snack('确认失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _revise(String stage, {int episode = 0}) async {
    final id = _selectedId;
    if (id == null) return;
    final ctl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('要求修改${episode > 0 ? "第 $episode 集" : _stageLabels[stage]!.substring(2)}'),
        content: TextField(
          controller: ctl,
          minLines: 4,
          maxLines: 8,
          decoration: const InputDecoration(hintText: '写清改什么；下次生成会带上这条意见', border: OutlineInputBorder()),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('记下并下次生成时带上')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      await widget.api.reviseScriptStage(id, stage: stage, episode: episode, note: ctl.text.trim());
      _snack('修改意见已记录；点「重新生成」时带上');
      await _refreshDetail(quiet: true);
    } on ApiException catch (e) {
      if (mounted) _snack('记录失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete() async {
    final id = _selectedId;
    if (id == null) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除这个剧本化项目？'),
        content: const Text('将直接删除项目目录（含所有阶段产物），不可恢复。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(style: FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error), onPressed: () => Navigator.pop(ctx, true), child: const Text('删除')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await widget.api.deleteScript(id);
      _poll?.cancel();
      setState(() {
        _selectedId = null;
        _detail = null;
      });
      await _loadList();
    } on ApiException catch (e) {
      if (mounted) _snack('删除失败：${e.message}');
    }
  }

  void _snack(String message) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final size = MediaQuery.sizeOf(context);
    return Dialog(
      insetPadding: const EdgeInsets.all(16),
      child: SizedBox(
        width: size.width < 1220 ? size.width - 32 : 1180,
        height: size.height < 820 ? size.height - 32 : 780,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 8, 8),
            child: Row(children: [
              const Text('剧本化', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  'UI build 2026-10-20.8 ｜ 服务端 ${widget.api.base} ｜ 独立流程：章节事件 → 故事骨架 → 改编策略 → 逐集剧本；每步确认后才进下一步。',
                  style: TextStyle(fontSize: 11.5, color: scheme.outline),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              FilledButton.tonalIcon(
                onPressed: _busy ? null : _create,
                icon: const Icon(Icons.add, size: 16),
                label: const Text('新建项目', style: TextStyle(fontSize: 12)),
              ),
              IconButton(icon: const Icon(Icons.refresh, size: 18), tooltip: '刷新', onPressed: _busy ? null : _loadList),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          if (_error.isNotEmpty)
            Padding(
              padding: const EdgeInsets.all(10),
              child: Text(_error, style: TextStyle(fontSize: 12, color: scheme.error)),
            ),
          Expanded(
            child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              SizedBox(width: 300, child: _leftList(scheme)),
              const VerticalDivider(width: 1),
              Expanded(child: _busy && _detail == null ? const Center(child: CircularProgressIndicator()) : _rightDetail(scheme)),
            ]),
          ),
        ]),
      ),
    );
  }

  Widget _leftList(ColorScheme scheme) {
    if (_items.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Text('还没有剧本化项目。点右上「新建项目」，贴一段小说/故事，再点「创建并开始第 1 步」。', style: TextStyle(fontSize: 12, color: scheme.outline), textAlign: TextAlign.center),
        ),
      );
    }
    return ListView.separated(
      padding: const EdgeInsets.all(8),
      itemCount: _items.length,
      separatorBuilder: (_, _) => const SizedBox(height: 6),
      itemBuilder: (context, i) {
        final it = _items[i];
        final selected = _selectedId == it['id'];
        final next = (it['next'] as Map?) ?? const {};
        final nextLabel = _stageLabels[next['stage']?.toString() ?? ''] ?? '已完成';
        final ep = NumberUtils.toInt(next['episode']);
        return Card(
          margin: EdgeInsets.zero,
          color: selected ? scheme.secondaryContainer.withValues(alpha: 0.6) : null,
          child: ListTile(
            dense: true,
            title: Text(it['title']?.toString() ?? '', style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13), overflow: TextOverflow.ellipsis),
            subtitle: Text(
              '${NumberUtils.toInt((it['input'] as Map?)?['episodes']) > 0 ? "${NumberUtils.toInt((it['input'] as Map?)?['episodes'])} 集" : "集数待定"} · 下一步：$nextLabel${ep > 0 ? " 第 $ep 集" : ""}',
              style: const TextStyle(fontSize: 11),
              overflow: TextOverflow.ellipsis,
            ),
            onTap: _busy ? null : () => _open(it['id'].toString()),
          ),
        );
      },
    );
  }

  Widget _rightDetail(ColorScheme scheme) {
    final detail = _detail;
    if (detail == null) {
      return Center(child: Text('选择左侧项目查看', style: TextStyle(fontSize: 12, color: scheme.outline)));
    }
    final project = (detail['project'] as Map?) ?? const {};
    final stages = (project['stages'] as Map?) ?? const {};
    final input = (project['input'] as Map?) ?? const {};
    final outputs = (detail['outputs'] as Map?) ?? const {};
    final overall = (detail['dialogueOverall'] as Map?) ?? const {};
    final episodes = ((stages['episodes'] as Map?)?['items'] as List?) ?? const [];
    final running = _hasRunning(detail);
    // 集数来源（用户 2026-10-26）：骨架那步定稿 / 待定（初估只作参考）/ 人指定。
    final finalEp = NumberUtils.toInt(input['episodes']);
    final epsSource = (input['episodesSource'] ?? '').toString();
    final epsTag = epsSource == 'skeleton'
        ? '（骨架定稿）'
        : (finalEp > 0 && epsSource == 'user' ? '' : '（骨架那步定）');
    final overallCoverage = overall['coverage'] is num ? (overall['coverage'] as num) * 100 : null;
    final overallInvented = ((overall['invented'] as List?) ?? const []).length;

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 14, 6),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(project['title']?.toString() ?? '', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
              Text(
                '${finalEp > 0 ? "$finalEp 集" : "集数待定"} × ${input['seconds'] ?? '?'} 秒$epsTag'
                '${(input['style'] ?? '').toString().isNotEmpty ? "｜风格：${input['style']}" : ""}'
                '${(input['aspect'] ?? '').toString().isNotEmpty ? "｜${input['aspect']}" : ""}'
                '｜原文 ${input['sourceChars'] ?? '?'} 字符',
                style: TextStyle(fontSize: 11.5, color: scheme.outline),
              ),
              if (epsSource != 'user' && (input['planBasis'] ?? '').toString().isNotEmpty)
                Text('集数依据：${input['planBasis']}', style: TextStyle(fontSize: 11, color: scheme.outline)),
              if (overallCoverage != null)
                Text(
                  '台词覆盖（全剧已生成集）：${overallCoverage.toStringAsFixed(0)}%'
                  '${overallInvented > 0 ? "｜剧本有、原文无 $overallInvented 句" : "｜未发现新增台词"}',
                  style: TextStyle(fontSize: 11.5, color: overallInvented > 0 ? scheme.error : scheme.primary),
                ),
            ]),
          ),
          if (running)
            const Padding(
              padding: EdgeInsets.only(right: 10),
              child: Row(children: [SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 2)), SizedBox(width: 6), Text('生成中…', style: TextStyle(fontSize: 11.5))]),
            ),
          TextButton.icon(onPressed: _busy ? null : _delete, icon: const Icon(Icons.delete_outline, size: 16), label: const Text('删除项目', style: TextStyle(fontSize: 11.5))),
        ]),
      ),
      const Divider(height: 1),
      Expanded(
        child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          SizedBox(
            width: 330,
            child: ListView(padding: const EdgeInsets.all(10), children: [
              _stageCard(scheme, 'events', stages['events']),
              _stageCard(scheme, 'skeleton', stages['skeleton']),
              _stageCard(scheme, 'strategy', stages['strategy']),
              _episodesCard(scheme, episodes),
            ]),
          ),
          const VerticalDivider(width: 1),
          Expanded(child: _outputPane(scheme, outputs, episodes)),
        ]),
      ),
    ]);
  }

  Widget _stageCard(ColorScheme scheme, String key, Object? raw) {
    final st = (raw is Map) ? Map<String, dynamic>.from(raw) : <String, dynamic>{};
    final status = st['status']?.toString() ?? 'pending';
    final blocked = key != 'events' && !_prevConfirmed(key);
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Expanded(child: Text(_stageLabels[key]!, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 12.5))),
            _statusChip(scheme, status),
          ]),
          if ((st['error'] ?? '').toString().isNotEmpty)
            Padding(padding: const EdgeInsets.only(top: 4), child: Text(st['error'].toString(), style: TextStyle(fontSize: 11, color: scheme.error), maxLines: 3, overflow: TextOverflow.ellipsis)),
          if ((st['note'] ?? '').toString().isNotEmpty)
            Padding(padding: const EdgeInsets.only(top: 4), child: Text('修改意见：${st['note']}', style: TextStyle(fontSize: 11, color: scheme.tertiary), maxLines: 2, overflow: TextOverflow.ellipsis)),
          const SizedBox(height: 6),
          Wrap(spacing: 6, runSpacing: 4, children: [
            OutlinedButton(
              onPressed: _busy || status == 'running' || blocked ? null : () => _run(key),
              child: Text(status == 'pending' || status == 'failed' ? '生成' : '重新生成', style: const TextStyle(fontSize: 11.5)),
            ),
            if ((st['file'] ?? '').toString().isNotEmpty)
              OutlinedButton(
                onPressed: () => setState(() => _viewKey = key),
                child: const Text('查看正文', style: TextStyle(fontSize: 11.5)),
              ),
            if (status == 'ready')
              FilledButton(
                onPressed: _busy ? null : () => _confirm(key),
                child: const Text('确认通过', style: TextStyle(fontSize: 11.5)),
              ),
            if ((st['file'] ?? '').toString().isNotEmpty)
              TextButton(
                onPressed: _busy ? null : () => _revise(key),
                child: const Text('要求修改', style: TextStyle(fontSize: 11.5)),
              ),
          ]),
        ]),
      ),
    );
  }

  Widget _episodesCard(ColorScheme scheme, List episodes) {
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            const Expanded(child: Text('④ 逐集剧本', style: TextStyle(fontWeight: FontWeight.w600, fontSize: 12.5))),
            Text(
              episodes.isEmpty ? '集数待定' : '${episodes.where((e) => (e as Map)['status'] == 'confirmed').length}/${episodes.length}',
              style: TextStyle(fontSize: 11, color: scheme.outline),
            ),
          ]),
          const SizedBox(height: 6),
          if (episodes.isEmpty)
            Text(
              '集数还没定：先跑 ① 章节事件、② 故事骨架——骨架会在「分集大纲」里定集数，这里再自动建集。',
              style: TextStyle(fontSize: 11.5, color: scheme.outline),
            )
          else
            Wrap(spacing: 6, runSpacing: 6, children: [
              for (final raw in episodes)
                _episodeChip(scheme, Map<String, dynamic>.from(raw as Map)),
            ]),
        ]),
      ),
    );
  }

  Widget _episodeChip(ColorScheme scheme, Map<String, dynamic> it) {
    final n = NumberUtils.toInt(it['index']);
    final status = it['status']?.toString() ?? 'pending';
    final selected = _viewKey == 'ep:$n';
    final color = switch (status) {
      'confirmed' => scheme.primary,
      'ready' => scheme.tertiary,
      'running' => scheme.secondary,
      'failed' => scheme.error,
      _ => scheme.outline,
    };
    return InkWell(
      onTap: () => setState(() => _viewKey = 'ep:$n'),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          border: Border.all(color: selected ? color : color.withValues(alpha: 0.5), width: selected ? 2 : 1),
          borderRadius: BorderRadius.circular(6),
          color: selected ? color.withValues(alpha: 0.12) : null,
        ),
        child: Text('第 $n 集 · ${_statusLabels[status] ?? status}', style: TextStyle(fontSize: 11, color: color)),
      ),
    );
  }

  // 台词保真核对结果（后端只做结构比对，不代改）。没有核对结果就不显示。
  Widget _dialogueBanner(ColorScheme scheme, Object? raw) {
    if (raw is! Map) return const SizedBox.shrink();
    final d = Map<String, dynamic>.from(raw);
    final missing = ((d['missing'] as List?) ?? const []).map((e) => e.toString()).toList();
    final invented = ((d['invented'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => '${e['speaker'] ?? ''}：${e['text'] ?? ''}')
        .toList();
    final ok = d['ok'] == true;
    final overlap = (d['overlap'] as Map?) ?? const {};
    final overlapCount = NumberUtils.toInt(overlap['count']);
    final overlapWith = ((overlap['with'] as List?) ?? const []).join('、');
    final order = (d['order'] as Map?) ?? const {};
    final orderJumps = NumberUtils.toInt(order['jumps']);
    final hasIssue = !ok || overlapCount > 0 || orderJumps > 0;
    final color = hasIssue ? scheme.error : scheme.primary;
    final coverage = d['coverage'] is num ? (d['coverage'] as num) * 100 : 100;
    final lines = <String>[
      '原文引号台词 ${d['sourceQuotes'] ?? 0} 句 ｜ 剧本台词 ${d['scriptLines'] ?? 0} 句 ｜ 覆盖 ${coverage.toStringAsFixed(0)}%',
      if (!ok) '原文有、剧本里没找到：${missing.length} 句；剧本有、原文里找不到：${invented.length} 句',
      if (overlapCount > 0) '跨集重复：与第 $overlapWith 集重复 $overlapCount 句原文台词（可能写串了范围）',
      if (orderJumps > 0) '台词顺序：与原文有 $orderJumps 处不一致（台词被提前或挪后）',
      for (final m in missing.take(3)) '· 缺：$m',
      for (final i in invented.take(3)) '· 疑新增/改写：$i',
    ];
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 6),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: color.withValues(alpha: 0.4)),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(hasIssue ? '台词与原文有差异（见下方清单；跨集重复/顺序也会列出）' : '台词核对通过：原文台词全部保留、未发现新增台词',
            style: TextStyle(fontSize: 11.5, color: color, fontWeight: FontWeight.w600)),
        const SizedBox(height: 2),
        Text(lines.join('\n'), style: TextStyle(fontSize: 11, color: scheme.onSurfaceVariant)),
      ]),
    );
  }

  // 节奏观察（用户 2026-11-02）：程序只数结构（变化点铺在多少秒上），**不判定好坏、不改剧本**。
  //   语气刻意保持中性——写成"不合格"会让模型被点一下就机械照改，连同有意的留白一起改掉。
  Widget _pacingNote(ColorScheme scheme, Object? raw) {
    if (raw is! Map) return const SizedBox.shrink();
    final d = Map<String, dynamic>.from(raw);
    final target = NumberUtils.toInt(d['targetSeconds']);
    final beats = NumberUtils.toInt(d['beats']);
    final per = d['secondsPerBeat'] is num ? (d['secondsPerBeat'] as num).toDouble() : null;
    final notes = ((d['notes'] as List?) ?? const []).map((e) => e.toString()).toList();
    final lines = <String>[
      if (target > 0 && beats > 0)
        '目标 $target 秒 ｜ 约 $beats 个变化点${per == null ? '' : ' ≈ 每 ${per.toStringAsFixed(1)} 秒一次'}'
      else if (beats > 0)
        '约 $beats 个变化点（本集没有目标时长，只报结构）',
      '场次 ${d['scenes'] ?? 0} ｜ 动作 ${d['actionLines'] ?? 0} 行 ｜ 台词 ${d['dialogueLines'] ?? 0} 行',
      for (final n in notes.take(3)) '· $n',
    ];
    final color = scheme.secondary;
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 6),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.05),
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: scheme.outlineVariant),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('节奏观察（程序只数结构，不改剧本；仅供参考）',
            style: TextStyle(fontSize: 11.5, color: color, fontWeight: FontWeight.w600)),
        const SizedBox(height: 2),
        Text(lines.join('\n'), style: TextStyle(fontSize: 11, color: scheme.onSurfaceVariant)),
      ]),
    );
  }

  // 台词差异清单：改写/新增（默认保留改编）+ 缺失（原文有、剧本没有，默认不补）。
  // 用户勾选后按选择拼出修改意见，正文内容仍由模型写。
  Widget _differencesPanel(ColorScheme scheme, Map<String, dynamic> epHit, int n) {
    final d = epHit['dialogue'];
    if (d is! Map) return const SizedBox.shrink();
    final diffs = (d['differences'] as List?) ?? const [];
    if (diffs.isEmpty) return const SizedBox.shrink();
    final revert = _revertLines.putIfAbsent('ep:$n', () => <String>{});
    final restore = _restoreLines.putIfAbsent('ep:$n', () => <String>{});
    final adaptedCount = diffs.where((e) => (e as Map)['kind'] != 'missing').length;
    final missingCount = diffs.length - adaptedCount;
    final changed = revert.length + restore.length;
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 6),
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
      decoration: BoxDecoration(border: Border.all(color: scheme.outlineVariant), borderRadius: BorderRadius.circular(6)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(
            child: Text(
              '台词差异清单（改写 $adaptedCount 条 / 缺失 $missingCount 条）｜改写默认保留，缺失默认不补',
              style: TextStyle(fontSize: 11.5, color: scheme.onSurfaceVariant, fontWeight: FontWeight.w600),
            ),
          ),
          if (changed > 0)
            FilledButton(
              onPressed: _busy ? null : () => _applyDiff(n),
              child: Text('按选择重新生成（改回 ${revert.length} / 补回 ${restore.length}）', style: const TextStyle(fontSize: 11)),
            ),
        ]),
        const SizedBox(height: 4),
        ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 210),
          child: SingleChildScrollView(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              for (final raw in diffs) _differenceRow(scheme, Map<String, dynamic>.from(raw as Map), revert, restore),
            ]),
          ),
        ),
      ]),
    );
  }

  Widget _differenceRow(ColorScheme scheme, Map<String, dynamic> a, Set<String> revert, Set<String> restore) {
    final kind = (a['kind'] ?? 'adapted').toString();
    final script = (a['script'] ?? '').toString();
    final source = (a['source'] ?? '').toString();
    final speaker = (a['speaker'] ?? '').toString();
    if (kind == 'missing') {
      final on = restore.contains(source);
      void toggle() => setState(() => on ? restore.remove(source) : restore.add(source));
      return InkWell(
        onTap: _busy ? null : toggle,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Checkbox(value: on, visualDensity: VisualDensity.compact, onChanged: _busy ? null : (_) => toggle()),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('缺失｜原文：$source', style: TextStyle(fontSize: 11.5, color: on ? scheme.primary : scheme.onSurface)),
                Text('剧本里没有这句；勾上 = 要求逐字补回', style: TextStyle(fontSize: 11, color: scheme.outline)),
              ]),
            ),
          ]),
        ),
      );
    }
    final keep = !revert.contains(script);
    void toggle() => setState(() => keep ? revert.add(script) : revert.remove(script));
    return InkWell(
      onTap: _busy ? null : toggle,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Checkbox(value: keep, visualDensity: VisualDensity.compact, onChanged: _busy ? null : (_) => toggle()),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('$speaker：$script', style: TextStyle(fontSize: 11.5, color: keep ? scheme.onSurface : scheme.outline)),
              Text(
                source.isEmpty ? '原文：没有对应台词（属于新增）' : '原文：$source',
                style: TextStyle(fontSize: 11, color: scheme.outline),
              ),
            ]),
          ),
        ]),
      ),
    );
  }

  Future<void> _applyDiff(int n) async {
    final id = _selectedId;
    if (id == null) return;
    final revert = _revertLines['ep:$n'] ?? <String>{};
    final restore = _restoreLines['ep:$n'] ?? <String>{};
    if (revert.isEmpty && restore.isEmpty) return;
    final outs = (_detail?['outputs'] as Map?) ?? const {};
    final eps = (outs['episodes'] as List?) ?? const [];
    final ep = eps.cast<Map?>().firstWhere((e) => NumberUtils.toInt(e?['index']) == n, orElse: () => null);
    final list = (((ep?['dialogue'] as Map?)?['differences']) as List?) ?? const [];
    // **两件事都走服务端定点操作，不重跑模型**（用户 2026-10-22：「要求写回去，每次都不一样」）：
    //   改回原文 → 逐字替换/拆行；补回缺失 → 模型只出插入指令、程序插入。整集不再重写。
    final reverts = <Map<String, String>>[];
    final restores = <String>[];
    for (final raw in list) {
      final a = Map<String, dynamic>.from(raw as Map);
      final kind = (a['kind'] ?? 'adapted').toString();
      final script = (a['script'] ?? '').toString();
      final source = (a['source'] ?? '').toString();
      if (kind == 'missing') {
        if (restore.contains(source) && source.isNotEmpty) restores.add(source);
        continue;
      }
      if (!revert.contains(script) || source.isEmpty) continue;
      reverts.add({'script': script, 'source': source});
    }
    if (reverts.isEmpty && restores.isEmpty) {
      if (mounted) setState(() => _error = '没有可应用的修改（勾选的条目没有对应的原文台词）');
      return;
    }
    setState(() => _busy = true);
    try {
      var done = 0;
      if (reverts.isNotEmpty) {
        final r = await widget.api.revertScriptLines(id, episode: n, reverts: reverts);
        done += NumberUtils.toInt(r['changed']);
      }
      if (restores.isNotEmpty) {
        final r = await widget.api.insertScriptLines(id, episode: n, missing: restores);
        done += NumberUtils.toInt(r['changed']);
        final skips = (r['skips'] as List?) ?? const [];
        if (skips.isNotEmpty) {
          _snack('有 ${skips.length} 句没补（模型判断不属于本集或找不到位置，明细见日志）');
        }
      }
      _revertLines.remove('ep:$n');
      _restoreLines.remove('ep:$n');
      _snack('已应用 $done 处修改（不重跑模型，其余内容一字未动）');
      await _refreshDetail(quiet: true);
    } on ApiException catch (e) {
      if (mounted) _snack('应用修改失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _outputPane(ColorScheme scheme, Map outputs, List episodes) {
    final key = _viewKey;
    String text;
    Map<String, dynamic>? epHit;
    var epNo = 0;
    List<Widget> actions = const [];
    if (key.startsWith('ep:')) {
      final n = NumberUtils.toInt(key.substring(3));
      epNo = n;
      // 正文在 outputs.episodes（服务端读盘拼好的，带 text）；stages.items 只有状态/文件名 —— 两者都要用。
      final outList = (outputs['episodes'] as List?) ?? const [];
      final outHit = outList.cast<Map?>().firstWhere((e) => NumberUtils.toInt(e?['index']) == n, orElse: () => null);
      final stageHit = episodes.cast<Map?>().firstWhere((e) => NumberUtils.toInt(e?['index']) == n, orElse: () => null);
      epHit = outHit == null ? null : Map<String, dynamic>.from(outHit);
      final status = (stageHit?['status'] ?? outHit?['status'] ?? 'pending').toString();
      text = (outHit?['text'] ?? '').toString();
      actions = [
        OutlinedButton(onPressed: _busy ? null : () => _run('episodes', episode: n), child: Text(status == 'pending' ? '生成第 $n 集' : '重新生成第 $n 集', style: const TextStyle(fontSize: 11.5))),
        if (status == 'ready') FilledButton(onPressed: _busy ? null : () => _confirm('episodes', episode: n), child: Text('确认第 $n 集', style: const TextStyle(fontSize: 11.5))),
        if ((stageHit?['file'] ?? outHit?['file'] ?? '').toString().isNotEmpty) TextButton(onPressed: _busy ? null : () => _revise('episodes', episode: n), child: const Text('要求修改', style: TextStyle(fontSize: 11.5))),
      ];
    } else {
      text = (outputs[key] ?? '').toString();
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
        child: Wrap(spacing: 6, runSpacing: 4, children: actions),
      ),
      if (epHit != null) _dialogueBanner(scheme, epHit['dialogue']),
      if (epHit != null) _pacingNote(scheme, epHit['pacing']),
      if (epHit != null) _differencesPanel(scheme, epHit, epNo),
      Expanded(
        child: Container(
          margin: const EdgeInsets.fromLTRB(12, 0, 12, 10),
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(border: Border.all(color: scheme.outlineVariant), borderRadius: BorderRadius.circular(6)),
          child: text.isEmpty
              ? Center(
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                    Text('这一步还没有正文。', style: TextStyle(fontSize: 12, color: scheme.outline)),
                    const SizedBox(height: 10),
                    FilledButton.icon(
                      onPressed: _busy ? null : _runCurrent,
                      icon: const Icon(Icons.play_arrow, size: 16),
                      label: Text('开始生成「${_viewLabel()}」', style: const TextStyle(fontSize: 12)),
                    ),
                  ]),
                )
              : SingleChildScrollView(child: SelectableText(text, style: const TextStyle(fontSize: 12.5, height: 1.55))),
        ),
      ),
    ]);
  }

  Widget _statusChip(ColorScheme scheme, String status) {
    final color = switch (status) {
      'confirmed' => scheme.primary,
      'ready' => scheme.tertiary,
      'running' => scheme.secondary,
      'failed' => scheme.error,
      _ => scheme.outline,
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(4)),
      child: Text(_statusLabels[status] ?? status, style: TextStyle(fontSize: 10.5, color: color)),
    );
  }

  bool _prevConfirmed(String key) {
    final stages = (_detail?['project']?['stages'] as Map?) ?? const {};
    if (key == 'skeleton') return (stages['events'] as Map?)?['status'] == 'confirmed';
    if (key == 'strategy') return (stages['skeleton'] as Map?)?['status'] == 'confirmed';
    return true;
  }
}

// 小工具：服务端数字可能是 int / double / string，统一取整数。
class NumberUtils {
  static int toInt(Object? v) {
    if (v is int) return v;
    if (v is num) return v.toInt();
    return int.tryParse(v?.toString() ?? '') ?? 0;
  }
}
