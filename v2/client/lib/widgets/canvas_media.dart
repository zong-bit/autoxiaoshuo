// 画布里的「视觉件」：四区共用的面板框 + 素材类 / 3D 预演类 / 草稿成片类 + 视频弹窗。
// 口径：只摆真实产物；没有就如实说没有（不摆占位图、不编数量）。
import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';
import 'package:media_kit_video/media_kit_video.dart';

import '../api.dart';
import '../models.dart';
import '../platform/pick_files.dart';
import 'canvas_data.dart';
import 'common.dart';
import 'image_lightbox.dart';
import 'media_facts.dart';

// —— 四区共用的面板框（标题 + 一句话副标题 + 内容）——
class CanvasPanel extends StatelessWidget {
  const CanvasPanel({
    super.key,
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.child,
    this.trailing,
    this.accent,
  });
  final IconData icon;
  final String title;
  final String subtitle;
  final Widget child;
  final Widget? trailing;
  final Color? accent;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final color = accent ?? scheme.primary;
    return Container(
      color: scheme.surface,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 10),
          child: Row(children: [
            Container(
              width: 30,
              height: 30,
              decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(8)),
              child: Icon(icon, size: 17, color: color),
            ),
            const SizedBox(width: 9),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title, style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700)),
                const SizedBox(height: 1),
                Text(subtitle, style: TextStyle(fontSize: 11, color: scheme.outline), overflow: TextOverflow.ellipsis),
              ]),
            ),
            ?trailing,
          ]),
        ),
        Divider(height: 1, color: scheme.outlineVariant.withValues(alpha: 0.6)),
        Expanded(child: child),
      ]),
    );
  }
}

// —— 素材类：场景图（缺什么直接补） + 用户提供 / agent 生成 / 转场图 ——
class CanvasAssetsPanel extends StatefulWidget {
  const CanvasAssetsPanel({
    super.key,
    required this.api,
    required this.jobId,
    required this.data,
    required this.onChanged,
  });
  final Api api;
  final String jobId;
  final CanvasData data;
  final Future<void> Function() onChanged;

  @override
  State<CanvasAssetsPanel> createState() => _CanvasAssetsPanelState();
}

class _CanvasAssetsPanelState extends State<CanvasAssetsPanel> {
  String _busy = '';
  String _note = '';

  Api get api => widget.api;

  int _bytesOf(String rel) {
    for (final f in [...widget.data.uploads, ...widget.data.images]) {
      if (f.rel == rel) return f.bytes;
    }
    return 0;
  }

  // 上传到某个场景：extra=true 追加"辅助局部特写"（主图不动）；否则换主图。
  Future<void> _upload(CanvasSceneImage scene, {bool extra = false}) async {
    final picks = await pickLocalFiles();
    if (picks.isEmpty || !mounted) return;
    setState(() {
      _busy = scene.name;
      _note = '';
    });
    try {
      await api.attachSceneImage(widget.jobId, scene.name, picks.first, mode: extra ? 'extra' : 'main');
      if (!mounted) return;
      setState(() => _note = extra
          ? '已给「${scene.name}」添加辅助图（周围环境）「${picks.first.name}」'
          : '已把「${picks.first.name}」设为主图（特写）· ${scene.name}');
      await widget.onChanged();
    } on ApiException catch (e) {
      if (mounted) setState(() => _note = '上传失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = '');
    }
  }

  Future<void> _removeExtra(CanvasSceneImage scene, String file) async {
    setState(() {
      _busy = scene.name;
      _note = '';
    });
    try {
      await api.removeSceneExtra(widget.jobId, scene.name, file);
      if (!mounted) return;
      setState(() => _note = '已移除「${scene.name}」的一张局部特写');
      await widget.onChanged();
    } on ApiException catch (e) {
      if (mounted) setState(() => _note = '移除失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = '');
    }
  }

  Future<void> _setStatus(CanvasSceneImage scene, bool approved) async {
    setState(() {
      _busy = scene.name;
      _note = '';
    });
    try {
      await api.setSceneStatus(widget.jobId, scene.name, approved: approved);
      if (!mounted) return;
      setState(() => _note = approved ? '已确认「${scene.name}」' : '已撤回「${scene.name}」的确认');
      await widget.onChanged();
    } on ApiException catch (e) {
      if (mounted) setState(() => _note = '操作失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = '');
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return CanvasPanel(
      icon: Icons.photo_library_outlined,
      title: '素材类',
      subtitle: '场景图 ${widget.data.sceneImages.length} 个'
          '${widget.data.missingSceneImages > 0 ? "（缺 ${widget.data.missingSceneImages} 张）" : ""}'
          ' · 用户提供 ${widget.data.uploads.length} 张 · 智能体生成 ${widget.data.images.length} 张 · 转场图 ${widget.data.transitions.length} 张',
      child: widget.data.assetCount == 0 && widget.data.sceneImages.isEmpty
          ? const EmptyNotice('还没有素材', detail: '场景表出来后这里会列出每个场景要的图；缺图可以直接在这里上传', icon: Icons.photo_library_outlined)
          : SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 16),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                if (widget.data.sceneImages.isNotEmpty) _sceneSection(context, scheme),
                _group(context, '用户提供', widget.data.uploads, scheme.primary),
                _group(context, '智能体生成', widget.data.images, scheme.tertiary),
                _group(context, '转场图', widget.data.transitions, scheme.secondary),
              ]),
            ),
    );
  }

  // 场景图：一个场景一行，缺图/待确认/已确认一目了然；上传和确认都在这里完成。
  Widget _sceneSection(BuildContext context, ColorScheme scheme) {
    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.fromLTRB(10, 9, 10, 10),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerLowest,
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.7)),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(Icons.image_outlined, size: 15, color: scheme.primary),
          const SizedBox(width: 6),
          const Text('场景图', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700)),
          const SizedBox(width: 8),
          Text('主图（特写）+ 辅助图（周围环境）', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
          const Spacer(),
          if (widget.data.missingSceneImages > 0)
            Text('缺 ${widget.data.missingSceneImages} 张', style: TextStyle(fontSize: 11, color: scheme.error, fontWeight: FontWeight.w700)),
        ]),
        const SizedBox(height: 8),
        for (final scene in widget.data.sceneImages) _sceneRow(context, scheme, scene),
        if (_note.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text(_note, style: TextStyle(fontSize: 11, color: scheme.primary)),
          ),
      ]),
    );
  }

  Widget _sceneRow(BuildContext context, ColorScheme scheme, CanvasSceneImage scene) {
    final busy = _busy == scene.name;
    final color = scene.missing ? scheme.error : (scene.approved ? scheme.primary : scheme.tertiary);
    final statusText = scene.missing ? '缺图' : (scene.approved ? '已确认' : '待确认');
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          ClipRRect(
            borderRadius: BorderRadius.circular(6),
            child: SizedBox(
              width: 46,
              height: 46,
              child: scene.missing
                  ? Container(
                      color: scheme.surfaceContainerHighest,
                      alignment: Alignment.center,
                      child: Icon(Icons.image_not_supported_outlined, size: 18, color: scheme.outline),
                    )
                  : NetworkImageBox(api.mediaUrl(widget.jobId, scene.file, bytes: _bytesOf(scene.file)), cacheWidth: 96),
            ),
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(scene.name, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis),
              Text(
                scene.missing
                    ? '还没有图 —— 点「上传」选一张给这个场景'
                    : '${scene.fromUser ? "你提供的图" : "自动生成的图"}${scene.approved ? " · 已确认" : " · 等你确认"}'
                        '${scene.extras.isEmpty ? "" : " · 另有 ${scene.extras.length} 张辅助图（环境）"}',
                style: TextStyle(fontSize: 10.5, color: scheme.outline),
                overflow: TextOverflow.ellipsis,
              ),
            ]),
          ),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
            decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(7)),
            child: Text(statusText, style: TextStyle(fontSize: 10.5, color: color, fontWeight: FontWeight.w700)),
          ),
          const SizedBox(width: 6),
          if (busy)
            const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
          else ...[
            TextButton.icon(
              onPressed: () => _upload(scene),
              icon: const Icon(Icons.upload_file_outlined, size: 15),
              label: Text(scene.missing ? '上传' : '换主图', style: const TextStyle(fontSize: 11)),
              style: const ButtonStyle(visualDensity: VisualDensity.compact),
            ),
            if (!scene.missing && !scene.approved)
              FilledButton.tonalIcon(
                onPressed: () => _setStatus(scene, true),
                icon: const Icon(Icons.check, size: 15),
                label: const Text('确认', style: TextStyle(fontSize: 11)),
                style: const ButtonStyle(visualDensity: VisualDensity.compact),
              ),
            if (!scene.missing && scene.approved)
              TextButton(
                onPressed: () => _setStatus(scene, false),
                style: const ButtonStyle(visualDensity: VisualDensity.compact),
                child: const Text('撤回', style: TextStyle(fontSize: 11)),
              ),
          ],
        ]),
        // 辅助局部特写：主图之外的第二/第三张参考（门口特写、另一侧立面…），建模/出片都会一起用。
        if (!scene.missing)
          Padding(
            padding: const EdgeInsets.only(left: 55, top: 2),
            child: Wrap(spacing: 6, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
              for (final extra in scene.extras)
                InputChip(
                  label: Text('辅助图 · ${extra.file.split('/').last}', style: const TextStyle(fontSize: 10.5)),
                  onDeleted: busy ? null : () => _removeExtra(scene, extra.file),
                  deleteIcon: const Icon(Icons.close, size: 13),
                  visualDensity: VisualDensity.compact,
                ),
              TextButton.icon(
                onPressed: busy ? null : () => _upload(scene, extra: true),
                icon: const Icon(Icons.add_photo_alternate_outlined, size: 14),
                label: const Text('添加辅助图（环境）', style: TextStyle(fontSize: 10.5)),
                style: const ButtonStyle(visualDensity: VisualDensity.compact),
              ),
            ]),
          ),
      ]),
    );
  }

  Widget _group(BuildContext context, String label, List<CanvasFile> files, Color color) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          StatusDot(color: color, size: 7),
          const SizedBox(width: 6),
          Text('$label · ${files.length} 张', style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: scheme.onSurface)),
        ]),
        const SizedBox(height: 8),
        if (files.isEmpty)
          Text('没有', style: TextStyle(fontSize: 11, color: scheme.outline))
        else
          Wrap(spacing: 10, runSpacing: 10, children: [
            for (final f in files)
              _Thumb(
                file: f,
                url: api.mediaUrl(widget.jobId, f.rel, bytes: f.bytes),
                onTap: () => showImageLightbox(context, images: [
                  for (final x in files)
                    LightboxImage(
                      url: api.mediaUrl(widget.jobId, x.rel, bytes: x.bytes),
                      name: x.name,
                      fileName: x.name,
                      bytes: x.bytes,
                    ),
                ], initialIndex: files.indexOf(f)),
              ),
          ]),
      ]),
    );
  }
}

// —— 3D 预演类：白模机位图 / 分镜图 / 预演视频（按场景分组）——
class CanvasPrevisPanel extends StatelessWidget {
  const CanvasPrevisPanel({super.key, required this.api, required this.jobId, required this.data});
  final Api api;
  final String jobId;
  final CanvasData data;

  @override
  Widget build(BuildContext context) {
    return CanvasPanel(
      icon: Icons.view_in_ar_outlined,
      title: '3D 预演类',
      subtitle: data.scenes.isEmpty
          ? '还没有 3D 预演产物'
          : '${data.scenes.length} 个场景 · 白模 ${data.scenes.fold<int>(0, (n, s) => n + s.renders.length)} 张 · 分镜 ${data.scenes.fold<int>(0, (n, s) => n + s.storyboards.length)} 张 · 预演视频 ${data.scenes.fold<int>(0, (n, s) => n + s.videos.length)} 条',
      child: data.scenes.isEmpty
          ? const EmptyNotice('还没有 3D 预演产物', detail: 'scene3d/ 下还没有可看的白模图、分镜图或预演视频', icon: Icons.view_in_ar_outlined)
          : SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 16),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                for (final scene in data.scenes) _sceneBlock(context, scene),
              ]),
            ),
    );
  }

  // 该场景的用户参考图（有就摆出来对照；没有就不摆，不造假）。
  ({String file, int bytes})? _refOf(CanvasScene scene) {
    for (final s in data.sceneImages) {
      if (s.name != scene.scene || s.file.isEmpty) continue;
      var bytes = 0;
      for (final f in [...data.uploads, ...data.images]) {
        if (f.rel == s.file) {
          bytes = f.bytes;
          break;
        }
      }
      return (file: s.file, bytes: bytes);
    }
    return null;
  }

  Widget _sceneBlock(BuildContext context, CanvasScene scene) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerLowest,
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.7)),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(Icons.apartment_outlined, size: 15, color: scheme.tertiary),
          const SizedBox(width: 6),
          Expanded(child: Text(scene.scene, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis)),
          Text('${scene.count} 个产物', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
        ]),
        // 参考图对照：白模旁边放用户给的那张场景图，方便直接比还原度（用户 2026-10-21 要的）。
        if (_refOf(scene) case final ref?) ...[
          const SizedBox(height: 7),
          Row(children: [
            Text('原图（对照）', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
            const SizedBox(width: 6),
            InkWell(
              onTap: () => showImageLightbox(context, images: [
                LightboxImage(url: api.mediaUrl(jobId, ref.file, bytes: ref.bytes), name: '${scene.scene} · 原图', fileName: ref.file),
              ]),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(5),
                child: SizedBox(width: 220, height: 124, child: NetworkImageBox(api.mediaUrl(jobId, ref.file, bytes: ref.bytes), cacheWidth: 440)),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(child: Text(ref.file.split('/').last, style: TextStyle(fontSize: 10, color: scheme.outline), overflow: TextOverflow.ellipsis)),
          ]),
        ],
        if (scene.renders.isNotEmpty) _imageSection(context, '白模机位图', scene.renders),
        if (scene.storyboards.isNotEmpty) _imageSection(context, '分镜图', scene.storyboards),
        if (scene.videos.isNotEmpty) _videoSection(context, scene.videos),
        _processSection(context, scheme, scene),
      ]),
    );
  }

  // 建模过程：当前第几轮/什么阶段 + 每轮归档缩略图（点开可翻该轮所有机位）。
  Widget _processSection(BuildContext context, ColorScheme scheme, CanvasScene scene) {
    final progress = scene.progress;
    if (progress == null && scene.rounds.isEmpty) return const SizedBox.shrink();
    final stage = _stageName(progress?.round ?? 0);
    final phase = _phaseLabel(progress?.phase ?? '');
    return Padding(
      padding: const EdgeInsets.only(top: 9),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(Icons.timelapse, size: 13, color: scheme.outline),
          const SizedBox(width: 5),
          Text('建模过程', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: scheme.outline)),
          const SizedBox(width: 8),
          if (progress != null)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(color: scheme.primary.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(6)),
              child: Text(
                '${progress.rounds > 0 ? "第 ${progress.round}/${progress.rounds} 轮" : "第 ${progress.round} 轮"}'
                '${stage.isEmpty ? "" : " · $stage"}${phase.isEmpty ? "" : " · $phase"}',
                style: TextStyle(fontSize: 10.5, color: scheme.primary, fontWeight: FontWeight.w600),
              ),
            ),
        ]),
        if (scene.rounds.isNotEmpty) ...[
          const SizedBox(height: 6),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(children: [
              for (final round in scene.rounds) _roundTile(context, scheme, scene, round),
            ]),
          ),
        ],
      ]),
    );
  }

  Widget _roundTile(BuildContext context, ColorScheme scheme, CanvasScene scene, CanvasRound round) {
    final first = round.files.first;
    final label = round.round >= 1 && round.round <= _stageNames.length ? _stageNames[round.round - 1] : '';
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: InkWell(
        borderRadius: BorderRadius.circular(6),
        onTap: () => showImageLightbox(context, images: [
          for (final f in round.files)
            LightboxImage(url: api.mediaUrl(jobId, f.rel, bytes: f.bytes), name: '第 ${round.round} 轮 · ${f.name}', fileName: f.name),
        ]),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          ClipRRect(
            borderRadius: BorderRadius.circular(5),
            child: SizedBox(width: 104, height: 58, child: NetworkImageBox(api.mediaUrl(jobId, first.rel, bytes: first.bytes), cacheWidth: 208)),
          ),
          const SizedBox(height: 2),
          Text('第 ${round.round} 轮${label.isEmpty ? "" : " · $label"}',
              style: TextStyle(fontSize: 10, color: scheme.onSurface), maxLines: 1, overflow: TextOverflow.ellipsis),
        ]),
      ),
    );
  }

  static const _stageNames = ['框架', '墙面', '颜色', '细节', '对照', '收尾'];

  String _stageName(int round) => round >= 1 && round <= _stageNames.length ? _stageNames[round - 1] : '';

  String _phaseLabel(String phase) {
    switch (phase) {
      case 'start':
        return '拆空间…';
      case 'render-start':
        return '渲染中…';
      case 'done':
        return '本轮已出图';
      case 'model-done':
        return '已完成';
      case 'model-restored':
        return '复用白模';
      case 'model-stale':
        return '重建中…';
      default:
        return '';
    }
  }

  Widget _imageSection(BuildContext context, String label, List<CanvasFile> files) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.only(top: 9),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('$label · ${files.length}', style: TextStyle(fontSize: 11, color: scheme.outline)),
        const SizedBox(height: 6),
        Wrap(spacing: 8, runSpacing: 8, children: [
          for (final f in files)
            _Thumb(
              file: f,
              url: api.mediaUrl(jobId, f.rel, bytes: f.bytes),
              onTap: () => showImageLightbox(context, images: [
                for (final x in files)
                  LightboxImage(
                    url: api.mediaUrl(jobId, x.rel, bytes: x.bytes),
                    name: x.name,
                    fileName: x.name,
                    bytes: x.bytes,
                  ),
              ], initialIndex: files.indexOf(f)),
            ),
        ]),
      ]),
    );
  }

  Widget _videoSection(BuildContext context, List<CanvasFile> files) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.only(top: 9),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('预演视频 · ${files.length}', style: TextStyle(fontSize: 11, color: scheme.outline)),
        const SizedBox(height: 6),
        Wrap(spacing: 8, runSpacing: 8, children: [
          for (final f in files)
            _VideoTile(
              file: f,
              onTap: () => showCanvasVideoDialog(context,
                  title: f.name, url: api.mediaUrl(jobId, f.rel, bytes: f.bytes)),
            ),
        ]),
      ]),
    );
  }
}

// —— 草稿成片类：按段列两档（草稿 / 正片），点开即播 ——
class CanvasFilmsPanel extends StatelessWidget {
  const CanvasFilmsPanel({super.key, required this.api, required this.job});
  final Api api;
  final Job job;

  @override
  Widget build(BuildContext context) {
    final avail = tierAvailability(job.segments);
    final missing = job.segments.where((s) => !effectiveTier(s, 'draft').exists && !effectiveTier(s, 'final').exists).length;
    return CanvasPanel(
      icon: Icons.movie_filter_outlined,
      title: '草稿成片类',
      subtitle: job.segments.isEmpty
          ? '还没有分段'
          : '${job.segments.length} 段 · 正片 ${avail.finalCount} 段 · 草稿 ${avail.draftCount} 段 · 未出片 $missing 段',
      child: job.segments.isEmpty
          ? const EmptyNotice('还没有分段', detail: '先等总控把剧本切成分段，才有草稿/成片可看', icon: Icons.movie_filter_outlined)
          : ListView.builder(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 16),
              itemCount: job.segments.length,
              itemBuilder: (context, i) => _FilmCard(api: api, job: job, seg: job.segments[i]),
            ),
    );
  }
}

// 某一段：两档成片 + **可展开的镜头列表**（用户 2026-10-24 定）。
// 一镜坏不能拖累整段：每镜都能单独播放、重抽、改提示词；重抽后程序自动重拼本段。
class _FilmCard extends StatefulWidget {
  const _FilmCard({required this.api, required this.job, required this.seg});
  final Api api;
  final Job job;
  final Segment seg;

  @override
  State<_FilmCard> createState() => _FilmCardState();
}

class _FilmCardState extends State<_FilmCard> {
  bool _open = false;
  bool _loading = false;
  String _err = '';
  List<Map<String, dynamic>> _shots = const [];

  Segment get seg => widget.seg;

  Future<void> _toggle() async {
    final next = !_open;
    setState(() {
      _open = next;
      if (next && _shots.isEmpty) _loading = true;
      _err = '';
    });
    if (next) await _load();
  }

  Future<void> _load() async {
    setState(() { _loading = true; _err = ''; });
    try {
      final res = await widget.api.segmentShots(widget.job.id, seg.index);
      final raw = (res['shots'] as List?) ?? const [];
      if (!mounted) return;
      setState(() {
        _shots = raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() { _err = e.message; _loading = false; });
    }
  }

  Future<void> _reroll(int k, String tier) async {
    try {
      final res = await widget.api.rerollShot(widget.job.id, seg.index, k, tier: tier);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text((res['note'] ?? '已开始重抽').toString()),
        duration: const Duration(seconds: 3),
      ));
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('重抽失败：${e.message}')));
    }
  }

  Future<void> _editPrompt(int k, String current, [String? label]) async {
    final controller = TextEditingController(text: current);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('第 ${seg.label} 段 · ${label ?? '第 $k 组'} 提示词'),
        content: SizedBox(
          width: 720,
          child: TextField(
            controller: controller,
            maxLines: 14,
            decoration: const InputDecoration(border: OutlineInputBorder(), helperText: '这一组共用一份提示词；保存后点「重抽」只重出这一组（其他组不动）'),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('保存')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await widget.api.updateShotPrompt(widget.job.id, seg.index, k, controller.text);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已保存这一镜的提示词；点「重抽本镜」生效')));
      await _load();
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('保存失败：${e.message}')));
    }
  }

  Widget _shotRow(ColorScheme scheme, Map<String, dynamic> s) {
    final k = (s['index'] as num?)?.toInt() ?? 0;
    final frames = (s['frames'] as num?)?.toInt() ?? 0;
    final seconds = (s['seconds'] as num?)?.toDouble() ?? frames / 24;
    final label = (s['label'] ?? '第 $k 组').toString();
    final cams = ((s['cameras'] as List?) ?? const []).map((e) => e.toString()).where((e) => e.isNotEmpty).join(' / ');
    final files = (s['files'] is Map) ? Map<String, dynamic>.from(s['files'] as Map) : const <String, dynamic>{};
    final draft = files['draft'] is Map ? Map<String, dynamic>.from(files['draft'] as Map) : null;
    final finalT = files['final'] is Map ? Map<String, dynamic>.from(files['final'] as Map) : null;
    void play(Map<String, dynamic> f, String label) {
      final rel = (f['file'] ?? '').toString();
      final bytes = (f['bytes'] as num?)?.toInt() ?? 0;
      if (rel.isEmpty) return;
      showCanvasVideoDialog(context,
          title: '第 ${seg.label} 段 · $label（$cams）',
          url: widget.api.mediaUrl(widget.job.id, rel, bytes: bytes));
    }

    return Padding(
      padding: const EdgeInsets.only(left: 48, top: 4, bottom: 4),
      child: Row(children: [
        Text(label, style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700)),
        const SizedBox(width: 6),
        Text('$cams · ${seconds.toStringAsFixed(1)} 秒', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
        const SizedBox(width: 10),
        if (finalT != null)
          _mini(context, '正片', () => play(finalT, '正片'), primary: true)
        else if (draft != null)
          _mini(context, '草稿', () => play(draft, '草稿'), primary: true),
        if (finalT != null && draft != null) ...[
          const SizedBox(width: 4),
          _mini(context, '草稿', () => play(draft, '草稿')),
        ],
        const Spacer(),
        if (draft != null) TextButton(onPressed: () => _reroll(k, 'draft'), child: const Text('重抽草稿', style: TextStyle(fontSize: 10.5))),
        if (finalT != null) TextButton(onPressed: () => _reroll(k, 'final'), child: const Text('重抽正片', style: TextStyle(fontSize: 10.5))),
        TextButton(onPressed: () => _editPrompt(k, (s['prompt'] ?? '').toString(), label), child: const Text('改提示词', style: TextStyle(fontSize: 10.5))),
      ]),
    );
  }

  Widget _mini(BuildContext context, String label, VoidCallback onTap, {bool primary = false}) {
    final icon = const Icon(Icons.play_arrow, size: 13);
    final text = Text(label, style: const TextStyle(fontSize: 10.5));
    return primary
        ? FilledButton.tonalIcon(onPressed: onTap, icon: icon, label: text, style: const ButtonStyle(visualDensity: VisualDensity.compact))
        : OutlinedButton.icon(onPressed: onTap, icon: icon, label: text, style: const ButtonStyle(visualDensity: VisualDensity.compact));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final draft = effectiveTier(seg, 'draft');
    final finalT = effectiveTier(seg, 'final');
    final any = draft.exists || finalT.exists;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 9, 10, 9),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerLowest,
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.7)),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Container(
            width: 38,
            height: 38,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: finalT.exists ? scheme.primaryContainer : scheme.surfaceContainerHighest,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(seg.label, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: finalT.exists ? scheme.onPrimaryContainer : scheme.outline)),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('第 ${seg.label} 段 · ${seg.scene}', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis),
              const SizedBox(height: 3),
              Text(
                any
                    ? [if (finalT.exists) '正片 ${fmtBytes(finalT.bytes)}', if (draft.exists) '草稿 ${fmtBytes(draft.bytes)}'].join(' · ')
                    : '未出片（video.draft.mp4 / video.final.mp4 都没有）',
                style: TextStyle(fontSize: 10.5, color: any ? scheme.outline : scheme.error),
                overflow: TextOverflow.ellipsis,
              ),
            ]),
          ),
          IconButton(
            tooltip: _open ? '收起镜头' : '展开镜头（可单镜重抽 / 改词）',
            icon: Icon(_open ? Icons.expand_less : Icons.movie_filter_outlined, size: 18),
            onPressed: _toggle,
          ),
          if (finalT.exists)
            _playButton(context, '正片', seg.index, 'final', finalT.file, finalT.bytes, primary: true)
          else if (draft.exists)
            _playButton(context, '草稿', seg.index, 'draft', draft.file, draft.bytes, primary: true),
          if (finalT.exists && draft.exists) ...[
            const SizedBox(width: 6),
            _playButton(context, '草稿', seg.index, 'draft', draft.file, draft.bytes, primary: false),
          ],
        ]),
        if (_open) ...[
          const Divider(height: 14),
          Row(children: [
            Text('镜头列表', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: scheme.outline)),
            const SizedBox(width: 8),
            if (_loading) const SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 2)),
            if (_err.isNotEmpty) Expanded(child: Text(_err, style: TextStyle(fontSize: 10.5, color: scheme.error), overflow: TextOverflow.ellipsis)),
            const Spacer(),
            Text('重抽一镜不影响其他镜；完成后自动重拼本段', style: TextStyle(fontSize: 10, color: scheme.outline)),
            IconButton(icon: const Icon(Icons.refresh, size: 15), tooltip: '刷新镜头状态', onPressed: _load),
          ]),
          if (!_loading && _shots.isEmpty && _err.isEmpty)
            Padding(
              padding: const EdgeInsets.only(left: 48, top: 4),
              child: Text('还没有镜头表（先跑 3D 预演）；或本段不是分镜写法', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
            ),
          for (final s in _shots) _shotRow(scheme, s),
        ],
      ]),
    );
  }

  Widget _playButton(BuildContext context, String label, num index, String tier, String file, int bytes, {required bool primary}) {
    void onTap() => showCanvasVideoDialog(
          context,
          title: '第 ${segNoLabel(index)} 段 · $label档（$file）',
          url: widget.api.mediaUrl(widget.job.id, file, bytes: bytes),
        );
    final icon = Icon(Icons.play_arrow, size: 15);
    final text = Text(label, style: const TextStyle(fontSize: 11));
    return primary
        ? FilledButton.tonalIcon(onPressed: onTap, icon: icon, label: text, style: const ButtonStyle(visualDensity: VisualDensity.compact))
        : OutlinedButton.icon(onPressed: onTap, icon: icon, label: text, style: const ButtonStyle(visualDensity: VisualDensity.compact));
  }
}

// —— 小件：缩略图 / 视频块 ——
class _Thumb extends StatelessWidget {
  const _Thumb({required this.file, required this.url, required this.onTap});
  final CanvasFile file;
  final String url;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return SizedBox(
      width: 104,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(6),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          ClipRRect(
            borderRadius: BorderRadius.circular(6),
            child: SizedBox(width: 104, height: 104, child: NetworkImageBox(url, cacheWidth: 208)),
          ),
          const SizedBox(height: 3),
          Text(file.name, style: TextStyle(fontSize: 10.5, color: scheme.onSurface), maxLines: 1, overflow: TextOverflow.ellipsis),
        ]),
      ),
    );
  }
}

class _VideoTile extends StatelessWidget {
  const _VideoTile({required this.file, required this.onTap});
  final CanvasFile file;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return SizedBox(
      width: 168,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Container(
            width: 168,
            height: 94,
            decoration: BoxDecoration(color: Colors.black, borderRadius: BorderRadius.circular(8)),
            alignment: Alignment.center,
            child: const Icon(Icons.play_circle_fill, size: 34, color: Colors.white70),
          ),
          const SizedBox(height: 3),
          Text(file.name, style: TextStyle(fontSize: 10.5, color: scheme.onSurface), maxLines: 1, overflow: TextOverflow.ellipsis),
          Text(fmtBytes(file.bytes), style: TextStyle(fontSize: 10, color: scheme.outline)),
        ]),
      ),
    );
  }
}

// —— 视频弹窗（画布内点播；关闭即销毁播放器，不常驻、不抢任务视图的预览面板）——
Future<void> showCanvasVideoDialog(BuildContext context, {required String title, required String url}) {
  return showDialog<void>(
    context: context,
    barrierColor: Colors.black87,
    builder: (_) => _CanvasVideoDialog(title: title, url: url),
  );
}

class _CanvasVideoDialog extends StatefulWidget {
  const _CanvasVideoDialog({required this.title, required this.url});
  final String title;
  final String url;

  @override
  State<_CanvasVideoDialog> createState() => _CanvasVideoDialogState();
}

class _CanvasVideoDialogState extends State<_CanvasVideoDialog> {
  late final Player _player;
  late final VideoController _controller;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _player = Player();
    _controller = VideoController(
      _player,
      configuration: const VideoControllerConfiguration(enableHardwareAcceleration: false, hwdec: 'no'),
    );
    _player.stream.error.listen((e) {
      if (mounted) setState(() => _error = e);
    });
    _player.open(Media(widget.url), play: true);
  }

  @override
  void dispose() {
    _player.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Dialog(
      backgroundColor: Colors.black,
      insetPadding: const EdgeInsets.all(24),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 960),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 8, 6, 8),
            child: Row(children: [
              const Icon(Icons.play_circle_outline, size: 17, color: Colors.white70),
              const SizedBox(width: 8),
              Expanded(
                child: Text(widget.title, style: const TextStyle(color: Colors.white, fontSize: 12.5), overflow: TextOverflow.ellipsis),
              ),
              IconButton(
                icon: const Icon(Icons.close, size: 18, color: Colors.white70),
                tooltip: '关闭',
                onPressed: () => Navigator.pop(context),
              ),
            ]),
          ),
          AspectRatio(
            aspectRatio: 16 / 9,
            child: Video(controller: _controller, fit: BoxFit.contain, controls: AdaptiveVideoControls),
          ),
          if (_error.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 8, 14, 12),
              child: Text('解码错误：$_error', style: const TextStyle(color: Colors.redAccent, fontSize: 11)),
            ),
        ]),
      ),
    );
  }
}
