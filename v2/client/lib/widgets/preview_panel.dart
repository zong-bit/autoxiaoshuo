// 任务视图顶部的**常驻预览面板**（用户 0.9.1 ①②）：把该任务**已出片的段**按段号顺序编成播放列表
// **整片连播**（一段播完自动接下一段），并与「单段」点播**并存**（顶部模式切换，默认整片）。
// 紧挨它下面是「打包下载」条（packaging_bar.dart，唯一一处打包下载）。**不再弹独立预览窗**。
//
// 播放器**只此一处**（media_kit Player + VideoController + Video）：
//   ① 画面尺寸真约束：Video 必须被**有界高度**包住（AspectRatio 放在 Expanded/Center 里）。
//   ② Windows 兼容：默认走**软件解码**（enableHardwareAcceleration:false → hwdec=no），状态行如实标注。
//   ③ 状态如实：宽/高/时长/播放中/解码错误 全接到界面；缺段/空片一律如实标注，绝不假装连续。
import 'dart:async';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';
import 'package:media_kit_video/media_kit_video.dart';

import '../api.dart';
import '../download.dart';
import '../models.dart';
import 'media_facts.dart';

// 成片事实口径（effectiveTier 等）收口在 media_facts.dart；此处再导出，段列表等旧引用不必改。
export 'media_facts.dart' show effectiveTier;

/// 视频区域 key（测试断言其尺寸 > 0，防止再次塌成 0 高）。
const _videoAreaKey = ValueKey('preview-video-area');

/// 面板内整片/单段模式切换、上一段/下一段/跳到指定段的控件 key（测试断言用）。
const previewModeKey = ValueKey('preview-mode');
const previewTierKey = ValueKey('preview-tier');
const previewPrevKey = ValueKey('preview-prev');
const previewNextKey = ValueKey('preview-next');
const previewJumpKey = ValueKey('preview-jump');

// —— 顶部常驻预览面板（可拖拽调高；播放器唯一实例在此）——
class PreviewPanel extends StatefulWidget {
  const PreviewPanel({
    super.key,
    required this.api,
    required this.jobId,
    required this.dir,
    required this.segments,
    required this.segment,
    this.onSelect,
  });
  final Api api;
  final String jobId;
  final String dir; // 服务端数据目录（本机文件源的根；空＝不给本机文件选项）
  final List<Segment> segments; // 该任务全部段（整片连播的播放列表来源）
  final Segment? segment; // 当前选中的段（null＝还没选）
  final ValueChanged<num>? onSelect; // 面板内跳到某段 → 通知外层同步段列表高亮

  @override
  State<PreviewPanel> createState() => PreviewPanelState();
}

class PreviewPanelState extends State<PreviewPanel> {
  double _height = 320; // 面板高度（可拖拽 220~640）
  String _tier = 'final'; // 当前档（默认按实际产出选，见 initState）
  String _mode = 'whole'; // 'whole'＝整片连播（默认）；'single'＝单段点播
  String _srcMode = 'net'; // 'net'（HTTP /media/…）或 'local'（本机文件）
  bool _collapsed = false;
  int _wholePos = 0; // 整片模式下播放列表里的当前位置
  bool _finishedWhole = false; // 整片连播是否已播到末尾（如实提示用）

  Player? _player;
  VideoController? _controller;
  final List<StreamSubscription> _subs = [];
  num? _selfSelectIndex; // _jumpTo 同步外层选择时记下，didUpdateWidget 不再重复 play（否则同一段被开两次）
  DateTime? _lastCompletedAt; // completed 事件去重
  // 整片模式改成**播放器内置播放列表**（用户 2026-12-02 实障：点一段放一段，播完不接下一段）。
  // 之前是"监听到 completed 再手动 open 下一段"，网页版 media_kit 在 completed 回调里重开源会失败/卡住；
  // 现在把整片列表交给 Player（Playlist），播完由播放器自己切下一段（web/native 都支持）。
  String _wholeSig = ''; // 当前播放列表的签名（段/档/源变了就要重开）
  bool _wholeLoaded = false; // 播放器里现在装的是"整片播放列表"（不是单段）

  bool _playing = false;
  String _error = '';
  int _playSeq = 0; // 每次播放/停止递增；换源后补一次 play 时用它确认操作没被用户取消
  int? _w;
  int? _h;
  Duration? _duration;

  final Map<String, MediaInfo?> _info = {};
  final Map<String, bool> _probing = {};

  // 整片连播列表：收录**任一档有片**的段（正片优先；只有草稿的段照样播草稿，不被当缺段跳过）。
  List<({Segment seg, String tier})> get _wholeItems => wholePlaylist(widget.segments, _tier).items;
  List<num> get _missingSegs => wholePlaylist(widget.segments, _tier).missing;
  ({bool hasDraft, bool hasFinal, int draftCount, int finalCount}) get _avail => tierAvailability(widget.segments);

  /// 当前该显示/播放的段：整片＝播放列表当前位置；单段＝外层选中的段。
  Segment? get _current {
    if (_mode == 'single') return widget.segment;
    final list = _wholeItems;
    if (list.isEmpty) return null;
    return list[_wholePos.clamp(0, list.length - 1)].seg;
  }

  /// 当前实际播放/显示的档：整片＝该段实际有片的档（正片优先）；单段＝所选档。
  String get _playTier {
    if (_mode == 'single') return _tier;
    final list = _wholeItems;
    if (list.isEmpty) return _tier;
    return list[_wholePos.clamp(0, list.length - 1)].tier;
  }

  @override
  void initState() {
    super.initState();
    _tier = defaultPackTier(widget.segments) ?? 'final';
    _syncWholePos();
    _retarget();
  }

  @override
  void didUpdateWidget(PreviewPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.segments.length != widget.segments.length) {
      if (_wholePos >= _wholeItems.length) _wholePos = _wholeItems.isEmpty ? 0 : _wholeItems.length - 1;
    }
    if (oldWidget.segment?.index != widget.segment?.index) {
      // 这次选中是 _jumpTo（自动连播/上一段下一段）自己发出去的：_jumpTo 已经 retarget + play，
      // 这里再 play 一次会把同一段重新 open 一遍（连播卡在"播完不动"的一个诱因）。
      if (_selfSelectIndex != null && _selfSelectIndex == widget.segment?.index) {
        _selfSelectIndex = null;
      } else {
        if (_mode == 'whole') _syncWholePos();
        final wasPlaying = _playing;
        _retarget();
        if (wasPlaying) _play();
      }
    }
  }

  // 把整片位置对齐到外层选中的段（在播放列表里才动；不在列表＝保持当前）。
  void _syncWholePos() {
    final i = _wholeItems.indexWhere((e) => e.seg.index == widget.segment?.index);
    if (i >= 0) _wholePos = i;
  }

  // 段切换/档切换/模式切换后：重探两档真实信息，清旧状态（不动播放，由调用方决定是否续播）。
  void _retarget() {
    final seg = _current;
    _error = '';
    _w = null;
    _h = null;
    _duration = null;
    _info.clear();
    _probing.clear();
    if (seg == null) return;
    // 单段模式下若当前档该段没有，回退到该段实际存在的档（整片模式按段自动选档，不动偏好）。
    if (_mode == 'single' && !effectiveTier(seg, _tier).exists) {
      if (effectiveTier(seg, 'final').exists) {
        _tier = 'final';
      } else if (effectiveTier(seg, 'draft').exists) {
        _tier = 'draft';
      }
    }
    for (final t in const ['draft', 'final']) {
      if (effectiveTier(seg, t).exists) _probe(t, seg);
    }
  }

  Future<void> _probe(String tier, Segment seg) async {
    final eff = effectiveTier(seg, tier);
    if (!eff.exists) return;
    setState(() => _probing[tier] = true);
    try {
      final info = await widget.api.mediaInfo(widget.jobId, eff.file);
      if (!mounted) return;
      setState(() { _info[tier] = info; _probing[tier] = false; });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _info[tier] = MediaInfo(ok: false, width: 0, height: 0, durationSeconds: null, bytes: eff.bytes, tool: '', error: e.message);
        _probing[tier] = false;
      });
    }
  }

  // 播放器只建一次；硬件解码回退＝默认走软件解码（Windows 上更稳），状态行如实标注。
  // 整片连播：监听 completed，一段播完自动接下一段（最后一集自然停）。
  void _ensurePlayer() {
    if (_player != null) return;
    final p = Player();
    final c = VideoController(
      p,
      configuration: const VideoControllerConfiguration(enableHardwareAcceleration: false, hwdec: 'no'),
    );
    _player = p;
    _controller = c;
    _subs.addAll([
      p.stream.width.listen((v) { if (mounted) setState(() => _w = v); }),
      p.stream.height.listen((v) { if (mounted) setState(() => _h = v); }),
      p.stream.playing.listen((v) {
        if (!mounted) return;
        // 真的播起来了 → 清掉换源过程中可能残留的瞬时错误，别让红字一直挂着。
        setState(() { _playing = v; if (v) _error = ''; });
      }),
      p.stream.duration.listen((v) { if (mounted) setState(() => _duration = v); }),
      p.stream.error.listen((v) {
        final msg = v;
        // Web 换源/自动续播时浏览器会中断上一次 play()、或先清空 src，这只是加载流程的瞬时状态，不是解码失败。
        // 浏览器原话有两种：The play() request was interrupted by a new load request. /
        //                    The play() request was interrupted because the media was removed from the document.
        if (msg.contains('Empty src attribute') || msg.contains('play() request was interrupted')) {
          debugPrint('[v2-client] 播放器切换源（忽略瞬时错误）：$msg');
          return;
        }
        if (mounted) setState(() => _error = v);
      }),
      p.stream.completed.listen((done) { if (done && mounted) _onCompleted(); }),
      // 整片连播：**由播放器自己前进**（Playlist）。
      //   · 网页版在自动切下一段时不一定会发 playlist 流 → 再用 position/playing 兜底同步界面；
      //   · 两者都走同一个入口，重复调用无副作用（index 没变就直接返回）。
      p.stream.playlist.listen((_) => _syncFromPlayerIndex()),
      p.stream.position.listen((_) => _syncFromPlayerIndex()),
    ]);
  }

  String _srcOf(String rel) {
    if (_srcMode == 'local' && widget.dir.isNotEmpty) {
      return Uri.file('${widget.dir}\\${widget.jobId}\\${rel.replaceAll('/', '\\')}').toString();
    }
    return widget.api.mediaUrl(widget.jobId, rel);
  }

  // 播放器已经自己切到下一段 → 把界面/外层选中同步过来（网页版自动前进时不一定发 playlist 流）。
  void _syncFromPlayerIndex() {
    if (!mounted || _mode != 'whole' || !_wholeLoaded || _player == null) return;
    final items = _wholeItems;
    if (items.isEmpty) return;
    final i = _player!.state.playlist.index.clamp(0, items.length - 1);
    if (i == _wholePos) return;
    setState(() { _wholePos = i; _finishedWhole = false; });
    _selfSelectIndex = items[i].seg.index;
    widget.onSelect?.call(items[i].seg.index);
    _retarget();
  }

  // 整片播放列表的签名：段号/实播档/源方式任一变化，就必须重开播放列表。
  String _wholeSignature() {
    final items = _wholeItems;
    return '$_srcMode|${items.map((e) => '${e.seg.index}:${effectiveTier(e.seg, e.tier).file}').join('|')}';
  }

  // 整片模式：把**全部段**一次性交给播放器（Playlist），播完由播放器自己切下一段。
  Future<void> _openWholeAt(int index) async {
    _ensurePlayer();
    final items = _wholeItems;
    if (items.isEmpty) return;
    final urls = [for (final e in items) _srcOf(effectiveTier(e.seg, e.tier).file)];
    final allMedia = [for (final u in urls) Media(u)];
    final seq = ++_playSeq;
    _wholeSig = _wholeSignature();
    _wholeLoaded = true;
    setState(() { _wholePos = index.clamp(0, urls.length - 1); _finishedWhole = false; _error = ''; if (_mode == 'single') _tier = items[_wholePos].tier; });
    await _player!.open(Playlist(allMedia, index: _wholePos), play: true);
    await _player!.play();
    // Web 上换源后浏览器偶尔会吞掉紧接着的 play()：稍等补一次；seq 变了说明用户已经暂停/切段。
    await Future<void>.delayed(const Duration(milliseconds: 300));
    if (!mounted || seq != _playSeq || _playing) return;
    await _player!.play();
  }

  // 播放当前段：整片模式按该段实际有片的档（正片优先，只有草稿则播草稿）；单段模式按所选档。
  Future<void> _play() async {
    final seg = _current;
    if (seg == null) return;
    final tier = _playTier;
    final eff = effectiveTier(seg, tier);
    if (!eff.exists) return;
    _ensurePlayer();
    if (_mode == 'whole') {
      // 列表没装 / 段或档变了 / 用户换过段 → 重开整片播放列表；否则直接从当前项继续播。
      if (!_wholeLoaded || _wholeSig != _wholeSignature()) {
        await _openWholeAt(_wholePos);
        return;
      }
      final seq = ++_playSeq;
      setState(() { _error = ''; _finishedWhole = false; });
      final cur = _player!.state.playlist.index;
      if (cur != _wholePos) await _player!.jump(_wholePos);
      await _player!.play();
      await Future<void>.delayed(const Duration(milliseconds: 300));
      if (!mounted || seq != _playSeq || _playing) return;
      await _player!.play();
      return;
    }
    final seq = ++_playSeq;
    setState(() { _tier = tier; _error = ''; _finishedWhole = false; });
    await _player!.open(Media(_srcOf(eff.file)), play: true);
    await _player!.play();
    // Web 上换源后浏览器偶尔会吞掉紧接着的 play()（上一次加载还没结束），稍等再补一次；
    // seq 变了说明用户已经暂停/切段，就别再补。
    await Future<void>.delayed(const Duration(milliseconds: 300));
    if (!mounted || seq != _playSeq || _playing) return;
    await _player!.play();
  }

  // 整片播完（播放列表走到底）→ 停下并如实提示；单段模式不自动切段。
  void _onCompleted() {
    final now = DateTime.now();
    if (_lastCompletedAt != null && now.difference(_lastCompletedAt!).inMilliseconds < 1500) return;
    _lastCompletedAt = now;
    if (_mode != 'whole') return;
    // 播放列表由播放器自己前进（见 playlist 监听）；completed 在整片末尾才会到。
    setState(() { _finishedWhole = true; _playing = false; });
  }

  /// 仅供测试：模拟「当前这段播完」（与播放器 completed 走**同一入口** _onCompleted）。
  @visibleForTesting
  void debugOnCompleted() => _onCompleted();

  // 跳到播放列表第 i 位：同步外层高亮 + 重探 + （连播时）接着播。
  void _jumpTo(int i, {bool autoPlay = false}) {
    final list = _wholeItems;
    if (i < 0 || i >= list.length) return;
    setState(() { _wholePos = i; _finishedWhole = false; });
    _selfSelectIndex = list[i].seg.index;
    widget.onSelect?.call(list[i].seg.index);
    _retarget();
    // 整片列表已装进播放器 → 用播放器自己的 jump（不重新 open，不打断连播）。
    if (_mode == 'whole' && _wholeLoaded && _player != null) {
      _player!.jump(i);
      if (autoPlay || _playing) {
        _player!.play();
      } else {
        _player!.pause();
      }
      return;
    }
    if (autoPlay || _playing) {
      _play();
    } else {
      _stop();
    }
  }

  Future<void> _stop() async {
    ++_playSeq; // 取消可能还在等待的「补一次 play」
    await _player?.stop();
    // 网页版 stop() 会把播放器里的列表清空 → 下次播放必须重开整片列表。
    _wholeLoaded = false;
    if (mounted) setState(() => _playing = false);
  }

  Future<void> _download(String tier) async {
    final seg = _current;
    if (seg == null) return;
    final eff = effectiveTier(seg, tier);
    final ext = eff.file.contains('.') ? eff.file.substring(eff.file.lastIndexOf('.')) : '.mp4';
    final name = '${widget.jobId}_seg${seg.label}_$tier$ext';
    _snack('开始下载第 ${seg.label} 段（$tier）…');
    try {
      final saved = await saveUrlToFile(url: widget.api.downloadUrl(widget.jobId, seg.index, tier: tier), suggestedName: name);
      if (mounted) _snack(saved == null ? '已取消' : '已保存到：$saved');
    } catch (e) {
      if (mounted) _snack('下载失败：$e');
    }
  }

  void _snack(String m) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m)));
  }

  void _onTier(String tier) {
    setState(() { _tier = tier; _finishedWhole = false; });
    if (_mode == 'whole') _syncWholePos();
    _retarget();
    _wholeLoaded = false; // 档变了 → 整片列表要按新档重开
    if (_playing) _play();
  }

  void _onMode(String mode) {
    setState(() {
      _mode = mode;
      _finishedWhole = false;
      if (mode == 'whole') _syncWholePos();
    });
    _retarget();
    _stop();
  }

  @override
  void dispose() {
    for (final s in _subs) { s.cancel(); }
    _player?.dispose();
    super.dispose();
  }

  // ————————————————— UI —————————————————

  String _tierLine(String tier, Segment seg) {
    final eff = effectiveTier(seg, tier);
    if (!eff.exists) {
      return tier == 'draft' ? '未产出（video.draft.mp4 不存在）' : '未产出（video.final.mp4 / video.mp4 不存在）';
    }
    final t = tier == 'draft' ? seg.draftTier : seg.finalTier;
    final mp = (t != null && t.megapixels > 0) ? '设定 ${t.megapixels} MP' : '设定未知';
    if (_probing[tier] == true) return '实测中…（$mp）';
    final info = _info[tier];
    if (info == null) return '$mp（未实测）';
    if (info.ok) {
      final dur = info.durationSeconds == null ? '时长未知' : '${info.durationSeconds!.toStringAsFixed(2)} 秒';
      return '真实 ${info.width}×${info.height} · $dur · ${fmtBytes(info.bytes)}（ffprobe 实测）｜$mp';
    }
    return '实测失败：${info.error}（$mp）';
  }

  String _statusLine() {
    // 档位如实：当前播的是草稿档（该段只有草稿，或用户切到草稿偏好）就在状态行标出来。
    final seg = _current;
    final tag = (_playTier == 'draft' && seg != null) ? '第 ${seg.label} 段 · 草稿档 · ' : '';
    if (_error.isNotEmpty) return '$tag解码错误：$_error';
    if (_controller == null) return '$tag未开始播放';
    final size = '${_w ?? '?'}×${_h ?? '?'}';
    final dur = _duration == null ? '' : ' · 总时长 ${_duration!.inSeconds}s';
    return '$tag$size$dur · ${_playing ? '播放中' : '已暂停'} · 软件解码（hwdec=no）';
  }

  String _title() {
    if (_mode == 'single') {
      final seg = widget.segment;
      return seg == null ? '预览（未选段）' : '第 ${seg.label} 段 · 场景：${seg.scene}'
          '${seg.estSeconds == null ? '' : ' · ${seg.estSeconds}s'}';
    }
    final list = _wholeItems;
    if (list.isEmpty) return '预览 · 整片连播（该任务还没有任何成片）';
    final seg = _current!;
    return '整片连播 · 第 ${_wholePos + 1}/${list.length} 片（第 ${seg.label} 段 · 场景：${seg.scene}）';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final seg = _current;
    final anyFilm = _avail.hasDraft || _avail.hasFinal;
    return SizedBox(
      height: _collapsed ? 40 : _height,
      child: Container(
        decoration: BoxDecoration(color: scheme.surfaceContainerLowest, border: Border(bottom: BorderSide(color: scheme.outlineVariant))),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          _header(scheme, anyFilm),
          if (_collapsed)
            const Spacer()
          else if (!anyFilm)
            Expanded(child: _emptyFilms(scheme))
          else if (seg == null)
            Expanded(child: Center(child: Text('该任务还没有任何成片', style: TextStyle(color: scheme.outline, fontSize: 13))))
          else ...[
            if (_mode == 'whole' && _missingSegs.isNotEmpty) _skipNote(scheme),
            _tierInfo(scheme, seg),
            Expanded(child: _videoArea(scheme)),
            _statusRow(scheme),
            if (_mode == 'whole' && _finishedWhole) _finishedNote(scheme),
            _controls(scheme, seg),
          ],
          _resizeHandle(scheme),
        ]),
      ),
    );
  }

  Widget _header(ColorScheme scheme, bool anyFilm) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 6, 4),
      child: Row(children: [
        const Icon(Icons.movie_outlined, size: 18),
        const SizedBox(width: 6),
        Expanded(
          child: Text(_title(), style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13), overflow: TextOverflow.ellipsis),
        ),
        if (anyFilm) ...[
          SegmentedButton<String>(
            key: previewModeKey,
            showSelectedIcon: false,
            style: const ButtonStyle(visualDensity: VisualDensity.compact),
            segments: const [ButtonSegment(value: 'whole', label: Text('整片')), ButtonSegment(value: 'single', label: Text('单段'))],
            selected: {_mode},
            onSelectionChanged: (s) => _onMode(s.first),
          ),
          const SizedBox(width: 6),
          _tierSwitch(scheme),
        ],
        IconButton(
          icon: Icon(_collapsed ? Icons.unfold_more : Icons.unfold_less, size: 18),
          tooltip: _collapsed ? '展开预览' : '收起预览',
          onPressed: () => setState(() => _collapsed = !_collapsed),
        ),
      ]),
    );
  }

  // 档位切换：只列出**实际存在**的档（避免切到空档）；两档都有时默认正片、可切草稿。
  Widget _tierSwitch(ColorScheme scheme) {
    final avail = _avail;
    final segs = <ButtonSegment<String>>[
      if (avail.hasFinal) const ButtonSegment(value: 'final', label: Text('正片档')),
      if (avail.hasDraft) const ButtonSegment(value: 'draft', label: Text('草稿档')),
    ];
    if (segs.isEmpty) return const SizedBox.shrink();
    final value = segs.any((s) => s.value == _tier) ? _tier : segs.first.value;
    return SegmentedButton<String>(
      key: previewTierKey,
      showSelectedIcon: false,
      style: const ButtonStyle(visualDensity: VisualDensity.compact),
      segments: segs,
      selected: {value},
      onSelectionChanged: (s) => _onTier(s.first),
    );
  }

  // 缺段如实标注：整片模式下列出**两档都没出**的段号（跳过它们，绝不假装连续）。
  Widget _skipNote(ColorScheme scheme) {
    final list = _missingSegs.map((n) => '第 $n 段').join('、');
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
      child: Row(children: [
        Icon(Icons.warning_amber_rounded, size: 14, color: scheme.error),
        const SizedBox(width: 6),
        Expanded(child: Text('$list未出片，已跳过', style: TextStyle(fontSize: 11, color: scheme.error, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
      ]),
    );
  }

  // 连播到末尾停下后如实提示（不含糊其辞、不假装还在播）。
  Widget _finishedNote(ColorScheme scheme) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 2, 12, 0),
      child: Row(children: [
        Icon(Icons.check_circle_outline, size: 14, color: scheme.primary),
        const SizedBox(width: 6),
        Expanded(child: Text('已播完全部已出片子（${_wholeItems.length} 段）',
            style: TextStyle(fontSize: 11, color: scheme.primary, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
      ]),
    );
  }

  Widget _emptyFilms(ColorScheme scheme) {
    return Container(
      color: Colors.black,
      alignment: Alignment.center,
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        const Icon(Icons.videocam_off_outlined, size: 34, color: Colors.white70),
        const SizedBox(height: 6),
        const Text('该任务还没有任何成片', style: TextStyle(color: Colors.white70, fontSize: 12)),
      ]),
    );
  }

  Widget _tierInfo(ColorScheme scheme, Segment seg) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        for (final tier in const ['final', 'draft'])
          if (tier == 'draft' ? seg.draftTier != null : seg.finalTier != null)
            Row(children: [
              SizedBox(
                width: 52,
                child: Text(tier == 'draft' ? '草稿档' : '正片档',
                    style: TextStyle(fontSize: 11, fontWeight: _playTier == tier ? FontWeight.w700 : FontWeight.w500, color: _playTier == tier ? scheme.primary : scheme.outline)),
              ),
              Expanded(
                child: Text(_tierLine(tier, seg), style: TextStyle(fontSize: 11, color: effectiveTier(seg, tier).exists ? scheme.onSurface : scheme.outline), overflow: TextOverflow.ellipsis),
              ),
            ]),
      ]),
    );
  }

  Widget _videoArea(ColorScheme scheme) {
    final ar = aspectRatioOf(_current, _playTier, width: _w, height: _h);
    final ready = _controller != null;
    return Container(
      color: Colors.black,
      child: Center(
        child: AspectRatio(
          key: _videoAreaKey,
          aspectRatio: ar,
          child: ClipRRect(
            borderRadius: BorderRadius.circular(4),
            child: ready
                ? Video(controller: _controller!, fit: BoxFit.contain, aspectRatio: ar, controls: (state) => const SizedBox.shrink())
                : _placeholder(scheme),
          ),
        ),
      ),
    );
  }

  Widget _placeholder(ColorScheme scheme) {
    final seg = _current;
    final any = seg != null && (effectiveTier(seg, 'draft').exists || effectiveTier(seg, 'final').exists);
    return Container(
      color: Colors.black,
      alignment: Alignment.center,
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Icon(any ? Icons.play_circle_outline : Icons.videocam_off_outlined, size: 34, color: Colors.white70),
        const SizedBox(height: 6),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Text(any ? '点下方「播放」预览这一档（${effectiveTier(seg, _tier).label}）' : '这一段还没有任何成片（草稿档/正片档都未产出）',
              textAlign: TextAlign.center, style: const TextStyle(color: Colors.white70, fontSize: 12)),
        ),
      ]),
    );
  }

  Widget _statusRow(ColorScheme scheme) {
    final ok = _error.isEmpty;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 0),
      child: Text(_statusLine(), style: TextStyle(fontSize: 11, color: ok ? scheme.outline : scheme.error, fontWeight: ok ? FontWeight.w400 : FontWeight.w700), overflow: TextOverflow.ellipsis),
    );
  }

  Widget _controls(ColorScheme scheme, Segment seg) {
    final playTier = _playTier;
    final eff = effectiveTier(seg, playTier);
    final playingThis = _playing;
    final list = _wholeItems;
    final whole = _mode == 'whole';
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 6),
      child: Wrap(spacing: 6, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
        if (whole)
          OutlinedButton.icon(
            key: previewPrevKey,
            onPressed: _wholePos > 0 ? () => _jumpTo(_wholePos - 1) : null,
            icon: const Icon(Icons.skip_previous, size: 16),
            label: const Text('上一段', style: TextStyle(fontSize: 11)),
          ),
        FilledButton.tonalIcon(
          onPressed: eff.exists ? (playingThis ? _stop : _play) : null,
          icon: Icon(playingThis ? Icons.stop : Icons.play_arrow, size: 16),
          label: Text(playingThis ? '停止' : (whole ? '连续播放整片' : '播放'), style: const TextStyle(fontSize: 11)),
        ),
        if (whole)
          OutlinedButton.icon(
            key: previewNextKey,
            onPressed: _wholePos + 1 < list.length ? () => _jumpTo(_wholePos + 1) : null,
            icon: const Icon(Icons.skip_next, size: 16),
            label: const Text('下一段', style: TextStyle(fontSize: 11)),
          ),
        if (whole)
          _jumpDropdown(seg),
        OutlinedButton.icon(
          onPressed: eff.exists ? () => _download(playTier) : null,
          icon: const Icon(Icons.download_outlined, size: 15),
          label: const Text('下载本段', style: TextStyle(fontSize: 11)),
        ),
        SegmentedButton<String>(
          showSelectedIcon: false,
          style: const ButtonStyle(visualDensity: VisualDensity.compact),
          segments: [
            const ButtonSegment(value: 'net', label: Text('网络', style: TextStyle(fontSize: 11))),
            ButtonSegment(value: 'local', label: const Text('本机文件', style: TextStyle(fontSize: 11)), enabled: !kIsWeb && widget.dir.isNotEmpty),
          ],
          selected: {_srcMode},
          onSelectionChanged: (s) {
            setState(() => _srcMode = s.first);
            _wholeLoaded = false; // 换源方式 → 整片列表要重开
            if (_playing) _play();
          },
        ),
      ]),
    );
  }

  Widget _jumpDropdown(Segment seg) {
    final list = _wholeItems;
    return DropdownButton<num>(
      key: previewJumpKey,
      value: seg.index,
      isDense: true,
      style: TextStyle(fontSize: 11, color: Theme.of(context).colorScheme.onSurface),
      items: [for (final e in list) DropdownMenuItem<num>(value: e.seg.index, child: Text('跳到 第 ${e.seg.label} 段', style: const TextStyle(fontSize: 11)))],
      onChanged: (v) {
        if (v == null) return;
        final i = list.indexWhere((e) => e.seg.index == v);
        if (i >= 0) _jumpTo(i);
      },
    );
  }

  Widget _resizeHandle(ColorScheme scheme) {
    return MouseRegion(
      cursor: SystemMouseCursors.resizeUpDown,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onVerticalDragUpdate: (d) {
          // 上限**跟着窗口高度走**（不是写死的 640）：想拉多高就多高，只给上方任务区留一点。
          final maxH = (MediaQuery.of(context).size.height - 120).clamp(320.0, 4000.0);
          setState(() => _height = (_height + d.delta.dy).clamp(180.0, maxH));
        },
        child: Container(
          height: 10,
          alignment: Alignment.center,
          color: scheme.surfaceContainerHighest,
          child: Container(width: 44, height: 3, decoration: BoxDecoration(color: scheme.outlineVariant, borderRadius: BorderRadius.circular(2))),
        ),
      ),
    );
  }
}

// 「打包下载」条已拆到独立文件 packaging_bar.dart（单文件行数铁律）。
