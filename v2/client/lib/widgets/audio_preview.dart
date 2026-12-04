// 「试听音频」（**唯一一份实现**）：用 media_kit 播一个音频 URL（资产集里的「音频参考」用）。
// 铁律：播不了就如实显示错误原因（不静默、不假装在放）；关窗即释放播放器。
// 由 assets_view（资产集条目）与 library_picker（选音频时试听）共用这一份，不各写一套。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';

/// 打开「试听音频」窗口。url＝音频直链（如 `/api/assets/<id>/file`）。
Future<void> showAudioPreview(BuildContext context, {required String url, required String title}) {
  return showDialog<void>(context: context, builder: (_) => _AudioPreviewDialog(url: url, title: title));
}

class _AudioPreviewDialog extends StatefulWidget {
  const _AudioPreviewDialog({required this.url, required this.title});
  final String url;
  final String title;

  @override
  State<_AudioPreviewDialog> createState() => _AudioPreviewDialogState();
}

class _AudioPreviewDialogState extends State<_AudioPreviewDialog> {
  final Player _player = Player();
  final List<StreamSubscription> _subs = [];
  bool _playing = false;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _subs.addAll([
      _player.stream.playing.listen((v) { if (mounted) setState(() => _playing = v); }),
      _player.stream.position.listen((v) { if (mounted) setState(() => _position = v); }),
      _player.stream.duration.listen((v) { if (mounted) setState(() => _duration = v); }),
      _player.stream.error.listen((v) { if (mounted) setState(() => _error = v); }),
    ]);
    _open();
  }

  Future<void> _open() async {
    try {
      await _player.open(Media(widget.url), play: true);
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
  }

  @override
  void dispose() {
    for (final s in _subs) { s.cancel(); }
    _player.dispose();
    super.dispose();
  }

  String _fmt(Duration d) {
    final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final total = _duration.inMilliseconds.toDouble();
    final pos = _position.inMilliseconds.clamp(0, _duration.inMilliseconds).toDouble();
    return AlertDialog(
      title: Row(children: [
        const Icon(Icons.graphic_eq, size: 18),
        const SizedBox(width: 8),
        Expanded(child: Text('试听：${widget.title}', style: const TextStyle(fontSize: 15), overflow: TextOverflow.ellipsis)),
      ]),
      content: SizedBox(
        width: 440,
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Slider(
            value: total > 0 ? pos.clamp(0, total) : 0,
            max: total > 0 ? total : 1,
            onChanged: total > 0 ? (v) => _player.seek(Duration(milliseconds: v.round())) : null,
          ),
          Row(children: [
            Text(_fmt(_position), style: TextStyle(fontSize: 12, color: scheme.outline)),
            const Spacer(),
            if (_duration.inMilliseconds > 0) Text(_fmt(_duration), style: TextStyle(fontSize: 12, color: scheme.outline)),
          ]),
          if (_error.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text('播放失败：$_error', style: TextStyle(fontSize: 12, color: scheme.error)),
          ],
          const SizedBox(height: 4),
          Text(widget.url, style: TextStyle(fontSize: 10.5, color: scheme.outline), maxLines: 2, overflow: TextOverflow.ellipsis),
        ]),
      ),
      actions: [
        FilledButton.tonalIcon(
          onPressed: () => _playing ? _player.pause() : _player.play(),
          icon: Icon(_playing ? Icons.pause : Icons.play_arrow, size: 18),
          label: Text(_playing ? '暂停' : '播放'),
        ),
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
      ],
    );
  }
}
