import 'package:flutter/material.dart';

import '../../core/state.dart';
import '../../core/tokens.dart';
import '../common.dart';
import '../dialogue_panel.dart';
import 'stage_meta.dart';

/// 收起后的窄条宽度（展开按钮就长在这条上）
const double kRailCollapsedWidth = 34;

/// 右栏宽度：面板内容区总宽 → 本栏宽度。
/// 约占三成，同时给「DAG 画布 + 详情栏」留够 [minDagArea]；面板被拖窄到放不下时
/// 退回窄条（等于自动收起）——宁可收起，也不把画布挤成一条缝。
double railWidthFor(double total) {
  const minDagArea = 560.0;
  final fit = total - minDagArea;
  if (fit < 240) return kRailCollapsedWidth;
  return (total * 0.28).clamp(240.0, 400.0).clamp(240.0, fit);
}

/// 流水线面板右栏：**上半＝团队对话，下半＝agent 实时输出**（同屏并存，不用来回切浮层）。
///
/// 上下之间是可拖的分隔条，比例存在 AppState.dialogueRailSplit（本次会话记住）；
/// 整栏显示/隐藏由 AppState.dialogueRailOpen 控制——顶栏「团队对话」按钮与栏内「收起」按钮共享它，
/// 所以两处开关永远一致，且不会再出现"同一份对话两处显示"的浮层。
class PipelineRail extends StatefulWidget {
  const PipelineRail({super.key, required this.state, required this.width});
  final AppState state;
  /// 本栏宽度；等于 [kRailCollapsedWidth] 时渲染成收起窄条
  final double width;

  @override
  State<PipelineRail> createState() => _PipelineRailState();
}

class _PipelineRailState extends State<PipelineRail> {
  // 两个半栏的 widget 实例缓存：拖分隔条时只重排几何、不重建这两棵子树（同工作台的拖拽做法）
  late Widget _dialogue;
  late Widget _live;

  AppState get s => widget.state;

  bool get _collapsed => widget.width <= kRailCollapsedWidth;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    _dialogue = DialoguePanel(
      state: s,
      trailing: MiniButton(
        label: '收起',
        tooltip: '收起右栏（顶栏「团队对话」按钮可再展开）',
        icon: Icons.chevron_right,
        onTap: () => s.dialogueRailOpen.value = false,
      ),
    );
    _live = LiveOutput(state: s);
    return Container(
      width: widget.width,
      decoration: BoxDecoration(
        color: t.surface,
        border: Border(left: BorderSide(color: t.line)),
      ),
      child: _collapsed ? _collapsedBar(t) : _split(t),
    );
  }

  /// 展开态：上半栏（团队对话）＋可拖分隔条＋下半栏（agent 实时输出）
  Widget _split(Tokens t) {
    return LayoutBuilder(
      builder: (context, box) => ValueListenableBuilder<double>(
        valueListenable: s.dialogueRailSplit,
        builder: (context, split, _) {
          // flex 要整数：把 0.12~0.88 的比例映射成 120~880，保证两栏都留得下头部
          final top = (split * 1000).round().clamp(120, 880);
          return Column(
            children: [
              Expanded(flex: top, child: _dialogue),
              _SplitHandle(state: s, total: box.maxHeight),
              Expanded(flex: 1000 - top, child: _live),
            ],
          );
        },
      ),
    );
  }

  /// 收起态＝一条窄条：这里留的展开按钮是"明显的再展开入口"，点它回到展开态
  Widget _collapsedBar(Tokens t) {
    return Column(
      children: [
        const SizedBox(height: 4),
        IconButton(
          tooltip: '展开右栏：上半团队对话 / 下半 agent 实时输出',
          onPressed: () => s.dialogueRailOpen.value = true,
          icon: const Icon(Icons.chevron_left, size: 18),
          color: t.tealDark,
          visualDensity: VisualDensity.compact,
          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
        ),
        Expanded(
          child: RotatedBox(
            quarterTurns: 1,
            child: Center(
              child: Text(
                '团队对话 · agent 实时输出',
                style: Txt.tiny.copyWith(color: t.muted),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ),
        ),
      ],
    );
  }
}

/// 上下两栏之间的分隔条：拖动改比例（比例存在 AppState，本次会话记住；双击恢复各半）。
/// 拖动期间只改 ValueNotifier，不 setState——和工作台里其它把手同一套做法。
class _SplitHandle extends StatefulWidget {
  const _SplitHandle({required this.state, required this.total});
  final AppState state;
  /// 两栏加起来的高度：把拖动像素换算成比例
  final double total;

  @override
  State<_SplitHandle> createState() => _SplitHandleState();
}

class _SplitHandleState extends State<_SplitHandle> {
  final ValueNotifier<bool> _active = ValueNotifier<bool>(false);

  @override
  void dispose() {
    _active.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return MouseRegion(
      cursor: SystemMouseCursors.resizeRow,
      child: Tooltip(
        message: '上下拖动调整两栏比例（双击各半）',
        child: GestureDetector(
          behavior: HitTestBehavior.translucent,
          onPanStart: (_) => _active.value = true,
          onPanUpdate: (d) {
            if (widget.total <= 0) return;
            final next = (widget.state.dialogueRailSplit.value + d.delta.dy / widget.total).clamp(0.12, 0.88);
            widget.state.dialogueRailSplit.value = next;
          },
          onPanEnd: (_) => _active.value = false,
          onDoubleTap: () => widget.state.dialogueRailSplit.value = 0.45,
          child: SizedBox(
            height: 12,
            child: Center(
              child: ValueListenableBuilder<bool>(
                valueListenable: _active,
                builder: (context, active, _) => AnimatedContainer(
                  duration: const Duration(milliseconds: 120),
                  height: active ? 4 : 2,
                  width: double.infinity,
                  margin: const EdgeInsets.symmetric(horizontal: 8),
                  decoration: BoxDecoration(
                    color: active ? t.teal : t.lineStrong,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 一个阶段的实时输出（stream 里已经是累积好的全文，这里只带渲染要用的字段）
class _StageOutput {
  _StageOutput({
    required this.meta,
    required this.content,
    required this.reasoning,
    required this.running,
    required this.status,
  });
  final StageMeta meta;
  final String content;
  final String reasoning;
  final bool running;
  final String status;
}

/// 下半栏「agent 实时输出」：把各阶段正在流动的思考/正文**集中**到一处，按阶段分组。
/// 组名取 stage_meta.dart 的名称映射（kPipelineStages.title），状态取 job.pipeline；
/// 正在跑的那一组带转圈 + 高亮，并在栏头写明"正在说：谁"——多个阶段并行时一眼看出是谁在说。
/// 数据源沿用 AppState.stageStream / stageStreamReasoning（DAG 卡片、详情面板共用同一条流），
/// 这里不新开数据流，只是换一种展示方式。
class LiveOutput extends StatefulWidget {
  const LiveOutput({super.key, required this.state});
  final AppState state;

  @override
  State<LiveOutput> createState() => _LiveOutputState();
}

class _LiveOutputState extends State<LiveOutput> {
  /// 单块只留最新的一段：长任务下累积正文可能有几万字，全铺出来既卡也没人看
  static const int _reasoningCap = 600;
  static const int _contentCap = 1600;

  final ScrollController _scroll = ScrollController();
  /// 输出总字数：一变就说明有新内容（用它判断要不要贴底，不额外开监听）
  int _sig = -1;

  AppState get s => widget.state;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  /// 贴底：只有用户本来就在底部附近才滚（往上翻历史时不被每 120ms 一次的增量拽回来）
  void _stickToBottom() {
    if (!_scroll.hasClients) return;
    final p = _scroll.position;
    if (p.maxScrollExtent - p.pixels > 240) return;
    _scroll.jumpTo(p.maxScrollExtent);
  }

  /// 截断策略沿用 DAG 卡片"只留最新一段"的思路，但这里按字数留得多一些、并保留换行
  static String _tail(String text, int cap) {
    if (text.length <= cap) return text;
    return '…（已省略前 ${text.length - cap} 字）\n${text.substring(text.length - cap)}';
  }

  /// 与 DAG 卡片同一套判定：状态是 running，或状态还没同步到但流已经在推
  bool _isRunning(String id, String content, String reasoning) {
    final raw = stageStateOf(s.job, id)['status'] as String? ?? 'pending';
    return raw == 'running' || (raw == 'pending' && (content.trim().isNotEmpty || reasoning.trim().isNotEmpty));
  }

  List<_StageOutput> _collect() {
    final out = <_StageOutput>[];
    final seen = <String>{};
    void take(String id, StageMeta meta) {
      final content = s.stageStream[id] ?? '';
      final reasoning = s.stageStreamReasoning[id] ?? '';
      if (content.trim().isEmpty && reasoning.trim().isEmpty) return;
      out.add(_StageOutput(
        meta: meta,
        content: content,
        reasoning: reasoning,
        running: _isRunning(id, content, reasoning),
        status: stageStateOf(s.job, id)['status'] as String? ?? 'pending',
      ));
      seen.add(id);
    }

    // 先按蓝图顺序（组织架构自上而下）排已上图的阶段
    for (final meta in kPipelineStages) {
      take(meta.id, meta);
    }
    // 蓝图里没有的 stage id（后端新增的中间步骤）也照实显示，别把内容吞了
    final extra = <String>{...s.stageStream.keys, ...s.stageStreamReasoning.keys}..removeAll(seen);
    for (final id in extra.toList()..sort()) {
      take(id, StageMeta(id: id, title: id, column: 0, dependsOn: const []));
    }
    return out;
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final outputs = _collect();
    final running = outputs.where((o) => o.running).toList();
    // 有新内容就在下一帧贴底（build 期间不能直接滚）
    final sig = outputs.fold<int>(0, (a, o) => a + o.content.length + o.reasoning.length);
    if (sig != _sig) {
      _sig = sig;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _stickToBottom();
      });
    }
    return Column(
      children: [
        _header(t, outputs, running),
        Expanded(
          child: outputs.isEmpty
              ? _empty(t)
              : ListView.builder(
                  controller: _scroll,
                  padding: const EdgeInsets.fromLTRB(8, 8, 8, 12),
                  itemCount: outputs.length,
                  itemBuilder: (context, i) => _StageOutputCard(output: outputs[i]),
                ),
        ),
      ],
    );
  }

  /// 栏头：左边是名字，右边直接写"正在说：谁"（并行时补一句"等 N 个阶段"）
  Widget _header(Tokens t, List<_StageOutput> outputs, List<_StageOutput> running) {
    final String status;
    if (running.isNotEmpty) {
      status = running.length == 1
          ? '正在说：${running.first.meta.title}'
          : '正在说：${running.first.meta.title} 等 ${running.length} 个阶段';
    } else if (outputs.isNotEmpty) {
      status = '${outputs.length} 个阶段有输出 · 已结束';
    } else {
      status = '';
    }
    return Container(
      height: 30,
      padding: const EdgeInsets.only(left: 10, right: 8),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border(bottom: BorderSide(color: t.line)),
      ),
      child: Row(
        children: [
          Icon(Icons.terminal, size: 13, color: t.tealDark),
          const SizedBox(width: 5),
          Flexible(
            child: Text('agent 实时输出', style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (running.isNotEmpty)
                    const Padding(
                      padding: EdgeInsets.only(right: 4),
                      child: SizedBox(width: 10, height: 10, child: CircularProgressIndicator(strokeWidth: 1.6)),
                    ),
                  Flexible(
                    child: Text(
                      status,
                      style: Txt.tiny.copyWith(color: running.isNotEmpty ? t.tealDark : t.muted),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _empty(Tokens t) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.terminal, size: 30, color: t.lineStrong),
            const SizedBox(height: 8),
            Text('还没有 Agent 输出', style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w600), textAlign: TextAlign.center),
            const SizedBox(height: 4),
            Text('任务跑起来后，各阶段正在生成的思考与正文会实时汇总到这里', style: Txt.tiny.copyWith(color: t.muted), textAlign: TextAlign.center),
          ],
        ),
      ),
    );
  }
}

/// 一个阶段一组：小组头（阶段名 + 状态）+ 思考块 + 正文块
class _StageOutputCard extends StatelessWidget {
  const _StageOutputCard({required this.output});
  final _StageOutput output;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final visual = kStageVisuals[output.status] ?? kStageVisuals['pending']!;
    final accent = output.running ? t.teal : t.muted;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(8, 7, 8, 8),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border.all(color: output.running ? accent.withValues(alpha: 0.5) : t.line),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (output.running)
                const SizedBox(width: 11, height: 11, child: CircularProgressIndicator(strokeWidth: 1.6))
              else
                Icon(visual.icon, size: 12, color: accent),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  output.meta.title,
                  style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: 6),
              ChipTag(text: visual.label, color: accent, bg: output.running ? t.tealSoft : t.surface3),
            ],
          ),
          if (output.reasoning.trim().isNotEmpty) ...[
            const SizedBox(height: 6),
            _block(
              t,
              label: '思考',
              chars: output.reasoning.trim().length,
              text: _LiveOutputState._tail(output.reasoning, _LiveOutputState._reasoningCap),
              color: t.muted,
            ),
          ],
          if (output.content.trim().isNotEmpty) ...[
            const SizedBox(height: 6),
            _block(
              t,
              label: '正文',
              chars: output.content.trim().length,
              text: _LiveOutputState._tail(output.content, _LiveOutputState._contentCap),
              color: t.ink,
            ),
          ],
        ],
      ),
    );
  }

  /// 单块文本：沿用详情面板那套滚动文本（内容变了自动贴底，也能选中复制）
  Widget _block(Tokens t, {required String label, required int chars, required String text, required Color color}) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('$label · $chars 字', style: Txt.tiny.copyWith(color: t.muted)),
        const SizedBox(height: 3),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(7),
          decoration: BoxDecoration(
            color: t.surface,
            borderRadius: BorderRadius.circular(6),
            border: Border.all(color: t.line),
          ),
          child: StreamBox(text: text, color: color, maxHeight: 240),
        ),
      ],
    );
  }
}
