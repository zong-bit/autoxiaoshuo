// Web 下载：取字节 → Blob → 隐藏 <a download> 触发浏览器保存。
// 大文件会进内存（浏览器下载的常规做法）；失败带服务端原文。
// ignore_for_file: deprecated_member_use, avoid_web_libraries_in_flutter
import 'dart:html' as html;
import 'dart:typed_data';

import 'package:http/http.dart' as http;

Future<String?> downloadInBrowser({
  required String url,
  required String suggestedName,
  void Function(int received, int total)? onProgress,
}) async {
  final resp = await http.get(Uri.parse(url));
  if (resp.statusCode != 200) {
    final text = resp.body;
    final shown = text.length > 240 ? text.substring(0, 240) : text;
    throw Exception('下载失败（HTTP ${resp.statusCode}）：$shown');
  }
  final bytes = Uint8List.fromList(resp.bodyBytes);
  onProgress?.call(bytes.length, bytes.length);
  final blob = html.Blob([bytes]);
  final href = html.Url.createObjectUrlFromBlob(blob);
  final a = html.AnchorElement(href: href)
    ..download = suggestedName
    ..style.display = 'none';
  html.document.body?.children.add(a);
  a.click();
  a.remove();
  html.Url.revokeObjectUrl(href);
  return suggestedName;
}
