// 助理（用户 2026-12-03；2026-12-04 升级）：问「现在什么情况 / 这段为什么没过 / 这个产物是什么」。
//   · 服务端权限：**只读任务目录 + 只能给总控发人工指令**（send_directive）；不能改产物/设置/跑工序。
//   · 展示与一般 AI 工具一致：思考过程（可展开）、工具调用记录、统计（总 token / 缓存命中 / 轮次 /
//     输出速度 / 上下文占用；上下文按字符近似，与后端同一口径）。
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
          if (a.isNotEmpty) {
            _messages.add(_Msg(
              text: a,
              mine: false,
              at: (row['at'] ?? '').toString(),
              reasoning: (row['reasoning'] ?? '').toString(),
              toolCalls: _asMaps(row['toolCalls']),
              stats: _asMap(row['stats']),
            ));
          }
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

  static List<Map<String, dynamic>> _asMaps(dynamic raw) =>
      ((raw as List?) ?? const []).map((e) => Map<String, dynamic>.from(e as Map)).toList();

  static Map<String, dynamic> _asMap(dynamic raw) =>
      raw is Map ? Map<String, dynamic>.from(raw) : <String, dynamic>{};

  void _jumpToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  DateTime _lastJump = DateTime.fromMillisecondsSinceEpoch(0);

  // 流式增量可能很密：滚动节流到 120ms，避免每个 token 都排队一帧。
  void _streamJump() {
    final now = DateTime.now();
    if (now.difference(_lastJump).inMilliseconds < 120) return;
    _lastJump = now;
    _jumpToBottom();
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    final live = _Msg(text: '', mine: false);
    setState(() {
      _sending = true;
      _error = '';
      _messages.add(_Msg(text: text, mine: true));
      _messages.add(live);
      _input.clear();
    });
    _jumpToBottom();
    var events = 0;
    try {
      await for (final ev in widget.api.askAssistantStream(text, jobId: widget.jobId ?? '')) {
        if (!mounted) break;
        events += 1;
        final type = (ev['type'] ?? '').toString();
        if (type == 'delta') {
          live.text += (ev['content'] ?? '').toString();
          live.reasoning += (ev['reasoning'] ?? '').toString();
          setState(() {});
          _streamJump();
        } else if (type == 'tool') {
          final tool = (ev['tool'] ?? '').toString();
          final args = _asMap(ev['args']);
          if ((ev['phase'] ?? '') == 'start') {
            live.toolCalls.add({'tool': tool, 'args': args, 'ok': true, 'error': ''});
          } else {
            final idx = live.toolCalls.lastIndexWhere((c) => (c['tool'] ?? '').toString() == tool);
            if (idx >= 0) {
              live.toolCalls[idx] = <String, dynamic>{
                ...live.toolCalls[idx],
                'ok': ev['ok'] == true,
                'error': (ev['error'] ?? '').toString(),
              };
            }
          }
          setState(() {});
          _streamJump();
        } else if (type == 'done') {
          final answer = (ev['answer'] ?? '').toString();
          if (answer.isNotEmpty) live.text = answer;
          final fullReasoning = (ev['reasoning'] ?? '').toString();
          if (fullReasoning.length > live.reasoning.length) live.reasoning = fullReasoning;
          if (ev['toolCalls'] is List) {
            live.toolCalls
              ..clear()
              ..addAll(_asMaps(ev['toolCalls']));
          }
          live.stats = _asMap(ev['stats']);
          if (ev['ok'] == false) _error = (ev['error'] ?? '助理调用失败').toString();
          if (live.text.trim().isEmpty) live.text = '（助理没有返回内容）';
          setState(() => _sending = false);
          _jumpToBottom();
        } else if (type == 'error') {
          _error = '提问失败：${ev['error'] ?? '未知错误'}';
        }
      }
      if (!mounted) return;
      // 老服务端没有 SSE 路由（或一条事件都没收到）→ 回退普通提问。
      if (events == 0) {
        final body = await widget.api.askAssistant(text, jobId: widget.jobId ?? '');
        if (!mounted) return;
        live.text = (body['answer'] ?? '').toString().isEmpty ? '（助理没有返回内容）' : (body['answer'] ?? '').toString();
        live.reasoning = (body['reasoning'] ?? '').toString();
        live.toolCalls
          ..clear()
          ..addAll(_asMaps(body['toolCalls']));
        live.stats = _asMap(body['stats']);
        setState(() => _sending = false);
        _jumpToBottom();
      } else if (live.text.trim().isEmpty && _error.isEmpty) {
        live.text = '（助理没有返回内容）';
        setState(() {});
      }
      // 连接提前结束（没收到 done）也要把"发送中"收掉，别让进度条一直转。
      if (_sending) setState(() => _sending = false);
    } catch (e) {
      if (!mounted) return;
      // 老服务端没有 /ask/stream（404/405）：回退普通提问；一条增量都没收到才回退，
      //   避免 send_directive 中途断线被重发成两条指令。
      if (events == 0 && e is ApiException && e.message.contains('HTTP 4')) {
        try {
          final body = await widget.api.askAssistant(text, jobId: widget.jobId ?? '');
          if (!mounted) return;
          live.text = (body['answer'] ?? '').toString().isEmpty ? '（助理没有返回内容）' : (body['answer'] ?? '').toString();
          live.reasoning = (body['reasoning'] ?? '').toString();
          live.toolCalls
            ..clear()
            ..addAll(_asMaps(body['toolCalls']));
          live.stats = _asMap(body['stats']);
          setState(() => _sending = false);
          _jumpToBottom();
          return;
        } catch (_) {
          // 回退也失败：走下面的错误提示
        }
      }
      setState(() {
        _error = '提问失败：$e';
        _sending = false;
        if (live.text.trim().isEmpty) live.text = '（没有收到回复：$_error）';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 860,
        height: 700,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
              child: Row(children: [
                const Icon(Icons.support_agent, size: 20),
                const SizedBox(width: 8),
                const Text('助理', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    widget.jobId == null || widget.jobId!.isEmpty
                        ? '（未选中任务：只答总体情况；读文件/发指令需先选任务）'
                        : '任务：${widget.jobId} · 只读任务目录，可给总控发指令',
                    style: TextStyle(fontSize: 12, color: scheme.outline),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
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
                            '问点什么吧：例如「现在有几个任务在跑」「第 12 段为什么还没出片」\n'
                            '要重做某段/改提示词，直接跟助理说，它会转达总控（send_directive）。',
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 13, color: scheme.outline, height: 1.6),
                          ),
                        )
                      : ListView.builder(
                          controller: _scroll,
                          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                          itemCount: _messages.length,
                          itemBuilder: (_, i) => _bubble(context, scheme, _messages[i]),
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
                      hintText: '问情况 / 让助理把要求转达总控；回车发送',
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

  Widget _bubble(BuildContext context, ColorScheme scheme, _Msg m) {
    if (m.mine) {
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 4),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          constraints: const BoxConstraints(maxWidth: 620),
          decoration: BoxDecoration(
            color: scheme.primaryContainer,
            borderRadius: BorderRadius.circular(10),
          ),
          child: SelectableText(m.text, style: const TextStyle(fontSize: 13, height: 1.45)),
        ),
      );
    }
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 4),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        constraints: const BoxConstraints(maxWidth: 700),
        decoration: BoxDecoration(
          color: scheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SelectableText(m.text, style: const TextStyle(fontSize: 13, height: 1.5)),
          if (m.reasoning.trim().isNotEmpty) _reasoningBlock(context, scheme, m.reasoning),
          if (m.toolCalls.isNotEmpty) _toolCallsBlock(scheme, m.toolCalls),
          if (m.stats.isNotEmpty) _statsBlock(scheme, m.stats),
        ]),
      ),
    );
  }

  // 思考过程：默认收起，点开看全文（只读）。
  Widget _reasoningBlock(BuildContext context, ColorScheme scheme, String reasoning) {
    return Theme(
      data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
      child: ExpansionTile(
        tilePadding: const EdgeInsets.symmetric(horizontal: 0),
        childrenPadding: const EdgeInsets.only(bottom: 8),
        dense: true,
        leading: Icon(Icons.psychology_outlined, size: 16, color: scheme.outline),
        title: Text('思考过程（${reasoning.length} 字）', style: TextStyle(fontSize: 12, color: scheme.outline)),
        children: [
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: scheme.surface,
              borderRadius: BorderRadius.circular(8),
            ),
            child: SelectableText(reasoning, style: TextStyle(fontSize: 12, height: 1.5, color: scheme.onSurfaceVariant)),
          ),
        ],
      ),
    );
  }

  // 工具调用：一行一个，带成功/失败与参数摘要。
  Widget _toolCallsBlock(ColorScheme scheme, List<Map<String, dynamic>> calls) {
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('工具调用（${calls.length} 次）', style: TextStyle(fontSize: 12, color: scheme.outline, fontWeight: FontWeight.w600)),
        const SizedBox(height: 4),
        for (final c in calls)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Icon(
                c['ok'] == true ? Icons.check_circle_outline : Icons.error_outline,
                size: 14,
                color: c['ok'] == true ? scheme.primary : scheme.error,
              ),
              const SizedBox(width: 5),
              Expanded(
                child: SelectableText(
                  _toolCallText(c),
                  style: TextStyle(fontSize: 11.5, color: c['ok'] == true ? scheme.onSurface : scheme.error, height: 1.4),
                ),
              ),
            ]),
          ),
      ]),
    );
  }

  String _toolCallText(Map<String, dynamic> c) {
    final tool = (c['tool'] ?? '').toString();
    final args = c['args'];
    final err = (c['error'] ?? '').toString();
    String argText = '';
    if (args is Map && args.isNotEmpty) {
      final parts = <String>[];
      args.forEach((k, v) {
        final s = v is String ? v : v.toString();
        parts.add('$k=${s.length > 60 ? '${s.substring(0, 60)}…' : s}');
      });
      argText = parts.join(', ');
    }
    return argText.isEmpty ? '$tool${err.isEmpty ? '' : '（$err）'}' : '$tool($argText)${err.isEmpty ? '' : '（$err）'}';
  }

  // 统计：总 token / 缓存命中 / 对话轮次 / 输出速度 / 上下文占用（字符近似）。
  Widget _statsBlock(ColorScheme scheme, Map<String, dynamic> s) {
    final chips = <String>[];
    final total = _num(s['totalTokens']);
    final prompt = _num(s['promptTokens']);
    final completion = _num(s['completionTokens']);
    if (total > 0 || prompt > 0 || completion > 0) {
      chips.add('总 token ${_fmtInt(total)}（输入 ${_fmtInt(prompt)} / 输出 ${_fmtInt(completion)}）');
    }
    final hit = _numDouble(s['cacheHitRate']);
    chips.add('缓存命中 ${(hit * 100).toStringAsFixed(1)}%');
    final turns = _num(s['turns']);
    if (turns > 0) chips.add('对话轮次 ${_fmtInt(turns)}');
    final speed = _numDouble(s['outputTokensPerSec']);
    if (speed > 0) chips.add('输出 ${speed.toStringAsFixed(1)} tok/s');
    final usage = _numDouble(s['contextUsage']);
    final used = _num(s['contextUsedChars']);
    final limit = _num(s['contextLimitChars']);
    if (limit > 0) {
      chips.add('上下文 ${(usage * 100).toStringAsFixed(1)}%（${_fmtInt(used)}/${_fmtInt(limit)} 字符）');
    }
    final rounds = _num(s['toolRounds']);
    if (rounds > 0) chips.add('工具轮数 ${_fmtInt(rounds)}');
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Wrap(spacing: 6, runSpacing: 4, children: [
        for (final text in chips)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
            decoration: BoxDecoration(
              color: scheme.surface,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(text, style: TextStyle(fontSize: 10.5, color: scheme.outline)),
          ),
      ]),
    );
  }

  static int _num(dynamic v) => v is num ? v.toInt() : int.tryParse('$v') ?? 0;

  static double _numDouble(dynamic v) => v is num ? v.toDouble() : double.tryParse('$v') ?? 0;

  static String _fmtInt(int v) {
    final s = v.toString();
    final buf = StringBuffer();
    for (var i = 0; i < s.length; i++) {
      if (i > 0 && (s.length - i) % 3 == 0) buf.write(',');
      buf.write(s[i]);
    }
    return buf.toString();
  }
}

class _Msg {
  _Msg({
    required this.text,
    required this.mine,
    this.at = '',
    this.reasoning = '',
    this.toolCalls = const [],
    this.stats = const {},
  });
  // 流式回复会就地追加正文/思考/工具调用，所以这几个是可变的（其余展示字段不变）。
  String text;
  final bool mine;
  final String at;
  String reasoning;
  List<Map<String, dynamic>> toolCalls;
  Map<String, dynamic> stats;
}
