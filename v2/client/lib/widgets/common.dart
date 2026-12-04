// 通用小部件：空/异常提示、进度状态灯、步骤条。
// 铁律：空的就说空、错的就说错——所有空态都给出明确文案，不留白屏。
import 'package:flutter/material.dart';

/// 空态 / 异常态统一外观：图标 + 主文案 + 可选副文案。
class EmptyNotice extends StatelessWidget {
  const EmptyNotice(this.text, {super.key, this.detail = '', this.icon = Icons.inbox_outlined, this.color});
  final String text;
  final String detail;
  final IconData icon;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final c = color ?? Theme.of(context).colorScheme.outline;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 40, color: c),
            const SizedBox(height: 10),
            Text(text, textAlign: TextAlign.center, style: TextStyle(color: c, fontSize: 14, fontWeight: FontWeight.w600)),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: 6),
              SelectableText(detail, textAlign: TextAlign.center, style: TextStyle(color: c, fontSize: 12)),
            ],
          ],
        ),
      ),
    );
  }
}

/// 网络图片（缩略图）——**唯一一份**实现，全客户端所有 `Image.network` 都走这里。
/// 铁律：**不许静默留白**——加载中显示加载态；失败**如实**显示「图片加载失败」+ 该图 URL（截断）+ 错误原因。
/// 注：加载态**不用动画**（避免在 `pumpAndSettle` 的测试里无限调度帧）。
class NetworkImageBox extends StatelessWidget {
  const NetworkImageBox(this.url, {super.key, this.fit = BoxFit.cover, this.cacheWidth, this.fullResolution = false});
  final String url;
  final BoxFit fit;

  /// 解码宽度（逻辑像素×2 即可）：缩略图**必须给**——原图 1.4MB/1500px，
  /// 一次铺几十张会把画布卡死（用户 2026-10-21「画布卡台了」）。给 null＝按原图解码（大图查看用）。
  final int? cacheWidth;

  /// true＝要看原图（灯箱/大图查看）：不改写成缩略图、不限制解码宽度。
  final bool fullResolution;

  /// URL 截断（默认保留前 96 字符），用于在窄容器里也能看清是哪张图失败。
  static String shorten(String url, [int max = 96]) =>
      url.length <= max ? url : '${url.substring(0, max)}…';

  /// `/media/<job>/<rel>?v=…` → `/thumb/<job>/<rel>?v=…&w=<宽>`。
  /// 为什么在客户端改：一个入口覆盖所有缩略图（画布/卡片/分段/资产），不用每个调用点各写一遍。
  /// 非 /media 的 URL（如资产库 assetFileUrl）原样返回。
  static String thumbUrlOf(String url, int width) {
    final i = url.indexOf('/media/');
    if (i < 0) return url;
    final q = url.indexOf('?');
    final head = '${url.substring(0, i)}/thumb/${url.substring(i + '/media/'.length, q < 0 ? url.length : q)}';
    final query = q < 0 ? '' : url.substring(q + 1);
    final merged = [if (query.isNotEmpty) query, 'w=$width'].join('&');
    return '$head?$merged';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return LayoutBuilder(builder: (context, box) {
      final dpr = MediaQuery.of(context).devicePixelRatio;
      // 没有显式 cacheWidth 时，按**实际显示宽度**取缩略图（避免小格子拉 1.4MB 原图）。
      final hinted = cacheWidth ?? (box.maxWidth.isFinite && box.maxWidth > 0 ? (box.maxWidth * dpr).round() : 320);
      final width = hinted.clamp(64, 1600);
      final src = fullResolution ? url : thumbUrlOf(url, width);
      return Image.network(
        src,
        fit: fit,
        cacheWidth: fullResolution ? null : width,
        loadingBuilder: (context, child, progress) {
          if (progress == null) return child;
          final total = progress.expectedTotalBytes;
          final got = progress.cumulativeBytesLoaded;
          final pct = (total != null && total > 0) ? '${(got * 100 / total).toStringAsFixed(0)}%' : '';
          return Container(
            color: scheme.surfaceContainerHighest,
            alignment: Alignment.center,
            padding: const EdgeInsets.all(4),
            child: SingleChildScrollView(
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Text('加载中…$pct', style: TextStyle(fontSize: 10, color: scheme.outline), textAlign: TextAlign.center),
                const SizedBox(height: 2),
                Text(shorten(url, 64), style: TextStyle(fontSize: 8, color: scheme.outline), textAlign: TextAlign.center),
              ]),
            ),
          );
        },
        errorBuilder: (context, error, stack) => Container(
          color: scheme.errorContainer,
          alignment: Alignment.center,
          padding: const EdgeInsets.all(4),
          child: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              Text('图片加载失败', style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: scheme.onErrorContainer), textAlign: TextAlign.center),
              const SizedBox(height: 2),
              Text(shorten(url), style: TextStyle(fontSize: 8, color: scheme.onErrorContainer), textAlign: TextAlign.center),
              const SizedBox(height: 2),
              Text('$error', style: TextStyle(fontSize: 8, color: scheme.onErrorContainer), textAlign: TextAlign.center),
            ]),
          ),
        ),
      );
    });
  }
}

/// 状态灯：颜色 + 小圆点。
class StatusDot extends StatelessWidget {
  const StatusDot({super.key, required this.color, this.size = 10});
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
  }
}

/// 四个步骤：已分段 / 已细化 / 已出图 / 已出片（+尾帧）。达成＝实心色，未达成＝灰。
class StepChips extends StatelessWidget {
  const StepChips({super.key, required this.stage});
  final String stage;

  static const _order = ['segmented', 'refined', 'images', 'video'];
  static const _labels = {'segmented': '已分段', 'refined': '已细化', 'images': '已出图', 'video': '已出片'};

  int get _reached {
    switch (stage) {
      case 'refined':
        return 1;
      case 'images':
        return 2;
      case 'video':
      case 'tail':
        return 3;
      default:
        return 0; // segmented
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final out = <Widget>[];
    for (var i = 0; i < _order.length; i += 1) {
      final on = i <= _reached;
      out.add(Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: on ? scheme.primaryContainer : scheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          StatusDot(color: on ? scheme.primary : scheme.outlineVariant, size: 7),
          const SizedBox(width: 5),
          Text(_labels[_order[i]]!, style: TextStyle(fontSize: 11, color: on ? scheme.onPrimaryContainer : scheme.outline)),
        ]),
      ));
      if (i < _order.length - 1) out.add(const SizedBox(width: 4));
    }
    return Wrap(spacing: 2, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: out);
  }
}

/// 会话角色配色（区分 system/user/assistant/fact/summary）。
class RoleStyle {
  static const Map<String, String> label = {
    'system': 'system', 'user': 'user', 'assistant': 'assistant', 'fact': 'fact', 'summary': 'summary',
  };

  static Color color(String role, ColorScheme scheme) {
    switch (role) {
      case 'system':
        return scheme.tertiary;
      case 'assistant':
        return scheme.primary;
      case 'fact':
        return scheme.secondary;
      case 'summary':
        return scheme.error;
      default:
        return scheme.outline;
    }
  }
}
