// H3 剧情工作台 v2 客户端。
// 职责：看进度（每段到哪一步）、看每个 agent 自己的会话、看图与片；并可在客户端新建/取消/删除任务、改设置。
// 铁律：空就说空、错就说错——服务端拿到的原话直接显示，界面不造任何假数据。
//
// 0.7.0（用户 7 条里的 ⑥）：**修掉"一闪一闪"**——
//   原来每 5 秒整棵重刷（全量 setState + 重拉会话）。改成：先用**结构签名**比较，只有变了的才 setState；
//   会话流只在条数/末条变化时重拉，未变的分区不重建 → 不再闪、滚动位置保持（实现：lib/sync.dart + sessions_panel 的 key/控制器）。
import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb, ValueNotifier;
import 'package:media_kit/media_kit.dart';

import 'alarm.dart';
import 'api.dart';
import 'live_stream.dart';
import 'models.dart';
import 'server_address.dart';
import 'server_launcher.dart';
import 'sync.dart';
import 'update.dart';
import 'widgets/assets_view.dart';
import 'widgets/assistant_dialog.dart';
import 'widgets/first_run_wizard.dart';
import 'widgets/canvas_view.dart';
import 'widgets/compute_utilization_bar.dart';
import 'widgets/connection_notice.dart';
import 'widgets/gates_view.dart';
import 'widgets/job_actions.dart';
import 'widgets/jobs_list.dart';
import 'widgets/log_panel.dart';
import 'widgets/new_job.dart';
import 'widgets/pipeline_panel.dart';
import 'widgets/presets_view.dart';
import 'widgets/script_lab.dart';
import 'widgets/segments_view.dart';
import 'widgets/server_address_dialog.dart';
import 'widgets/sessions_panel.dart';
import 'widgets/settings_panel.dart';
import 'widgets/update_banner.dart';
import 'widgets/version_label.dart';

// 直连，忽略本机代理环境变量（否则装了代理软件时请求会被发去本地代理端口而失败）。
class _DirectHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    return super.createHttpClient(context)..findProxy = (url) => 'DIRECT';
  }
}

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  MediaKit.ensureInitialized();
  HttpOverrides.global = _DirectHttpOverrides();
  // 渲染异常时别给用户一块空白：显示可读的错误（release 模式默认吞掉异常，现场就只剩"啥都没有"）。
  ErrorWidget.builder = (details) => Material(
    color: const Color(0xFFFFF7F7),
    child: Padding(
      padding: const EdgeInsets.all(12),
      child: SelectableText(
        '界面渲染出错（把这段发给开发）：\n${details.exception}\n\n${details.stack ?? ""}',
        style: const TextStyle(fontSize: 11, color: Color(0xFFB3261E)),
      ),
    ),
  );
  runApp(const V2App());
}

class V2App extends StatelessWidget {
  const V2App({super.key});
  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'H3 剧情工作台 v2',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF35506B)), useMaterial3: true),
      home: const WorkbenchPage(),
    );
  }
}

class WorkbenchPage extends StatefulWidget {
  const WorkbenchPage({super.key});
  @override
  State<WorkbenchPage> createState() => _WorkbenchPageState();
}

class _WorkbenchPageState extends State<WorkbenchPage> {
  String _base = kDefaultBase;
  String _baseToken = ''; // 服务端访问令牌（客户端本地；对应 settings.security.apiToken）
  String _baseSource = kSourceDefault;
  String _baseNote = '';
  List<String> _recent = [];
  late Api _api = Api(_base);

  List<Job> _jobs = [];
  bool _jobsLoading = false;
  String _jobsError = '';
  // 连续失败次数（用户 2026-11-28）：偶发一次网络失败不立刻把列表打成「断开连接」，
  //   连续 3 次（≈15 秒）才算真的断；成功一次就清零。
  int _jobsFailures = 0;
  String _dir = '';
  Job? _selectedJob;

  List<AgentInfo> _agents = [];
  bool _agentsLoading = false;
  String _agentsError = '';
  String? _selectedAgent;

  List<SessionEntry> _entries = [];
  bool _entriesLoading = false;
  String _entriesError = '';

  // 流水线状态（agent 分组 + 段循环）：展开/收起记在客户端，数据每轮静默刷新。
  PipelineStatus? _pipeline;
  bool _pipelineLoading = false;
  String _pipelineError = '';
  String _pipelineSig = '';
  bool _pipelineExpanded = true;

  // 实时输出（正文/思考尾部）：任务在跑时每秒拉一次。用 ValueNotifier 只让面板内部重建，
  // 不整页 setState（1 秒一次的整页重建会闪、会丢滚动位置）。
  final ValueNotifier<LiveSnapshot?> _live = ValueNotifier<LiveSnapshot?>(null);
  String _liveSig = '';
  bool _liveFetching = false;

  // 服务端推送（SSE）：Web 端任务 busy 时优先用推送；桌面端 / 打开失败 / 连续出错自动回退 400ms 轮询。
  // 两者**二选一**（_liveStream 或 _liveRetryTimer 存在时不做轮询），避免双倍请求。
  LiveStream? _liveStream;
  StreamSubscription<Map<String, dynamic>>? _liveSub;
  Timer? _liveRetryTimer;
  int _liveGen = 0; // 连接代次：切换任务/关闭后，旧连接的回调一律忽略（防止重复连接、泄漏）
  int _liveFailures = 0; // 连续失败次数（收到有效帧即清零）
  bool _liveSseDisabled = false; // 本次任务运行内已放弃 SSE（连续失败 ≥3 次）

  // 结构签名：签名没变就不 setState（不重建整棵树）。
  String _jobsSig = '';
  String _agentsSig = '';
  String _entriesSig = '';

  bool _creating = false;

  // 在线升级：更新信息 + 已被「以后再说」忽略的版本号（唯一来源）。
  UpdateInfo? _update;
  String _dismissedVersion = '';
  Timer? _updateTimer;

  // 真实版本与运行路径（唯一来源：update.dart）＋ 更新未生效自检结论。
  ClientVersion? _clientVersion;
  String _exePath = '';
  bool _devBuild = false;
  UpdateSelfCheck? _selfCheck;

  Timer? _timer;
  Timer? _liveTimer;

  @override
  void initState() {
    super.initState();
    // 先把本地保存的服务端地址读出来生效，再拉数据（否则会先按默认地址白连一次）。
    _initAddress();
    _timer = Timer.periodic(const Duration(seconds: 5), (_) => _loadJobs(quiet: true));
    // 实时输出：优先用服务端推送（SSE）；Web 端不可用/连续失败时才走这里的 400ms 轮询回退。
    // 任务不在跑时 _loadLive 直接返回，不会空打接口。
    _liveTimer = Timer.periodic(const Duration(milliseconds: 400), (_) => _loadLive());
    _updateTimer = Timer.periodic(kUpdateCheckInterval, (_) => _checkUpdate());
  }

  // 启动时读取本地保存的地址：没保存过/非法 → 默认地址并**如实说明**；读到就立刻用它连。
  Future<void> _initAddress() async {
    // 先读真实版本 / 运行路径 / 自检更新是否生效（唯一来源：update.dart），再连数据。
    await _loadVersion();
    final st = await loadServerAddress();
    if (!mounted) return;
    setState(() {
      _base = st.current;
      _baseToken = st.token;
      _baseSource = st.source;
      _baseNote = st.note;
      _recent = st.recent;
      _api = Api(_base, token: _baseToken);
    });
    debugPrint('[v2-client] 服务端地址：${st.current}（来源：${sourceLabelOf(st.source)}）'
        '${st.note.isEmpty ? '' : ' — ${st.note}'}');
    // 桌面端：配置为 spawn 时，服务端没开就自动拉起（Web 端不适用，会直接返回 skipped）。
    final launch = await ensureServerRunning(st);
    if (launch.status == 'spawned' || launch.status == 'failed') {
      debugPrint('[v2-client] 自动拉起服务端：${launch.status}${launch.message.isEmpty ? '' : ' — ${launch.message}'}');
    }
    // 首次启动快速设置：服务端 settings.setup.done == false 时弹出（老用户迁移默认 true，不打扰）。
    try {
      final s = await _api.getSettings();
      final settings = Map<String, dynamic>.from((s['settings'] as Map?) ?? const {});
      final setup = Map<String, dynamic>.from((settings['setup'] as Map?) ?? const {});
      if (setup['done'] != true && mounted) {
        await showFirstRunWizard(context, _api);
      }
    } catch (e) {
      debugPrint('[v2-client] 读取首次设置状态失败（跳过向导）：$e');
    }
    await _loadJobs(autoSelectFirst: true);
    // 启动后检查一次更新；之后每 kUpdateCheckInterval（6 小时）检查一次。
    _checkUpdate();
  }

  // 启动读真实版本（exe 版本资源，唯一来源 update.dart）＋运行路径，并自检「上次更新到底生效没有」。
  // 拿不到真实版本 → 如实「版本未知」；更新没生效 / 在跑开发构建 → 如实提示（绝不静默）。
  Future<void> _loadVersion() async {
    final info = await loadStartupVersionInfo();
    if (!mounted) return;
    setState(() {
      _clientVersion = info.version;
      _exePath = info.exePath;
      _devBuild = info.devBuild;
      _selfCheck = info.selfCheck;
    });
    final shownExe = info.exePath.isEmpty ? (kIsWeb ? '浏览器（Web 版）' : '') : info.exePath;
    debugPrint('[v2-client] 真实版本：${info.version.display}（来源：${info.version.source}'
        '${info.version.note.isEmpty ? '' : ' — ${info.version.note}'}）；运行文件：$shownExe；开发构建=${info.devBuild}');
    if (info.selfCheck.message.isNotEmpty) debugPrint('[v2-client] ${info.selfCheck.message}');
  }

  @override
  void dispose() {
    _timer?.cancel();
    _liveTimer?.cancel();
    _updateTimer?.cancel();
    _stopLiveStream();
    _live.dispose();
    super.dispose();
  }

  // quiet=true（定时轮询）：不显示 loading、不变就不 setState（这就是"不闪"的关键）。
  Future<void> _loadJobs({bool autoSelectFirst = false, bool quiet = false}) async {
    if (!quiet) setState(() => _jobsLoading = true);
    try {
      final res = await _api.jobs();
      // 闹钟式提醒（唯一入口）：把所有任务里"待确认的工序"gateId 汇总交给 AlarmService——
      // 有未确认的就循环响（不在电脑前也听得到），全部处理完自动停（见 lib/alarm.dart）。
      final pendingGateIds = <String>[];
      // 总控**停下且需要你**＝不只是"待确认卡"（用户 2026-10-23：总控停下没有任何声音）。
      //   暂停/提问/等方向/异常退出/失败停下/升级——都要响一声；用 `stopReason.at` 做键，同一次停下只响一次。
      const needsYou = {
        'awaiting-confirm', 'awaiting-pause', 'awaiting-answer', 'awaiting-direction',
        'crashed', 'stopped', 'escalated',
      };
      for (final j in res.jobs) {
        for (final g in j.gates) {
          if (g.pending) pendingGateIds.add(g.gateId);
        }
        final code = j.stopReason?.code ?? '';
        final at = j.stopReason?.at ?? '';
        if (needsYou.contains(code)) pendingGateIds.add('$code:${j.id}:$at');
      }
      await AlarmService.instance.update(pendingGateIds);
      Job? next = _selectedJob;
      if (next != null) {
        final keepId = next.id;
        final found = res.jobs.where((j) => j.id == keepId).toList();
        next = found.isNotEmpty ? found.first : next;
      } else if (autoSelectFirst && res.jobs.isNotEmpty) {
        next = res.jobs.first;
      }
      final sig = jobsSignature(res.jobs);
      final selectionChanged = next?.id != _selectedJob?.id;
      if (sig != _jobsSig || selectionChanged || !quiet) {
        setState(() {
          _jobs = res.jobs;
          _dir = res.dir;
          _jobsError = '';
          _jobsLoading = false;
          _selectedJob = next;
          _jobsSig = sig;
        });
        debugPrint('[v2-client] /api/jobs -> ${res.count} 个任务（变化=${sig != _jobsSig ? "是" : "否"}，本轮${quiet ? "静默" : "全量"}轮询）');
        if (next != null) {
          final segs = next.segments.map((s) => '#${s.index}:${s.stage}').join(', ');
          debugPrint('[v2-client] 选中 ${next.id}：${next.segments.length} 段 [$segs]，${next.videoCount} 段已出片');
        }
        // 选中任务变了（含任务被删后自动换选）：关掉旧任务的推送连接并清掉旧数据。
        if (selectionChanged) _resetLiveStream();
      }
      _jobsFailures = 0;
      if (_jobsError.isNotEmpty) setState(() => _jobsError = '');
      if (_selectedJob != null) await _loadAgents(_selectedJob!.id, quiet: quiet);
      if (_selectedJob != null) await _loadPipeline(_selectedJob!.id, quiet: quiet);
    } on ApiException catch (e) {
      debugPrint('[v2-client] /api/jobs 失败：${e.message}');
      _jobsFailures += 1;
      // 静默轮询的单次失败先不报错（保留上一份列表）；连续 3 次才显示断开。
      if (!quiet || _jobsFailures >= 3) {
        setState(() {
          _jobsError = e.message;
          _jobsLoading = false;
        });
      }
    }
  }

  Future<void> _loadAgents(String jobId, {bool quiet = false}) async {
    if (!quiet) setState(() => _agentsLoading = true);
    try {
      final res = await _api.sessions(jobId);
      String? sel = _selectedAgent;
      if (sel == null || !res.agents.any((a) => a.id == sel)) {
        sel = res.agents.isNotEmpty ? res.agents.first.id : null;
      }
      final sig = agentsSignature(res.agents);
      if (sig != _agentsSig || sel != _selectedAgent || !quiet) {
        setState(() {
          _agents = res.agents;
          _agentsError = '';
          _agentsLoading = false;
          _selectedAgent = sel;
          _agentsSig = sig;
        });
        debugPrint('[v2-client] sessions($jobId) -> ${res.count} 个 agent：${res.agents.map((a) => '${a.id}(${a.entries})').join(', ')}');
      }
      // 会话流：**只在条数变化时**重拉（避免每 5 秒重刷导致闪烁）。
      if (sel != null) {
        final info = res.agents.where((a) => a.id == sel).toList();
        final count = info.isNotEmpty ? info.first.entries : -1;
        if (count != _entries.length || !quiet) {
          await _loadEntries(jobId, sel, quiet: quiet);
        }
      }
    } on ApiException catch (e) {
      setState(() {
        _agents = [];
        _agentsError = e.message;
        _agentsLoading = false;
        _selectedAgent = null;
        _entries = [];
        _entriesSig = '';
      });
    }
  }

  // 流水线状态（agent 分组 + 段循环）：只读；签名没变不 setState（5 秒轮询不闪）。
  Future<void> _loadPipeline(String jobId, {bool quiet = false}) async {
    if (!quiet) setState(() => _pipelineLoading = true);
    try {
      final status = await _api.pipeline(jobId);
      final sig = status.signature;
      if (sig != _pipelineSig || !quiet) {
        setState(() {
          _pipeline = status;
          _pipelineError = '';
          _pipelineLoading = false;
          _pipelineSig = sig;
        });
      } else if (_pipelineLoading) {
        setState(() => _pipelineLoading = false);
      }
    } on ApiException catch (e) {
      setState(() {
        _pipelineError = e.message;
        _pipelineLoading = false;
      });
      debugPrint('[v2-client] pipeline($jobId) 失败：${e.message}');
    }
  }

  // 实时输出调度：任务 busy 时优先用服务端推送（SSE），平台不支持 / 打开失败 / 连续出错才回退 400ms 轮询。
  // 两者**二选一**（SSE 连接或重连等待期间不轮询），避免双倍请求。
  // 失败（接口没部署/超时）不弹错、不影响流水线——保留上一次的数据原样显示。
  Future<void> _loadLive() async {
    final job = _selectedJob;
    if (job == null) return;
    final busy = _pipeline?.busy ?? job.running;
    if (!busy) {
      // 任务停下：关连接并清退避状态；下次开始跑时重新尝试推送。
      if (_liveStream != null || _liveRetryTimer != null) _stopLiveStream();
      _liveFailures = 0;
      _liveSseDisabled = false;
      return;
    }
    // SSE 已接管或正在等待重连：不要再轮询。
    if (_liveStream != null || _liveRetryTimer != null) return;
    if (!_liveSseDisabled) {
      final stream = openLiveStream(_api.liveStreamUri(job.id).toString());
      if (stream != null) {
        _attachLiveStream(job.id, stream);
        return;
      }
      // 平台不支持（桌面端）或打开失败：本次运行直接走轮询。
      _liveSseDisabled = true;
    }
    await _pollLive(job);
  }

  // 回退路径：原有 400ms 轮询（保留；SSE 不可用时才走这里）。
  Future<void> _pollLive(Job job) async {
    if (_liveFetching) return;
    _liveFetching = true;
    try {
      final snap = await _api.live(job.id);
      if (!mounted || snap == null || _selectedJob?.id != job.id) return;
      // 内容没变就不通知（面板不重建、不闪）。
      if (snap.signature != _liveSig) {
        _liveSig = snap.signature;
        _live.value = snap;
      }
    } finally {
      _liveFetching = false;
    }
  }

  // 接上一条 SSE 连接：每帧是**完整快照**（整帧替换）；签名没变就不通知面板。
  void _attachLiveStream(String jobId, LiveStream stream) {
    final gen = ++_liveGen;
    _liveStream = stream;
    debugPrint('[v2-client] 实时推送已连接：$jobId');
    _liveSub = stream.events.listen(
      (data) {
        if (gen != _liveGen || !mounted) return;
        if (data['ok'] == false) return;
        final frameJob = (data['jobId'] ?? '').toString();
        if (frameJob.isNotEmpty && frameJob != jobId) return;
        final snap = LiveSnapshot.fromJson(data);
        _liveFailures = 0; // 收到有效帧：连续失败清零
        if (snap.signature != _liveSig) {
          _liveSig = snap.signature;
          _live.value = snap;
        }
      },
      onError: (_) => _onLiveStreamError(jobId, gen),
      onDone: () => _onLiveStreamError(jobId, gen),
    );
  }

  // SSE 断线：任务仍 busy 时隔 2 秒重连，失败越多退避越长（4 秒、8 秒…最长 10 秒）；
  // 连续失败 ≥3 次 → 放弃推送、切回 400ms 轮询（不无限重连）。
  void _onLiveStreamError(String jobId, int gen) {
    if (gen != _liveGen) return; // 旧连接/已主动关闭：忽略
    _liveGen++; // 同一次断线只处理一次（onError 与 onDone 不重复触发）
    _disposeLiveStream();
    if (!mounted) return;
    final job = _selectedJob;
    if (job == null || job.id != jobId) return;
    final busy = _pipeline?.busy ?? job.running;
    if (!busy) return;
    _liveFailures++;
    if (_liveFailures >= 3) {
      _liveSseDisabled = true;
      debugPrint('[v2-client] 实时推送连续失败 $_liveFailures 次，回退 400ms 轮询');
      return;
    }
    final delayMs = math.min(10000, 2000 * (1 << (_liveFailures - 1)));
    debugPrint('[v2-client] 实时推送断开（第 $_liveFailures 次），${delayMs ~/ 1000} 秒后重连');
    _liveRetryTimer = Timer(Duration(milliseconds: delayMs), () {
      _liveRetryTimer = null;
      if (!mounted) return;
      final cur = _selectedJob;
      if (cur == null || cur.id != jobId) return;
      if (!(_pipeline?.busy ?? cur.running)) return;
      final stream = openLiveStream(_api.liveStreamUri(jobId).toString());
      if (stream == null) {
        _liveSseDisabled = true;
        return;
      }
      _attachLiveStream(jobId, stream);
    });
  }

  // 只释放当前连接（不动重连定时器/失败计数）。
  void _disposeLiveStream() {
    final sub = _liveSub;
    _liveSub = null;
    unawaited(sub?.cancel());
    final stream = _liveStream;
    _liveStream = null;
    stream?.close();
  }

  // 关掉推送：作废旧回调 + 取消重连定时器 + 关闭连接（幂等）。
  void _stopLiveStream() {
    _liveGen++;
    _liveRetryTimer?.cancel();
    _liveRetryTimer = null;
    _disposeLiveStream();
  }

  // 切换任务 / 删除任务 / 换服务端地址：整体复位，下一轮允许重新尝试推送。
  void _resetLiveStream() {
    _stopLiveStream();
    _liveFailures = 0;
    _liveSseDisabled = false;
    _liveFetching = false;
    _live.value = null;
    _liveSig = '';
  }

  Future<void> _loadEntries(String jobId, String agent, {bool quiet = false}) async {
    if (!quiet) setState(() => _entriesLoading = true);
    try {
      final res = await _api.session(jobId, agent);
      final sig = entriesSignature(res.entries);
      if (sig != _entriesSig || !quiet) {
        setState(() {
          _entries = res.entries;
          _entriesError = '';
          _entriesLoading = false;
          _entriesSig = sig;
        });
      }
      debugPrint('[v2-client] session($jobId/$agent) -> ${res.entries.length} 条消息（变化=${sig != _entriesSig ? "是" : "否"}）');
    } on ApiException catch (e) {
      setState(() {
        _entries = [];
        _entriesError = e.message;
        _entriesLoading = false;
      });
    }
  }

  void _selectJob(Job job) {
    _resetLiveStream();
    setState(() {
      _selectedJob = job;
      _selectedAgent = null;
      _agents = [];
      _entries = [];
      _agentsSig = '';
      _entriesSig = '';
      _pipeline = null;
      _pipelineSig = '';
      _live.value = null;
      _liveSig = '';
    });
    _loadAgents(job.id, quiet: false);
    _loadPipeline(job.id, quiet: false);
  }

  void _selectAgent(AgentInfo a) {
    setState(() => _selectedAgent = a.id);
    final job = _selectedJob;
    if (job != null) _loadEntries(job.id, a.id, quiet: false);
  }

  Future<void> _refreshAll() async {
    await _loadJobs();
    final job = _selectedJob;
    final agent = _selectedAgent;
    if (job != null && agent != null) await _loadEntries(job.id, agent, quiet: false);
  }

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message), duration: const Duration(seconds: 8)));
  }

  // 新建任务：表单 → POST /api/jobs（可带从资产集选中的素材 id）→（可选）上传本地参考图 → 立刻进入该任务视图。
  // initialPresetId：从「任务集」窗口点「用这个任务集新建任务」传进来（打开即预填）。
  Future<void> _openNewJob({String? initialPresetId}) async {
    final req = await showDialog<NewJobRequest>(
      context: context,
      builder: (_) => NewJobDialog(api: _api, initialPresetId: initialPresetId),
    );
    if (req == null || !mounted) return;
    setState(() => _creating = true);
    try {
      final res = await _api.createJob(name: req.name, story: req.story, storyStartTime: req.storyStartTime, assetIds: req.assetIds, presetId: req.presetId, audioAssetIds: req.audioAssetIds, styleGuide: req.styleGuide, reuseScenes: req.reuseScenes);
      final jobId = res.jobId;
      var note = '';
      note += req.storyStartTime.isEmpty ? '；正文起始时间：未指定（不会默认昼夜）' : '；正文起始时间：${req.storyStartTime}';
      note += req.reuseScenes ? '；场景白模：允许复用缓存' : '；场景白模：本任务重新建模';
      if (req.audioAssetIds.isNotEmpty) {
        final names = req.audioAssetNames.isEmpty ? req.audioAssetIds : req.audioAssetNames;
        note += '；音频参考 ${req.audioAssetIds.length} 条：${names.join('、')}（随任务集带上，出片按顺序挂 ref_audio_0/1/2）';
      }
      if (req.files.isNotEmpty) {
        try {
          final names = await _api.uploadRefs(jobId, req.files);
          note += '；本地参考图已落盘 ${names.length} 张：${names.join('、')}';
        } on ApiException catch (e) {
          note += '；本地参考图上传失败（任务已建）：${e.message}';
        }
      }
      if (res.assets.isNotEmpty) {
        note += '；引用了 ${res.assets.length} 张资产集素材：${res.assets.map((a) => a['name']).join('、')}';
      }
      if (res.missingAssets.isNotEmpty) {
        note += '；有 ${res.missingAssets.length} 个素材 id 找不到：${res.missingAssets.join('、')}';
      }
      await _loadJobs();
      final created = _jobs.where((j) => j.id == jobId).toList();
      if (created.isNotEmpty) _selectJob(created.first);
      debugPrint('[v2-client] 新建任务 -> $jobId$note');
      _snack('已新建任务 $jobId，总控已开始跑$note');
    } on ApiException catch (e) {
      debugPrint('[v2-client] 新建任务失败：${e.message}');
      _snack('新建任务失败：${e.message}');
    } finally {
      if (mounted) setState(() => _creating = false);
    }
  }

  // 取消任务：POST /api/jobs/<id>/cancel（服务端如实返回；不假装已停）。
  Future<void> _cancelJob() async {
    final job = _selectedJob;
    if (job == null) return;
    try {
      final res = await _api.cancelJob(job.id);
      final running = res['running'] == true;
      final note = (res['note'] ?? '').toString();
      debugPrint('[v2-client] 取消 ${job.id} -> running=$running $note');
      _snack(running ? '已发出取消信号：$note' : (note.isEmpty ? '该任务当前没有在跑的总控' : note));
      await _refreshAll();
    } on ApiException catch (e) {
      debugPrint('[v2-client] 取消失败：${e.message}');
      _snack('取消失败：${e.message}');
    }
  }

  // 删除任务：DELETE /api/jobs/<id>（服务端**直接删除、不归档、不可恢复**；正在跑 → 服务端拒绝并说明）。
  Future<void> _deleteJob(Job job) async {
    try {
      final res = await _api.deleteJob(job.id);
      final note = (res['note'] ?? '').toString();
      debugPrint('[v2-client] 删除 ${job.id}（直接删除、不可恢复）');
      _snack(note.isEmpty ? '已删除任务 ${job.id}' : note);
      if (_selectedJob?.id == job.id) {
        _resetLiveStream();
        setState(() {
          _selectedJob = null;
          _selectedAgent = null;
          _agents = [];
          _entries = [];
          _agentsSig = '';
          _entriesSig = '';
          _pipeline = null;
          _pipelineSig = '';
          _live.value = null;
          _liveSig = '';
        });
      }
      await _loadJobs(autoSelectFirst: true);
    } on ApiException catch (e) {
      debugPrint('[v2-client] 删除失败：${e.message}');
      _snack('删除失败：${e.message}');
    }
  }

  // 打开「设置」面板：读当前值、能改、能保存（保存结果如实提示）；含同名「服务端地址」入口。
  Future<void> _openSettings() async {
    await showDialog<void>(
      context: context,
      builder: (_) => SettingsDialog(
        api: _api,
        serverAddress: _base,
        serverSource: _baseSource,
        onEditServerAddress: _editServer,
      ),
    );
  }

  // 打开「资产集」：全局素材库（上传/编辑/删除/引用关系）+ 本任务的「任务参考图」（只读、可收纳进素材库）。
  Future<void> _openAssets() async {
    await showDialog<void>(context: context, builder: (_) => AssetLibraryDialog(api: _api, jobId: _selectedJob?.id));
  }

  // 打开「画布」：四区看该任务已完成的东西（文本类 / 素材类 / 3D 预演类 / 草稿成片类）。
  // 画布只读、自带 5 秒轮询；关掉即回任务视图，不影响总控。
  Future<void> _openCanvas() async {
    final job = _selectedJob;
    if (job == null) {
      _snack('请先选择一个任务，再打开它的产物集');
      return;
    }
    await Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => CanvasPage(api: _api, jobId: job.id),
    ));
  }

  // 打开「只读助理」：随时问当前情况/某段为什么没过；服务端无工具、只读（见 lib/assistant.js）。
  Future<void> _openAssistant() async {
    await showDialog<void>(
      context: context,
      builder: (_) => AssistantDialog(api: _api, jobId: _selectedJob?.id),
    );
  }

  // 打开「剧本化」：独立流程（章节事件 → 骨架 → 策略 → 逐集剧本），与视频流水线完全分开。
  Future<void> _openScriptLab() async {
    await showDialog<void>(context: context, builder: (_) => ScriptLabDialog(api: _api));
  }

  // 打开「任务集」：可复用的一套「原文 ＋ 图 id（＋起始时间）」——列表/改名/编辑原文/改图/删除 + 用这个任务集新建任务。
  // 「用这个任务集新建任务」→ 关掉本窗口、打开「新建任务」并预填（同一个新建流程，不另写一份）。
  Future<void> _openPresets() async {
    final presetId = await showDialog<String>(
      context: context,
      builder: (_) => PresetLibraryDialog(
        api: _api,
        onCreateJobWith: (id) => Navigator.pop(context, id),
        onCreateNew: _createPresetOnly,
      ),
    );
    if (presetId == null || !mounted) return;
    await _openNewJob(initialPresetId: presetId);
  }

  // 「新建任务集」：同一个新建表单，只建任务集、不建任务；保存成功回传新任务集 id（不建任务）。
  Future<String?> _createPresetOnly() async {
    if (!mounted) return null;
    return showDialog<String>(
      context: context,
      builder: (_) => NewJobDialog(api: _api, presetOnly: true),
    );
  }

  // 「用同一套再跑一次」：用该任务的原文＋图新建一个任务并开始（不复制旧任务产物）→ 刷新并选中新任务。
  // 任务列表与任务详情**同一个入口**（唯一一份实现，在 job_actions.rerunJobFlow）。
  Future<void> _rerunJob(Job job) async {
    final newId = await rerunJobFlow(context, _api, job);
    if (newId == null || !mounted) return;
    await _loadJobs();
    final created = _jobs.where((j) => j.id == newId).toList();
    if (created.isNotEmpty) _selectJob(created.first);
  }

  // 打开「待确认」：分步确认闸门（通过 / 让模型改 / 驳回）——总控已停下等人，见 widgets/gates_view.dart。
  Future<void> _openGates() async {
    final job = _selectedJob;
    if (job == null) {
      _snack('请先选择一个任务，再看它的待确认工序');
      return;
    }
    await showGatesDialog(context, api: _api, job: job, onChanged: _refreshAll);
  }

  // 打开「运行日志」：把 log.ndjson 每条事件翻译成中文句子（翻译规则只在 log_mapper.dart）。
  Future<void> _openLog() async {
    final job = _selectedJob;
    if (job == null) {
      _snack('请先选择一个任务，再查看它的运行日志');
      return;
    }
    await showDialog<void>(
      context: context,
      builder: (_) => LogDialog(title: job.id, loader: () => _api.logLines(job.id, tail: 300)),
    );
  }

  // —— 在线升级 ——
  // 「以后再说」按版本号记住：同一版本不再提示；版本变了才再提示。
  bool get _showUpdate => _update != null && shouldPromptUpdate(_update!, _dismissedVersion);

  // 检查更新：先读设置里的「更新：自动检查」开关（手工入口可忽略开关）；
  // 服务端不可达/接口报错只进日志，**不打扰用户**（这不是任务失败）。
  Future<void> _checkUpdate({bool manual = false}) async {
    // Web 版没有安装包/自动更新：跳过（刷新页面即最新）。
    if (kIsWeb) return;
    try {
      var auto = true;
      try {
        final body = await _api.getSettings();
        final update = (body['settings'] as Map?)?['update'];
        if (update is Map && update['autoCheck'] is bool) auto = update['autoCheck'] as bool;
      } catch (_) {
        // 读不到设置就按默认（开）走，仍如实把检查结果记录下来
      }
      if (!auto && !manual) {
        debugPrint('[v2-client] 跳过更新检查：设置里「更新：自动检查」已关闭');
        return;
      }
      final ver = _clientVersion?.forUpdateCheck ?? kClientVersion;
      final info = UpdateInfo.fromJson(await _api.updateCheck(ver));
      final dismissed = await loadDismissedVersion();
      debugPrint('[v2-client] 更新检查：current=$ver'
          '${_clientVersion != null && _clientVersion!.usingFallback ? '（真实版本读不到，用兜底常量）' : ''} '
          'latest=${info.latestVersion} hasUpdate=${info.hasUpdate} note=${info.note}');
      if (mounted) {
        setState(() {
          _update = info;
          _dismissedVersion = dismissed;
        });
      }
    } on ApiException catch (e) {
      debugPrint('[v2-client] 更新检查失败（不影响使用）：${e.message}');
    }
  }

  // 「以后再说」：记住这个版本号（下次同版本不再提示）。
  Future<void> _dismissUpdate() async {
    final version = _update?.latestVersion ?? '';
    if (version.isNotEmpty) await saveDismissedVersion(version);
    if (mounted) setState(() => _dismissedVersion = version);
    debugPrint('[v2-client] 已「以后再说」$version（同版本不再提示）');
  }

  // 「一键更新」：下载到临时目录（显示进度）→ 校验大小/MZ 头 → 静默启动安装器 → 本客户端退出。
  Future<void> _startUpdate() async {
    final info = _update;
    if (info == null) return;
    final launched = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => UpdateProgressDialog(
        info: info,
        runner: (i, onProgress) => runUpdateFlow(
          i,
          base: _base,
          currentVersion: _clientVersion?.real ?? '',
          exePath: _exePath,
          onProgress: onProgress,
        ),
        onOpenFolder: revealUpdateFolder,
        onManualDownload: () => openUpdateUrl('$_base${info.downloadUrl}'),
      ),
    );
    if (launched == true) {
      debugPrint('[v2-client] 安装器已启动，本客户端退出（让安装器完成覆盖，下次启动即新版本）');
      if (!kIsWeb) exit(0);
    }
  }

  // 打开「服务端地址」：与设置面板里的入口**同一份实现**（showServerAddressDialog + server_address.dart）。
  // 保存成功 → 立刻用新地址重连；返回新的地址状态供调用方（设置面板）同步展示。
  Future<ServerAddressState?> _editServer() async {
    final next = await showServerAddressDialog(
      context,
      ServerAddressState(current: _base, source: _baseSource, recent: _recent, note: _baseNote, token: _baseToken),
    );
    if (next == null) return null;
    await _applyBase(next);
    return next;
  }

  // 切换地址：换 Api（地址只有这一份状态）→ 清掉旧地址的数据 → 立刻按新地址重拉（不自动换、不偷偷试）。
  Future<void> _applyBase(ServerAddressState st) async {
    _resetLiveStream();
    setState(() {
      _base = st.current;
      _baseToken = st.token;
      _baseSource = st.source;
      _baseNote = st.note;
      _recent = st.recent;
      _api = Api(_base, token: _baseToken);
      _selectedJob = null;
      _selectedAgent = null;
      _agents = [];
      _entries = [];
      _jobsSig = '';
      _agentsSig = '';
      _entriesSig = '';
      _pipeline = null;
      _pipelineSig = '';
      _live.value = null;
      _liveSig = '';
    });
    debugPrint('[v2-client] 切换服务端地址 -> ${st.current}（来源：${sourceLabelOf(st.source)}）');
    await _loadJobs(autoSelectFirst: true);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final connected = _jobsError.isEmpty;
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 58,
        titleSpacing: 14,
        title: Row(children: [
          Flexible(
            child: VersionLabel(
              clientVersion: _clientVersion ??
                  ClientVersion(real: '', source: 'unknown', note: '正在读取 exe 版本资源…'),
              exePath: _exePath.isEmpty ? (kIsWeb ? '浏览器（Web 版）' : '(读取中…)') : _exePath,
              devBuild: _devBuild,
            ),
          ),
          const SizedBox(width: 14),
          Row(children: [
            Icon(connected ? Icons.link : Icons.link_off, size: 15, color: connected ? Colors.green : scheme.error),
            const SizedBox(width: 5),
            Text('$_base（${sourceLabelOf(_baseSource)}）', style: TextStyle(fontSize: 12, color: connected ? scheme.outline : scheme.error)),
          ]),
          // 顶栏中间空白处放「算力利用率」：两台 ComfyUI 的利用率/空闲比例 + 3080 推理端利用率，
          // 一眼判断出片端跑满没有（数据每 15 秒自动刷新，悬停看 5/60 分钟与当前队列）。
          const SizedBox(width: 20),
          Flexible(flex: 2, child: ComputeUtilizationBar(api: _api)),
        ]),
        actions: [
          FilledButton.tonalIcon(
            onPressed: _creating ? null : _openNewJob,
            icon: _creating
                ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.add, size: 18),
            label: const Text('新建任务'),
          ),
          const SizedBox(width: 6),
          TextButton.icon(onPressed: _openCanvas, icon: const Icon(Icons.dashboard_customize_outlined, size: 18), label: const Text('产物集')),
          TextButton.icon(onPressed: _openAssets, icon: const Icon(Icons.collections_outlined, size: 18), label: const Text('资产集')),
          TextButton.icon(onPressed: _openPresets, icon: const Icon(Icons.bookmark_border, size: 18), label: const Text('任务集')),
          TextButton.icon(onPressed: _openScriptLab, icon: const Icon(Icons.edit_note, size: 18), label: const Text('剧本化')),
          IconButton(icon: const Icon(Icons.support_agent, size: 20), tooltip: '只读助手', onPressed: _openAssistant),
          IconButton(icon: const Icon(Icons.refresh, size: 20), tooltip: '刷新', onPressed: _refreshAll),
          IconButton(icon: const Icon(Icons.receipt_long_outlined, size: 20), tooltip: '运行日志', onPressed: _openLog),
          IconButton(icon: const Icon(Icons.settings_outlined, size: 20), tooltip: '设置', onPressed: _openSettings),
          IconButton(icon: const Icon(Icons.dns_outlined, size: 20), tooltip: '服务端地址', onPressed: _editServer),
          IconButton(icon: const Icon(Icons.system_update_alt, size: 20), tooltip: '检查更新', onPressed: () => _checkUpdate(manual: true)),
          const SizedBox(width: 6),
        ],
      ),
      body: Column(children: [
        // 上次更新没生效 / 版本未知 → 如实一条（**不静默**；版本追上期望后自动消失）。
        if (_selfCheck != null && _selfCheck!.message.isNotEmpty)
          UpdateNoticeBanner(
            message: _selfCheck!.message,
            onOpenFolder: _selfCheck!.installerPath.isEmpty ? null : revealUpdateFolder,
          ),
        // 有新版本 → 顶栏一条不打扰的提示（可「一键更新」或「以后再说」）。
        if (_showUpdate) UpdateBanner(info: _update!, onUpdate: _startUpdate, onLater: _dismissUpdate),
        // 连不上 → 明确显示「正在连的地址 + 错误原因」，并给「换地址重试」（绝不自动偷偷换地址）。
        if (_jobsError.isNotEmpty)
          ConnectionNotice(address: _base, error: _jobsError, onRetry: () => _editServer()),
        // 有工序待确认（分步确认闸门）→ 顶栏一条醒目提示（总控已停下等人；闹钟同时在下响）。
        if (_selectedJob != null && _selectedJob!.pendingGateCount > 0)
          Material(
            color: scheme.tertiaryContainer,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(children: [
                Icon(Icons.pause_circle_outline, size: 20, color: scheme.onTertiaryContainer),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '有 ${_selectedJob!.pendingGateCount} 个工序待你确认（总控已停下等你）',
                    style: TextStyle(color: scheme.onTertiaryContainer, fontWeight: FontWeight.w600),
                  ),
                ),
                FilledButton.icon(onPressed: _openGates, icon: const Icon(Icons.checklist, size: 18), label: const Text('去确认')),
                const SizedBox(width: 4),
              ]),
            ),
          ),
        // 总控**停下等你**（暂停 / 提问）→ 顶栏一条醒目提示（闹钟同时在下响）。
        if (_selectedJob != null && (_selectedJob!.stopReason?.code == 'awaiting-pause' || _selectedJob!.stopReason?.code == 'awaiting-answer'))
          Material(
            color: scheme.tertiaryContainer,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(children: [
                Icon(Icons.pause_circle_outline, size: 20, color: scheme.onTertiaryContainer),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _selectedJob!.stopReason!.code == 'awaiting-pause'
                        ? '总控已暂停，等你说话（可在对话里跟它讨论；点「继续」恢复推进）'
                        : '总控有问题等你回答（在对话里回它）',
                    style: TextStyle(color: scheme.onTertiaryContainer, fontWeight: FontWeight.w600),
                  ),
                ),
              ]),
            ),
          ),
        Expanded(child: Row(children: [
          SizedBox(width: 244, child: JobsList(
            jobs: _jobs,
            selectedId: _selectedJob?.id,
            loading: _jobsLoading,
            error: _jobsError,
            dir: _dir,
            onSelect: _selectJob,
            onRefresh: _refreshAll,
            onDelete: _deleteJob,
            onRerun: _rerunJob,
          )),
          const VerticalDivider(width: 1),
          Expanded(flex: 3, child: SegmentsView(
            job: _selectedJob,
            api: _api,
            dir: _dir,
            loading: _jobsLoading,
            error: _jobsError,
            onCancel: _cancelJob,
            onChanged: _refreshAll,
            onRerun: _rerunJob,
          )),
          const VerticalDivider(width: 1),
          // 右栏＝流水线状态（分组 + 段循环）在上，「智能体会话」在下（用户 2026-10-29 定位置）。
          Expanded(flex: 2, child: Column(children: [
            if (_selectedJob != null)
              PipelinePanel(
                jobId: _selectedJob!.id,
                status: _pipeline,
                live: _live,
                loading: _pipelineLoading,
                error: _pipelineError,
                running: _selectedJob!.running,
                expanded: _pipelineExpanded,
                onToggle: () => setState(() => _pipelineExpanded = !_pipelineExpanded),
                onRefresh: () => _loadPipeline(_selectedJob!.id, quiet: false),
              ),
            Expanded(child: SessionsPanel(
              hasJob: _selectedJob != null,
              agents: _agents,
              selectedAgent: _selectedAgent,
              entries: _entries,
              agentsLoading: _agentsLoading,
              agentsError: _agentsError,
              entriesLoading: _entriesLoading,
              entriesError: _entriesError,
              onSelectAgent: _selectAgent,
              onRefresh: _refreshAll,
              api: _api,
              jobId: _selectedJob?.id,
              jobRunning: _selectedJob?.running ?? false,
              onSent: _refreshAll,
            )),
          ])),
        ])),
      ]),
    );
  }
}
