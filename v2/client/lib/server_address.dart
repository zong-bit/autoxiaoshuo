// 服务端地址的**唯一一份实现**：常量、校验、规范化、读/写本地配置、最近使用列表。
//
// 落盘位置沿用既有约定（与 update_state.json 同目录）：%APPDATA%/H3剧情工作台_v2/server_address.json。
// 不引入新依赖；**不塞进服务端 settings.json**（那是服务端配置，客户端地址是客户端本地的事）。
//
// 铁律：非法就说非法（返回具体原因）、没保存过就说没保存过（如实标注来源＝默认）、文件坏了也用默认值并说明，绝不崩。
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show kIsWeb;

import 'platform/web_store.dart';

/// 默认服务端地址（**唯一一份**）。读不到/保存值非法时回退到这里。
const String kDefaultBase = 'http://127.0.0.1:8790';

/// 当前平台的默认地址：桌面＝127.0.0.1:8790；Web＝当前站点 origin（同一个 Node 服务托管 Web 客户端）。
String defaultBaseForPlatform() {
  if (!kIsWeb) return kDefaultBase;
  final origin = webOrigin();
  return origin.isEmpty ? kDefaultBase : origin;
}

/// 最近使用地址最多保留 5 条。
const int kMaxRecentAddresses = 5;

/// 地址来源口径：default＝没保存过（用默认）；saved＝已保存。
const String kSourceDefault = 'default';
const String kSourceSaved = 'saved';

String sourceLabelOf(String source) => source == kSourceSaved ? '已保存' : '默认';

/// 本地地址配置的**如实**状态。
class ServerAddressState {
  const ServerAddressState({
    required this.current,
    required this.source,
    this.recent = const [],
    this.note = '',
    this.token = '',
    this.serverMode = 'attach',
    this.serverDir = '',
    this.nodePath = '',
  });

  final String current; // 当前生效地址
  final String source; // 'default' | 'saved'
  final List<String> recent; // 最近使用（最近优先，最多 5 条）
  final String note; // 人话说明（如「未保存过地址，使用默认 …」）；空＝没有需要额外说明的
  // 服务端访问令牌（对应服务端 settings.security.apiToken；留空＝不校验/仅本机）。
  final String token;
  // 服务端启动方式（桌面端）：attach＝只连接；spawn＝连不上时自动拉起本机 Node 服务端。
  final String serverMode; // 'attach' | 'spawn'
  // spawn 模式用：服务端目录（含 lib/server.js）与 node 可执行文件路径；留空＝PATH 里的 node。
  final String serverDir;
  final String nodePath;

  ServerAddressState copyWith({
    String? current,
    String? source,
    List<String>? recent,
    String? note,
    String? token,
    String? serverMode,
    String? serverDir,
    String? nodePath,
  }) =>
      ServerAddressState(
        current: current ?? this.current,
        source: source ?? this.source,
        recent: recent ?? this.recent,
        note: note ?? this.note,
        token: token ?? this.token,
        serverMode: serverMode ?? this.serverMode,
        serverDir: serverDir ?? this.serverDir,
        nodePath: nodePath ?? this.nodePath,
      );
}

/// 保存被拒时抛出（带**具体原因**，交给界面原样显示）。
class ServerAddressException implements Exception {
  ServerAddressException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// 校验服务端地址：合法返回 null，不合法返回**具体原因**（不静默）。
/// 口径：必须以 http:// 或 https:// 开头；主机名非空；端口可省略。
String? validateServerAddress(String raw) {
  final s = raw.trim();
  if (s.isEmpty) return '地址不能为空';
  if (!s.startsWith('http://') && !s.startsWith('https://')) {
    final scheme = RegExp(r'^([a-zA-Z][a-zA-Z0-9+.-]*):').firstMatch(s)?.group(1);
    return scheme == null
        ? '必须以 http:// 或 https:// 开头（例如 http://127.0.0.1:8790；端口可省略）'
        : '协议「$scheme:」不支持，必须以 http:// 或 https:// 开头';
  }
  final uri = Uri.tryParse(s);
  if (uri == null) return '不是合法的 URL：$s';
  if (uri.host.isEmpty) return '缺少主机名（例如 127.0.0.1 或 100.126.7.11）';
  return null;
}

/// 规范化：去掉首尾空白与结尾多余的 '/'（保留 http:// 之后的根路径）。
String normalizeBase(String raw) {
  var s = raw.trim();
  while (s.endsWith('/') && s.length > 'https://'.length) {
    s = s.substring(0, s.length - 1);
  }
  return s;
}

/// 本地配置目录（与 update_state.json 同目录：%APPDATA%/H3剧情工作台_v2/）。
Directory serverAddressDir() {
  final base = Platform.environment['APPDATA'] ?? Directory.systemTemp.path;
  return Directory('$base${Platform.pathSeparator}H3剧情工作台_v2');
}

/// 本地地址配置文件（测试可传入临时目录，避免污染真实 APPDATA）。
File serverAddressFile([Directory? dir]) =>
    File('${(dir ?? serverAddressDir()).path}${Platform.pathSeparator}server_address.json');

ServerAddressState _fallbackState(String fallback, String note) =>
    ServerAddressState(current: fallback, source: kSourceDefault, note: note);

/// 解析地址配置正文（桌面文件 / Web localStorage 共用同一套校验与回退口径）。
ServerAddressState _parseAddressText(String text, String fallback) {
  Map<String, dynamic> data;
  try {
    final decoded = jsonDecode(text);
    if (decoded is! Map) throw const FormatException('不是 JSON 对象');
    data = Map<String, dynamic>.from(decoded);
  } catch (e) {
    return _fallbackState(fallback, '地址配置损坏（$e），使用默认 $fallback');
  }
  final rawCurrent = (data['current'] ?? '').toString();
  final recent = <String>[];
  final rawRecent = data['recent'];
  if (rawRecent is List) {
    for (final e in rawRecent) {
      final s = e.toString();
      if (validateServerAddress(s) == null && !recent.contains(s)) recent.add(s);
    }
  }
  final token = (data['token'] ?? '').toString();
  final serverMode = (data['serverMode'] ?? '').toString() == 'spawn' ? 'spawn' : 'attach';
  final serverDir = (data['serverDir'] ?? '').toString();
  final nodePath = (data['nodePath'] ?? '').toString();
  final reason = validateServerAddress(rawCurrent);
  if (reason != null) {
    return ServerAddressState(
      current: fallback,
      source: kSourceDefault,
      recent: recent.take(kMaxRecentAddresses).toList(),
      token: token,
      serverMode: serverMode,
      serverDir: serverDir,
      nodePath: nodePath,
      note: rawCurrent.isEmpty
          ? '未保存过有效地址，使用默认 $fallback'
          : '保存的地址不合法（$reason），回退默认 $fallback',
    );
  }
  return ServerAddressState(
    current: normalizeBase(rawCurrent),
    source: kSourceSaved,
    recent: recent.take(kMaxRecentAddresses).toList(),
    token: token,
    serverMode: serverMode,
    serverDir: serverDir,
    nodePath: nodePath,
  );
}

/// 读取本地地址配置（桌面读文件 / Web 读 localStorage）：
///   · 没保存过 → 默认地址，来源＝默认，note 如实说明；
///   · 损坏/非法 → 默认地址，note 如实说明（**不崩**）。
Future<ServerAddressState> loadServerAddress([Directory? dir]) async {
  final fallback = defaultBaseForPlatform();
  if (kIsWeb) {
    final text = readWebStore('h3v2_server_address');
    if (text == null || text.isEmpty) {
      return _fallbackState(fallback, 'Web 版：使用当前站点地址 $fallback');
    }
    return _parseAddressText(text, fallback);
  }
  final file = serverAddressFile(dir);
  String text;
  try {
    text = await file.readAsString();
  } on FileSystemException {
    return _fallbackState(fallback, '未保存过地址，使用默认 $fallback');
  } catch (e) {
    return _fallbackState(fallback, '读取地址配置失败（$e），使用默认 $fallback');
  }
  return _parseAddressText(text, fallback);
}

/// 保存服务端地址（桌面写文件 / Web 写 localStorage）：先**校验**（非法抛 ServerAddressException，带原因），
/// 再写入 current 并把该地址并入最近使用列表（最近优先、去重、最多 5 条）。
Future<ServerAddressState> saveServerAddress(
  String raw, {
  Directory? dir,
  String? token,
  String? serverMode,
  String? serverDir,
  String? nodePath,
}) async {
  final reason = validateServerAddress(raw);
  if (reason != null) throw ServerAddressException(reason);
  final base = normalizeBase(raw);
  final prev = await loadServerAddress(dir);
  final recent = <String>[base, ...prev.recent.where((e) => e != base)].take(kMaxRecentAddresses).toList();
  final state = ServerAddressState(
    current: base,
    source: kSourceSaved,
    recent: recent,
    token: token ?? prev.token,
    serverMode: serverMode ?? prev.serverMode,
    serverDir: serverDir ?? prev.serverDir,
    nodePath: nodePath ?? prev.nodePath,
  );
  if (kIsWeb) {
    writeWebStore('h3v2_server_address', jsonEncode({
      'current': state.current,
      'recent': state.recent,
      'token': state.token,
      'serverMode': state.serverMode,
      'serverDir': state.serverDir,
      'nodePath': state.nodePath,
      'at': DateTime.now().toIso8601String(),
    }));
  } else {
    await _write(state, dir);
  }
  return state;
}

/// 删除最近使用列表里的**单条**（不影响当前地址；当前地址仍照旧生效）。
Future<ServerAddressState> removeRecentAddress(String base, {Directory? dir}) async {
  final prev = await loadServerAddress(dir);
  final recent = prev.recent.where((e) => e != base).toList();
  final state = prev.copyWith(recent: recent, note: '');
  if (kIsWeb) {
    writeWebStore('h3v2_server_address', jsonEncode({
      'current': state.current,
      'recent': state.recent,
      'token': state.token,
      'serverMode': state.serverMode,
      'serverDir': state.serverDir,
      'nodePath': state.nodePath,
      'at': DateTime.now().toIso8601String(),
    }));
  } else {
    await _write(state, dir);
  }
  return state;
}

Future<void> _write(ServerAddressState state, Directory? dir) async {
  final file = serverAddressFile(dir);
  await file.parent.create(recursive: true);
  await file.writeAsString(jsonEncode({
    'current': state.current,
    'recent': state.recent,
    'token': state.token,
    'serverMode': state.serverMode,
    'serverDir': state.serverDir,
    'nodePath': state.nodePath,
    'at': DateTime.now().toIso8601String(),
  }));
}
