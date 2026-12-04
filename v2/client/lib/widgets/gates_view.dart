// 「待确认」卡片视图（分步确认闸门，用户 2026-10-10）：
// 总控推进到「要人确认的工序」（成片 / 场景图 / 分镜图 …）就停下等人；这里让人一张张做决定：
//   通过 / 让模型改（带批注）/ 驳回（换做法）；另有「我知道了（静音本次）」停止闹钟提醒。
// 服务端据此继续跑（见 lib/gates.js 与 server.js 的 /gates 接口）。程序只做结构，不替人判断。
import 'package:flutter/material.dart';

import '../alarm.dart';
import '../api.dart';
import '../models.dart';
import '../names.dart' show gateScopeLabel;
import 'common.dart' show NetworkImageBox;
import 'canvas_media.dart' show showCanvasVideoDialog;
import 'image_lightbox.dart' show LightboxImage, showImageLightbox;

Future<void> showGatesDialog(BuildContext context, {required Api api, required Job job, required Future<void> Function() onChanged}) {
  return showDialog<void>(context: context, builder: (_) => _GatesDialog(api: api, job: job, onChanged: onChanged));
}

class _GatesDialog extends StatefulWidget {
  const _GatesDialog({required this.api, required this.job, required this.onChanged});
  final Api api;
  final Job job;
  final Future<void> Function() onChanged;
  @override
  State<_GatesDialog> createState() => _GatesDialogState();
}

class _GatesDialogState extends State<_GatesDialog> {
  List<JobGate> _gates = const [];
  bool _loading = true;
  String _error = '';
  String _busyId = '';

  @override
  void initState() {
    super.initState();
    _reload();
  }

  Future<void> _reload() async {
    setState(() => _loading = true);
    try {
      final res = await widget.api.gates(widget.job.id);
      if (!mounted) return;
      setState(() {
        _gates = res.items;
        _loading = false;
        _error = '';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    }
  }

  List<String> get _pendingIds => _gates.where((g) => g.pending).map((g) => g.gateId).toList();

  Future<void> _decide(JobGate gate, String decision, {String note = ''}) async {
    setState(() => _busyId = gate.gateId);
    try {
      await widget.api.decideGate(widget.job.id, gate.gateId, decision: decision, note: note);
      if (mounted) {
        // 每张卡点完都给一句明确回执：否则连续确认时界面只闪一下，人分不清"点了没生效"还是"已经记上了"。
        final label = decision == 'approve' ? '已通过' : decision == 'revise' ? '已要求改' : '已驳回';
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text('$label「${gateScopeLabel(gate.scope)}」'),
          duration: const Duration(seconds: 2),
        ));
      }
      await _reload();
      await widget.onChanged();
    } on ApiException catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('决定没提交成功：${e.message}')));
      }
    } catch (e) {
      // 兜底：**任何**失败都要说出来（不再"点了没反应"）——实测事故：路由 405 时点了像没点。
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('决定没提交成功：$e')));
      }
    } finally {
      if (mounted) setState(() => _busyId = '');
    }
  }

  @override
  Widget build(BuildContext context) {
    final pending = _gates.where((g) => g.pending).toList();
    final history = _gates.where((g) => !g.pending).toList();
    return AlertDialog(
      title: Row(children: [
        const Icon(Icons.pause_circle_outline, size: 20),
        const SizedBox(width: 8),
        Expanded(child: Text('待确认（${pending.length}）—— ${widget.job.id}')),
      ]),
      content: SizedBox(
        width: 620,
        child: _loading
            ? const Padding(padding: EdgeInsets.all(24), child: Center(child: CircularProgressIndicator()))
            : _error.isNotEmpty
                ? Text('读待确认卡失败：$_error', style: TextStyle(color: Theme.of(context).colorScheme.error))
                : SingleChildScrollView(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      if (pending.isEmpty)
                        const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Text('当前没有待确认的工序。'))
                      else
                        for (final g in pending) _pendingCard(context, g),
                      if (history.isNotEmpty) ...[
                        const Divider(height: 24),
                        const Text('已处置', style: TextStyle(fontSize: 12, color: Colors.grey)),
                        const SizedBox(height: 6),
                        for (final g in history)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: Text(
                              '· ${g.stepLabel}「${gateScopeLabel(g.scope)}」 — ${_statusLabel(g.status)}${g.note.isEmpty ? '' : '（批注：${g.note}）'}',
                              style: const TextStyle(fontSize: 12, color: Colors.grey),
                            ),
                          ),
                      ],
                    ]),
                  ),
      ),
      actions: [
        if (pending.isNotEmpty)
          TextButton.icon(
            onPressed: () async {
              await AlarmService.instance.acknowledgeAll(_pendingIds);
              if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已静音本次提醒（未处理的仍可在这里确认）')));
            },
            icon: const Icon(Icons.volume_off, size: 18),
            label: const Text('我知道了（静音本次）'),
          ),
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
      ],
    );
  }

  static String _statusLabel(String s) {
    switch (s) {
      case 'approved':
        return '已通过';
      case 'revise':
        return '已要求改';
      case 'rejected':
        return '已驳回';
      default:
        return s;
    }
  }

  Widget _pendingCard(BuildContext context, JobGate g) {
    return _GateCard(
      // 必须按 gateId 给 key：确认掉一张后列表会变短，没有 key 时输入框/状态会按位置错位到下一张卡上。
      key: ValueKey(g.gateId),
      gate: g,
      api: widget.api,
      jobId: widget.job.id,
      busy: _busyId == g.gateId,
      onDecide: (decision, note) => _decide(g, decision, note: note),
    );
  }
}

/// 一张待确认卡：**输入框就写在卡片上**（用户 2026-10-10：「我怎么点，只能点确认么」）——
/// 不再用"点按钮 → 弹框 → 再提交"的三步；写了意见直接点「让模型改」或「驳回」即可。
/// 三个动作**语义不同**（与 lib/gates.js 口径一致）：
///   通过＝这份产物我认，继续下一步；让模型改＝做法认可、细节不对 → 就地重做；驳回＝做法不认可 → 不自动重做，等你说新方向。
class _GateCard extends StatefulWidget {
  const _GateCard({super.key, required this.gate, required this.api, required this.jobId, required this.busy, required this.onDecide});
  final JobGate gate;
  final Api api;
  final String jobId;
  final bool busy;
  final void Function(String decision, String note) onDecide;
  @override
  State<_GateCard> createState() => _GateCardState();
}

class _GateCardState extends State<_GateCard> {
  final TextEditingController _note = TextEditingController();

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final g = widget.gate;
    final busy = widget.busy;
    final note = _note.text.trim();
    return Card(
      margin: const EdgeInsets.only(bottom: 10),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Chip(label: Text(g.stepLabel), visualDensity: VisualDensity.compact),
            const SizedBox(width: 8),
            Expanded(child: Text('「${gateScopeLabel(g.scope)}」', style: const TextStyle(fontWeight: FontWeight.bold))),
          ]),
          const SizedBox(height: 6),
          Text(g.explain.isEmpty ? '该工序已产出，请确认。' : g.explain),
          // 产物图**直接显示在卡上**（用户 2026-10-11：「已出图，请确认」却看不到图）——点开走全屏灯箱。
          if (g.imageArtifacts.isNotEmpty) ...[
            const SizedBox(height: 8),
            _GateImages(api: widget.api, jobId: widget.jobId, artifacts: g.imageArtifacts),
          ],
          // 视频产物**也要能在卡上点开**（用户 2026-10-21：3D 预演视频卡"什么都不显示，完事还弹出来让我确认"）。
          if (g.videoArtifacts.isNotEmpty) ...[
            const SizedBox(height: 8),
            _GateVideos(api: widget.api, jobId: widget.jobId, artifacts: g.videoArtifacts),
          ],
          // 既不是图也不是视频的产物：如实列出路径，别让卡片看起来"没东西"。
          if (g.otherArtifacts.isNotEmpty) ...[
            const SizedBox(height: 6),
            for (final a in g.otherArtifacts)
              Text('产物：${a.path}', style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline)),
          ],
          const SizedBox(height: 10),
          TextField(
            controller: _note,
            minLines: 1,
            maxLines: 3,
            onChanged: (_) => setState(() {}),
            decoration: const InputDecoration(
              labelText: '要改什么 / 为什么不接受（写给总控，原文照带；通过时可留空）',
              isDense: true,
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 10),
          Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
            FilledButton.icon(
              onPressed: busy ? null : () => widget.onDecide('approve', ''),
              icon: const Icon(Icons.check, size: 18),
              label: const Text('通过（就按这个走）'),
            ),
            OutlinedButton.icon(
              onPressed: busy ? null : () => widget.onDecide('revise', note),
              icon: const Icon(Icons.edit, size: 18),
              label: const Text('让模型改（按上面写的就地重做）'),
            ),
            TextButton.icon(
              onPressed: busy ? null : () => widget.onDecide('reject', note),
              icon: const Icon(Icons.undo, size: 18),
              label: const Text('驳回（不自动重做，等我说新方向）'),
            ),
            if (busy) const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
          ]),
          if (note.isEmpty) ...[
            const SizedBox(height: 6),
            Text('（「让模型改 / 驳回」会把你上面写的话原文带给总控）', style: TextStyle(fontSize: 11, color: scheme.outline)),
          ],
        ]),
      ),
    );
  }
}

/// 产物标题：优先「场景名｜备注｜文件名」——多张产物常叫同一个 scene.png / cam-A.png，
///   只显示文件名会完全分不清（用户 2026-10-19 报障："场景图我都分不清楚哪个是哪个"）。
String _artifactName(JobArtifact a) {
  final f = a.path.split('/').last;
  final parts = <String>[];
  if (a.scene.isNotEmpty) parts.add(a.scene);
  if (a.note.isNotEmpty) parts.add(a.note);
  parts.add(a.editTarget.isNotEmpty ? '${a.editTarget}（$f）' : f);
  return parts.join('｜');
}

/// 闸门产物图：缩略图（走唯一实现 [NetworkImageBox]），点开是全屏灯箱（可左右翻看该工序的多张）。
/// 为什么要有它：确认卡上说「已出图，请确认」却看不到图，人根本没法确认（用户 2026-10-11 报障）。
class _GateImages extends StatelessWidget {
  const _GateImages({required this.api, required this.jobId, required this.artifacts});
  final Api api;
  final String jobId;
  final List<JobArtifact> artifacts;

  String _name(JobArtifact a) => _artifactName(a);

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        for (var i = 0; i < artifacts.length; i++)
          InkWell(
            onTap: () => showImageLightbox(
              context,
              images: [for (final a in artifacts) LightboxImage(url: api.mediaUrl(jobId, a.path, bytes: a.bytes), name: _name(a))],
              initialIndex: i,
            ),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Container(
                width: 180,
                height: 118,
                clipBehavior: Clip.antiAlias,
                decoration: BoxDecoration(
                  border: Border.all(color: scheme.outlineVariant),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: NetworkImageBox(api.mediaUrl(jobId, artifacts[i].path, bytes: artifacts[i].bytes)),
              ),
              const SizedBox(height: 3),
              SizedBox(
                width: 180,
                child: Tooltip(
                  message: artifacts[i].path,
                  child: Text(
                    _name(artifacts[i]),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11, height: 1.25, color: scheme.outline),
                  ),
                ),
              ),
            ]),
          ),
      ],
    );
  }
}

/// 闸门产物视频：**卡上直接给可点的播放入口**（点开走画布那唯一一个点播弹窗，不在这里常驻播放器）。
/// 为什么要有它：3D 预演视频卡的产物是 `kind:"video"`，旧卡片只渲染图片 → 卡上什么都不显示却让人确认
/// （用户 2026-10-21：「让我看啥，什么都不显示，完事还弹出来让我确认」）。
class _GateVideos extends StatelessWidget {
  const _GateVideos({required this.api, required this.jobId, required this.artifacts});
  final Api api;
  final String jobId;
  final List<JobArtifact> artifacts;

  @override
  Widget build(BuildContext context) {
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        for (final a in artifacts)
          Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            OutlinedButton.icon(
              onPressed: () => showCanvasVideoDialog(
                context,
                title: _artifactName(a),
                url: api.mediaUrl(jobId, a.path, bytes: a.bytes),
              ),
              icon: const Icon(Icons.play_circle_outline, size: 18),
              label: const Text('播放'),
            ),
            SizedBox(
              width: 220,
              child: Tooltip(
                message: a.path,
                child: Text(
                  _artifactName(a),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 11, height: 1.25, color: Theme.of(context).colorScheme.outline),
                ),
              ),
            ),
          ]),
      ],
    );
  }
}
