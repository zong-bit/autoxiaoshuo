// 「打包下载」条（**唯一一处**打包下载；紧挨预览面板下方，不弹独立窗口）：
// 把**整个任务**的成片打包成一个 zip，走服务端 /api/jobs/<id>/download/all?tier=，
// 流式落盘 + 进度（复用 download.dart 的 saveUrlToFile.onProgress）；成功/失败如实提示。
// **默认＝auto（全部已出片子）**：每段正片优先、只有草稿的段含草稿（唯一口径 media_facts.defaultPackMode）；
// 另给显式的「仅正片 / 仅草稿 / 两档都要」；一段都没有→禁用并如实说明（不给点了没反应的按钮）。
// 缺段如实标注（服务端 zip 内的 清单.txt 会逐条列出）。
import 'package:flutter/material.dart';

import '../api.dart';
import '../download.dart';
import '../models.dart';
import 'media_facts.dart';

const packTierKey = ValueKey('pack-tier');
const packButtonKey = ValueKey('pack-button');

class PackagingBar extends StatefulWidget {
  const PackagingBar({super.key, required this.api, required this.jobId, required this.segments});
  final Api api;
  final String jobId;
  final List<Segment> segments;

  @override
  State<PackagingBar> createState() => _PackagingBarState();
}

class _PackagingBarState extends State<PackagingBar> {
  String? _tier; // 选中的档：auto / final / draft / both；null＝无成片可打包
  bool _busy = false;
  int _got = 0;
  int _total = -1;
  String _result = '';

  @override
  void initState() {
    super.initState();
    _tier = defaultPackMode(widget.segments);
  }

  @override
  void didUpdateWidget(PackagingBar old) {
    super.didUpdateWidget(old);
    _tier = _effectiveTier();
  }

  // 实际生效的档：选中的档若已不存在（数据刷新）就回退到默认（auto）。
  String? _effectiveTier() {
    final a = tierAvailability(widget.segments);
    if (!a.hasDraft && !a.hasFinal) return null;
    switch (_tier) {
      case 'final':
        return a.hasFinal ? 'final' : 'auto';
      case 'draft':
        return a.hasDraft ? 'draft' : 'auto';
      case 'both':
        return (a.hasDraft && a.hasFinal) ? 'both' : 'auto';
      default:
        return 'auto';
    }
  }

  Future<void> _run() async {
    final tier = _effectiveTier();
    if (tier == null || _busy) return;
    setState(() { _busy = true; _got = 0; _total = -1; _result = ''; });
    final label = _tierLabel(tier);
    final segCount = _segCount(tier);
    try {
      final saved = await saveUrlToFile(
        url: widget.api.downloadAllUrl(widget.jobId, tier: tier),
        suggestedName: '${widget.jobId}_${label}_全部$segCount段.zip',
        onProgress: (r, t) { if (mounted) setState(() { _got = r; _total = t; }); },
      );
      if (!mounted) return;
      setState(() { _busy = false; _result = saved == null ? '已取消' : '已保存到：$saved'; });
    } catch (e) {
      if (!mounted) return;
      setState(() { _busy = false; _result = '打包下载失败：$e'; });
    }
  }

  String _tierLabel(String tier) => switch (tier) {
        'both' => '两档',
        'draft' => '草稿',
        'auto' => '全部已出',
        _ => '正片',
      };

  int _segCount(String tier) {
    if (tier == 'auto') {
      return widget.segments.where((s) => effectiveTier(s, 'final').exists || effectiveTier(s, 'draft').exists).length;
    }
    final tiers = tier == 'both' ? const ['draft', 'final'] : [tier];
    return widget.segments.where((s) => tiers.any((t) => effectiveTier(s, t).exists)).length;
  }

  String _progressText() {
    final mb = (_got / 1024 / 1024).toStringAsFixed(1);
    if (_total > 0) return '下载中 $mb/${(_total / 1024 / 1024).toStringAsFixed(1)} MB';
    return '下载中 $mb MB';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final a = tierAvailability(widget.segments);
    final hasAny = a.hasDraft || a.hasFinal;
    final tier = _effectiveTier();
    final opts = <({String value, String label})>[
      if (hasAny) (value: 'auto', label: '默认（全部已出）'),
      if (a.hasFinal) (value: 'final', label: '仅正片'),
      if (a.hasDraft) (value: 'draft', label: '仅草稿'),
      if (a.hasDraft && a.hasFinal) (value: 'both', label: '两档都要'),
    ];
    return Container(
      color: scheme.surfaceContainerHighest,
      padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          const Icon(Icons.folder_zip_outlined, size: 17),
          const SizedBox(width: 6),
          const Text('打包下载', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
          const SizedBox(width: 10),
          if (hasAny)
            SegmentedButton<String>(
              key: packTierKey,
              showSelectedIcon: false,
              style: const ButtonStyle(visualDensity: VisualDensity.compact),
              segments: [for (final o in opts) ButtonSegment(value: o.value, label: Text(o.label, style: const TextStyle(fontSize: 11)))],
              selected: {tier ?? opts.first.value},
              onSelectionChanged: _busy ? null : (s) => setState(() => _tier = s.first),
            ),
          const Spacer(),
          FilledButton.tonalIcon(
            key: packButtonKey,
            onPressed: (!hasAny || _busy) ? null : _run,
            icon: _busy ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.download_outlined, size: 16),
            label: Text(_busy ? '打包中…' : '打包下载全部成片', style: const TextStyle(fontSize: 11)),
          ),
        ]),
        const SizedBox(height: 3),
        if (!hasAny)
          Text('该任务还没有成片可打包（草稿档/正片档都未产出）', style: TextStyle(fontSize: 11, color: scheme.outline))
        else
          Text(_summary(tier, a), style: TextStyle(fontSize: 11, color: scheme.onSurface)),
        if (_busy) Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            LinearProgressIndicator(value: _total > 0 ? (_got / _total).clamp(0.0, 1.0) : null),
            const SizedBox(height: 3),
            Text(_progressText(), style: TextStyle(fontSize: 11, color: scheme.outline)),
          ]),
        ),
        if (_result.isNotEmpty) Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text(_result, style: TextStyle(fontSize: 11, color: _result.startsWith('打包下载失败') ? scheme.error : scheme.onSurface)),
        ),
      ]),
    );
  }

  // 如实摘要：将打包哪些档、共几段、总体积；有缺段就说清（缺段在包内 清单.txt 逐条列）。
  String _summary(String? tier, ({bool hasDraft, bool hasFinal, int draftCount, int finalCount}) a) {
    if (tier == null) return '';
    final s = packSummary(widget.segments, tier);
    final size = s.bytes > 0 ? '约 ${fmtBytes(s.bytes)}' : '大小未知';
    final parts = <String>[
      if (tier == 'auto') '全部已出 ${s.files} 段（正片优先，只有草稿的段含草稿）',
      if (tier == 'final') '正片档 ${a.finalCount} 段',
      if (tier == 'draft') '草稿档 ${a.draftCount} 段',
      if (tier == 'both') '正片档 ${a.finalCount} 段 + 草稿档 ${a.draftCount} 段',
      size,
    ];
    final missing = s.missing.isEmpty ? '' : '；第 ${s.missing.join('、')} 段未出片（包内 清单.txt 如实列出）';
    return '将打包：${parts.join(' · ')}$missing';
  }
}
