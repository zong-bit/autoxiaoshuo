import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';

/// 历史任务管理：切换 / 打包下载 / 删除（对应 React 版 job-cleanup 区块）。
class JobHistoryDialog extends StatefulWidget {
  const JobHistoryDialog({super.key, required this.state, required this.onError});
  final AppState state;
  final void Function(String) onError;

  @override
  State<JobHistoryDialog> createState() => _JobHistoryDialogState();
}

class _JobHistoryDialogState extends State<JobHistoryDialog> {
  static const _runningStatus = {'queued', 'running', 'segmenting', 'generating'};
  final Set<String> _deleting = {};
  bool _loading = false;

  AppState get s => widget.state;

  Future<void> _reload() async {
    setState(() => _loading = true);
    try {
      s.jobs = await s.api.listJobs() as List<dynamic>;
      s.emit();
    } catch (e) {
      widget.onError('刷新任务列表失败：$e');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _open(String id) async {
    try {
      final job = await s.api.getJob(id) as Map<String, dynamic>;
      s.applyJob(job);
      s.subscribeToJob();
      s.emit();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      widget.onError('打开任务失败：$e');
    }
  }

  Future<void> _download(String id) async {
    try {
      await launchUrl(Uri.parse(s.api.downloadUrl(id)), mode: LaunchMode.externalApplication);
    } catch (e) {
      widget.onError('打开下载失败：$e');
    }
  }

  Future<void> _delete(Map job) async {
    final id = job['id'].toString();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: Theme.of(ctx).brightness == Brightness.dark
            ? const Color(0xFF16191D)
            : Colors.white,
        title: const Text('删除历史任务？', style: TextStyle(fontSize: 15)),
        content: Text(
          '将删除任务 $id 的全部视频、尾帧、提示词记录与导出副本，不可恢复。',
          style: const TextStyle(fontSize: 13),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('删除', style: TextStyle(color: Colors.redAccent)),
          ),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _deleting.add(id));
    try {
      await s.api.deleteJob(id);
      if (s.jobId == id) {
        s.unsubscribeFromJob();
        s.job = null;
        s.jobId = null;
        s.segments = [];
        s.generating = false;
      }
      s.jobs = s.jobs.where((j) => (j as Map)['id'] != id).toList();
      s.emit();
    } catch (e) {
      widget.onError('删除失败：$e');
    } finally {
      if (mounted) setState(() => _deleting.remove(id));
    }
  }

  String _fmtDate(String? iso) {
    final dt = DateTime.tryParse(iso ?? '')?.toLocal();
    if (dt == null) return '';
    return '${dt.month}/${dt.day} ${dt.hour.toString().padLeft(2, '0')}:${dt.minute.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final jobs = s.jobs.cast<Map>();
    return AlertDialog(
      backgroundColor: Theme.of(context).brightness == Brightness.dark
          ? const Color(0xFF16191D)
          : Colors.white,
      insetPadding: const EdgeInsets.all(40),
      titlePadding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
      title: Row(
        children: [
          Icon(Icons.history, size: 18, color: t.teal),
          const SizedBox(width: 6),
          Text('历史任务（${jobs.length}）', style: const TextStyle(fontSize: 15)),
          const Spacer(),
          IconButton(
            tooltip: '刷新列表',
            onPressed: _loading ? null : _reload,
            icon: Icon(_loading ? Icons.refresh : Icons.refresh, size: 18, color: t.muted),
          ),
        ],
      ),
      content: SizedBox(
        width: 560,
        child: jobs.isEmpty
            ? Center(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text('暂无任务', style: Txt.small.copyWith(color: t.muted)),
                ),
              )
            : ListView.separated(
                shrinkWrap: true,
                itemCount: jobs.length,
                separatorBuilder: (_, _) => Divider(height: 1, color: t.line),
                itemBuilder: (context, i) {
                  final job = jobs[i];
                  final id = job['id'].toString();
                  final status = job['status'].toString();
                  final running = _runningStatus.contains(status);
                  final current = id == s.jobId;
                  final results = (job['results'] as List?)?.length ?? 0;
                  final segs = (job['segments'] as List?)?.length ?? 0;
                  final deleting = _deleting.contains(id);
                  return Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    child: Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '$id${current ? '（当前）' : ''}',
                                style: Txt.small.copyWith(
                                  color: t.ink,
                                  fontWeight: FontWeight.w600,
                                ),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              Text(
                                '${_fmtDate(job['createdAt'] as String?)} · $results/$segs 段 · $status',
                                style: Txt.tiny.copyWith(color: t.muted),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: 8),
                        MiniButton(
                          label: '打开',
                          icon: Icons.open_in_new,
                          onTap: running && !current ? null : () => _open(id),
                        ),
                        const SizedBox(width: 6),
                        MiniButton(
                          label: '下载($results)',
                          icon: Icons.download_outlined,
                          onTap: results == 0 ? null : () => _download(id),
                        ),
                        const SizedBox(width: 6),
                        IconButton(
                          tooltip: running ? '任务运行中，请先停止' : '删除该任务全部产物（不可恢复）',
                          onPressed: (running || deleting || !s.isOperator)
                              ? null
                              : () => _delete(job),
                          icon: Icon(
                            deleting ? Icons.hourglass_top : Icons.delete_outline,
                            size: 18,
                            color: Colors.redAccent,
                          ),
                          visualDensity: VisualDensity.compact,
                        ),
                      ],
                    ),
                  );
                },
              ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
      ],
    );
  }
}
