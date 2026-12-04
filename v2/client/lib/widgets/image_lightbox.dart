// 「大图查看」（**唯一一份实现**）：点任意缩略图 → 本组件放大查看。
// 铁律：同一个东西只有一份实现——所有能看图的地方（资产集网格、任务参考图、段视图参考图、
//       新建任务「从资产集选图」）都复用这里，不各写一套。
//  - 打开：点缩略图即开（不是 hover/右键）。
//  - 放大：InteractiveViewer（滚轮/双指缩放 + 拖动平移），底部可切换「适应窗口 / 1:1 原始像素」。
//  - 信息：图名、实际像素尺寸、文件大小、类型/用途——**有就显示、没有就不显示该项，绝不编**。
//  - 切换：上一张 / 下一张（按传进来的列表顺序）；键盘 ← / →。
//  - 关闭：Esc / 点背景 / 右上角关闭按钮。
//  - 另存为：走服务端下载接口，流式落盘到用户选的路径；成功/失败如实提示。
//  - 加载：进度态；失败显示「URL + 原因」（复用 common.dart 的 NetworkImageBox，口径一致）。
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../download.dart';
import 'common.dart';

/// 大图查看的一张图（所有入口把各自的数据映射成它）。
class LightboxImage {
  const LightboxImage({
    required this.url,
    required this.name,
    this.fileName = '',
    this.width = 0,
    this.height = 0,
    this.bytes = 0,
    this.type = '',
    this.usage = '',
    this.downloadUrl = '',
  });

  final String url; // 大图地址（/media/… 或 /api/assets/<id>/file）
  final String name; // 图名
  final String fileName; // 另存为的建议文件名（空则用 name）
  final int width; // 实际像素宽（0＝未知，不显示）
  final int height; // 实际像素高（0＝未知，不显示）
  final int bytes; // 文件大小（0＝未知，不显示）
  final String type; // 类型（有就显示）
  final String usage; // 用途（有就显示）
  final String downloadUrl; // 下载地址（空则用 url）

  String get saveName => fileName.isNotEmpty ? fileName : (name.isNotEmpty ? name : 'image');
}

/// 可注入的保存实现（测试用）；为空走真实 [saveUrlToFile]。
typedef LightboxSaver = Future<String?> Function(String url, String suggestedName);

/// 打开大图查看（全屏）。**所有入口都调它**（唯一一份打开逻辑）。
Future<void> showImageLightbox(
  BuildContext context, {
  required List<LightboxImage> images,
  int initialIndex = 0,
  LightboxSaver? saver,
}) {
  if (images.isEmpty) return Future.value();
  return showDialog<void>(
    context: context,
    barrierColor: Colors.black87,
    builder: (_) => ImageLightbox(images: images, initialIndex: initialIndex, saver: saver),
  );
}

class ImageLightbox extends StatefulWidget {
  const ImageLightbox({super.key, required this.images, this.initialIndex = 0, this.saver});
  final List<LightboxImage> images;
  final int initialIndex;
  final LightboxSaver? saver;

  @override
  State<ImageLightbox> createState() => _ImageLightboxState();
}

class _ImageLightboxState extends State<ImageLightbox> {
  late int _index;
  final TransformationController _tc = TransformationController();
  Size? _intrinsic; // 真图内在像素（解码得到；元数据没有时靠它）
  Size _viewport = Size.zero;
  bool _actual = false; // 是否处于「1:1 原始像素」
  bool _saving = false;
  ImageStream? _stream;
  ImageStreamListener? _listener;

  LightboxImage get _current => widget.images[_index.clamp(0, widget.images.length - 1)];

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex.clamp(0, widget.images.length - 1);
    _loadIntrinsic();
  }

  @override
  void dispose() {
    if (_stream != null && _listener != null) _stream!.removeListener(_listener!);
    _tc.dispose();
    super.dispose();
  }

  // 解码拿真实像素尺寸（不编）：元数据带了就用元数据，没带也能靠它显示/做 1:1。
  void _loadIntrinsic() {
    if (_stream != null && _listener != null) _stream!.removeListener(_listener!);
    _intrinsic = null;
    final stream = NetworkImage(_current.url).resolve(const ImageConfiguration());
    final listener = ImageStreamListener(
      (info, _) {
        if (!mounted) return;
        final s = Size(info.image.width.toDouble(), info.image.height.toDouble());
        if (s.width > 0 && s.height > 0 && (s != _intrinsic)) setState(() => _intrinsic = s);
      },
      onError: (_, _) {}, // 失败交给 NetworkImageBox 如实显示，这里不另造提示
    );
    _stream = stream;
    _listener = listener;
    stream.addListener(listener);
  }

  // 真实自然像素：元数据优先，其次解码所得；都没有＝Size.zero（不编）。
  Size get _natural {
    final img = _current;
    if (img.width > 0 && img.height > 0) return Size(img.width.toDouble(), img.height.toDouble());
    if (_intrinsic != null && _intrinsic!.width > 0 && _intrinsic!.height > 0) return _intrinsic!;
    return Size.zero;
  }

  void _close() => Navigator.of(context).maybePop();

  void _go(int delta) {
    final n = widget.images.length;
    if (n < 2) return;
    setState(() {
      _index = (_index + delta + n) % n;
      _actual = false;
    });
    _tc.value = Matrix4.identity();
    _loadIntrinsic();
  }

  void _setFit() {
    _tc.value = Matrix4.identity();
    if (_actual) setState(() => _actual = false);
  }

  // 1:1 原始像素：把缩放调到「一个图像素 ≈ 一个逻辑像素」。尺寸未知时**如实保持适应窗口**（不假装）。
  void _setActual() {
    final n = _natural;
    if (n.width <= 0 || n.height <= 0 || _viewport.width <= 0 || _viewport.height <= 0) {
      _setFit();
      return;
    }
    final fitScale = math.min(_viewport.width / n.width, _viewport.height / n.height);
    final s = 1 / fitScale;
    final dx = -(s - 1) * _viewport.width / 2;
    final dy = -(s - 1) * _viewport.height / 2;
    // 先缩放再平移（1:1 时把放大后的图重新居中）。用 setEntry/setTranslationRaw 避开已弃用的 translate/scale。
    final m = Matrix4.identity();
    m.setEntry(0, 0, s);
    m.setEntry(1, 1, s);
    m.setTranslationRaw(dx, dy, 0);
    _tc.value = m;
    if (!_actual) setState(() => _actual = true);
  }

  Future<void> _saveAs() async {
    final img = _current;
    final url = img.downloadUrl.isNotEmpty ? img.downloadUrl : img.url;
    setState(() => _saving = true);
    try {
      final saved = widget.saver != null
          ? await widget.saver!(url, img.saveName)
          : await saveUrlToFile(url: url, suggestedName: img.saveName);
      if (!mounted) return;
      _snack(saved == null ? '已取消保存' : '已保存到：$saved');
    } catch (e) {
      if (mounted) _snack('保存失败：$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  void _snack(String message) {
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final img = _current;
    return Material(
      color: Colors.black,
      child: SafeArea(
        // 注意顺序：CallbackShortcuts 必须是 Focus 的**父级**——按键从获得焦点的节点向上冒泡，
        // 焦点在 Shortcuts 子树内才会被它接住（放在里面接不到）。
        child: CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.escape): _close,
            const SingleActivator(LogicalKeyboardKey.arrowLeft): () => _go(-1),
            const SingleActivator(LogicalKeyboardKey.arrowRight): () => _go(1),
          },
          child: Focus(
            autofocus: true,
            child: Column(children: [
              _topBar(img),
              Expanded(child: _viewer()),
              _bottomBar(img),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _topBar(LightboxImage img) {
    return Container(
      color: Colors.black54,
      padding: const EdgeInsets.fromLTRB(16, 6, 6, 6),
      child: Row(children: [
        Expanded(child: Text(img.name, style: const TextStyle(color: Colors.white, fontSize: 14, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
        if (widget.images.length > 1)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Text('第 ${_index + 1}/${widget.images.length} 张', style: const TextStyle(color: Colors.white70, fontSize: 12)),
          ),
        IconButton(icon: const Icon(Icons.close, color: Colors.white), tooltip: '关闭', onPressed: _close),
      ]),
    );
  }

  // 点背景关闭：本 GestureDetector 是 InteractiveViewer 的父级，点空白/图片（未拖动）都关；拖动/缩放照常。
  Widget _viewer() {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _close,
      child: LayoutBuilder(builder: (context, constraints) {
        _viewport = constraints.biggest;
        return InteractiveViewer(
          transformationController: _tc,
          minScale: 0.2,
          maxScale: 8,
          boundaryMargin: const EdgeInsets.all(400),
          child: NetworkImageBox(_current.url, fit: BoxFit.contain, fullResolution: true),
        );
      }),
    );
  }

  Widget _bottomBar(LightboxImage img) {
    final dims = (img.width > 0 && img.height > 0)
        ? '${img.width}×${img.height}'
        : (_intrinsic != null ? '${_intrinsic!.width.toInt()}×${_intrinsic!.height.toInt()}' : '');
    final size = _bytes(img.bytes);
    final kind = img.type.isEmpty ? '' : img.type;
    final usage = img.usage.isEmpty ? '' : img.usage;
    final facts = <Widget>[
      if (dims.isNotEmpty) _fact('尺寸', dims),
      if (size.isNotEmpty) _fact('大小', size),
      if (kind.isNotEmpty) _fact('类型', kind),
      if (usage.isNotEmpty) _fact('用途', usage),
    ];
    return Container(
      color: Colors.black54,
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
        if (facts.isNotEmpty) Wrap(spacing: 16, runSpacing: 4, children: facts),
        const SizedBox(height: 6),
        Row(children: [
          TextButton.icon(
            onPressed: widget.images.length > 1 ? () => _go(-1) : null,
            icon: const Icon(Icons.chevron_left, size: 18, color: Colors.white),
            label: const Text('上一张', style: TextStyle(color: Colors.white)),
          ),
          TextButton.icon(
            onPressed: widget.images.length > 1 ? () => _go(1) : null,
            icon: const Icon(Icons.chevron_right, size: 18, color: Colors.white),
            label: const Text('下一张', style: TextStyle(color: Colors.white)),
          ),
          const SizedBox(width: 8),
          ToggleButtons(
            isSelected: [!_actual, _actual],
            onPressed: (i) => i == 0 ? _setFit() : _setActual(),
            constraints: const BoxConstraints(minHeight: 30, minWidth: 84),
            children: const [
              Padding(padding: EdgeInsets.symmetric(horizontal: 8), child: Text('适应窗口', style: TextStyle(fontSize: 12))),
              Padding(padding: EdgeInsets.symmetric(horizontal: 8), child: Text('1:1 原始像素', style: TextStyle(fontSize: 12))),
            ],
          ),
          const Spacer(),
          TextButton.icon(
            onPressed: _saving ? null : _saveAs,
            icon: const Icon(Icons.download_outlined, size: 18, color: Colors.white),
            label: const Text('另存为', style: TextStyle(color: Colors.white)),
          ),
        ]),
      ]),
    );
  }

  Widget _fact(String label, String value) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Text('$label：', style: const TextStyle(color: Colors.white54, fontSize: 12)),
      Text(value, style: const TextStyle(color: Colors.white, fontSize: 12)),
    ]);
  }

  String _bytes(int b) {
    if (b <= 0) return '';
    if (b < 1024) return '$b 字节';
    if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
    return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
  }
}
