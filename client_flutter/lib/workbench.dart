import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';
import 'package:media_kit_video/media_kit_video.dart';

import 'core/api.dart';
import 'core/state.dart';
import 'core/tokens.dart';
import 'panels/reference_panel.dart';
import 'panels/story_panel.dart';
import 'panels/segments_panel.dart';
import 'panels/run_panel.dart';
import 'panels/generated_media_panel.dart';
import 'panels/position_confirm_overlay.dart';
import 'panels/pipeline/pipeline_panel.dart';
import 'previz/previz_panel.dart';
import 'settings_panel.dart';

/// 工作台主界面：复刻 React 版 workbench 网格布局。
/// 拖拽铁律：拖动期间只改 ValueNotifier + 自定义布局重绘，不 setState 整树。
class Workbench extends StatefulWidget {
  const Workbench({super.key, required this.state});
  final AppState state;

  @override
  State<Workbench> createState() => _WorkbenchState();
}

class _WorkbenchState extends State<Workbench> {
  final GlobalKey<ScaffoldMessengerState> _messengerKey = GlobalKey();
  Player? _player;
  VideoController? _videoController;
  StreamSubscription? _completedSub;
  String? _playedUrl;
  bool _settingsOpen = false;
  bool _pipelineOpen = false;
  bool _previzOpen = false;
  String? _error;
  String? _notice;
  bool _booting = true;
  String _bootServer = '';

  AppState get s => widget.state;

  @override
  void initState() {
    super.initState();
    MediaKit.ensureInitialized();
    _bootServer = s.base;
    _bootstrap();
  }

  Future<void> _bootstrap() async {
    try {
      await s.bootstrap();
      await s.refreshAudioCount();
      if (mounted) setState(() => _booting = false);
    } catch (e) {
      if (mounted) setState(() => _error = '无法连接后端：$e');
    }
  }

  void _ensurePlayer() {
    _player ??= Player();
    _videoController ??= VideoController(_player!);
    _completedSub ??= _player!.stream.completed.listen((done) {
      if (done && _playedUrl != null) {
        // 自动连播下一段
        final results = (s.job?['results'] as List?) ?? [];
        final cur = s.activeMedia?['segmentIndex'];
        final next = results.cast<Map<String, dynamic>?>().firstWhere(
              (r) => (r?['segmentIndex'] as num? ?? 0) > (cur as num? ?? 0),
              orElse: () => null,
            );
        if (next != null) _playMedia(next);
      }
    });
  }

  void _playMedia(Map<String, dynamic> result) {
    final url = s.api.mediaUrl(result['videoUrl'] as String? ?? '');
    if (url.isEmpty) return;
    _ensurePlayer();
    _playedUrl = url;
    s.setActiveMedia({
      'videoUrl': result['videoUrl'],
      'title': result['title'] ?? '片段 ${result['segmentIndex']}',
      'segmentIndex': result['segmentIndex'],
    });
    _player!.open(Media(url), play: true);
  }

  void _stopMedia() {
    _player?.stop();
    s.setActiveMedia(null);
  }

  void showError(String msg) {
    setState(() => _error = msg);
  }

  void showNotice(String msg) {
    setState(() => _notice = msg);
  }

  /// 顶栏「团队对话」＝流水线面板右栏的显示/隐藏开关（不再弹浮层）。
  /// 右栏长在流水线面板里，所以要显示它时顺便把面板打开，否则点了看着没反应。
  void _toggleDialogueRail() {
    final show = !s.dialogueRailOpen.value;
    s.dialogueRailOpen.value = show;
    if (show && !_pipelineOpen) setState(() => _pipelineOpen = true);
  }

  @override
  void dispose() {
    _completedSub?.cancel();
    _player?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    if (_booting) {
      return BootScreen(
        server: _bootServer,
        error: _error,
        onServerChanged: (v) => setState(() => _bootServer = v),
        onConnect: () async {
          s.setServerBase(_bootServer.isEmpty ? ServerConfig.defaultBase : _bootServer);
          setState(() {
            _error = null;
            _booting = true;
          });
          await _bootstrap();
        },
      );
    }
    return PopScope(
      canPop: false,
      child: ScaffoldMessenger(
        key: _messengerKey,
        child: Scaffold(
          backgroundColor: t.bg,
          body: Stack(
            children: [
              Column(
                children: [
                  _Topbar(
                    state: s,
                    onOpenSettings: () => setState(() => _settingsOpen = true),
                    onOpenPipeline: () => setState(() => _pipelineOpen = true),
                    onOpenPreviz: () => setState(() => _previzOpen = true),
                    onToggleDialogueRail: _toggleDialogueRail,
                    onToggleAgentLog: () => s.agentLogExpanded.value = !s.agentLogExpanded.value,
                  ),
                  if (_error != null)
                    _Banner(text: _error!, isError: true, onClose: () => setState(() => _error = null)),
                  if (_notice != null)
                    _Banner(text: _notice!, isError: false, onClose: () => setState(() => _notice = null)),
                  Expanded(
                    child: _WorkbenchLayout(
                      state: s,
                      videoController: _videoController,
                      onPlayMedia: _playMedia,
                      onStopMedia: _stopMedia,
                      onError: showError,
                      onNotice: showNotice,
                    ),
                  ),
                ],
              ),
              if (_settingsOpen)
                SettingsPanel(state: s, onClose: () => setState(() => _settingsOpen = false)),
              if (_pipelineOpen)
                PipelinePanel(state: s, onClose: () => setState(() => _pipelineOpen = false), onError: showError),
              // 位置图人工确认浮层：后端挂确认门时置顶弹出，等用户点确认/跳过
              PositionConfirmOverlay(state: s, onNotice: showNotice, onError: showError),
              if (_previzOpen) PrevizOverlay(state: s, onClose: () => setState(() => _previzOpen = false)),
              // 团队对话不再单独弹浮层：它现在是流水线面板右栏的上半栏（同屏还能看 agent 实时输出）
            ],
          ),
        ),
      ),
    );
  }
}

/// 顶栏
class _Topbar extends StatelessWidget {
  const _Topbar({required this.state, required this.onOpenSettings, required this.onOpenPipeline, required this.onOpenPreviz, required this.onToggleDialogueRail, required this.onToggleAgentLog});
  final AppState state;
  final VoidCallback onOpenSettings;
  final VoidCallback onOpenPipeline;
  final VoidCallback onOpenPreviz;
  /// 开关流水线面板右栏的「团队对话」上半栏（有消息时按钮上带条数）
  final VoidCallback onToggleDialogueRail;
  final VoidCallback onToggleAgentLog;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      height: AppTokens.topbarHeight,
      padding: const EdgeInsets.symmetric(horizontal: 18),
      decoration: BoxDecoration(
        color: t.surface,
        border: Border(bottom: BorderSide(color: t.line)),
      ),
      child: Row(
        children: [
          Flexible(
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.movie_creation_outlined, color: t.tealDark, size: 22),
                const SizedBox(width: 10),
                Flexible(
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('MiniMax H3 连续剧情工作台',
                          style: Txt.brandTitle.copyWith(color: t.tealDark),
                          overflow: TextOverflow.ellipsis),
                      Text('参考图不限 · 起始帧只用于首段 · 尾帧连续性参考',
                          style: Txt.tiny.copyWith(color: t.muted),
                          overflow: TextOverflow.ellipsis),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
          if (state.serverInfo != null)
            _Pill(
              label: '后端 ${state.serverInfo!['host'] ?? '?'} · ${state.serverInfo!['codeVersion'] ?? '?'}',
              color: t.muted,
              icon: Icons.dns_outlined,
            ),
          _Pill(label: '正片模式', color: t.teal, icon: Icons.movie_outlined),
          _Pill(
            label: state.isOperator ? '操作模式' : '浏览模式',
            color: state.isOperator ? t.green : t.muted,
            icon: Icons.tune,
          ),
          _PillButton(
            label: '每段 ${state.duration} 秒',
            icon: Icons.timer_outlined,
            onTap: onOpenSettings,
          ),
          _PillButton(
            label: '流水线',
            icon: Icons.account_tree_outlined,
            onTap: onOpenPipeline,
          ),
          _PillButton(
            label: '3D 预演',
            icon: Icons.view_in_ar_outlined,
            onTap: onOpenPreviz,
          ),
          // 「团队对话」＝流水线面板右栏的显示开关（不再是浮层）：图标亮/灭即当前是否展开，
          // 有消息时照旧把条数显示在按钮上。
          ValueListenableBuilder<bool>(
            valueListenable: state.dialogueRailOpen,
            builder: (context, open, _) => _PillButton(
              label: state.dialogueMessages.isEmpty ? '团队对话' : '团队对话 ${state.dialogueMessages.length}',
              icon: open ? Icons.forum : Icons.forum_outlined,
              color: state.dialogueMessages.isEmpty ? null : t.teal,
              tooltip: open ? '收起流水线右栏的「团队对话」' : '展开流水线右栏的「团队对话」',
              onTap: onToggleDialogueRail,
            ),
          ),
          _PillButton(
            label: state.audioAssetCount > 0 ? '${state.audioAssetCount} 个角色音色' : '人声自动',
            icon: Icons.mic_none,
            color: state.audioAssetCount > 0 ? t.green : t.muted,
            onTap: onOpenSettings,
          ),
          ValueListenableBuilder<bool>(
            valueListenable: state.agentLogExpanded,
            builder: (context, expanded, _) => TextButton.icon(
              onPressed: onToggleAgentLog,
              icon: Icon(expanded ? Icons.smart_toy : Icons.smart_toy_outlined, size: 16),
              label: Text(expanded ? '收起总控' : '总控导演'),
              style: TextButton.styleFrom(foregroundColor: t.tealDark),
            ),
          ),
                    ],
                  ),
                ),
              ),
            ),
          // 字号与主题：常驻可见区（不参与横向滚动，避免窗口窄时被挤出屏幕）
          ValueListenableBuilder<double>(
            valueListenable: state.fontScale,
            builder: (context, scale, _) => Row(
              children: [
                IconButton(
                  tooltip: '缩小字号（当前 ${(scale * 100).round()}%，范围 85%~150%）',
                  onPressed: () => state.fontScale.value = (state.fontScale.value - 0.1).clamp(0.85, 1.5),
                  icon: const Icon(Icons.text_decrease_outlined, size: 18),
                  color: t.tealDark,
                  visualDensity: VisualDensity.compact,
                  constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
                ),
                IconButton(
                  tooltip: '放大字号（当前 ${(scale * 100).round()}%，范围 85%~150%）',
                  onPressed: () => state.fontScale.value = (state.fontScale.value + 0.1).clamp(0.85, 1.5),
                  icon: const Icon(Icons.text_increase_outlined, size: 18),
                  color: t.tealDark,
                  visualDensity: VisualDensity.compact,
                  constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
                ),
                Text('${(scale * 100).round()}%', style: Txt.tiny.copyWith(color: t.muted)),
                const SizedBox(width: 4),
              ],
            ),
          ),
          IconButton(
            tooltip: state.themeMode == ThemeMode.dark ? '切换浅色主题' : '切换深色主题',
            onPressed: () => state.setThemeMode(
                state.themeMode == ThemeMode.dark ? ThemeMode.light : ThemeMode.dark),
            icon: Icon(
                state.themeMode == ThemeMode.dark ? Icons.light_mode_outlined : Icons.dark_mode_outlined,
                size: 18),
            color: t.tealDark,
            visualDensity: VisualDensity.compact,
            constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
          ),
          OutlinedButton.icon(
            onPressed: onOpenSettings,
            icon: const Icon(Icons.settings_outlined, size: 15),
            label: const Text('运行设置'),
            style: OutlinedButton.styleFrom(
              foregroundColor: t.tealDark,
              side: BorderSide(color: t.lineStrong),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(7)),
              maximumSize: const Size.fromHeight(30),
            ),
          ),
        ],
      ),
    );
  }
}

class _Pill extends StatelessWidget {
  const _Pill({required this.label, required this.color, this.icon});
  final String label;
  final Color color;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      height: 28,
      margin: const EdgeInsets.only(left: 8),
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border.all(color: t.line),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (icon != null) ...[Icon(icon, size: 13, color: color), const SizedBox(width: 5)],
          Text(label, style: Txt.small.copyWith(color: color)),
        ],
      ),
    );
  }
}

class _PillButton extends StatelessWidget {
  const _PillButton({required this.label, required this.icon, this.color, required this.onTap, this.tooltip});
  final String label;
  final IconData icon;
  final Color? color;
  final VoidCallback onTap;
  /// 悬停提示；不传就用按钮文字（有些按钮的"按下会发生什么"比文字本身更值得说清楚）
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Tooltip(
      message: tooltip ?? label,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(999),
        child: Container(
          height: 28,
          margin: const EdgeInsets.only(left: 8),
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: t.surface2,
            border: Border.all(color: t.line),
            borderRadius: BorderRadius.circular(999),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 13, color: color ?? t.muted),
              const SizedBox(width: 5),
              Text(label, style: Txt.small.copyWith(color: color ?? t.muted)),
            ],
          ),
        ),
      ),
    );
  }
}

class _Banner extends StatelessWidget {
  const _Banner({required this.text, required this.isError, required this.onClose});
  final String text;
  final bool isError;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final color = isError ? t.red : t.green;
    final soft = isError ? t.redSoft : t.greenSoft;
    return Container(
      color: soft,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      child: Row(
        children: [
          Icon(isError ? Icons.error_outline : Icons.check_circle_outline, size: 15, color: color),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: Txt.small.copyWith(color: color))),
          IconButton(icon: const Icon(Icons.close, size: 14), onPressed: onClose, color: color),
        ],
      ),
    );
  }
}

/// 工作台网格：左参考图 | 中（剧情+播放+分段）| 右运行；底部成片条。
/// 用自定义布局实现可拖拽分栏，拖拽期间只重算本布局（不重建子树）。
class _WorkbenchLayout extends StatefulWidget {
  const _WorkbenchLayout({
    required this.state,
    required this.videoController,
    required this.onPlayMedia,
    required this.onStopMedia,
    required this.onError,
    required this.onNotice,
  });
  final AppState state;
  final VideoController? videoController;
  final void Function(Map<String, dynamic>) onPlayMedia;
  final VoidCallback onStopMedia;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<_WorkbenchLayout> createState() => _WorkbenchLayoutState();
}

class _WorkbenchLayoutState extends State<_WorkbenchLayout> {
  /// 拖拽高亮：ValueNotifier 直改，绝不用 setState（setState 会重建整棵面板树，
  /// 正是 React 版「起拖顿一下」的元凶）。
  final ValueNotifier<bool> _resizing = ValueNotifier<bool>(false);

  // 缓存的面板实例：仅在 s 数据变化时重建；拖拽期间保持同一实例，
  // Positioned 换几何但子 widget 实例不变 → Flutter 短路跳过重建（零重建拖拽）。
  Widget? _refPanel;
  Widget? _runPanel;
  Widget? _mediaPanel;
  Widget? _centerColumn;

  @override
  void dispose() {
    _resizing.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.state;
    return AnimatedBuilder(
      animation: s,
      builder: (context, _) {
        // 只有任务数据/折叠态/主题变化才走到这里重建面板内容
        _refPanel = ReferencePanel(state: s, onError: widget.onError, onNotice: widget.onNotice);
        _runPanel = RunPanel(state: s, onError: widget.onError, onNotice: widget.onNotice);
        _mediaPanel = GeneratedMediaPanel(
          state: s,
          onPlay: widget.onPlayMedia,
          onCollapse: () => s.setMediaPanelCollapsed(true),
          onError: widget.onError,
          onNotice: widget.onNotice,
        );
        _centerColumn = _buildCenterColumn(s);
        return AnimatedBuilder(
          animation: Listenable.merge([
            s.leftWidth,
            s.rightWidth,
            s.bottomHeight,
            s.centerTopHeight,
            s.playerWidth,
            s.playerHeight,
            s.segmentCardWidth,
          ]),
          builder: (context, child) {
            return LayoutBuilder(
              builder: (context, box) {
                final left = s.leftWidth.value;
                final right = s.rightWidth.value;
                final bottom = s.mediaPanelCollapsed ? 0.0 : s.bottomHeight.value;
                final gap = AppTokens.gap;
                final centerW = (box.maxWidth - left - right - gap * 4).clamp(320.0, 10000.0);
                final centerH = box.maxHeight - (bottom > 0 ? bottom + gap : 0) - gap;
                final pw = s.playerWidth.value;
                final t = Tokens.of(context);

                return Stack(
                  children: [
                    Positioned(
                      left: gap,
                      top: gap,
                      width: left,
                      height: centerH,
                      child: _refPanel!,
                    ),
                    Positioned(
                      left: gap * 2 + left,
                      top: gap,
                      width: centerW,
                      height: centerH,
                      child: _centerColumn!,
                    ),
                    Positioned(
                      left: gap * 3 + left + centerW,
                      top: gap,
                      width: right,
                      height: centerH,
                      child: _runPanel!,
                    ),
                    if (!s.mediaPanelCollapsed)
                      Positioned(
                        left: gap,
                        top: centerH + gap * 2,
                        width: box.maxWidth - gap * 2,
                        height: bottom,
                        child: _mediaPanel!,
                      ),
                    // ---- 拖拽把手 ----
                    _HHandle(
                      x: gap * 1.5 + left,
                      top: gap,
                      height: centerH,
                      resizing: _resizing,
                      onDrag: (dx) => s.leftWidth.value = (s.leftWidth.value + dx).clamp(260.0, 620.0),
                      onStart: () => _resizing.value = true,
                      onEnd: () => _resizing.value = false,
                    ),
                    _HHandle(
                      x: box.maxWidth - gap * 1.5 - right,
                      top: gap,
                      height: centerH,
                      resizing: _resizing,
                      onDrag: (dx) => s.rightWidth.value = (s.rightWidth.value - dx).clamp(260.0, 560.0),
                      onStart: () => _resizing.value = true,
                      onEnd: () => _resizing.value = false,
                    ),
                    if (!s.storyCollapsed)
                      _VHandle(
                        y: gap + s.centerTopHeight.value,
                        left: gap * 2 + left,
                        width: centerW,
                        resizing: _resizing,
                        onDrag: (dy) => s.centerTopHeight.value = (s.centerTopHeight.value + dy).clamp(180.0, 520.0),
                        onStart: () => _resizing.value = true,
                        onEnd: () => _resizing.value = false,
                      ),
                    // 成片预览下缘（调大屏高度）
                    _VHandle(
                      y: gap +
                          (s.storyCollapsed ? 34 : s.centerTopHeight.value) +
                          s.playerHeight.value +
                          40,
                      left: gap * 2 + left + (pw > 0 ? (centerW - pw) / 2 : 0),
                      width: pw > 0 ? pw : centerW,
                      resizing: _resizing,
                      onDrag: (dy) => s.playerHeight.value = (s.playerHeight.value + dy).clamp(160.0, 900.0),
                      onStart: () => _resizing.value = true,
                      onEnd: () => _resizing.value = false,
                    ),
                    // 成片预览右缘（调大屏宽度，双击恢复占满）
                    _HHandle(
                      x: gap * 2 + left + (pw > 0 ? (centerW + pw) / 2 : centerW),
                      top: gap + (s.storyCollapsed ? 34 : s.centerTopHeight.value) + 40,
                      height: s.playerHeight.value,
                      resizing: _resizing,
                      onDrag: (dx) => s.playerWidth.value =
                          ((s.playerWidth.value > 0 ? s.playerWidth.value : centerW) + dx * 2).clamp(320.0, 2400.0),
                      onStart: () => _resizing.value = true,
                      onEnd: () => _resizing.value = false,
                      onDoubleTap: () => s.playerWidth.value = 0,
                    ),
                    if (!s.mediaPanelCollapsed)
                      _VHandle(
                        y: centerH + gap * 1.5,
                        left: gap,
                        width: box.maxWidth - gap * 2,
                        resizing: _resizing,
                        onDrag: (dy) => s.bottomHeight.value = (s.bottomHeight.value - dy).clamp(180.0, 480.0),
                        onStart: () => _resizing.value = true,
                        onEnd: () => _resizing.value = false,
                      ),
                    if (s.mediaPanelCollapsed)
                      Positioned(
                        left: 0,
                        right: 0,
                        bottom: 4,
                        child: Center(
                          child: InkWell(
                            onTap: () => s.setMediaPanelCollapsed(false),
                            borderRadius: BorderRadius.circular(999),
                            child: Container(
                              height: 26,
                              padding: const EdgeInsets.symmetric(horizontal: 14),
                              decoration: BoxDecoration(
                                color: t.surface2,
                                border: Border.all(color: t.lineStrong),
                                borderRadius: BorderRadius.circular(999),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  const Icon(Icons.expand_less, size: 13),
                                  const SizedBox(width: 6),
                                  Text(
                                    '已生成视频${((s.job?['results'] as List?)?.length ?? 0) > 0 ? ' · ${(s.job?['results'] as List).length} 段' : ''}',
                                    style: Txt.small.copyWith(color: t.muted),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                );
              },
            );
          },
        );
      },
    );
  }

  /// 中列：剧情 + 大播放框 + 分段区。
  /// 各可调尺寸用 ValueListenableBuilder 局部刷新，面板作为 child 传入保持实例不变。
  Widget _buildCenterColumn(AppState s) {
    return Column(
      children: [
        if (!s.storyCollapsed)
          ValueListenableBuilder<double>(
            valueListenable: s.centerTopHeight,
            builder: (context, h, child) => SizedBox(height: h, child: child),
            child: StoryPanel(state: s, onError: widget.onError, onNotice: widget.onNotice),
          )
        else
          // 折叠后保留一条恢复栏（否则折叠按钮随面板消失，再也展不开）
          _RestoreBar(
            label: '剧情原文（已折叠）',
            icon: Icons.expand_more,
            onTap: () => s.setStoryCollapsed(false),
          ),
        ValueListenableBuilder<double>(
          valueListenable: s.playerHeight,
          builder: (context, ph, child) => SizedBox(height: ph + 40, child: child),
          child: ValueListenableBuilder<double>(
            valueListenable: s.playerWidth,
            builder: (context, pw, inner) => Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: pw > 0 ? pw : double.infinity),
                child: SizedBox(width: double.infinity, child: inner),
              ),
            ),
            child: _CenterPlayer(
              state: s,
              controller: widget.videoController,
              onStop: widget.onStopMedia,
            ),
          ),
        ),
        const SizedBox(height: AppTokens.gap),
        Expanded(
          child: SegmentsPanel(
            state: s,
            onPlay: widget.onPlayMedia,
            onError: widget.onError,
            onNotice: widget.onNotice,
          ),
        ),
      ],
    );
  }
}

/// 折叠恢复栏：面板折叠后留在原位的一条窄按钮，点击展开。
class _RestoreBar extends StatelessWidget {
  const _RestoreBar({required this.label, required this.icon, required this.onTap});
  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Material(
        color: t.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppTokens.panelRadius),
          side: BorderSide(color: t.line),
        ),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(AppTokens.panelRadius),
          hoverColor: t.teal.withValues(alpha: 0.08),
          child: SizedBox(
            height: 30,
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(icon, size: 15, color: t.muted),
                const SizedBox(width: 6),
                Text(label, style: Txt.small.copyWith(color: t.muted)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 竖向把手（调左右栏宽）
class _HHandle extends StatelessWidget {
  const _HHandle({
    required this.x,
    required this.top,
    required this.height,
    required this.resizing,
    required this.onDrag,
    required this.onStart,
    required this.onEnd,
    this.onDoubleTap,
  });
  final double x, top, height;
  final ValueListenable<bool> resizing;
  final void Function(double dx) onDrag;
  final VoidCallback onStart;
  final VoidCallback onEnd;
  final VoidCallback? onDoubleTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Positioned(
      left: x - 6,
      top: top,
      child: MouseRegion(
        cursor: SystemMouseCursors.resizeColumn,
        child: GestureDetector(
          behavior: HitTestBehavior.translucent,
          onPanStart: (_) => onStart(),
          onPanUpdate: (d) => onDrag(d.delta.dx),
          onPanEnd: (_) => onEnd(),
          onDoubleTap: onDoubleTap,
          child: SizedBox(
            width: 12,
            height: height,
            child: Center(
              child: ValueListenableBuilder<bool>(
                valueListenable: resizing,
                builder: (context, active, _) => AnimatedContainer(
                  duration: const Duration(milliseconds: 120),
                  width: active ? 4 : 2,
                  height: height,
                  color: active ? t.teal : t.lineStrong,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 横向把手（调上下区高度）
class _VHandle extends StatelessWidget {
  const _VHandle({
    required this.y,
    required this.left,
    required this.width,
    required this.resizing,
    required this.onDrag,
    required this.onStart,
    required this.onEnd,
  });
  final double y, left, width;
  final ValueListenable<bool> resizing;
  final void Function(double dy) onDrag;
  final VoidCallback onStart;
  final VoidCallback onEnd;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Positioned(
      left: left,
      top: y - 6,
      child: MouseRegion(
        cursor: SystemMouseCursors.resizeRow,
        child: GestureDetector(
          behavior: HitTestBehavior.translucent,
          onPanStart: (_) => onStart(),
          onPanUpdate: (d) => onDrag(d.delta.dy),
          onPanEnd: (_) => onEnd(),
          child: SizedBox(
            width: width,
            height: 12,
            child: Center(
              child: ValueListenableBuilder<bool>(
                valueListenable: resizing,
                builder: (context, active, _) => AnimatedContainer(
                  duration: const Duration(milliseconds: 120),
                  height: active ? 4 : 2,
                  width: width,
                  color: active ? t.teal : t.lineStrong,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 中间大播放框（全页唯一视频窗）
class _CenterPlayer extends StatelessWidget {
  const _CenterPlayer({required this.state, required this.controller, required this.onStop});
  final AppState state;
  final VideoController? controller;
  final VoidCallback onStop;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final media = state.activeMedia;
    return Container(
      decoration: BoxDecoration(
        color: t.surface,
        border: Border.all(color: media != null ? t.teal : t.line),
        borderRadius: BorderRadius.circular(AppTokens.panelRadius),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          Container(
            height: 38,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: t.line))),
            child: Row(
              children: [
                Icon(Icons.play_arrow, size: 15, color: t.teal),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    media?['title'] ?? '成片预览',
                    style: Txt.small.copyWith(fontWeight: FontWeight.w700, color: t.ink),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (media != null)
                  IconButton(
                    icon: const Icon(Icons.close, size: 15),
                    onPressed: onStop,
                    color: t.muted,
                    tooltip: '停止播放',
                  ),
              ],
            ),
          ),
          Expanded(
            child: (media != null && controller != null)
                ? Video(
                    controller: controller!,
                    controls: NoVideoControls,
                  )
                : Center(
                    child: Text(
                      '点击分段卡上的播放键，成片在这里大屏播放',
                      style: Txt.small.copyWith(color: t.muted),
                    ),
                  ),
          ),
        ],
      ),
    );
  }
}

/// 启动屏（后端地址输入 + 健康检查）
class BootScreen extends StatefulWidget {
  const BootScreen({
    super.key,
    required this.server,
    required this.error,
    required this.onServerChanged,
    required this.onConnect,
  });
  final String server;
  final String? error;
  final void Function(String) onServerChanged;
  final Future<void> Function() onConnect;

  @override
  State<BootScreen> createState() => _BootScreenState();
}

class _BootScreenState extends State<BootScreen> {
  late final TextEditingController _ctrl = TextEditingController(text: widget.server);
  bool _connecting = false;

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Scaffold(
      backgroundColor: t.bg,
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.movie_creation_outlined, size: 40, color: t.teal),
              const SizedBox(height: 14),
              Text(_connecting ? '正在连接后端…' : '正在启动工作台…', style: Txt.base.copyWith(color: t.ink)),
              const SizedBox(height: 18),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _ctrl,
                      style: Txt.base,
                      onChanged: (v) => widget.onServerChanged(v),
                      decoration: InputDecoration(
                        hintText: '后端地址（本机留空=127.0.0.1:8787，远端填 Tailscale IP:8787）',
                        hintStyle: Txt.small.copyWith(color: t.muted),
                        filled: true,
                        fillColor: t.surface,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: t.lineStrong),
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: t.lineStrong),
                        ),
                      ),
                      onSubmitted: (_) => _connect(),
                    ),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _connect,
                    style: FilledButton.styleFrom(backgroundColor: t.teal),
                    child: const Text('连接'),
                  ),
                ],
              ),
              if (widget.error != null) ...[
                const SizedBox(height: 12),
                Text(widget.error!, style: Txt.small.copyWith(color: t.red)),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _connect() async {
    setState(() => _connecting = true);
    await widget.onConnect();
    if (mounted) setState(() => _connecting = false);
  }
}
