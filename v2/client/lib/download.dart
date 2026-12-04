// 下载（唯一实现）：把服务端的下载 URL **流式**保存成用户选定的本地文件。
// 大文件不进内存（http 流 → 文件 sink）；失败带服务端原文，绝不假装成功。
// 用 file_picker 的 saveFile 让用户选路径（已依赖，不加新依赖）。
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:http/http.dart' as http;

import 'platform/browser_download.dart';

/// 让用户选保存路径并流式下载；用户取消返回 null；失败抛异常（带原因）。
/// [onProgress] 可选：每收到一块回调 (已收字节, 总字节；总字节未知时 ≤0)，用于显示进度。
Future<String?> saveUrlToFile({
  required String url,
  required String suggestedName,
  void Function(int received, int total)? onProgress,
}) async {
  // Web：没有本地路径可写，交给浏览器 Blob 下载（同一 URL / 同一错误文案）。
  if (kIsWeb) {
    return downloadInBrowser(url: url, suggestedName: suggestedName, onProgress: onProgress);
  }
  final path = await FilePicker.platform.saveFile(fileName: suggestedName);
  if (path == null || path.isEmpty) return null;
  final client = http.Client();
  try {
    final req = http.Request('GET', Uri.parse(url));
    final resp = await client.send(req);
    if (resp.statusCode != 200) {
      final text = await resp.stream.bytesToString();
      final shown = text.length > 240 ? text.substring(0, 240) : text;
      throw Exception('下载失败（HTTP ${resp.statusCode}）：$shown');
    }
    final total = resp.contentLength ?? -1;
    final sink = File(path).openWrite();
    var received = 0;
    await for (final chunk in resp.stream) {
      sink.add(chunk);
      received += chunk.length;
      onProgress?.call(received, total);
    }
    await sink.close();
    return path;
  } finally {
    client.close();
  }
}
