import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';

/// 连续生成面板：流程设置（可折叠）+ 启动/续跑/停止 + 进度卡 + 运行日志。
class RunPanel extends StatefulWidget {
  const RunPanel({
    super.key,
    required this.state,
    required this.onError,
    required this.onNotice,
  });
  final AppState state;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<RunPanel> createState() => _RunPanelState();
}

class _RunPanelState extends State<RunPanel> {
  // 可续跑状态：失败冻结 / 中断（服务重启）/ 取消——已完成阶段会被后端幂等复用，不重头烧算力
  static const _resumableStatus = {'failed', 'interrupted', 'cancelled'};
  bool _optionsExpanded = false;
  bool _useLastFrame = true;
  bool _fullAuto = true;
  bool _useRefVideo = false;
  String _pipeline = 'minimal';
  File? _actionRefFile; // 动作迁移：原始参考视频
  int _startIndex = 0;
  bool _starting = false;
  Timer? _clock;
  Timer? _agentPoll;

  // 角色表（可选）：每行「角色名｜性别｜年龄｜外貌」，随任务提交给 A2 强制注册
  final TextEditingController _castInput = TextEditingController();

  // 总控对话（嵌入日志区，不再单独弹窗）
  final TextEditingController _agentInput = TextEditingController();
  bool _agentSending = false;
  String? _agentError;
  final List<String> _attached = []; // 附给总控的参考图 url（最多 4 张）
  final List<String> _extraUrls = []; // 通过 + 号上传的本地附图 url（发送后清除）
  bool _uploading = false;

  final ScrollController _logScroll = ScrollController();
  int _lastEventCount = 0;

  AppState get s => widget.state;

  bool get _agentEnabled =>
      s.agentConfigured || ((s.settings?['agent'] as Map?)?['enabled'] == true);

  Future<void> _sendAgent() async {
    final text = _agentInput.text.trim();
    if (text.isEmpty || s.jobId == null || _agentSending) return;
    final attached = List<String>.from(_attached);
    setState(() {
      _agentSending = true;
      _agentError = null;
      s.agentPending.add(text);
      s.resetAgentStream();
    });
    _agentInput.clear();
    try {
      await s.api.agentChat(s.jobId!, {'text': text, 'images': attached});
      _attached.clear(); // 发送成功后清空附图
      _extraUrls.clear();
    } catch (e) {
      if (mounted) setState(() => _agentError = '$e');
    } finally {
      s.agentPending.remove(text);
      s.resetAgentStream();
      await s.refreshAgentState();
      if (mounted) setState(() => _agentSending = false);
    }
  }

  void _toggleAttach(String url) {
    setState(() {
      if (_attached.contains(url)) {
        _attached.remove(url);
        _extraUrls.remove(url); // 本地上传的取消选择即移除
      } else if (_attached.length < 4) {
        _attached.add(url);
      }
    });
  }

  /// + 号：选本地图片上传到参考图库，并自动附给总控（最多 4 张）
  Future<void> _pickAndAttach() async {
    if (_uploading || _attached.length >= 4) return;
    final result = await FilePicker.platform.pickFiles(type: FileType.image);
    final path = result?.files.single.path;
    if (path == null) return;
    setState(() => _uploading = true);
    try {
      final image = await s.api.uploadImage(File(path), '总控附图', 'other') as Map;
      final url = image['url'] as String?;
      if (url != null) {
        setState(() {
          _extraUrls.add(url);
          if (!_attached.contains(url) && _attached.length < 4) _attached.add(url);
        });
        await s.refreshImages();
      }
    } catch (e) {
      setState(() => _agentError = '上传失败：$e');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _compressAgent() async {
    if (s.jobId == null || _agentSending) return;
    try {
      await s.api.compressAgentContext(s.jobId!);
      await s.refreshAgentState();
    } catch (e) {
      setState(() => _agentError = '$e');
    }
  }

  /// 运行日志 × 总控对话混排时间线（对应「总控Agent与日志合并」定稿：
  /// 日志事件流＋总控对话/指令/求助/反馈混入同一时间线，浮动窗口与本面板双宿主共享状态）
  List<Map<String, dynamic>> _logTimeline(List<Map<String, dynamic>> events) {
    final merged = <Map<String, dynamic>>[
      for (final e in events) {'kind': 'log', 'at': e['at'], 'data': e},
    ];
    final agent = s.agentState;
    if (agent != null) {
      for (final d in (agent['dialogue'] as List?) ?? const []) {
        final m = (d as Map)['role'] == 'user' ? '你' : '总导演';
        merged.add({
          'kind': 'chat',
          'at': d['at'],
          'data': {
            'label': m,
            'text': d['content'],
            'reasoning': d['reasoning'] ?? '',
            'images': (d['images'] as List?) ?? const [],
          }
        });
      }
      // 上下文摘要：对话超过保留轮数后，更早的几轮会被压进摘要、原文不再出现在 dialogue 里。
      // 不显示摘要的话，用户会以为"之前聊的内容凭空消失了"（用户 2026-09-10 报障）。
      final summaryText = agent['summary'];
      if (summaryText is String && summaryText.trim().isNotEmpty) {
        merged.add({
          'kind': 'note',
          'at': agent['summaryUpdatedAt'],
          'data': {'text': '上下文摘要（更早的对话已压缩进这里）· ${summaryText.trim()}'},
        });
      }
      for (final d in (agent['directives'] as List?) ?? const []) {
        merged.add({
          'kind': 'directive',
          'at': (d as Map)['at'],
          'data': {'text': '${d['scope'] == 'segment' ? '[第 ${(d['segmentIndex'] as num? ?? 0).toInt() + 1} 段] ' : '[全局] '}${d['text']}${d['active'] == true ? '' : '（已停用）'}'},
        });
      }
      for (final c in (agent['consultations'] as List?) ?? const []) {
        merged.add({
          'kind': 'consult',
          'at': (c as Map)['at'],
          'data': {'text': '求助 · ${c['kind'] ?? ''} → ${(c['decision'] as Map?)?['action'] ?? c['decision'] ?? '—'}'},
        });
      }
      for (final n in (agent['systemNotes'] as List?) ?? const []) {
        merged.add({'kind': 'note', 'at': (n as Map)['at'], 'data': {'text': '反馈 · ${n['text'] ?? n['note'] ?? ''}'}});
      }
    }
    for (final p in s.agentPending) {
      merged.add({'kind': 'chat', 'at': DateTime.now().toIso8601String(), 'data': {'label': '你', 'text': p, 'reasoning': ''}});
    }
    if (s.agentStreamContent != null || s.agentStreamReasoning != null) {
      merged.add({
        'kind': 'stream',
        'at': DateTime.now().toIso8601String(),
        'data': {'text': s.agentStreamContent ?? '', 'reasoning': s.agentStreamReasoning ?? ''},
      });
    }
    merged.sort((a, b) {
      final ta = DateTime.tryParse('${a['at'] ?? ''}')?.millisecondsSinceEpoch ?? 0;
      final tb = DateTime.tryParse('${b['at'] ?? ''}')?.millisecondsSinceEpoch ?? 0;
      return ta.compareTo(tb);
    });
    return merged;
  }

  @override
  void initState() {
    super.initState();
    // 恢复上次选择的流程/开关（与 React 版 localStorage 对齐）
    WidgetsBinding.instance.addPostFrameCallback((_) => _restoreOptions());
    // 秒级共享时钟：只刷新日志时间戳文本（对应 React 版共享时钟方案）
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
    // 打开即拉一次总控状态，之后 5s 轮询（对话嵌入日志区，常驻刷新）
    s.refreshAgentState();
    _agentPoll = Timer.periodic(const Duration(seconds: 5), (_) => s.refreshAgentState());
    s.agentLogExpanded.addListener(_onExpandChanged);
  }

  void _onExpandChanged() {
    if (mounted) setState(() {});
  }

  Future<void> _restoreOptions() async {
    final p = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() {
      _pipeline = p.getString('workbench-pipeline') ?? 'minimal';
      _fullAuto = p.getString('workbench-full-auto') != '0';
      _useRefVideo = p.getString('workbench-ref-video') == '1';
      _optionsExpanded = p.getString('run-panel-options-expanded') == '1';
      // 角色表恢复（随任务提交给 A2，是角色注册/出图的权威名单，绝不能丢）
      final cast = p.getString('workbench-cast-text') ?? '';
      if (cast.isNotEmpty && _castInput.text.isEmpty) _castInput.text = cast;
    });
  }

  void _persist(String key, String value) {
    SharedPreferences.getInstance().then((p) => p.setString(key, value));
  }

  @override
  void dispose() {
    _clock?.cancel();
    _agentPoll?.cancel();
    s.agentLogExpanded.removeListener(_onExpandChanged);
    _agentInput.dispose();
    _logScroll.dispose();
    super.dispose();
  }

  Future<void> _startAll({bool single = false}) async {
    if (_starting) return;
    setState(() => _starting = true);
    try {
      final result = await s.api.createJob({
        'story': s.story,
        'notes': s.notes,
        if (s.segments.isNotEmpty) 'segments': s.segments,
        'engine': s.engine,
        'defaultDuration': s.duration,
        'useLastFrame': _useLastFrame,
        'startIndex': _startIndex,
        'images': s.images,
        'pipeline': _pipeline,
        'useRefVideo': _useRefVideo,
        'fullAuto': _fullAuto,
        'singleSegment': single,
        // 角色表：原文交给后端，由 A2 阶段开头的「演员统筹」用模型读成结构化 cast，
        // 再强制注册这些角色（外貌/服装/身高以此为准、声线为最高优先级来源）
        'castText': _castInput.text,
        // 风格总纲：用户显式指定的全片视觉/世界观指导，作为 A0 的最高优先级依据
        'styleGuide': s.styleGuide,
      });
      final id = (result as Map)['id'] as String;
      final nextJob = await s.api.getJob(id) as Map<String, dynamic>;
      s.applyJob(nextJob);
      s.subscribeToJob();
      s.emit();
      widget.onNotice('任务已启动');
    } catch (e) {
      widget.onError('启动失败：$e');
    } finally {
      if (mounted) setState(() => _starting = false);
    }
  }

  Future<void> _startActionMigrate() async {
    if (_starting || _actionRefFile == null) return;
    setState(() => _starting = true);
    try {
      final imageIds = s.images
          .map((i) => (i as Map)['id'])
          .whereType<String>()
          .toList();
      final result = await s.api.startActionMigrate(
        imageIds: imageIds,
        actionVideo: _actionRefFile!,
        defaultDuration: s.duration,
        engine: s.engine,
      );
      final id = (result as Map)['id'] as String;
      final nextJob = await s.api.getJob(id) as Map<String, dynamic>;
      s.applyJob(nextJob);
      s.subscribeToJob();
      s.emit();
      widget.onNotice('动作迁移任务已启动');
    } catch (e) {
      widget.onError('启动失败：$e');
    } finally {
      if (mounted) setState(() => _starting = false);
    }
  }

  Future<void> _cancel() async {
    if (s.jobId == null) return;
    try {
      await s.api.cancelJob(s.jobId!);
      await s.refreshJob();
    } catch (e) {
      widget.onError('停止失败：$e');
    }
  }

  // 失败/中断/取消后从断点续跑：清掉后端失败冻结标记，已完成阶段不重跑
  Future<void> _resume() async {
    if (s.jobId == null) return;
    try {
      await s.api.resumeJob(s.jobId!);
      await s.refreshJob();
    } catch (e) {
      widget.onError('继续任务失败：$e');
    }
  }

  IconData _eventIcon(String type) {
    switch (type) {
      case 'error':
      case 'warning':
        return Icons.error_outline;
      case 'segment_completed':
      case 'status':
      case 'asset_generated':
      case 'expanded':
        return Icons.check_circle_outline;
      case 'comfy_started':
      case 'segment_started':
        return Icons.play_circle_outline;
      case 'comfy_progress':
      case 'segmenting_progress':
      case 'expanding_progress':
      case 'tail_checking':
      case 'process_checking':
        return Icons.hourglass_empty;
      default:
        return Icons.layers_outlined;
    }
  }

  String _relTime(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return '';
    final secs = DateTime.now().difference(dt).inSeconds;
    if (secs < 0) return '刚刚';
    if (secs < 60) return '$secs 秒前';
    if (secs < 3600) return '${(secs / 60).round()} 分钟前';
    final local = dt.toLocal();
    return '${local.hour.toString().padLeft(2, '0')}:${local.minute.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final job = s.job;
    final running = s.generating;
    final total = ((job?['segments'] as List?)?.length ?? s.segments.length) ;
    final done = ((job?['results'] as List?)?.length ?? 0);
    final progress = (job?['progress']?['current'] as num?)?.toInt() ?? done;
    final events = ((job?['events'] as List?) ?? const []).cast<Map<String, dynamic>>();
    if (events.length != _lastEventCount && _logScroll.hasClients) {
      _lastEventCount = events.length;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_logScroll.hasClients) _logScroll.jumpTo(_logScroll.position.maxScrollExtent);
      });
    }

    return PanelShell(
      title: '连续生成',
      icon: Icons.movie_outlined,
      headExtra: Align(
        alignment: Alignment.centerLeft,
        child: ChipTag(
          text: (job?['status'] as String?) ?? '待命',
          color: running ? t.teal : t.muted,
          bg: running ? t.tealSoft : t.surface3,
        ),
      ),
      child: Column(
        children: [
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
            // 引擎切换
            Row(
              children: [
                _EngineBtn(label: '真实工作流', active: s.engine == 'comfy', disabled: running, onTap: () => s.setEngine('comfy')),
                const SizedBox(width: 6),
                _EngineBtn(label: '演示模式', active: s.engine == 'demo', disabled: running, onTap: () => s.setEngine('demo')),
              ],
            ),
            const SizedBox(height: 8),
            // 角色表（可选）：小说模式也能手动钉死角色，避免骨架漏掉配角、或把"苏醒"这类
            // 节拍标题误当人名。填了的角色 A2 会强制注册，外貌以此为准。
            Text('角色表（可选 · 每行一个：角色名｜性别｜年龄｜身高｜外貌｜声线）',
                style: Txt.tiny.copyWith(color: t.muted)),
            const SizedBox(height: 2),
            Text('只闻其声的角色（如「神秘声音」）只写「角色名｜性别｜声线」即可，系统会按无实体角色处理：注册但不生成参考图。',
                style: Txt.tiny.copyWith(color: t.muted)),
            const SizedBox(height: 3),
            TextField(
              controller: _castInput,
              enabled: !running,
              maxLines: 4,
              minLines: 2,
              style: Txt.small.copyWith(color: t.ink),
              onChanged: (v) => _persist('workbench-cast-text', v),
              decoration: InputDecoration(
                hintText: '宗馨薇｜女｜22｜白发少女，左腿是深灰金属义体\n磨刀男人｜男｜中年｜油污围裙，络腮胡',
                hintStyle: Txt.tiny.copyWith(color: t.muted),
                isDense: true,
                filled: true,
                fillColor: t.surface3,
                contentPadding: const EdgeInsets.all(8),
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(6),
                  borderSide: BorderSide(color: t.line),
                ),
              ),
            ),
            const SizedBox(height: 8),
            // 生成流程设置（可折叠）
            InkWell(
              onTap: () => setState(() => _optionsExpanded = !_optionsExpanded),
              borderRadius: BorderRadius.circular(6),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Row(
                  children: [
                    Icon(Icons.layers_outlined, size: 14, color: t.muted),
                    const SizedBox(width: 6),
                    Text('生成流程设置', style: Txt.small.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
                    const Spacer(),
                    Icon(_optionsExpanded ? Icons.expand_less : Icons.expand_more, size: 15, color: t.muted),
                  ],
                ),
              ),
            ),
            if (_optionsExpanded)
              Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: t.surface2,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: t.line),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    // 生成流程选择（极简/标准/动作迁移）
                    Text('生成流程', style: Txt.tiny.copyWith(color: t.muted)),
                    const SizedBox(height: 3),
                    DropdownButton<String>(
                      value: _pipeline,
                      isExpanded: true,
                      style: Txt.small.copyWith(color: t.ink),
                      dropdownColor: t.surface,
                      items: const [
                        DropdownMenuItem(value: 'minimal', child: Text('极简流程（推荐）')),
                        DropdownMenuItem(value: 'standard', child: Text('标准流程（含高级检查）')),
                        DropdownMenuItem(value: 'actionMigrate', child: Text('动作迁移（参考原始视频）')),
                      ],
                      onChanged: running
                          ? null
                          : (v) {
                              setState(() => _pipeline = v ?? 'minimal');
                              _persist('workbench-pipeline', _pipeline);
                            },
                    ),
                    const SizedBox(height: 6),
                    _checkRow('保存并回传尾帧（连续性参考）', _useLastFrame, (v) => setState(() => _useLastFrame = v), running),
                    _checkRow(_pipeline == 'standard' ? '全自动模式（无限制重试/自动抽卡/回溯）' : '全自动模式（自动重试，不回溯）', _fullAuto, (v) {
                      setState(() => _fullAuto = v);
                      _persist('workbench-full-auto', v ? '1' : '0');
                    }, running),
                    _checkRow('无缝接续（MotionContext 运动上下文）', _useRefVideo, (v) {
                      setState(() => _useRefVideo = v);
                      _persist('workbench-ref-video', v ? '1' : '0');
                    }, running),
                    if (_pipeline == 'actionMigrate') ...[
                      const SizedBox(height: 6),
                      Text('🎬 原始参考视频', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
                      Text('系统自动按各段时长切割，每段注入运镜/动作参考 + 原始音轨',
                          style: Txt.tiny.copyWith(color: t.muted)),
                      const SizedBox(height: 4),
                      InkWell(
                        onTap: running
                            ? null
                            : () async {
                                final result = await FilePicker.platform.pickFiles(type: FileType.video);
                                final path = result?.files.single.path;
                                if (path != null) setState(() => _actionRefFile = File(path));
                              },
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                          decoration: BoxDecoration(
                            color: t.surface3,
                            borderRadius: BorderRadius.circular(6),
                            border: Border.all(color: t.line),
                          ),
                          child: Row(
                            children: [
                              Icon(Icons.movie_filter_outlined, size: 15, color: t.tealDark),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  _actionRefFile == null
                                      ? '点击选择原始参考视频…'
                                      : '${_actionRefFile!.path.split(Platform.pathSeparator).last}（${(_actionRefFile!.lengthSync() / 1024 / 1024).toStringAsFixed(1)}MB）',
                                  style: Txt.tiny.copyWith(color: _actionRefFile == null ? t.muted : t.ink),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                    const SizedBox(height: 6),
                    Text('起始段', style: Txt.tiny.copyWith(color: t.muted)),
                    const SizedBox(height: 3),
                    DropdownButton<int>(
                      value: _startIndex.clamp(0, s.segments.isEmpty ? 0 : s.segments.length - 1),
                      isExpanded: true,
                      style: Txt.small.copyWith(color: t.ink),
                      dropdownColor: t.surface,
                      items: [
                        if (s.segments.isEmpty)
                          const DropdownMenuItem(value: 0, child: Text('从第 1 段（自动分段）'))
                        else
                          for (var i = 0; i < s.segments.length; i++)
                            DropdownMenuItem(
                              value: i,
                              child: Text('第 ${i + 1} 段：${(s.segments[i] as Map)['title'] ?? '片段 ${i + 1}'}',
                                  overflow: TextOverflow.ellipsis),
                            ),
                      ],
                      onChanged: running ? null : (v) => setState(() => _startIndex = v ?? 0),
                    ),
                  ],
                ),
              ),
            // 启动按钮
            if (_pipeline == 'actionMigrate')
              FilledButton.icon(
                onPressed: (s.isOperator && !running && !_starting && _actionRefFile != null) ? _startActionMigrate : null,
                icon: Icon(_starting ? Icons.hourglass_top : Icons.play_arrow, size: 16),
                label: Text(_starting ? '启动中…' : '🎬 动作迁移生成（自动切段）'),
                style: FilledButton.styleFrom(
                  backgroundColor: t.teal,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size.fromHeight(36),
                ),
              )
            else ...[
              FilledButton.icon(
                onPressed: (s.isOperator && !running && !_starting && s.story.trim().isNotEmpty) ? () => _startAll() : null,
                icon: Icon(_starting ? Icons.hourglass_top : Icons.play_arrow, size: 16),
                label: Text(_starting ? '启动中…' : '分段并连续生成'),
                style: FilledButton.styleFrom(
                  backgroundColor: t.teal,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size.fromHeight(36),
                ),
              ),
              const SizedBox(height: 6),
              OutlinedButton.icon(
                onPressed: (s.isOperator && !running && s.segments.isNotEmpty) ? () => _startAll(single: true) : null,
                icon: const Icon(Icons.refresh, size: 14),
                label: const Text('从选中段续跑'),
                style: OutlinedButton.styleFrom(
                  foregroundColor: t.tealDark,
                  side: BorderSide(color: t.lineStrong),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size.fromHeight(32),
                ),
              ),
            ],
            if (running) ...[
              const SizedBox(height: 6),
              OutlinedButton.icon(
                onPressed: _cancel,
                icon: const Icon(Icons.stop_circle_outlined, size: 15),
                label: const Text('停止任务'),
                style: OutlinedButton.styleFrom(
                  foregroundColor: t.red,
                  side: BorderSide(color: t.red.withValues(alpha: 0.5)),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size.fromHeight(32),
                ),
              ),
            ],
            // 失败冻结/中断/取消后：从断点续跑（已完成的分段、注册表、素材全部复用，不重头烧算力）
            if (!running && s.jobId != null && _resumableStatus.contains((job?['status'] as String?) ?? '')) ...[
              const SizedBox(height: 6),
              OutlinedButton.icon(
                onPressed: s.isOperator ? _resume : null,
                icon: const Icon(Icons.play_circle_outline, size: 15),
                label: Text(
                  ((job?['status'] as String?) ?? '') == 'failed' ? '任务已失败冻结 · 排查后点此续跑' : '继续任务（从断点）',
                ),
                style: OutlinedButton.styleFrom(
                  foregroundColor: t.tealDark,
                  side: BorderSide(color: t.lineStrong),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size.fromHeight(32),
                ),
              ),
            ],
            // 进度卡
            if (job != null) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: t.surface2,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: t.line),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text('进度 ${progress.clamp(0, total)} / $total', style: Txt.small.copyWith(color: t.ink)),
                        Text('${total == 0 ? 0 : (progress / total * 100).round()}%', style: Txt.small.copyWith(color: t.tealDark)),
                      ],
                    ),
                    const SizedBox(height: 6),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(4),
                      child: LinearProgressIndicator(
                        value: total == 0 ? 0 : (progress / total).clamp(0.0, 1.0),
                        minHeight: 6,
                        backgroundColor: t.line,
                        color: t.teal,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      (job['progress']?['detail'] as String?) ??
                          (job['currentSegmentIndex'] != null ? '当前：第 ${(job['currentSegmentIndex'] as num) + 1} 段' : '准备中'),
                      style: Txt.tiny.copyWith(color: t.muted),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
                ],
              ),
            ),
          ),
          // 运行日志 × 总控（常驻可调高度：拖顶部分隔线改变整块高度，对话直接嵌在这里）
          LayoutBuilder(builder: (context, box) {
            final maxLog = (box.maxHeight - 140).clamp(160.0, 640.0);
            return ValueListenableBuilder<double>(
              valueListenable: s.logHeight,
              builder: (context, logHRaw, _) {
                final logH = logHRaw.clamp(160.0, maxLog);
                return Column(
              children: [
                // 拖拽把手：展开时才可上下调节日志×总控区高度（折叠时不留空白）
                if (s.agentLogExpanded.value)
                  MouseRegion(
                    cursor: SystemMouseCursors.resizeRow,
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onVerticalDragUpdate: (d) =>
                          s.logHeight.value = (s.logHeight.value - d.delta.dy).clamp(160.0, 640.0),
                      child: Container(
                        height: 10,
                        alignment: Alignment.center,
                        color: t.surface,
                        child: Container(
                          height: 3,
                          margin: const EdgeInsets.symmetric(horizontal: 12),
                          decoration: BoxDecoration(color: t.lineStrong, borderRadius: BorderRadius.circular(2)),
                        ),
                      ),
                    ),
                  ),
                Container(
                  height: s.agentLogExpanded.value ? logH : null,
                  padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
                  child: Column(
                    children: [
                      InkWell(
                        onTap: () => s.agentLogExpanded.value = !s.agentLogExpanded.value,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          child: Row(
                            children: [
                              Icon(Icons.schedule, size: 14, color: t.muted),
                              const SizedBox(width: 6),
                              Text('运行日志 × 总控（${events.length}）',
                                  style: Txt.small.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
                              const Spacer(),
                              if (_agentEnabled && s.jobId != null)
                                Builder(builder: (context) {
                                  final stats = s.agentState?['contextStats'] as Map?;
                                  if (stats == null) return const SizedBox.shrink();
                                  final total = (stats['totalChars'] as num? ?? 0).toInt();
                                  final maxC = (stats['maxContextChars'] as num? ?? 12000).toInt();
                                  final pct = maxC <= 0 ? 0.0 : (total / maxC).clamp(0.0, 1.0);
                                  final barColor = pct >= 1 ? t.red : (pct >= 0.75 ? t.amber : t.teal);
                                  String k(int n) => n >= 1000 ? '${(n / 1000).toStringAsFixed(1)}K' : '$n';
                                  return Tooltip(
                                    message: '原文 ${stats['dialogueRounds'] ?? 0} 轮 · 摘要 ${k((stats['summaryChars'] as num? ?? 0).toInt())} 字 · '
                                        '${k(total)}/${k(maxC)} 字（含图 ${k(((stats['imageChars'] as num? ?? 0) + (stats['consultChars'] as num? ?? 0)).toInt())}）',
                                    child: Container(
                                      margin: const EdgeInsets.only(right: 8),
                                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                                      decoration: BoxDecoration(
                                        color: t.surface3,
                                        borderRadius: BorderRadius.circular(999),
                                        border: Border.all(color: barColor.withValues(alpha: 0.5)),
                                      ),
                                      child: Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          Text('${k(total)}/${k(maxC)}',
                                              style: Txt.tiny.copyWith(color: barColor, fontWeight: FontWeight.w700)),
                                          const SizedBox(width: 5),
                                          SizedBox(
                                            width: 40,
                                            height: 4,
                                            child: ClipRRect(
                                              borderRadius: BorderRadius.circular(2),
                                              child: LinearProgressIndicator(
                                                  value: pct, minHeight: 4, backgroundColor: t.line, color: barColor),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  );
                                }),
                              if (_agentEnabled && s.jobId != null)
                                InkWell(
                                  onTap: () async {
                                    final stats = s.agentState?['contextStats'] as Map?;
                                    if (stats?['compressible'] == true) await _compressAgent();
                                  },
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(horizontal: 6),
                                    child: Text('压缩上下文',
                                        style: Txt.tiny.copyWith(color: t.tealDark, fontWeight: FontWeight.w600)),
                                  ),
                                ),
                              Icon(s.agentLogExpanded.value ? Icons.expand_less : Icons.expand_more,
                                  size: 15, color: t.muted),
                            ],
                          ),
                        ),
                      ),
                      if (s.agentLogExpanded.value) ...[
                        Expanded(
                          child: Container(
                            padding: const EdgeInsets.all(8),
                            decoration: BoxDecoration(
                              color: t.surface2,
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(color: t.line),
                            ),
                            child: Builder(builder: (context) {
                              final timeline = _logTimeline(events);
                              return ListView.builder(
                                controller: _logScroll,
                                itemCount: timeline.length,
                                itemBuilder: (context, i) {
                                  final item = timeline[i];
                                  final kind = item['kind'] as String;
                                  final data = item['data'] as Map;
                                  if (kind == 'log') {
                                    final type = data['type'] as String? ?? '';
                                    final color = type == 'error'
                                        ? t.red
                                        : type == 'warning'
                                            ? t.amber
                                            : t.ink;
                                    return Padding(
                                      padding: const EdgeInsets.only(bottom: 4),
                                      child: Row(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          Icon(_eventIcon(type), size: 13, color: color.withValues(alpha: 0.8)),
                                          const SizedBox(width: 6),
                                          Expanded(
                                              child: Text(data['message'] as String? ?? '',
                                                  style: Txt.tiny.copyWith(color: color))),
                                          const SizedBox(width: 6),
                                          Text(_relTime(data['at'] as String? ?? ''),
                                              style: Txt.tiny.copyWith(color: t.muted)),
                                        ],
                                      ),
                                    );
                                  }
                                  // 总控类条目：彩色标签 + 文本
                                  final (tag, color) = switch (kind) {
                                    'chat' => (data['label'] == '你' ? '我' : '导演',
                                        data['label'] == '你' ? t.tealDark : const Color(0xFF6366F1)),
                                    'stream' => ('导演', const Color(0xFF6366F1)),
                                    'directive' => ('指令', t.teal),
                                    'consult' => ('求助', t.amber),
                                    _ => ('反馈', t.red),
                                  };
                                  final text = kind == 'chat' || kind == 'stream'
                                      ? '${data['label'] ?? '导演'}：${data['text']}'
                                      : '${data['text']}';
                                  final reasoning = '${data['reasoning'] ?? ''}';
                                  return Padding(
                                    padding: const EdgeInsets.only(bottom: 4),
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Row(
                                          crossAxisAlignment: CrossAxisAlignment.start,
                                          children: [
                                            Container(
                                              margin: const EdgeInsets.only(right: 6, top: 1),
                                              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                              decoration: BoxDecoration(
                                                  color: color, borderRadius: BorderRadius.circular(4)),
                                              child: Text(tag,
                                                  style: Txt.tiny.copyWith(
                                                      color: Colors.white, fontWeight: FontWeight.w700)),
                                            ),
                                            Expanded(
                                              child: Text(
                                                text,
                                                style: Txt.tiny.copyWith(
                                                    color: kind == 'stream' ? t.tealDark : t.ink),
                                                maxLines: 6,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ),
                                            const SizedBox(width: 6),
                                            Text(_relTime('${item['at']}'),
                                                style: Txt.tiny.copyWith(color: t.muted)),
                                          ],
                                        ),
                                        if (reasoning.isNotEmpty)
                                          Padding(
                                            padding: const EdgeInsets.only(left: 34, top: 2),
                                            child: Text('思考：$reasoning',
                                                style: Txt.tiny.copyWith(
                                                    color: t.muted, fontStyle: FontStyle.italic),
                                                maxLines: 3,
                                                overflow: TextOverflow.ellipsis),
                                          ),
                                        if ((data['images'] as List?)?.isNotEmpty == true)
                                          Padding(
                                            padding: const EdgeInsets.only(left: 34, top: 3),
                                            child: Wrap(
                                              spacing: 4,
                                              runSpacing: 4,
                                              children: [
                                                for (final img in (data['images'] as List))
                                                  ClipRRect(
                                                    borderRadius: BorderRadius.circular(4),
                                                    child: Image.network(
                                                      s.api.mediaUrl(img.toString()),
                                                      width: 40,
                                                      height: 40,
                                                      fit: BoxFit.cover,
                                                      errorBuilder: (_, _, _) => Container(
                                                        width: 40,
                                                        height: 40,
                                                        color: t.surface3,
                                                        child: Icon(Icons.broken_image_outlined,
                                                            size: 16, color: t.muted),
                                                      ),
                                                    ),
                                                  ),
                                              ],
                                            ),
                                          ),
                                      ],
                                    ),
                                  );
                                },
                              );
                            }),
                          ),
                        ),
                        // 对话输入（嵌入，不再单独弹窗）
                        if (_agentError != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: Align(
                              alignment: Alignment.centerLeft,
                              child: Text(_agentError!, style: Txt.tiny.copyWith(color: t.red)),
                            ),
                          ),
                        // 附参考图（最多 4 张：本任务参考图 + 通过 + 号上传的本地图）
                        if (_agentEnabled &&
                            (((s.job?['images'] as List?)?.isNotEmpty ?? false) ||
                                _extraUrls.isNotEmpty))
                          Padding(
                            padding: const EdgeInsets.only(top: 4, bottom: 2),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text('附参考图（可选，最多 4 张，可拖动横向浏览）：',
                                    style: Txt.tiny.copyWith(color: t.muted)),
                                const SizedBox(height: 3),
                                SizedBox(
                                  height: 44,
                                  child: ListView(
                                    scrollDirection: Axis.horizontal,
                                    children: [
                                      for (final url in {...?((s.job?['images'] as List?)
                                              ?.map((i) => (i as Map)['url'] as String?)
                                              .whereType<String>()),
                                          ..._extraUrls})
                                        Padding(
                                          padding: const EdgeInsets.only(right: 6),
                                          child: GestureDetector(
                                            onTap: () => _toggleAttach(url),
                                            child: Container(
                                              decoration: BoxDecoration(
                                                borderRadius: BorderRadius.circular(6),
                                                border: Border.all(
                                                  color: _attached.contains(url) ? t.teal : t.line,
                                                  width: _attached.contains(url) ? 2 : 1,
                                                ),
                                              ),
                                              clipBehavior: Clip.antiAlias,
                                              child: Stack(
                                                children: [
                                                  Image.network(
                                                    s.api.mediaUrl(url),
                                                    width: 40,
                                                    height: 40,
                                                    fit: BoxFit.cover,
                                                    errorBuilder: (_, _, _) => Container(
                                                        width: 40, height: 40, color: t.surface3),
                                                  ),
                                                  if (_attached.contains(url))
                                                    Positioned(
                                                      right: 1,
                                                      top: 1,
                                                      child: CircleAvatar(
                                                          radius: 7,
                                                          backgroundColor: t.teal,
                                                          child: Icon(Icons.check,
                                                              size: 11, color: Colors.white)),
                                                    ),
                                                ],
                                              ),
                                            ),
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        Padding(
                          padding: const EdgeInsets.only(top: 6),
                          child: Row(
                            children: [
                              IconButton(
                                tooltip: _agentEnabled
                                    ? (_attached.length >= 4 ? '附图已满 4 张' : '上传本地图片附给总控')
                                    : '总控未启用，无法附图',
                                onPressed: (_agentEnabled && !_uploading && _attached.length < 4)
                                    ? _pickAndAttach
                                    : null,
                                icon: Icon(
                                  _uploading ? Icons.hourglass_top : Icons.add_circle_outline,
                                  size: 20,
                                ),
                                color: t.tealDark,
                                visualDensity: VisualDensity.compact,
                                constraints: const BoxConstraints(minWidth: 34, minHeight: 34),
                              ),
                              Expanded(
                                child: TextField(
                                  controller: _agentInput,
                                  style: Txt.small.copyWith(color: t.ink),
                                  decoration: InputDecoration(
                                    hintText: _agentEnabled
                                        ? '给总导演下指令…'
                                        : '总控未启用：运行设置 → 总控Agent 里开启并配置云端模型',
                                    hintStyle: Txt.tiny.copyWith(color: t.muted),
                                    isDense: true,
                                    filled: true,
                                    fillColor: t.surface2,
                                    contentPadding:
                                        const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
                                    border: OutlineInputBorder(
                                      borderRadius: BorderRadius.circular(8),
                                      borderSide: BorderSide(color: t.line),
                                    ),
                                    enabledBorder: OutlineInputBorder(
                                      borderRadius: BorderRadius.circular(8),
                                      borderSide: BorderSide(color: t.line),
                                    ),
                                  ),
                                  enabled: _agentEnabled,
                                  onSubmitted: (_) => _sendAgent(),
                                ),
                              ),
                              const SizedBox(width: 6),
                              SizedBox(
                                height: 36,
                                child: FilledButton(
                                  onPressed: (_agentEnabled && !_agentSending) ? _sendAgent : null,
                                  style: FilledButton.styleFrom(
                                    backgroundColor: t.teal,
                                    padding: const EdgeInsets.symmetric(horizontal: 14),
                                  ),
                                  child: Text(_agentSending ? '…' : '发送', style: Txt.small),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
                );
              },
            );
          }),
        ],
      ),
    );
  }

  Widget _checkRow(String label, bool value, void Function(bool) onChanged, bool disabled) {
    final t = Tokens.of(context);
    return InkWell(
      onTap: disabled ? null : () => onChanged(!value),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(
          children: [
            Icon(value ? Icons.check_box : Icons.check_box_outline_blank, size: 15, color: value ? t.teal : t.muted),
            const SizedBox(width: 6),
            Expanded(child: Text(label, style: Txt.tiny.copyWith(color: t.ink))),
          ],
        ),
      ),
    );
  }
}

class _EngineBtn extends StatelessWidget {
  const _EngineBtn({required this.label, required this.active, required this.disabled, required this.onTap});
  final String label;
  final bool active;
  final bool disabled;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Expanded(
      child: InkWell(
        onTap: disabled ? null : onTap,
        borderRadius: BorderRadius.circular(7),
        child: Container(
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: active ? t.teal : t.surface2,
            borderRadius: BorderRadius.circular(7),
            border: Border.all(color: active ? t.teal : t.lineStrong),
          ),
          child: Text(label, style: Txt.small.copyWith(color: active ? Colors.white : t.muted)),
        ),
      ),
    );
  }
}
