import 'state.dart';

/// 分段操作服务：复刻 React 版 App.jsx 中分段卡的全部动作
/// （reindex / persist / 新增机位 / 免检 / 拆分 / 延长 / 抽卡 /
/// 时长检测 / 导演细化 / 逻辑检测 / 一键自检 / 校验台词 / 从此段生成）。
class SegmentsService {
  SegmentsService(this.s);
  final AppState s;

  bool _logicAborted = false;
  bool _expandAborted = false;

  void stopLogicCheck() => _logicAborted = true;
  void stopExpand() => _expandAborted = true;

  // ---------- 纯数据工具 ----------

  static String formatTime(num seconds) {
    final total = seconds.clamp(0, 1 << 31).round();
    final m = total ~/ 60;
    final r = total % 60;
    return '${m.toString().padLeft(2, '0')}:${r.toString().padLeft(2, '0')}';
  }

  static int timeToSeconds(String? value) {
    final m = RegExp(r'^(\d{1,2}):(\d{2})$').firstMatch((value ?? '').trim());
    return m == null ? 0 : int.parse(m.group(1)!) * 60 + int.parse(m.group(2)!);
  }

  /// 按顺序重排 order/startTime/endTime（对应 reindexSegments）
  List<dynamic> reindex(List<dynamic> segments) {
    var cursor = 0;
    return [
      for (var i = 0; i < segments.length; i++)
        () {
          final seg = Map<String, dynamic>.from(segments[i] as Map);
          final dur = ((seg['durationSeconds'] as num?)?.toInt() ?? 10).clamp(1, 1 << 31);
          final start = formatTime(cursor);
          cursor += dur;
          seg['order'] = i + 1;
          seg['startTime'] = start;
          seg['endTime'] = formatTime(cursor);
          return seg;
        }(),
    ];
  }

  void applySegments(List<dynamic> next) {
    s.segments = reindex(next);
    s.emit();
  }

  /// 保存当前剧本+分段为项目（对应 persistSegments）
  Future<void> persist({List<dynamic>? segs, String? notesOverride, String? storyOverride}) async {
    final story = storyOverride ?? s.story;
    if (story.trim().isEmpty) return;
    final existing = s.activeProjectId != null
        ? s.projects.cast<Map>().firstWhere(
              (p) => p['id'] == s.activeProjectId,
              orElse: () => {},
            )
        : null;
    final firstLine = story.trim().split(RegExp(r'\r?\n')).first.trim();
    final title = (existing?['title'] as String?)?.trim();
    final saved = await s.api.saveProject({
      if (existing != null && existing['id'] != null) 'id': existing['id'],
      'title': (title != null && title.isNotEmpty)
          ? title
          : (firstLine.length > 30 ? firstLine.substring(0, 30) : (firstLine.isEmpty ? '未命名剧本' : firstLine)),
      'story': story,
      'notes': notesOverride ?? s.notes,
      'segments': segs ?? s.segments,
      'images': s.images,
    });
    if (saved is Map) s.activeProjectId = saved['id'] as String?;
    s.projects = (await s.api.listProjects()) as List<dynamic>;
    s.emit();
  }

  Map<String, dynamic> _pass(Map<String, dynamic> seg) => {
        ...seg,
        'logicCheck': {'passed': true, 'issues': '', 'fixedBy': null, 'error': false, 'originalFixes': <dynamic>[]},
        'cameraCheck': {'passed': true, 'issues': '', 'fixedBy': null, 'error': false},
      };

  // ---------- 本地编辑动作 ----------

  /// 新增机位并自动免检（对应 addCamera）
  Future<void> addCamera(int index, Map<String, dynamic> shot) async {
    if (index >= s.segments.length) return;
    final next = List<dynamic>.from(s.segments);
    final current = Map<String, dynamic>.from(next[index] as Map);
    final shots = [
      ...((current['shots'] as List?) ?? []).cast<Map>(),
      shot,
    ]..sort((a, b) => timeToSeconds(a['startTime'] as String?) - timeToSeconds(b['startTime'] as String?));
    current['shots'] = shots;
    next[index] = _pass({...current, 'manualCameras': true});
    applySegments(next);
    await persist(segs: s.segments);
  }

  /// 机位免检开关（对应 toggleCameraExempt）
  Future<void> toggleCameraExempt(int index) async {
    if (index >= s.segments.length) return;
    final next = List<dynamic>.from(s.segments);
    final current = Map<String, dynamic>.from(next[index] as Map);
    next[index] = _pass({...current, 'manualCameras': current['manualCameras'] != true});
    applySegments(next);
    await persist(segs: s.segments);
  }

  /// 延长 2 秒 / 按机位拆分（对应 splitSegment）
  Future<void> splitSegment(int index, String mode) async {
    if (index >= s.segments.length || s.generating) return;
    final next = List<dynamic>.from(s.segments);
    final segment = Map<String, dynamic>.from(next[index] as Map);
    if (mode == 'shots') {
      final shots = ((segment['shots'] as List?) ?? []).cast<Map>();
      if (shots.length < 2) return;
      final children = [
        for (var i = 0; i < shots.length; i++)
          _pass({
            ...segment,
            'id': '${segment['id']}-m${i + 1}',
            'title': '${segment['title']} · ${shots[i]['camera'] ?? '机位${i + 1}'}',
            'shots': [shots[i]],
            'storyText': [
              shots[i]['cameraDesc'],
              shots[i]['performance'],
              shots[i]['dialogue'],
              shots[i]['action'],
            ].where((v) => (v as String?)?.isNotEmpty == true).join('\n').isNotEmpty
                ? [
                    shots[i]['cameraDesc'],
                    shots[i]['performance'],
                    shots[i]['dialogue'],
                    shots[i]['action'],
                  ].where((v) => (v as String?)?.isNotEmpty == true).join('\n')
                : (segment['storyText'] ?? ''),
            'dialogueLines': (shots[i]['dialogue'] as String?)?.isNotEmpty == true ? [shots[i]['dialogue']] : <String>[],
            'durationSeconds': (segment['durationSeconds'] as num?)?.toDouble() ?? 10,
            'fitCheck': null,
            'needsReenrich': true,
          }),
      ];
      next
        ..removeAt(index)
        ..insertAll(index, children);
    } else if (mode == 'extend') {
      final dur = (segment['durationSeconds'] as num?)?.toInt() ?? 10;
      next[index] = _pass({
        ...segment,
        'manualDuration': true,
        'durationSeconds': dur < 15 ? dur + 2 : 15,
        'fitCheck': null,
      });
    } else {
      return;
    }
    applySegments(next);
    await persist(segs: s.segments);
  }

  /// 修改分段原文（对应 updateSegmentText）
  Future<void> updateSegmentText(int index, Map<String, dynamic> patch) async {
    if (index >= s.segments.length) return;
    final next = List<dynamic>.from(s.segments);
    next[index] = {...Map<String, dynamic>.from(next[index] as Map), ...patch};
    applySegments(next);
    await persist(segs: s.segments);
  }

  /// 人工校准台词（对应 updateSegmentDialogue；rows=[{text,speaker,mode}]）
  Future<void> updateDialogue(int index, List<Map<String, dynamic>>? rows, {bool reset = false}) async {
    if (index >= s.segments.length) return;
    final current = Map<String, dynamic>.from(s.segments[index] as Map);
    Map<String, dynamic> patched;
    if (reset) {
      patched = {...current, 'dialogueManual': false, 'dialogueDetails': <dynamic>[], 'dialogueLines': <String>[]};
    } else {
      final details = [
        for (final item in rows ?? [])
          if ((item['text'] as String?)?.trim().isNotEmpty == true)
            () {
              final mode = (item['mode'] == 'inner' || item['mode'] == 'off' || item['mode'] == 'speech')
                  ? item['mode'] as String
                  : (item['voiceover'] == true ? 'off' : 'speech');
              return {
                'text': (item['text'] as String).trim(),
                'speaker': (item['speaker'] as String? ?? '').trim(),
                'mode': mode,
                'voiceover': mode != 'speech',
              };
            }(),
      ];
      patched = {
        ...current,
        'dialogueDetails': details,
        'dialogueLines': [
          for (final d in details)
            d['mode'] == 'inner'
                ? '（心声）${d['text']}'
                : (d['voiceover'] == true ? '（画外音）${d['text']}' : d['text']),
        ],
        'dialogueManual': true,
      };
    }
    final next = List<dynamic>.from(s.segments)..[index] = patched;
    applySegments(next);
    await persist(segs: s.segments);
  }

  /// 清除所有逻辑/机位标记（对应 clearSegmentStatuses）
  Future<String> clearStatuses() async {
    if (s.segments.isEmpty) return '';
    applySegments(s.segments.map((seg) => _pass(Map<String, dynamic>.from(seg as Map))).toList());
    await persist(segs: s.segments);
    return '已清除所有逻辑/机位标记';
  }

  /// 重排时间轴（对应 reorderTimeline）
  Future<String> reorderTimeline() async {
    if (s.segments.isEmpty) return '';
    applySegments(s.segments);
    await persist(segs: s.segments);
    return '已按当前顺序重新生成连续时间轴';
  }

  // ---------- LLM 流程 ----------

  Map<String, dynamic> _baseBody() => {
        'story': s.story,
        'notes': s.notes,
        'segments': s.segments,
        'images': s.images,
        'demoMode': s.engine == 'demo',
        'defaultDuration': s.duration,
      };

  /// 时长检测全部（对应 expandAllSegments）
  Future<String> expandAll() async {
    if (s.segments.isEmpty || s.expanding) return '';
    _expandAborted = false;
    s.expanding = true;
    s.emit();
    try {
      final result = await s.api.expand(_baseBody()) as Map;
      if (_expandAborted) return '已停止时长检测';
      s.segments = reindex((result['segments'] as List?) ?? s.segments);
      s.emit();
      await persist(segs: s.segments);
      return '时长检测完成，共 ${s.segments.length} 段';
    } finally {
      s.expanding = false;
      s.emit();
    }
  }

  /// 重新导演细化（对应 reenrichSegments）
  Future<String> reenrich() async {
    if (s.segments.isEmpty || s.reenriching) return '';
    s.reenriching = true;
    s.emit();
    try {
      final result = await s.api.reenrich(_baseBody()) as Map;
      s.segments = reindex((result['segments'] as List?) ?? s.segments);
      s.emit();
      await persist(segs: s.segments);
      return '导演细化完成，共 ${(result['count'] as num?)?.toInt() ?? s.segments.length} 段';
    } finally {
      s.reenriching = false;
      s.emit();
    }
  }

  /// 逐段逻辑/机位检测（对应 runLogicCheckFlow + runLogicCheck）。
  /// onlyFailed=true 只跑未通过段（逐段修复）；segmentIds 指定段。
  Future<String> logicCheck({bool onlyFailed = false, List<String>? segmentIds}) async {
    if (s.segments.isEmpty || s.logicChecking) return '';
    _logicAborted = false;
    s.logicChecking = true;
    s.emit();
    var working = List<dynamic>.from(s.segments);
    var nextStory = s.story;
    var fixed = 0;
    var unresolved = 0;
    var skipped = 0;
    try {
      final idSet = segmentIds?.toSet();
      bool pick(int i) {
        final seg = working[i] as Map;
        if (idSet != null) return idSet.contains('${seg['id']}');
        if (onlyFailed) return seg['logicCheck'] != null && seg['logicCheck']['passed'] == false;
        return true;
      }

      final targets = <int>[for (var i = 0; i < working.length; i++) if (pick(i)) i];
      for (var n = 0; n < targets.length; n++) {
        if (_logicAborted) break;
        final i = targets[n];
        final segment = Map<String, dynamic>.from(working[i] as Map);
        s.emit();
        Map result;
        try {
          result = await s.api.logicCheck({
            ..._baseBody(),
            'segments': working,
            'story': nextStory,
            'sequential': true,
            'segmentIds': [segment['id']],
          }) as Map;
        } catch (_) {
          skipped += 1;
          continue;
        }
        working = reindex((result['segments'] as List?) ?? working);
        if ((result['story'] as String?)?.isNotEmpty == true) nextStory = result['story'] as String;
        final targetId = '${segment['id'] ?? ''}';
        final issues = (result['issues'] as List?) ?? [];
        final hasIssue = issues.any((item) => '${(item as Map)['segmentId'] ?? ''}' == targetId);
        if (targetId.isNotEmpty && !hasIssue) {
          working = [
            for (final item in working)
              if ('${(item as Map)['id'] ?? ''}' == targetId) _pass(Map<String, dynamic>.from(item)) else item,
          ];
        }
        s.segments = working;
        s.story = nextStory;
        s.scheduleStoryDraftSave();
        s.emit();
        final issue = issues.cast<Map>().where((item) => '${item['segmentId'] ?? ''}' == targetId).firstOrNull;
        if (issue?['resolved'] == true) {
          fixed += 1;
        } else if (issue != null) {
          unresolved += 1;
        }
        await persist(segs: working, storyOverride: nextStory);
      }
      return '逻辑/机位检测完成：修复 $fixed 段，未通过 $unresolved 段'
          '${skipped > 0 ? '，检测失败跳过 $skipped 段' : ''}';
    } finally {
      s.logicChecking = false;
      s.emit();
    }
  }

  /// 一键自检：时长检测（缺项时）+ 最多 3 轮逻辑检测（对应 runSelfCheck）
  Future<String> selfCheck() async {
    if (s.segments.isEmpty || s.selfChecking) return '';
    s.selfChecking = true;
    s.emit();
    try {
      final needsExpand = s.segments.cast<Map>().any(
          (seg) => seg['fitCheck'] == null || (seg['shots'] as List?)?.isNotEmpty != true || seg['tailFramePrediction'] == null);
      if (needsExpand) {
        final expanded = await s.api.expand({..._baseBody(), 'sequential': true}) as Map;
        s.segments = reindex((expanded['segments'] as List?) ?? s.segments);
        s.emit();
      }
      var lastUnresolved = -1;
      var allClean = false;
      for (var round = 0; round < 3; round++) {
        final outcome = await logicCheck();
        // logicCheck 内部已写回 s.segments；从结果文案解析未通过数
        final m = RegExp(r'未通过 (\d+) 段').firstMatch(outcome);
        final unresolved = m == null ? 0 : int.parse(m.group(1)!);
        if (unresolved == 0) {
          allClean = true;
          break;
        }
        if (lastUnresolved >= 0 && unresolved >= lastUnresolved) break;
        lastUnresolved = unresolved;
      }
      await persist(segs: s.segments);
      return allClean ? '一键自检完成，全部通过' : '一键自检完成，仍有问题未通过';
    } finally {
      s.selfChecking = false;
      s.emit();
    }
  }

  /// 重新校验台词归属（对应 reattributeDialogue）
  Future<String> reattribute() async {
    if (s.reattributing) return '';
    final running = s.job != null && const ['running', 'queued', 'segmenting', 'generating'].contains(s.job!['status']);
    if (running) return '任务运行中，请先停止任务再重新校验台词归属';
    if (s.jobId == null && s.segments.isEmpty) return '当前没有分段数据：先载入剧本并分段';
    s.reattributing = true;
    s.emit();
    try {
      if (s.jobId != null) {
        final result = await s.api.reattributeDialogues(s.jobId!) as Map;
        await s.refreshJob();
        return '台词归属已重新校验：${(result['attributed'] as num?)?.toInt() ?? 0} 段完成归属';
      }
      final result = await s.api.attributeDialogues(s.segments) as Map;
      if (result['segments'] is List) {
        s.segments = reindex(result['segments'] as List);
        s.emit();
      }
      return (result['summary'] as String?) ?? '台词归属已重新校验';
    } finally {
      s.reattributing = false;
      s.emit();
    }
  }

  /// 重新生成提示词（抽卡，对应 regenerateSegmentPrompt）
  Future<String> regeneratePrompt(int index) async {
    if (index >= s.segments.length || s.segmentPrompts[index]?['busy'] == true) return '';
    final segment = Map<String, dynamic>.from(s.segments[index] as Map);
    s.segmentPrompts[index] = {'busy': true};
    s.emit();
    try {
      Map<String, dynamic>? prevResult;
      final results = (s.job?['results'] as List?) ?? const [];
      for (final r in results) {
        if (r is Map && (r['segmentIndex'] as num?)?.toInt() == index) prevResult = Map<String, dynamic>.from(r);
      }
      final useLastFrame = s.job?['options']?['useLastFrame'] != false;
      final continuityMode = index == 0 && (s.job?['options']?['startIndex'] as num?)?.toInt() == 0 && s.job?['initialStartFrameUrl'] != null
          ? 'start'
          : (index > 0 && useLastFrame && prevResult?['lastFrameUrl'] != null ? 'continuation' : null);
      final result = await s.api.prompt({
        'story': s.story,
        'notes': s.notes,
        'segment': segment,
        'images': s.images,
        'demoMode': s.engine == 'demo',
        'defaultDuration': s.duration,
        'previous': index > 0 ? s.segments[index - 1] : null,
        'next': index + 1 < s.segments.length ? s.segments[index + 1] : null,
        'useLastFrame': useLastFrame,
        'continuityMode': continuityMode,
        'lastFramePath': prevResult?['lastFramePath'],
        'lastFrameFileUrl': prevResult?['lastFrameUrl'],
        'lastVideoPath': prevResult?['videoPath'],
        'lastVideoFileUrl': prevResult?['videoUrl'],
      }) as Map;
      final now = DateTime.now();
      s.segmentPrompts[index] = {
        'prompt': (result['finalPrompt'] as String?) ?? (result['promptBody'] as String?) ?? '',
        'time': '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}',
      };
      return '第 ${index + 1} 段提示词已生成';
    } catch (e) {
      s.segmentPrompts.remove(index);
      return '第 ${index + 1} 段提示词生成失败：$e';
    } finally {
      s.emit();
    }
  }

  // ---------- 从分段卡启动渲染 ----------

  /// 从此段生成 / 单独跑此段（对应 startFrom / runSingleSegment）
  Future<String> runJob({required int startIndex, bool single = false}) async {
    if (s.segments.isEmpty || s.generating) return '';
    Map<String, dynamic>? previousResult;
    if (startIndex > 0) {
      for (final j in s.jobs.cast<Map>()) {
        for (final r in ((j['results'] as List?) ?? const [])) {
          if (r is Map && (r['segmentIndex'] as num?)?.toInt() == startIndex) {
            previousResult = Map<String, dynamic>.from(r);
            break;
          }
        }
        if (previousResult != null) break;
      }
    }
    final result = await s.api.createJob({
      'story': s.story,
      'notes': s.notes,
      'segments': s.segments,
      'engine': s.engine,
      'defaultDuration': s.duration,
      'useLastFrame': true,
      'startIndex': startIndex,
      'images': s.images,
      'pipeline': 'minimal',
      'useRefVideo': false,
      'fullAuto': true,
      'singleSegment': single,
      'lastFramePath': previousResult?['lastFramePath'],
      'lastFrameFileUrl': previousResult?['lastFrameUrl'],
      'lastVideoPath': previousResult?['videoPath'],
      'lastVideoFileUrl': previousResult?['videoUrl'],
    });
    final id = (result as Map)['id'] as String;
    s.applyJob(await s.api.getJob(id) as Map<String, dynamic>);
    s.subscribeToJob();
    s.emit();
    return single ? '已启动：单独渲染第 ${startIndex + 1} 段' : '已启动：从第 ${startIndex + 1} 段连续生成';
  }
}
