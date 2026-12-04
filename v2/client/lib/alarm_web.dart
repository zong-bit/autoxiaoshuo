// Web 版提示音（条件导入实现）：调用 index.html 里的 window.__h3Alarm（Web Audio 合成两声短音）。
// 为什么要条件导入：dart:js_interop 只在 Web 平台可用，Windows 端编译会失败。
import 'dart:js_interop';

@JS('window.__h3Alarm')
external void _playAlarm();

void playWebAlarm() {
  try {
    _playAlarm();
  } catch (_) {
    // 浏览器拦截自动播放时静默失败：不崩、不影响待确认卡。
  }
}
