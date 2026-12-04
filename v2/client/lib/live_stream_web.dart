// Web 端 SSE：用浏览器原生 EventSource 接收服务端推送（每帧一条 data: JSON）。
// 为什么用条件导入：dart:js_interop 只在 Web 可用，桌面端由 live_stream_stub.dart 提供 null 实现。
import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';

import 'live_stream_base.dart';

// 浏览器的 EventSource（只绑定用得到的三样：onmessage / onerror / close）。
@JS('EventSource')
extension type _EventSource._(JSObject _) implements JSObject {
  external factory _EventSource(String url);

  external set onmessage(JSFunction? handler);
  external set onerror(JSFunction? handler);

  external void close();
}

// message 事件对象：只需要 data（字符串）。
extension type _MessageEvent._(JSObject _) implements JSObject {
  external JSAny? get data;
}

LiveStream? openLiveStream(String url) {
  try {
    final controller = StreamController<Map<String, dynamic>>();
    final source = _EventSource(url);
    var closed = false;

    void cleanup() {
      if (closed) return;
      closed = true;
      source.onmessage = null;
      source.onerror = null;
      try {
        source.close();
      } catch (_) {
        // 浏览器已经关掉时再 close 可能抛错：不影响上层。
      }
      unawaited(controller.close());
    }

    // 每帧是完整快照：解析成对象交给上层整帧替换；心跳（": ping"）与非 JSON 行直接忽略。
    source.onmessage = ((JSAny? event) {
      if (closed) return;
      final raw = (event as JSObject?);
      if (raw == null) return;
      final data = _MessageEvent._(raw).data;
      final text = data?.dartify();
      if (text is! String || text.isEmpty) return;
      try {
        final decoded = jsonDecode(text);
        if (decoded is Map<String, dynamic>) controller.add(decoded);
      } catch (_) {
        // 非 JSON 行（心跳/调试行）忽略，不打断连接。
      }
    }).toJS;

    // 出错：**主动关掉**浏览器自带的自动重连（重连节奏统一由 main.dart 控制：
    // 2 秒起、失败越多退避越长（最长 10 秒）、连续 3 次失败回退轮询）。
    source.onerror = ((JSAny? event) {
      if (closed) return;
      controller.addError(StateError('SSE 连接中断'));
      cleanup();
    }).toJS;

    return LiveStream(events: controller.stream, close: cleanup);
  } catch (_) {
    // 浏览器不支持 EventSource / URL 非法：返回 null，由上层回退轮询。
    return null;
  }
}
