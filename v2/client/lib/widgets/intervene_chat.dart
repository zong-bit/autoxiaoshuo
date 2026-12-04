// 「介入」聊天窗（**唯一一份实现**）：像聊天一样直接给总控（导演）说一句话，并看得到对话。
//
// 口径（不替事实说谎）：
//   · 发送走**既有**写接口 POST /api/jobs/<id>/directives（落盘一条指令，**下一轮**总控输入带上）；
//     本文件不新增任何写接口。读取只用既有只读接口：GET .../directives（「你」侧）
//     + GET .../sessions/conductor（「导演」侧），在**客户端**按时间合并成对话列表——
//     服务端因此**不新增接口、不改既有写入口径**（现有接口足够渲染对话）。
//   · 发送成功只如实说「已送达，将在下一轮交给总控」，**不说已完成**；
//     总控没在跑时如实说「当前未运行：指令已记录」——落盘、等下次续跑第一轮带上，仍能发。
//   · 「导演」的决定/调用**用人话**呈现：直接复用 session_mapper.renderSessionEntry（不在本文件另造翻译）。
//   · 顶部常显任务当前状态：总控是否运行 + 停止原因 + 待处置事项（原「介入」的信息不丢）。
//   · **轮询自适应（唯一一份实现，就在本文件）**：基准间隔＝设置 `ui.intervenePollSeconds`（默认 4 秒）；
//     窗口不可见/已关闭**不轮询**（关闭＝dispose 取消；不可见＝生命周期非 resumed 时暂停）；
//     连续若干次无新内容 → 逐级降频（基准 → 2×基准 → 15 秒封顶），一旦有新内容**立即恢复基准**。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../log_mapper.dart';
import '../models.dart';
import '../session_mapper.dart';

/// 轮询基准间隔的默认值（秒）：设置里没配/读不到时用它。
const int kIntervenePollDefaultSeconds = 4;
/// 降频封顶（秒）：无论基准多大，最慢不超过它。
const int kIntervenePollMaxSeconds = 15;

/// 对话里的一条消息：side="you"（你发的指令）/"director"（总控的回应）。
class ChatMessage {
  ChatMessage({required this.side, required this.at, required this.headline, this.detail = ''});
  final String side;
  final String at;
  final String headline;
  final String detail;

  bool get isYou => side == 'you';
}

/// 纯读合并：用户指令（directives）+ 总控回应（conductor 会话里的 assistant 决定）→ 按时间排序的对话。
/// 只做读与合并：不猜内容、不改写；director 侧的人话由 session_mapper（唯一一份翻译）给。
List<ChatMessage> buildConversation({
  required List<JobDirective> directives,
  required List<SessionEntry> conductorEntries,
}) {
  final out = <ChatMessage>[
    for (final d in directives) ChatMessage(side: 'you', at: d.at, headline: d.text),
    for (final e in conductorEntries)
      if (e.role == 'assistant') _fromConductor(e),
  ];
  out.sort((a, b) {
    final c = a.at.compareTo(b.at);
    return c != 0 ? c : a.side.compareTo(b.side); // 同一时刻：导演在前（稳定顺序）
  });
  return out;
}

ChatMessage _fromConductor(SessionEntry e) {
  final r = renderSessionEntry(agent: 'conductor', role: 'assistant', text: e.text);
  return ChatMessage(side: 'director', at: e.at, headline: r.headline, detail: r.detail);
}

/// 打开「介入」聊天窗；返回 true＝至少发送过一条指令（外层据此刷新任务数据）。
/// pollSeconds>0 时直接用它作基准间隔（测试/显式指定）；否则读设置 `ui.intervenePollSeconds`。
Future<bool> showInterveneChat(BuildContext context, Api api, Job job, {int pollSeconds = 0}) async {
  final sent = await showDialog<bool>(
    context: context,
    builder: (_) => InterveneChatDialog(api: api, job: job, pollSeconds: pollSeconds),
  );
  return sent == true;
}

class InterveneChatDialog extends StatefulWidget {
  const InterveneChatDialog({super.key, required this.api, required this.job, this.pollSeconds = 0});
  final Api api;
  final Job job;
  /// 轮询基准间隔（秒）：>0 直接用；0＝读服务端设置（默认 4）。
  final int pollSeconds;

  @override
  State<InterveneChatDialog> createState() => _InterveneChatDialogState();
}

class _InterveneChatDialogState extends State<InterveneChatDialog> with WidgetsBindingObserver {
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  Timer? _timer;
  late Job _job = widget.job;
  List<ChatMessage> _messages = const [];
  bool _loading = true;
  String _error = '';
  String _notice = '';
  bool _sending = false;
  bool _sentAny = false;

  // —— 自适应轮询状态（唯一一份实现）：基准 → 无新内容逐级降频 → 有新内容立即恢复基准 ——
  int _baseSeconds = kIntervenePollDefaultSeconds;
  int _currentSeconds = kIntervenePollDefaultSeconds;
  int _quietStreak = 0; // 连续无新内容的次数
  String _lastSig = '';
  bool _active = true; // 窗口是否可见（生命周期非 resumed 时暂停轮询）

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _bootstrap();
  }

  // 先定基准间隔（设置可配），再拉一次，再排下一轮。
  Future<void> _bootstrap() async {
    await _loadPollSeconds();
    final fresh = await _refresh();
    _adapt(fresh);
    _scheduleNext();
  }

  // 读取基准间隔：pollSeconds>0 直接用；否则读设置 ui.intervenePollSeconds；读不到如实回退默认。
  Future<void> _loadPollSeconds() async {
    int secs = widget.pollSeconds > 0 ? widget.pollSeconds : 0;
    if (secs <= 0) {
      try {
        final body = await widget.api.getSettings();
        final ui = (body['settings'] as Map?)?['ui'];
        final raw = (ui is Map) ? ui['intervenePollSeconds'] : null;
        final n = raw is num ? raw.toInt() : int.tryParse('$raw');
        if (n != null && n > 0) secs = n;
      } catch (_) {
        // 读不到设置 → 用默认（回退，不影响使用；不编假值）
      }
    }
    if (secs <= 0) secs = kIntervenePollDefaultSeconds;
    _baseSeconds = secs;
    _currentSeconds = secs;
    _quietStreak = 0;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 不可见（paused/inactive/hidden/detached）就不轮询；回到前台立刻拉一次并恢复轮询。
    final visible = state == AppLifecycleState.resumed;
    if (visible == _active) return;
    _active = visible;
    _timer?.cancel();
    if (_active) {
      _refresh().then((fresh) {
        _adapt(fresh);
        _scheduleNext();
      });
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  // 排下一轮：窗口不可见/已卸载就不排（＝不轮询）。
  void _scheduleNext() {
    _timer?.cancel();
    if (!_active || !mounted) return;
    _timer = Timer(Duration(seconds: _currentSeconds), _tick);
  }

  Future<void> _tick() async {
    final fresh = await _refresh();
    _adapt(fresh);
    _scheduleNext();
  }

  // 降频规则：有新内容 → 立即恢复基准；连续无新内容 → 基准 → 2×基准 → 15 秒封顶。
  void _adapt(bool fresh) {
    if (fresh) {
      _quietStreak = 0;
      _currentSeconds = _baseSeconds;
      return;
    }
    _quietStreak += 1;
    if (_quietStreak >= 6) {
      _currentSeconds = kIntervenePollMaxSeconds;
    } else if (_quietStreak >= 3) {
      final doubled = _baseSeconds * 2;
      _currentSeconds = doubled > kIntervenePollMaxSeconds ? kIntervenePollMaxSeconds : doubled;
    } else {
      _currentSeconds = _baseSeconds;
    }
  }

  // 拉一次：返回「本次是否有新内容」（按消息结构签名比较，不解读内容）。
  Future<bool> _refresh() async {
    try {
      final dirs = await widget.api.directives(widget.job.id);
      List<SessionEntry> entries = const [];
      try {
        entries = (await widget.api.session(widget.job.id, 'conductor')).entries;
      } on ApiException {
        entries = const []; // 还没有 conductor 会话 → 只显示「你」这一侧（如实）
      }
      var job = _job;
      try {
        job = await widget.api.job(widget.job.id);
      } on ApiException {
        // 读不到就沿用上次已知状态，不造
      }
      if (!mounted) return false;
      final messages = buildConversation(directives: dirs.items, conductorEntries: entries);
      final sig = messages.map((m) => '${m.side}|${m.at}|${m.headline}|${m.detail}').join('~');
      final fresh = sig != _lastSig;
      _lastSig = sig;
      setState(() {
        _messages = messages;
        _job = job;
        _loading = false;
        _error = '';
      });
      _scheduleScrollToBottom();
      return fresh;
    } on ApiException catch (e) {
      if (!mounted) return false;
      setState(() {
        _error = e.message;
        _loading = false;
      });
      return false;
    }
  }

  void _scheduleScrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    setState(() => _sending = true);
    try {
      final res = await widget.api.addDirective(widget.job.id, text);
      if (!mounted) return;
      final running = res['running'] == true;
      setState(() {
        _sending = false;
        _sentAny = true;
        _input.clear();
        _notice = running
            ? '已送达，将在下一轮交给总控（顶部「待处置事项」可见）'
            : '总控当前未运行：指令已记录，将在下次「继续任务」后第一轮交给总控';
      });
      await _refresh();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _sending = false;
        _notice = '发送失败：${e.message}';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return AlertDialog(
      title: Row(children: [
        const Icon(Icons.chat_outlined, size: 20),
        const SizedBox(width: 8),
        const Expanded(child: Text('与总控（导演）对话')),
      ]),
      contentPadding: const EdgeInsets.fromLTRB(20, 12, 20, 8),
      content: SizedBox(
        width: 640,
        height: 560,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          _statusHeader(scheme),
          const Divider(height: 18),
          Expanded(child: _body(scheme)),
          if (_notice.isNotEmpty) _noticeBar(scheme),
          _composer(scheme),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(_sentAny), child: const Text('关闭')),
      ],
    );
  }

  // 顶部状态：总控是否在跑 + 停止原因 + 待处置事项（原「介入」的价值，别丢）。
  Widget _statusHeader(ColorScheme scheme) {
    final stop = _job.stopReason;
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(color: scheme.surfaceContainerHighest.withValues(alpha: 0.4), borderRadius: BorderRadius.circular(6)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(_job.running ? Icons.play_circle_outline : Icons.pause_circle_outline, size: 15, color: _job.running ? scheme.primary : scheme.outline),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              _job.running ? '总控运行中：指令落盘后，下一轮总控输入会带上它' : '总控当前未运行：指令会先落盘，点「继续任务」起来后第一轮带上',
              style: TextStyle(fontSize: 12, color: _job.running ? scheme.primary : scheme.outline),
            ),
          ),
        ]),
        if (!_job.running && stop != null && stop.label.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              '停止原因：${stop.label}${stop.reason.isEmpty ? '' : ' —— ${stop.reason}'}',
              style: TextStyle(fontSize: 11.5, color: scheme.error),
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        if (_job.attention.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              '待处置事项 ${_job.attention.length} 条：${_job.attention.first.text}',
              style: TextStyle(fontSize: 11.5, color: scheme.outline),
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
            ),
          ),
      ]),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_error.isNotEmpty) {
      return Center(child: Text('读对话失败：$_error', style: TextStyle(color: scheme.error, fontSize: 12.5)));
    }
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_messages.isEmpty) {
      return Center(child: Text('还没有对话。发一句话给总控（导演）试试。', style: TextStyle(fontSize: 12.5, color: scheme.outline)));
    }
    return ListView.builder(
      key: const Key('chat-messages'),
      controller: _scroll,
      padding: const EdgeInsets.symmetric(vertical: 4),
      itemCount: _messages.length,
      itemBuilder: (context, i) => _bubble(scheme, _messages[i]),
    );
  }

  Widget _bubble(ColorScheme scheme, ChatMessage m) {
    final mine = m.isYou;
    final bg = mine ? scheme.primaryContainer : scheme.surfaceContainerHighest;
    final fg = mine ? scheme.onPrimaryContainer : scheme.onSurface;
    return Align(
      alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 460),
        margin: const EdgeInsets.symmetric(vertical: 4),
        padding: const EdgeInsets.fromLTRB(10, 7, 10, 9),
        decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(8)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(mainAxisSize: MainAxisSize.min, children: [
            Text(mine ? '你' : '导演（总控）', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: fg)),
            const SizedBox(width: 8),
            Text(formatStamp(m.at), style: TextStyle(fontSize: 10, color: scheme.outline)),
          ]),
          const SizedBox(height: 4),
          SelectableText(m.headline, style: TextStyle(fontSize: 12.5, height: 1.4, color: fg)),
          if (m.detail.isNotEmpty) ...[
            const SizedBox(height: 3),
            SelectableText(m.detail, style: TextStyle(fontSize: 11.5, height: 1.35, color: scheme.outline)),
          ],
        ]),
      ),
    );
  }

  Widget _noticeBar(ColorScheme scheme) {
    final ok = !_notice.startsWith('发送失败');
    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
      decoration: BoxDecoration(
        color: (ok ? scheme.primaryContainer : scheme.errorContainer).withValues(alpha: 0.6),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Row(children: [
        Icon(ok ? Icons.check_circle_outline : Icons.error_outline, size: 15, color: ok ? scheme.primary : scheme.error),
        const SizedBox(width: 6),
        Expanded(child: Text(_notice, style: const TextStyle(fontSize: 12))),
      ]),
    );
  }

  Widget _composer(ColorScheme scheme) {
    return Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
      Expanded(
        child: TextField(
          key: const Key('chat-input'),
          controller: _input,
          minLines: 1,
          maxLines: 4,
          textInputAction: TextInputAction.send,
          onSubmitted: (_) => _send(),
          decoration: const InputDecoration(
            hintText: '直接给总控（导演）说一句话，回车发送…',
            border: OutlineInputBorder(),
            isDense: true,
          ),
        ),
      ),
      const SizedBox(width: 8),
      FilledButton.icon(
        key: const Key('chat-send'),
        onPressed: _sending ? null : _send,
        icon: _sending
            ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
            : const Icon(Icons.send, size: 16),
        label: const Text('发送'),
      ),
    ]);
  }
}
