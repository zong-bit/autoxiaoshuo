// 桌面选文件：file_picker 返回 path（上传时流式读盘，不把整张图塞进内存）。
import 'package:file_picker/file_picker.dart';

import '../models.dart';

Future<List<LocalPick>> pickLocalFiles({bool multiple = true}) async {
  final res = await FilePicker.platform.pickFiles(allowMultiple: multiple, withData: false);
  return (res?.files ?? [])
      .map((f) => LocalPick(name: f.name, path: f.path ?? '', bytes: f.bytes))
      .where((p) => p.path.isNotEmpty || p.bytes != null)
      .toList();
}
