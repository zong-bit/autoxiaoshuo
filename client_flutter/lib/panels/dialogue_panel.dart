import 'package:flutter/material.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';

/// 团队对话（只读、可嵌入）：把多 Agent 流水线里「谁在跟谁说话」摊开给人看。
///
/// 每条消息：**上方是发言者名片**（编号 + 岗位名，如「A1 叙事骨架」，名字取自
/// /identity 身份表，取不到就只显示编号），**下方是正文**；正文开头的 `@A0` 是收件人提及，
/// 渲染时高亮。左侧 kind 小标签（质疑/裁决/求证…）按语义配色：质疑/反驳偏警示，
/// 裁决/交付偏成功色，通知类中性。
///
/// 数据链：只读 AppState.dialogueMessages（GET /api/jobs/:id/dialogue，sinceId 增量），
/// 刷新由 AppState 里既有的那条任务 SSE 驱动——本组件不自己开连接、不另造状态管理。
///
/// 形态：**填满父容器的一段**（以前是个带遮罩居中的浮层）。现在长在流水线面板右栏的上半栏，
/// 所以这里只管"自己的头部 + 内容"，不再管遮罩、定位与关闭：收起/展开交给外层（[trailing] 放收起按钮）。
class DialoguePanel extends StatefulWidget {
  const DialoguePanel({super.key, required this.state, this.trailing});
  final AppState state;
  /// 头部右侧追加的控件（右栏塞「收起」按钮用；不传就只有刷新按钮）
  final Widget? trailing;

  @override
  State<DialoguePanel> createState() => _DialoguePanelState();
}

class _DialoguePanelState extends State<DialoguePanel> {
  final ScrollController _scroll = ScrollController();
  int _lastCount = 0;

  AppState get s => widget.state;

  @override
  void initState() {
    super.initState();
    // 首帧后再挂载：attachDialogue 会立刻 notifyListeners，放在 build 期间会触发"重建中再标记重建"
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) s.attachDialogue();
    });
  }

  @override
  void didUpdateWidget(covariant DialoguePanel old) {
    super.didUpdateWidget(old);
    // 新消息到达即贴底；只有条数变化才滚，用户往上翻看历史时不被拽走
    if (s.dialogueMessages.length != _lastCount) {
      _lastCount = s.dialogueMessages.length;
      WidgetsBinding.instance.addPostFrameCallback((_) => _toBottom());
    }
  }

  @override
  void dispose() {
    s.detachDialogue();
    _scroll.dispose();
    super.dispose();
  }

  void _toBottom() {
    if (!_scroll.hasClients) return;
    _scroll.jumpTo(_scroll.position.maxScrollExtent);
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Column(
      children: [
        _header(t),
        if (s.dialogueError != null)
          _InfoStrip(text: '实时刷新暂不可用：${s.dialogueError}（已显示的内容保留，可点右上角刷新重试）'),
        Expanded(child: _body(t)),
      ],
    );
  }

  /// 头部：右栏里我这一半只有两三百像素宽，所以标题用 Flexible 让位、只留必要信息
  Widget _header(Tokens t) {
    return Container(
      height: 38,
      padding: const EdgeInsets.only(left: 10, right: 4),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border(bottom: BorderSide(color: t.line)),
      ),
      child: Row(
        children: [
          Icon(Icons.forum_outlined, size: 15, color: t.tealDark),
          const SizedBox(width: 6),
          Flexible(
            child: Tooltip(
              message: '只读：这是团队讨论的展示区，不能在这里发言',
              child: Text('团队对话', style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis),
            ),
          ),
          const SizedBox(width: 6),
          ChipTag(text: '${s.dialogueMessages.length} 条', color: t.muted, bg: t.surface3),
          const Spacer(),
          if (s.dialogueLoading)
            const Padding(
              padding: EdgeInsets.only(right: 2),
              child: SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          IconButton(
            tooltip: '刷新对话（整份重拉，接口中途上线/补历史消息都能立刻看到）',
            icon: const Icon(Icons.refresh, size: 15),
            color: t.tealDark,
            visualDensity: VisualDensity.compact,
            constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
            onPressed: s.jobId == null ? null : _manualRefresh,
          ),
          if (widget.trailing != null) widget.trailing!,
        ],
      ),
    );
  }

  void _manualRefresh() {
    // 手动刷新＝整份重拉，接口中途上线/补历史消息都能立刻看到
    s.refreshDialogue(reset: true);
  }

  Widget _body(Tokens t) {
    if (s.jobId == null) {
      return _Hint(icon: Icons.inbox_outlined, main: '还没有选中任务', sub: '先发起或打开一个任务，这里会显示团队讨论');
    }
    if (s.dialogueMessages.isEmpty) {
      if (s.dialogueLoading) {
        return const Center(child: SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.4)));
      }
      if (s.dialogueLoaded) {
        return _Hint(icon: Icons.chat_bubble_outline, main: '团队还没开始讨论', sub: '任务跑起来后，Agent 之间的问询与裁决会实时出现在这里');
      }
      return _Hint(
        icon: Icons.cloud_off_outlined,
        main: '暂无对话 · 接口未就绪',
        sub: s.dialogueError == null ? '后端 /dialogue 还没有返回数据，可点右上角刷新重试' : '${s.dialogueError}\n可点右上角刷新重试',
      );
    }
    return ListView.builder(
      controller: _scroll,
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 12),
      itemCount: s.dialogueMessages.length,
      itemBuilder: (context, i) => _MessageCard(state: s, msg: s.dialogueMessages[i]),
    );
  }
}

/// 单条消息：左侧 kind 标签 + 上方发言者名片 + 下方正文（@提及高亮）
class _MessageCard extends StatelessWidget {
  const _MessageCard({required this.state, required this.msg});
  final AppState state;
  final Map<String, dynamic> msg;

  /// 提及高亮：@A0 / @全体 / @叙事骨架 都算（中文、字母、数字，遇标点即止）
  static final RegExp _mention = RegExp(r'@[0-9A-Za-z_一-龥]{1,16}');

  /// 该条的思考（后端 thinking 字段，与正文分开存）：只在这里折叠展示，不参与正文渲染
  String get _thinking => (msg['thinking'] as String? ?? '').trim();

  /// 正文＝收件人提及 + 原文：把 `to` 渲染成 @A0 才是「A1 问 A0」的观感。
  /// 正文为空但只有思考时，用占位文案顶上（否则 UI 上这条会显得"什么都没说"）。
  String get _text {
    final to = (msg['to'] as List?)?.cast<String>() ?? const <String>[];
    final prefix = to.where((r) => r.isNotEmpty).map((r) => '@$r').join(' ');
    var body = (msg['text'] as String? ?? '').trim();
    if (body.isEmpty && _thinking.isNotEmpty) body = '（仅思考，无正文）';
    if (prefix.isEmpty) return body;
    return body.isEmpty ? prefix : '$prefix $body';
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final kind = (msg['kind'] as String? ?? '').trim();
    final (kindColor, kindBg) = _kindColors(t, kind);
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 4),
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border.all(color: t.line),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (kind.isNotEmpty) ...[
                ChipTag(text: kind, color: kindColor, bg: kindBg),
                const SizedBox(width: 8),
              ],
              Flexible(child: _nameCard(t)),
              const SizedBox(width: 8),
              Expanded(
                child: Align(
                  alignment: Alignment.centerRight,
                  child: Text(_fmtTime(msg['at'] as String? ?? ''), style: Txt.tiny.copyWith(color: t.muted)),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text.rich(
            TextSpan(style: Txt.base.copyWith(color: t.ink), children: _spans(t)),
            softWrap: true,
          ),
          // 思考与正文分开存：有思考就在正文下方挂一个可折叠的「思考」行（默认折叠，不刷屏）
          if (_thinking.isNotEmpty) _ThinkingBlock(thinking: _thinking),
        ],
      ),
    );
  }

  /// 发言者名片：编号 + 岗位名（身份表缺这一条就只显示编号，绝不空着）
  Widget _nameCard(Tokens t) {
    final role = (msg['from'] as String? ?? '').trim();
    final info = state.dialogueIdentity[role];
    final name = (info?['name'] ?? '').trim();
    final duty = (info?['duty'] ?? '').trim();
    final (accent, soft, _) = t.segColors(_roleIndex(role));
    final label = role.isEmpty ? '未知发言者' : (name.isEmpty ? role : '$role $name');
    return Tooltip(
      message: duty.isEmpty ? label : '$label · $duty',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: soft,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(color: accent.withValues(alpha: 0.35)),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.badge_outlined, size: 12, color: accent),
            const SizedBox(width: 5),
            Text(role.isEmpty ? label : role, style: Txt.small.copyWith(color: accent, fontWeight: FontWeight.w700)),
            if (role.isNotEmpty && name.isNotEmpty) ...[
              const SizedBox(width: 6),
              Flexible(child: Text(name, style: Txt.small.copyWith(color: t.ink), overflow: TextOverflow.ellipsis)),
            ],
          ],
        ),
      ),
    );
  }

  /// 提及时高亮：一段正文切成「普通文本 / @提及」两种 span
  List<TextSpan> _spans(Tokens t) {
    final src = _text;
    final out = <TextSpan>[];
    var last = 0;
    for (final m in _mention.allMatches(src)) {
      if (m.start > last) out.add(TextSpan(text: src.substring(last, m.start)));
      out.add(TextSpan(
        text: m.group(0),
        style: Txt.base.copyWith(color: t.tealDark, fontWeight: FontWeight.w700, backgroundColor: t.tealSoft),
      ));
      last = m.end;
    }
    if (last < src.length) out.add(TextSpan(text: src.substring(last)));
    if (out.isEmpty) out.add(const TextSpan(text: '（空消息）'));
    return out;
  }

  /// kind 配色：质疑/反驳偏警示，裁决/交付偏成功，求证/求助偏提示，通知类中性
  (Color, Color) _kindColors(Tokens t, String kind) {
    return switch (kind) {
      '质疑' || '反驳' => (t.red, t.redSoft),
      '裁决' || '交付' => (t.green, t.greenSoft),
      '求证' || '求助' => (t.amber, t.amberSoft),
      _ => (t.muted, t.surface3),
    };
  }

  /// A0/A1/A10 → 取编号定色（同一身份在整篇对话里颜色稳定）；没有编号的角色按名字散列
  int _roleIndex(String role) {
    final digits = RegExp(r'\d+').firstMatch(role)?.group(0);
    final n = int.tryParse(digits ?? '');
    if (n != null) return n;
    if (role.isEmpty) return 0;
    return role.codeUnits.fold<int>(0, (a, b) => a + b) % 4;
  }

  String _fmtTime(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    final local = dt.toLocal();
    String two(int v) => v.toString().padLeft(2, '0');
    return '${two(local.hour)}:${two(local.minute)}:${two(local.second)}';
  }
}

/// 一条消息的「思考」区：可折叠（**默认折叠**，思考可能很长，不折叠会把对话刷屏）。
/// 展开后是可选中复制的全文，样式与流式输出里的"思考"块一致（tiny + muted + 斜体）。
/// 收起/展开是本组件自己的视觉状态，不回写任何数据（后端字段缺失时上层根本不会构造它）。
class _ThinkingBlock extends StatefulWidget {
  const _ThinkingBlock({required this.thinking});
  final String thinking;

  @override
  State<_ThinkingBlock> createState() => _ThinkingBlockState();
}

class _ThinkingBlockState extends State<_ThinkingBlock> {
  bool _open = false; // 默认折叠

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            onTap: () => setState(() => _open = !_open),
            borderRadius: BorderRadius.circular(4),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 1),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(_open ? Icons.expand_more : Icons.chevron_right, size: 14, color: t.muted),
                  const SizedBox(width: 2),
                  Icon(Icons.psychology_outlined, size: 12, color: t.muted),
                  const SizedBox(width: 4),
                  Text('思考', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w700)),
                  const SizedBox(width: 4),
                  Text(_open ? '收起' : '展开', style: Txt.tiny.copyWith(color: t.tealDark)),
                ],
              ),
            ),
          ),
          if (_open)
            Padding(
              padding: const EdgeInsets.only(left: 16, top: 3),
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                decoration: BoxDecoration(
                  color: t.surface3,
                  borderRadius: BorderRadius.circular(6),
                ),
                // 可选中复制：投资人要看的是团队真正的推理原文，不能只给看不能拷
                child: SelectableText(
                  widget.thinking,
                  style: Txt.tiny.copyWith(color: t.muted, fontStyle: FontStyle.italic, height: 1.4),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// 空状态/无任务提示：一句人话 + 一行补充
class _Hint extends StatelessWidget {
  const _Hint({required this.icon, required this.main, required this.sub});
  final IconData icon;
  final String main;
  final String sub;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 32, color: t.lineStrong),
            const SizedBox(height: 10),
            Text(main, style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w600), textAlign: TextAlign.center),
            const SizedBox(height: 4),
            Text(sub, style: Txt.small.copyWith(color: t.muted), textAlign: TextAlign.center),
          ],
        ),
      ),
    );
  }
}

/// 顶部提示条（实时刷新失败等非致命信息）
class _InfoStrip extends StatelessWidget {
  const _InfoStrip({required this.text});
  final String text;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      width: double.infinity,
      color: t.amberSoft,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      child: Row(
        children: [
          Icon(Icons.info_outline, size: 14, color: t.amber),
          const SizedBox(width: 6),
          Expanded(child: Text(text, style: Txt.tiny.copyWith(color: t.amber))),
        ],
      ),
    );
  }
}
