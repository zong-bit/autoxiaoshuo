// 画布（用户 2026-10-21）：只摆「看得见的东西」，不摆工具调用/轮次/日志。
// 四区：文本类（正文/剧本/角色/场景/道具/分段/提示词）、素材类、3D 预演类、草稿成片类。
// 数据来源：/api/jobs（段与两档成片）、/api/jobs/<id>/canvas（素材与 3D 预演的文件清单）、
//           /api/jobs/<id>/state/<path>（JSON 产物）、/media（纯文本与图片视频原件）。
// 铁律：空就说空、读不到就说原因；不补占位图、不编数量。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';
import 'canvas_data.dart';
import 'canvas_docs.dart';
import 'canvas_media.dart';
import 'common.dart';

class CanvasPage extends StatefulWidget {
  const CanvasPage({super.key, required this.api, required this.jobId});
  final Api api;
  final String jobId;

  @override
  State<CanvasPage> createState() => _CanvasPageState();
}

class _CanvasPageState extends State<CanvasPage> {
  Job? _job;
  CanvasData? _canvas;
  String _error = '';
  // 连续失败次数：偶发一次网络失败不把整页打成「断开连接」，连续 3 次才报（用户 2026-11-28）。
  int _failures = 0;
  String _sig = '';
  Timer? _timer;

  late final List<_TextDoc> _docs = [
    _TextDoc(key: 'story', label: '正文', icon: Icons.article_outlined,
        loader: () => widget.api.textFile(widget.jobId, 'story.txt')),
    _TextDoc(key: 'script', label: '剧本', icon: Icons.theater_comedy_outlined,
        loader: () => widget.api.jobState(widget.jobId, 'script.json')),
    _TextDoc(key: 'roles', label: '角色表', icon: Icons.people_alt_outlined,
        loader: () => widget.api.jobState(widget.jobId, 'roles.json')),
    _TextDoc(key: 'scenes', label: '场景表', icon: Icons.landscape_outlined,
        loader: () => widget.api.jobState(widget.jobId, 'scenes.json')),
    _TextDoc(key: 'props', label: '道具表', icon: Icons.backpack_outlined,
        loader: () => widget.api.jobState(widget.jobId, 'props.json')),
    _TextDoc(key: 'segments', label: '分段表', icon: Icons.view_list_outlined,
        loader: () => widget.api.jobState(widget.jobId, 'segments.json')),
    _TextDoc(key: 'prompts', label: '提示词', icon: Icons.terminal_outlined),
  ];

  @override
  void initState() {
    super.initState();
    _loadTexts();
    _refresh();
    // 轮询：15 秒一次（原 5 秒）。画布里有几十张图，5 秒一轮的 job+canvas 拉取在 Web 上会明显拖慢交互
    //（用户 2026-10-22「网页画布很卡」）；文件签名没变时不会 setState，所以慢一点不影响实时性。
    _timer = Timer.periodic(const Duration(seconds: 15), (_) => _refresh(quiet: true));
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  // 文本产物：逐个读，谁读不到就记谁的原因（不影响其它卡片）。
  Future<void> _loadTexts() async {
    for (final doc in _docs) {
      final loader = doc.loader;
      if (loader == null) continue;
      if (mounted) {
        setState(() {
          doc.loading = true;
          doc.error = '';
        });
      }
      try {
        final data = await loader();
        if (!mounted) return;
        setState(() {
          doc.data = data;
          doc.loading = false;
        });
      } on ApiException catch (e) {
        if (!mounted) return;
        setState(() {
          doc.data = null;
          doc.error = e.message;
          doc.loading = false;
        });
      }
    }
  }

  // 任务详情 + 文件清单：结构签名变了才重建（不闪）。
  Future<void> _refresh({bool quiet = false}) async {
    try {
      final job = await widget.api.job(widget.jobId);
      final canvas = CanvasData.fromJson(await widget.api.canvas(widget.jobId));
      if (!mounted) return;
      final sig = '${job.videoCount}|${job.segments.length}|${canvas.signature}';
      _failures = 0;
      if (!quiet || sig != _sig || _error.isNotEmpty) {
        setState(() {
          _job = job;
          _canvas = canvas;
          _error = '';
          _sig = sig;
        });
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      _failures += 1;
      // 静默刷新（15 秒一次）的单次失败先保留上一份画面；连续 3 次才显示错误。
      if (!quiet || _failures >= 3) setState(() => _error = e.message);
    }
  }

  void _manualRefresh() {
    _refresh();
    _loadTexts();
  }

  @override
  Widget build(BuildContext context) {
    final job = _job;
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 56,
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            const Icon(Icons.dashboard_customize_outlined, size: 18),
            const SizedBox(width: 7),
            Text('产物集 · ${widget.jobId}', style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
          ]),
          const SizedBox(height: 1),
          Text(
            job == null
                ? '正在读任务产物…'
                : '文本 ${_docs.length} 类 · 素材 ${_canvas?.assetCount ?? 0} 张'
                    '${(_canvas?.missingSceneImages ?? 0) > 0 ? '（场景图缺 ${_canvas!.missingSceneImages} 张）' : ''}'
                    ' · 3D 预演 ${_canvas?.previsCount ?? 0} 个 · 成片 ${job.videoCount} 段',
            style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.outline),
          ),
        ]),
        actions: [
          IconButton(onPressed: _manualRefresh, icon: const Icon(Icons.refresh, size: 20), tooltip: '刷新'),
          const SizedBox(width: 8),
        ],
      ),
      body: _error.isNotEmpty
          ? EmptyNotice(_error, detail: '产物集读的是服务端 ${widget.api.base} 上的任务产物', icon: Icons.cloud_off, color: Theme.of(context).colorScheme.error)
          : (_job == null || _canvas == null)
              ? const Center(child: CircularProgressIndicator())
              : _layout(context, _job!, _canvas!),
    );
  }

  Widget _layout(BuildContext context, Job job, CanvasData canvas) {
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= 980 && box.maxHeight >= 620;
      final textPanel = _textPanel(context, job);
      final assets = CanvasAssetsPanel(api: widget.api, jobId: job.id, data: canvas, onChanged: () => _refresh());
      final previs = CanvasPrevisPanel(api: widget.api, jobId: job.id, data: canvas);
      final films = CanvasFilmsPanel(api: widget.api, job: job);
      if (!wide) {
        return ListView(children: [
          SizedBox(height: 340, child: textPanel),
          const Divider(height: 1),
          SizedBox(height: 400, child: assets),
          const Divider(height: 1),
          SizedBox(height: 440, child: previs),
          const Divider(height: 1),
          SizedBox(height: 420, child: films),
        ]);
      }
      return Column(children: [
        Expanded(
          child: Row(children: [
            Expanded(child: textPanel),
            const VerticalDivider(width: 1),
            Expanded(child: assets),
          ]),
        ),
        const Divider(height: 1),
        Expanded(
          child: Row(children: [
            Expanded(child: previs),
            const VerticalDivider(width: 1),
            Expanded(child: films),
          ]),
        ),
      ]);
    });
  }

  // —— 文本类 ——
  Widget _textPanel(BuildContext context, Job job) {
    final done = _docs.where((d) => d.key == 'prompts' || d.data != null).length;
    return CanvasPanel(
      icon: Icons.description_outlined,
      title: '文本类',
      subtitle: '$done/${_docs.length} 份已就绪 · 正文 / 剧本 / 角色 / 场景 / 道具 / 分段 / 提示词',
      trailing: IconButton(
        onPressed: _loadTexts,
        icon: const Icon(Icons.refresh, size: 17),
        tooltip: '重新读文本产物',
        visualDensity: VisualDensity.compact,
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 16),
        child: Wrap(spacing: 10, runSpacing: 10, children: [
          for (final doc in _docs) _docCard(context, job, doc),
        ]),
      ),
    );
  }

  Widget _docCard(BuildContext context, Job job, _TextDoc doc) {
    final scheme = Theme.of(context).colorScheme;
    final isPrompts = doc.key == 'prompts';
    final failed = doc.error.isNotEmpty;
    return SizedBox(
      width: 186,
      height: 108,
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: () {
          if (isPrompts) {
            showCanvasPrompts(context, api: widget.api, jobId: job.id, segments: job.segments);
          } else {
            showCanvasDoc(context, key: doc.key, label: doc.label, data: doc.data);
          }
        },
        child: Container(
          padding: const EdgeInsets.fromLTRB(11, 9, 11, 9),
          decoration: BoxDecoration(
            color: scheme.surfaceContainerLowest,
            border: Border.all(color: failed ? scheme.error.withValues(alpha: 0.55) : scheme.outlineVariant.withValues(alpha: 0.7)),
            borderRadius: BorderRadius.circular(10),
          ),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Icon(doc.icon, size: 15, color: failed ? scheme.error : scheme.primary),
              const SizedBox(width: 6),
              Expanded(child: Text(doc.label, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis)),
            ]),
            const Spacer(),
            Text(
              _docValue(doc, job),
              style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800, color: failed ? scheme.error : scheme.onSurface),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 2),
            Text(
              _docPreview(doc, job),
              style: TextStyle(fontSize: 10.5, color: failed ? scheme.error : scheme.outline, height: 1.35),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
          ]),
        ),
      ),
    );
  }

  String _docValue(_TextDoc doc, Job job) {
    if (doc.key == 'prompts') {
      final withPrompt = job.segments.where((s) => s.hasPrompt).length;
      return '${job.segments.length} 段 · 已生成 $withPrompt';
    }
    if (doc.loading) return '读取中…';
    if (doc.error.isNotEmpty) return '读不到';
    final data = doc.data;
    switch (doc.key) {
      case 'story':
        return data is String ? '${data.length} 字' : '（空）';
      case 'script':
        final scenes = _rows(data, 'scenes');
        final beats = scenes.fold<int>(0, (n, s) => n + _rows(s, 'beats').length);
        return '${scenes.length} 场 · $beats 拍';
      case 'roles':
        return '${_rows(data, 'characters').length} 人';
      case 'scenes':
        return '${_rows(data, 'scenes').length} 个场景';
      case 'props':
        return '${_rows(data, 'props').length} 件';
      case 'segments':
        return '${_rows(data, 'segments').length} 段';
    }
    return '';
  }

  String _docPreview(_TextDoc doc, Job job) {
    if (doc.key == 'prompts') return job.segments.isEmpty ? '还没有分段' : '点开逐段看真正送进 H3 的提示词';
    if (doc.loading) return '正在读服务端产物…';
    if (doc.error.isNotEmpty) return doc.error;
    final data = doc.data;
    if (data is String) return data.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (data is! Map) return '（空）';
    switch (doc.key) {
      case 'script':
        final scenes = _rows(data, 'scenes');
        if (scenes.isEmpty) return '没有 scenes';
        final beats = _rows(scenes.first, 'beats');
        return '${_s(scenes.first['location'])} · ${beats.isEmpty ? '' : _s(beats.first['text'])}';
      case 'roles':
        return _names(data, 'characters');
      case 'scenes':
        return _names(data, 'scenes');
      case 'props':
        return _names(data, 'props');
      case 'segments':
        final segs = _rows(data, 'segments');
        if (segs.isEmpty) return '还没有分段';
        return segs.take(2).map((s) => '第${_s(s['index'])}段 ${_s(s['scene'])}').join(' · ');
    }
    return '';
  }
}

// 一份文本产物的读取状态（data＝String 或 Map；error＝服务端原话）。
class _TextDoc {
  _TextDoc({required this.key, required this.label, required this.icon, this.loader});
  final String key;
  final String label;
  final IconData icon;
  final Future<Object?> Function()? loader;
  Object? data;
  String error = '';
  bool loading = false;
}

String _s(Object? v) => v == null ? '' : v.toString();

List<Map<String, dynamic>> _rows(Object? data, String key) {
  if (data is! Map) return const [];
  final raw = data[key];
  if (raw is! List) return const [];
  return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
}

String _names(Object? data, String key) {
  final rows = _rows(data, key);
  if (rows.isEmpty) return '（空）';
  return rows.take(4).map((r) => _s(r['name'])).where((n) => n.isNotEmpty).join('、');
}
