// Web 选文件：不用 file_picker —— 它在点击后**立刻把 input 从 DOM 移除**，
// Safari / 部分浏览器会因此吞掉 change 事件，表现就是「选完文件没有任何反应」。
// 这里自己建 input：留在页面上直到选完（或取消），再读成 bytes 交回调用方。
// ignore_for_file: deprecated_member_use, avoid_web_libraries_in_flutter
import 'dart:async';
import 'dart:html' as html;
import 'dart:typed_data';

import '../models.dart';

Future<List<LocalPick>> pickLocalFiles({bool multiple = true}) async {
  final completer = Completer<List<LocalPick>>();
  final input = html.FileUploadInputElement()
    ..multiple = multiple
    ..style.display = 'none';

  bool done = false;
  StreamSubscription<html.Event>? focusSub;

  void finish(List<LocalPick> picks) {
    if (done) return;
    done = true;
    focusSub?.cancel();
    input.remove();
    if (!completer.isCompleted) completer.complete(picks);
  }

  input.onChange.listen((_) async {
    final files = input.files ?? const [];
    final picks = <LocalPick>[];
    for (final f in files) {
      try {
        picks.add(LocalPick(name: f.name, path: '', bytes: await _readBytes(f)));
      } catch (_) {
        // 单个文件读失败就跳过；全失败时调用方会如实提示"没有选择文件"。
      }
    }
    finish(picks);
  });

  // 新版浏览器支持 cancel 事件；不支持的靠下面的"窗口重新聚焦"兜底。
  input.addEventListener('cancel', (_) => finish(const []));

  // 选完/取消后窗口重新获得焦点；宽限一下等 change 事件，等不到就是取消。
  focusSub = html.window.onFocus.listen((_) async {
    if (done) return;
    await Future<void>.delayed(const Duration(milliseconds: 800));
    if (!done && (input.files?.isEmpty ?? true)) finish(const []);
  });

  html.document.body?.append(input);
  input.click();
  return completer.future;
}

Future<Uint8List> _readBytes(html.File file) {
  final completer = Completer<Uint8List>();
  final reader = html.FileReader();
  reader.onLoadEnd.listen((_) {
    final result = reader.result;
    if (result is ByteBuffer) {
      completer.complete(Uint8List.view(result));
    } else if (result is Uint8List) {
      completer.complete(result);
    } else {
      completer.completeError(StateError('读取文件失败'));
    }
  });
  reader.onError.listen((_) => completer.completeError(StateError('读取文件失败')));
  reader.readAsArrayBuffer(file);
  return completer.future;
}
