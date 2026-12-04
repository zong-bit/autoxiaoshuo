// 与 v2 服务端（lib/server.js，默认 8790）通信。
// 读接口只发 GET；写接口只有三个（建任务 / 取消 / 上传参考图）。
// 失败/非 200 一律抛 ApiException（带服务端给的原文），绝不假装成功。
//
// 【URL 构造：**唯一一份实现**＝下面的 `_uri`】——所有要 HTTP 取的资源地址都经它：
//   · 路径按「/」分段、**逐段** `Uri.encodeComponent`（保留 '/' 作分隔符；**不**整串 encodeFull）；
//   · query 的键与值也各自编码；
//   · host 一律用本实例的 `base`（＝客户端当前配置的服务端地址）——任何地方都不硬编码 127.0.0.1。
// 为什么要显式逐段编码：Dart 的 `Uri.parse` 只会把非 ASCII 自动做 UTF-8 百分号编码，
// 但文件名里合法、URL 里有特殊含义的字符（空格 / `#` / `?` / `%` / `&` …）会被当成分隔符或转义，
// 从而把 `/media/<job>/images/foo#1.png` 这类路径切错 → 请求失败或 404。逐段编码可杜绝。
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'models.dart';

class ApiException implements Exception {
  ApiException(this.message);
  final String message;
  @override
  String toString() => message;
}

class JobsResult {
  JobsResult({required this.dir, required this.count, required this.jobs});
  final String dir;
  final int count;
  final List<Job> jobs;
}

class AgentsResult {
  AgentsResult({required this.count, required this.agents});
  final int count;
  final List<AgentInfo> agents;
}

class SessionResult {
  SessionResult({required this.entries, required this.badLines, required this.missing});
  final List<SessionEntry> entries;
  final int badLines;
  final bool missing;
}

// 人工「介入」指令（只读）：GET /api/jobs/<id>/directives 的返回。
class DirectivesResult {
  DirectivesResult({required this.count, required this.pendingCount, required this.items});
  final int count;
  final int pendingCount;
  final List<JobDirective> items;
}

// 分步确认闸门（只读）：GET /api/jobs/<id>/gates 的返回。
class GatesResult {
  GatesResult({required this.pendingCount, required this.items});
  final int pendingCount;
  final List<JobGate> items;
}

class AssetResult {
  AssetResult({required this.count, required this.items, required this.note, this.libraryRefs = const [], this.libraryRefsMissing = const []});
  final int count;
  final List<AssetItem> items;
  final String note;
  final List<Map<String, dynamic>> libraryRefs; // 本任务引用的资产集素材（新建时从素材库选中的）
  final List<String> libraryRefsMissing; // 引用记录里找不到的素材 id（如实）
}

// 资产集（全局素材库）列表（跨任务、与任务解耦）。
class LibraryResult {
  LibraryResult({required this.count, required this.total, required this.truncated, required this.dir, required this.items});
  final int count;
  final int total;
  final bool truncated;
  final String dir;
  final List<LibraryAsset> items;
}

class Api {
  Api(this.base, {this.token = ''});
  String base;
  // 服务端访问令牌（可选）：配置后所有写接口都会带 Authorization: Bearer <token>。
  String token;

  Map<String, String> _headers({bool json = false}) {
    final h = <String, String>{};
    if (json) h['Content-Type'] = 'application/json';
    final t = token.trim();
    if (t.isNotEmpty) h['Authorization'] = 'Bearer $t';
    return h;
  }

  // **复用一个 http.Client**（2026-11-28）：之前每次 `http.get(...)` 都会新建并关闭一个客户端，
  //   等于每次轮询都重新建 TCP 连接——远端（Tailscale）下既慢又容易在连接建立阶段失败。
  //   复用后走 keep-alive；关闭由 dispose() 负责（客户端生命周期内一直用）。
  final http.Client _client = http.Client();
  void dispose() => _client.close();

  // 把「可含多段」的相对路径拆成分段（忽略空段：前导/尾随 '/' 与重复 '//'）。
  static List<String> _segments(String rel) => rel.split('/').where((s) => s.isNotEmpty).toList();

  /// **唯一一份** URL 构造：逐段编码路径（保留 '/'），并编码 query 键值。host 用当前配置的 `base`。
  Uri _uri(List<String> segments, {Map<String, String>? query}) {
    final path = segments.where((s) => s.isNotEmpty).map(Uri.encodeComponent).join('/');
    final q = (query == null || query.isEmpty)
        ? ''
        : '?${query.entries.map((e) => '${Uri.encodeComponent(e.key)}=${Uri.encodeComponent(e.value)}').join('&')}';
    return Uri.parse('$base/$path$q');
  }

  /// 前缀 + 「可含多段相对路径」的便捷形式（如 prefix=['media', jobId]、rel='images/character-老周.png'）。
  Uri _uriRel(List<String> prefix, String rel, {Map<String, String>? query}) =>
      _uri([...prefix, ..._segments(rel)], query: query);

  // 统一的响应解码：非 200 / 非 JSON 一律抛 ApiException（把服务端给的原因原样带出）。
  Map<String, dynamic> _decode(http.Response res) {
    Map<String, dynamic>? body;
    try {
      final decoded = jsonDecode(res.body);
      if (decoded is Map<String, dynamic>) body = decoded;
    } catch (_) {
      body = null;
    }
    if (res.statusCode != 200) {
      throw ApiException(body?['error']?.toString() ?? 'HTTP ${res.statusCode}（服务端未返回可读错误）');
    }
    if (body == null) throw ApiException('服务端返回了非 JSON 内容（HTTP ${res.statusCode}）');
    return body;
  }

  Future<Map<String, dynamic>> _get(Uri uri) async {
    http.Response? res;
    // 瞬断重试一次（远端链路偶发 reset）：只重试网络层失败，不重试 HTTP 非 200。
    for (var attempt = 0; attempt < 2; attempt += 1) {
      try {
        res = await _client.get(uri).timeout(const Duration(seconds: 20));
        break;
      } catch (e) {
        if (attempt == 1) throw ApiException('无法连接服务端 $base：$e');
        await Future<void>.delayed(const Duration(milliseconds: 300));
      }
    }
    return _decode(res!);
  }

  // 读**纯文本**产物（story.txt / prompt.h3.txt 等；/media 只按扩展名放行文本与图片视频）。
  // 非 200 时把服务端给的 JSON 错误原因原样带出（不吞成一句 HTTP 码）。
  Future<String> _getText(Uri uri) async {
    http.Response res;
    try {
      res = await _client.get(uri).timeout(const Duration(seconds: 20));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    if (res.statusCode == 200) return res.body;
    var message = 'HTTP ${res.statusCode}';
    try {
      final decoded = jsonDecode(res.body);
      if (decoded is Map && decoded['error'] != null) message = decoded['error'].toString();
    } catch (_) {
      // 响应不是 JSON：保留 HTTP 码
    }
    throw ApiException(message);
  }

  Future<Map<String, dynamic>> _postJson(Uri uri, Map<String, dynamic> payload) async {
    http.Response res;
    try {
      res = await _client.post(uri, headers: _headers(json: true), body: jsonEncode(payload)).timeout(const Duration(seconds: 60));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    return _decode(res);
  }

  Future<Map<String, dynamic>> _putJson(Uri uri, Map<String, dynamic> payload) async {
    http.Response res;
    try {
      res = await _client.put(uri, headers: _headers(json: true), body: jsonEncode(payload)).timeout(const Duration(seconds: 60));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    return _decode(res);
  }

  Future<Map<String, dynamic>> _patchJson(Uri uri, Map<String, dynamic> payload) async {
    http.Response res;
    try {
      res = await _client.patch(uri, headers: _headers(json: true), body: jsonEncode(payload)).timeout(const Duration(seconds: 60));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    return _decode(res);
  }

  Future<Map<String, dynamic>> _delete(Uri uri) async {
    http.Response res;
    try {
      res = await _client.delete(uri, headers: _headers()).timeout(const Duration(seconds: 60));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    return _decode(res);
  }

  Future<JobsResult> jobs() async {
    final body = await _get(_uri(['api', 'jobs']));
    final raw = (body['jobs'] as List?) ?? const [];
    // **不是任务的目录不进任务列表**：`_` 开头（`_assets` 资产集 / `_presets` 任务集 / `_scene3d` 跨任务白模缓存）、
    //   `scr-` 开头（剧本化项目）。服务端已按同一口径过滤，这里兜一层（连老服务端也不会把 `_scene3d` 当任务显示）。
    final jobs = raw
        .map((e) => Job.fromJson(Map<String, dynamic>.from(e as Map)))
        .where((j) => !j.id.startsWith('_') && !j.id.startsWith('scr-'))
        .toList();
    return JobsResult(
      dir: (body['dir'] ?? '').toString(),
      count: jobs.length,
      jobs: jobs,
    );
  }

  // 单个任务详情（与列表同一份数据源）。
  Future<Job> job(String jobId) async {
    final body = await _get(_uri(['api', 'jobs', jobId]));
    final raw = body['job'];
    if (raw is! Map) throw ApiException('服务端未返回 job 详情（$jobId）');
    return Job.fromJson(Map<String, dynamic>.from(raw));
  }

  // 原始日志尾部（供联调/排障；界面不直接展示原始 JSON）。
  Future<Map<String, dynamic>> log(String jobId, {int tail = 100}) async {
    return _get(_uri(['api', 'jobs', jobId, 'log'], query: {'tail': '$tail'}));
  }

  // 工作台「agent 分组 + 段循环」状态（只读）：GET /api/jobs/<id>/pipeline。
  Future<PipelineStatus> pipeline(String jobId) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'pipeline']));
    return PipelineStatus.fromJson(body);
  }

  // 实时输出（只读）：GET /api/jobs/<id>/live。
  // 这个接口可能尚未部署（404）或偶发超时——**不把错误抛到界面**：失败返回 null，
  // 由调用方决定"没有实时数据就保持原样"，不能让流水线整块报错。
  // tail=400：界面只显示最后几十个字，传全量（每 agent 8000+8000）会让每秒轮询变成上百 KB、反而卡。
  Future<LiveSnapshot?> live(String jobId) async {
    try {
      final body = await _get(_uri(['api', 'jobs', jobId, 'live'], query: {'tail': '400'}));
      return LiveSnapshot.fromJson(body);
    } on ApiException {
      return null;
    }
  }

  // 实时输出的服务端推送（SSE）：GET /api/jobs/<id>/live/stream。
  // 只给 Web 端 EventSource 当 URL 用；桌面端不用（由 live_stream_stub 返回 null → 回退轮询）。
  Uri liveStreamUri(String jobId) => _uri(['api', 'jobs', jobId, 'live', 'stream']);

  Future<AgentsResult> sessions(String jobId) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'sessions']));
    final raw = (body['agents'] as List?) ?? const [];
    return AgentsResult(
      count: (body['count'] as num?)?.toInt() ?? raw.length,
      agents: raw.map((e) => AgentInfo.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Future<SessionResult> session(String jobId, String agent) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'sessions', agent]));
    final raw = (body['entries'] as List?) ?? const [];
    final bad = (body['badLines'] as List?) ?? const [];
    return SessionResult(
      entries: raw.map((e) => SessionEntry.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      badLines: bad.length,
      missing: body['missing'] == true,
    );
  }

  // 人↔总控的**对话**消息（只读）：GET /api/jobs/<id>/conversation → conversation.jsonl。
  // 与「介入指令」不同：这里是**对话线程**（你说的话 + 总控每轮的回答），用于右侧的对话窗口。
  Future<List<ConvMessage>> conversation(String jobId, {int limit = 500}) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'conversation'], query: {'limit': '$limit'}));
    final raw = (body['messages'] as List?) ?? const [];
    return raw.map((e) => ConvMessage.fromJson(Map<String, dynamic>.from(e as Map))).toList();
  }

  // —— 写接口（三个）——
  // 建任务：POST /api/jobs → 返回服务端生成的 jobId（总控已异步启动）。
  // assetIds：从资产集选中的素材（服务端会**复制**进该任务 uploads/，并回传实际引用清单）。
  // audioAssetIds：资产集里的「音频参考」素材 id（可选，**最多 3 条**，H3 的 ref_audios 上限）
  //   → 服务端逐条复制进 uploads/ 并写 jobSettings.audioRefs（出片时按顺序挂 ref_audio_0/1/2）。
  // 注：用户角色表**不在这里传**——它挂在任务集（presetId）上，服务端会从该任务集自动带出。
  Future<({String jobId, String storyStartTime, List<Map<String, dynamic>> assets, List<String> missingAssets})> createJob({
    required String name,
    required String story,
    String storyStartTime = '',
    List<String> assetIds = const [],
    String presetId = '',
    List<String> audioAssetIds = const [],
    String styleGuide = '',
    bool reuseScenes = true,
  }) async {
    final payload = <String, dynamic>{'name': name, 'story': story, 'storyStartTime': storyStartTime, 'assetIds': assetIds, 'presetId': presetId, 'audioAssetIds': audioAssetIds, 'styleGuide': styleGuide, 'reuseScenes': reuseScenes};
    final body = await _postJson(_uri(['api', 'jobs']), payload);
    final jobId = (body['jobId'] ?? '').toString();
    if (jobId.isEmpty) throw ApiException('服务端未返回 jobId（无法进入该任务视图）');
    final assets = ((body['assets'] as List?) ?? const []).map((e) => Map<String, dynamic>.from(e as Map)).toList();
    final missing = ((body['missingAssets'] as List?) ?? const []).map((e) => e.toString()).toList();
    return (jobId: jobId, storyStartTime: (body['storyStartTime'] ?? '').toString(), assets: assets, missingAssets: missing);
  }

  // 从当前状态接着跑（续跑）：POST /api/jobs/<id>/resume（正在跑 → 服务端 409 如实拒绝）。
  Future<Map<String, dynamic>> resumeJob(String jobId) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'resume']), {});

  // 人工「介入」：POST /api/jobs/<id>/directives（落盘一条指令，下一轮总控输入带上）。
  Future<Map<String, dynamic>> addDirective(String jobId, String text) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'directives']), {'text': text});

  // 总体风格指导（任务级权威）：PUT /api/jobs/<id>/styleGuide（运行中也能改，下一轮生效）。
  Future<Map<String, dynamic>> setStyleGuide(String jobId, String text) async =>
      _putJson(_uri(['api', 'jobs', jobId, 'styleGuide']), {'text': text});

  // 读总体风格指导（只读）：GET /api/jobs/<id>/styleGuide → present/chars/text。
  Future<Map<String, dynamic>> styleGuide(String jobId) async =>
      await _get(_uri(['api', 'jobs', jobId, 'styleGuide']));

  // 读人工「介入」指令（**只读**）：GET /api/jobs/<id>/directives → 已落盘的指令（含是否已消费）。
  // 「介入」聊天窗的「你」侧数据源＝这里 + conductor 会话（导演侧）在客户端按时间合并；服务端不新增接口。
  Future<DirectivesResult> directives(String jobId) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'directives']));
    final raw = (body['directives'] as List?) ?? const [];
    return DirectivesResult(
      count: (body['count'] as num?)?.toInt() ?? raw.length,
      pendingCount: (body['pendingCount'] as num?)?.toInt() ?? 0,
      items: raw.map((e) => JobDirective.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  // 读待确认卡（**只读**）：GET /api/jobs/<id>/gates → 分步确认的待确认卡列表。
  Future<GatesResult> gates(String jobId) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'gates']));
    final raw = (body['gates'] as List?) ?? const [];
    return GatesResult(
      pendingCount: (body['pendingCount'] as num?)?.toInt() ?? 0,
      items: raw.map((e) => JobGate.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  // 对某张待确认卡做决定：POST /api/jobs/<id>/gates/<gateId>/decide
  //   decision ∈ approve（通过）/ revise（让模型改）/ reject（驳回）；note＝批注原文。
  Future<Map<String, dynamic>> decideGate(String jobId, String gateId, {required String decision, String note = ''}) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'gates', gateId, 'decide']), {'decision': decision, 'note': note});

  // 任务级设置（正文起始时间）：PUT /api/jobs/<id>/settings（运行中/停下后都能改）。
  // 注：音频参考**不在任务级设置里**——它属于「任务集」（新建任务时随任务集带上），见 createJob/createPreset。
  Future<Map<String, dynamic>> putJobSettings(String jobId, {String? storyStartTime}) async {
    final payload = <String, dynamic>{};
    if (storyStartTime != null) payload['storyStartTime'] = storyStartTime;
    return _putJson(_uri(['api', 'jobs', jobId, 'settings']), payload);
  }

  // 取消任务：POST /api/jobs/<id>/cancel（让正在跑的总控真停）。
  Future<Map<String, dynamic>> cancelJob(String jobId) async {
    return _postJson(_uri(['api', 'jobs', jobId, 'cancel']), {});
  }

  // 暂停：POST /api/jobs/<id>/pause（停在边界等你说、可讨论、可继续；不中断在跑的图/片）。
  Future<Map<String, dynamic>> pauseJob(String jobId) async {
    return _postJson(_uri(['api', 'jobs', jobId, 'pause']), {});
  }

  // 上传参考图（multipart）：POST /api/jobs/<id>/uploads → 返回落盘后的文件名列表。
  // 桌面用 path、Web 用 bytes（同一个 LocalPick 模型）。
  Future<List<String>> uploadRefs(String jobId, List<LocalPick> files) async {
    if (files.isEmpty) return const [];
    final req = http.MultipartRequest('POST', _uri(['api', 'jobs', jobId, 'uploads']));
    for (final f in files) {
      if (f.bytes != null) {
        req.files.add(http.MultipartFile.fromBytes('file', f.bytes!, filename: f.name));
      } else if (f.path.isNotEmpty) {
        req.files.add(await http.MultipartFile.fromPath('file', f.path, filename: f.name));
      }
    }
    if (req.files.isEmpty) return const [];
    final body = await _sendMultipart(req, '上传参考图失败');
    final filesOut = (body['files'] as List?) ?? const [];
    return filesOut.map((e) => (e is Map ? (e['name'] ?? '') : e).toString()).where((s) => s.isNotEmpty).toList();
  }

  // 给**已有任务**从资产集补图（追加、按 assetId 去重）：POST /api/jobs/<id>/library-assets。
  // 返回 { added:[…], skipped:[…], missing:[…], refs:[全部引用], note }。
  Future<Map<String, dynamic>> attachLibraryAssets(String jobId, List<String> assetIds) async {
    if (assetIds.isEmpty) return const {'ok': true, 'added': [], 'skipped': [], 'missing': [], 'note': '没有选择素材'};
    return _postJson(_uri(['api', 'jobs', jobId, 'library-assets']), {'assetIds': assetIds});
  }

  // 删除任务：DELETE /api/jobs/<id>（服务端**直接删除、不归档、不可恢复**；正在跑 → 抛 ApiException 带原因）。
  Future<Map<String, dynamic>> deleteJob(String jobId) async {
    return _delete(_uri(['api', 'jobs', jobId]));
  }

  // 媒体 URL（图片/视频/缩略图）：逐段编码相对路径，中文名/含特殊字符名都能取。
  // 媒体 URL（**唯一一份**）：`bytes`（文件字节数，非 0）作为**缓存钥匙**拼进 query（`?v=<bytes>`）——
  //   产物被**覆盖重出**（同名同路径、内容变了）时 URL 随之变化，客户端才会重新拉新图；
  //   否则 Flutter 按 URL 缓存图片 → 改了图界面还是旧的（真事故 job-097ea4「改图改不动」）。
  String mediaUrl(String jobId, String rel, {int bytes = 0}) {
    final base = _uriRel(['media', jobId], rel).toString();
    return bytes > 0 ? '$base?v=$bytes' : base;
  }

  // —— 任务「用到的图」（只读）——
  AssetResult _assetsFrom(Map<String, dynamic> body) {
    final raw = (body['items'] as List?) ?? const [];
    final refs = ((body['libraryRefs'] as List?) ?? const []).map((e) => Map<String, dynamic>.from(e as Map)).toList();
    final missing = ((body['libraryRefsMissing'] as List?) ?? const []).map((e) => e.toString()).toList();
    return AssetResult(
      count: (body['count'] as num?)?.toInt() ?? raw.length,
      items: raw.map((e) => AssetItem.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      note: (body['note'] ?? '').toString(),
      libraryRefs: refs,
      libraryRefsMissing: missing,
    );
  }

  // 某任务「参考图」（uploads/ + 各表 image 引用；**不是**资产集）。
  Future<AssetResult> jobAssets(String jobId) async =>
      _assetsFrom(await _get(_uri(['api', 'jobs', jobId, 'assets'])));

  // —— 画布（只读、纯结构）——
  // 素材类 + 3D 预演类的真实文件清单（成片两档不在这里，读 /api/jobs 的 segments）。
  Future<Map<String, dynamic>> canvas(String jobId) async =>
      _get(_uri(['api', 'jobs', jobId, 'canvas']));

  // 某任务的 JSON 产物（script/roles/scenes/props/segments）：与 agent 的 read_state 同一份读取口径。
  Future<Map<String, dynamic>> jobState(String jobId, String rel) async =>
      _get(_uri(['api', 'jobs', jobId, 'state', ..._segments(rel)]));

  // —— 逐镜出片（用户 2026-10-24 定）：某段的镜头列表 / 单镜重抽 / 改单镜提示词 ——
  //   一镜坏不能拖累整段：重抽只重出那一镜，程序自动重拼本段。
  Future<Map<String, dynamic>> segmentShots(String jobId, num segment) async =>
      _get(_uri(['api', 'jobs', jobId, 'segments', '$segment', 'shots']));

  Future<Map<String, dynamic>> rerollShot(String jobId, num segment, int shot, {String tier = 'final'}) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'segments', '$segment', 'shots', '$shot', 'render']), {'tier': tier});

  Future<Map<String, dynamic>> updateShotPrompt(String jobId, num segment, int shot, String text) async =>
      _putJson(_uri(['api', 'jobs', jobId, 'segments', '$segment', 'shots', '$shot', 'prompt']), {'text': text});

  // 整段重抽（用户 2026-12-04）：某段重出草稿/正片，其他段不动。
  Future<Map<String, dynamic>> rerollSegment(String jobId, num segment, {String tier = 'final'}) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'segments', '$segment', 'reroll']), {'tier': tier});

  // 本段补充参考图（multipart）：追加进该段 refs.json（type:"file"，source:"user"）。
  // 只做结构写入；提示词里的 <Picture N> 需 agent 重写后才会用上这张图。
  Future<Map<String, dynamic>> uploadSegmentRef(
    String jobId,
    num segment,
    LocalPick file, {
    String name = '',
    String usage = '',
  }) async {
    final req = http.MultipartRequest('POST', _uri(['api', 'jobs', jobId, 'segments', '$segment', 'refs']));
    if (name.isNotEmpty) req.fields['name'] = name;
    if (usage.isNotEmpty) req.fields['usage'] = usage;
    if (file.bytes != null) {
      req.files.add(http.MultipartFile.fromBytes('file', file.bytes!, filename: file.name));
    } else if (file.path.isNotEmpty) {
      req.files.add(await http.MultipartFile.fromPath('file', file.path, filename: file.name));
    }
    return _sendMultipart(req, '上传本段参考图失败');
  }

  // 某任务的纯文本产物（story.txt / segments/<n>/prompt.h3.txt）：走 /media 读原文。
  Future<String> textFile(String jobId, String rel) async =>
      _getText(_uriRel(['media', jobId], rel));

  // 画布：把一张图挂到某个场景。mode=main 换主图；mode=extra 追加"辅助局部特写"（主图不动）。
  Future<Map<String, dynamic>> attachSceneImage(String jobId, String scene, LocalPick file, {String mode = 'main'}) async {
    final req = http.MultipartRequest('POST', _uri(['api', 'jobs', jobId, 'scene-image']));
    req.fields['scene'] = scene;
    req.fields['mode'] = mode;
    if (file.bytes != null) {
      req.files.add(http.MultipartFile.fromBytes('file', file.bytes!, filename: file.name));
    } else if (file.path.isNotEmpty) {
      req.files.add(await http.MultipartFile.fromPath('file', file.path, filename: file.name));
    }
    return _sendMultipart(req, '上传场景图失败');
  }

  // 画布：移除一张"辅助局部特写"（主图不能移除，只能更换）。
  Future<Map<String, dynamic>> removeSceneExtra(String jobId, String scene, String file) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'scene-image-remove']), {'scene': scene, 'file': file});

  // 画布：直接确认 / 撤回某张场景图。
  Future<Map<String, dynamic>> setSceneStatus(String jobId, String scene, {required bool approved}) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'scene-status']), {'scene': scene, 'approved': approved});

  // 某任务用到的「用户角色表」（只读）：GET /api/jobs/<id>/castSheet
  // 返回 present/chars/source（来源）/text（全文）。没带＝present:false、text 空串——如实说没有。
  Future<JobCastSheet> jobCastSheet(String jobId) async =>
      JobCastSheet.fromJson(await _get(_uri(['api', 'jobs', jobId, 'castSheet'])));

  // —— 资产集＝全局素材库（v2/data/_assets/，跨任务、独立存在）——
  // GET /api/assets?kind=&limit= → 素材库列表。
  Future<LibraryResult> libraryAssets({String kind = '', int limit = 500}) async {
    final body = await _get(_uri(['api', 'assets'], query: {
      'limit': '$limit',
      if (kind.isNotEmpty) 'kind': kind,
    }));
    final raw = (body['items'] as List?) ?? const [];
    return LibraryResult(
      count: (body['count'] as num?)?.toInt() ?? raw.length,
      total: (body['total'] as num?)?.toInt() ?? raw.length,
      truncated: body['truncated'] == true,
      dir: (body['dir'] ?? '').toString(),
      items: raw.map((e) => LibraryAsset.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  // POST /api/assets（multipart，可多文件）→ 入库条目。
  Future<List<LibraryAsset>> uploadToLibrary(
    List<LocalPick> files, {
    String kind = 'other',
    String name = '',
    String note = '',
  }) async {
    if (files.isEmpty) return const [];
    final req = http.MultipartRequest('POST', _uri(['api', 'assets']));
    req.fields['kind'] = kind;
    if (name.isNotEmpty) req.fields['name'] = name;
    if (note.isNotEmpty) req.fields['note'] = note;
    for (final f in files) {
      if (f.bytes != null) {
        req.files.add(http.MultipartFile.fromBytes('file', f.bytes!, filename: f.name));
      } else if (f.path.isNotEmpty) {
        req.files.add(await http.MultipartFile.fromPath('file', f.path, filename: f.name));
      }
    }
    if (req.files.isEmpty) return const [];
    final body = await _sendMultipart(req, '上传素材失败');
    final added = (body['added'] as List?) ?? const [];
    return added.map((e) => LibraryAsset.fromJson(Map<String, dynamic>.from(e as Map))).toList();
  }

  // PATCH /api/assets/<id>（改名 / 改类型 / 改用途备注）。
  Future<Map<String, dynamic>> patchAsset(String id, {String? name, String? kind, String? note}) async {
    final payload = <String, dynamic>{};
    if (name != null) payload['name'] = name;
    if (kind != null) payload['kind'] = kind;
    if (note != null) payload['note'] = note;
    return _patchJson(_uri(['api', 'assets', id]), payload);
  }

  // DELETE /api/assets/<id>（服务端**直接删除、不归档、不可恢复**）。
  Future<Map<String, dynamic>> deleteAsset(String id) async =>
      _delete(_uri(['api', 'assets', id]));

  // —— 角色资产表（跨任务复用的角色库 v2/data/_assets/characters.json）——
  // GET /api/characters → 整张表 + 缺项清单（哪些角色缺哪些关键字段，如实列出）。
  Future<CharacterResult> characters() async =>
      CharacterResult.fromJson(await _get(_uri(['api', 'characters'])));

  // POST /api/characters（新建一条，必须 name）→ 返回写入的条目。
  Future<Map<String, dynamic>> createCharacter(Map<String, dynamic> payload) async =>
      _postJson(_uri(['api', 'characters']), payload);

  // PATCH /api/characters/<id>（局部更新）。
  Future<Map<String, dynamic>> patchCharacter(String id, Map<String, dynamic> payload) async =>
      _patchJson(_uri(['api', 'characters', id]), payload);

  // DELETE /api/characters/<id>（直接删、不可恢复）。
  Future<Map<String, dynamic>> deleteCharacter(String id) async =>
      _delete(_uri(['api', 'characters', id]));

  // 素材原图 URL（图片预览/下载）。
  String assetFileUrl(String id, {bool download = false}) =>
      _uri(['api', 'assets', id, 'file'], query: download ? {'download': '1'} : null).toString();

  // POST /api/jobs/<id>/assets/collect —— 显式把该任务产出的参考图收纳进素材库。
  // files：只收点名的这几个文件（相对任务根）；不传＝收该任务全部合格参考图。
  Future<Map<String, dynamic>> collectJobAssets(String jobId, {List<String> files = const []}) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'assets', 'collect']), files.isEmpty ? {} : {'files': files});

  // —— 剧本化（独立流程：章节事件 → 骨架 → 策略 → 逐集剧本；不读片段、不出图/片）——
  Future<Map<String, dynamic>> scripts() => _get(_uri(['api', 'scripts']));

  Future<Map<String, dynamic>> script(String id) => _get(_uri(['api', 'scripts', id]));

  // 集数/单集时长**可空**（用户 2026-10-26：不让用户先定集数和时长）：
  //   不传（或传 0）＝ 由服务端按原文事件量自动排集（scriptProject.js autoPlan）；只有确实要指定时才传。
  Future<Map<String, dynamic>> createScript({
    required String title,
    required String source,
    int episodes = 0,
    int seconds = 0,
    String style = '',
    String aspect = '',
  }) =>
      _postJson(_uri(['api', 'scripts']), {
        'title': title,
        'source': source,
        if (episodes > 0) 'episodes': episodes,
        if (seconds > 0) 'seconds': seconds,
        'style': style,
        'aspect': aspect,
      });

  // 起跑某一阶段（后台跑；用 script(id) 轮询状态与正文）。
  Future<Map<String, dynamic>> runScriptStage(String id, {required String stage, int episode = 0, String note = ''}) =>
      _postJson(_uri(['api', 'scripts', id, 'run']), {'stage': stage, 'episode': episode, 'note': note});

  Future<Map<String, dynamic>> confirmScriptStage(String id, {required String stage, int episode = 0}) =>
      _postJson(_uri(['api', 'scripts', id, 'confirm']), {'stage': stage, 'episode': episode});

  Future<Map<String, dynamic>> reviseScriptStage(String id, {required String stage, int episode = 0, required String note}) =>
      _postJson(_uri(['api', 'scripts', id, 'revise']), {'stage': stage, 'episode': episode, 'note': note});

  // 台词“改回原文”：**服务端定点替换**（不重跑模型，其余内容一字不动）。
  //   reverts = [{script: '剧本台词', source: '原文台词'}]；同一 script 给多条 source 时拆成多行。
  Future<Map<String, dynamic>> revertScriptLines(String id, {required int episode, required List<Map<String, String>> reverts}) =>
      _postJson(_uri(['api', 'scripts', id, 'revert']), {'episode': episode, 'reverts': reverts});

  // 缺失台词“补回”：服务端定点插入（模型只给插入指令，不重写整集）。
  Future<Map<String, dynamic>> insertScriptLines(String id, {required int episode, required List<String> missing}) =>
      _postJson(_uri(['api', 'scripts', id, 'insert']), {'episode': episode, 'missing': missing});

  Future<Map<String, dynamic>> deleteScript(String id) => _delete(_uri(['api', 'scripts', id]));

  // —— 任务集（可复用的一套「原文 ＋ 参考图 id（＋起始时间）」；v2/data/_presets/，与资产集同级）——
  // GET /api/presets → 列表（默认按最近使用倒序）。
  Future<PresetListResult> presets() async {
    final body = await _get(_uri(['api', 'presets']));
    final raw = (body['items'] as List?) ?? const [];
    return PresetListResult(
      count: (body['count'] as num?)?.toInt() ?? raw.length,
      dir: (body['dir'] ?? '').toString(),
      items: raw.map((e) => Preset.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  // GET /api/presets/<id> → 详情（含原文全文 + 素材明细）。
  Future<PresetDetail> preset(String id) async =>
      PresetDetail.fromJson(await _get(_uri(['api', 'presets', id])));

  // POST /api/presets → 创建（原文必填；重名允许但返回 duplicateName 如实提示）。
  // audioAssetIds：资产集里的「音频参考」素材 id（可选，最多 3 条；随任务集保存，新建任务时逐条带上）。
  // castSheet：**用户角色表**（可选；整体文本、原样存）——原样给 AI，程序不解析表里字段、不改字。
  Future<Map<String, dynamic>> createPreset({
    required String name,
    required String story,
    List<String> assetIds = const [],
    String storyStartTime = '',
    List<String> audioAssetIds = const [],
    String? castSheet,
  }) async {
    final payload = <String, dynamic>{'name': name, 'story': story, 'assetIds': assetIds, 'storyStartTime': storyStartTime, 'audioAssetIds': audioAssetIds};
    if (castSheet != null) payload['castSheet'] = castSheet;
    return _postJson(_uri(['api', 'presets']), payload);
  }

  // PATCH /api/presets/<id> → 部分更新（改名/改原文/改图/改起始时间/改音频参考/改角色表）。
  // castSheet 为 null＝本次不改；传空串＝清空为"未提供"（与后端口径一致）。
  Future<Map<String, dynamic>> patchPreset(String id, {String? name, String? story, List<String>? assetIds, String? storyStartTime, List<String>? audioAssetIds, String? castSheet}) async {
    final payload = <String, dynamic>{};
    if (name != null) payload['name'] = name;
    if (story != null) payload['story'] = story;
    if (assetIds != null) payload['assetIds'] = assetIds;
    if (storyStartTime != null) payload['storyStartTime'] = storyStartTime;
    if (audioAssetIds != null) payload['audioAssetIds'] = audioAssetIds;
    if (castSheet != null) payload['castSheet'] = castSheet;
    return _patchJson(_uri(['api', 'presets', id]), payload);
  }

  // DELETE /api/presets/<id>（服务端**直接删除、不归档、不可恢复**；不影响素材库与已有任务）。
  Future<Map<String, dynamic>> deletePreset(String id) async =>
      _delete(_uri(['api', 'presets', id]));

  // POST /api/jobs/<id>/rerun —— 用该任务的原文＋图**再跑一次**（新建任务并开始；不复制旧任务产物）。
  Future<Map<String, dynamic>> rerunJob(String jobId) async =>
      _postJson(_uri(['api', 'jobs', jobId, 'rerun']), {});

  // multipart 发送 + 统一解码（上传参考图 / 上传素材共用一份，避免两套错误处理）。
  Future<Map<String, dynamic>> _sendMultipart(http.MultipartRequest req, String what) async {
    req.headers.addAll(_headers());
    http.StreamedResponse streamed;
    try {
      streamed = await _client.send(req);
    } catch (e) {
      throw ApiException('$what：$e');
    }
    final text = await streamed.stream.bytesToString();
    Map<String, dynamic>? body;
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map<String, dynamic>) body = decoded;
    } catch (_) {
      body = null;
    }
    if (streamed.statusCode != 200) {
      throw ApiException(body?['error']?.toString() ?? 'HTTP ${streamed.statusCode}（$what）');
    }
    if (body == null) throw ApiException('服务端返回了非 JSON 内容（HTTP ${streamed.statusCode}）');
    return body;
  }

  // 某文件的真实媒体信息（分辨率/时长/字节；服务端用 ffprobe，只读）。
  // URL 构造（含 query 的 path 逐段编码）走唯一一份 `_mediaInfoUri`。
  Uri _mediaInfoUri(String jobId, String rel) =>
      _uri(['api', 'jobs', jobId, 'mediainfo'], query: {'path': rel});

  String mediaInfoUrl(String jobId, String rel) => _mediaInfoUri(jobId, rel).toString();

  Future<MediaInfo> mediaInfo(String jobId, String rel) async =>
      MediaInfo.fromJson(await _get(_mediaInfoUri(jobId, rel)));

  // 下载 URL：某段某档成片 / 全部成片打包 zip（交给 download.dart 流式保存）。
  // 打包默认 tier=auto＝全部已出片子（正片优先、只有草稿的段含草稿）；可显式 final/draft/both。
  String downloadUrl(String jobId, num segment, {String tier = 'final'}) =>
      _uri(['api', 'jobs', jobId, 'download'], query: {'segment': '$segment', 'tier': tier}).toString();

  String downloadAllUrl(String jobId, {String tier = 'auto'}) =>
      _uri(['api', 'jobs', jobId, 'download', 'all'], query: {'tier': tier}).toString();

  // —— 设置（v2 自己的 settings.json）——
  // GET 返回 { settings, sources, meta }；PUT 部分更新，校验不过抛 ApiException（带服务端逐项原因）。
  Future<Map<String, dynamic>> getSettings() async {
    return _get(_uri(['api', 'settings']));
  }

  Future<Map<String, dynamic>> putSettings(Map<String, dynamic> patch) async {
    return _putJson(_uri(['api', 'settings']), patch);
  }

  // —— 首次设置向导（开源化）——
  // 探测 ComfyUI / Blender 是否可用（只读，不写任何配置）。
  Future<Map<String, dynamic>> setupProbe({String comfyUrl = '', String blenderPath = ''}) async =>
      _postJson(_uri(['api', 'setup', 'probe']), {'comfyUrl': comfyUrl, 'blenderPath': blenderPath});

  // 白名单写入首次设置（服务端会补 setup.done=true）。
  Future<Map<String, dynamic>> setupApply(Map<String, dynamic> patch) async =>
      _postJson(_uri(['api', 'setup', 'apply']), {'patch': patch});

  // —— 算力节点（只读实测状态 + 利用率）——
  // GET /api/compute/nodes → { nodes:[{id,name,baseUrl,roles,enabled,maxConcurrency,online,idle,queueRunning,
  //   queuePending,spareSlots,depthLimit,inFlight,utilization:{since,gpuSince,windows:{5,15,60},gpuWindows,current}}],
  //   llm:{enabled,baseUrl,since,windows,current}, utilizationMeta:{sampleMs,windowsMinutes,samples,lastSampleAt,lastError} }
  // since＝自起算点以来的累计值（ComfyUI 自第一次草稿、3080 自任务开始）；windows＝5/15/60 分钟滚动值。
  // 节点增删改走 putSettings 的 compute.nodes。
  Future<Map<String, dynamic>> computeStatus() async {
    return _get(_uri(['api', 'compute', 'nodes']));
  }

  // —— 运行日志（原始事件；界面用 log_mapper.dart 翻译成人话）——
  Future<List<Map<String, dynamic>>> logLines(String jobId, {int tail = 200}) async {
    final body = await _get(_uri(['api', 'jobs', jobId, 'log'], query: {'tail': '$tail'}));
    final raw = (body['lines'] as List?) ?? const [];
    return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  // —— 只读助理（对话）：服务端权限硬限制为只读（不挂工具），这里只发问题、收回答 ——
  // 回答由 LLM 生成，可能比普通接口慢：单独放宽到 5 分钟（普通写接口是 60 秒）。
  // 助理流式提问（SSE）：逐条给出 {type:"delta"|"tool"|"done"|"error", ...}。
  //   delta：正文/思考增量；tool：工具调用开始/结束；done：与普通 ask 同形的完整结果；error：错误原文。
  Stream<Map<String, dynamic>> askAssistantStream(String text, {String jobId = ''}) async* {
    final req = http.Request('POST', _uri(['api', 'assistant', 'ask', 'stream']));
    req.headers.addAll(_headers(json: true));
    req.body = jsonEncode({'text': text, 'jobId': jobId});
    http.StreamedResponse res;
    try {
      res = await _client.send(req).timeout(const Duration(seconds: 30));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    if (res.statusCode != 200) {
      final bodyText = await res.stream.bytesToString();
      String message = 'HTTP ${res.statusCode}';
      try {
        final decoded = jsonDecode(bodyText);
        if (decoded is Map && decoded['error'] != null) message = decoded['error'].toString();
      } catch (_) {
        // 非 JSON 错误体：保留 HTTP 状态码
      }
      throw ApiException(message);
    }
    await for (final line in res.stream.transform(utf8.decoder).transform(const LineSplitter())) {
      final s = line.trim();
      if (!s.startsWith('data:')) continue;
      final raw = s.substring(5).trim();
      if (raw.isEmpty) continue;
      try {
        final decoded = jsonDecode(raw);
        if (decoded is Map<String, dynamic>) {
          yield decoded;
        } else if (decoded is Map) {
          yield Map<String, dynamic>.from(decoded);
        }
      } catch (_) {
        // 单条坏事件跳过，不拖垮整条流
      }
    }
  }

  // 助理提问：回 { ok, answer, reasoning, toolCalls, stats }。
  // reasoning＝模型思考过程；toolCalls＝本轮工具调用记录；stats＝token/缓存/轮数/速度/上下文。
  Future<Map<String, dynamic>> askAssistant(String text, {String jobId = ''}) async {
    final uri = _uri(['api', 'assistant', 'ask']);
    http.Response res;
    try {
      res = await _client
          .post(uri, headers: _headers(json: true), body: jsonEncode({'text': text, 'jobId': jobId}))
          .timeout(const Duration(minutes: 5));
    } catch (e) {
      throw ApiException('无法连接服务端 $base：$e');
    }
    return _decode(res);
  }

  // GET /api/assistant/history?limit=50 → 历史对话（独立于总控的 conversation.jsonl）。
  Future<List<Map<String, dynamic>>> assistantHistory({int limit = 50}) async {
    final body = await _get(_uri(['api', 'assistant', 'history'], query: {'limit': '$limit'}));
    final raw = (body['items'] as List?) ?? const [];
    return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  // —— 在线升级（服务端只读安装包目录）——
  // GET /api/update?current=<版本> → { ok, latest:{version,file,bytes,mtime,downloadUrl}, current, hasUpdate, note }
  Future<Map<String, dynamic>> updateCheck(String current) async =>
      _get(_uri(['api', 'update'], query: {'current': current}));

  // 最新安装包下载地址（附件流；安装包二进制不塞进 JSON）。
  String updateDownloadUrl() => _uri(['api', 'update', 'download']).toString();
}
