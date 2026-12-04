// 任务列表（左侧栏）：每个任务显示段数/成片数/会话数；未分段如实标"未分段"及其原因。
// 每条任务带**删除入口**（二次确认，避免误删）；删除由服务端**直接删除、不归档、不可恢复**（见 lib/server.js）。
import 'package:flutter/material.dart';

import '../models.dart';
import 'common.dart';

class JobsList extends StatelessWidget {
  const JobsList({
    super.key,
    required this.jobs,
    required this.selectedId,
    required this.loading,
    required this.error,
    required this.dir,
    required this.onSelect,
    required this.onRefresh,
    this.onDelete,
    this.onRerun,
  });

  final List<Job> jobs;
  final String? selectedId;
  final bool loading;
  final String error;
  final String dir;
  final ValueChanged<Job> onSelect;
  final VoidCallback onRefresh;
  // 删除某任务（二次确认后回调）；为空则不显示删除入口。
  final Future<void> Function(Job)? onDelete;
  // 「用同一套再跑一次」（用该任务原文＋图新建一个任务）；为空则不显示该入口。
  final Future<void> Function(Job)? onRerun;

  Future<void> _confirmDelete(BuildContext context, Job job) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('删除任务'),
        content: Text(
          '确定删除任务「${job.id}」吗？\n\n'
          '· **将直接删除，不可恢复**（不再归档、不保留备份）；\n'
          '· 正在跑的任务会被拒绝删除（需先取消）。',
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (ok == true && onDelete != null) await onDelete!(job);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 14, 8, 8),
          child: Row(children: [
            const Text('任务', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 15)),
            const Spacer(),
            if (loading) const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
            IconButton(icon: const Icon(Icons.refresh, size: 18), tooltip: '刷新', onPressed: onRefresh),
          ]),
        ),
        const Divider(height: 1),
        Expanded(child: _body(context, scheme)),
      ],
    );
  }

  Widget _body(BuildContext context, ColorScheme scheme) {
    if (error.isNotEmpty) {
      return EmptyNotice(error, icon: Icons.cloud_off, color: scheme.error);
    }
    if (jobs.isEmpty) {
      return EmptyNotice('没有任何任务', detail: dir.isEmpty ? '' : '数据目录：$dir');
    }
    return ListView.builder(
      itemCount: jobs.length,
      itemBuilder: (context, i) {
        final job = jobs[i];
        final selected = job.id == selectedId;
        final sub = job.segmented
            ? '${job.segments.length} 段 · ${job.videoCount} 成片 · ${job.sessionCount} 会话'
            : '未分段${job.segmentError.isNotEmpty ? '：${job.segmentError}' : ''}';
        final active = job.running || job.preparing;
        final activeLabel = job.running ? '运行中' : (job.preparing ? '准备中（后台准备链在跑）' : '');
        final subText = activeLabel.isNotEmpty ? '$activeLabel · $sub' : sub;
        return InkWell(
          onTap: () => onSelect(job),
          child: Container(
            color: selected ? scheme.primaryContainer.withValues(alpha: 0.5) : null,
            padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Padding(
                padding: const EdgeInsets.only(top: 3),
                child: StatusDot(color: active ? scheme.primary : (job.videoCount > 0 ? scheme.primary : (job.segmented ? scheme.tertiary : scheme.outlineVariant)), size: 8),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(job.id, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13), overflow: TextOverflow.ellipsis),
                  const SizedBox(height: 3),
                  Text(subText, style: TextStyle(fontSize: 11, color: active ? scheme.primary : scheme.outline), maxLines: 2, overflow: TextOverflow.ellipsis),
                ]),
              ),
              if (onRerun != null)
                IconButton(
                  icon: const Icon(Icons.replay, size: 17),
                  tooltip: '用同一套再跑一次（原文＋图新建任务，不复制本任务产物）',
                  onPressed: () => onRerun!(job),
                ),
              if (onDelete != null)
                IconButton(
                  icon: const Icon(Icons.delete_outline, size: 17),
                  tooltip: '删除任务（二次确认）',
                  onPressed: () => _confirmDelete(context, job),
                ),
            ]),
          ),
        );
      },
    );
  }
}
