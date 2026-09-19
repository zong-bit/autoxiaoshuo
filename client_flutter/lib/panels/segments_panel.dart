import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';
import 'pipeline/stage_meta.dart' show kTransitionTechniques;

/// 剧情分段面板：横向单排卡片（统一宽度，拖任意一张右缘全同步），
/// 卡片上放圆形播放键 + 展开后的完整操作按钮组（抽卡/拆分/延长/机位/生成），
/// 面板头部为批量工具栏。复刻 React 版 SegmentsPanel。
class SegmentsPanel extends StatefulWidget {
  const SegmentsPanel({
    super.key,
    required this.state,
    required this.onPlay,
    required this.onError,
    required this.onNotice,
  });

  final AppState state;
  final void Function(Map<String, dynamic>) onPlay;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<SegmentsPanel> createState() => _SegmentsPanelState();
}

class _SegmentsPanelState extends State<SegmentsPanel> {
  final ScrollController _scroll = ScrollController();
  final Set<int> _expanded = {};
  int? _cameraEditorIndex;
  int? _textEditorIndex;
  final Map<int, TextEditingController> _textCtrls = {};
  final Map<int, TextEditingController> _transitionDescCtrls = {};
  final Map<int, String> _transitionTechnique = {};
  final TextEditingController _camName = TextEditingController();
  final TextEditingController _camStart = TextEditingController(text: '00:00');
  final TextEditingController _camEnd = TextEditingController();
  final TextEditingController _camDesc = TextEditingController();
  final TextEditingController _camAction = TextEditingController();
  final TextEditingController _camDialogue = TextEditingController();
  final TextEditingController _camPerf = TextEditingController();

  AppState get s => widget.state;

  @override
  void dispose() {
    _scroll.dispose();
    for (final c in _textCtrls.values) {
      c.dispose();
    }
    for (final c in _transitionDescCtrls.values) {
      c.dispose();
    }
    for (final c in [_camName, _camStart, _camEnd, _camDesc, _camAction, _camDialogue, _camPerf]) {
      c.dispose();
    }
    super.dispose();
  }

  Map<String, dynamic>? _segmentVideo(int index) {
    final results = (s.job?['results'] as List?) ?? const [];
    Map<String, dynamic>? found;
    for (final r in results) {
      if (r is Map<String, dynamic> &&
          (r['segmentIndex'] as num? ?? -1) == index + 1 &&
          (r['videoUrl'] as String?)?.isNotEmpty == true) {
        found = r;
      }
    }
    return found;
  }

  int get _failedCount => s.segments
      .cast<Map>()
      .where((seg) => seg['logicCheck'] != null && seg['logicCheck']?['passed'] == false)
      .length;

  /// 按场景名找场景图（与后端 matchSceneImage 同口径的简化版：精确优先，其次包含关系）。
  /// 用途：段内换场（回忆/想象闪回）的三图展示——中间那张就是回忆场景图本身
  /// （用户 2026-09-17：「过场图实际上就应该是回忆出租屋那张图，因为这个是回忆，不需要动作，
  /// 是瞬回的，不需要过场图」）。
  Map<String, dynamic>? _sceneImageByName(String name) {
    final key = name.trim();
    if (key.isEmpty) return null;
    final images = (s.job?['images'] as List?) ?? const [];
    Map<String, dynamic>? partial;
    for (final raw in images) {
      if (raw is! Map) continue;
      if ('${raw['kind'] ?? ''}' != 'scene') continue;
      final label = '${raw['label'] ?? ''}'.trim();
      if (label.isEmpty) continue;
      if (label == key) return raw.cast<String, dynamic>();
      if (partial == null && (label.contains(key) || key.contains(label))) {
        partial = raw.cast<String, dynamic>();
      }
    }
    return partial;
  }

  /// 段的"连续性分类"（与服务端 chains.js 的 segmentContinuityKind 同口径，用户 2026-09-17 定稿）：
  /// **不能再拿"场景名变了"当"新场景"**——换地点但人物接着演（一路跑进下一个地点）也是延续，
  /// 只有"旧场景完全不再出现、要重新摆位置关系"的硬启动才是真正的新场景。
  String _continuityKind(int index) {
    final list = s.segments.cast<Map>();
    if (index < 0 || index >= list.length) return '';
    final seg = list[index];
    if (index == 0) return 'opening';
    final prev = list[index - 1];
    final markedHardCut = seg['continueFrom'] == 'hardCut' || seg['prevSceneVisible'] == false;
    // 人物连续性护栏（与服务端 looksLikeContinuousAction 同口径）：追捕/逃跑/潜入这类连续动作里
    // 镜头早跑到隔壁、街上了，按字面会被误判成"旧场景不再出现"；只要本段与上一段有共同出场人物、
    // 又没有时间跳跃，就按**延续**（用户：「除硬启动新场景外一律延续尾帧，否则人物关系会跳变」）。
    // 标了硬启动、但看起来是"接着演"的连续动作 → 按延续；否则才是真硬启动
    if (markedHardCut && !_looksLikeContinuousAction(list, index)) return 'hardCut';
    final spaces = ((seg['spacesInSegment'] as List?) ?? const [])
        .map((name) => '${name ?? ''}'.trim())
        .where((name) => name.isNotEmpty)
        .toList();
    if (spaces.length > 1) return 'inSegmentChange';
    final prevClosing = '${prev['closingSpace'] ?? prev['scene'] ?? ''}'.trim();
    final first = spaces.isNotEmpty ? spaces.first : '${seg['scene'] ?? ''}'.trim();
    if (first.isNotEmpty && prevClosing.isNotEmpty && first != prevClosing) return 'sceneChange';
    return 'continue';
  }

  /// 本段是不是"接着上一段演"的连续动作（与服务端同口径）：有共同出场人物且没有时间跳跃。
  bool _looksLikeContinuousAction(List<Map> list, int index) {
    if (index <= 0 || index >= list.length) return false;
    final seg = list[index];
    if (seg['timeSkip'] != null) return false;
    List<String> names(Map seg) => ((seg['characters'] as List?) ?? const [])
        .map((n) => '$n'.trim())
        .where((n) => n.isNotEmpty)
        .toList();
    final here = names(seg);
    final prev = names(list[index - 1]);
    if (here.isEmpty || prev.isEmpty) return false;
    return here.any(prev.contains);
  }

  /// 期4：A6 转场设计——本段是否挂着转场设计（换场段=进入新场景的第一段）
  Map<String, dynamic>? _transitionFor(int segmentIndex) {
    final list = (s.job?['registries'] as Map?)?['transitionRegistry'];
    if (list is! Map) return null;
    final transitions = list['transitions'];
    if (transitions is! List) return null;
    for (final t in transitions) {
      if (t is Map && (t['segmentIndex'] as num? ?? -1) == segmentIndex) {
        return t.cast<String, dynamic>();
      }
    }
    return null;
  }

  /// 改手法/衔接设计 → 回写转场注册表（PUT 整表，人工确认标志由后端默认置 true）
  Future<void> _saveTransition(int segmentIndex, {String? technique, String? description}) async {
    final reg = (s.job?['registries']?['transitionRegistry'] as Map?)?.cast<String, dynamic>();
    if (reg == null) return;
    final transitions = ((reg['transitions'] as List?) ?? const [])
        .cast<Map>()
        .map((t) => t.cast<String, dynamic>())
        .toList();
    final idx = transitions.indexWhere((t) => (t['segmentIndex'] as num? ?? -1) == segmentIndex);
    if (idx < 0) return;
    if (technique != null) transitions[idx]['technique'] = technique;
    if (description != null) transitions[idx]['description'] = description;
    transitions[idx]['humanConfirmed'] = true;
    await s.api.putRegistry(s.jobId!, 'transitionRegistry', {'transitions': transitions});
    await s.refreshJob();
  }

  Widget _transitionCard(Tokens t, int i) {
    final entry = _transitionFor(i);
    if (entry == null) return const SizedBox.shrink();
    final technique = _transitionTechnique.putIfAbsent(
        i, () => (entry['technique'] as String?) ?? '硬切');
    final descCtrl = _transitionDescCtrls.putIfAbsent(
        i, () => TextEditingController(text: (entry['description'] as String?) ?? ''));
    final fromImg = _imageById(entry['fromImageId'] as String?);
    final toImg = _imageById(entry['toImageId'] as String?);
    // 过场图（P3 生成的过渡环境图）：转场要按「起点场景图 → 过场图 → 终点场景图」三张展示
    //（用户 2026-09-16 定稿：这样"从哪到哪"一眼看清；只有过场图与终点场景图会进参考图清单，
    //  起点由上一段尾帧承载——参考图名额有限）
    final bridgeImg = _imageById(entry['bridgeImageId'] as String?);
    // 段内换场（回忆/想象闪回、出去又回来）：三图展示**本段自己的过程**
    // 「起点场景图 → 本段切进去的场景图 → 切回来的场景图」，中间与终点都不用过渡环境图
    // （回忆是瞬回、硬切，没有过程可交代——用户 2026-09-17 定稿）。
    // 三图链优先读**转场条目上的 spaces**：那是服务端在 A13 之后统一归一过的
    // 「从哪来 → 中间（段内切进去的场景/过场图）→ 到哪去」链（会补齐模型漏写的"切回来"那一步），
    // 比段上的原始 spacesInSegment 可靠；条目上没有时才退回段自己的字段。
    final seg = (i >= 0 && i < s.segments.length) ? s.segments.cast<Map>()[i] : null;
    final entrySpaces = ((entry['spaces'] as List?) ?? const [])
        .map((name) => '${name ?? ''}'.trim())
        .where((name) => name.isNotEmpty)
        .toList();
    final segSpaces = ((seg?['spacesInSegment'] as List?) ?? const [])
        .map((name) => '${name ?? ''}'.trim())
        .where((name) => name.isNotEmpty)
        .toList();
    final spaces = entrySpaces.length > 1 ? entrySpaces : segSpaces;
    // 链长 ≥3 ＝ 这一段里经过了三个及以上场景点（段内换场：回忆/想象闪回、出去又回来）
    // → 三图直接按链渲染；链只有两项 ＝ 普通换场 → 起点场景图 → 过场图（P3）→ 终点场景图。
    final inSegmentRoute = spaces.length > 2;
    Widget thumb(Map<String, dynamic>? img, String label) {
      final url = img == null ? '' : s.api.mediaUrl(img['url'] as String? ?? '');
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _RefThumb(url: url),
          const SizedBox(height: 2),
          SizedBox(
            width: 84,
            child: Text(label, style: Txt.tiny.copyWith(color: t.muted), maxLines: 1, overflow: TextOverflow.ellipsis),
          ),
        ],
      );
    }

    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: t.amberSoft,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: t.amber.withValues(alpha: 0.4)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.call_split, size: 14, color: t.amber),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  '转场：${spaces.length > 1 ? spaces.join(' → ') : '${entry['fromScene'] ?? '?'} → ${entry['toScene'] ?? '?'}'}${entry['humanConfirmed'] == true ? '（已确认）' : ''}',
                  style: Txt.tiny.copyWith(color: t.ink, fontWeight: FontWeight.w700),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          // 三张图（用户 2026-09-17 定稿）：
          //   ①普通换场（换地点但接着演）＝「起点场景图 → 过场图（P3 生成的过渡环境图）→ 终点场景图」；
          //   ②段内换场（回忆/想象闪回、出去又回来）＝展示**本段自己的过程**：
          //     「起点场景图 → 本段切进去的场景图 → 切回来的场景图」——中间那张就是回忆场景图本身
          //     （回忆是瞬回、没有过程，硬切即可，不需要过场环境图）。
          // 横向可滚动：分段卡最窄 240，三个缩略图排不下会报 RenderFlex 溢出。
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                thumb(fromImg, '起点：从「${entry['fromScene'] ?? ''}」切出'),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: Icon(Icons.arrow_forward, size: 14, color: t.muted),
                ),
                if (inSegmentRoute)
                  thumb(
                    _sceneImageByName(spaces[1]),
                    '本段切进「${spaces[1]}」',
                  )
                else
                  thumb(bridgeImg, bridgeImg == null ? '过场图（未生成）' : '过场图'),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: Icon(Icons.arrow_forward, size: 14, color: t.muted),
                ),
                if (inSegmentRoute)
                  thumb(
                    _sceneImageByName(spaces.last),
                    '切到「${spaces.last}」',
                  )
                else
                  thumb(toImg, '终点：入「${entry['toScene'] ?? ''}」'),
              ],
            ),
          ),
          const SizedBox(height: 6),
          // 手法下拉
          SizedBox(
            height: 30,
            child: DropdownButtonHideUnderline(
              child: DropdownButton<String>(
                value: kTransitionTechniques.contains(technique) ? technique : '硬切',
                isDense: true,
                style: Txt.tiny.copyWith(color: t.ink, fontWeight: FontWeight.w700),
                dropdownColor: t.surface,
                items: [
                  for (final tech in kTransitionTechniques)
                    DropdownMenuItem(value: tech, child: Text('手法：$tech')),
                ],
                onChanged: s.generating
                    ? null
                    : (v) async {
                        if (v == null) return;
                        setState(() => _transitionTechnique[i] = v);
                        try {
                          await _saveTransition(i, technique: v);
                        } catch (e) {
                          widget.onError('$e');
                        }
                      },
              ),
            ),
          ),
          const SizedBox(height: 4),
          TextField(
            controller: descCtrl,
            maxLines: 3,
            minLines: 2,
            style: Txt.tiny.copyWith(color: t.ink),
            decoration: InputDecoration(
              hintText: '衔接设计（上一场怎么收、本场怎么起）',
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              filled: true,
              fillColor: t.surface,
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: BorderSide(color: t.line)),
            ),
          ),
          const SizedBox(height: 4),
          Align(
            alignment: Alignment.centerRight,
            child: MiniButton(
              label: '保存转场',
              icon: Icons.check,
              disabled: s.generating,
              onTap: () => _run(() async {
                await _saveTransition(i, description: descCtrl.text.trim());
                widget.onNotice('转场设计已保存（人工确认）');
              }),
            ),
          ),
        ],
      ),
    );
  }

  Map<String, dynamic>? _imageById(String? id) {
    if (id == null || id.isEmpty) return null;
    for (final img in s.images) {
      if (img is Map && img['id'] == id) return img.cast<String, dynamic>();
    }
    return null;
  }

  /// kind → 中文来源标签。只按 kind 判定，不认 label 文案（label 是用户/模型可改的自由文本，
  /// 拿它做分类会随文案漂移）。
  static const Map<String, String> _kindLabel = {
    'character': '角色',
    'scene': '场景',
    'prop': '道具',
    'startFrame': '首帧',
    'lastFrame': '尾帧',
    'transition': '过渡',
    // 位置图（P4 合成、生成后挂进本段清单的 0.00 秒首帧）：不标出来会直接显示英文 kind
    'position': '位置图',
    // 场景地图（P1 末尾生成：简图 + 生图版）：不在段参考图清单里，只在图库/参考图面板出现
    'sceneMap': '地图',
  };

  /// 本段参考图：把本段 imageIds 里的图逐张列出来（缩略图 + `<Picture N>` + 用途 + 来源）。
  /// 顺序严格沿用 imageIds、不做排序去重：它就是提示词里 `<Picture N>` 的编号顺序，
  /// 一旦重排，用户按编号回查/修改提示词就会指到另一张图上。
  Widget _referenceImages(Tokens t, Color accent, Color soft, Map<String, dynamic> seg) {
    final rawIds = seg['imageIds'];
    final ids = rawIds is List
        ? [for (final e in rawIds) if (e is String && e.isNotEmpty) e]
        : <String>[];
    final usage = seg['imageUsage'];
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: soft),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.collections_outlined, size: 12, color: accent),
              const SizedBox(width: 4),
              Text('本段参考图（${ids.length}）',
                  style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
            ],
          ),
          const SizedBox(height: 4),
          if (ids.isEmpty)
            // 空状态：明确告诉用户"没引用"而不是留一片空白，避免以为是加载失败
            Text('本段未引用参考图——提示词里不会有 <Picture N> 编号',
                style: Txt.tiny.copyWith(color: t.muted))
          else
            for (var n = 0; n < ids.length; n++)
              _referenceImageRow(
                t,
                accent,
                n + 1,
                ids[n],
                usage is Map ? (usage[ids[n]]?.toString() ?? '') : '',
              ),
        ],
      ),
    );
  }

  /// 单张参考图：左缩略图（点开看大图，与参考图面板一致）+ 右「编号/来源/用途」。
  /// 用途文字用整行宽度而不是塞在缩略图下的小标题里——用途句子普遍长
  /// （如"黑市拆解铺场景（铁台、价目牌、义体、磨刀人位置）"），窄列里会被截掉一半。
  Widget _referenceImageRow(Tokens t, Color accent, int pictureNo, String id, String usageText) {
    final img = _imageById(id);
    final url = img == null ? '' : s.api.mediaUrl(img['url'] as String? ?? '');
    final kind = (img?['kind'] as String?) ?? '';
    final kindText = kind.isEmpty ? '参考图' : (_kindLabel[kind] ?? kind);
    // 人工图标记（source=upload）：人自己上传/自己合成的图。位置图这一条尤其关键——
    // 程序对它的处置是"不修改、不重做、不判合格"，标出来用户才不会以为它还会被自动替换掉。
    final humanSupplied = (img?['source'] as String?) == 'upload';
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _RefThumb(
            url: url,
            onTap: url.isEmpty
                ? null
                : () => showImageLightbox(context, url: url, title: '<Picture $pictureNo> ${img?['label'] ?? ''}'),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                // 用 Wrap 不用 Row：分段卡最窄只有 240，两个 chip 在窄卡上会超宽报 RenderFlex 溢出
                Wrap(
                  spacing: 4,
                  runSpacing: 2,
                  children: [
                    ChipTag(text: '<Picture $pictureNo>', color: accent),
                    ChipTag(text: kindText),
                    if (humanSupplied) ChipTag(text: '人工', color: accent),
                  ],
                ),
                const SizedBox(height: 2),
                // 用途来自段数据 imageUsage[id]；过渡图这类后挂进 imageIds 的图可能没有用途条目，
                // 此时给一句占位说明，比留空白可读
                Text(usageText.isEmpty ? '（未注明用途）' : usageText,
                    style: Txt.tiny.copyWith(color: t.ink)),
              ],
            ),
          ),
        ],
      ),
    );
  }

  bool get _anyBusy => s.expanding || s.reenriching || s.logicChecking || s.selfChecking || s.reattributing;

  Future<void> _run(Future<void> Function() action) async {
    try {
      await action();
    } catch (e) {
      widget.onError('$e');
    }
  }

  /// 工具栏动作统一入口：调用服务并把返回文案当 notice/error 展示
  void _toolbar(Future<String> Function() call, {bool isError = false}) {
    call().then((msg) {
      if (!mounted || msg.isEmpty) return;
      isError || msg.contains('失败') || msg.contains('请先') || msg.contains('没有分段')
          ? widget.onError(msg)
          : widget.onNotice(msg);
    }).catchError((Object e) {
      if (mounted) widget.onError('$e');
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return PanelShell(
      title: '剧情分段',
      icon: Icons.layers_outlined,
      headExtra: Row(
        children: [
          ValueListenableBuilder<double>(
            valueListenable: s.segmentCardWidth,
            builder: (context, w, _) => Text(
              '${s.segments.length} 段 · 卡片宽 ${w.toStringAsFixed(0)}',
              style: Txt.tiny.copyWith(color: t.muted),
            ),
          ),
          const SizedBox(width: 12),
          if (s.segments.isNotEmpty)
            Expanded(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: _toolbarRow(t),
              ),
            ),
        ],
      ),
      actions: [
        if (s.segments.isNotEmpty)
          MiniButton(
            label: '全部展开',
            icon: Icons.unfold_more,
            onTap: () => setState(() {
              if (_expanded.length == s.segments.length) {
                _expanded.clear();
              } else {
                _expanded.addAll(List.generate(s.segments.length, (i) => i));
              }
            }),
          ),
      ],
      child: s.segments.isEmpty
          ? Center(
              child: Text('还没有分段——在上方剧情面板写好内容后点「生成分段」',
                  style: Txt.small.copyWith(color: t.muted)),
            )
          : Column(
              children: [
                Expanded(
                  child: ValueListenableBuilder<double>(
                    valueListenable: s.segmentCardWidth,
                    builder: (context, cardWidth, _) {
                      // 滚轮 → 横向滚动（对应 React 版 onWheel scrollLeft）；
                      // 横向浏览统一走底部绿色时间线拖拽条，不再叠加系统滚动条
                      return Listener(
                        onPointerSignal: (signal) {
                          if (signal is PointerScrollEvent && _scroll.hasClients) {
                            final max = _scroll.position.maxScrollExtent;
                            _scroll.jumpTo((_scroll.offset + signal.scrollDelta.dy + signal.scrollDelta.dx).clamp(0.0, max));
                          }
                        },
                        child: ListView.builder(
                          controller: _scroll,
                          scrollDirection: Axis.horizontal,
                          padding: const EdgeInsets.all(AppTokens.gap),
                          itemCount: s.segments.length,
                          itemBuilder: (context, i) => _card(context, i, cardWidth),
                        ),
                      );
                    },
                  ),
                ),
                _scrubBar(t),
              ],
            ),
    );
  }

  /// 底部时间线拖拽浏览条（对应 React 版 StoryboardBar）：
  /// 拖动/点击滑轨即可在整条分段时间线上快速 seek。
  Widget _scrubBar(Tokens t) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 0, 10, 8),
      child: _ScrubTrack(scroll: _scroll, segmentCount: s.segments.length),
    );
  }

  /// 面板工具栏（对应 React head-actions 批量按钮）
  Widget _toolbarRow(Tokens t) {
    Widget btn(String label, IconData icon, Future<String> Function() call, {bool busy = false, bool stoppable = false}) {
      return Padding(
        padding: const EdgeInsets.only(right: 6),
        child: MiniButton(
          label: busy ? '$label…' : label,
          icon: icon,
          disabled: _anyBusy || s.generating,
          onTap: () => _toolbar(call),
        ),
      );
    }

    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        btn('重新校验台词', Icons.message_outlined, s.seg.reattribute, busy: s.reattributing),
        btn('一键自检', Icons.fact_check_outlined, s.seg.selfCheck, busy: s.selfChecking),
        btn('时长检测全部', Icons.auto_awesome, s.seg.expandAll, busy: s.expanding),
        btn('重新导演细化', Icons.refresh, s.seg.reenrich, busy: s.reenriching),
        btn('逻辑/机位检测', Icons.shield_outlined, () => s.seg.logicCheck(), busy: s.logicChecking),
        btn('清除标记', Icons.verified_outlined, s.seg.clearStatuses),
        btn('重排时间轴', Icons.format_list_numbered, s.seg.reorderTimeline),
        if (_failedCount > 0)
          btn('逐段修复（$_failedCount）', Icons.handyman_outlined, () => s.seg.logicCheck(onlyFailed: true), busy: s.logicChecking),
        if (s.expanding || s.logicChecking || s.selfChecking)
          MiniButton(
            label: '停止',
            icon: Icons.stop_circle_outlined,
            onTap: () {
              s.seg.stopExpand();
              s.seg.stopLogicCheck();
            },
          ),
      ],
    );
  }

  Widget _card(BuildContext context, int i, double cardWidth) {
    final t = Tokens.of(context);
    final seg = s.segments[i] as Map<String, dynamic>;
    final video = _segmentVideo(i);
    final isCurrent = (s.job?['progress']?['currentSegmentIndex'] as num? ?? -1) == i + 1 && s.generating;
    final expanded = _expanded.contains(i);
    final (accent, soft, cardBg) = t.segColors(i);
    final logicFailed = seg['logicCheck'] != null && seg['logicCheck']?['passed'] == false;
    return Container(
      width: cardWidth,
      margin: EdgeInsets.only(right: i == s.segments.length - 1 ? 0 : AppTokens.gap),
      decoration: BoxDecoration(
        color: cardBg,
        border: Border.all(color: isCurrent ? accent : t.line, width: isCurrent ? 1.6 : 1),
        borderRadius: BorderRadius.circular(AppTokens.panelRadius),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          // ---- summary 行 ----
          GestureDetector(
            onTap: () => setState(() {
              expanded ? _expanded.remove(i) : _expanded.add(i);
            }),
            child: Container(
              decoration: BoxDecoration(border: Border(bottom: BorderSide(color: soft))),
              padding: const EdgeInsets.fromLTRB(10, 8, 6, 8),
              child: Row(
                children: [
                  Container(
                    width: 26,
                    height: 26,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(color: soft, borderRadius: BorderRadius.circular(7)),
                    child: Text('${i + 1}',
                        style: Txt.small.copyWith(color: accent, fontWeight: FontWeight.w800)),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          (seg['title'] as String?) ?? '片段 ${i + 1}',
                          style: Txt.small.copyWith(color: t.ink, fontWeight: FontWeight.w700),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 2),
                        Text(
                          _metaLine(seg),
                          style: Txt.tiny.copyWith(color: t.muted),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  if (logicFailed)
                    Padding(
                      padding: const EdgeInsets.only(right: 4),
                      child: ChipTag(text: '逻辑未通过', color: t.red, bg: t.redSoft),
                    ),
                  // 圆形播放键
                  _PlayKey(
                    enabled: video != null,
                    loading: isCurrent && video == null,
                    onTap: video == null
                        ? null
                        : () => widget.onPlay({
                              'videoUrl': video['videoUrl'],
                              'segmentIndex': video['segmentIndex'],
                              'title': seg['title'] ?? '片段 ${i + 1}',
                            }),
                  ),
                  Icon(expanded ? Icons.expand_less : Icons.expand_more, size: 16, color: t.muted),
                  // 统一宽度把手（右缘）
                  _CardResizeHandle(state: s, cardIndex: i),
                ],
              ),
            ),
          ),
          // 标签行
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 6, 10, 6),
            child: Wrap(spacing: 4, runSpacing: 4, children: _chips(context, seg, video != null, i)),
          ),
          // ---- detail ----
          if (expanded)
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _actionRow(t, i, seg),
                    if (logicFailed) _logicIssueBox(t, i, seg, accent),
                    if (_transitionFor(i) != null) _transitionCard(t, i),
                    _referenceImages(t, accent, soft, seg),
                    if (_cameraEditorIndex == i) _cameraEditor(t, i),
                    if (_textEditorIndex == i) _textEditor(t, i, seg),
                    const SizedBox(height: 6),
                    // 分段原文
                    Text('分段原文', style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
                    const SizedBox(height: 3),
                    SelectableText(
                      (seg['storyText'] as String?)?.isNotEmpty == true ? seg['storyText'] as String : '（无原文，可能来自任务分段）',
                      style: Txt.tiny.copyWith(color: t.ink),
                    ),
                    const SizedBox(height: 8),
                    if ((seg['finalPrompt'] as String?)?.isNotEmpty == true) ...[
                      Text('H3 提示词', style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 3),
                      SelectableText(seg['finalPrompt'] as String, style: Txt.tiny.copyWith(color: t.ink)),
                      const SizedBox(height: 8),
                    ],
                    // 抽卡结果
                    if (s.segmentPrompts[i] != null) _promptResultBox(t, i, accent),
                    if (seg['dialogueLines'] is List && (seg['dialogueLines'] as List).isNotEmpty) ...[
                      Text('台词${seg['dialogueManual'] == true ? '（人工校准）' : ''}',
                          style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 3),
                      for (final d in seg['dialogueLines'] as List)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 2),
                          child: Text('$d', style: Txt.tiny.copyWith(color: t.ink)),
                        ),
                      const SizedBox(height: 8),
                    ],
                    if (seg['shots'] is List && (seg['shots'] as List).isNotEmpty) ...[
                      Text('机位时间线', style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 3),
                      for (final sh in (seg['shots'] as List).cast<Map>())
                        Container(
                          width: double.infinity,
                          margin: const EdgeInsets.only(bottom: 4),
                          padding: const EdgeInsets.all(6),
                          decoration: BoxDecoration(
                            color: t.surface2,
                            borderRadius: BorderRadius.circular(6),
                            border: Border.all(color: soft),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '${sh['camera'] ?? '机位'} · ${sh['startTime'] ?? '00:00'}—${sh['endTime'] ?? ''}',
                                style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700),
                              ),
                              Text(
                                (sh['cameraDesc'] ?? sh['desc'] ?? sh['action'] ?? '（未填写画面描述）') as String,
                                style: Txt.tiny.copyWith(color: t.ink),
                              ),
                            ],
                          ),
                        ),
                    ],
                    if ((seg['tailFramePrediction'] as String?)?.isNotEmpty == true) ...[
                      const SizedBox(height: 8),
                      Text('尾帧预描写', style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 3),
                      Text(seg['tailFramePrediction'] as String, style: Txt.tiny.copyWith(color: t.ink)),
                    ],
                  ],
                ),
              ),
            )
          else
            const Spacer(),
        ],
      ),
    );
  }

  /// 卡片操作按钮组（对应 React detail-head 按钮行）
  Widget _actionRow(Tokens t, int i, Map<String, dynamic> seg) {
    final busy = s.generating;
    Widget b(String label, IconData icon, VoidCallback? onTap, {bool active = false}) {
      return Padding(
        padding: const EdgeInsets.only(right: 6, bottom: 6),
        child: MiniButton(
          label: label,
          icon: icon,
          disabled: onTap == null,
          primary: active,
          onTap: onTap,
        ),
      );
    }

    final promptBusy = s.segmentPrompts[i]?['busy'] == true;
    final shots = (seg['shots'] as List?) ?? [];
    return Wrap(
      children: [
        b('从此段生成', Icons.play_arrow, busy ? null : () => _run(() async {
              widget.onNotice(await s.seg.runJob(startIndex: i));
            })),
        b('单独跑此段', Icons.bolt, busy ? null : () => _run(() async {
              widget.onNotice(await s.seg.runJob(startIndex: i, single: true));
            })),
        b(promptBusy ? '生成中…' : '重新生成提示词', Icons.auto_fix_high,
            (busy || promptBusy) ? null : () => _toolbar(() => s.seg.regeneratePrompt(i))),
        b('按机位拆分', Icons.call_split, (busy || shots.length < 2) ? null : () => _run(() => s.seg.splitSegment(i, 'shots'))),
        b('延长2秒', Icons.more_time, busy ? null : () => _run(() => s.seg.splitSegment(i, 'extend'))),
        b('修改原文', Icons.edit_note, busy ? null : () => setState(() {
              _textEditorIndex = _textEditorIndex == i ? null : i;
              _cameraEditorIndex = null;
              final ctrl = _textCtrls.putIfAbsent(i, () => TextEditingController());
              ctrl.text = (s.segments[i] as Map)['storyText'] as String? ?? '';
            })),
        b('新增机位', Icons.add_a_photo_outlined, busy ? null : () => setState(() {
              _cameraEditorIndex = _cameraEditorIndex == i ? null : i;
              _textEditorIndex = null;
            })),
        b(seg['manualCameras'] == true ? '机位免检中' : '机位免检', Icons.no_photography_outlined,
            busy ? null : () => _run(() => s.seg.toggleCameraExempt(i))),
      ],
    );
  }

  Widget _logicIssueBox(Tokens t, int i, Map<String, dynamic> seg, Color accent) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(color: t.redSoft, borderRadius: BorderRadius.circular(8)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('逻辑/机位未通过', style: Txt.tiny.copyWith(color: t.red, fontWeight: FontWeight.w700)),
          Text((seg['logicCheck']?['issues'] as String?) ?? '未通过逻辑/机位检测',
              style: Txt.tiny.copyWith(color: t.ink)),
          const SizedBox(height: 6),
          MiniButton(
            label: '重新修复本段',
            icon: Icons.refresh,
            disabled: s.generating || s.logicChecking,
            onTap: () => _toolbar(() => s.seg.logicCheck(segmentIds: ['${seg['id']}'])),
          ),
        ],
      ),
    );
  }

  Widget _promptResultBox(Tokens t, int i, Color accent) {
    final entry = s.segmentPrompts[i]!;
    if (entry['busy'] == true) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Row(
          children: [
            const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
            const SizedBox(width: 8),
            Text('正在重新生成提示词（抽卡）…', style: Txt.tiny.copyWith(color: t.muted)),
          ],
        ),
      );
    }
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: accent),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('最新抽卡结果（${entry['time'] ?? ''}）',
              style: Txt.tiny.copyWith(color: accent, fontWeight: FontWeight.w700)),
          const SizedBox(height: 3),
          SelectableText('${entry['prompt']}', style: Txt.tiny.copyWith(color: t.ink)),
        ],
      ),
    );
  }

  /// 分段原文编辑器
  Widget _textEditor(Tokens t, int i, Map<String, dynamic> seg) {
    final ctrl = _textCtrls[i]!;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: t.lineStrong),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('分段原文（storyText）', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w700)),
          const SizedBox(height: 4),
          TextField(
            controller: ctrl,
            maxLines: 6,
            style: Txt.tiny.copyWith(color: t.ink),
            decoration: InputDecoration(
              filled: true,
              fillColor: t.surface,
              isDense: true,
              contentPadding: const EdgeInsets.all(8),
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: BorderSide(color: t.line)),
            ),
          ),
          const SizedBox(height: 6),
          Row(
            children: [
              MiniButton(
                label: '保存原文',
                icon: Icons.save_outlined,
                onTap: () => _run(() async {
                  await s.seg.updateSegmentText(i, {'storyText': ctrl.text});
                  if (mounted) setState(() => _textEditorIndex = null);
                  widget.onNotice('原文已保存，可点「重新生成提示词」按新原文抽卡');
                }),
              ),
              const SizedBox(width: 6),
              MiniButton(label: '取消', onTap: () => setState(() => _textEditorIndex = null)),
            ],
          ),
        ],
      ),
    );
  }

  /// 新增机位表单（对应 React camera-editor）
  Widget _cameraEditor(Tokens t, int i) {
    final ctrls = [_camName, _camStart, _camEnd, _camDesc, _camAction, _camDialogue, _camPerf];

    Widget field(String hint, TextEditingController c) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: TextField(
          controller: c,
          maxLines: 1,
          style: Txt.tiny.copyWith(color: t.ink),
          decoration: InputDecoration(
            hintText: hint,
            isDense: true,
            contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
            filled: true,
            fillColor: t.surface,
            border: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: BorderSide(color: t.line)),
          ),
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: t.lineStrong),
      ),
      child: StatefulBuilder(
        builder: (context, setLocal) => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('新增机位（添加后本段自动机位免检）',
                style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w700)),
            const SizedBox(height: 6),
            field('机位，如 E机', _camName),
            Row(
              children: [
                Expanded(child: field('开始 00:00', _camStart)),
                const SizedBox(width: 6),
                Expanded(child: field('结束 00:08', _camEnd)),
              ],
            ),
            field('机位描述（位置、方向、景别）', _camDesc),
            field('动作（可选）', _camAction),
            field('台词（可选）', _camDialogue),
            field('表演（可选）', _camPerf),
            Row(
              children: [
                MiniButton(
                  label: '添加并免检',
                  icon: Icons.add,
                  disabled: _camName.text.trim().isEmpty,
                  onTap: () {
                    if (_camName.text.trim().isEmpty) return;
                    _run(() => s.seg.addCamera(i, {
                          'camera': _camName.text.trim(),
                          'cameraDesc': _camDesc.text,
                          'startTime': _camStart.text.isEmpty ? '00:00' : _camStart.text,
                          'endTime': _camEnd.text,
                          'action': _camAction.text,
                          'dialogue': _camDialogue.text,
                          'performance': _camPerf.text,
                        }));
                    for (final c in ctrls) {
                      if (c != _camStart) c.clear();
                    }
                    _camStart.text = '00:00';
                    setState(() => _cameraEditorIndex = null);
                  },
                ),
                const SizedBox(width: 6),
                MiniButton(label: '取消', onTap: () => setState(() => _cameraEditorIndex = null)),
              ],
            ),
            // 输入变化时刷新「添加」按钮可用态
            _TextFieldListener(ctrls, () => setLocal(() {})),
          ],
        ),
      ),
    );
  }

  String _metaLine(Map<String, dynamic> seg) {
    final parts = <String>[];
    if (seg['startUnit'] != null && seg['endUnit'] != null) {
      parts.add('第 ${seg['startUnit']}—${seg['endUnit']} 句');
    }
    parts.add('${(seg['durationSeconds'] as num?)?.toInt() ?? _fallbackDuration}秒');
    if ((seg['scene'] as String?)?.isNotEmpty == true) parts.add(seg['scene'] as String);
    if (seg['startTime'] != null) parts.add('${seg['startTime']}—${seg['endTime'] ?? ''}');
    return parts.join(' · ');
  }

  static const int _fallbackDuration = 10;

  List<Widget> _chips(BuildContext context, Map<String, dynamic> seg, bool hasVideo, int index) {
    final t = Tokens.of(context);
    final out = <Widget>[];
    final mode = (seg['mode'] as String?) ?? '文戏';
    out.add(ChipTag(text: mode, color: t.tealDark, bg: t.tealSoft));
    // 连续性分类 chip（用户 2026-09-17 定稿）：**不再拿"场景名变了"当"新场景"**——
    // 换地点但人物接着演（一路跑进下一个地点）也是延续，只有"旧场景完全不再出现、要重新摆位置关系"
    // 的硬启动才是真正的新场景；段内换场景（回忆/想象闪回、出去又回来）单独标出来。
    const continuityLabels = {
      'opening': '开场',
      'hardCut': '新场景·重新定场',
      'inSegmentChange': '段内换场',
      'sceneChange': '换场',
    };
    final continuityLabel = continuityLabels[_continuityKind(index)];
    if (continuityLabel != null) {
      out.add(ChipTag(text: continuityLabel, color: t.amber, bg: t.amberSoft));
    }
    final transition = _transitionFor(index);
    if (transition != null) {
      out.add(ChipTag(text: '转场·${transition['technique'] ?? '?'}', color: t.amber, bg: t.amberSoft));
    }
    if ((seg['contentType'] as String?)?.isNotEmpty == true) {
      out.add(ChipTag(text: seg['contentType'] as String));
    }
    if (seg['dialogueLines'] is List && (seg['dialogueLines'] as List).isNotEmpty) {
      out.add(ChipTag(text: '台词 ${(seg['dialogueLines'] as List).length}'));
    }
    if (seg['shots'] is List && (seg['shots'] as List).isNotEmpty) {
      out.add(ChipTag(text: '机位 ${(seg['shots'] as List).length}'));
    }
    if (seg['manualCameras'] == true) out.add(ChipTag(text: '机位免检', color: t.amber, bg: t.amberSoft));
    final fit = seg['fitCheck'];
    if (fit is Map) {
      final ok = fit['fits'] == true;
      out.add(ChipTag(text: ok ? '时长通过' : '时长未通过', color: ok ? t.green : t.red, bg: ok ? t.greenSoft : t.redSoft));
    } else {
      out.add(ChipTag(text: '时长待检'));
    }
    if (hasVideo) out.add(ChipTag(text: '已生成', color: t.green, bg: t.greenSoft));
    return out;
  }
}

/// 底部时间线拖拽浏览条：thumb 宽度=可视占比，拖动/点击瞬时 seek。
class _ScrubTrack extends StatefulWidget {
  const _ScrubTrack({required this.scroll, required this.segmentCount});
  final ScrollController scroll;
  final int segmentCount;

  @override
  State<_ScrubTrack> createState() => _ScrubTrackState();
}

class _ScrubTrackState extends State<_ScrubTrack> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _attach());
  }

  ScrollPosition? _pos;
  void _attach() {
    if (!widget.scroll.hasClients) return;
    final p = widget.scroll.position;
    if (p != _pos) {
      _pos?.removeListener(_onScroll);
      _pos = p;
      p.addListener(_onScroll);
      setState(() {});
    }
  }

  void _onScroll() {
    if (mounted) setState(() {});
  }

  @override
  void didUpdateWidget(covariant _ScrubTrack old) {
    super.didUpdateWidget(old);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _attach();
    });
  }

  @override
  void dispose() {
    _pos?.removeListener(_onScroll);
    super.dispose();
  }

  // 始终从控制器读实时位置（卡片宽度/段数变化会重建 position，缓存的 _pos 会失效）
  ScrollPosition? get _live => widget.scroll.hasClients ? widget.scroll.position : null;

  void _seek(double trackWidth, double localX) {
    final p = _live;
    if (p == null || trackWidth <= 0) return;
    final max = p.maxScrollExtent;
    if (max <= 0) return;
    final total = max + p.viewportDimension;
    final thumbPct = (p.viewportDimension / total).clamp(0.08, 1.0);
    final usable = trackWidth * (1 - thumbPct);
    final ratio = ((localX - trackWidth * thumbPct / 2) / usable).clamp(0.0, 1.0);
    p.jumpTo(ratio * max); // 瞬时赋值，与 React 版 scrollLeft 直改一致
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final p = _live;
    final max = p?.maxScrollExtent ?? 0;
    if (max <= 1) {
      // 位置可能因卡片宽度变化而重建，下一帧重新挂接
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _attach();
      });
      return const SizedBox.shrink();
    }
    final total = max + p!.viewportDimension;
    final thumbPct = (p.viewportDimension / total).clamp(0.08, 1.0);
    final ratio = (p.pixels / max).clamp(0.0, 1.0);
    return LayoutBuilder(builder: (context, box) {
      final trackW = box.maxWidth;
      final thumbW = trackW * thumbPct;
      return Tooltip(
        message: '拖动浏览分段时间线（${widget.segmentCount} 段）',
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onHorizontalDragDown: (d) => _seek(trackW, d.localPosition.dx),
          onHorizontalDragUpdate: (d) => _seek(trackW, d.localPosition.dx),
          onTapDown: (d) => _seek(trackW, d.localPosition.dx),
          child: MouseRegion(
            cursor: SystemMouseCursors.click,
            child: Container(
              height: 14,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: t.surface3,
                borderRadius: BorderRadius.circular(999),
                border: Border.all(color: t.line),
              ),
              child: Stack(
                children: [
                  Positioned(
                    left: ratio * (trackW - thumbW),
                    width: thumbW,
                    top: 2,
                    bottom: 2,
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: t.teal,
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    });
  }
}

/// 监听一组 TextField 输入变化以局部刷新（用于新增机位表单按钮可用态）
class _TextFieldListener extends StatefulWidget {
  const _TextFieldListener(this.ctrls, this.onChange);
  final List<TextEditingController> ctrls;
  final VoidCallback onChange;

  @override
  State<_TextFieldListener> createState() => _TextFieldListenerState();
}

class _TextFieldListenerState extends State<_TextFieldListener> {
  @override
  void initState() {
    super.initState();
    for (final c in widget.ctrls) {
      c.addListener(_notify);
    }
  }

  void _notify() => widget.onChange();

  @override
  void dispose() {
    for (final c in widget.ctrls) {
      c.removeListener(_notify);
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}

/// 参考图缩略图框：转场卡片与本段参考图共用同一套图框（同尺寸、同描边、同"无图"兜底）。
/// 两处各画一份的话，改了一处另一样式就漂了，用户看到的"同一类图"会长得不一样。
/// onTap 传 null 时不挂点击（转场卡片维持原样），只有本段参考图支持点开看大图。
class _RefThumb extends StatelessWidget {
  const _RefThumb({required this.url, this.onTap});

  final String url;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final box = Container(
      width: 84,
      height: 47,
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(5),
        border: Border.all(color: t.line),
      ),
      clipBehavior: Clip.antiAlias,
      child: url.isEmpty
          ? Center(child: Text('无图', style: Txt.tiny.copyWith(color: t.muted)))
          : Image.network(url, fit: BoxFit.cover,
              errorBuilder: (context, error, stack) =>
                  Center(child: Text('无图', style: Txt.tiny.copyWith(color: t.muted)))),
    );
    if (onTap == null) return box;
    return Tooltip(
      message: '点击查看大图',
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(onTap: onTap, child: box),
      ),
    );
  }
}

/// 圆形播放键
class _PlayKey extends StatelessWidget {
  const _PlayKey({required this.enabled, required this.loading, this.onTap});
  final bool enabled;
  final bool loading;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final color = enabled ? t.teal : t.muted.withValues(alpha: 0.45);
    return Tooltip(
      message: enabled ? '在大播放窗播放本段' : (loading ? '正在生成…' : '本段尚未生成视频'),
      child: Container(
        width: 30,
        height: 30,
        margin: const EdgeInsets.only(right: 4),
        child: Material(
          shape: const CircleBorder(),
          color: enabled ? t.teal : t.surface3,
          child: InkWell(
            onTap: onTap,
            customBorder: const CircleBorder(),
            child: Center(
              child: loading
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white70),
                    )
                  : Icon(Icons.play_arrow_rounded, size: 18, color: enabled ? Colors.white : color),
            ),
          ),
        ),
      ),
    );
  }
}

/// 卡片右缘把手：拖任意一张 → 所有卡片统一变宽（240~720）。
class _CardResizeHandle extends StatelessWidget {
  const _CardResizeHandle({required this.state, required this.cardIndex});
  final AppState state;
  final int cardIndex;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return MouseRegion(
      cursor: SystemMouseCursors.resizeColumn,
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onPanUpdate: (d) {
          state.segmentCardWidth.value = (state.segmentCardWidth.value + d.delta.dx).clamp(240.0, 720.0);
        },
        child: Tooltip(
          message: '拖动调整所有分段卡统一宽度',
          child: Container(
            width: 8,
            height: 40,
            alignment: Alignment.center,
            decoration: BoxDecoration(border: Border(right: BorderSide(color: t.lineStrong, width: 2))),
          ),
        ),
      ),
    );
  }
}
