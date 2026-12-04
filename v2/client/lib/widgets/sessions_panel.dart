// 会话面板：左侧 agent 列表（可切换），右侧该 agent 的完整会话流。
// 区分 system/user/assistant/fact/summary，显示时间与字数；空/异常如实显示。
//
// 展示规则（用户定）：
//   · 隐藏 role=system 的正文（那是系统注入的提示词），但**如实**留一行"已省略 N 条系统注入内容"；
//   · 每条消息显示**谁发的**：system→「系统」；子 agent 的 user 消息→「导演」（由导演/总控下达）；
//     总控自己的 user 消息按结构分「用户 / 工具结果 / 系统注入」；assistant→该 agent 的中文名（映射在 lib/names.dart 一处）；
//   · assistant / 工具结果按类型渲染成**人话摘要**（映射实现只在 lib/session_mapper.dart 一处），主视图不出现裸 JSON；
//   · 原始内容默认折叠，可一键展开核对——不替事实说谎、也不假装看不见；
//   · **只在有新消息时追加**：消息条以 (条数+内容长度) 作 key，未变的分区不重建；纯补新消息时**保持滚动位置**。
//
// 滚动口径（用户定）：
//   · 打开某个 agent 会话 **默认停在最新一条（底部）**；
//   · 有新消息时**自动跟随到底部**（保持"看最新"）；
//   · 用户手动往上翻 → **停跟随**，并显示「↓ 回到最新」按钮；
//   · 用户自己回到最底部 / 点「回到最新」→ **恢复跟随**。
import 'package:flutter/material.dart';

import '../api.dart';
import '../log_mapper.dart';
import '../models.dart';
import '../names.dart';
import '../session_mapper.dart';
import 'common.dart';
import 'conductor_chat.dart';

/// 判定「在底部」的容差（像素）：小于它视作贴底。
const double _kBottomEpsilon = 24;

class SessionsPanel extends StatefulWidget {
  const SessionsPanel({
    super.key,
    required this.hasJob,
    required this.agents,
    required this.selectedAgent,
    required this.entries,
    required this.agentsLoading,
    required this.agentsError,
    required this.entriesLoading,
    required this.entriesError,
    required this.onSelectAgent,
    required this.onRefresh,
    this.api,
    this.jobId,
    this.jobRunning = false,
    this.onSent,
  });

  final bool hasJob;
  final List<AgentInfo> agents;
  final String? selectedAgent;
  final List<SessionEntry> entries;
  final bool agentsLoading;
  final String agentsError;
  final bool entriesLoading;
  final String entriesError;
  final ValueChanged<AgentInfo> onSelectAgent;
  final VoidCallback onRefresh;
  /// 对话窗口（选中**总控**时用）：需要 api + 任务 id；缺省则退回只读会话（不崩）。
  final Api? api;
  final String? jobId;
  final bool jobRunning;
  final VoidCallback? onSent;

  @override
  State<SessionsPanel> createState() => _SessionsPanelState();
}

class _SessionsPanelState extends State<SessionsPanel> {
  final ScrollController _scroll = ScrollController();

  // 是否跟随最新（true＝自动停到底部）；用户上翻暂停，回到底部/点按钮恢复。
  bool _follow = true;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    _scheduleJumpToBottom(); // 打开即停到最新一条
  }

  @override
  void didUpdateWidget(SessionsPanel old) {
    super.didUpdateWidget(old);
    final agentChanged = old.selectedAgent != widget.selectedAgent;
    if (agentChanged) _follow = true; // 换 agent：重新默认看最新
    if (agentChanged || _entriesSig(old.entries) != _entriesSig(widget.entries)) {
      if (_follow) _scheduleJumpToBottom(); // 有新消息 → 跟随到底部
    }
  }

  @override
  void dispose() {
    _scroll.removeListener(_onScroll);
    _scroll.dispose();
    super.dispose();
  }

  // 结构签名（条数 + 末条角色/时间/长度）：只判"有没有新消息"，不解读内容。
  static String _entriesSig(List<SessionEntry> entries) {
    if (entries.isEmpty) return '0';
    final last = entries.last;
    return '${entries.length}|${last.role}|${last.at}|${last.text.length}';
  }

  // 用户滚动 → 贴底则恢复跟随；离开底部则停跟随（程序化 jumpTo 也是"贴底"→ 不误判）。
  void _onScroll() {
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    if (!position.hasContentDimensions) return;
    final atBottom = position.maxScrollExtent - position.pixels <= _kBottomEpsilon;
    if (atBottom == _follow) return;
    setState(() => _follow = atBottom);
  }

  void _scheduleJumpToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  void _jumpToBottomNow() {
    if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
    if (!_follow) setState(() => _follow = true);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 8, 6),
        child: Row(children: [
          const Text('智能体会话', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 15)),
          if (widget.agentsLoading) ...[
            const SizedBox(width: 10),
            const SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2)),
          ],
          const Spacer(),
          IconButton(icon: const Icon(Icons.refresh, size: 18), tooltip: '刷新会话', onPressed: widget.onRefresh),
        ]),
      ),
      const Divider(height: 1),
      Expanded(
        child: !widget.hasJob
            ? const EmptyNotice('请选择一个任务', detail: '选中任务后这里显示该任务下每个智能体的会话', icon: Icons.forum_outlined)
            : Row(children: [
                SizedBox(width: 168, child: _agentList(context, scheme)),
                const VerticalDivider(width: 1),
                Expanded(child: _messages(context, scheme)),
              ]),
      ),
    ]);
  }

  Widget _agentList(BuildContext context, ColorScheme scheme) {
    if (widget.agentsError.isNotEmpty) {
      return EmptyNotice(widget.agentsError, icon: Icons.cloud_off, color: scheme.error);
    }
    if (widget.agents.isEmpty) {
      return const EmptyNotice('没有智能体会话', detail: '该任务的 sessions/ 下没有 .jsonl', icon: Icons.folder_off_outlined);
    }
    return ListView.builder(
      itemCount: widget.agents.length,
      itemBuilder: (context, i) {
        final a = widget.agents[i];
        final selected = a.id == widget.selectedAgent;
        return InkWell(
          onTap: () => widget.onSelectAgent(a),
          child: Container(
            color: selected ? scheme.primaryContainer.withValues(alpha: 0.5) : null,
            padding: const EdgeInsets.fromLTRB(12, 9, 10, 9),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(agentName(a.id), style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13), overflow: TextOverflow.ellipsis),
              const SizedBox(height: 2),
              Text('${a.entries} 条 · ${a.chars} 字', style: TextStyle(fontSize: 11, color: scheme.outline)),
            ]),
          ),
        );
      },
    );
  }

  Widget _messages(BuildContext context, ColorScheme scheme) {
    if (widget.selectedAgent == null) {
      return const EmptyNotice('选择左侧一个智能体', detail: '像切换联系人一样，点开看它记住了什么、收到了什么', icon: Icons.touch_app_outlined);
    }
    final agent = widget.selectedAgent!;
    // **总控＝对话窗口**（用户 2026-10-10 定）：选中总控时，这里是可以**对话**的窗口（你说话、它回答），
    // 而不是只读的会话流；其他子 agent 仍是只读会话（它们的沟通由总控负责）。
    if (agent == 'conductor' && widget.api != null && (widget.jobId ?? '').isNotEmpty) {
      return ConductorChat(
        api: widget.api!,
        jobId: widget.jobId!,
        running: widget.jobRunning,
        onSent: widget.onSent,
      );
    }
    if (widget.entriesError.isNotEmpty) {
      return EmptyNotice(widget.entriesError, icon: Icons.error_outline, color: scheme.error);
    }
    if (widget.entriesLoading) {
      return const Center(child: CircularProgressIndicator());
    }
    final entries = widget.entries;
    if (entries.isEmpty) {
      return EmptyNotice('这个智能体还没有任何会话消息', detail: '（它的会话文件还没有内容；换一个智能体或点刷新再试）', icon: Icons.chat_bubble_outline);
    }
    final systemCount = entries.where((e) => e.role == 'system').length;
    final visible = entries.where((e) => e.role != 'system').toList();
    final list = ListView(
      key: const Key('session-messages'),
      controller: _scroll,
      padding: const EdgeInsets.all(10),
      children: [
        if (systemCount > 0) _systemNotice(scheme, systemCount),
        for (var i = 0; i < visible.length; i += 1)
          _MessageTile(
            // key＝条数+内容长度：未变的消息复用同一个 element（不重建、不丢滚动位置）。
            key: ValueKey('$agent#$i#${visible[i].text.length}#${visible[i].at}'),
            agent: agent,
            entry: visible[i],
          ),
        if (visible.isEmpty)
          Padding(
            padding: const EdgeInsets.all(14),
            child: Text('（除系统注入内容外，这个智能体还没有其它消息）', style: TextStyle(fontSize: 12, color: scheme.outline)),
          ),
      ],
    );
    // 用户往上翻（停跟随）时浮出「回到最新」；点它回到底部并恢复跟随。
    return Stack(children: [
      Positioned.fill(child: list),
      if (!_follow)
        Positioned(
          right: 16,
          bottom: 14,
          child: FilledButton.tonalIcon(
            onPressed: _jumpToBottomNow,
            icon: const Icon(Icons.arrow_downward, size: 16),
            label: const Text('回到最新', style: TextStyle(fontSize: 12)),
          ),
        ),
    ]);
  }

  // 系统注入内容的**事实提示**（不展示正文，但不装作没有）。
  Widget _systemNotice(ColorScheme scheme, int count) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 7, 10, 7),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Row(children: [
        Icon(Icons.visibility_off_outlined, size: 14, color: scheme.outline),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            '已省略 $count 条系统注入内容——如需核对，请查看该智能体的 sessions/*.jsonl',
            style: TextStyle(fontSize: 11.5, color: scheme.outline),
          ),
        ),
      ]),
    );
  }
}

/// 单条消息：默认显示人话摘要（且显示"谁发的"），原始内容可折叠展开。
class _MessageTile extends StatefulWidget {
  const _MessageTile({super.key, required this.agent, required this.entry});
  final String agent;
  final SessionEntry entry;

  @override
  State<_MessageTile> createState() => _MessageTileState();
}

class _MessageTileState extends State<_MessageTile> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final e = widget.entry;
    final r = renderSessionEntry(agent: widget.agent, role: e.role, text: e.text);
    final color = RoleStyle.color(e.role, scheme);
    final source = messageSourceLabel(agent: widget.agent, role: e.role, text: e.text);
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.45),
        border: Border(left: BorderSide(color: color, width: 3)),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          // 来源标签在极窄宽度下会挤压整行 → 用 Flexible + 省略号（320px 也不 overflow）。
          Flexible(
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
              decoration: BoxDecoration(color: color.withValues(alpha: 0.15), borderRadius: BorderRadius.circular(8)),
              child: Text(source, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: color)),
            ),
          ),
          const SizedBox(width: 8),
          Text(formatStamp(e.at), style: TextStyle(fontSize: 10, color: scheme.outline)),
          const Spacer(),
          Text('${e.text.length} 字', style: TextStyle(fontSize: 10, color: scheme.outline)),
        ]),
        const SizedBox(height: 6),
        SelectableText(r.headline, style: const TextStyle(fontSize: 12.5, height: 1.4)),
        if (r.detail.isNotEmpty) ...[
          const SizedBox(height: 4),
          SelectableText(r.detail, style: TextStyle(fontSize: 12, height: 1.4, color: scheme.outline)),
        ],
        if (r.hasRaw) ...[
          const SizedBox(height: 4),
          InkWell(
            onTap: () => setState(() => _open = !_open),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(_open ? Icons.expand_less : Icons.expand_more, size: 15, color: scheme.primary),
              const SizedBox(width: 3),
              Text(_open ? '收起原始内容' : '查看原始内容', style: TextStyle(fontSize: 11.5, color: scheme.primary)),
            ]),
          ),
          if (_open) ...[
            const SizedBox(height: 6),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: scheme.surface.withValues(alpha: 0.6),
                borderRadius: BorderRadius.circular(4),
              ),
              child: SelectableText(r.raw, style: const TextStyle(fontSize: 11, height: 1.35, fontFamily: 'monospace')),
            ),
          ],
        ],
      ]),
    );
  }
}
