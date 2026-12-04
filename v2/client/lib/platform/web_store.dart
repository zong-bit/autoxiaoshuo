// 浏览器本地存储/打开链接的唯一入口（条件导出）：
//   · VM / 桌面 → `web_store_io.dart`（no-op，桌面走原来的文件/Process 实现）
//   · Web      → `web_store_web.dart`（localStorage + window.open）
// 为什么单独一层：`dart:html` 不能在 VM 上编译；用条件导出让同一份 UI 代码两端都能编。
export 'web_store_io.dart' if (dart.library.html) 'web_store_web.dart';
