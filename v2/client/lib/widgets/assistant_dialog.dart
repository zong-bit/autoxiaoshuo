// 只读助理（用户 2026-12-03）：随时问「现在什么情况 / 这段为什么没过 / 这个产物是什么」。
//   · 服务端权限**硬限制为只读**（不挂工具，见 lib/assistant.js）：这里只是聊天窗，不做任何写操作。
//   · 问题带上当前选中的任务 id，助理据此读任务摘要；没有选中任务也能问总体情况。
//   · 历史独立存 data/_assistant/history.jsonl（与总控对话分开），打开时拉最近若干条。
import 'package:flutter/material.dart';

import '../api.dart';

class AssistantDialog extends StatefulWidget {
  const AssistantDialog({super.key, required this.api, this.jobId});

  final Api api;
  final String? jobId;

  @override
  State<AssistantDialog> createState() => _AssistantDialogState();
}

class _AssistantDialogState extends State<AssistantDialog> {
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  final List<_Msg> _messages = [];
  bool _loading = true;
  bool _sending = false;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _loadHistory();
  }

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _loadHistory() async {
    try {
      final rows = await widget.api.assistantHistory(limit: 50);
      if (!mounted) return;
      setState(() {
        for (final row in rows) {
          final q = (row['question'] ?? '').toString();
          final a = (row['answer'] ?? '').toString();
          if (q.isNotEmpty) _messages.add(_Msg(text: q, mine: true, at: (row['at'] ?? '').toString()));
          if (a.isNotEmpty) _messages.add(_Msg(text: a, mine: false, at: (row['at'] ?? '').toString()));
        }
        _loading = false;
      });
      _jumpToBottom();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '读取历史失败：$e';
      });
    }
  }

  void _jumpToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    setState(() {
      _sending = true;
      _error = '';
      _messages.add(_Msg(text: text, mine: true));
      _input.clear();
    });
    _jumpToBottom();
    try {
      final answer = await widget.api.askAssistant(text, jobId: widget.jobId ?? '');
      if (!mounted) return;
      setState(() {
        _messages.add(_Msg(text: answer.isEmpty ? '（助理没有返回内容）' : answer, mine: false));
        _sending = false;
      });
      _jumpToBottom();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '提问失败：$e';
        _sending = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 760,
        height: 620,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
              child: Row(children: [
                const Icon(Icons.support_agent, size: 20),
                const SizedBox(width: 8),
                const Text('只读助理', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                const SizedBox(width: 8),
                Text(
                  widget.jobId == null || widget.jobId!.isEmpty ? '（未选中任务：只答总体情况）' : '任务：${widget.jobId}',
                  style: TextStyle(fontSize: 12, color: scheme.outline),
                ),
                const Spacer(),
                IconButton(
                  tooltip: '关闭',
                  icon: const Icon(Icons.close, size: 20),
                  onPressed: () => Navigator.pop(context),
                ),
              ]),
            ),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _messages.isEmpty
                      ? Center(
                          child: Text(
                            '问点什么吧：例如「现在有几个任务在跑」「第 12 段为什么还没出片」',
                            style: TextStyle(fontSize: 13, color: scheme.outline),
                          ),
                        )
                      : ListView.builder(
                          controller: _scroll,
                          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                          itemCount: _messages.length,
                          itemBuilder: (_, i) {
                            final m = _messages[i];
                            return Align(
                              alignment: m.mine ? Alignment.centerRight : Alignment.centerLeft,
                              child: Container(
                                margin: const EdgeInsets.symmetric(vertical: 4),
                                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                                constraints: const BoxConstraints(maxWidth: 580),
                                decoration: BoxDecoration(
                                  color: m.mine ? scheme.primaryContainer : scheme.surfaceContainerHighest,
                                  borderRadius: BorderRadius.circular(10),
                                ),
                                child: SelectableText(
                                  m.text,
                                  style: const TextStyle(fontSize: 13, height: 1.45),
                                ),
                              ),
                            );
                          },
                        ),
            ),
            if (_sending) const LinearProgressIndicator(minHeight: 2),
            if (_error.isNotEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Text(_error, style: TextStyle(fontSize: 12, color: scheme.error)),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
              child: Row(children: [
                Expanded(
                  child: TextField(
                    controller: _input,
                    minLines: 1,
                    maxLines: 4,
                    enabled: !_sending,
                    decoration: const InputDecoration(
                      hintText: '只读：助理不会改任何东西；回车发送',
                      isDense: true,
                      border: OutlineInputBorder(),
                    ),
                    onSubmitted: (_) => _send(),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton.icon(
                  onPressed: _sending ? null : _send,
                  icon: const Icon(Icons.send, size: 18),
                  label: const Text('发送'),
                ),
              ]),
            ),
          ],
        ),
      ),
    );
  }
}

class _Msg {
  _Msg({required this.text, required this.mine, this.at = ''});
  final String text;
  final bool mine;
  final String at;
}
