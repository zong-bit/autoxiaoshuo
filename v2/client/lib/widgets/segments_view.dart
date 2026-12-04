// 进度 + 媒体视图（**以「段」为单位组织**，场景只作段的属性显示）：
//   顶部＝常驻可拖拽的「预览面板」（preview_panel.dart，唯一点播器）；紧下＝「打包下载」条；再下＝段列表。
// 点任意一段 → 顶部预览面板切换到该段（默认正片档），**不再弹独立预览窗**。
// 空/异常如实显示：没选任务、未分段、没有成片、图片加载失败，都给出明确文案。
import 'package:flutter/material.dart';

import '../api.dart';
import '../download.dart';
import '../handling_mapper.dart';
import '../log_mapper.dart';
import '../models.dart';
import '../names.dart';
import '../platform/pick_files.dart';
import 'common.dart';
import 'image_lightbox.dart';
import 'job_actions.dart';
import 'packaging_bar.dart';
import 'preview_panel.dart';

class SegmentsView extends StatefulWidget {
  const SegmentsView({
    super.key,
    required this.job,
    required this.api,
    required this.dir,
    required this.loading,
    required this.error,
    required this.onCancel,
    required this.onChanged,
    this.onRerun,
  });

  final Job? job;
  final Api api;
  final String dir; // 服务端数据目录（预览面板「本机文件」源用；空＝不给该选项）
  final bool loading;
  final String error;
  final VoidCallback onCancel;
  // 续跑 / 对话 / 改起始时间之后 → 让外层重拉（保持一份数据源）。
  final Future<void> Function() onChanged;
  // 「用同一套再跑一次」：由外层统一实现（与任务列表同一个入口）；为空则不显示。
  final Future<void> Function(Job)? onRerun;

  @override
  State<SegmentsView> createState() => _SegmentsViewState();
}

class _SegmentsViewState extends State<SegmentsView> {
  num? _selectedIndex; // 顶部预览面板当前＝哪一段（按段号选，刷新后保持）
  // 本任务用到的「用户角色表」（只读）：present/chars/source/text。null＝还在读；读了失败记 _castError。
  JobCastSheet? _cast;
  String _castError = '';

  @override
  void initState() {
    super.initState();
    _syncSelection();
    _loadCast();
  }

  @override
  void didUpdateWidget(SegmentsView old) {
    super.didUpdateWidget(old);
    if (old.job?.id != widget.job?.id) {
      _selectedIndex = null;
      _cast = null;
      _castError = '';
      _loadCast();
    }
    _syncSelection();
  }

  // 读本任务的角色表（只读接口）。失败**如实显示**，不假装"没有"（两者含义不同）。
  Future<void> _loadCast() async {
    final id = widget.job?.id ?? '';
    if (id.isEmpty) return;
    try {
      final res = await widget.api.jobCastSheet(id);
      if (!mounted) return;
      setState(() { _cast = res; _castError = ''; });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _castError = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _castError = '$e');
    }
  }

  // 来源人话（只做结构，不解读）：preset:<id> → 从哪个任务集带出；payload → 新建时直接给；空 → 未记录。
  String _castSourceLabel(String source) {
    if (source.startsWith('preset:')) return '来自任务集 ${source.substring('preset:'.length)}';
    if (source == 'payload') return '新建任务时直接提供';
    return '来源未记录';
  }

  // 选中段号保持有效：任务换了/段没了 → 回退到第一段。
  void _syncSelection() {
    final segs = widget.job?.segments ?? const [];
    if (segs.isEmpty) { _selectedIndex = null; return; }
    if (_selectedIndex == null || !segs.any((s) => s.index == _selectedIndex)) {
      _selectedIndex = segs.first.index;
    }
  }

  Segment? get _selected {
    final segs = widget.job?.segments ?? const [];
    final i = _selectedIndex;
    if (i == null) return null;
    final found = segs.where((s) => s.index == i).toList();
    return found.isEmpty ? null : found.first;
  }

  void _select(Segment seg) => setState(() => _selectedIndex = seg.index);

  @override
  Widget build(BuildContext context) {
    if (widget.error.isNotEmpty) {
      return EmptyNotice(widget.error, icon: Icons.cloud_off, color: Theme.of(context).colorScheme.error);
    }
    final job = widget.job;
    if (job == null) {
      return const EmptyNotice('请选择一个任务', detail: '从左侧任务列表点一个任务查看它的分段与产物', icon: Icons.list_alt);
    }
    final hasSegments = job.segmented && job.segments.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (hasSegments) ...[
          PreviewPanel(
            api: widget.api,
            jobId: job.id,
            dir: widget.dir,
            segments: job.segments,
            segment: _selected,
            onSelect: (i) => setState(() => _selectedIndex = i),
          ),
          PackagingBar(api: widget.api, jobId: job.id, segments: job.segments),
        ],
        const Divider(height: 1),
        _header(context, job),
        _statusBar(context, job),
        const Divider(height: 1),
        Expanded(child: _body(context, job)),
      ],
    );
  }

  // 任务视图顶部状态条（只读汇总 + 三个动作）：
  //   · 停止原因（服务端从 log 事件如实推；没在跑且有结论时显示）
  //   · 正文起始时间（用户指定 / 未指定）＋「修改」
  //   · 待处置事项（升级事件，只读，点数看明细）
  //   · 「继续任务」（续跑）/「对话」（打开聊天窗，下达人工指令）
  Widget _statusBar(BuildContext context, Job job) {
    final scheme = Theme.of(context).colorScheme;
    final stop = job.stopReason;
    final showStop = !job.running && !job.preparing && stop != null && stop.label.isNotEmpty;
    final startTime = job.storyStartTimeSpecified ? job.storyStartTime : '未指定';
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (showStop)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
              decoration: BoxDecoration(
                color: stop.stopped ? scheme.errorContainer.withValues(alpha: 0.5) : scheme.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(6),
              ),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('停止原因：${stop.label}${stop.at.isEmpty ? '' : '（${formatStamp(stop.at)}）'}',
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: stop.stopped ? scheme.error : scheme.onSurface)),
                if (stop.reason.isNotEmpty)
                  Text(stop.reason, style: TextStyle(fontSize: 11, color: scheme.outline), maxLines: 4, overflow: TextOverflow.ellipsis),
              ]),
            ),
          ),
        Wrap(spacing: 8, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
          _pill(scheme, '正文起始时间：$startTime${job.storyStartTimeSpecified ? '（用户指定）' : '（不会默认昼夜）'}'),
          _castPill(scheme),
          if (job.preparing)
            _pill(scheme, '后台准备链运行中（总控停顿等它，跑完会自动续）', emphasis: true),
          if (job.attention.isNotEmpty)
            InkWell(
              onTap: () => _showAttention(context, job),
              child: _pill(scheme, '待处置事项 ${job.attention.length} 条（点此查看）', emphasis: true),
            ),
          if (job.handling.isNotEmpty)
            InkWell(
              onTap: () => _showHandling(context, job),
              child: _pill(scheme, '处理链 ${job.handling.length} 条（点此查看）', emphasis: true),
            ),
          if (job.pendingDirectiveCount > 0) _pill(scheme, '待带上的人工指令 ${job.pendingDirectiveCount} 条', emphasis: true),
          if (!job.running)
            FilledButton.tonalIcon(
              onPressed: () async { if (await resumeJobFlow(context, widget.api, job)) await widget.onChanged(); },
              icon: const Icon(Icons.play_arrow, size: 17),
              label: const Text('继续任务', style: TextStyle(fontSize: 12)),
            ),
          OutlinedButton.icon(
            onPressed: () async { if (await interveneFlow(context, widget.api, job)) await widget.onChanged(); },
            icon: const Icon(Icons.tune, size: 17),
            label: Text('对话${job.pendingDirectiveCount > 0 ? '（${job.pendingDirectiveCount}）' : ''}', style: const TextStyle(fontSize: 12)),
          ),
          OutlinedButton.icon(
            onPressed: () async { if (await uploadJobRefsFlow(context, widget.api, job)) await widget.onChanged(); },
            icon: const Icon(Icons.add_photo_alternate_outlined, size: 17),
            label: const Text('补参考图', style: TextStyle(fontSize: 12)),
          ),
          TextButton.icon(
            onPressed: () async { if (await editStartTimeFlow(context, widget.api, job)) await widget.onChanged(); },
            icon: const Icon(Icons.schedule, size: 16),
            label: const Text('修改起始时间', style: TextStyle(fontSize: 12)),
          ),
          if (widget.onRerun != null)
            OutlinedButton.icon(
              onPressed: () => widget.onRerun!(job),
              icon: const Icon(Icons.replay, size: 16),
              label: const Text('用同一套再跑一次', style: TextStyle(fontSize: 12)),
            ),
        ]),
      ]),
    );
  }

  Widget _pill(ColorScheme scheme, String text, {bool emphasis = false}) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: emphasis ? scheme.primaryContainer : scheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(8),
        ),
        child: Text(text, style: TextStyle(fontSize: 11.5, color: emphasis ? scheme.onPrimaryContainer : scheme.outline)),
      );

  // 「角色表」一栏（用户 2026-10-08：任务里必须能看见用了哪份、多少字、来自哪里，点开看全文）。
  // 如实四态：读取中 / 读不到（带原因）/ 未提供 / 有（来源+字数，可点开）。来源格式见后端 GET /api/jobs/<id>/castSheet。
  Widget _castPill(ColorScheme scheme) {
    if (_castError.isNotEmpty) return _pill(scheme, '角色表：读不到（$_castError）');
    final c = _cast;
    if (c == null) return _pill(scheme, '角色表：读取中…');
    if (!c.present) return _pill(scheme, '角色表：未提供');
    return InkWell(
      onTap: () => _showCast(context, c),
      child: _pill(scheme, '角色表：${_castSourceLabel(c.source)}，${c.chars} 字（点此看全文）', emphasis: true),
    );
  }

  // 角色表全文弹窗（**只读、原样**：程序改一字都算错）。
  void _showCast(BuildContext context, JobCastSheet c) {
    showDialog<void>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('用户角色表（只读，原样）'),
        content: SizedBox(
          width: 680,
          height: 480,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('来源：${_castSourceLabel(c.source)}（${c.source.isEmpty ? "无" : c.source}）· ${c.chars} 字。'
                '这是作者手写的整体文本，表里每行一个角色；**权威**：性别/年龄段/声线以它为准。',
                style: TextStyle(fontSize: 11.5, color: Theme.of(dialogContext).colorScheme.outline, height: 1.5)),
            const SizedBox(height: 8),
            Expanded(
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: Theme.of(dialogContext).colorScheme.surfaceContainerHighest.withValues(alpha: 0.4),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: SingleChildScrollView(
                  child: SelectableText(c.text.isEmpty ? '（空）' : c.text,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.5)),
                ),
              ),
            ),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(dialogContext), child: const Text('关闭'))],
      ),
    );
  }

  void _showAttention(BuildContext context, Job job) {
    showDialog<void>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('待处置事项（${job.attention.length} 条，只读）'),
        content: SizedBox(
          width: 620,
          child: ListView(shrinkWrap: true, children: [
            for (final a in job.attention)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${attentionKindLabel(a.kind)}${a.segment == null ? '' : ' · 第 ${a.segment} 段'} · ${formatStamp(a.at)}',
                      style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600)),
                  Text(a.text, style: const TextStyle(fontSize: 12, height: 1.4)),
                ]),
              ),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(dialogContext), child: const Text('关闭'))],
      ),
    );
  }

  // 「处理链」弹窗（只读）：质检判了什么 → 之后有没有重出（人话由 handling_mapper 唯一一份给）。
  void _showHandling(BuildContext context, Job job) {
    showDialog<void>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('处理链（${job.handling.length} 条，只读）'),
        content: SizedBox(
          width: 680,
          child: ListView(shrinkWrap: true, children: [
            for (final h in job.handling)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  // 只显示中文名；原始 id 放进 tooltip（默认界面不出现英文，需要对照时悬停/展开原文）。
                  Tooltip(
                    message: h.agent.trim().isEmpty ? '' : '原始 id：${h.agent.trim()}',
                    child: Text.rich(
                      TextSpan(children: [
                        TextSpan(text: agentName(h.agent)),
                        TextSpan(text: ' · ${formatStamp(h.verdictAt)}'),
                      ]),
                      style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600),
                    ),
                  ),
                  Text(handlingPhrase(h), style: const TextStyle(fontSize: 12.5, height: 1.4)),
                  if (h.summary.isNotEmpty)
                    Text(h.summary, style: TextStyle(fontSize: 11, color: Theme.of(dialogContext).colorScheme.outline)),
                  for (final e in h.escalations)
                    Text('· ${e.text}', style: TextStyle(fontSize: 11, color: Theme.of(dialogContext).colorScheme.outline)),
                ]),
              ),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(dialogContext), child: const Text('关闭'))],
      ),
    );
  }

  // 未分段/无分段/正常，都渲染在同一个头部之下（这样"取消任务"按钮在总控刚跑起来、还没分段时也在）。
  Widget _body(BuildContext context, Job job) {
    if (!job.segmented) {
      return EmptyNotice(
        job.running ? '总控正在跑…' : '该任务尚未分段',
        detail: job.running ? '还没有 segments.json：${job.segmentError}（进度看右侧会话与日志）' : job.segmentError,
        icon: job.running ? Icons.play_circle_outline : Icons.hourglass_empty,
      );
    }
    if (job.segments.isEmpty) {
      return const EmptyNotice('该任务没有分段', detail: 'segments.json 里 segments 为空');
    }
    return ListView.builder(
      padding: const EdgeInsets.all(10),
      itemCount: job.segments.length,
      itemBuilder: (context, i) => _segmentCard(context, job, job.segments[i], i == 0),
    );
  }

  Widget _header(BuildContext context, Job job) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Flexible(child: Text(job.id, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16), overflow: TextOverflow.ellipsis)),
              if (job.running) ...[
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(color: scheme.primaryContainer, borderRadius: BorderRadius.circular(8)),
                  child: Row(mainAxisSize: MainAxisSize.min, children: [
                    StatusDot(color: scheme.primary, size: 7),
                    const SizedBox(width: 5),
                    Text('总控运行中', style: TextStyle(fontSize: 11, color: scheme.onPrimaryContainer)),
                  ]),
                ),
              ],
            ]),
            const SizedBox(height: 2),
            Text('${job.segments.length} 段 · ${job.videoCount} 段已出片 · ${job.sessionCount} 个智能体会话',
                style: TextStyle(fontSize: 12, color: scheme.outline)),
          ]),
        ),
        const SizedBox(width: 8),
        // 暂停 / 继续（用户 2026-10-12）：暂停＝**停在边界等你说**（可讨论、可继续），**不中断**在跑的图/片。
        if (job.running)
          OutlinedButton.icon(
            onPressed: () => _pauseJob(job),
            icon: const Icon(Icons.pause_circle_outline, size: 18),
            label: const Text('暂停'),
          ),
        if (!job.running && job.stopReason?.code == 'awaiting-pause')
          FilledButton.icon(
            onPressed: () => _resumeJob(job),
            icon: const Icon(Icons.play_circle_outline, size: 18),
            label: const Text('继续'),
          ),
        const SizedBox(width: 8),
        OutlinedButton.icon(
          onPressed: widget.onCancel,
          icon: const Icon(Icons.stop_circle_outlined, size: 18),
          label: const Text('取消任务'),
        ),
      ]),
    );
  }

  // 暂停（用户按）：服务端置暂停标记，总控在**当前轮结束的边界**停下。
  Future<void> _pauseJob(Job job) async {
    try {
      final res = await widget.api.pauseJob(job.id);
      final note = (res['note'] ?? '').toString();
      if (mounted && note.isNotEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(note)));
      }
      await widget.onChanged();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('暂停失败：$e')));
    }
  }

  // 继续（清暂停 + 接着推进）。
  Future<void> _resumeJob(Job job) async {
    try {
      final res = await widget.api.resumeJob(job.id);
      final note = (res['note'] ?? '').toString();
      if (mounted && note.isNotEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(note)));
      }
      await widget.onChanged();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('继续失败：$e')));
    }
  }

  Widget _segmentCard(BuildContext context, Job job, Segment seg, bool expanded) {
    final scheme = Theme.of(context).colorScheme;
    final secs = seg.estSeconds == null ? '' : ' · ${seg.estSeconds}s';
    final selected = seg.index == _selectedIndex;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 5),
      clipBehavior: Clip.antiAlias,
      color: selected ? scheme.primaryContainer.withValues(alpha: 0.22) : null,
      child: ExpansionTile(
        initiallyExpanded: expanded,
        onExpansionChanged: (open) { if (open) _select(seg); },
        tilePadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
        title: Row(children: [
          Text('第 ${seg.label} 段', style: const TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(width: 10),
          Expanded(child: Text('场景：${seg.scene}$secs', style: const TextStyle(fontSize: 12.5), overflow: TextOverflow.ellipsis)),
        ]),
        subtitle: Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              StepChips(stage: seg.stage),
              const SizedBox(width: 10),
              Flexible(
                child: Tooltip(
                  message: seg.phaseReasons.isEmpty ? seg.stageLabel : seg.phaseReasons.join('\n'),
                  child: Text(
                    seg.phaseLabel.isNotEmpty ? seg.phaseLabel : seg.stageLabel,
                    style: TextStyle(fontSize: 11, color: seg.phase == 'review' ? scheme.error : scheme.primary),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ),
              const Spacer(),
              FilledButton.tonalIcon(
                onPressed: () => _select(seg),
                icon: const Icon(Icons.play_circle_outline, size: 16),
                label: const Text('在上方预览', style: TextStyle(fontSize: 11)),
              ),
            ]),
            const SizedBox(height: 5),
            Wrap(spacing: 6, runSpacing: 4, children: [
              if (seg.draftTier != null) _tierBadge(seg, 'draft', scheme),
              if (seg.finalTier != null) _tierBadge(seg, 'final', scheme),
            ]),
            if (seg.phase == 'review' && seg.phaseReasons.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text('待复核原因：${seg.phaseReasons.join("；")}', style: TextStyle(fontSize: 11, color: scheme.error)),
              ),
            ..._handlingLines(job, seg, scheme),
          ]),
        ),
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 0, 14, 14),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              _tiersSection(context, seg, scheme),
              const SizedBox(height: 10),
              _imagesSection(context, job, seg, scheme),
              const SizedBox(height: 12),
              _videoSection(context, job, seg, scheme),
            ]),
          ),
        ],
      ),
    );
  }

  // 段列表里一眼可见的两档状态（不展开也能看到哪档出了、哪档没有）。
  Widget _tierBadge(Segment seg, String tier, ColorScheme scheme) {
    final eff = effectiveTier(seg, tier);
    final name = tier == 'draft' ? '草稿档' : '正片档';
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: eff.exists ? scheme.primaryContainer : scheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text('$name ${eff.exists ? '已出' : '未产出'}', style: TextStyle(fontSize: 11, color: eff.exists ? scheme.onPrimaryContainer : scheme.outline)),
    );
  }

  // 该段旁如实显示处理链（质检判了什么 → 之后有没有重出）。没有则空（不留空话、不假装完成）。
  List<Widget> _handlingLines(Job job, Segment seg, ColorScheme scheme) {
    final mine = job.handling.where((h) => h.segment == seg.index).toList();
    if (mine.isEmpty) return const [];
    return [
      const SizedBox(height: 5),
      for (final h in mine)
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Row(children: [
            Icon(h.reout.done ? Icons.autorenew : Icons.report_gmailerrorred_outlined, size: 14,
                color: h.reout.done ? scheme.primary : scheme.error),
            const SizedBox(width: 6),
            Expanded(child: Text(handlingPhrase(h), style: TextStyle(fontSize: 11.5, color: scheme.onSurface), overflow: TextOverflow.ellipsis)),
          ]),
        ),
    ];
  }

  Widget _imagesSection(BuildContext context, Job job, Segment seg, ColorScheme scheme) {
    // 有文件（能真看图）的参考图＝大图查看的左右切换列表；file 为空的照旧如实说"还没有参考图"。
    final withFile = seg.images.where((i) => i.file.isNotEmpty).toList();
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('参考图（该段 refs.json 引用）', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: scheme.outline)),
      const SizedBox(height: 6),
      if (seg.images.isEmpty)
        Text('该段没有引用任何参考图（refs.json 缺失或为空）', style: TextStyle(fontSize: 12, color: scheme.outline))
      else
        Wrap(spacing: 10, runSpacing: 10, children: seg.images.map((img) => _imageTile(context, job, img, scheme, withFile)).toList()),
      const SizedBox(height: 8),
      // 每段都能补一张自己的参考图（例如尾帧/构图锁定），只追加结构，不改提示词。
      OutlinedButton.icon(
        onPressed: () => _addSegmentRef(job, seg),
        icon: const Icon(Icons.add_photo_alternate_outlined, size: 16),
        label: const Text('添加本段参考图', style: TextStyle(fontSize: 11.5)),
      ),
    ]);
  }

  // 给某段追加参考图：选一张本地图 → 上传（type:"file"）→ 追加进该段 refs.json。
  // 如实提示：提示词里的 <Picture N> 由 agent 重写后才会真正用上这张图。
  Future<void> _addSegmentRef(Job job, Segment seg) async {
    final picks = await pickLocalFiles(multiple: false);
    if (picks.isEmpty || !mounted) return;
    final file = picks.first;
    final nameCtrl = TextEditingController(text: '用户补充图');
    final usageCtrl = TextEditingController(text: '尾帧/构图锁定等辅助参考');
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('第 ${seg.label} 段 · 添加参考图'),
        content: SizedBox(
          width: 480,
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            TextField(
              controller: nameCtrl,
              decoration: const InputDecoration(labelText: '名称（显示用）', border: OutlineInputBorder(), isDense: true),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: usageCtrl,
              decoration: const InputDecoration(labelText: '用途（显示用）', border: OutlineInputBorder(), isDense: true),
            ),
            const SizedBox(height: 10),
            Text('文件：${file.name}', style: TextStyle(fontSize: 12, color: Theme.of(ctx).colorScheme.outline)),
            const SizedBox(height: 6),
            Text('只追加到该段 refs.json；提示词里的 <Picture N> 需由 agent 重写后才会用上这张图。',
                style: TextStyle(fontSize: 11.5, color: Theme.of(ctx).colorScheme.outline)),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('上传')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      final res = await widget.api.uploadSegmentRef(job.id, seg.index, file,
          name: nameCtrl.text.trim(), usage: usageCtrl.text.trim());
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text((res['note'] ?? '已追加本段参考图').toString())));
      await widget.onChanged();
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('上传失败：${e.message}')));
    }
  }

  void _openRefLightbox(Job job, List<RefImage> withFile, RefImage img) {
    showImageLightbox(
      context,
      images: [
        for (final r in withFile)
          LightboxImage(
            url: widget.api.mediaUrl(job.id, r.file, bytes: r.bytes),
            name: r.name,
            fileName: r.file.split('/').last,
            type: r.type,
          ),
      ],
      initialIndex: withFile.indexOf(img),
    );
  }

  Widget _imageTile(BuildContext context, Job job, RefImage img, ColorScheme scheme, List<RefImage> withFile) {
    // 两类**必须分开**显示（铁律：没有图 ≠ 加载失败）：
    //   · file 为空 ＝ 服务端按 name 回表也没解析到图（该条目还没出图）→ 说「该条目还没有参考图」，不请求、不叫"失败"；
    //   · file 非空 ＝ 给了真实路径 → 走 NetworkImageBox，真请求失败时由它显示「图片加载失败 + URL + 原因」。
    // 注：段视图的数据源是 /api/jobs（服务端 state.segmentStatus **按 name 回表解析**），不是 refs.json 的 file 快照。
    final hasFile = img.file.isNotEmpty;
    return SizedBox(
      width: 150,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        GestureDetector(
          onTap: hasFile ? () => _openRefLightbox(job, withFile, img) : null,
          child: ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: SizedBox(
            width: 150,
            height: 150,
            child: hasFile
                ? NetworkImageBox(widget.api.mediaUrl(job.id, img.file, bytes: img.bytes))
                : Container(
                    color: scheme.surfaceContainerHighest,
                    alignment: Alignment.center,
                    padding: const EdgeInsets.all(6),
                    child: Text('该条目还没有参考图', textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: scheme.outline)),
                  ),
          ),
        ),
        ),
        const SizedBox(height: 4),
        Text('${img.name}（${refTypeName(img.type)}）', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis),
        Text(img.isUser ? '来源：用户提供' : '来源：智能体生成',
            style: TextStyle(fontSize: 10, color: img.isUser ? scheme.primary : scheme.outline, fontWeight: img.isUser ? FontWeight.w600 : FontWeight.normal),
            overflow: TextOverflow.ellipsis),
        Text(hasFile ? img.file : (img.imageId.isEmpty ? '无 imageId' : img.imageId),
            style: TextStyle(fontSize: 10, color: scheme.outline), overflow: TextOverflow.ellipsis),
      ]),
    );
  }

  String _fmtBytes(int b) {
    if (b <= 0) return '';
    if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
    return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
  }

  // 出片两档：各自独立的产物与状态（哪档出了、哪档没有）+ 该档倍率/步数 + 对应模板节点号 + 文件大小。
  Widget _tiersSection(BuildContext context, Segment seg, ColorScheme scheme) {
    final draft = seg.draftTier;
    final finalTier = seg.finalTier;
    if (draft == null && finalTier == null) return const SizedBox.shrink();
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('出片两档（各自独立、产物分开）', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: scheme.outline)),
      const SizedBox(height: 6),
      if (draft != null) _tierRow(context, draft, '草稿档', scheme),
      if (finalTier != null) _tierRow(context, finalTier, '正片档（成片）', scheme),
      Padding(
        padding: const EdgeInsets.only(top: 3),
        child: Text('注：尺寸口径＝倍率(MP)；模板节点按「画幅 + MP」换算、取 32 的倍数，实际像素以节点为准（界面标「≈」）。成片像素由该档决定。',
            style: TextStyle(fontSize: 10, color: scheme.outline)),
      ),
    ]);
  }

  Widget _tierRow(BuildContext context, SegmentTier t, String label, ColorScheme scheme) {
    final isDraft = t.tier == 'draft';
    final exists = t.exists || (!isDraft && t.legacyFile.isNotEmpty);
    final statusText = exists ? (isDraft ? '草稿档已出' : '正片档已出') : (isDraft ? '草稿档未出' : '正片档未出');
    final mp = t.megapixels > 0 ? '${t.megapixels} MP' : (t.approxPixels.isEmpty ? '倍率未知' : t.approxPixels);
    final px = t.approxPixels.isEmpty ? '' : ' ≈${t.approxPixels}';
    final size = _fmtBytes(t.bytes > 0 ? t.bytes : t.legacyBytes);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(children: [
        SizedBox(width: 96, child: Text(label, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600))),
        Expanded(
          child: Text(
            '$mp$px · ${t.steps} 步 · 节点 ${t.resolutionNode}(倍率)/${t.stepsNode}(步数)${size.isEmpty ? '' : ' · $size'}',
            style: TextStyle(fontSize: 11, color: scheme.outline), overflow: TextOverflow.ellipsis,
          ),
        ),
        const SizedBox(width: 8),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(color: exists ? scheme.primaryContainer : scheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(8)),
          child: Text(statusText, style: TextStyle(fontSize: 11, color: exists ? scheme.onPrimaryContainer : scheme.outline)),
        ),
      ]),
    );
  }

  // 单段下载＝**次要入口**（主入口是上方「打包下载」整任务包）：段条目里的小按钮，按档分开（哪档出过就下哪档）。
  // 整段重抽（用户 2026-12-04）：只重出这一段（草稿/正片各一个入口），其他段不动。
  Widget _videoSection(BuildContext context, Job job, Segment seg, ColorScheme scheme) {
    final draft = effectiveTier(seg, 'draft');
    final finalT = effectiveTier(seg, 'final');
    final hasAny = draft.exists || finalT.exists;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (!hasAny)
        Container(
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(color: scheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(6)),
          child: Row(children: [
            Icon(Icons.videocam_off_outlined, size: 18, color: scheme.outline),
            const SizedBox(width: 8),
            Text('本段暂无成片（草稿档/正片档都未产出）', style: TextStyle(fontSize: 12, color: scheme.outline)),
          ]),
        )
      else ...[
        Text('成片（主入口＝上方「打包下载」整任务包；此处为单段下载）', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: scheme.outline)),
        const SizedBox(height: 6),
        Wrap(spacing: 8, runSpacing: 4, children: [
          if (finalT.exists) _segDownloadButton(context, job, seg, 'final', '正片档'),
          if (draft.exists) _segDownloadButton(context, job, seg, 'draft', '草稿档'),
        ]),
      ],
      const SizedBox(height: 8),
      Row(children: [
        Text('整段重抽（只动这一段）：', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
        const SizedBox(width: 6),
        OutlinedButton.icon(
          onPressed: () => _rerollSegment(job, seg, 'draft'),
          icon: const Icon(Icons.refresh, size: 15),
          label: const Text('重出草稿档', style: TextStyle(fontSize: 11)),
        ),
        const SizedBox(width: 6),
        OutlinedButton.icon(
          onPressed: () => _rerollSegment(job, seg, 'final'),
          icon: const Icon(Icons.refresh, size: 15),
          label: const Text('重出正片档', style: TextStyle(fontSize: 11)),
        ),
      ]),
    ]);
  }

  // 整段重抽：先确认（要烧 GPU），再 POST /segments/<n>/reroll（后台跑，立即返回）。
  Future<void> _rerollSegment(Job job, Segment seg, String tier) async {
    final label = tier == 'draft' ? '草稿档' : '正片档';
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('重出第 ${seg.label} 段 · $label'),
        content: Text('只会重出这一段（其他段不动），完成后刷新产物集可见。确定开始吗？'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('开始重出')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      final res = await widget.api.rerollSegment(job.id, seg.index, tier: tier);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text((res['note'] ?? '已在后台重出本段').toString())));
      await widget.onChanged();
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('重出失败：${e.message}')));
    }
  }

  Widget _segDownloadButton(BuildContext context, Job job, Segment seg, String tier, String label) {
    return OutlinedButton.icon(
      onPressed: () async {
        final eff = effectiveTier(seg, tier);
        final ext = eff.file.contains('.') ? eff.file.substring(eff.file.lastIndexOf('.')) : '.mp4';
        final messenger = ScaffoldMessenger.of(context);
        messenger.showSnackBar(SnackBar(content: Text('开始下载第 ${seg.label} 段（$label）…')));
        try {
          final saved = await saveUrlToFile(url: widget.api.downloadUrl(job.id, seg.index, tier: tier), suggestedName: '${job.id}_seg${seg.label}_$tier$ext');
          messenger.showSnackBar(SnackBar(content: Text(saved == null ? '已取消' : '已保存到：$saved')));
        } catch (e) {
          messenger.showSnackBar(SnackBar(content: Text('下载失败：$e')));
        }
      },
      icon: const Icon(Icons.download_outlined, size: 15),
      label: Text('下载本段·$label', style: const TextStyle(fontSize: 11)),
    );
  }
}
