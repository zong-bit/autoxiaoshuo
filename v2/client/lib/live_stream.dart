// SSE 客户端入口：Web 用 EventSource，其它平台返回 null（桌面端走 400ms 轮询）。
// 沿用 alarm.dart 的条件导入写法，避免桌面端编译到 dart:js_interop。
import 'live_stream_base.dart';
import 'live_stream_stub.dart' if (dart.library.js_interop) 'live_stream_web.dart' as impl;

export 'live_stream_base.dart';

LiveStream? openLiveStream(String url) => impl.openLiveStream(url);
