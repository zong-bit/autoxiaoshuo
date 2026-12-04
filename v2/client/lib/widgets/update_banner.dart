// 在线升级的界面（唯一一份）：
//   · UpdateBanner        —— 顶栏一条**不打扰**的提示：「有新版本 x.y.z（24.0 MB）」+「一键更新」/「以后再说」
//   · UpdateProgressDialog—— 「一键更新」时的下载进度（带进度条）、校验、启动安装器；失败一律如实提示 + 兜底
// 逻辑（下载/校验/安装/记忆）在 lib/update.dart；这里只负责展示与交互。
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb;

import '../update.dart';

/// 更新条：顶栏一行，不遮挡主界面；两个动作。
class UpdateBanner extends StatelessWidget {
  const UpdateBanner({
    super.key,
    required this.info,
    required this.onUpdate,
    required this.onLater,
  });

  final UpdateInfo info;
  final VoidCallback onUpdate;
  final VoidCallback onLater;

  @override
  Widget build(BuildContext context) {
    // Web 版没有安装包/自动更新——不显示 Windows 的「一键更新」。
    if (kIsWeb) return const SizedBox.shrink();
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.secondaryContainer,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 6, 10, 6),
        child: Row(children: [
          Icon(Icons.system_update_alt, size: 18, color: scheme.onSecondaryContainer),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              '有新版本 ${info.latestVersion}（${formatMb(info.latestBytes)}）',
              style: TextStyle(fontSize: 13, color: scheme.onSecondaryContainer),
            ),
          ),
          TextButton(onPressed: onLater, child: const Text('以后再说')),
          const SizedBox(width: 6),
          FilledButton.tonal(onPressed: onUpdate, child: const Text('一键更新')),
        ]),
      ),
    );
  }
}

/// 启动自检提示条（**不静默**）：把「更新似乎没生效 / 版本未知」等如实一条显示出来，
/// 能拿到安装包路径时给「打开安装包所在目录」兜底。**不设关闭按钮**——它只在真的有问题时出现，
/// 版本追上期望后自动消失（见 update.dart 的 checkUpdateApplied）。
class UpdateNoticeBanner extends StatelessWidget {
  const UpdateNoticeBanner({super.key, required this.message, this.onOpenFolder});

  final String message;
  final VoidCallback? onOpenFolder;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.errorContainer,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 6, 10, 6),
        child: Row(children: [
          Icon(Icons.warning_amber_rounded, size: 18, color: scheme.onErrorContainer),
          const SizedBox(width: 8),
          Expanded(
            child: Text(message, style: TextStyle(fontSize: 12.5, color: scheme.onErrorContainer)),
          ),
          if (onOpenFolder != null) ...[
            const SizedBox(width: 6),
            TextButton(onPressed: onOpenFolder, child: const Text('打开安装包所在目录')),
          ],
        ]),
      ),
    );
  }
}

/// 下载/校验/启动安装器的动作（可注入，便于测试）。
typedef UpdateRunner = Future<void> Function(UpdateInfo info, void Function(int received, int total) onProgress);

/// 「一键更新」对话框：跑完整更新流程（下载 → 校验 → 静默启动安装器）。
/// 成功 → 关闭对话框并返回 true（调用方据此退出客户端，让安装器完成覆盖）；
/// 失败 → 就地如实显示原因，并给两个兜底动作（打开安装包所在目录 / 手动下载），**不静默失败**。
class UpdateProgressDialog extends StatefulWidget {
  const UpdateProgressDialog({
    super.key,
    required this.info,
    required this.runner,
    required this.onOpenFolder,
    required this.onManualDownload,
  });

  final UpdateInfo info;
  final UpdateRunner runner;
  final Future<void> Function() onOpenFolder;
  final Future<void> Function() onManualDownload;

  @override
  State<UpdateProgressDialog> createState() => _UpdateProgressDialogState();
}

class _UpdateProgressDialogState extends State<UpdateProgressDialog> {
  int _received = 0;
  int _total = 0;
  String _stage = '准备下载…';
  String _error = '';

  @override
  void initState() {
    super.initState();
    _run();
  }

  Future<void> _run() async {
    try {
      setState(() => _stage = '正在下载 ${widget.info.latestVersion}…');
      await widget.runner(widget.info, (received, total) {
        if (!mounted) return;
        setState(() {
          _received = received;
          _total = total;
        });
      });
      setState(() => _stage = '校验通过，安装器已启动…');
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e';
        _stage = '更新失败';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final failed = _error.isNotEmpty;
    final progress = (!failed && _total > 0) ? (_received / _total).clamp(0.0, 1.0) : null;
    return AlertDialog(
      title: Text(failed ? '更新失败' : '更新到 ${widget.info.latestVersion}'),
      content: SizedBox(
        width: 420,
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(_stage, style: const TextStyle(fontSize: 13)),
          const SizedBox(height: 10),
          if (!failed) ...[
            LinearProgressIndicator(value: progress),
            const SizedBox(height: 8),
            Text('已下载 ${formatMb(_received)} / ${formatMb(_total)}',
                style: TextStyle(fontSize: 12, color: scheme.outline)),
          ] else ...[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: scheme.errorContainer.withValues(alpha: 0.35),
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text('原因：$_error', style: TextStyle(fontSize: 12.5, color: scheme.onErrorContainer)),
            ),
            const SizedBox(height: 8),
            Text('可点下面的兜底动作：打开下载目录，或用浏览器手动下载安装包。',
                style: TextStyle(fontSize: 12, color: scheme.outline)),
          ],
        ]),
      ),
      actions: failed
          ? [
              TextButton(onPressed: () => widget.onManualDownload(), child: const Text('手动下载')),
              TextButton(onPressed: () => widget.onOpenFolder(), child: const Text('打开安装包所在目录')),
              FilledButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('关闭')),
            ]
          : null,
    );
  }
}
