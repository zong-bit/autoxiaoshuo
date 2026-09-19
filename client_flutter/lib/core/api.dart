import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

import 'sse.dart';

/// 后端服务器地址 + 管理密钥（对应 React 版 src/lib/url.js）。
/// Flutter 桌面端没有同源概念，永远显式拼 base；默认连本机 8787。
class ServerConfig {
  static const defaultBase = 'http://127.0.0.1:8787';

  static String normalizeBase(String raw) {
    var v = raw.trim();
    while (v.endsWith('/')) {
      v = v.substring(0, v.length - 1);
    }
    if (v.isNotEmpty && !RegExp(r'^https?://', caseSensitive: false).hasMatch(v)) {
      v = 'http://$v';
    }
    return v;
  }
}

/// API 错误
class ApiException implements Exception {
  ApiException(this.message, {this.status});
  final String message;
  final int? status;
  @override
  String toString() => message;
}

/// 后端 API 客户端（对应 src/api.js 全量翻译）。
class ApiClient {
  ApiClient({required this.getBase, required this.getAdminKey});

  final String Function() getBase;
  final String Function() getAdminKey;

  Uri _u(String pathAndQuery) => Uri.parse('${getBase()}$pathAndQuery');

  Map<String, String> _headers({bool json = false}) {
    final h = <String, String>{};
    if (json) h['Content-Type'] = 'application/json';
    final key = getAdminKey();
    if (key.isNotEmpty) h['X-Admin-Key'] = key;
    return h;
  }

  Future<dynamic> _req(String method, String path, {Object? body, Map<String, String>? extraHeaders}) async {
    final uri = _u(path);
    final request = http.Request(method, uri);
    request.headers.addAll(_headers(json: body != null));
    extraHeaders?.forEach((k, v) => request.headers[k] = v);
    if (body != null) request.body = jsonEncode(body);
    final streamed = await request.send();
    final response = await http.Response.fromStream(streamed);
    dynamic payload;
    try {
      payload = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {
      payload = null;
    }
    if (response.statusCode >= 400) {
      throw ApiException(
        (payload is Map && payload['error'] != null)
            ? payload['error'].toString()
            : '请求失败：${response.statusCode}',
        status: response.statusCode,
      );
    }
    return payload;
  }

  Future<dynamic> get(String path) => _req('GET', path);
  Future<dynamic> post(String path, [Object? body]) => _req('POST', path, body: body ?? {});
  Future<dynamic> put(String path, Object body) => _req('PUT', path, body: body);
  Future<dynamic> patch(String path, Object body) => _req('PATCH', path, body: body);
  Future<dynamic> delete(String path) => _req('DELETE', path);

  // ---- 设置 ----
  Future<dynamic> getSettings() => get('/api/settings');
  Future<dynamic> saveSettings(Map<String, dynamic> patch) => put('/api/settings', patch);
  Future<dynamic> status() => post('/api/status');

  // ---- 图片资产 ----
  Future<dynamic> listImages() => get('/api/images');
  Future<dynamic> updateImage(String id, Map<String, dynamic> patch) => patch2('/api/images/$id', patch);
  Future<dynamic> patch2(String path, Map<String, dynamic> body) => patch(path, body);
  Future<dynamic> deleteImage(String id) => delete('/api/images/$id');
  /// 人工确认（锁定）：确认后该图成为「权威图」，后端会拒绝改标签/类型/提示词与删除
  Future<dynamic> confirmImage(String id) => post('/api/images/$id/confirm');
  /// 取消人工确认：解除锁定，之后才能再编辑/删除
  Future<dynamic> unconfirmImage(String id) => post('/api/images/$id/unconfirm');
  Future<dynamic> reblockImage(String id, Object layout) => post('/api/images/$id/reblock', {'layout': layout});
  /// 图片说明「扫一遍」：后台 3 并发逐张看图写说明，默认跳过已有说明且图没变的（幂等）
  Future<dynamic> scanImageDescribe({bool force = false}) =>
      post('/api/images/describe/scan', {'force': force});
  /// 图片说明扫描进度（含最近动态与失败原因）：扫描不在任何任务里，靠轮询这个接口取进度
  Future<dynamic> describeStatus() => get('/api/images/describe/status');
  /// 单张「重新扫描」：显式动作＝强制重扫（已人工确认锁定的图也允许，这是唯一被允许的覆盖途径）
  Future<dynamic> redescribeImage(String id) => post('/api/images/$id/describe', {'force': true});
  Future<dynamic> sceneImport(Map<String, dynamic> body) => post('/api/scene/import', body);

  Future<dynamic> uploadImage(File file, String label, String kind) async {
    final request = http.MultipartRequest('POST', _u('/api/images'));
    request.headers.addAll(_headers());
    request.fields['label'] = label;
    request.fields['kind'] = kind;
    request.files.add(await http.MultipartFile.fromPath('file', file.path));
    final streamed = await request.send();
    final response = await http.Response.fromStream(streamed);
    if (response.statusCode >= 400) throw ApiException('上传失败：${response.statusCode}');
    return jsonDecode(utf8.decode(response.bodyBytes));
  }

  // ---- 音频资产 ----
  Future<dynamic> listAudioAssets() => get('/api/audio-assets');
  Future<dynamic> renameAudioAsset(String id, String label) => patch('/api/audio-assets/$id', {'label': label});
  Future<dynamic> deleteAudioAsset(String id) => delete('/api/audio-assets/$id');
  Future<dynamic> uploadAudioAsset(File file, String label) async {
    final request = http.MultipartRequest('POST', _u('/api/audio-assets'));
    request.headers.addAll(_headers());
    request.fields['label'] = label;
    request.files.add(await http.MultipartFile.fromPath('file', file.path));
    final streamed = await request.send();
    final response = await http.Response.fromStream(streamed);
    if (response.statusCode >= 400) throw ApiException('上传失败：${response.statusCode}');
    return jsonDecode(utf8.decode(response.bodyBytes));
  }

  // ---- 生图任务 ----
  Future<dynamic> createImageJob(Map<String, dynamic> body) => post('/api/image-jobs', body);

  // ---- 分段 / 提示词 ----
  Future<dynamic> segment(Map<String, dynamic> body) => post('/api/segment', body);
  Future<dynamic> reenrich(Map<String, dynamic> body) => post('/api/reenrich', body);
  Future<dynamic> scriptAudit(Map<String, dynamic> body) => post('/api/script-audit', body);
  Future<dynamic> expand(Map<String, dynamic> body) => post('/api/expand', body);
  Future<dynamic> logicCheck(Map<String, dynamic> body) => post('/api/logic-check', body);
  Future<dynamic> cameraCheck(Map<String, dynamic> body) => post('/api/camera-check', body);
  Future<dynamic> prompt(Map<String, dynamic> body) => post('/api/prompt', body);
  Future<dynamic> attributeDialogues(List<dynamic> segments) =>
      post('/api/dialogue-attribute', {'segments': segments});

  // ---- 任务 ----
  Future<dynamic> createJob(Map<String, dynamic> body) => post('/api/jobs', body);
  Future<dynamic> createHqJob(String sourceJobId) => post('/api/jobs', {'hqFrom': sourceJobId});
  Future<dynamic> listJobs() => get('/api/jobs');
  Future<dynamic> getJob(String id) => get('/api/jobs/$id');
  Future<dynamic> cancelJob(String id) => post('/api/jobs/$id/cancel');
  // 失败/中断/取消后从断点续跑（后端幂等复用已完成阶段，不重头烧算力）
  Future<dynamic> resumeJob(String id) => post('/api/jobs/$id/resume');
  Future<dynamic> deleteJob(String id, {bool deleteExports = true}) =>
      delete('/api/jobs/$id?exports=${deleteExports ? "1" : "0"}');
  Future<dynamic> reattributeDialogues(String id) => post('/api/jobs/$id/reattribute-dialogues');
  Future<dynamic> missingAssets(String id) => get('/api/jobs/$id/missing-assets');
  Future<dynamic> generateAsset(String id, Map<String, dynamic> body) =>
      post('/api/jobs/$id/generate-asset', body);
  Future<dynamic> confirmPosition(String id, String action, [Map<String, dynamic>? extra]) =>
      post('/api/jobs/$id/position-confirm', {'action': action, ...?extra});
  /// 转场过渡图确认（看图拍板：用这张 / 跳过 / 驳回重画）
  Future<dynamic> confirmTransition(String id, String action, [Map<String, dynamic>? extra]) =>
      post('/api/jobs/$id/transition-confirm', {'action': action, ...?extra});

  // ---- 多Agent团队对话（只读窗口）----
  /// 任务内多Agent对话记录。sinceId 用于增量：只取该条之后的新消息。
  Future<dynamic> getDialogue(String id, {String? sinceId}) {
    final q = (sinceId == null || sinceId.isEmpty)
        ? ''
        : '?sinceId=${Uri.encodeComponent(sinceId)}';
    return get('/api/jobs/$id/dialogue$q');
  }

  /// 身份对照表：role → 岗位名/职责（后端字段名若未定稿，由 AppState 容错解析）
  Future<dynamic> getIdentity(String id) => get('/api/jobs/$id/identity');

  // ---- 多Agent流水线：注册表 + 阶段状态 ----
  Future<dynamic> getRegistries(String id) => get('/api/jobs/$id/registries');
  Future<dynamic> getRegistry(String id, String kind) => get('/api/jobs/$id/registries/$kind');
  Future<dynamic> putRegistry(String id, String kind, Map<String, dynamic> body) =>
      put('/api/jobs/$id/registries/$kind', body);
  Future<dynamic> getPipeline(String id) => get('/api/jobs/$id/pipeline');
  Future<dynamic> approveStage(String id, String stage) => post('/api/jobs/$id/pipeline/$stage/approve');

  /// 动作迁移独立入口：multipart 上传原始参考视频，后端自动切段、跳过所有 LLM 环节
  Future<dynamic> startActionMigrate({
    required List<dynamic> imageIds,
    required File actionVideo,
    required int defaultDuration,
    required String engine,
  }) async {
    final request = http.MultipartRequest('POST', _u('/api/action-migrate'));
    request.headers.addAll(_headers());
    request.fields['imageIds'] = jsonEncode(imageIds);
    request.fields['defaultDuration'] = defaultDuration.toString();
    request.fields['engine'] = engine;
    request.files.add(await http.MultipartFile.fromPath('actionVideo', actionVideo.path));
    final streamed = await request.send();
    final response = await http.Response.fromStream(streamed);
    dynamic payload;
    try {
      payload = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {
      payload = null;
    }
    if (response.statusCode >= 400) {
      throw ApiException(
        (payload is Map && payload['error'] != null)
            ? payload['error'].toString()
            : '请求失败：${response.statusCode}',
        status: response.statusCode,
      );
    }
    return payload;
  }

  // ---- 总控 Agent ----
  Future<dynamic> getAgentState(String id) => get('/api/jobs/$id/agent');
  Future<dynamic> agentChat(String id, Map<String, dynamic> body) => post('/api/jobs/$id/agent/chat', body);
  Future<dynamic> compressAgentContext(String id) => post('/api/jobs/$id/agent/compress');
  Future<dynamic> deactivateAgentDirective(String id, String directiveId) =>
      post('/api/jobs/$id/agent/directives/$directiveId/deactivate');
  Future<dynamic> markAgentNoteRead(String id, String noteId) =>
      post('/api/jobs/$id/agent/notes/$noteId/read');

  // ---- 配置档位 / 资产集 ----
  Future<dynamic> listSettingsProfiles() => get('/api/settings-profiles');
  Future<dynamic> saveSettingsProfile(String name) => post('/api/settings-profiles', {'name': name});
  Future<dynamic> applySettingsProfile(String name) =>
      post('/api/settings-profiles/${Uri.encodeComponent(name)}/apply');
  Future<dynamic> deleteSettingsProfile(String name) =>
      delete('/api/settings-profiles/${Uri.encodeComponent(name)}');
  Future<dynamic> listAssetSets() => get('/api/asset-sets');
  Future<dynamic> saveAssetSet(String name) => post('/api/asset-sets', {'name': name});
  Future<dynamic> applyAssetSet(String name) =>
      post('/api/asset-sets/${Uri.encodeComponent(name)}/apply');
  Future<dynamic> deleteAssetSet(String name) => delete('/api/asset-sets/${Uri.encodeComponent(name)}');
  Future<dynamic> listVideoTemplates() => get('/api/templates');

  // ---- 剧本项目 ----
  Future<dynamic> listProjects() => get('/api/projects');
  Future<dynamic> getProject(String id) => get('/api/projects/$id');
  Future<dynamic> saveProject(Map<String, dynamic> body) => post('/api/projects', body);
  Future<dynamic> deleteProject(String id) => delete('/api/projects/$id');

  // ---- 目录浏览 ----
  Future<dynamic> listDirectory(String dirPath) =>
      get('/api/dirs/list?path=${Uri.encodeComponent(dirPath)}');
  Future<dynamic> createDirectory(String parentPath, String name) =>
      post('/api/dirs/create', {'parentPath': parentPath, 'name': name});

  // ---- 媒体 URL ----
  String mediaUrl(String p) {
    if (p.isEmpty) return p;
    final base = getBase();
    if (base.isEmpty) return p;
    if (RegExp(r'^https?://', caseSensitive: false).hasMatch(p) || p.startsWith('data:')) return p;
    return '$base$p';
  }

  String apiUrl(String path) => '${getBase()}$path';

  /// 订阅任务事件流
  SseClient subscribeEvents(String jobId) {
    return SseClient(
      apiUrl('/api/jobs/$jobId/events'),
      headers: _headers(),
    );
  }

  /// 一键打包下载 URL（免密钥 GET）
  String downloadUrl(String jobId) => apiUrl('/api/jobs/$jobId/download');

  /// 健康检查（返回完整 payload：ok/host/codeVersion/pid/startedAt；失败返回 null）
  Future<Map<String, dynamic>?> health() async {
    try {
      final res = await http
          .get(_u('/api/health'))
          .timeout(const Duration(seconds: 4));
      if (res.statusCode != 200) return null;
      final payload = jsonDecode(utf8.decode(res.bodyBytes));
      return payload is Map<String, dynamic> ? payload : null;
    } catch (_) {
      return null;
    }
  }
}
