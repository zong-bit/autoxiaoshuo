// 工作台顶部的「流水线状态」面板：一条从上往下的流水线轨道（上游 → 段准备 → 3D 预演 → 交付，参考 SeeCode 的图画法）+ 段循环。
// 左侧竖线把四个阶段串起来，阶段在动就亮；右侧每个 agent 是一个可点开的节点。
// 数据来自 GET /api/jobs/<id>/pipeline（服务端 lib/pipelineStatus.js；只读、纯结构）。
//
// 口径（用户 2026-10-29 定）：
//   · 绿＝本轮激活、灰＝本轮没动、红＝返工（最后一次是失败/驳回）；
//   · 红绿灯要「好看点、有呼吸效果」——只有动着的才呼吸，灰的静止；
//   · 每个 agent **单独显示思考开/关**（不是只写一句"总控开 · inventory/qc 关"）；
//   · 全中文；放在「智能体会话」上方，可折叠。
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/material.dart';

import '../models.dart';
import '../names.dart';

// 状态色（与参考样式同一套：绿 #15A877 / 灰 #9AA3AD / 红 #E8463A）
const Color _kActive = Color(0xFF15A877);
const Color _kRunning = Color(0xFF0FA968);   // 正在跑：比"本轮已完成"更亮一点
const Color _kIdle = Color(0xFF9AA3AD);
const Color _kRework = Color(0xFFE8463A);
// 材料不全（橙黄）：用户 2026-11-19 定的三色口径——绿＝等出片、橙黄＝材料不全、红＝质检要重出。
//   浅黄在浅底上太刺眼也不好认，改用饱和度更高的橙黄。
const Color _kWarn = Color(0xFFF29900);

// 流水线环节（服务端 stages[].stage）→ 面板上对应的 agent 行 id（用户 2026-11-17 定的映射）。
// prepare 与 prompt 都落在「细化」这一行；匹配不到的行就不显示时长（不猜）。
const Map<String, String> _kStageRow = {
  'segment': 'segment',
  'prepare': 'enrich',
  'prompt': 'enrich',
  'draft': 'draft',
  'final': 'final',
  'acting': 'acting',
  'shotlist': 'previs:shotlist',
};

// 顶部状态 chip 的三种口径：已停下 / 总控在跑 / 总控停了但后台还在跑。
// 为什么不用一个 bool：busy 描述"任务真的在干活"，running 只描述"总控这一轮在跑"，
// 两者组合才能解释"总控停了、出片/备料还在跑"这种常见状态（用户 2026-11-10 报的对不上）。
enum _RunMode { stopped, running, background }

class PipelinePanel extends StatefulWidget {
  const PipelinePanel({
    super.key,
    required this.jobId,
    required this.status,
    required this.live,
    required this.loading,
    required this.error,
    required this.running,
    required this.expanded,
    required this.onToggle,
    required this.onRefresh,
  });

  final String jobId;
  final PipelineStatus? status;
  // 实时输出（正文/思考尾部）：由外层用 ValueListenable 驱动，只在面板内部重建，不整页 setState。
  final ValueListenable<LiveSnapshot?>? live;
  final bool loading;
  final String error;
  final bool running;
  final bool expanded;
  final VoidCallback onToggle;
  final VoidCallback onRefresh;

  @override
  State<PipelinePanel> createState() => _PipelinePanelState();
}

class _PipelinePanelState extends State<PipelinePanel> with TickerProviderStateMixin {
  // 一个控制器给所有灯共用：动 = 值在 0↔1 之间来回（呼吸）。
  late final AnimationController _pulse = AnimationController(vsync: this, duration: const Duration(milliseconds: 2100))..repeat(reverse: true);
  // 轨道上的"流动"高光：单向循环（绿灯 3.6s / 红色返工 2.2s，靠相位倍率区分快慢）。
  late final AnimationController _flowAnim = AnimationController(vsync: this, duration: const Duration(milliseconds: 3600))..repeat();
  // 点开的 agent 节点（看它这一轮的明细）；再点一次收起。
  String? _selectedId;

  @override
  void didUpdateWidget(covariant PipelinePanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 换任务：清掉上一条任务的选中项，避免沿用旧状态。
    if (oldWidget.jobId != widget.jobId) _selectedId = null;
  }

  @override
  void dispose() {
    _pulse.dispose();
    _flowAnim.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final feed = widget.live;
    if (feed == null) return _shell(context, null);
    return ValueListenableBuilder<LiveSnapshot?>(
      valueListenable: feed,
      builder: (context, snapshot, _) => _shell(context, snapshot),
    );
  }

  Widget _shell(BuildContext context, LiveSnapshot? live) {
    final scheme = Theme.of(context).colorScheme;
    final status = widget.status;
    // 这个面板住在右栏（「智能体会话」上方，宽约 420）：窄宽度用紧凑排版（2 张卡一行、循环一行）。
    return LayoutBuilder(builder: (context, constraints) {
      final compact = constraints.maxWidth < 720;
      return Container(
        decoration: BoxDecoration(
          color: scheme.surface,
          border: Border(bottom: BorderSide(color: scheme.outlineVariant)),
        ),
        padding: EdgeInsets.fromLTRB(compact ? 12 : 16, compact ? 9 : 11, compact ? 12 : 14, compact ? 8 : 10),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _header(scheme, status, compact, live),
            // 展开/收起用 AnimatedSize 平滑过渡。控制器都在 initState 里创建，
            // 5 秒轮询只会更新内容；AnimatedSize 的 State 原地复用，不会每次轮询重启动画。
            AnimatedSize(
              duration: const Duration(milliseconds: 220),
              curve: Curves.easeOutCubic,
              alignment: Alignment.topCenter,
              child: widget.expanded
                  ? _body(scheme, status, compact, live)
                  : const SizedBox(width: double.infinity, height: 0),
            ),
          ],
        ),
      );
    });
  }

  Widget _body(ColorScheme scheme, PipelineStatus? status, bool compact, LiveSnapshot? live) {
    return Padding(
      padding: EdgeInsets.only(top: compact ? 7 : 9),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (widget.error.isNotEmpty)
            _errorRow(scheme)
          else if (status == null)
            _loadingRow(scheme)
          else ...[
            _flow(scheme, status, compact, live),
            // **兜底：正在跑、但没归到任何一行的 agent 也要显示**（用户 2026-12-05 实障：
            //   总控在解码、面板只写"1 路调用中"却没有行——旧分组里根本没有 conductor）。
            if (live != null) _orphanLane(scheme, status, live, compact),
            // 卡住的环节紧跟在流水线下面：先看"卡在哪"，再看段循环（用户 2026-11-17）。
            if (status.blocked.isNotEmpty) _blockedBlock(scheme, status, compact),
            // 3D 建模队列（串行）：正在建谁 / 还排着谁 / 谁缺参考图（用户 2026-11-18）。
            if (status.modeling.hasData) _modelingBlock(scheme, status.modeling, compact),
            // 材料已就绪的段：谁能进准备链、谁还缺什么（用户 2026-11-18）。
            if (status.materials.hasData) _materialsBlock(scheme, status.materials, compact),
            SizedBox(height: compact ? 8 : 11),
            _loop(scheme, status, compact),
            SizedBox(height: compact ? 7 : 9),
            _legend(scheme, status, compact),
          ],
        ],
      ),
    );
  }

  Widget _errorRow(ColorScheme scheme) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
      decoration: BoxDecoration(color: scheme.error.withValues(alpha: 0.06), borderRadius: BorderRadius.circular(6)),
      child: Row(children: [
        Icon(Icons.cloud_off, size: 13, color: scheme.error),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            '读不到流水线状态：${widget.error}',
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 10.5, height: 1.35, color: scheme.error),
          ),
        ),
      ]),
    );
  }

  Widget _loadingRow(ColorScheme scheme) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
      decoration: BoxDecoration(color: scheme.onSurface.withValues(alpha: 0.03), borderRadius: BorderRadius.circular(6)),
      child: Row(children: [
        SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 2, color: scheme.primary)),
        const SizedBox(width: 8),
        Text('正在读流水线状态…', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
      ]),
    );
  }

  Widget _header(ColorScheme scheme, PipelineStatus? status, bool compact, LiveSnapshot? live) {
    // 头部状态用**任务是否真的在干活**（status.busy：总控在跑 / 后台任务在跑 / 准备链在跑）；
    //   只看总控会在"停下来等出片/备料"时误报"已停下"（用户 2026-11-10 报的对不上）。
    final mode = _runMode(status);
    final round = status?.round ?? 0;
    final total = status?.total ?? 0;
    final promptCount = status?.promptCount ?? 0;
    // 总控这一行：从"本轮激活/在跑"的 agent 里取正在处理的段号（拿到就显示，不自己编）。
    num liveSeg = 0;
    for (final g in status?.groups ?? const <PipelineGroup>[]) {
      for (final a in g.agents) {
        if (a.isAlive && a.segment != null && a.segment! > liveSeg) liveSeg = a.segment!;
      }
    }
    // 此刻真实在跑的 LLM 调用条数：优先用实时快照（最准），没有就用流水线接口的标量。
    //   同一 agent 多场景并发算多条（用户 2026-12-05 实障：5 路在解码、面板只显示 2 个）。
    final liveCalls = live?.agents.where((a) => a.running).length ?? status?.liveCalls ?? 0;
    final summary = [
      if (liveCalls > 0) '$liveCalls 路调用中',
      if (liveSeg > 0) _segLabel(liveSeg, compact),
      if (round > 0) '第 $round 轮',
      if (total > 0) '段 $promptCount/$total',
    ].join(' · ');
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(children: [
          // 一个小图标底座：比裸图标更像"面板入口"，也把标题从背景里托出来。
          Container(
            width: compact ? 20 : 22,
            height: compact ? 20 : 22,
            decoration: BoxDecoration(
              color: scheme.primary.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(6),
            ),
            child: Icon(Icons.account_tree_outlined, size: compact ? 13 : 14, color: scheme.primary),
          ),
          SizedBox(width: compact ? 6 : 8),
          Text('流水线状态', style: TextStyle(fontSize: compact ? 12.5 : 13.5, fontWeight: FontWeight.w700, letterSpacing: 0.1)),
          if (!compact) ...[
            const SizedBox(width: 8),
            Text('分组与段循环', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
          ],
          SizedBox(width: compact ? 6 : 8),
          _statusChip(scheme, mode, compact),
          const Spacer(),
          if (status != null) _thinkingChip(compact ? '总控' : '总控思考', status.conductorThinking, scheme, compact),
          if (widget.loading) ...[
            const SizedBox(width: 6),
            SizedBox(width: 11, height: 11, child: CircularProgressIndicator(strokeWidth: 2, color: scheme.primary)),
          ],
          _iconButton(Icons.refresh, '刷新流水线状态', widget.onRefresh, compact),
          _iconButton(widget.expanded ? Icons.expand_less : Icons.expand_more, widget.expanded ? '收起流水线' : '展开流水线', widget.onToggle, compact),
        ]),
        SizedBox(height: compact ? 2 : 3),
        // 第二行只放低优先级信息：任务 id 会被挤压省略，轮次/段进度固定在右侧。
        Row(children: [
          Expanded(
            child: Text(
              widget.jobId,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontFamily: 'monospace', fontSize: compact ? 9 : 9.5, color: scheme.outline.withValues(alpha: 0.85)),
            ),
          ),
          if (summary.isNotEmpty) ...[
            const SizedBox(width: 8),
            Text(summary, maxLines: 1, style: TextStyle(fontSize: compact ? 9 : 9.5, color: scheme.outline)),
          ],
        ]),
      ],
    );
  }

  _RunMode _runMode(PipelineStatus? status) {
    final busy = status?.busy ?? widget.running;
    if (!busy) return _RunMode.stopped;
    // 没有 status 时只能退回任务对象的 running（首次加载）；有 status 时严格用 running。
    final conductor = status?.running ?? widget.running;
    return conductor ? _RunMode.running : _RunMode.background;
  }

  // 小尺寸图标按钮（默认 48×48 会把窄栏顶部撑爆）。
  Widget _iconButton(IconData icon, String tooltip, VoidCallback onTap, bool compact) {
    return IconButton(
      visualDensity: VisualDensity.compact,
      constraints: BoxConstraints(minWidth: compact ? 28 : 36, minHeight: compact ? 28 : 36),
      padding: EdgeInsets.zero,
      iconSize: compact ? 16 : 18,
      icon: Icon(icon),
      tooltip: tooltip,
      onPressed: onTap,
    );
  }

  // 三态：已停下（灰、静止）/ 运行中（绿、呼吸）/ 后台在跑（tertiary、呼吸）。
  Widget _statusChip(ColorScheme scheme, _RunMode mode, bool compact) {
    // 先给默认值：即使以后新增枚举分支，也不会因为漏赋值而编译不过。
    Color color = _kIdle;
    String label = '已停下';
    String dotState = 'idle';
    switch (mode) {
      case _RunMode.stopped:
        break;
      case _RunMode.running:
        color = _kRunning;
        label = '运行中';
        dotState = 'running';
        break;
      case _RunMode.background:
        // 琥珀/主题 tertiary：总控停了，但出片或备料还在后台跑。
        color = scheme.tertiary;
        label = '后台在跑';
        dotState = 'running';
        break;
    }
    return AnimatedContainer(
      duration: const Duration(milliseconds: 240),
      curve: Curves.easeOut,
      padding: EdgeInsets.fromLTRB(compact ? 5 : 6, 2, compact ? 7 : 8, 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.09),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withValues(alpha: 0.18)),
      ),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        _BreathDot(
          state: dotState,
          animation: _pulse,
          size: compact ? 6 : 7,
          tint: mode == _RunMode.background ? color : null,
        ),
        const SizedBox(width: 4),
        Text(label, style: TextStyle(fontSize: compact ? 9.5 : 10.5, fontWeight: FontWeight.w600, color: color)),
      ]),
    );
  }

  Widget _thinkingChip(String label, bool on, ColorScheme scheme, bool compact) {
    final color = on ? scheme.primary : scheme.outline;
    return Container(
      padding: EdgeInsets.symmetric(horizontal: compact ? 4 : 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: on ? 0.10 : 0.06),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withValues(alpha: on ? 0.16 : 0.10)),
      ),
      child: Text('$label ${on ? "开" : "关"}', style: TextStyle(fontSize: compact ? 9 : 10, fontWeight: FontWeight.w600, color: color)),
    );
  }

  // —— 流水线：一条从上往下的轨道（参考 SeeCode 的画法，不是四张并列卡片）——
  //   左侧＝连线＋阶段节点（本阶段在动就亮绿），右侧＝这一阶段的 agent 节点；
  //   点任意 agent 节点展开它这一轮的明细（阶段/最近一次/次数/返工/思考开关）。
  //   为什么换：四张卡看不出"先后"和"走到哪一步"，连线＋节点才是一条流水线。
  Widget _flow(ColorScheme scheme, PipelineStatus status, bool compact, LiveSnapshot? live) {
    final groups = status.groups;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < groups.length; i += 1)
          IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _rail(scheme, groups[i], index: i + 1, first: i == 0, last: i == groups.length - 1, compact: compact),
                Expanded(child: _stageLane(scheme, status, groups[i], compact, live)),
              ],
            ),
          ),
      ],
    );
  }

  // 正在跑、但归不到任何一行的 agent（如旧分组里的「总控」）：单独一块列出来，
  //   保证“几路在跑”和“看见几路”永远对得上。
  Widget _orphanLane(ColorScheme scheme, PipelineStatus status, LiveSnapshot live, bool compact) {
    final rows = <LiveAgent>[];
    final seen = <String>{};
    for (final a in live.agents) {
      if (!a.running) continue;
      if (_ownerRowId(status, a.id).isNotEmpty) continue;
      if (!seen.add(a.key)) continue;
      rows.add(a);
    }
    if (rows.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: EdgeInsets.only(top: compact ? 6 : 8, bottom: compact ? 4 : 6),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        Row(children: [
          Container(width: 5.5, height: 5.5, decoration: const BoxDecoration(color: _kRunning, shape: BoxShape.circle)),
          const SizedBox(width: 5),
          Text('未归组的实时调用', style: TextStyle(fontSize: compact ? 9.5 : 10, fontWeight: FontWeight.w700, color: _kRunning)),
          const SizedBox(width: 6),
          Expanded(
            child: Text('这些 agent 正在跑，但流水线分组里还没有对应行',
                maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline)),
          ),
          Text('${rows.length} 路', style: const TextStyle(fontFamily: 'monospace', fontSize: 8.5, color: _kRunning)),
        ]),
        for (var i = 0; i < rows.length; i += 1)
          Padding(
            padding: EdgeInsets.only(top: i == 0 ? 5 : 3),
            child: _LiveRow(
              key: ValueKey('orphan:${rows[i].key}'),
              title: _orphanTitle(rows[i]),
              segment: null,
              phase: '',
              live: rows[i],
              compact: compact,
              pulse: _pulse,
            ),
          ),
      ]),
    );
  }

  String _orphanTitle(LiveAgent a) {
    final name = agentName(a.id).trim();
    final base = name.isEmpty ? a.id : name;
    final key = a.key;
    if (key.isEmpty || key == a.id) return base;
    final suffix = key.startsWith('${a.id}:') ? key.substring(a.id.length + 1) : key;
    return suffix.trim().isEmpty ? base : '$base · ${suffix.trim()}';
  }

  // 轨道：一条竖线 + 一个带序号的阶段节点。首尾各截掉半段，读起来是"起点 → 终点"；
  //   本阶段在动时，线上叠一段往下流的高光（返工红色、流得更快）。
  Widget _rail(ColorScheme scheme, PipelineGroup g, {required int index, required bool first, required bool last, required bool compact}) {
    final anyRunning = g.agents.any((a) => a.isRunning);
    final anyActive = g.agents.any((a) => a.isAlive);
    final anyRework = g.agents.any((a) => a.isRework);
    // 只有"真在跑"的阶段才有流动高光；本轮跑完但已收工的只留一条淡绿底线。
    final glow = anyRework ? _kRework : (anyRunning ? _kRunning : null);
    // 线色分三档：正在跑 > 返工/本轮走过 > 未激活。未激活的线更淡，走过/在跑的更实。
    final base = anyRunning
        ? _kRunning.withValues(alpha: 0.42)
        : (anyRework ? _kRework.withValues(alpha: 0.30) : (anyActive ? _kActive.withValues(alpha: 0.30) : scheme.outlineVariant));
    return SizedBox(
      width: compact ? 18 : 20,
      child: AnimatedBuilder(
        animation: _flowAnim,
        builder: (context, child) => CustomPaint(
          painter: _RailPainter(
            base: base,
            glow: glow,
            // 返工让高光跑得快一点（2.2s vs 3.6s）。
            t: glow == null ? 0 : (_flowAnim.value * (anyRework ? 1.64 : 1.0)) % 1.0,
            first: first,
            last: last,
          ),
          child: child,
        ),
        child: Align(
          alignment: Alignment.topCenter,
          child: _stageNode(scheme, index, anyRunning, anyActive, anyRework, compact ? 17 : 18),
        ),
      ),
    );
  }

  Widget _stageNode(ColorScheme scheme, int index, bool running, bool active, bool rework, double size) {
    // active＝本轮走过（淡绿实心）；running＝此刻在跑（绿环＋光晕）；idle＝未到（空心灰）。
    // 用"实心/空心 + 环宽"区分走过与未到，比只换颜色更容易一眼看出顺序。
    Color ring;
    Color fill;
    Color ink;
    if (rework) {
      ring = _kRework;
      fill = _kRework.withValues(alpha: 0.10);
      ink = _kRework;
    } else if (running) {
      ring = _kRunning;
      fill = _kRunning.withValues(alpha: 0.12);
      ink = const Color(0xFF0E7C59);
    } else if (active) {
      ring = _kActive.withValues(alpha: 0.55);
      fill = _kActive.withValues(alpha: 0.08);
      ink = const Color(0xFF0E7C59);
    } else {
      ring = scheme.outlineVariant;
      fill = scheme.surface;
      ink = scheme.outline.withValues(alpha: 0.8);
    }
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: fill,
        border: Border.all(color: ring, width: running || rework ? 1.8 : 1.2),
        boxShadow: running || rework
            ? [BoxShadow(color: (rework ? _kRework : _kRunning).withValues(alpha: 0.18), blurRadius: 6, spreadRadius: 0.5)]
            : null,
      ),
      child: Center(
        child: Text(
          index.toString().padLeft(2, '0'),
          style: TextStyle(fontFamily: 'monospace', fontSize: size * 0.43, height: 1, color: ink, fontWeight: FontWeight.w700),
        ),
      ),
    );
  }

  // 阶段本身**不用卡片**（样板里就是纯排版）：只有一条轨道、标题和节点，靠间距和连线分区。
  Widget _stageLane(ColorScheme scheme, PipelineStatus status, PipelineGroup g, bool compact, LiveSnapshot? live) {
    final anyRunning = g.agents.any((a) => a.isRunning);
    final anyActive = g.agents.any((a) => a.isAlive);
    final hasRework = g.agents.any((a) => a.isRework);
    final reworkCount = g.agents.fold<int>(0, (n, a) => n + a.reworks);
    final selected = g.agents.where((a) => a.id == _selectedId).toList();
    // 只给**正在跑**的 agent 出行：同一阶段里每个底层 agent 占一行、上下并排（一个有多个底层 agent 时也是多行）。
    //   「正在跑」有两个来源，缺一不可：
    //     ① 流水线的 state=running（框架级：白模/出片这类**不经过大模型**的活也能显示）；
    //     ② /live 里 running=true（大模型正在流式写，行尾才有滚动文字）。
    //   只认 ② 会漏掉 Blender/ComfyUI 阶段（用户 2026-11-16 实测：白模在跑却一行都没有）。
    // liveMap 的值是**列表**：同一 agent 可能同时有多路并发调用（不同场景/段），每一路单独一行。
    final liveMap = live?.byAgent ?? const <String, List<LiveAgent>>{};
    final rows = <MapEntry<PipelineAgent, LiveAgent?>>[];
    for (final a in g.agents) {
      final hits = _liveOfRow(a, liveMap, status).where((l) => l.running).toList();
      if (hits.isNotEmpty) {
        for (final l in hits) {
          rows.add(MapEntry(a, l));
        }
      } else if (a.isRunning) {
        rows.add(MapEntry(a, null)); // 在跑但没有流式文本 → 行尾显示当前阶段
      }
    }
    final rowIds = rows.map((r) => r.key.id).toSet();
    final chips = g.agents.where((a) => !rowIds.contains(a.id)).toList();
    return Padding(
      padding: EdgeInsets.only(bottom: compact ? 9 : 11),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        Row(children: [
          Text(
            g.label,
            style: TextStyle(
              fontSize: compact ? 11 : 11.5,
              fontWeight: FontWeight.w700,
              letterSpacing: 0.1,
              // 当前阶段用深绿标题，配合左侧节点把视线拉过去。
              color: anyRunning ? const Color(0xFF0E7C59) : (anyActive ? scheme.onSurface : scheme.onSurface.withValues(alpha: 0.78)),
            ),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(g.note, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: compact ? 9 : 9.5, color: scheme.outline)),
          ),
          if (anyRunning) ...[
            const SizedBox(width: 6),
            // 同一阶段里可能多路并发（同 agent 多场景也算多路）：把条数写出来，别只写"进行中"。
            Text(rows.length > 1 ? '进行中 ${rows.length} 路' : '进行中',
                style: const TextStyle(fontSize: 8.5, fontWeight: FontWeight.w600, color: _kRunning)),
          ],
          if (hasRework) ...[
            const SizedBox(width: 6),
            Text('返工 ${reworkCount > 0 ? reworkCount : 1}', style: const TextStyle(fontSize: 8.5, color: _kRework, fontWeight: FontWeight.w600)),
          ],
        ]),
        SizedBox(height: compact ? 6 : 7),
        if (chips.isNotEmpty)
          Wrap(
            spacing: 5,
            runSpacing: compact ? 4 : 5,
            children: [for (final a in chips) _agentChip(scheme, a, compact)],
          ),
        // 正在跑的 agent：**贴在词条下面**（用户要的位置），每个一行、上下并排。
        //   有大模型流式文本就滚文本；没有（白模/出片这类）就显示当前阶段，光标照样闪，表示"它在动"。
        for (var i = 0; i < rows.length; i += 1)
          Padding(
            padding: EdgeInsets.only(top: chips.isEmpty && i == 0 ? 0 : 3),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                _LiveRow(
                  key: ValueKey('live:${rows[i].key.id}:${rows[i].value?.key ?? "phase"}'),
                  title: rows[i].value == null ? rows[i].key.label : _liveCardTitle(rows[i].key, rows[i].value!),
                  segment: rows[i].key.segment,
                  phase: rows[i].key.phase,
                  live: rows[i].value,
                  compact: compact,
                  pulse: _pulse,
                ),
                // 节点下方写明这个环节已跑多久（用户 2026-11-17：要显式，不要只说"后台在跑"）。
                _stageElapsed(scheme, status, rows[i].key, compact),
              ],
            ),
          ),
        if (selected.isNotEmpty) _chipDetail(scheme, selected.first, compact),
      ]),
    );
  }

  // 一行可能对应多个底层 agent（如「白模」＝清单/布局/尺寸…）：先按行 id 精确命中，
  //   再用这一行的 thinkingIds（后台带着该行所有 llm id）逐个找。
  // **必须支持前缀**：分镜/走位这些调用会把 id 拼成 `previs:shots:scene:2:mwj…`（带场景与一次运行的尾巴），
  //   精确匹配 `previs:shots` 一条都命中不了（用户 2026-11-16 实障：能看到 LLM 调用、界面没有实时行）。
  // 每个 id 下可能有**多条**（同一 agent 并发处理多个场景/段）：全部收下、按 key 去重。
  // 一条实时记录**只归属一个行**（用户 2026-11-17 实障：「表演」和「细化」同时挂着同一条「表演细化」）：
  //   按**最长前缀**定归属——`enrich:acting` 归「表演」（更具体），`enrich:acting:scene:2:…` 也归「表演」；
  //   `previs:shots:scene:2:mwj…` 这种带尾巴的归「镜头」。定不了归属的行不再显示这一条。
  String _ownerRowId(PipelineStatus status, String id) {
    var best = '';
    var bestLen = -1;
    for (final g in status.groups) {
      for (final a in g.agents) {
        for (final p in <String>[a.id, ...a.thinkingIds.map((t) => t.id)]) {
          final hit = id == p || id.startsWith('$p:') || id.startsWith('$p.');
          if (hit && p.length > bestLen) {
            bestLen = p.length;
            best = a.id;
          }
        }
      }
    }
    return best;
  }

  List<LiveAgent> _liveOfRow(PipelineAgent row, Map<String, List<LiveAgent>> liveMap, PipelineStatus status) {
    final out = <LiveAgent>[];
    final seen = <String>{};
    for (final entry in liveMap.entries) {
      final id = entry.key;
      if (_ownerRowId(status, id) != row.id) continue;
      for (final hit in entry.value) {
        if (seen.add(hit.key)) out.add(hit);
      }
    }
    return out;
  }

  // 卡片标题：行名 +（底层 agent 名不同的时候）具体 agent 名，例如「白模 · 清单」。
  //   同一 agent 多路并发时（id 里带 `:scene:N:…` 或 key 带场景/段后缀）把场景也带上，否则几行看起来一模一样。
  String _liveCardTitle(PipelineAgent row, LiveAgent live) {
    final name = agentName(live.id).trim();
    // 跑的就是这一行本身（如「总控」）→ 不再拼成「总控 · 总控（导演）」。
    final base = (live.id == row.id || name.isEmpty || name == row.label) ? row.label : '${row.label} · $name';
    // 分镜/走位这类 id：`previs:shots:scene:2:mwj…` → 带上「第 2 场」，几路并发才分得清。
    final sceneHit = RegExp(r':scene:([^:]+)').firstMatch(live.id);
    if (sceneHit != null) return '$base · 第 ${sceneHit.group(1)} 场';
    final key = live.key;
    if (key.isNotEmpty && key != live.id) {
      final suffix = key.startsWith('${live.id}:') ? key.substring(live.id.length + 1) : key;
      if (suffix.trim().isNotEmpty) return '$base · ${suffix.trim()}';
    }
    return base;
  }

  // agent 节点：一个圆角胶囊，灯＋名字＋（计数/返工/思考）。点一下展开明细。
  Widget _agentChip(ColorScheme scheme, PipelineAgent a, bool compact) {
    final active = a.isActive;
    final running = a.isRunning;
    final rework = a.isRework;
    final tint = rework ? _kRework : (running ? _kRunning : (active ? _kActive : null));
    final isSelected = _selectedId == a.id;
    return InkWell(
      borderRadius: BorderRadius.circular(99),
      onTap: () => setState(() => _selectedId = isSelected ? null : a.id),
      child: AnimatedContainer(
        // 选中/状态变化的底色与描边做 140ms 过渡，悬停手感更"活"；高度保持 21/22，不把胶囊养胖。
        duration: const Duration(milliseconds: 140),
        curve: Curves.easeOut,
        height: compact ? 21 : 22,
        padding: EdgeInsets.symmetric(horizontal: compact ? 6 : 7),
        decoration: BoxDecoration(
          color: isSelected
              ? scheme.primary.withValues(alpha: 0.07)
              : (tint == null ? scheme.surface : tint.withValues(alpha: 0.055)),
          borderRadius: BorderRadius.circular(99),
          border: Border.all(
            color: isSelected
                ? scheme.primary.withValues(alpha: 0.62)
                : (tint == null ? scheme.outlineVariant : tint.withValues(alpha: 0.40)),
          ),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          _BreathDot(state: a.state, animation: _pulse, size: 5.5),
          SizedBox(width: compact ? 4 : 5),
          Text(
            a.label,
            style: TextStyle(
              fontSize: compact ? 9.5 : 10,
              height: 1.1,
              color: tint == null ? scheme.outline : scheme.onSurface,
              fontWeight: tint == null ? FontWeight.w400 : FontWeight.w600,
            ),
          ),
          if (a.segment != null) ...[
            SizedBox(width: compact ? 3 : 4),
            _segTag(scheme, a.segment!, compact),
          ],
          if (a.thinking == null && a.count > 0) ...[
            const SizedBox(width: 4),
            Text('${a.count}', style: TextStyle(fontFamily: 'monospace', fontSize: 7.5, height: 1, color: scheme.outline)),
          ],
          if (rework && a.reworks > 0) ...[
            const SizedBox(width: 3),
            Text('↺${a.reworks}', style: const TextStyle(fontFamily: 'monospace', fontSize: 7.5, height: 1, color: _kRework, fontWeight: FontWeight.w600)),
          ],
          if (a.thinkingIds.isNotEmpty) ...[
            SizedBox(width: compact ? 3 : 4),
            _thinkingMark(scheme, a, compact),
          ],
        ]),
      ),
    );
  }

  // 单个 agent 的思考开关：一行背后可能有多个 agent（如「白模」），有开有关时显示 n/m，悬停/点开看明细。
  Widget _thinkingMark(ColorScheme scheme, PipelineAgent a, bool compact) {
    final ids = a.thinkingIds;
    if (ids.isEmpty) return const SizedBox.shrink();
    final onCount = ids.where((t) => t.on).length;
    final allOn = onCount == ids.length;
    final allOff = onCount == 0;
    final color = allOn ? _kActive : (allOff ? scheme.outline.withValues(alpha: 0.55) : scheme.tertiary);
    final label = allOn ? '思开' : (allOff ? '思关' : '思$onCount/${ids.length}');
    final tip = ids.map((t) => '${agentName(t.id)}（${t.id}）：${t.on ? "开" : "关"}').join('\n');
    return Tooltip(
      message: tip,
      waitDuration: const Duration(milliseconds: 300),
      child: Container(
        // 小标签式的"思开/思关"，比裸文字更整齐，也给"有开有关"留一个颜色位。
        padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 0.5),
        decoration: BoxDecoration(color: color.withValues(alpha: 0.10), borderRadius: BorderRadius.circular(3)),
        child: Text(label, style: TextStyle(fontSize: compact ? 7.2 : 7.6, height: 1.05, color: color, fontWeight: FontWeight.w600)),
      ),
    );
  }

  // 点开节点后的明细行（结构事实：阶段 / 最近一次 / 本轮次数 / 返工 / 思考逐个）。
  Widget _chipDetail(ColorScheme scheme, PipelineAgent a, bool compact) {
    final bits = <String>[];
    if (a.segment != null) bits.add('第 ${segNoLabel(a.segment)} 段');
    if (a.scene.trim().isNotEmpty) bits.add('场景 ${a.scene}');
    if (a.phase.trim().isNotEmpty) bits.add('阶段 ${a.phase}');
    final at = _timeOf(a.lastAt);
    if (at.isNotEmpty) bits.add('最近 $at');
    if (a.count > 0) bits.add('本轮 ${a.count} 次');
    if (a.reworks > 0) bits.add('返工 ${a.reworks}');
    final think = a.thinkingIds.map((t) => '${agentName(t.id)}${t.on ? "开" : "关"}').join('、');
    if (think.isNotEmpty) bits.add('思考 $think');
    if (bits.isEmpty) return const SizedBox.shrink();
    return Container(
      margin: EdgeInsets.only(top: compact ? 6 : 7),
      padding: EdgeInsets.fromLTRB(8, compact ? 5 : 6, 8, compact ? 5 : 6),
      decoration: BoxDecoration(
        color: scheme.onSurface.withValues(alpha: 0.035),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        '${a.label}｜${bits.join(' · ')}',
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontFamily: 'monospace', fontSize: compact ? 9 : 9.5, height: 1.45, color: scheme.onSurfaceVariant),
      ),
    );
  }

  // ISO 时间 → 只留时分秒（窄栏里放不下整串）。
  String _timeOf(String iso) {
    final s = iso.trim();
    if (s.length >= 19 && s.contains('T')) return s.substring(11, 19);
    return s;
  }

  // —— 卡住的环节（用户 2026-11-17）——
  // 为什么单独一块：只在顶部写"后台在跑"，用户看不出是哪个环节卡了、为什么卡；
  // 这里把服务端判好的结构事实原样摊开：第几段 · 哪个环节 · 连续失败几次 · 原因原文。
  Widget _blockedBlock(ColorScheme scheme, PipelineStatus status, bool compact) {
    final items = status.blocked;
    if (items.isEmpty) return const SizedBox.shrink();
    return Container(
      margin: EdgeInsets.only(top: compact ? 8 : 10),
      padding: EdgeInsets.only(top: compact ? 7 : 8),
      decoration: BoxDecoration(border: Border(top: BorderSide(color: scheme.outlineVariant.withValues(alpha: 0.8)))),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(children: [
            // 红点＋红字＝返工/卡住，和轨道、图例同一套色，不用 emoji。
            Container(width: 5.5, height: 5.5, decoration: const BoxDecoration(color: _kRework, shape: BoxShape.circle)),
            const SizedBox(width: 5),
            Text('卡住的环节', style: TextStyle(fontSize: compact ? 10 : 10.5, fontWeight: FontWeight.w700, color: _kRework)),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                '连续失败 ≥3 次，需要人工介入',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline),
              ),
            ),
            Text('${items.length} 处', style: const TextStyle(fontFamily: 'monospace', fontSize: 8.5, color: _kRework)),
          ]),
          for (final b in items) _blockedRow(scheme, b, compact),
        ],
      ),
    );
  }

  Widget _blockedRow(ColorScheme scheme, PipelineBlocked b, bool compact) {
    // 第一行只给"哪一段 · 哪个环节 · 几次"；原因另起一行小字，最多两行，超出省略。
    final head = [
      if (b.segment != null) _segLabel(b.segment!, compact),
      _stageLabel(b.stage),
      '连续 ${b.count} 次失败',
    ].join(' · ');
    final reason = b.reason.trim();
    return Container(
      margin: EdgeInsets.only(top: compact ? 5 : 6),
      padding: EdgeInsets.fromLTRB(compact ? 7 : 8, compact ? 5 : 6, compact ? 7 : 8, compact ? 5 : 6),
      decoration: BoxDecoration(
        color: _kRework.withValues(alpha: 0.045),
        // 用显式红色左边框标出"这一条是卡住的"，和轨道上的返工红一致。
        border: Border(left: BorderSide(color: _kRework.withValues(alpha: 0.75), width: 2.5)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            head,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: compact ? 9.5 : 10, height: 1.2, fontWeight: FontWeight.w600, color: _kRework),
          ),
          if (reason.isNotEmpty) ...[
            const SizedBox(height: 2),
            Text(
              reason,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: compact ? 9 : 9.5, height: 1.35, color: scheme.onSurfaceVariant),
            ),
          ],
        ],
      ),
    );
  }

  // —— 3D 建模队列（用户 2026-11-18）——
  // 建模是串行大任务：面板必须能看出**正在建谁、后面还排着谁、谁缺参考图永远建不了**。
  // 与「卡住的环节」同一套卡片/字号；只有缺参考图用红色（那是要人补图的硬阻塞）。
  Widget _modelingBlock(ColorScheme scheme, ModelingQueue m, bool compact) {
    final queuedNames = m.queued.take(3).map((x) => x.scene).join('、');
    final missingNames = m.missingRefs.take(3).join('、');
    String withMore(String names, int count) {
      if (names.isEmpty) return '';
      return count > 3 ? '$names 等' : names;
    }
    return Container(
      margin: EdgeInsets.only(top: compact ? 8 : 10),
      padding: EdgeInsets.only(top: compact ? 7 : 8),
      decoration: BoxDecoration(border: Border(top: BorderSide(color: scheme.outlineVariant.withValues(alpha: 0.8)))),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(children: [
            Container(width: 5.5, height: 5.5, decoration: const BoxDecoration(color: _kActive, shape: BoxShape.circle)),
            const SizedBox(width: 5),
            Text('3D 建模（串行）', style: TextStyle(fontSize: compact ? 10 : 10.5, fontWeight: FontWeight.w700, color: scheme.onSurface)),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                '一次只建一个场景',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline),
              ),
            ),
            Text('${m.countTotal} 场', style: TextStyle(fontFamily: 'monospace', fontSize: 8.5, color: scheme.outline)),
          ]),
          Container(
            margin: EdgeInsets.only(top: compact ? 5 : 6),
            padding: EdgeInsets.fromLTRB(compact ? 7 : 8, compact ? 4 : 5, compact ? 7 : 8, compact ? 4 : 5),
            decoration: BoxDecoration(
              color: scheme.onSurface.withValues(alpha: 0.03),
              border: Border(left: BorderSide(color: _kActive.withValues(alpha: 0.55), width: 2.5)),
            ),
            child: Wrap(
              spacing: compact ? 12 : 16,
              runSpacing: 3,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                _modelingPiece(scheme, '正在建',
                    m.running.isEmpty ? '空闲' : m.running.join('、'),
                    m.running.isEmpty ? scheme.outline : _kRunning, compact),
                _modelingPiece(scheme, '排队',
                    queuedNames.isEmpty ? '${m.countQueued} 个' : '${m.countQueued} 个 · ${withMore(queuedNames, m.countQueued)}',
                    scheme.onSurfaceVariant, compact),
                _modelingPiece(scheme, '缺参考图',
                    missingNames.isEmpty ? '${m.countMissingRefs} 个' : '${m.countMissingRefs} 个 · ${withMore(missingNames, m.countMissingRefs)}',
                    m.countMissingRefs > 0 ? _kRework : scheme.outline, compact),
                _modelingPiece(scheme, '已建完', '${m.countModeled} 个', scheme.onSurfaceVariant, compact),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // —— 材料已就绪的段（用户 2026-11-18）——
  // 口径：有 acting.md + shotlist.json 就能进准备链；其余缺什么直接写出来（灰字），不让人猜。
  // 与「3D 建模（串行）」同一套卡片/字号，只列前 8 段（窄栏里不把面板撑高）。
  Widget _materialsBlock(ColorScheme scheme, MaterialStatus m, bool compact) {
    // 三列排（用户 2026-11-19：两列还有空白，三列装得下）；每列最多 8 段。
    const perCol = 8;
    // 已出正片的段不再展示（用户 2026-11-18）；"质检要重出正片"的段会以红色保留。
    final visible = m.rows.where((r) => !r.finished).toList();
    final shown = visible.take(perCol * 3).toList();
    final rest = visible.length - shown.length;
    final per = (shown.length / 3).ceil();
    final columns = <List<MaterialRow>>[];
    for (var i = 0; i < 3; i += 1) {
      final from = i * per;
      if (from >= shown.length) break;
      columns.add(shown.sublist(from, math.min(shown.length, from + per)));
    }
    return Container(
      margin: EdgeInsets.only(top: compact ? 8 : 10),
      padding: EdgeInsets.only(top: compact ? 7 : 8),
      decoration: BoxDecoration(border: Border(top: BorderSide(color: scheme.outlineVariant.withValues(alpha: 0.8)))),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(children: [
            Container(width: 5.5, height: 5.5, decoration: const BoxDecoration(color: _kActive, shape: BoxShape.circle)),
            const SizedBox(width: 5),
            Text('材料已就绪', style: TextStyle(fontSize: compact ? 10 : 10.5, fontWeight: FontWeight.w700, color: scheme.onSurface)),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                '待推进 ${m.countPending} 段 · 材料齐 ${m.countReadyForPrepare} 段'
                '${m.countRework > 0 ? " · 待重出 ${m.countRework} 段" : ""} · 已出正片 ${m.countFinished} 段',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.right,
                style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline),
              ),
            ),
          ]),
          Container(
            margin: EdgeInsets.only(top: compact ? 5 : 6),
            padding: EdgeInsets.fromLTRB(compact ? 7 : 8, compact ? 4 : 5, compact ? 7 : 8, compact ? 4 : 5),
            decoration: BoxDecoration(
              color: scheme.onSurface.withValues(alpha: 0.03),
              border: Border(left: BorderSide(color: _kActive.withValues(alpha: 0.55), width: 2.5)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (var i = 0; i < columns.length; i += 1) ...[
                      if (i > 0) SizedBox(width: compact ? 8 : 10),
                      Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
                        for (final r in columns[i]) _materialRow(scheme, r, compact),
                      ])),
                    ],
                  ],
                ),
                if (shown.isEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text('没有待推进的段（全部已出正片）', style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline)),
                  ),
                if (rest > 0)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text('还有 $rest 段', style: TextStyle(fontSize: compact ? 8.5 : 9, color: scheme.outline)),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _materialRow(ColorScheme scheme, MaterialRow r, bool compact) {
    final label = r.label;
    final text = label.isEmpty ? '第 ${r.segLabel} 段' : '第 ${r.segLabel} 段 · $label';
    final ready = r.readyForPrepare;
    // 第一行：段号 + 场景/标题；第二行：下一步 + 上游还缺什么（草稿/正片由"下一步"表达，不重复列）。
    final stateText = r.state.isNotEmpty ? r.state : (ready ? '待写提示词' : '缺材料');
    final missingText = r.missingInputs.isEmpty ? '' : ' · 缺 ${r.missingInputs.join("、")}';
    // **真实卡点**（服务端 segmentWhy 判定）：提示词过期 / 等确认卡 / 连续失败封期 / 等 Blender。
    //   以前这些都不显示，面板只写"待出正片"，看起来像调度不动（用户 2026-11-26）。
    final whyText = r.why.isEmpty ? '' : ' · ${r.why.first}';
    // 三色口径（用户 2026-11-19）：绿＝材料齐、等出草稿/正片；橙黄＝还有缺项（"缺 …" 非空）；红＝质检要重出。
    final missingAny = missingText.isNotEmpty || stateText == '缺材料';
    final tone = r.rework ? _kRework : (missingAny ? _kWarn : _kActive);
    return Padding(
      padding: EdgeInsets.symmetric(vertical: compact ? 2 : 2.5),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            text,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: compact ? 9 : 9.5, height: 1.25, color: scheme.onSurface),
          ),
          Text(
            '$stateText$missingText$whyText',
            maxLines: r.why.isEmpty ? 1 : 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: compact ? 8 : 8.5,
              height: 1.25,
              fontWeight: tone == _kActive ? FontWeight.w600 : FontWeight.w500,
              color: tone,
            ),
          ),
        ],
      ),
    );
  }

  // 一行里的一个「标签 + 值」小段（用户 2026-11-19：竖着排太浪费，改成横排）。
  Widget _modelingPiece(ColorScheme scheme, String label, String value, Color color, bool compact) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.baseline,
      textBaseline: TextBaseline.alphabetic,
      children: [
        Text(label, style: TextStyle(fontSize: compact ? 9 : 9.5, height: 1.3, color: scheme.outline)),
        const SizedBox(width: 4),
        Text(value, style: TextStyle(fontSize: compact ? 9.5 : 10, height: 1.3, fontWeight: FontWeight.w600, color: color)),
      ],
    );
  }

  // 环节名（服务端 stage → 人话）。目前只有 prepare；其余按同一口径预留，认不出的原样显示。
  String _stageLabel(String stage) {
    switch (stage.trim()) {
      case 'prepare':
        return '准备';
      case 'segment':
        return '分段';
      case 'prompt':
        return '提示词';
      case 'draft':
        return '草稿';
      case 'final':
        return '正片';
      case 'acting':
        return '表演';
      case 'shotlist':
        return '镜头设计';
      default:
        final s = stage.trim();
        return s.isEmpty ? '环节' : s;
    }
  }

  // 该 agent 这一轮所在环节（stages 里按段号＋环节→行 的映射找**最近一条**）。
  // 为什么必须按段号：同一环节会在不同段上反复跑，只看 stage 会拿错段的开始时间。
  PipelineStage? _stageOf(PipelineStatus status, PipelineAgent a) {
    final seg = a.segment;
    if (seg == null) return null;
    PipelineStage? hit;
    var hitTs = -1;
    for (final s in status.stages) {
      if (s.segment != seg) continue;
      if (_kStageRow[s.stage] != a.id) continue;
      final ts = _tsOf(s.at.isNotEmpty ? s.at : s.startedAt);
      if (ts >= hitTs) {
        hit = s;
        hitTs = ts;
      }
    }
    return hit;
  }

  int _tsOf(String iso) => DateTime.tryParse(iso.trim())?.millisecondsSinceEpoch ?? 0;

  // 已跑多久：每次 build 用 startedAt 到 now 重算（页面 5 秒轮询，不必自己起 timer）。
  String _elapsedOf(PipelineStage s, bool compact) {
    final start = DateTime.tryParse(s.startedAt.trim());
    if (start == null) return '';
    final ms = DateTime.now().difference(start).inMilliseconds;
    final sec = ms ~/ 1000;
    if (sec < 1) return '';
    final h = sec ~/ 3600;
    final m = (sec % 3600) ~/ 60;
    final ss = sec % 60;
    if (h > 0) return compact ? '已跑 $h小时$m分' : '已跑 $h 小时 $m 分';
    if (m > 0) return compact ? '已跑 $m分$ss秒' : '已跑 $m 分 $ss 秒';
    return compact ? '已跑 $ss秒' : '已跑 $ss 秒';
  }

  // 节点下方的一行时长（匹配不到 stages／不是 running 就不占位）。
  Widget _stageElapsed(ColorScheme scheme, PipelineStatus status, PipelineAgent a, bool compact) {
    if (!a.isRunning) return const SizedBox.shrink();
    final s = _stageOf(status, a);
    if (s == null || !s.isRunning) return const SizedBox.shrink();
    final text = _elapsedOf(s, compact);
    if (text.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: EdgeInsets.only(left: compact ? 12 : 13, top: 1),
      child: Text(
        text,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontFamily: 'monospace', fontSize: compact ? 8.5 : 9, height: 1.15, color: scheme.outline),
      ),
    );
  }

  // —— 段循环：一条细轨上的 6 个节点，当前那格亮绿 ——
  Widget _loop(ColorScheme scheme, PipelineStatus status, bool compact) {
    final steps = status.steps;
    if (steps.isEmpty) return const SizedBox.shrink();
    return Container(
      padding: EdgeInsets.only(top: compact ? 8 : 10),
      decoration: BoxDecoration(border: Border(top: BorderSide(color: scheme.outlineVariant.withValues(alpha: 0.8)))),
      child: Row(children: [
        for (var i = 0; i < steps.length; i += 1) ...[
          if (i > 0)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 1),
              child: Text('›', style: TextStyle(fontSize: 9, height: 1, color: scheme.outlineVariant)),
            ),
          Expanded(child: _stepPill(scheme, steps[i], compact)),
        ],
      ]),
    );
  }

  Widget _stepPill(ColorScheme scheme, PipelineStep s, bool compact) {
    final current = s.current;
    final done = s.done || s.state == 'active' || s.state == 'running';
    final labelColor = current
        ? const Color(0xFF0E7C59)
        : (done ? scheme.onSurfaceVariant : scheme.outline);
    return Container(
      height: compact ? 23 : 25,
      alignment: Alignment.center,
      padding: const EdgeInsets.symmetric(horizontal: 2),
      decoration: BoxDecoration(
        // 已走过的步骤给一点极淡底，当前步骤再加一层绿底+细边，未到的保持透明。
        color: current
            ? _kActive.withValues(alpha: 0.09)
            : (done ? scheme.onSurface.withValues(alpha: 0.035) : Colors.transparent),
        borderRadius: BorderRadius.circular(6),
        border: current ? Border.all(color: _kActive.withValues(alpha: 0.22)) : null,
      ),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        if (current)
          Padding(
            padding: const EdgeInsets.only(right: 3),
            child: _BreathDot(state: s.state == 'running' ? 'running' : 'active', animation: _pulse, size: 5),
          ),
        Flexible(
          child: Text(
            s.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: compact ? 9 : 9.5, fontWeight: current ? FontWeight.w700 : FontWeight.w500, color: labelColor),
          ),
        ),
        if (s.count > 0) ...[
          const SizedBox(width: 3),
          Text(
            '${s.count}',
            style: TextStyle(
              fontFamily: 'monospace',
              fontSize: 7.5,
              color: current ? const Color(0xFF0E7C59) : scheme.outline.withValues(alpha: 0.75),
            ),
          ),
        ],
      ]),
    );
  }

  Widget _legend(ColorScheme scheme, PipelineStatus status, bool compact) {
    final base = TextStyle(fontFamily: 'monospace', fontSize: compact ? 8.5 : 9, color: scheme.outline);
    return Row(children: [
      // 图例用 Wrap：窄栏里放不下会自动换行，不挤压右侧计数、也不会横向溢出。
      Expanded(
        child: Wrap(
          spacing: compact ? 10 : 12,
          runSpacing: 3,
          children: [
            _legendItem(scheme, '运行中', _kRunning),
            _legendItem(scheme, '已完成', _kActive.withValues(alpha: 0.55)),
            _legendItem(scheme, '未激活', _kIdle),
            _legendItem(scheme, '返工', _kRework),
          ],
        ),
      ),
      const SizedBox(width: 8),
      // 底部只留产出计数，主视觉让给轨道和段循环。
      Text.rich(
        TextSpan(children: [
          const TextSpan(text: '草稿 '),
          TextSpan(text: '${status.draftCount}', style: TextStyle(color: scheme.onSurfaceVariant, fontWeight: FontWeight.w600)),
          const TextSpan(text: ' · 正片 '),
          TextSpan(text: '${status.finalCount}', style: const TextStyle(color: _kActive, fontWeight: FontWeight.w700)),
        ]),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: base,
      ),
    ]);
  }

  Widget _legendItem(ColorScheme scheme, String label, Color color) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Container(width: 5.5, height: 5.5, decoration: BoxDecoration(color: color, shape: BoxShape.circle)),
      const SizedBox(width: 4),
      Text(label, style: TextStyle(fontSize: 8.5, height: 1.2, color: scheme.outline)),
    ]);
  }
}

/// 段号短标签（紧凑排版用「第3段」，宽排版「第 3 段」）。
String _segLabel(num n, bool compact) => compact ? '第${segNoLabel(n)}段' : '第 ${segNoLabel(n)} 段';

Widget _segTag(ColorScheme scheme, num n, bool compact) {
  return Container(
    padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 0.5),
    decoration: BoxDecoration(
      color: scheme.primary.withValues(alpha: 0.08),
      borderRadius: BorderRadius.circular(3),
    ),
    child: Text(
      _segLabel(n, compact),
      style: TextStyle(fontFamily: 'monospace', fontSize: compact ? 7.2 : 7.6, height: 1.05, color: scheme.primary, fontWeight: FontWeight.w600),
    ),
  );
}

/// 正在运行的 agent：一行紧凑展示——呼吸点 + 名称（行名 + 底层 agent 名）+ 段号 + 流式尾巴 + 闪动光标。
/// 不做卡片、不折叠：多个在跑的 agent 直接上下并排，一眼能看出"有几个在跑、还在写"。
class _LiveRow extends StatelessWidget {
  const _LiveRow({
    super.key,
    required this.title,
    required this.segment,
    required this.phase,
    required this.live,
    required this.compact,
    required this.pulse,
  });

  final String title;
  final num? segment;
  // 流水线给的这个 agent 当前阶段（如 placement-geometry）。没有流式文本时用它说明"在干什么"。
  final String phase;
  // 大模型流式快照；null＝这个 agent 在跑但不经过大模型（白模/出片这类）。
  final LiveAgent? live;
  final bool compact;
  final Animation<double> pulse;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    // 能进这一行的都是"正在跑"：有流式快照看它自己的 running，没有快照就是框架说它在跑。
    final running = live?.running ?? true;
    final failed = (live?.error ?? '').trim().isNotEmpty;
    return SizedBox(
      height: compact ? 19 : 21,
      child: Row(children: [
        // 在跑才呼吸；结束/失败的灯静止。
        _BreathDot(state: running ? 'running' : (failed ? 'rework' : 'active'), animation: pulse, size: 5.5),
        SizedBox(width: compact ? 3 : 4),
        Flexible(
          child: Text(
            title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: compact ? 9.5 : 10, height: 1.1, color: scheme.onSurface, fontWeight: FontWeight.w600),
          ),
        ),
        if (segment != null) ...[
          const SizedBox(width: 4),
          _segTag(scheme, segment!, compact),
        ],
        SizedBox(width: compact ? 4 : 5),
        // 流式尾巴：只留最后几十个字，能看出在滚动就够，不要求读清楚。
        Expanded(
          child: Text(
            _tail(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontFamily: 'monospace', fontSize: compact ? 8.5 : 9, height: 1.1, color: scheme.outline),
          ),
        ),
        const SizedBox(width: 2),
        if (failed)
          Tooltip(
            message: live?.error ?? '',
            waitDuration: const Duration(milliseconds: 300),
            child: const Text('失败', style: TextStyle(fontSize: 8.5, height: 1.1, fontWeight: FontWeight.w600, color: _kRework)),
          )
        else if (running)
          _cursor(),
      ]),
    );
  }

  // 尾巴取正文最后约 80 字（换行压成空格）；正文为空时退回思考尾部，并标一个「思考」前缀。
  // 没有流式快照（白模/出片这类不走大模型的活）→ 用流水线给的阶段名说明"在干什么"。
  String _tail() {
    final l = live;
    if (l == null) {
      final p = phase.trim();
      return p.isEmpty ? '正在跑' : '正在跑 · $p';
    }
    final body = l.content.trim().isEmpty ? l.reasoning : l.content;
    final flat = body.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (flat.isEmpty) return l.running ? '正在准备…' : '';
    const max = 80;
    final tail = flat.length <= max ? flat : flat.substring(flat.length - max);
    return l.content.trim().isEmpty ? '思考 $tail' : tail;
  }

  // 行尾方块光标：随呼吸控制器闪动，表示这一行还在流式输出。
  Widget _cursor() {
    return AnimatedBuilder(
      animation: pulse,
      builder: (context, _) {
        final t = (1 - math.cos(pulse.value * 2 * math.pi)) / 2; // 0..1
        return Opacity(
          opacity: 0.15 + 0.85 * t,
          child: Text(
            '▍',
            style: TextStyle(fontSize: compact ? 10 : 11, height: 1, color: _kRunning),
          ),
        );
      },
    );
  }
}

/// 呼吸灯：running/rework 的灯会脉动（核心亮度 + 外圈光晕），active 静态淡绿，idle 静止。
class _BreathDot extends StatelessWidget {
  const _BreathDot({required this.state, required this.animation, required this.size, this.tint});
  final String state;
  final Animation<double> animation;
  final double size;
  // 可选的覆盖色：顶部「后台在跑」用主题 tertiary，其余沿用状态色。
  final Color? tint;

  @override
  Widget build(BuildContext context) {
    if (state != 'running' && state != 'rework') {
      // active＝本轮已完成（静态淡绿，不再呼吸）；idle＝没动（灰）。
      final done = state == 'active';
      final color = tint ?? (done ? _kActive : _kIdle);
      return SizedBox(
        width: size * 2,
        height: size * 2,
        child: Center(
          child: Container(
            width: size * 0.72,
            height: size * 0.72,
            decoration: BoxDecoration(
              color: color.withValues(alpha: done ? 0.55 : 0.45),
              shape: BoxShape.circle,
            ),
          ),
        ),
      );
    }
    final color = tint ?? (state == 'rework' ? _kRework : _kRunning);
    // 返工的心跳快一点（同一控制器，靠相位翻倍实现）。
    final speed = state == 'rework' ? 2.0 : 1.0;
    return AnimatedBuilder(
      animation: animation,
      builder: (context, _) {
        final t = (1 - math.cos(animation.value * 2 * math.pi * speed)) / 2; // 0..1
        return SizedBox(
          width: size * 2,
          height: size * 2,
          child: Center(
            child: Stack(alignment: Alignment.center, children: [
              // 外圈光晕
              Container(
                width: size * (1.55 + 0.45 * t),
                height: size * (1.55 + 0.45 * t),
                decoration: BoxDecoration(color: color.withValues(alpha: 0.10 + 0.16 * (1 - t)), shape: BoxShape.circle),
              ),
              // 核心
              Container(
                width: size * 0.92,
                height: size * 0.92,
                decoration: BoxDecoration(
                  color: color.withValues(alpha: 0.72 + 0.28 * t),
                  shape: BoxShape.circle,
                  boxShadow: [BoxShadow(color: color.withValues(alpha: 0.30 * t), blurRadius: 5, spreadRadius: 0.5)],
                ),
              ),
            ]),
          ),
        );
      },
    );
  }
}

/// 轨道竖线（样板里的“流水线”）：静止时是一条浅线；这一阶段在动时，
/// 线上叠一段往下流的高光（返工红色、流得更快），首尾各截半段。
class _RailPainter extends CustomPainter {
  _RailPainter({required this.base, required this.glow, required this.t, required this.first, required this.last});

  final Color base;
  final Color? glow;
  final double t;
  final bool first;
  final bool last;

  @override
  void paint(Canvas canvas, Size size) {
    final x = size.width / 2;
    final top = first ? 8.5 : 0.0;
    final bottom = last ? size.height - 8.5 : size.height;
    if (bottom <= top) return;
    canvas.drawLine(
      Offset(x, top),
      Offset(x, bottom),
      Paint()..color = base..strokeWidth = 1.5..strokeCap = StrokeCap.round,
    );
    final g = glow;
    if (g == null) return;
    final span = bottom - top;
    final len = span * 0.5;
    final y0 = top - len + (span + len) * t;
    final y1 = y0 + len;
    final a = y0.clamp(top, bottom).toDouble();
    final b = y1.clamp(top, bottom).toDouble();
    if (b <= a) return;
    final shader = LinearGradient(
      begin: Alignment.topCenter,
      end: Alignment.bottomCenter,
      colors: [g.withValues(alpha: 0.0), g.withValues(alpha: 0.55), g.withValues(alpha: 0.0)],
    ).createShader(Rect.fromLTRB(x - 1.5, y0, x + 1.5, y1));
    canvas.drawLine(
      Offset(x, a),
      Offset(x, b),
      Paint()..shader = shader..strokeWidth = 1.5..strokeCap = StrokeCap.round,
    );
  }

  @override
  bool shouldRepaint(covariant _RailPainter old) =>
      old.t != t || old.base != base || old.glow != glow || old.first != first || old.last != last;
}
