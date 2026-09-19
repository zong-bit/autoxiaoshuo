import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// SSE 解析器（纯 Dart，不依赖 dart:html，可在桌面端用原始 Socket 跑）。
///
/// 后端协议（server/lib/jobs.js subscribe）：
///   event: snapshot\ndata: {...}\n\n
///   event: message\ndata: {...}\n\n
class SseEvent {
  const SseEvent(this.event, this.data);
  final String event;
  final String data;

  Map<String, dynamic>? get json {
    try {
      final v = jsonDecode(data);
      return v is Map<String, dynamic> ? v : null;
    } catch (_) {
      return null;
    }
  }
}

/// 基于 HttpClient chunked 响应的 SSE 客户端。
/// 后端不校验 Origin/SSE 头，走 /api/jobs/:id/events。
class SseClient {
  SseClient(this.url, {this.onEvent, this.onDone, this.onError, this.headers});

  final String url;
  final Map<String, String>? headers;
  void Function(SseEvent)? onEvent;
  void Function()? onDone;
  void Function(Object)? onError;

  HttpClient? _client;
  HttpClientRequest? _request;
  bool _closed = false;
  int _retries = 0;

  Future<void> connect() async {
    if (_closed) return;
    try {
      _client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 15);
      _request = await _client!.getUrl(Uri.parse(url));
      _request!.headers.set('Accept', 'text/event-stream');
      _request!.headers.set('Cache-Control', 'no-cache');
      headers?.forEach((k, v) => _request!.headers.set(k, v));
      final response = await _request!.close();
      if (response.statusCode != 200) {
        onError?.call(Exception('SSE ${response.statusCode}'));
        return;
      }
      _retries = 0;
      const decoder = Utf8Decoder(allowMalformed: true);
      String buffer = '';
      await for (final List<int> chunk in response) {
        buffer += decoder.convert(chunk);
        final events = _drain(buffer);
        buffer = events.$1;
        for (final e in events.$2) {
          onEvent?.call(e);
        }
      }
      if (!_closed) onDone?.call();
    } catch (e) {
      if (!_closed) onError?.call(e);
    }
  }

  /// 从累积文本中切出完整事件（以 \n\n 分隔），返回 (剩余文本, 事件列表)
  (String, List<SseEvent>) _drain(String buf) {
    final out = <SseEvent>[];
    while (true) {
      final idx = buf.indexOf('\n\n');
      if (idx < 0) break;
      final block = buf.substring(0, idx);
      buf = buf.substring(idx + 2);
      String event = 'message';
      final dataLines = <String>[];
      for (final raw in block.split('\n')) {
        final line = raw.endsWith('\r') ? raw.substring(0, raw.length - 1) : raw;
        if (line.startsWith('event:')) {
          event = line.substring(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.add(line.substring(5).trim());
        }
      }
      if (dataLines.isNotEmpty) {
        out.add(SseEvent(event, dataLines.join('\n')));
      }
    }
    return (buf, out);
  }

  /// 断线重连（指数退避，封顶 10s）
  Future<void> reconnectWithBackoff() async {
    if (_closed) return;
    _retries++;
    final delay = Duration(
        milliseconds: (500 * (1 << (_retries > 4 ? 4 : _retries))).clamp(500, 10000));
    await Future.delayed(delay);
    if (_closed) return;
    await connect();
  }

  void close() {
    _closed = true;
    try {
      _request?.close();
    } catch (_) {}
    _client?.close(force: true);
  }
}


