// 桌面/VM 实现：没有浏览器存储；这些函数只在 Web 分支被调用，桌面返回空即可。
String? readWebStore(String key) => null;

void writeWebStore(String key, String value) {}

String webOrigin() => '';

Future<void> openExternal(String url) async {}
