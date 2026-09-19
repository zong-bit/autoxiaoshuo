import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart'
    show
        Color,
        Colors,
        GlobalKey,
        ScaffoldMessengerState,
        SnackBar,
        SnackBarBehavior,
        Text,
        TextStyle,
        ThemeMode;
import 'package:flutter/services.dart' show SystemSound, SystemSoundType;
import 'package:shared_preferences/shared_preferences.dart';

import 'api.dart';
import 'segments_service.dart';
import 'sse.dart';

/// 全局应用状态：服务器配置、任务快照、面板尺寸（拖拽用 ValueNotifier，
/// 全程零 rebuild，松手才持久化——对应 React 版「丝滑拖拽铁律」）。
class AppState extends ChangeNotifier {
  /// 构造空状态：api 闭包回读本实例的 base/adminKey（单一来源）。
  AppState() {
    api = ApiClient(
      getBase: () => _base,
      getAdminKey: () => _adminKey,
    );
    seg = SegmentsService(this);
  }

  late final ApiClient api;
  late final SegmentsService seg;

  // ---- 服务器 / 鉴权 ----
  String _base = '';
  String _adminKey = '';
  String get base => _base;
  String get adminKey => _adminKey;
  bool get isOperator => _adminKey.isNotEmpty;

  // ---- 数据 ----
  Map<String, dynamic>? settings;
  List<dynamic> images = [];
  List<dynamic> jobs = [];
  List<dynamic> projects = [];
  Map<String, dynamic>? status;
  Map<String, dynamic>? serverInfo; // /api/health：host/codeVersion/pid
  int audioAssetCount = 0;

  String? jobId;
  Map<String, dynamic>? job;
  List<dynamic> segments = [];
  bool generating = false;

  // ---- 面板尺寸（ValueNotifier：拖拽期间只改这些，不 notifyListeners）----
  late final ValueNotifier<double> leftWidth = ValueNotifier<double>(_load('workbench-left-width', 300, 260, 620));
  late final ValueNotifier<double> rightWidth = ValueNotifier<double>(_load('workbench-right-width', 320, 260, 560));
  late final ValueNotifier<double> bottomHeight = ValueNotifier<double>(_load('workbench-bottom-height', 280, 180, 480));
  late final ValueNotifier<double> centerTopHeight = ValueNotifier<double>(_load('workbench-center-top-height', 300, 180, 520));
  late final ValueNotifier<double> playerWidth = ValueNotifier<double>(_load('workbench-player-width', 0, 0, 2400));
  late final ValueNotifier<double> playerHeight = ValueNotifier<double>(_load('workbench-player-height', 300, 160, 900));
  late final ValueNotifier<double> segmentCardWidth = ValueNotifier<double>(_load('workbench-segment-card-width', 360, 240, 720));
  /// 多Agent流水线浮层尺寸（0=高度自适应为屏高88%）
  late final ValueNotifier<double> pipelineWidth = ValueNotifier<double>(_load('pipeline-panel-width', 980, 640, 2400));
  late final ValueNotifier<double> pipelineHeight = ValueNotifier<double>(_load('pipeline-panel-height', 0, 0, 2400));
  /// 多Agent流水线浮层位置（<0 = 未设置，自动居中；拖动标题栏后记录左上角坐标）
  late final ValueNotifier<double> pipelineX = ValueNotifier<double>(_load('pipeline-panel-x', -1, -1, 4000));
  late final ValueNotifier<double> pipelineY = ValueNotifier<double>(_load('pipeline-panel-y', -1, -1, 4000));
  /// 运行日志×总控区高度（右栏内可拖拽调节）
  late final ValueNotifier<double> logHeight = ValueNotifier<double>(_load('workbench-log-height', 260, 160, 640));
  /// 日志×总控区展开态（顶栏「总控导演」按钮与面板共享）
  final ValueNotifier<bool> agentLogExpanded = ValueNotifier<bool>(true);

  // ---- 流水线面板右栏（上半＝团队对话，下半＝agent 实时输出）----
  /// 右栏显示开关：顶栏「团队对话」按钮与栏内「收起」按钮共享同一个状态，默认显示。
  /// 用 ValueNotifier 而不是普通字段：切开关不该触发全树 notifyListeners。
  final ValueNotifier<bool> dialogueRailOpen = ValueNotifier<bool>(true);
  /// 右栏上下两栏的分割比例（上半栏占比，0.12~0.88）：拖分隔条即改，
  /// 存在这里＝本次会话记住（关掉流水线面板再开回来比例不变）。
  final ValueNotifier<double> dialogueRailSplit = ValueNotifier<double>(0.45);

  bool mediaPanelCollapsed = false;
  bool storyCollapsed = false;
  ThemeMode themeMode = ThemeMode.light;
  /// 全局字号缩放（0.85~1.5，作用于所有文本）
  late final ValueNotifier<double> fontScale = ValueNotifier<double>(1.0);
  String inputMode = 'novel';
  int duration = 10;
  String engine = 'comfy';

  // 中间大播放框当前媒体（点分段卡播放键设置）
  Map<String, dynamic>? activeMedia;

  // ---- 剧情输入 ----
  String story = '';
  String notes = '';
  /// 风格总纲：用户显式指定的全片视觉/世界观指导（如"赛博朋克，全员义体化"）。
  /// 随任务提交给后端，作为 A0 风格指导的最高优先级依据（高于模型从原文的自行推断）。
  String styleGuide = '';
  String? activeProjectId;
  /// 输入快照：编辑时防抖落盘到 exe 同级 story_draft.json，启动时恢复（防刷新/重开丢内容）
  Timer? _draftSaveTimer;
  bool segmenting = false;
  bool expanding = false;
  bool reenriching = false;
  bool logicChecking = false;
  bool selfChecking = false;
  bool reattributing = false;
  /// 抽卡结果缓存：段 index → {prompt, time}
  Map<int, Map<String, dynamic>> segmentPrompts = {};

  // ---- 总控Agent（跨面板共享：浮动窗口 + 底栏日志混排双宿主）----
  Map<String, dynamic>? agentState; // 后端 publicAgentState
  bool agentConfigured = false;
  String? agentStreamContent; // 流式中的助手回复正文（null=未在流式）
  String? agentStreamReasoning; // 流式中的思考增量
  /// 流水线各阶段（A0–A10 及黑箱步骤）的实时流式输出：stage id → 累积正文/思考。
  /// 后端 _runAgentStage/_runStep 用 withLlmStream 注入，SSE 瞬态事件 agent_stream 带 stage 字段。
  final Map<String, String> stageStream = {};
  final Map<String, String> stageStreamReasoning = {};
  final List<String> agentPending = []; // 乐观渲染：已发送未落库的用户消息
  int agentEventsSeen = 0; // agent/warning 事件计数（变化即刷新 agentState）

  void applyAgentState(Map<String, dynamic>? data) {
    if (data == null) return;
    agentState = (data['agentState'] as Map?)?.cast<String, dynamic>();
    agentConfigured = data['configured'] == true;
  }

  // ---- 团队对话（只读窗口：谁在跟谁说话）----
  /// 规范化后的消息列表，按时间正序；只追加不原地改（面板靠长度变化判断"有新消息→贴底"）
  final List<Map<String, dynamic>> dialogueMessages = [];
  /// 身份对照表：role → {name, duty}（后端字段名未定稿，这里存容错解析后的结果）
  final Map<String, Map<String, String>> dialogueIdentity = {};
  /// 已收录的消息 id（增量去重，避免 sinceId 边界重复追加）
  final Set<String> _dialogueIds = {};
  /// 后端没给 id 时的兜底 id 前缀（内容指纹：全量重拉也能稳定去重）
  static const _dialogueAutoIdPrefix = 'auto:';
  bool dialogueLoading = false;
  /// 最近一次拉取的失败原因：接口未就绪/网络故障时面板照常渲染，只把它当"暂无对话"的补充说明
  String? dialogueError;
  /// 是否成功拉到过数据（区分"团队还没讨论"与"接口没通"）
  bool dialogueLoaded = false;
  /// 打开着对话窗口的面板数：只有 >0 才跟着 SSE 做增量拉取，窗口没开不空跑请求
  int _dialogueSubscribers = 0;
  /// 有请求在飞时又被要求刷新（切任务/新事件）：记一笔待重试，避免刷新意图被吞掉
  bool _dialogueRetryPending = false;
  Timer? _dialogueTimer;

  /// 打开对话窗口时调用：立即全量拉一次，并开始跟随 SSE 增量刷新
  void attachDialogue() {
    _dialogueSubscribers += 1;
    refreshDialogue(reset: true);
  }

  void detachDialogue() {
    if (_dialogueSubscribers > 0) _dialogueSubscribers -= 1;
    if (_dialogueSubscribers == 0) {
      _dialogueTimer?.cancel();
      _dialogueTimer = null;
      _dialogueRetryPending = false; // 窗口关了就别再补请求
    }
  }

  /// SSE 事件驱动的增量刷新（400ms 合帧：一轮流水线会连推多条消息，不必每条都发请求）
  void _scheduleDialogueRefresh() {
    if (_dialogueTimer != null) return;
    _dialogueTimer = Timer(const Duration(milliseconds: 400), () {
      _dialogueTimer = null;
      refreshDialogue();
    });
  }

  /// 拉取团队对话。reset=true 清空重拉（打开窗口/切任务）；否则用 sinceId 只取新增。
  /// 失败不抛出：接口这轮可能还没上线，窗口要能照常打开并提示"暂无对话"。
  Future<void> refreshDialogue({bool reset = false}) async {
    final id = jobId;
    if (id == null) return;
    if (dialogueLoading) {
      _dialogueRetryPending = true;
      return;
    }
    if (reset) {
      dialogueMessages.clear();
      dialogueIdentity.clear();
      _dialogueIds.clear();
      dialogueError = null;
      dialogueLoaded = false;
    }
    dialogueLoading = true;
    notifyListeners();
    try {
      if (reset || dialogueIdentity.isEmpty) {
        // 身份表单独容错：拿不到只是名片只有编号，不影响正文
        try {
          await _loadDialogueIdentity(id);
        } catch (_) {}
      }
      // 用最后一条的 id 当游标；后端没给 id（auto: 前缀）时不带 sinceId，退回全量+内容去重
      final cursor = reset || dialogueMessages.isEmpty ? null : dialogueMessages.last['id']?.toString();
      final since = (cursor != null && !cursor.startsWith(_dialogueAutoIdPrefix)) ? cursor : null;
      final payload = await api.getDialogue(id, sinceId: since);
      var added = 0;
      for (final raw in _dialogueListOf(payload)) {
        if (raw is! Map) continue;
        final msg = _normalizeDialogue(raw);
        if (!_dialogueIds.add(msg['id'] as String)) continue;
        dialogueMessages.add(msg);
        added += 1;
      }
      if (added > 0) _sortDialogueByTime();
      dialogueLoaded = true;
      dialogueError = null;
    } catch (e) {
      dialogueError = '$e';
    } finally {
      dialogueLoading = false;
      notifyListeners();
      // 期间被要求过刷新：下一轮微任务补一次（不能同步递归，刚 notify 完还会再 notify）
      if (_dialogueRetryPending) {
        _dialogueRetryPending = false;
        scheduleMicrotask(() => refreshDialogue());
      }
    }
  }

  /// 兼容三种返回：数组 / {messages:[…]} / {dialogue:[…]}
  List<dynamic> _dialogueListOf(dynamic payload) {
    if (payload is List) return payload;
    if (payload is Map) {
      for (final key in const ['messages', 'dialogue', 'items', 'list']) {
        final v = payload[key];
        if (v is List) return v;
      }
    }
    return const [];
  }

  /// 把后端一条消息压成面板直接可用的形状（字段缺失不崩：一律 toString 兜底）
  Map<String, dynamic> _normalizeDialogue(Map raw) {
    final m = raw.cast<String, dynamic>();
    final from = m['from'];
    var fromRole = '';
    if (from is Map) {
      fromRole = (from['role'] ?? from['id'] ?? from['name'] ?? '').toString();
    } else if (from != null) {
      fromRole = from.toString();
    }
    final to = m['to'];
    final targets = <String>[];
    if (to is List) {
      for (final e in to) {
        if (e is Map) {
          final r = (e['role'] ?? e['name'] ?? '').toString();
          if (r.isNotEmpty) targets.add(r);
        } else if (e != null && e.toString().isNotEmpty) {
          targets.add(e.toString());
        }
      }
    } else if (to != null && to.toString().isNotEmpty) {
      targets.add(to.toString());
    }
    final id = (m['id'] ?? m['_id'] ?? '').toString();
    return {
      // 后端没给 id 时用「时间+kind+正文」做内容指纹：全量重拉也能稳定去重（序号会漂移，不能用序号）
      'id': id.isEmpty ? '$_dialogueAutoIdPrefix${m['at'] ?? ''}|${m['kind'] ?? ''}|${m['text'] ?? m['content'] ?? ''}' : id,
      'at': (m['at'] ?? m['time'] ?? '').toString(),
      'from': fromRole,
      'to': targets,
      'kind': (m['kind'] ?? '').toString(),
      'text': (m['text'] ?? m['content'] ?? '').toString(),
      // 思考（后端 thinking 字段，思考与正文分开存）：只用于对话窗口里折叠展示，
      // 字段缺失/为空一律当"无思考"处理（后端老数据没这个字段，不能因此崩）
      'thinking': (m['thinking'] ?? '').toString(),
    };
  }

  /// 按 at 时间正序（at 缺失的保持原有先后：用序号做稳定兜底）
  void _sortDialogueByTime() {
    final indexed = <(int, Map<String, dynamic>)>[];
    for (var i = 0; i < dialogueMessages.length; i++) {
      indexed.add((i, dialogueMessages[i]));
    }
    indexed.sort((a, b) {
      final ta = DateTime.tryParse(a.$2['at'] as String? ?? '');
      final tb = DateTime.tryParse(b.$2['at'] as String? ?? '');
      if (ta == null || tb == null) return a.$1.compareTo(b.$1);
      final c = ta.compareTo(tb);
      return c != 0 ? c : a.$1.compareTo(b.$1);
    });
    dialogueMessages
      ..clear()
      ..addAll(indexed.map((e) => e.$2));
  }

  Future<void> _loadDialogueIdentity(String id) async {
    final payload = await api.getIdentity(id);
    final entries = <(String, Map)>[];
    final list = payload is List
        ? payload
        : (payload is Map
            ? (payload['identity'] ?? payload['roles'] ?? payload['list'] ?? payload['items'])
            : null);
    if (list is List) {
      for (final raw in list) {
        if (raw is! Map) continue;
        final role = (raw['role'] ?? raw['id'] ?? raw['code'] ?? '').toString();
        if (role.isNotEmpty) entries.add((role, raw));
      }
    } else if (payload is Map) {
      // 也兼容 { "A1": {...} } 这种以 role 为键的返回
      for (final e in payload.entries) {
        if (e.value is Map) entries.add((e.key.toString(), e.value as Map));
      }
    }
    if (entries.isEmpty) return;
    dialogueIdentity.clear();
    for (final (role, raw) in entries) {
      dialogueIdentity[role] = {
        'name': (raw['name'] ?? raw['title'] ?? raw['label'] ?? raw['job'] ?? '').toString(),
        'duty': (raw['duty'] ?? raw['desc'] ?? raw['description'] ?? raw['responsibility'] ?? '').toString(),
      };
    }
  }

  void resetAgentStream() {
    agentStreamContent = null;
    agentStreamReasoning = null;
  }

  SharedPreferences? _prefs;

  double _load(String key, double fallback, double min, double max) {
    // 同步读取在 init 前用默认值；init 后 refreshSizes 覆盖
    return fallback;
  }

  Future<void> init() async {
    _prefs = await SharedPreferences.getInstance();
    _base = ServerConfig.normalizeBase(_prefs!.getString('serverBaseUrl') ?? '') ;
    if (_base.isEmpty) _base = ServerConfig.defaultBase;
    _adminKey = _prefs!.getString('adminKey') ?? '';
    inputMode = _prefs!.getString('workbench-input-mode') ?? 'novel';
    themeMode = (_prefs!.getString('theme-mode') ?? 'light') == 'dark' ? ThemeMode.dark : ThemeMode.light;
    mediaPanelCollapsed = _prefs!.getString('mediaPanelCollapsed') == '1';
    storyCollapsed = _prefs!.getString('story-panel-collapsed') == '1';
    _restoreSize(leftWidth, 'workbench-left-width', 300, 260, 620);
    _restoreSize(rightWidth, 'workbench-right-width', 320, 260, 560);
    _restoreSize(bottomHeight, 'workbench-bottom-height', 280, 180, 480);
    _restoreSize(centerTopHeight, 'workbench-center-top-height', 300, 180, 520);
    _restoreSize(playerWidth, 'workbench-player-width', 0, 0, 2400);
    _restoreSize(playerHeight, 'workbench-player-height', 300, 160, 900);
    _restoreSize(segmentCardWidth, 'workbench-segment-card-width', 360, 240, 720);
    _restoreSize(pipelineWidth, 'pipeline-panel-width', 980, 640, 2400);
    _restoreSize(pipelineHeight, 'pipeline-panel-height', 0, 0, 2400);
    _restoreSize(pipelineX, 'pipeline-panel-x', -1, -1, 4000);
    _restoreSize(pipelineY, 'pipeline-panel-y', -1, -1, 4000);
    _restoreSize(logHeight, 'workbench-log-height', 260, 160, 640);
    _restoreSize(fontScale, 'ui-font-scale', 1.15, 0.85, 1.5);
    // 尺寸变化即持久化（拖拽结束后 ValueNotifier 才写最终值，无高频写）
    for (final e in <(ValueNotifier<double>, String, double, double)>[
      (leftWidth, 'workbench-left-width', 260, 620),
      (rightWidth, 'workbench-right-width', 260, 560),
      (bottomHeight, 'workbench-bottom-height', 180, 480),
      (centerTopHeight, 'workbench-center-top-height', 180, 520),
      (playerWidth, 'workbench-player-width', 0, 2400),
      (playerHeight, 'workbench-player-height', 160, 900),
      (segmentCardWidth, 'workbench-segment-card-width', 240, 720),
      (pipelineWidth, 'pipeline-panel-width', 640, 2400),
      (pipelineHeight, 'pipeline-panel-height', 0, 2400),
      (pipelineX, 'pipeline-panel-x', -1, 4000),
      (pipelineY, 'pipeline-panel-y', -1, 4000),
      (logHeight, 'workbench-log-height', 160, 640),
      (fontScale, 'ui-font-scale', 0.85, 1.5),
    ]) {
      e.$1.addListener(() => _prefs!.setString(e.$2, e.$1.value.toStringAsFixed(2)));
    }
    // 字号缩放影响全局 MediaQuery，变化需整树重建
    fontScale.addListener(notifyListeners);
    await loadStoryDraft();
  }

  void _restoreSize(ValueNotifier<double> n, String key, double fallback, double min, double max) {
    final saved = double.tryParse(_prefs?.getString(key) ?? '');
    if (saved != null && saved >= min && saved <= max) {
      n.value = saved;
    } else {
      n.value = fallback;
    }
  }

  void setServerBase(String value) {
    _base = ServerConfig.normalizeBase(value);
    if (_base.isEmpty) _base = ServerConfig.defaultBase;
    _prefs?.setString('serverBaseUrl', _base);
  }

  void setAdminKey(String value) {
    _adminKey = value.trim();
    if (_adminKey.isEmpty) {
      _prefs?.remove('adminKey');
    } else {
      _prefs?.setString('adminKey', _adminKey);
    }
    notifyListeners();
  }

  // ---- 加载初始数据 ----
  Future<void> bootstrap() async {
    try {
      final results = await Future.wait([
        api.getSettings(),
        api.listImages(),
        api.listJobs(),
        api.listProjects(),
      ]);
      settings = results[0] as Map<String, dynamic>;
      images = results[1] as List<dynamic>;
      jobs = results[2] as List<dynamic>;
      projects = results[3] as List<dynamic>;
      duration = (settings?['generation']?['defaultDuration'] as num?)?.toInt() ?? 10;
      engine = (settings?['app']?['demoMode'] == true) ? 'demo' : 'comfy';
      if (jobs.isNotEmpty) {
        applyJob(jobs[0] as Map<String, dynamic>);
        subscribeToJob();
        refreshAgentState();
      }
      await refreshStatus();
      serverInfo = await api.health();
      notifyListeners();
    } catch (e) {
      debugPrint('bootstrap failed: $e');
      rethrow;
    }
  }

  Future<void> refreshStatus() async {
    try {
      status = await api.status() as Map<String, dynamic>;
    } catch (_) {
      status = null;
    }
  }

  Future<void> refreshAudioCount() async {
    try {
      final payload = await api.listAudioAssets();
      audioAssetCount = ((payload as Map)['assets'] as List?)?.length ?? 0;
    } catch (_) {
      audioAssetCount = 0;
    }
    notifyListeners();
  }

  int _lastJobImageCount = -1;
  String? _lastJobImageCountId;

  void applyJob(Map<String, dynamic> next) {
    job = next;
    jobId = next['id'] as String?;
    // 任务新增图片（角色图/场景图/位置图/尾帧等入库）时自动刷新图库
    // （对应 React 版 jobImageCount > imagesCountRef 的比对逻辑）
    final imageCount = (next['images'] as List?)?.length ?? 0;
    if (_lastJobImageCountId != jobId) _lastJobImageCount = -1; // 切任务重置基线
    if (_lastJobImageCount >= 0 && imageCount > _lastJobImageCount) {
      refreshImages();
    }
    _lastJobImageCount = imageCount;
    _lastJobImageCountId = jobId;
    // 过滤掉 segments 里的 null / 非 Map 脏元素：后端历史脏数据（稀疏数组序列化后的 null）
    // 会让 s['fitCheck'] 直接抛 NoSuchMethodError，把客户端启动流程整个打断。
    final rawSegs = next['segments'];
    if (rawSegs is List) {
      final segs = rawSegs.whereType<Map>().toList();
      if (segs.any((s) => (s['fitCheck'] != null) || (s['expandedText'] != null))) {
        segments = segs;
      } else if (segments.isEmpty) {
        segments = segs;
      }
    }
    generating = _runningStatus.contains(next['status']);
    // 合并进 jobs 列表
    final idx = jobs.indexWhere((j) => (j as Map)['id'] == jobId);
    if (idx >= 0) {
      jobs[idx] = next;
    } else {
      jobs = [next, ...jobs];
    }
  }

  static const _runningStatus = {'queued', 'running', 'segmenting', 'generating'};

  Future<void> refreshJob() async {
    if (jobId == null) return;
    try {
      final next = await api.getJob(jobId!) as Map<String, dynamic>;
      applyJob(next);
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshImages() async {
    try {
      images = await api.listImages() as List<dynamic>;
      notifyListeners();
    } catch (_) {}
  }

  /// 拉取总控状态（浮动窗口与底栏日志共享同一份 agentState）
  Future<void> refreshAgentState() async {
    if (jobId == null) return;
    try {
      final data = await api.getAgentState(jobId!) as Map<String, dynamic>;
      applyAgentState(data);
      notifyListeners();
    } catch (_) {}
  }

  void setActiveMedia(Map<String, dynamic>? media) {
    activeMedia = media;
    notifyListeners();
  }

  /// 公开刷新入口（面板改字段后调用；notifyListeners 本身是 protected）。
  void emit() => notifyListeners();

  void setEngine(String v) {
    engine = v;
    notifyListeners();
  }

  void setSegmenting(bool v) {
    segmenting = v;
    notifyListeners();
  }

  // ---- 实时事件流（对应 React 版 EventSource）----
  SseClient? _sse;
  Timer? _refreshDebounce;
  Timer? _streamNotifyTimer;
  Timer? _stageStatusSyncTimer;

  // ---- 停拍告警（服务端 agent_unsolved + data.alarm）----
  /// 全局提示宿主：AppState 拿不到 BuildContext，靠它从事件回调里弹 SnackBar（main.dart 挂到 MaterialApp）。
  final GlobalKey<ScaffoldMessengerState> scaffoldMessengerKey =
      GlobalKey<ScaffoldMessengerState>();
  /// 已告警过的事件键（at + message）。同一事件只响一次；任务恢复后新推的停拍事件键不同，可再次告警。
  String? _lastAlarmKey;

  /// 停拍告警：只在「事件到达」这一处触发（SSE 回调），不放 build——
  /// 否则组件重建/刷新/切面板会重复播放，或者一次都不响。
  void _handleStopAlarm(Map event) {
    final data = event['data'];
    // 只认服务端 stopForInvestor 标的 alarm:true，其它 agent_unsolved 不打扰用户
    if (data is! Map || data['alarm'] != true) return;
    final message = event['message']?.toString() ?? '';
    // 去重键＝事件时间戳 + 正文：同一条事件只响一次；客户端重建/刷新/切面板都不会重放事件
    final key = '${event['at'] ?? ''}|$message';
    if (key == _lastAlarmKey) return;
    _lastAlarmKey = key;
    _playStopAlarmSound();
    _showStopAlarmBanner(message);
  }

  /// 连响 3 声系统提示音（每次间隔约 700ms）：用内置 SystemSound，
  /// 不新增音频资源文件、不引入第三方依赖；连响是为了用户切到别的窗口时也能被注意到。
  void _playStopAlarmSound() {
    var remaining = 3;
    void tick() {
      SystemSound.play(SystemSoundType.alert);
      remaining -= 1;
      if (remaining > 0) {
        Timer(const Duration(milliseconds: 700), tick);
      }
    }

    tick();
  }

  /// 弹显眼横幅提示：内容为事件正文（截断到 200 字），让用户知道任务停了、需要他定夺。
  void _showStopAlarmBanner(String message) {
    final messenger = scaffoldMessengerKey.currentState;
    if (messenger == null) return;
    final text = message.length > 200 ? '${message.substring(0, 200)}…' : message;
    messenger.hideCurrentSnackBar();
    messenger.showSnackBar(
      SnackBar(
        content: Text(text, style: const TextStyle(color: Colors.white)),
        backgroundColor: const Color(0xFFB00020),
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 12),
      ),
    );
  }

  /// 流式过程中发现本地阶段状态落后（该阶段已在下笔、本地还显示待运行）时补拉一次快照。
  /// 单独用一个不重复的定时器：连续 token 不会把它一直往后推。
  void _syncStageStatusSoon() {
    if (_stageStatusSyncTimer != null) return;
    _stageStatusSyncTimer = Timer(const Duration(milliseconds: 600), () {
      _stageStatusSyncTimer = null;
      refreshJob();
    });
  }

  /// 流式增量每块都 notifyListeners 会让整树高频重建（拖动时尤其明显），
  /// 改为 120ms 合帧：缓冲区即时追加，界面最多延迟一帧刷新。
  void _notifyStreamThrottled() {
    if (_streamNotifyTimer != null) return;
    _streamNotifyTimer = Timer(const Duration(milliseconds: 120), () {
      _streamNotifyTimer = null;
      notifyListeners();
    });
  }

  void subscribeToJob() {
    _sse?.close();
    _refreshDebounce?.cancel();
    // 切换任务时重置总控共享状态并重新拉取
    agentState = null;
    agentConfigured = false;
    resetAgentStream();
    stageStream.clear();
    stageStreamReasoning.clear();
    agentPending.clear();
    // 切换任务：团队对话整份作废，窗口开着就立刻重新拉（浏览过的旧对话不能串到新任务）
    dialogueMessages.clear();
    dialogueIdentity.clear();
    _dialogueIds.clear();
    dialogueError = null;
    dialogueLoaded = false;
    _dialogueTimer?.cancel();
    _dialogueTimer = null;
    if (_dialogueSubscribers > 0) refreshDialogue(reset: true);
    if (jobId == null) return;
    refreshAgentState();
    final client = api.subscribeEvents(jobId!);
    client.onEvent = (e) {
      if (e.event == 'snapshot') {
        final payload = e.json;
        final next = payload?['job'];
        if (next is Map<String, dynamic>) {
          applyJob(next);
          notifyListeners();
        }
      } else {
        // message：先拦截总控流式增量（高频，不触发整体刷新）
        final payload = e.json;
        final event = payload?['event'];
        if (event is Map && event['type'] == 'agent_stream') {
          final data = event['data'];
          if (data is Map) {
            final stage = data['stage']?.toString() ?? '';
            final content = data['content']?.toString() ?? '';
            final reasoning = data['reasoning']?.toString() ?? '';
            if (stage.isNotEmpty) {
              // Agent 阶段：按阶段累积，流水线面板点开该节点即可实时看正文与思考
              if (content.isNotEmpty) {
                stageStream[stage] = '${stageStream[stage] ?? ''}$content';
              }
              if (reasoning.isNotEmpty) {
                stageStreamReasoning[stage] = '${stageStreamReasoning[stage] ?? ''}$reasoning';
              }
              // 流已经在推、但本地这份 job 快照里该阶段还不是「运行中」→ 说明状态事件没跟上
              // （卡片会出现"明明在写、却显示待运行"）。主动拉一次快照把状态对齐，600ms 内只拉一次，
              // 不会被持续不断的流式 token 无限推迟。
              final localStatus = (job?['pipeline']?['stages']?[stage]?['status'])?.toString();
              if (localStatus != 'running') _syncStageStatusSoon();
            } else {
              // 总控对话：无 stage 字段，仍走全局流式变量
              agentStreamContent = '${agentStreamContent ?? ''}$content';
              if (reasoning.isNotEmpty) {
                agentStreamReasoning = '${agentStreamReasoning ?? ''}$reasoning';
              }
            }
            _notifyStreamThrottled();
          }
          return;
        }
        if (event is Map && event['type'] == 'agent_unsolved') {
          // 任务停拍：立即告警（事件到达即响，不等下面的防抖刷新，避免漏听）
          _handleStopAlarm(event);
        }
        if (event is Map && (event['type'] == 'agent' || event['type'] == 'warning')) {
          agentEventsSeen++;
          refreshAgentState();
        }
        // 其余 message：120ms 防抖刷新（与 React 版一致）
        // 团队对话窗口开着时，同一条 SSE 事件顺带触发一次对话增量拉取（不另开连接/不加轮询）
        if (_dialogueSubscribers > 0) _scheduleDialogueRefresh();
        _refreshDebounce?.cancel();
        _refreshDebounce = Timer(const Duration(milliseconds: 120), refreshJob);
      }
    };
    client.onError = (_) => client.reconnectWithBackoff();
    client.onDone = () => client.reconnectWithBackoff();
    _sse = client;
    client.connect();
  }

  void unsubscribeFromJob() {
    _sse?.close();
    _sse = null;
    _refreshDebounce?.cancel();
    _streamNotifyTimer?.cancel();
    _stageStatusSyncTimer?.cancel();
  }

  // ---- 剧情输入快照（story_draft.json，exe 同级目录）----
  File get _draftFile {
    final exeDir = Platform.resolvedExecutable.replaceAll(RegExp(r'[\\/][^\\/]+$'), '');
    return File('$exeDir${Platform.pathSeparator}story_draft.json');
  }

  /// 编辑时调用：600ms 防抖落盘（大文本不写注册表，避免 SharedPreferences 高频 IO）
  void scheduleStoryDraftSave() {
    _draftSaveTimer?.cancel();
    _draftSaveTimer = Timer(const Duration(milliseconds: 600), saveStoryDraftNow);
  }

  Future<void> saveStoryDraftNow() async {
    _draftSaveTimer?.cancel();
    _draftSaveTimer = null;
    if (story.isEmpty && notes.isEmpty && styleGuide.isEmpty) return;
    try {
      await _draftFile.writeAsString(
        jsonEncode({
          'story': story,
          'notes': notes,
          'styleGuide': styleGuide,
          'inputMode': inputMode,
        }),
        flush: true,
      );
    } catch (e) {
      debugPrint('story draft save failed: $e');
    }
  }

  Future<void> loadStoryDraft() async {
    try {
      final f = _draftFile;
      if (!await f.exists()) return;
      final data = jsonDecode(await f.readAsString());
      if (data is Map) {
        story = (data['story'] as String?) ?? story;
        notes = (data['notes'] as String?) ?? notes;
        styleGuide = (data['styleGuide'] as String?) ?? styleGuide;
        final mode = data['inputMode'] as String?;
        if (mode == 'novel') inputMode = 'novel';
        if (mode == 'screenplay') inputMode = 'screenplay';
      }
    } catch (e) {
      debugPrint('story draft load failed: $e');
    }
  }

  void setStoryCollapsed(bool v) {
    storyCollapsed = v;
    _prefs?.setString('story-panel-collapsed', v ? '1' : '0');
    notifyListeners();
  }

  void setMediaPanelCollapsed(bool v) {
    mediaPanelCollapsed = v;
    _prefs?.setString('mediaPanelCollapsed', v ? '1' : '0');
    notifyListeners();
  }

  void setInputMode(String v) {
    inputMode = v;
    _prefs?.setString('workbench-input-mode', v);
    notifyListeners();
  }

  void setThemeMode(ThemeMode v) {
    themeMode = v;
    _prefs?.setString('theme-mode', v == ThemeMode.dark ? 'dark' : 'light');
    notifyListeners();
  }

  @override
  void dispose() {
    _sse?.close();
    _refreshDebounce?.cancel();
    _streamNotifyTimer?.cancel();
    _stageStatusSyncTimer?.cancel();
    _dialogueTimer?.cancel();
    // 退出前把未落盘的草稿同步写出（防抖窗口内的最后编辑不丢）
    if (_draftSaveTimer != null) {
      _draftSaveTimer!.cancel();
      _draftSaveTimer = null;
      try {
        if (story.isNotEmpty || notes.isNotEmpty || styleGuide.isNotEmpty) {
          _draftFile.writeAsStringSync(
            jsonEncode({
              'story': story,
              'notes': notes,
              'styleGuide': styleGuide,
              'inputMode': inputMode,
            }),
            flush: true,
          );
        }
      } catch (_) {}
    }
    leftWidth.dispose();
    rightWidth.dispose();
    bottomHeight.dispose();
    centerTopHeight.dispose();
    playerWidth.dispose();
    playerHeight.dispose();
    segmentCardWidth.dispose();
    super.dispose();
  }
}
