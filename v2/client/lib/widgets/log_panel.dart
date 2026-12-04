// 「运行日志」面板：把 log.ndjson 的每条事件用 log_mapper.dart 翻译成中文句子。
// 铁律：默认只显示中文句子（不堆原始字段名）；原始 JSON 可折叠展开核对；空/异常如实显示。
import 'package:flutter/material.dart';

import '../log_mapper.dart';

class LogDialog extends StatefulWidget {
  const LogDialog({super.key, required this.title, required this.loader});

  final String title;
  final Future<List<Map<String, dynamic>>> Function() loader;

  @override
  State<LogDialog> createState() => _LogDialogState();
}

class _LogDialogState extends State<LogDialog> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _lines = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      final lines = await widget.loader();
      setState(() {
        _lines = lines;
        _error = '';
        _loading = false;
      });
    } catch (e) {
      setState(() {
        _error = '$e';
        _loading = false;
      });
    }
  }

  Color _typeColor(String type, ColorScheme scheme) {
    switch (type) {
      case 'job':
        return scheme.tertiary;
      case 'conductor':
        return scheme.primary;
      case 'call_media':
        return scheme.secondary;
      case 'compute':
        return scheme.tertiary;
      default:
        return scheme.outline;
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 900,
        height: 700,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
            child: Row(children: [
              const Text('运行日志', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 12),
              Expanded(child: Text(widget.title, style: TextStyle(fontSize: 11.5, color: scheme.outline), overflow: TextOverflow.ellipsis)),
              TextButton.icon(
                onPressed: _loading ? null : _load,
                icon: const Icon(Icons.refresh, size: 16),
                label: const Text('刷新'),
              ),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          Expanded(child: _body(scheme)),
        ]),
      ),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: SelectableText('读不到运行日志：$_error', textAlign: TextAlign.center, style: TextStyle(color: scheme.error, fontSize: 13)),
        ),
      );
    }
    if (_lines.isEmpty) {
      return Center(child: Text('该任务还没有日志', style: TextStyle(color: scheme.outline, fontSize: 13)));
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
      itemCount: _lines.length,
      itemBuilder: (context, i) {
        final line = translateLogLine(_lines[i]);
        return _LogTile(line: line, color: _typeColor(line.type, scheme));
      },
    );
  }
}

class _LogTile extends StatefulWidget {
  const _LogTile({required this.line, required this.color});
  final LogLine line;
  final Color color;

  @override
  State<_LogTile> createState() => _LogTileState();
}

class _LogTileState extends State<_LogTile> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final l = widget.line;
    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.fromLTRB(10, 7, 10, 8),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.35),
        border: Border(left: BorderSide(color: widget.color, width: 3)),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SelectableText(l.headline, style: const TextStyle(fontSize: 12.5, height: 1.4)),
        if (l.detail.isNotEmpty) ...[
          const SizedBox(height: 3),
          SelectableText(l.detail, style: TextStyle(fontSize: 11.5, height: 1.35, color: scheme.outline)),
        ],
        if (l.hasRaw) ...[
          const SizedBox(height: 3),
          InkWell(
            onTap: () => setState(() => _open = !_open),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(_open ? Icons.expand_less : Icons.expand_more, size: 15, color: scheme.primary),
              const SizedBox(width: 3),
              Text(_open ? '收起原始日志' : '展开原始日志', style: TextStyle(fontSize: 11, color: scheme.primary)),
            ]),
          ),
          if (_open) ...[
            const SizedBox(height: 5),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(color: scheme.surface.withValues(alpha: 0.6), borderRadius: BorderRadius.circular(4)),
              child: SelectableText(l.raw, style: const TextStyle(fontSize: 11, height: 1.35, fontFamily: 'monospace')),
            ),
          ],
        ],
      ]),
    );
  }
}
