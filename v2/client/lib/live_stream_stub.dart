// 非 Web 平台：不支持服务端推送（返回 null），由 main.dart 自动回退到 400ms 轮询。
// 注意：这个文件**不能**引用任何 web-only API（dart:js_interop 等），否则 Windows/macOS 编译会失败。
import 'live_stream_base.dart';

LiveStream? openLiveStream(String url) {
  return null;
}
