import 'package:flutter/material.dart';

import '../core/tokens.dart';

/// 图片大图预览（lightbox）：点空白/Esc 关闭，滚轮缩放。
Future<void> showImageLightbox(BuildContext context, {required String url, String? title}) {
  return showDialog<void>(
    context: context,
    builder: (_) => _ImageLightbox(url: url, title: title),
  );
}

class _ImageLightbox extends StatefulWidget {
  const _ImageLightbox({required this.url, this.title});
  final String url;
  final String? title;

  @override
  State<_ImageLightbox> createState() => _ImageLightboxState();
}

class _ImageLightboxState extends State<_ImageLightbox> {
  final TransformationController _transform = TransformationController();

  @override
  void dispose() {
    _transform.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Dialog(
      backgroundColor: Colors.transparent,
      insetPadding: const EdgeInsets.all(32),
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              onTapDown: (_) => Navigator.pop(context),
              child: Container(color: Colors.black.withValues(alpha: 0.72)),
            ),
          ),
          Align(
            alignment: Alignment.center,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 1100, maxHeight: 760),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(AppTokens.panelRadius),
                child: InteractiveViewer(
                  transformationController: _transform,
                  maxScale: 6,
                  child: Image.network(
                    widget.url,
                    fit: BoxFit.contain,
                    loadingBuilder: (_, child, prog) => prog == null
                        ? child
                        : Container(
                            width: 480,
                            height: 320,
                            color: t.surface3,
                            child: const Center(child: CircularProgressIndicator(strokeWidth: 2.5)),
                          ),
                    errorBuilder: (_, _, _) => Container(
                      width: 480,
                      height: 320,
                      color: t.surface3,
                      child: Icon(Icons.broken_image_outlined, size: 48, color: t.muted),
                    ),
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: 8,
            left: 12,
            right: 12,
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    widget.title ?? '',
                    style: Txt.small.copyWith(color: Colors.white, fontWeight: FontWeight.w600),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.zoom_out_map, size: 18, color: Colors.white70),
                  tooltip: '重置缩放',
                  onPressed: () => setState(() => _transform.value = Matrix4.identity()),
                ),
                IconButton(
                  icon: const Icon(Icons.close, size: 20, color: Colors.white),
                  tooltip: '关闭（Esc）',
                  onPressed: () => Navigator.pop(context),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 面板外壳：复刻 React 版 .panel（圆角卡 + 头部标题栏 + 内容区）。
class PanelShell extends StatelessWidget {
  const PanelShell({
    super.key,
    required this.title,
    required this.icon,
    this.actions,
    this.onToggleCollapse,
    this.collapsed = false,
    required this.child,
    this.headExtra,
  });

  final String title;
  final IconData icon;
  final List<Widget>? actions;
  final VoidCallback? onToggleCollapse;
  final bool collapsed;
  final Widget child;
  final Widget? headExtra;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      decoration: BoxDecoration(
        color: t.surface,
        border: Border.all(color: t.line),
        borderRadius: BorderRadius.circular(AppTokens.panelRadius),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            height: 40,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(
              color: t.surface2,
              border: Border(bottom: BorderSide(color: t.line)),
            ),
            child: Row(
              children: [
                if (onToggleCollapse != null)
                  InkWell(
                    onTap: onToggleCollapse,
                    borderRadius: BorderRadius.circular(6),
                    child: Padding(
                      padding: const EdgeInsets.all(4),
                      child: Icon(
                        collapsed ? Icons.expand_more : Icons.expand_less,
                        size: 16,
                        color: t.muted,
                      ),
                    ),
                  ),
                Icon(icon, size: 16, color: t.tealDark),
                const SizedBox(width: 8),
                Text(title, style: Txt.panelTitle.copyWith(color: t.ink)),
                const SizedBox(width: 8),
                Expanded(child: headExtra ?? const SizedBox.shrink()),
                ...?actions,
              ],
            ),
          ),
          Expanded(child: child),
        ],
      ),
    );
  }
}

/// 小圆角标签（分段卡上的各种 chip）
class ChipTag extends StatelessWidget {
  const ChipTag({super.key, required this.text, this.color, this.bg});
  final String text;
  final Color? color;
  final Color? bg;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final c = color ?? t.muted;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(
        color: bg ?? c.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(5),
      ),
      child: Text(text, style: Txt.tiny.copyWith(color: c, height: 1.3)),
    );
  }
}

/// 滚动文本块：内容变化时自动贴底（流式输出像终端一样往下滚）。
/// 原来只长在流水线详情面板里，右栏的「agent 实时输出」也要同一套观感，
/// 所以挪到公共部件里（改样式时两处一起变，不会走形）。
class StreamBox extends StatefulWidget {
  const StreamBox({super.key, required this.text, required this.color, this.maxHeight = 220});
  final String text;
  final Color color;
  /// 折叠前的最大高度（右栏里给得矮一些，免得一块就吃掉整栏）
  final double maxHeight;

  @override
  State<StreamBox> createState() => _StreamBoxState();
}

class _StreamBoxState extends State<StreamBox> {
  final ScrollController _controller = ScrollController();

  @override
  void didUpdateWidget(covariant StreamBox oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_controller.hasClients) {
          _controller.jumpTo(_controller.position.maxScrollExtent);
        }
      });
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ConstrainedBox(
      constraints: BoxConstraints(maxHeight: widget.maxHeight),
      child: SingleChildScrollView(
        controller: _controller,
        child: SelectableText(
          widget.text,
          style: Txt.tiny.copyWith(color: widget.color, height: 1.45),
        ),
      ),
    );
  }
}

/// 紧凑按钮（面板头部工具条）
class MiniButton extends StatelessWidget {
  const MiniButton({
    super.key,
    required this.label,
    this.icon,
    this.onTap,
    this.disabled = false,
    this.primary = false,
    this.tooltip,
  });
  final String label;
  final IconData? icon;
  final VoidCallback? onTap;
  final bool disabled;
  final bool primary;
  /// 悬停提示；不传就用按钮上显示的文字
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final fg = disabled
        ? t.muted.withValues(alpha: 0.5)
        : (primary ? Colors.white : t.tealDark);
    final bg = disabled
        ? t.surface3
        : (primary ? t.teal : t.tealSoft);
    return Tooltip(
      message: tooltip ?? label,
      child: Material(
        color: bg,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(7),
          side: BorderSide(color: primary ? t.teal : t.lineStrong),
        ),
        child: InkWell(
          onTap: disabled ? null : onTap,
          borderRadius: BorderRadius.circular(7),
          hoverColor: t.teal.withValues(alpha: primary ? 0.18 : 0.10),
          splashColor: t.teal.withValues(alpha: 0.22),
          child: Container(
            height: 28,
            padding: const EdgeInsets.symmetric(horizontal: 9),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (icon != null) ...[Icon(icon, size: 13, color: fg), const SizedBox(width: 4)],
                Text(label, style: Txt.small.copyWith(color: fg, fontWeight: FontWeight.w600)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
