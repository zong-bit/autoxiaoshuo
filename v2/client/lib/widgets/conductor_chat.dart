// 对话窗口（人 ↔ 总控）——**唯一一份实现**：像聊天一样跟总控说话、看它**回答你**。
//
// 口径（用户 2026-10-10 定：「彻底改成对话模式」「右侧的 agent 会话给我个对话窗口」）：
//   · **真对话**，不是留言板：发出去的话走 `POST /api/jobs/<id>/directives` → 服务端**当场唤醒总控**
//     （没在跑就自动续跑），总控本轮 `say` 就是对你这句的**回答**；两条都落 `conversation.jsonl`
//     （唯一一份对话线程），本窗口只读它（`GET /api/jobs/<id>/conversation`）。
//   · 只有**总控**在这里可对话（其他子 agent 由总控去沟通，只读它们的会话）。
//   · 发送后如实在窗口里提示状态（已送达 / 总控正在想 / 已回话），**不假装已回复**。
//   · 轮询自适应（与 intervene_chat 同口径）：窗口不可见不轮询；无新内容逐级降频，有新内容立即恢复。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';

/// 轮询基准间隔（秒）。
const int kChatPollSeconds = 3;
/// 降频封顶（秒）。
const int kChatPollMaxSeconds = 15;

class ConductorChat extends StatefulWidget {
  const ConductorChat({
    super.key,
    required this.api,
    required this.jobId,
    required this.running,
    this.onSent,
  });

  final Api api;
  final String jobId;
  /// 任务当前是否在跑（决定发送后的提示措辞；不参与其它判断）。
  final bool running;
  /// 发送成功后的回调（用于主界面刷新）。
  final VoidCallback? onSent;

  @override
  State<ConductorChat> createState() => _ConductorChatState();
}

class _ConductorChatState extends State<ConductorChat> with WidgetsBindingObserver {
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();

  List<ConvMessage> _messages = const [];
  String _error = '';
  bool _sending = false;
  String _hint = '';
  Timer? _timer;
  int _intervalSec = kChatPollSeconds;
  String _sig = '';
  bool _visible = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refresh();
    _schedule();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(ConductorChat old) {
    super.didUpdateWidget(old);
    if (old.jobId != widget.jobId) {
      _messages = const [];
      _sig = '';
      _intervalSec = kChatPollSeconds;
      _refresh();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _visible = state == AppLifecycleState.resumed;
    if (_visible) { _intervalSec = kChatPollSeconds; _refresh(); }
  }

  void _schedule() {
    _timer?.cancel();
    _timer = Timer(Duration(seconds: _intervalSec), () async {
      if (!mounted) return;
      await _refresh();
      if (!mounted) return;
      _schedule();
    });
  }

  Future<void> _refresh() async {
    if (!_visible) return;
    try {
      final list = await widget.api.conversation(widget.jobId);
      final sig = list.isEmpty ? '0' : '${list.length}|${list.last.at}|${list.last.text.length}';
      if (!mounted) return;
      // 有新内容 → 恢复基准节奏；无新内容 → 逐级降频（封顶）。
      _intervalSec = sig != _sig ? kChatPollSeconds : (_intervalSec * 2).clamp(kChatPollSeconds, kChatPollMaxSeconds);
      final changed = sig != _sig;
      _sig = sig;
      setState(() {
        _messages = list;
        _error = '';
        if (changed) _hint = '';
      });
      if (changed) _jumpToBottom();
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = '读对话失败：$error');
    }
  }

  void _jumpToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    setState(() { _sending = true; _hint = ''; });
    try {
      final res = await widget.api.addDirective(widget.jobId, text);
      if (!mounted) return;
      _input.clear();
      final resumed = res['resumed'] == true;
      setState(() {
        _sending = false;
        _hint = resumed ? '已送达；总控已开始处理并会回你' : '已送达；总控本轮/下一轮会回你';
      });
      widget.onSent?.call();
      await _refresh();
    } catch (error) {
      if (!mounted) return;
      setState(() { _sending = false; _hint = '发送失败：$error'; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Expanded(
        child: _error.isNotEmpty
            ? Center(child: Text(_error, style: TextStyle(color: scheme.error, fontSize: 12)))
            : _messages.isEmpty
                ? const Center(child: Text('还没有对话。跟总控说一句话试试。', style: TextStyle(fontSize: 12)))
                : ListView.builder(
                    controller: _scroll,
                    padding: const EdgeInsets.fromLTRB(10, 10, 10, 6),
                    itemCount: _messages.length,
                    itemBuilder: (context, i) => _bubble(scheme, _messages[i]),
                  ),
      ),
      if (_hint.isNotEmpty)
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
          child: Text(_hint, style: TextStyle(fontSize: 11, color: scheme.outline)),
        ),
      const Divider(height: 1),
      Padding(
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
        child: Row(children: [
          Expanded(
            child: TextField(
              controller: _input,
              minLines: 1,
              maxLines: 4,
              textInputAction: TextInputAction.send,
              onSubmitted: (_) => _send(),
              decoration: const InputDecoration(
                hintText: '对总控说…（回车发送）',
                isDense: true,
                border: OutlineInputBorder(),
              ),
            ),
          ),
          const SizedBox(width: 8),
          FilledButton(
            onPressed: _sending ? null : _send,
            child: _sending
                ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
                : const Text('发送'),
          ),
        ]),
      ),
    ]);
  }

  Widget _bubble(ColorScheme scheme, ConvMessage m) {
    final you = m.isYou;
    return Align(
      alignment: you ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 520),
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
        decoration: BoxDecoration(
          color: you ? scheme.primaryContainer.withValues(alpha: 0.75) : scheme.surfaceContainerHighest.withValues(alpha: 0.6),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(you ? '你' : '总控', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: scheme.outline)),
          const SizedBox(height: 4),
          SelectableText(m.text, style: const TextStyle(fontSize: 12.5, height: 1.45)),
        ]),
      ),
    );
  }
}
