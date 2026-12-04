// 服务端地址编辑器（**唯一一份 UI**）：顶栏入口与设置面板入口都走这里。
//   · 顶栏入口：main.dart 的 _editServer() → showServerAddressDialog(...)
//   · 设置面板入口：ServerAddressCard 的「修改」→ 同一个回调（main.dart 的 _editServer）
// 校验 + 落盘只在 lib/server_address.dart 一处；本文件只做展示与交互，非法即**当场说明原因**、不静默吞。
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb;

import '../server_address.dart';

/// 打开「服务端地址」对话框。用户保存成功 → 返回**新的** ServerAddressState；取消 → null。
Future<ServerAddressState?> showServerAddressDialog(BuildContext context, ServerAddressState state) {
  return showDialog<ServerAddressState>(
    context: context,
    builder: (_) => ServerAddressDialog(state: state),
  );
}

class ServerAddressDialog extends StatefulWidget {
  const ServerAddressDialog({super.key, required this.state});
  final ServerAddressState state;

  @override
  State<ServerAddressDialog> createState() => _ServerAddressDialogState();
}

class _ServerAddressDialogState extends State<ServerAddressDialog> {
  late final TextEditingController _controller = TextEditingController(text: widget.state.current);
  late final TextEditingController _token = TextEditingController(text: widget.state.token);
  late final TextEditingController _serverDir = TextEditingController(text: widget.state.serverDir);
  late final TextEditingController _nodePath = TextEditingController(text: widget.state.nodePath);
  late String _serverMode = widget.state.serverMode;
  late List<String> _recent = List.of(widget.state.recent);
  String _message = '';
  bool _isError = false;
  bool _saving = false;

  @override
  void dispose() {
    _controller.dispose();
    _token.dispose();
    _serverDir.dispose();
    _nodePath.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final raw = _controller.text;
    final reason = validateServerAddress(raw);
    if (reason != null) {
      setState(() {
        _message = '地址不合法：$reason';
        _isError = true;
      });
      return;
    }
    setState(() {
      _saving = true;
      _message = '';
    });
    try {
      final next = await saveServerAddress(
        raw,
        token: _token.text.trim(),
        serverMode: _serverMode,
        serverDir: _serverDir.text.trim(),
        nodePath: _nodePath.text.trim(),
      );
      if (!mounted) return;
      Navigator.pop(context, next);
    } on ServerAddressException catch (e) {
      setState(() {
        _message = '地址不合法：${e.message}';
        _isError = true;
        _saving = false;
      });
    } catch (e) {
      setState(() {
        _message = '保存失败：$e';
        _isError = true;
        _saving = false;
      });
    }
  }

  Future<void> _deleteRecent(String base) async {
    final next = await removeRecentAddress(base);
    if (!mounted) return;
    setState(() => _recent = next.recent);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return AlertDialog(
      title: const Text('服务端地址'),
      content: SizedBox(
        width: 460,
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(
            '当前：${widget.state.current}（来源：${sourceLabelOf(widget.state.source)}）'
            '${widget.state.note.isEmpty ? '' : '　—　${widget.state.note}'}',
            style: TextStyle(fontSize: 12, color: scheme.outline),
          ),
          const SizedBox(height: 12),
          Row(children: [
            Expanded(
              child: TextField(
                controller: _controller,
                autofocus: true,
                decoration: const InputDecoration(
                  labelText: '服务端地址（http:// 或 https:// 开头，端口可省）',
                  hintText: '例如 http://127.0.0.1:8790',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
                onSubmitted: (_) => _save(),
              ),
            ),
            const SizedBox(width: 8),
            DropdownButton<String>(
              hint: const Text('最近使用', style: TextStyle(fontSize: 13)),
              value: null,
              items: [
                for (final r in _recent)
                  DropdownMenuItem<String>(value: r, child: Text(r, style: const TextStyle(fontSize: 13))),
              ],
              onChanged: _recent.isEmpty
                  ? null
                  : (v) => setState(() {
                        if (v != null) _controller.text = v;
                      }),
            ),
          ]),
          const SizedBox(height: 10),
          TextField(
            controller: _token,
            obscureText: false,
            decoration: const InputDecoration(
              labelText: '访问令牌（可选；服务端设置了 security.apiToken 才需要）',
              hintText: '留空＝不校验（本机/受信内网）',
              isDense: true,
              border: OutlineInputBorder(),
            ),
          ),
          if (!kIsWeb) ...[
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              initialValue: _serverMode,
              decoration: const InputDecoration(
                labelText: '服务端启动方式（桌面端）',
                isDense: true,
                border: OutlineInputBorder(),
              ),
              items: const [
                DropdownMenuItem(value: 'attach', child: Text('只连接（服务端已由别处启动）')),
                DropdownMenuItem(value: 'spawn', child: Text('自动拉起（连不上时启动本机服务端）')),
              ],
              onChanged: (v) => setState(() => _serverMode = v ?? 'attach'),
            ),
            if (_serverMode == 'spawn') ...[
              const SizedBox(height: 8),
              TextField(
                controller: _serverDir,
                decoration: const InputDecoration(
                  labelText: '服务端目录（含 lib/server.js）',
                  hintText: '例如 E:\\autoxiaoshuo\\v2',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _nodePath,
                decoration: const InputDecoration(
                  labelText: 'node 可执行文件（留空＝PATH 里的 node）',
                  hintText: '例如 C:\\Program Files\\nodejs\\node.exe',
                  isDense: true,
                  border: OutlineInputBorder(),
                ),
              ),
            ],
          ],
          if (_recent.isNotEmpty) ...[
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: Text('最近使用（点选填入；点 × 删除该条）：', style: TextStyle(fontSize: 11, color: scheme.outline)),
            ),
            const SizedBox(height: 4),
            Wrap(
              spacing: 6,
              runSpacing: 4,
              children: [
                for (final r in _recent)
                  InputChip(
                    label: Text(r, style: const TextStyle(fontSize: 12)),
                    onPressed: () => setState(() => _controller.text = r),
                    onDeleted: () => _deleteRecent(r),
                    deleteButtonTooltipMessage: '从最近使用中删除',
                  ),
              ],
            ),
          ],
          if (_message.isNotEmpty) ...[
            const SizedBox(height: 10),
            Text(_message, style: TextStyle(fontSize: 12, color: _isError ? scheme.error : scheme.primary)),
          ],
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
        FilledButton(
          onPressed: _saving ? null : _save,
          child: Text(_saving ? '保存中…' : '保存并重连'),
        ),
      ],
    );
  }
}

/// 设置面板里的「服务端地址」卡片：显示当前地址与来源；「修改」走与顶栏**同一份**实现。
class ServerAddressCard extends StatelessWidget {
  const ServerAddressCard({super.key, required this.address, required this.source, this.onEdit});

  final String address;
  final String source;
  final Future<void> Function()? onEdit;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final saved = source == kSourceSaved;
    return Card(
      margin: const EdgeInsets.fromLTRB(8, 10, 8, 2),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
        child: Row(children: [
          Icon(Icons.dns_outlined, size: 18, color: scheme.primary),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('服务端地址', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
              const SizedBox(height: 2),
              Row(children: [
                Flexible(child: SelectableText(address, style: const TextStyle(fontSize: 12.5))),
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(
                    color: (saved ? scheme.primary : scheme.outline).withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    '来源：${sourceLabelOf(source)}',
                    style: TextStyle(fontSize: 10, color: saved ? scheme.primary : scheme.outline),
                  ),
                ),
              ]),
              const SizedBox(height: 2),
              Text('客户端本地保存（%APPDATA%/H3剧情工作台_v2/server_address.json），与服务端设置无关。',
                  style: TextStyle(fontSize: 11, color: scheme.outline)),
            ]),
          ),
          TextButton.icon(
            onPressed: onEdit == null ? null : () => onEdit!(),
            icon: const Icon(Icons.edit_outlined, size: 16),
            label: const Text('修改'),
          ),
        ]),
      ),
    );
  }
}
