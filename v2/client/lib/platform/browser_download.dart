// 浏览器下载（条件导出）：Web 用 Blob + <a download>；桌面走原来的 file_picker + File。
export 'browser_download_io.dart' if (dart.library.html) 'browser_download_web.dart';
