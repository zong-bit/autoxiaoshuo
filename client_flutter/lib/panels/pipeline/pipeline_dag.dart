import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import '../../core/state.dart';
import '../../core/tokens.dart';
import 'stage_meta.dart';

/// 流水线 DAG：A0-A10 阶段按列排布，CustomPaint 画依赖连线，点节点看详情/放行审核门。
class PipelineDag extends StatefulWidget {
  const PipelineDag({super.key, required this.state, required this.onError, required this.onNotice});
  final AppState state;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<PipelineDag> createState() => _PipelineDagState();
}

class _PipelineDagState extends State<PipelineDag> with SingleTickerProviderStateMixin {
  String? _selected;
  bool _approving = false;

  // 画布平移：自己管两个滚动轴（滚轮 + 按住拖动都能平移，不用去找滚动条）
  final ScrollController _hCtrl = ScrollController();
  final ScrollController _vCtrl = ScrollController();
  bool _panning = false;
  Offset _panLast = Offset.zero;

  // 连线流光：全局一条 1.2s 循环，驱动 _EdgesPainter 重绘（流动渐变的相位）。
  // 默认不转，由 build 里的 _syncFlow 按"是否有节点在跑"启停。
  late final AnimationController _flowCtrl = AnimationController(vsync: this, duration: const Duration(milliseconds: 1200));

  @override
  void dispose() {
    _flowCtrl.dispose();
    _hCtrl.dispose();
    _vCtrl.dispose();
    super.dispose();
  }

  void _panBy(double dx, double dy) {
    if (_hCtrl.hasClients) {
      final max = _hCtrl.position.maxScrollExtent;
      _hCtrl.jumpTo((_hCtrl.offset + dx).clamp(0.0, max));
    }
    if (_vCtrl.hasClients) {
      final max = _vCtrl.position.maxScrollExtent;
      _vCtrl.jumpTo((_vCtrl.offset + dy).clamp(0.0, max));
    }
  }

  // 卡片做成"竖着的"（高 > 宽）：生成内容能一次看到十几行，不用追着滚
  static const double _nodeW = 200;
  static const double _nodeH = 240;
  static const double _colGap = 32;
  static const double _rowGap = 26;
  static const double _padX = 20;
  static const double _padY = 16;
  static const double _gutter = 76;

  AppState get s => widget.state;

  // 层级 → 该层的节点（按 kPipelineStages 顺序，自上而下组织架构）
  Map<int, List<StageMeta>> get _levels {
    final byLevel = <int, List<StageMeta>>{};
    for (final st in kPipelineStages) {
      (byLevel[st.level] ??= []).add(st);
    }
    return byLevel;
  }

  int get _maxLevel => kPipelineStages.map((e) => e.level).reduce((a, b) => a > b ? a : b);

  double get _levelWidth {
    final levels = _levels;
    var maxW = 0.0;
    for (final list in levels.values) {
      final w = list.length * _nodeW + (list.length - 1) * _colGap;
      if (w > maxW) maxW = w;
    }
    return maxW;
  }

  // 节点左上角坐标：同层横向居中排开，层级决定纵向（自上而下的组织架构）
  Offset _nodePos(StageMeta meta) {
    final list = _levels[meta.level]!;
    final myWidth = list.length * _nodeW + (list.length - 1) * _colGap;
    final offsetX = (_levelWidth - myWidth) / 2;
    final index = list.indexOf(meta);
    final x = _padX + _gutter + offsetX + index * (_nodeW + _colGap);
    final y = _padY + meta.level * (_nodeH + _rowGap);
    return Offset(x, y);
  }

  double get _canvasW => _padX * 2 + _gutter + _levelWidth;

  double get _canvasH => _padY * 2 + (_maxLevel + 1) * _nodeH + _maxLevel * _rowGap;

  Color _statusColor(Tokens t, String status) {
    switch (status) {
      case 'done': return t.green;
      case 'running': return t.teal;
      case 'degraded': return t.amber;
      case 'failed': return t.red;
      case 'needs_review': return t.amber;
      case 'skipped': return t.muted;
      default: return t.lineStrong;
    }
  }

  /// 当前处于运行中的阶段 id（含"有流式输出但状态事件还没到"的兜底），
  /// 用于把流光画到这些节点的入边上。
  Set<String> _runningIds() {
    final ids = <String>{};
    for (final meta in kPipelineStages) {
      final st = stageStateOf(s.job, meta.id);
      final raw = st['status'] as String? ?? 'pending';
      final streaming = (s.stageStream[meta.id] ?? '').trim().isNotEmpty ||
          (s.stageStreamReasoning[meta.id] ?? '').trim().isNotEmpty;
      if (raw == 'running' || (raw == 'pending' && streaming)) ids.add(meta.id);
    }
    return ids;
  }

  /// 只有画布上确实有节点在跑时才让全局动画循环转起来——否则整块 CustomPaint
  /// 会被动 60fps 重绘（连线多时白白吃 CPU，拖动还会发涩）。
  void _syncFlow(Set<String> runningIds) {
    if (runningIds.isEmpty) {
      if (_flowCtrl.isAnimating) _flowCtrl.stop();
    } else if (!_flowCtrl.isAnimating) {
      _flowCtrl.repeat();
    }
  }

  Future<void> _approve(StageMeta meta) async {
    if (s.jobId == null || _approving) return;
    setState(() => _approving = true);
    try {
      await s.api.approveStage(s.jobId!, meta.id);
      await s.refreshJob();
      widget.onNotice('已放行「${meta.title}」');
    } catch (e) {
      widget.onError('放行失败：$e');
    } finally {
      if (mounted) setState(() => _approving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    if (s.job == null) {
      return Center(child: Text('还没有任务数据', style: Txt.base.copyWith(color: t.muted)));
    }
    final runningIds = _runningIds();
    _syncFlow(runningIds);
    return Row(
      children: [
        Expanded(
          // 画布拖动：按住空白处（或任意位置）拖动可平移整张组织架构图，
          // 滚轮同样可平移（竖向滚 + Shift 横向滚）。用原始指针事件实现，
          // 不占用 Flutter 的手势竞技场——点节点仍然是点击、拖动才是平移。
          child: MouseRegion(
            cursor: _panning ? SystemMouseCursors.grabbing : SystemMouseCursors.grab,
            child: Listener(
              behavior: HitTestBehavior.opaque,
              onPointerDown: (e) {
                if (e.buttons & kPrimaryButton == 0) return;
                setState(() {
                  _panning = true;
                  _panLast = e.position;
                });
              },
              onPointerMove: (e) {
                if (!_panning || e.buttons & kPrimaryButton == 0) return;
                final d = e.position - _panLast;
                _panLast = e.position;
                _panBy(-d.dx, -d.dy);
              },
              onPointerUp: (_) {
                if (_panning) setState(() => _panning = false);
              },
              onPointerCancel: (_) {
                if (_panning) setState(() => _panning = false);
              },
              onPointerSignal: (e) {
                if (e is! PointerScrollEvent) return;
                _panBy(e.scrollDelta.dx, e.scrollDelta.dy);
              },
              child: SingleChildScrollView(
                controller: _vCtrl,
                physics: const NeverScrollableScrollPhysics(),
                scrollDirection: Axis.vertical,
                child: SingleChildScrollView(
                  controller: _hCtrl,
                  physics: const NeverScrollableScrollPhysics(),
                  scrollDirection: Axis.horizontal,
                  child: SizedBox(
                    width: _canvasW,
                    height: _canvasH,
                    child: Stack(
                      children: [
                        Positioned.fill(
                          child: CustomPaint(
                            painter: _EdgesPainter(
                              stages: kPipelineStages,
                              posOf: _nodePos,
                              nodeW: _nodeW,
                              nodeH: _nodeH,
                              colorFor: (id) => _statusColor(t, stageStateOf(s.job, id)['status'] as String? ?? 'pending'),
                              lineColor: t.lineStrong,
                              // 选中节点时：与它直接相连的线高亮成青色，其余线压暗便于分辨
                              highlightId: _selected,
                              highlightColor: t.teal,
                              // 运行中节点的入边流光：流动相位由这条动画驱动（自动重绘）
                              flow: _flowCtrl,
                              runningIds: runningIds,
                            ),
                          ),
                        ),
                        // 行首组名：把"到底怎么分级"直接写出来（总负责 → 各专业组）
                        for (final entry in _levels.entries)
                          Positioned(
                            left: _padX,
                            top: _padY + entry.key * (_nodeH + _rowGap) + _nodeH / 2 - 9,
                            width: _gutter - 10,
                            child: Text(
                              entry.value.first.group,
                              textAlign: TextAlign.right,
                              style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w600),
                            ),
                          ),
                        for (final meta in kPipelineStages)
                          Positioned(
                            left: _nodePos(meta).dx,
                            top: _nodePos(meta).dy,
                            width: _nodeW,
                            height: _nodeH,
                            child: _NodeCard(
                              meta: meta,
                              stage: stageStateOf(s.job, meta.id),
                              color: _statusColor(t, stageStateOf(s.job, meta.id)['status'] as String? ?? 'pending'),
                              selected: _selected == meta.id,
                              // 该角色正在生成的内容（实时流式增量，卡片内直接显示尾巴几行）
                              stream: s.stageStream[meta.id],
                              streamReasoning: s.stageStreamReasoning[meta.id],
                              onTap: () => setState(() => _selected = _selected == meta.id ? null : meta.id),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        // 详情侧栏（状态/依赖/尝试次数/审核门；实时流式输出已统一挪到最右栏「agent 实时输出」）
        Container(
          width: 320,
          decoration: BoxDecoration(
            color: t.surface2,
            border: Border(left: BorderSide(color: t.line)),
          ),
          child: _DetailPanel(
            meta: kPipelineStages.where((e) => e.id == _selected).firstOrNull,
            stage: _selected == null ? null : stageStateOf(s.job, _selected!),
            job: s.job,
            approving: _approving,
            onApprove: () {
              final meta = kPipelineStages.where((e) => e.id == _selected).firstOrNull;
              if (meta != null) _approve(meta);
            },
          ),
        ),
      ],
    );
  }
}

class _NodeCard extends StatefulWidget {
  const _NodeCard({
    required this.meta,
    required this.stage,
    required this.color,
    required this.selected,
    required this.onTap,
    this.stream,
    this.streamReasoning,
  });
  final StageMeta meta;
  final Map<String, dynamic> stage;
  final Color color;
  final bool selected;
  final VoidCallback onTap;
  /// 该角色正在生成的内容（正文/思考），卡片内直接显示最新的尾巴几行
  final String? stream;
  final String? streamReasoning;

  @override
  State<_NodeCard> createState() => _NodeCardState();
}

class _NodeCardState extends State<_NodeCard> with SingleTickerProviderStateMixin {
  late final AnimationController _shine = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2600),
  );

  @override
  void didUpdateWidget(covariant _NodeCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncShine();
  }

  @override
  void initState() {
    super.initState();
    _syncShine();
  }

  void _syncShine() {
    // 与 build 里的 running 判定一致：只看状态（pending+有流＝兜底算运行中）。
    // 不能只判"流非空"——阶段结束后流内容仍保留，流光会转个不停。
    final raw = widget.stage['status'] as String? ?? 'pending';
    final streaming = (widget.stream ?? '').trim().isNotEmpty || (widget.streamReasoning ?? '').trim().isNotEmpty;
    final running = raw == 'running' || (raw == 'pending' && streaming);
    if (running && !_shine.isAnimating) {
      _shine.repeat();
    } else if (!running && _shine.isAnimating) {
      _shine.stop();
    }
  }

  @override
  void dispose() {
    _shine.dispose();
    super.dispose();
  }

  /// 卡片里只放得下两行：取流的末尾（正在写的部分），换行折叠成空格
  String _tail(String text, int max) {
    final flat = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (flat.length <= max) return flat;
    return '…${flat.substring(flat.length - max)}';
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final meta = widget.meta;
    final stage = widget.stage;
    final color = widget.color;
    final selected = widget.selected;
    final rawStatus = stage['status'] as String? ?? 'pending';
    final content = (widget.stream ?? '').trim();
    final reasoning = (widget.streamReasoning ?? '').trim();
    // 兜底：流已经在推（有正文或思考增量）就说明这一环在干活——即使阶段状态事件还没同步到，
    // 也不能显示成「待运行」（否则会出现"明明在写、卡片却说待运行"）
    final streaming = content.isNotEmpty || reasoning.isNotEmpty;
    final status = (rawStatus == 'pending' && streaming) ? 'running' : rawStatus;
    final visual = kStageVisuals[status] ?? kStageVisuals['pending']!;
    final running = status == 'running';
    // 优先显示正文（模型最终要产出的东西）；还没正文时显示思考增量，让用户看到"它正在想"。
    // 取流的**末尾**（最新写出来的部分）：卡片一屏大概放得下 180 字左右，超出部分靠 maxLines 截断，
    // 但截断只会砍掉末尾——所以这里主动把窗口收在"刚好放得下"的长度，保证最新内容一定看得见。
    final String liveText = content.isNotEmpty ? _tail(content, 180) : (reasoning.isNotEmpty ? '思考：${_tail(reasoning, 174)}' : '');
    final radius = BorderRadius.circular(9);
    // 卡片底色必须是不透明色：运行时的光环画在卡片下层（外圈 padding 2），
    // 若底色带透明（alpha 0.06）会把光环透进卡片内部，看起来"整张卡片在发光"。
    final cardBg = status == 'pending' ? t.surface : Color.alphaBlend(color.withValues(alpha: 0.06), t.surface);
    Widget card = Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
      decoration: BoxDecoration(
        borderRadius: radius,
        // 运行时不再显示状态色边框（外圈已有动态光环，两层边看着别扭），
        // 但选中态仍然保留青色描边。
        border: Border.all(
          color: selected ? t.teal : (running ? Colors.transparent : color.withValues(alpha: 0.7)),
          width: selected ? 2 : 1.2,
        ),
        color: cardBg,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(visual.icon, size: 13, color: color),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  visual.label,
                  style: Txt.tiny.copyWith(color: color, fontWeight: FontWeight.w600),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (running) const SizedBox(width: 10, height: 10, child: CircularProgressIndicator(strokeWidth: 1.6)),
              if (meta.needsReview) Icon(Icons.rate_review_outlined, size: 12, color: t.amber),
            ],
          ),
          const SizedBox(height: 3),
          Text(meta.title, style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700), maxLines: 1, overflow: TextOverflow.ellipsis),
          const SizedBox(height: 3),
          // —— 该角色正在生成的内容（卡片内实时显示）——
          Expanded(
            child: liveText.isEmpty
                ? Text(
                    running ? '正在启动…' : (status == 'pending' ? '等待上游交付' : '无文本产出'),
                    style: Txt.tiny.copyWith(color: t.muted.withValues(alpha: 0.8)),
                    maxLines: 16,
                    overflow: TextOverflow.ellipsis,
                  )
                : Text(
                    liveText,
                    style: Txt.tiny.copyWith(
                      color: running ? t.tealDark : t.muted,
                      height: 1.35,
                    ),
                    maxLines: 16,
                    overflow: TextOverflow.ellipsis,
                  ),
          ),
        ],
      ),
    );
    // 运行中：外圈一圈首尾相接的彩虹沿边框流动（4 轮彩虹，无缝闭合）。
    // 关键：沿圆角矩形的**弧长**采样，而不是用 SweepGradient——后者是
    // 「角度」扫掠，卡片长宽不等时同样的角度对应的实际线长不同，
    // 会看着快慢不一、位置不匀。
    if (running) {
      card = AnimatedBuilder(
        animation: _shine,
        builder: (context, child) => CustomPaint(
          painter: _BorderFlowPainter(
            phase: _shine.value,
            radius: 12,
            thickness: 3,
          ),
          child: child,
        ),
        child: Padding(padding: const EdgeInsets.all(3), child: card),
      );
    }
    return Material(
      color: t.surface,
      borderRadius: radius,
      child: InkWell(
        borderRadius: BorderRadius.circular(9),
        onTap: widget.onTap,
        child: card,
      ),
    );
  }
}

/// 运行中卡片的外圈流光：整圈**首尾相接**的彩虹，沿边框流动 + 整体旋转。
///
/// 要点：
///   1) 按 PathMetric 的**弧长**采样，不用 SweepGradient——后者是按角度扫掠，
///      卡片长宽不等时相同角度对应的实际线长不同，会快慢不一、位置不匀。
///   2) 色相 = (弧长占比 × cycles − 相位) 取模，沿整圈铺 cycles 轮彩虹；
///      因为 cycles 是整数，弧长 0 与整圈末尾的色相相同 → 闭合处无缝相接。
///   3) 相位随时间推进 → 彩虹沿边框流动，颜色一直在变（不是固定几色）。
class _BorderFlowPainter extends CustomPainter {
  _BorderFlowPainter({
    required this.phase,
    required this.radius,
    required this.thickness,
  })  : cycles = 4,
        step = 4;
  /// 0→1 循环的相位：决定彩虹转到哪儿了
  final double phase;
  /// 外圈圆角半径
  final double radius;
  /// 描边粗细
  final double thickness;
  /// 整圈铺几轮彩虹（＝视觉上的"几段"，首尾相接不会断开）
  final int cycles;
  /// 采样步长（px），越小越顺滑
  final double step;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = (Offset.zero & size).deflate(thickness / 2);
    final path = Path()..addRRect(RRect.fromRectAndRadius(rect, Radius.circular(radius)));
    final metrics = path.computeMetrics().toList();
    if (metrics.isEmpty) return;
    final metric = metrics.first;
    final total = metric.length;
    if (total <= 0) return;

    final paint = Paint()
      ..strokeWidth = thickness
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;

    var d = 0.0;
    while (d < total) {
      final next = d + step > total ? total : d + step;
      // 色相沿弧长绕 cycles 轮，再减去时间相位 → 彩虹沿边框流动
      var hue = (d / total * cycles - phase) % 1.0;
      if (hue < 0) hue += 1.0;
      paint.color = HSLColor.fromAHSL(1, hue * 360, 0.9, 0.62).toColor();
      canvas.drawPath(metric.extractPath(d, next), paint);
      d = next;
    }
  }

  @override
  bool shouldRepaint(_BorderFlowPainter old) =>
      old.phase != phase ||
      old.radius != radius ||
      old.thickness != thickness ||
      old.cycles != cycles ||
      old.step != step;
}

class _DetailPanel extends StatelessWidget {
  const _DetailPanel({
    required this.meta,
    required this.stage,
    required this.job,
    required this.approving,
    required this.onApprove,
  });
  final StageMeta? meta;
  final Map<String, dynamic>? stage;
  final Map<String, dynamic>? job;
  final bool approving;
  final VoidCallback onApprove;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    if (meta == null) {
      return const SizedBox.shrink();
    }
    final status = stage?['status'] as String? ?? 'pending';
    final visual = kStageVisuals[status] ?? kStageVisuals['pending']!;
    final error = (stage?['error'] as String?) ?? '';
    final attempts = (stage?['attempts'] as num?)?.toInt() ?? 0;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(meta!.title, style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
          const SizedBox(height: 10),
          _Row(label: '状态', child: Chip(label: Text(visual.label, style: Txt.tiny.copyWith(color: t.ink)), visualDensity: VisualDensity.compact)),
          if (meta!.dependsOn.isNotEmpty)
            _Row(label: '依赖', child: Text(meta!.dependsOn.join(' → '), style: Txt.tiny.copyWith(color: t.muted))),
          _Row(label: '尝试次数', child: Text('$attempts', style: Txt.small.copyWith(color: t.ink))),
          if (meta!.needsReview)
            _Row(label: '审核门', child: Text(stage?['approved'] == true ? '已放行' : '需人工确认', style: Txt.tiny.copyWith(color: t.amber))),
          if (error.isNotEmpty)
            _Row(label: '错误', child: Text(error, style: Txt.tiny.copyWith(color: t.red))),
          if (status == 'needs_review') ...[
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                onPressed: approving ? null : onApprove,
                icon: approving ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white)) : const Icon(Icons.check, size: 16),
                label: const Text('确认并放行下游'),
                style: FilledButton.styleFrom(backgroundColor: t.teal),
              ),
            ),
          ],
          const SizedBox(height: 14),
          Divider(color: t.line, height: 1),
          const SizedBox(height: 8),
          Text('注册表产出', style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
          const SizedBox(height: 4),
          Text('切到「注册表」页查看/编辑该阶段的权威数据契约。', style: Txt.tiny.copyWith(color: t.muted)),
        ],
      ),
    );
  }
}

/// 详情面板里的一行「标签：值」
/// （流式文本块走 panels/common.dart 的 StreamBox，只在最右栏「agent 实时输出」里使用）
class _Row extends StatelessWidget {
  const _Row({required this.label, required this.child});
  final String label;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(width: 64, child: Text(label, style: Txt.tiny.copyWith(color: t.muted))),
          Expanded(child: Align(alignment: Alignment.centerLeft, child: child)),
        ],
      ),
    );
  }
}

class _EdgesPainter extends CustomPainter {
  _EdgesPainter({
    required this.stages,
    required this.posOf,
    required this.nodeW,
    required this.nodeH,
    required this.colorFor,
    required this.lineColor,
    this.highlightId,
    this.highlightColor = const Color(0xFF14B8A6),
    this.flow,
    this.runningIds = const {},
  }) : super(repaint: flow);
  final List<StageMeta> stages;
  final Offset Function(StageMeta) posOf;
  final double nodeW;
  final double nodeH;
  final Color Function(String id) colorFor;
  final Color lineColor;
  /// 选中的节点 id：与它直接相连（父/子/数据依赖）的线高亮，其余线压暗
  final String? highlightId;
  final Color highlightColor;
  /// 驱动流光动画的全局循环（0→1），同时作为 repaint 信号源
  final Animation<double>? flow;
  /// 运行中的节点 id：它们的入边画流光
  final Set<String> runningIds;

  double get _phase => flow?.value ?? 0;

  /// 一个色相周期铺开的线长（px）：决定彩虹条纹的疏密
  static const double _hueWavelength = 170;

  /// 实线流光：整条线是连续实线（不再有虚线间隙、也不叠加静态底线），
  /// 颜色按「沿线位置 − 时间」取色相——相位随时间推进，彩虹条纹就沿
  /// 连线从上游向下游流动。参考 React Flow animated edge 的位移思路，
  /// 但用连续实线＋动态取色替代了 dash 动画。
  static void _drawFlowGradient(Canvas canvas, Path path, double strokeWidth, double phase) {
    const step = 6.0; // 采样段长，越小越平滑
    final travel = phase * _hueWavelength;
    final paint = Paint()
      ..strokeWidth = strokeWidth
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;
    for (final metric in path.computeMetrics()) {
      var d = 0.0;
      while (d < metric.length) {
        final next = d + step;
        // Dart 的 % 已保证非负，无需再归一（见 _BorderFlowPainter 里的说明）
        final hue = ((d - travel) / _hueWavelength) % 1.0;
        paint.color = HSLColor.fromAHSL(0.95, hue * 360, 0.85, 0.6).toColor();
        canvas.drawPath(
          metric.extractPath(d, next > metric.length ? metric.length : next),
          paint,
        );
        d = next;
      }
    }
  }

  @override
  void paint(Canvas canvas, Size size) {
    final byId = {for (final st in stages) st.id: st};
    final phase = _phase;
    for (final target in stages) {
      // 上游集合＝组织汇报线（parent）＋数据依赖线（dependsOn）。
      // 两类关系都画，但线条样式统一成实线（不再用虚线区分）。
      final parentId = target.parent;
      final fromIds = <String>[];
      if (parentId != null && byId.containsKey(parentId)) fromIds.add(parentId);
      for (final dep in target.dependsOn) {
        if (dep == parentId || !byId.containsKey(dep) || fromIds.contains(dep)) continue;
        fromIds.add(dep);
      }
      for (final fromId in fromIds) {
        final from = posOf(byId[fromId]!) + Offset(nodeW / 2, nodeH);
        final to = posOf(target) + Offset(nodeW / 2, 0);
        final midY = (from.dy + to.dy) / 2;
        final path = Path()
          ..moveTo(from.dx, from.dy)
          ..cubicTo(from.dx, midY, to.dx, midY, to.dx, to.dy);
        final related = highlightId != null && (fromId == highlightId || target.id == highlightId);
        final flowing = runningIds.contains(target.id) && (highlightId == null || related);
        Color edgeColor;
        double width;
        if (highlightId != null) {
          edgeColor = related ? highlightColor : lineColor.withValues(alpha: 0.15);
          width = related ? 2.6 : 1.2;
        } else {
          edgeColor = colorFor(fromId).withValues(alpha: 0.45);
          width = 1.4;
        }
        if (flowing) {
          // 运行中的入边：静态底线整条让位给流动渐变（实线变色）
          _drawFlowGradient(canvas, path, width + 1.2, phase);
        } else {
          canvas.drawPath(
            path,
            Paint()
              ..color = edgeColor
              ..strokeWidth = width
              ..style = PaintingStyle.stroke
              ..strokeCap = StrokeCap.round,
          );
        }
        // 子节点上沿的小圆点：表示"这一环归属于上面那个人"
        canvas.drawCircle(to, related ? 3.4 : 2.6, Paint()..color = highlightId != null ? edgeColor : colorFor(fromId));
      }
    }
  }

  @override
  bool shouldRepaint(_EdgesPainter old) => true;
}
