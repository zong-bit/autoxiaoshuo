import 'package:flutter/material.dart';

import '../core/state.dart';
import '../core/tokens.dart';

/// 位置图人工确认浮层（对应 React 版 PositionConfirmModal）。
/// 后端在 H3 合成位置图后挂「确认门」暂停该场景链，等人工点确认/跳过。
/// Flutter 客户端此前漏做该 UI，导致任务永久卡在 awaitingPositionConfirms。
/// 这里以顶部浮层卡片呈现（不遮挡其它场景继续处理，仅拦在这条链上）。
/// 「编辑布局重新合成」依赖 3D 白膜编辑器，按既定决策（3D 方向搁置）不迁移。
class PositionConfirmOverlay extends StatefulWidget {
  const PositionConfirmOverlay({
    super.key,
    required this.state,
    required this.onNotice,
    required this.onError,
  });
  final AppState state;
  final void Function(String) onNotice;
  final void Function(String) onError;

  @override
  State<PositionConfirmOverlay> createState() => _PositionConfirmOverlayState();
}

class _PositionConfirmOverlayState extends State<PositionConfirmOverlay> {
  final Set<String> _busy = {};

  AppState get s => widget.state;

  List<Map<String, dynamic>> get _awaiting {
    final raw = (s.job?['awaitingPositionConfirms'] as List?) ?? const [];
    final positions = raw.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList();
    // 转场过渡图确认门（看图拍板）：与位置图门共用一个浮层，卡片按 kind 区分文案与按钮
    final rawT = (s.job?['awaitingTransitionConfirms'] as List?) ?? const [];
    final transitions = rawT
        .whereType<Map>()
        .map((e) => {...e.cast<String, dynamic>(), 'kind': 'transition'})
        .toList();
    return [...positions, ...transitions];
  }

  bool _isTransition(Map<String, dynamic> gate) => gate['kind'] == 'transition';

  /// 按 React 版同口径找位置图：优先 label 命中「位置关系·<场景>」（去掉校验未过后缀），
  /// 取最新一张；否则回退 imageId 精确匹配；再退化为 awaiting 自带的 imageUrl。
  String? _imageUrl(Map<String, dynamic> awaiting) {
    final images = s.images.whereType<Map>().toList();
    // 转场过渡图：label 固定是「过渡·A→B」，先按 label 找，再按 imageId 兜底
    if (_isTransition(awaiting)) {
      final label = (awaiting['imageLabel'] as String?)?.trim();
      if (label != null && label.isNotEmpty) {
        final hit = images.where((m) => (m['label']?.toString() ?? '') == label).toList();
        hit.sort((a, b) => (b['createdAt']?.toString() ?? '').compareTo(a['createdAt']?.toString() ?? ''));
        if (hit.isNotEmpty) return hit.first['url']?.toString();
      }
      final tid = awaiting['imageId'];
      if (tid != null) {
        for (final m in images) {
          if (m['id'] == tid) return m['url']?.toString();
        }
      }
      return awaiting['imageUrl']?.toString();
    }
    final sceneName = (awaiting['sceneName'] as String?)?.trim() ?? '';
    final labelBase = sceneName.isNotEmpty ? '位置关系·$sceneName' : '位置关系·开场';
    final matches = images
        .where((m) =>
            m['kind'] == 'position' &&
            (m['label']?.toString() ?? '').replaceAll(RegExp(r'（校验未过）$'), '').trim() == labelBase)
        .toList();
    matches.sort((a, b) => (b['createdAt']?.toString() ?? '').compareTo(a['createdAt']?.toString() ?? ''));
    if (matches.isNotEmpty) return matches.first['url']?.toString();
    final id = awaiting['imageId'];
    if (id != null) {
      for (final m in images) {
        if (m['id'] == id) return m['url']?.toString();
      }
    }
    // 回退：awaiting 快照里直接带的图片 URL（images 列表尚未刷新时也能显示）
    return awaiting['imageUrl']?.toString();
  }

  Future<void> _act(Map<String, dynamic> awaiting, String action) async {
    if (s.jobId == null) return;
    final key = (awaiting['gateId'] ?? awaiting['imageId'] ?? awaiting['sceneName'] ?? action).toString();
    if (_busy.contains(key)) return;
    setState(() => _busy.add(key));
    try {
      if (_isTransition(awaiting)) {
        await s.api.confirmTransition(s.jobId!, action, {'imageId': awaiting['imageId']});
        widget.onNotice(switch (action) {
          'confirm' => '已确认转场过渡图，该转场按这张图衔接',
          'redo' => '已驳回，正在重新生成过渡图（进度见任务日志）',
          _ => '已跳过过渡图，该转场按两张场景图直接衔接',
        });
      } else {
        await s.api.confirmPosition(s.jobId!, action, {
          'imageId': awaiting['imageId'],
          'sceneName': awaiting['sceneName'] ?? '',
        });
        widget.onNotice(switch (action) {
          'confirm' => '已确认位置图，该场景继续生成',
          'redo' => '已驳回，正在后台重新合成（进度见任务日志）',
          _ => '已跳过位置图',
        });
      }
      await s.refreshImages();
      await s.refreshJob();
    } catch (e) {
      widget.onError('$e');
    } finally {
      if (mounted) setState(() => _busy.remove(key));
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return AnimatedBuilder(
      animation: s,
      builder: (context, _) {
        final gates = _awaiting;
        if (gates.isEmpty) return const SizedBox.shrink();
        return Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 900),
            child: SingleChildScrollView(
              child: Padding(
                padding: const EdgeInsets.only(top: 12, left: 16, right: 16),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    for (final g in gates) _card(context, t, g),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _card(BuildContext context, Tokens t, Map<String, dynamic> awaiting) {
    final isTransition = _isTransition(awaiting);
    final sceneName = (awaiting['sceneName'] as String?)?.trim();
    final title = isTransition
        ? '${awaiting['title'] ?? '转场过渡图待确认'}'
        : '位置图待确认——${(sceneName == null || sceneName.isEmpty) ? '开场' : sceneName}';
    final passed = awaiting['passed'] == true;
    final unverified = awaiting['unverified'] == true;
    final attempts = awaiting['attempts'];
    final issues = (awaiting['issues'] as String?) ?? '';
    // 驳回重做的进行状态由后端写回门条目（awaitingPositionConfirms）：后端在重做期间**不会** resolve 门
    // （这条链还要继续等这张图），所以卡片必须自己切成"重做中"，否则用户看到的就是"点了驳回，弹窗不消失"。
    final redoing = awaiting['redoing'] == true;
    final redoError = (awaiting['redoError'] as String?)?.trim() ?? '';
    final imageUrl = _imageUrl(awaiting);
    final key = (awaiting['gateId'] ?? awaiting['imageId'] ?? awaiting['sceneName'] ?? 'g').toString();
    final busy = _busy.contains(key);

    final Color statusColor = redoing
        ? t.amber
        : isTransition
            ? t.tealDark
            : (passed && !unverified ? t.green : (passed && unverified ? t.amber : t.red));
    final String statusText = redoing
        ? (isTransition
            ? '已驳回，正在后台重新画一张过渡图——新图就位后会自动回到这里请你确认，失败也会在这里告诉你原因'
            : '已驳回，正在后台按原就位描述重新合成（不占用 GPU，约 10-30 分钟）——新图就位后会自动回到这里请你确认，失败也会在这里告诉你原因')
        : redoError.isNotEmpty
            ? redoError
            : isTransition
                ? '这是两场之间被判定"需要交代"的过渡空间（如铁栅/洞口/通道）——只看画面像不像你要的感觉'
                : passed && !unverified
                    ? '自动校验通过（仅供参考，以你的判断为准）'
                    : passed && unverified
                        ? '未经自动校验——校验服务不可用，请人工仔细核对人数/站位/朝向'
                        : '自动校验未通过';

    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: t.surface,
        border: Border.all(color: t.teal.withValues(alpha: 0.6), width: 1.5),
        borderRadius: BorderRadius.circular(AppTokens.panelRadius),
        boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.18), blurRadius: 18, offset: const Offset(0, 6))],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
            decoration: BoxDecoration(color: t.tealSoft, border: Border(bottom: BorderSide(color: t.line))),
            child: Row(
              children: [
                Icon(Icons.rate_review_outlined, size: 16, color: t.tealDark),
                const SizedBox(width: 8),
                Expanded(child: Text(title, style: Txt.panelTitle.copyWith(color: t.ink))),
                if (attempts != null)
                  Text('合成 $attempts 次', style: Txt.tiny.copyWith(color: t.muted)),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(14),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 300,
                  height: 188,
                  child: imageUrl != null && imageUrl.isNotEmpty
                      ? ClipRRect(
                          borderRadius: BorderRadius.circular(8),
                          child: Image.network(
                            s.api.mediaUrl(imageUrl),
                            fit: BoxFit.cover,
                            loadingBuilder: (_, c, p) => p == null
                                ? c
                                : Container(color: t.surface3, child: const Center(child: CircularProgressIndicator(strokeWidth: 2.5))),
                            errorBuilder: (_, _, _) => Container(
                              color: t.surface3,
                              child: Icon(Icons.broken_image_outlined, size: 36, color: t.muted),
                            ),
                          ),
                        )
                      : Container(
                          decoration: BoxDecoration(color: t.surface3, borderRadius: BorderRadius.circular(8)),
                          child: Center(
                            child: Text(
                                isTransition ? '过渡图已被删除，可点「不用过渡图，直接衔接」继续，或删任务重跑' : '位置图已被删除，可「跳过」继续或删任务重跑',
                                textAlign: TextAlign.center,
                                style: Txt.small.copyWith(color: t.muted)),
                          ),
                        ),
                ),
                const SizedBox(width: 16),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(
                              redoing
                                  ? Icons.autorenew
                                  : (statusColor == t.green ? Icons.check_circle : (statusColor == t.amber ? Icons.error_outline : Icons.cancel)),
                              size: 15,
                              color: statusColor),
                          const SizedBox(width: 6),
                          Expanded(child: Text(statusText, style: Txt.small.copyWith(color: statusColor))),
                        ],
                      ),
                      if (redoing)
                        Padding(
                          padding: const EdgeInsets.only(top: 10),
                          child: LinearProgressIndicator(
                            minHeight: 4,
                            backgroundColor: t.surface3,
                            color: t.teal,
                          ),
                        ),
                      if (issues.isNotEmpty && !redoing)
                        Padding(
                          padding: const EdgeInsets.only(top: 6),
                          child: Text(issues, style: Txt.tiny.copyWith(color: t.muted)),
                        ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          MiniButtonWrap(
                            label: isTransition ? '用这张，继续' : '确认使用，继续生成',
                            icon: Icons.check_circle_outline,
                            primary: true,
                            disabled: busy || redoing,
                            busy: busy,
                            onTap: () => _act(awaiting, 'confirm'),
                          ),
                          const SizedBox(width: 8),
                          MiniButtonWrap(
                            label: isTransition ? '不像，重新生成' : '驳回，重新合成',
                            icon: Icons.refresh,
                            disabled: busy || redoing,
                            busy: false,
                            onTap: () => _act(awaiting, 'redo'),
                          ),
                          const SizedBox(width: 8),
                          MiniButtonWrap(
                            label: isTransition ? '不用过渡图，直接衔接' : '跳过位置图，直接生成',
                            icon: Icons.skip_next,
                            disabled: busy || redoing,
                            busy: false,
                            onTap: () => _act(awaiting, 'skip'),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        redoing
                            ? '重做期间这张卡会一直留在这里（这条链在等这张图，不另占 GPU）；完成后自动换成新图画到这一格里，失败也会把原因写在上面。'
                            : isTransition
                                ? '这张图只交代两场之间的中间空间（谁从哪里钻过去/穿过去），会作为转场两侧段落的参考图。不像就点「不像，重新生成」——后台重画一张再回到这里。'
                                : '不满意就点「驳回，重新合成」——布局不变、后台重新抽卡生成一张新的（约 10-30 分钟），完成后自动回到这里再确认。该场景链在等你确认（不占用 GPU），其他场景继续处理不受阻塞。',
                        style: Txt.tiny.copyWith(color: t.muted),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 带 loading 态的确认按钮（复用 common 的 MiniButton 视觉，但支持 busy 指示）。
class MiniButtonWrap extends StatelessWidget {
  const MiniButtonWrap({
    super.key,
    required this.label,
    required this.onTap,
    this.icon,
    this.primary = false,
    this.disabled = false,
    this.busy = false,
  });
  final String label;
  final VoidCallback onTap;
  final IconData? icon;
  final bool primary;
  final bool disabled;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final off = disabled || busy;
    final fg = off ? t.muted.withValues(alpha: 0.5) : (primary ? Colors.white : t.tealDark);
    final bg = off ? t.surface3 : (primary ? t.teal : t.tealSoft);
    return Material(
      color: bg,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(7),
        side: BorderSide(color: primary ? t.teal : t.lineStrong),
      ),
      child: InkWell(
        onTap: off ? null : onTap,
        borderRadius: BorderRadius.circular(7),
        child: Container(
          height: 32,
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (busy)
                const SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2))
              else if (icon != null)
                Icon(icon, size: 15, color: fg),
              const SizedBox(width: 6),
              Text(label, style: Txt.small.copyWith(color: fg, fontWeight: FontWeight.w600)),
            ],
          ),
        ),
      ),
    );
  }
}
