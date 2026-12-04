// 选本地文件（唯一入口）：桌面走 file_picker（用 path），Web 走自实现（用 bytes）。
export 'pick_files_io.dart' if (dart.library.html) 'pick_files_web.dart';
