// 桌面/VM：不该调用本函数（download.dart 只在 Web 分支调用）。
Future<String?> downloadInBrowser({
  required String url,
  required String suggestedName,
  void Function(int received, int total)? onProgress,
}) async {
  return null;
}
