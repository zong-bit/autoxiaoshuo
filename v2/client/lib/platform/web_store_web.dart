// Web 实现：localStorage + window.open（`dart:html` 只在 Web 编译时被选中）。
// ignore_for_file: deprecated_member_use, avoid_web_libraries_in_flutter
import 'dart:html' as html;

String? readWebStore(String key) => html.window.localStorage[key];

void writeWebStore(String key, String value) {
  html.window.localStorage[key] = value;
}

String webOrigin() => html.window.location.origin;

Future<void> openExternal(String url) async {
  html.window.open(url, '_blank');
}
