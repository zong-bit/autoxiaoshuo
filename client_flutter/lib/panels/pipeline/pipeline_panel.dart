import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../core/state.dart';
import '../../core/tokens.dart';
import 'pipeline_dag.dart';
import 'pipeline_rail.dart';
import 'registry_browser.dart';
import 'stage_meta.dart';

/// 多Agent流水线工作台浮层：Tab1=流水线 DAG（阶段状态+审核门），Tab2=注册表浏览器；
/// 最右侧固定一列右栏（上半＝团队对话，下半＝agent 实时输出），Tab 切换不影响它。
/// 数据源：job.pipeline / job.registries（SSE snapshot 已带）；打开时再主动拉一次兜底。
class PipelinePanel extends StatefulWidget {
  const PipelinePanel({
    super.key,
    required this.state,
    required this.onClose,
    required this.onError,
  });
  final AppState state;
  final VoidCallback onClose;
  final void Function(String) onError;

  @override
  State<PipelinePanel> createState() => _PipelinePanelState();
}

class _PipelinePanelState extends State<PipelinePanel> {
  String _tab = 'dag';
  bool _loading = false;

  AppState get s => widget.state;

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  Future<void> _refresh() async {
    if (s.jobId == null) return;
    setState(() => _loading = true);
    try {
      await s.refreshJob(); // snapshot 里带 pipeline 与 registries
      // 旧任务的 registries 由后端按需推导：调一次读接口触发推导并合并进 job
      final r = await s.api.getRegistries(s.jobId!);
      if (r is Map && r['registries'] is Map && s.job != null) {
        s.job!['registries'] = (r['registries'] as Map).cast<String, dynamic>();
      }
    } catch (e) {
      widget.onError('$e');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  int get _reviewCount {
    var n = 0;
    for (final stage in kPipelineStages) {
      if (stageStateOf(s.job, stage.id)['status'] == 'needs_review') n += 1;
    }
    return n;
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final screen = MediaQuery.of(context).size;
    final maxW = screen.width - 40;
    final maxH = screen.height - 40;
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: Container(color: Colors.black.withValues(alpha: 0.35)),
          ),
        ),
        // 位置可拖：pipelineX/Y < 0 表示未设置（自动居中），拖动标题栏后记录左上角坐标
        ValueListenableBuilder<double>(
          valueListenable: s.pipelineX,
          builder: (context, px, _) => ValueListenableBuilder<double>(
            valueListenable: s.pipelineY,
            builder: (context, py, _) => ValueListenableBuilder<double>(
              valueListenable: s.pipelineWidth,
              builder: (context, savedW, _) => ValueListenableBuilder<double>(
                valueListenable: s.pipelineHeight,
                builder: (context, savedH, _) {
                  final w = savedW.clamp(640.0, maxW);
                  final h = savedH > 0 ? savedH.clamp(360.0, maxH) : screen.height * 0.88;
                  final maxLeft = math.max(0.0, screen.width - w);
                  final maxTop = math.max(0.0, screen.height - h);
                  final left = px < 0 ? maxLeft / 2 : px.clamp(0.0, maxLeft);
                  final top = py < 0 ? maxTop / 2 : py.clamp(0.0, maxTop);
                  return Positioned(
                    left: left,
                    top: top,
                    child: Stack(
                      clipBehavior: Clip.none,
                      children: [
                        SizedBox(
                          width: w,
                          height: h,
                          child: _panelBody(t, w, h, screen),
                        ),
                        // 右缘把手：调宽（双击恢复默认 980）
                        Positioned(
                          right: -7,
                          top: 12,
                          bottom: 12,
                          child: _ResizeHandle(
                            vertical: false,
                            onDrag: (dx) => s.pipelineWidth.value =
                                (s.pipelineWidth.value + dx * 2).clamp(640.0, maxW),
                            onDoubleTap: () => s.pipelineWidth.value = 980,
                          ),
                        ),
                        // 下缘把手：调高（双击恢复自适应屏高88%）
                        Positioned(
                          bottom: -7,
                          left: 12,
                          right: 12,
                          child: _ResizeHandle(
                            vertical: true,
                            onDrag: (dy) {
                              final base = s.pipelineHeight.value > 0 ? s.pipelineHeight.value : screen.height * 0.88;
                              s.pipelineHeight.value = (base + dy * 2).clamp(360.0, maxH);
                            },
                            onDoubleTap: () => s.pipelineHeight.value = 0,
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _panelBody(Tokens t, double w, double h, Size screen) {
    return Container(
      decoration: BoxDecoration(
        color: t.surface,
        borderRadius: BorderRadius.circular(AppTokens.panelRadius),
        border: Border.all(color: t.line),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          // 标题栏即拖动区：按住拖可移动整个浮层（内部按钮的点击不受影响）
          MouseRegion(
            cursor: SystemMouseCursors.move,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onPanUpdate: (d) {
                final curX = s.pipelineX.value < 0 ? (screen.width - w) / 2 : s.pipelineX.value;
                final curY = s.pipelineY.value < 0 ? (screen.height - h) / 2 : s.pipelineY.value;
                s.pipelineX.value = (curX + d.delta.dx).clamp(0.0, math.max(0.0, screen.width - w));
                s.pipelineY.value = (curY + d.delta.dy).clamp(0.0, math.max(0.0, screen.height - h));
              },
              child: Container(
                height: 44,
                padding: const EdgeInsets.symmetric(horizontal: 16),
                decoration: BoxDecoration(
                  color: t.surface2,
                  border: Border(bottom: BorderSide(color: t.line)),
                ),
                child: Row(
              children: [
                Icon(Icons.account_tree_outlined, size: 16, color: t.tealDark),
                const SizedBox(width: 8),
                Text('多Agent流水线', style: Txt.panelTitle.copyWith(color: t.ink)),
                const SizedBox(width: 12),
                _TabButton(label: '流水线图', active: _tab == 'dag', badge: _reviewCount, onTap: () => setState(() => _tab = 'dag')),
                _TabButton(label: '注册表', active: _tab == 'registries', onTap: () => setState(() => _tab = 'registries')),
                const Spacer(),
                if (_loading)
                  const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                IconButton(
                  tooltip: '刷新',
                  icon: const Icon(Icons.refresh, size: 16),
                  color: t.tealDark,
                  onPressed: _refresh,
                ),
                IconButton(
                  tooltip: '关闭',
                  icon: const Icon(Icons.close, size: 18),
                  color: t.muted,
                  onPressed: widget.onClose,
                ),
                  ],
                ),
              ),
            ),
          ),
          Expanded(
            // 右栏（上半＝团队对话，下半＝agent 实时输出）与主区同屏：开关由顶栏「团队对话」按钮
            // 与栏内「收起」共享，所以这里按 ValueNotifier 重建；面板被拖窄时 railWidthFor 会退回窄条。
            child: ValueListenableBuilder<bool>(
              valueListenable: s.dialogueRailOpen,
              builder: (context, open, _) => LayoutBuilder(
                builder: (context, box) {
                  final railW = open ? railWidthFor(box.maxWidth) : kRailCollapsedWidth;
                  return Row(
                    children: [
                      Expanded(
                        child: s.jobId == null
                            ? Center(child: Text('还没有选中任务', style: Txt.base.copyWith(color: t.muted)))
                            : AnimatedSwitcher(
                                duration: const Duration(milliseconds: 120),
                                child: _tab == 'dag'
                                    ? PipelineDag(key: const ValueKey('dag'), state: s, onError: widget.onError, onNotice: _onNotice)
                                    : RegistryBrowser(key: const ValueKey('reg'), state: s, onError: widget.onError),
                              ),
                      ),
                      PipelineRail(state: s, width: railW),
                    ],
                  );
                },
              ),
            ),
          ),
        ],
      ),
    );
  }

  void _onNotice(String msg) {
    if (mounted) setState(() {});
    debugPrint('pipeline: $msg');
  }
}

class _ResizeHandle extends StatefulWidget {
  const _ResizeHandle({required this.vertical, required this.onDrag, this.onDoubleTap});
  final bool vertical; // true=横向条（调高），false=纵向条（调宽）
  final void Function(double delta) onDrag;
  final VoidCallback? onDoubleTap;

  @override
  State<_ResizeHandle> createState() => _ResizeHandleState();
}

class _ResizeHandleState extends State<_ResizeHandle> {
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
      cursor: widget.vertical ? SystemMouseCursors.resizeRow : SystemMouseCursors.resizeColumn,
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onPanStart: (_) => _active.value = true,
        onPanUpdate: (d) => widget.onDrag(widget.vertical ? d.delta.dy : d.delta.dx),
        onPanEnd: (_) => _active.value = false,
        onDoubleTap: widget.onDoubleTap,
        child: SizedBox(
          width: widget.vertical ? null : 14,
          height: widget.vertical ? 14 : null,
          child: Center(
            child: ValueListenableBuilder<bool>(
              valueListenable: _active,
              builder: (context, active, _) => AnimatedContainer(
                duration: const Duration(milliseconds: 120),
                width: widget.vertical ? double.infinity : (active ? 4 : 2),
                height: widget.vertical ? (active ? 4 : 2) : double.infinity,
                margin: EdgeInsets.symmetric(
                  horizontal: widget.vertical ? 8 : (active ? 5 : 6),
                  vertical: widget.vertical ? (active ? 5 : 6) : 8,
                ),
                decoration: BoxDecoration(
                  color: active ? t.teal : t.lineStrong,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _TabButton extends StatelessWidget {
  const _TabButton({required this.label, required this.active, this.badge = 0, required this.onTap});
  final String label;
  final bool active;
  final int badge;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(right: 4),
      child: Material(
        color: active ? t.tealSoft : Colors.transparent,
        borderRadius: BorderRadius.circular(7),
        child: InkWell(
          borderRadius: BorderRadius.circular(7),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(label, style: Txt.small.copyWith(color: active ? t.tealDark : t.muted, fontWeight: FontWeight.w600)),
                if (badge > 0) ...[
                  const SizedBox(width: 4),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                    decoration: BoxDecoration(color: t.amber, borderRadius: BorderRadius.circular(8)),
                    child: Text('$badge', style: Txt.tiny.copyWith(color: Colors.white, height: 1.2)),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
