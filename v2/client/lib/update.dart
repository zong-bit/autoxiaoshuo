// 在线升级（客户端侧，**唯一一份实现**）：客户端真实版本读取、更新信息模型、下载 / 校验 / 静默「原地」安装、
// 更新未生效自检、「以后再说」记忆（按版本号记，版本变了才再提示）。口径与旧系统一致：能发现新版本 → 提示 → 一键更新。
//
// 铁律：失败一律如实（下载失败 / 校验不过 / 安装器起不来 / 装了没生效 → 说清原因 + 兜底），绝不静默失败、绝不假装成功。
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show kIsWeb, debugPrint;
import 'package:http/http.dart' as http;
import 'package:package_info_plus/package_info_plus.dart';

import 'platform/web_store.dart';

/// 本客户端**编译时**版本常量：**只作兜底**，不代表真实运行的那份 exe。
/// 真实版本一律由 [loadClientVersion] 从 exe 的版本资源读（package_info_plus → Windows 读 ProductVersion，
/// 其来源是 pubspec.yaml 的 `version:`，由 Flutter 写进 windows/runner/Runner.rc）。
/// 变更版本时：pubspec.yaml 与这里**一起改**（打包脚本 build-installer.ps1 以 pubspec 为准写 installer.iss）。
const String kClientVersion = '0.9.31';

/// 自动检查间隔：启动后检查一次，之后每 N 小时检查一次。N=6（够及时，又不至于频繁打扰）。
const Duration kUpdateCheckInterval = Duration(hours: 6);

// ───────────────────────── 真实版本（唯一读取处）─────────────────────────

/// 客户端**真实版本**（唯一读取处）。读不到就**如实标「版本未知」**，绝不把兜底常量当成真的。
class ClientVersion {
  ClientVersion({required this.real, required this.source, required this.note});

  /// 真实版本号（如 `0.7.7`）；读不到＝空串。
  final String real;

  /// 来源：`exe`（真的从 exe 版本资源读到） / `unknown`（读不到，如实标未知）。
  final String source;

  /// 来源说明或失败原因（如实）。
  final String note;

  bool get isReal => real.isNotEmpty;
  bool get usingFallback => !isReal;

  /// 界面上显示的版本：真实版本，或如实「版本未知」。
  String get display => isReal ? real : '版本未知';

  /// 发给服务端做更新判断用的版本：真实版本优先；读不到时才用兜底常量（[note] 里已说明，界面上也标了兜底）。
  String get forUpdateCheck => isReal ? real : kClientVersion;
}

/// 读客户端真实版本（**唯一实现**）。测试可注入 [readExeVersion] 以避开平台插件。
Future<ClientVersion> loadClientVersion({Future<String> Function()? readExeVersion}) async {
  final reader = readExeVersion ?? _readExeVersionFromPlatform;
  try {
    final v = normalizeVersion(await reader());
    if (v.isNotEmpty) {
      return ClientVersion(real: v, source: 'exe', note: '读自 exe 版本资源（ProductVersion）');
    }
    return ClientVersion(real: '', source: 'unknown', note: 'exe 的版本资源为空');
  } catch (e) {
    return ClientVersion(real: '', source: 'unknown', note: '读取 exe 版本资源失败：$e');
  }
}

/// 平台实现：package_info_plus 在 Windows 上读 `Platform.resolvedExecutable` 的 FileVersionInfo。
Future<String> _readExeVersionFromPlatform() async {
  final info = await PackageInfo.fromPlatform();
  return info.buildNumber.isEmpty ? info.version : '${info.version}+${info.buildNumber}';
}

/// 归一化为「比较/展示用」的版本主体：去掉 `+build`（0.7.7+1 → 0.7.7）与首尾空白（唯一口径）。
String normalizeVersion(String raw) {
  final v = raw.trim();
  final plus = v.indexOf('+');
  return (plus >= 0 ? v.substring(0, plus) : v).trim();
}

/// 当前正在运行的那份 exe 的完整路径（唯一来源；Web 没有 exe，返回空串）。
String currentExePath() => kIsWeb ? '' : Platform.resolvedExecutable;

/// 数字分段比较两个点分版本号（**唯一实现**）：a>b 为正、a<b 为负、相等 0。
/// 必须按数字比：字符串比会把 `0.10.0` 当成小于 `0.9.9`。
int compareVersions(String a, String b) {
  final pa = _versionParts(a);
  final pb = _versionParts(b);
  final len = pa.length > pb.length ? pa.length : pb.length;
  for (var i = 0; i < len; i += 1) {
    final da = i < pa.length ? pa[i] : 0;
    final db = i < pb.length ? pb[i] : 0;
    if (da != db) return da - db;
  }
  return 0;
}

List<int> _versionParts(String v) =>
    normalizeVersion(v).split('.').map((s) => int.tryParse(s) ?? 0).toList();

/// 安装目录候选（与 `scripts/start-client.ps1` 的探测顺序一致）：
/// `%LOCALAPPDATA%\Programs\xiaoshuo_v2_client`（Inno `{autopf}` + `PrivilegesRequired=lowest` 的实际落点）、
/// `%ProgramFiles%\xiaoshuo_v2_client`、`%ProgramFiles(x86)%\xiaoshuo_v2_client`。
List<String> installDirCandidates() {
  if (kIsWeb) return const [];
  final env = Platform.environment;
  final out = <String>[];
  final local = env['LOCALAPPDATA'];
  if (local != null && local.isNotEmpty) {
    out.add('$local\\Programs\\xiaoshuo_v2_client');
  }
  for (final key in const ['ProgramFiles', 'ProgramFiles(x86)']) {
    final root = env[key];
    if (root != null && root.isNotEmpty) {
      out.add('$root\\xiaoshuo_v2_client');
    }
  }
  return out;
}

/// 这份 exe 是否在「安装目录」里；不在＝很可能在跑开发构建（`build\...\Release\`）。
bool isInstalledBuild(String exePath) {
  final norm = exePath.toLowerCase().replaceAll('/', '\\');
  for (final dir in installDirCandidates()) {
    final d = dir.toLowerCase().replaceAll('/', '\\');
    if (norm == d || norm.startsWith('$d\\')) return true;
  }
  return false;
}

/// exe 所在目录（原地升级的目标目录）；拿不到目录返回空串。
String dirOf(String filePath) {
  final i = filePath.lastIndexOf(RegExp(r'[\\/]'));
  return i <= 0 ? '' : filePath.substring(0, i);
}

/// 服务端 `GET /api/update?current=` 的**如实**回执（有包 / 没包 / current 非法都如实表达）。
class UpdateInfo {
  UpdateInfo({
    required this.ok,
    required this.latestVersion,
    required this.latestFile,
    required this.latestBytes,
    required this.downloadUrl,
    required this.current,
    required this.hasUpdate,
    required this.note,
    required this.error,
  });

  final bool ok;
  final String latestVersion; // 服务端最新安装包版本；没有包＝空串
  final String latestFile; // 最新安装包文件名
  final int latestBytes; // 最新安装包字节数（真实）
  final String downloadUrl; // 下载地址（相对服务端根，如 /api/update/download）
  final String current; // 服务端回显的 current
  final bool hasUpdate; // 最新包版本 > 当前版本 时为 true
  final String note; // 人话结论（服务端给的原话）
  final String error; // 请求失败时的原因（非空即失败）

  factory UpdateInfo.fromJson(Map<String, dynamic> j) {
    final latest = (j['latest'] as Map?) ?? const {};
    return UpdateInfo(
      ok: j['ok'] == true,
      latestVersion: (latest['version'] ?? '').toString(),
      latestFile: (latest['file'] ?? '').toString(),
      latestBytes: (latest['bytes'] as num?)?.toInt() ?? 0,
      downloadUrl: (latest['downloadUrl'] ?? '').toString(),
      current: (j['current'] ?? '').toString(),
      hasUpdate: j['hasUpdate'] == true,
      note: (j['note'] ?? '').toString(),
      error: (j['error'] ?? '').toString(),
    );
  }
}

/// 字节数 → 人话大小（如 24.0 MB）。
String formatMb(int bytes) {
  if (bytes >= 1024 * 1024) return '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB';
  if (bytes >= 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  return '$bytes B';
}

/// 是否该弹更新提示（**唯一判据**）：服务端说有更新、有最新版本号，且**该版本没被「以后再说」过**。
/// 「以后再说」按版本号记住：同一版本不再提示；版本变了（latestVersion 变化）才再提示。
bool shouldPromptUpdate(UpdateInfo info, String dismissedVersion) =>
    info.ok && info.hasUpdate && info.latestVersion.isNotEmpty && info.latestVersion != dismissedVersion;

// ───────────────────────── 下载 / 校验 / 安装 ─────────────────────────

/// 流式下载安装包到 [filePath]（分块落盘，不进内存）；带进度回调。失败抛异常（带原因）。
Future<void> downloadInstaller({
  required String url,
  required String filePath,
  required int expectedBytes,
  void Function(int received, int total)? onProgress,
}) async {
  final client = http.Client();
  try {
    final resp = await client.send(http.Request('GET', Uri.parse(url)));
    if (resp.statusCode != 200) {
      final text = await resp.stream.bytesToString();
      final shown = text.length > 240 ? text.substring(0, 240) : text;
      throw Exception('下载失败（HTTP ${resp.statusCode}）：$shown');
    }
    final total = resp.contentLength ?? expectedBytes;
    final sink = File(filePath).openWrite();
    var received = 0;
    try {
      await for (final chunk in resp.stream) {
        sink.add(chunk);
        received += chunk.length;
        onProgress?.call(received, total);
      }
    } finally {
      await sink.flush();
      await sink.close();
    }
  } finally {
    client.close();
  }
}

/// 校验下载到的安装包：**大小必须与会话里声明的字节数一致**，且是有效的 Windows 可执行文件（MZ 头）。
/// 校验不过 → 抛异常（说清哪一条不通过），绝不静默放行。
Future<void> verifyInstaller(String filePath, {required int expectedBytes}) async {
  final file = File(filePath);
  final length = await file.length();
  if (length <= 0) throw Exception('下载的文件是空文件，校验不通过');
  if (expectedBytes > 0 && length != expectedBytes) {
    throw Exception('下载文件大小与安装包不一致（期望 $expectedBytes 字节，实际 $length 字节），校验不通过');
  }
  final raf = await file.open();
  try {
    final head = await raf.read(2);
    if (head.length < 2 || head[0] != 0x4D || head[1] != 0x5A) {
      throw Exception('下载文件不是有效的 Windows 可执行文件（缺少 MZ 头），校验不通过');
    }
  } finally {
    await raf.close();
  }
}

/// Inno Setup 的静默安装**基础**参数（**唯一一份**）：
/// `/SILENT` 不弹安装界面、`/NOCANCEL` 禁止取消；
/// **`/CLOSEAPPLICATIONS /RESTARTAPPLICATIONS`**＝安装器自己把占用文件的进程关掉并在装完后重新拉起——
/// 不加这两个，安装器在替换**正在运行的客户端 exe** 时可能被"文件被占用"挡下。
const List<String> kSilentInstallArgs = ['/SILENT', '/NOCANCEL', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS'];

/// 构造本次静默安装的**完整参数**（**唯一实现**）：在基础参数后带上 `/DIR=<安装目录>` 做**原地升级**。
/// 传当前 exe 所在目录 → 安装器覆盖同一份 exe，而不是装到 `{autopf}` 默认目录去
/// （否则就会出现用户报的"更新之后版本号并没有变"：装到了别处，用户跑的还是原来那份）。
List<String> buildSilentInstallArgs(String installDir) => [...kSilentInstallArgs, '/DIR=$installDir'];

/// 展示用的完整命令行（供日志 / 自检如实贴出）；路径含空格时加引号。
String silentInstallCommandLine(String installerPath, String installDir) {
  String q(String s) => s.contains(' ') ? '"$s"' : s;
  return [q(installerPath), ...kSilentInstallArgs, '/DIR="$installDir"'].join(' ');
}

/// 以 detached 方式静默启动安装器（**原地升级**到 [installDir]）：本进程随后退出，安装器继续独立跑完。
Future<void> launchSilentInstaller(String filePath, {required String installDir}) async {
  if (kIsWeb) throw UnsupportedError('Web 版不需要安装更新；刷新页面即可');
  if (!Platform.isWindows) throw UnsupportedError('自动更新目前只支持 Windows 客户端');
  if (installDir.isEmpty) throw Exception('拒绝启动安装器：拿不到当前程序目录，无法原地升级');
  debugPrint('[v2-client] 静默安装命令：${silentInstallCommandLine(filePath, installDir)}');
  await Process.start(filePath, buildSilentInstallArgs(installDir), mode: ProcessStartMode.detached);
}

/// 更新包落地的临时目录（固定子目录，便于「打开安装包所在目录」兜底）。
Directory updateDownloadDir() =>
    Directory('${Directory.systemTemp.path}${Platform.pathSeparator}h3v2_update');

/// 完整更新流程：下载 → 校验 → **先把「期望版本 + 更新前版本 + 当前 exe 路径 + 安装包路径」写进本地状态** →
/// 带 `/DIR=<当前 exe 目录>` 静默启动安装器（原地升级）。任一步失败即抛异常（原因如实带出）。
Future<void> runUpdateFlow(
  UpdateInfo info, {
  required String base,
  required String currentVersion,
  required String exePath,
  void Function(int received, int total)? onProgress,
}) async {
  if (kIsWeb) throw UnsupportedError('Web 版不需要安装更新；刷新页面即可');
  final rel = info.downloadUrl.isNotEmpty ? info.downloadUrl : '/api/update/download';
  final url = '$base${rel.startsWith('/') ? '' : '/'}$rel';
  final safeName = info.latestFile.replaceAll(RegExp(r'[\\/]'), '_');
  final name = safeName.isEmpty ? 'h3v2_setup_${info.latestVersion}.exe' : safeName;
  final dir = await updateDownloadDir().create(recursive: true);
  final filePath = '${dir.path}${Platform.pathSeparator}$name';
  await downloadInstaller(url: url, filePath: filePath, expectedBytes: info.latestBytes, onProgress: onProgress);
  await verifyInstaller(filePath, expectedBytes: info.latestBytes);
  final installDir = dirOf(exePath);
  if (installDir.isEmpty) throw Exception('拿不到当前程序所在目录（exePath="$exePath"），拒绝启动安装器');
  // 更新前落盘：下次启动据此自检「装了没生效」——绝不静默。
  await savePendingUpdate(
    expectedVersion: info.latestVersion,
    beforeVersion: currentVersion,
    exePath: exePath,
    installerPath: filePath,
  );
  await launchSilentInstaller(filePath, installDir: installDir);
}

/// 兜底一：在资源管理器里打开安装包所在目录。
Future<void> revealUpdateFolder() async {
  if (kIsWeb) return;
  final dir = await updateDownloadDir().create(recursive: true);
  if (Platform.isWindows) {
    await Process.start('explorer.exe', [dir.path], mode: ProcessStartMode.detached);
  } else {
    await Process.start('xdg-open', [dir.path], mode: ProcessStartMode.detached);
  }
}

/// 兜底二：用系统默认浏览器打开安装包下载地址（手动下载）。
Future<void> openUpdateUrl(String url) async {
  if (kIsWeb) {
    await openExternal(url);
    return;
  }
  if (Platform.isWindows) {
    await Process.start('cmd', ['/c', 'start', '', url], mode: ProcessStartMode.detached, runInShell: true);
  } else {
    await Process.start('xdg-open', [url], mode: ProcessStartMode.detached);
  }
}

// ───────────────────────── 本地更新状态（唯一一处）─────────────────────────

/// 更新状态文件（**唯一一份**）：`%APPDATA%/H3剧情工作台_v2/update_state.json`。
/// 同一份文件承载：①「以后再说」记忆 ②待自检的更新（期望版本/更新前版本/exe 路径/安装包路径）
/// ③最近一次启动读到的真实版本与路径、最近一次自检文案（便于事后核对"到底装没装上、跑的是哪一份"）。
File updateStateFile() {
  final base = Platform.environment['APPDATA'] ?? Directory.systemTemp.path;
  final dir = Directory('$base${Platform.pathSeparator}H3剧情工作台_v2');
  return File('${dir.path}${Platform.pathSeparator}update_state.json');
}

/// 读整份更新状态（不存在/损坏 → 空表，如实当作「没有记录」）。
Future<Map<String, dynamic>> loadUpdateState({File? file}) async {
  if (kIsWeb) {
    final text = readWebStore('h3v2_update_state');
    if (text == null || text.isEmpty) return <String, dynamic>{};
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map) return Map<String, dynamic>.from(decoded);
    } catch (_) {}
    return <String, dynamic>{};
  }
  try {
    final text = await (file ?? updateStateFile()).readAsString();
    final decoded = jsonDecode(text);
    if (decoded is Map) return Map<String, dynamic>.from(decoded);
  } catch (_) {
    // 没有/读不动 → 没有记录
  }
  return <String, dynamic>{};
}

/// 合并写回（**唯一写入口**）：保留未提到的键（避免「以后再说」记忆/上次更新记录被冲掉）。
Future<void> saveUpdateState(Map<String, dynamic> patch, {File? file}) async {
  if (kIsWeb) {
    final merged = await loadUpdateState(file: file);
    merged.addAll(patch);
    writeWebStore('h3v2_update_state', jsonEncode(merged));
    return;
  }
  final target = file ?? updateStateFile();
  final merged = await loadUpdateState(file: target);
  merged.addAll(patch);
  await target.parent.create(recursive: true);
  await target.writeAsString(jsonEncode(merged));
}

/// 读「已被『以后再说』忽略的版本号」；文件不存在/坏掉 → 空串（当作没忽略过，如实）。
Future<String> loadDismissedVersion() async =>
    (await loadUpdateState())['dismissedVersion']?.toString() ?? '';

/// 记下「已被『以后再说』忽略的版本号」（下次同版本不再提示）。
Future<void> saveDismissedVersion(String version) =>
    saveUpdateState({'dismissedVersion': version, 'dismissedAt': DateTime.now().toIso8601String()});

/// 更新**开始前**落盘：期望版本 / 更新前版本 / 当前 exe 路径 / 安装包路径（**唯一一处**）。
Future<void> savePendingUpdate({
  required String expectedVersion,
  required String beforeVersion,
  required String exePath,
  required String installerPath,
  File? file,
}) =>
    saveUpdateState({
      'expectedVersion': expectedVersion,
      'beforeVersion': beforeVersion,
      'exePath': exePath,
      'installerPath': installerPath,
      'updateStartedAt': DateTime.now().toIso8601String(),
    }, file: file);

/// 更新已生效 → 清掉待自检记录（不再重复提示）。
Future<void> clearPendingUpdate({File? file}) => saveUpdateState({
      'expectedVersion': '',
      'installerPath': '',
      'updateSettledAt': DateTime.now().toIso8601String(),
    }, file: file);

/// 启动时记录「这次读到的真实版本与 exe 路径」（用户/我们据此核对跑的是哪一份 exe）。
Future<void> saveLastRun(ClientVersion v, {File? file}) => saveUpdateState({
      'lastRunVersion': v.real,
      'lastRunVersionKnown': v.isReal,
      'lastRunExePath': currentExePath(),
      'lastRunAt': DateTime.now().toIso8601String(),
    }, file: file);

// ───────────────────────── 更新未生效自检（唯一一处）─────────────────────────

/// 一次启动自检的结论（**不静默**：有问题时 [message] 非空，界面照原话显示）。
class UpdateSelfCheck {
  UpdateSelfCheck({
    required this.pending,
    required this.applied,
    required this.expected,
    required this.actual,
    required this.exePath,
    required this.installerPath,
    required this.devBuild,
    required this.message,
  });

  final bool pending; // 有「期望版本 > 真实版本」的未生效更新
  final bool applied; // 版本已达到期望（可清记录）
  final String expected; // 期望版本（上次更新前记下的）
  final String actual; // 当前真实版本（读不到＝空串）
  final String exePath; // 当前运行的那份 exe
  final String installerPath; // 已下载的安装包
  final bool devBuild; // 当前 exe 不在安装目录（很可能在跑开发构建）
  final String message; // 如实文案；没问题时为空
}

/// 启动自检（**唯一实现**）：上次若下过更新包，这次比较「真实版本 vs 期望版本」。
/// 真实版本仍 < 期望 → 如实说明「更新似乎没生效」；并落盘自检文案（不静默）。
Future<UpdateSelfCheck> checkUpdateApplied(ClientVersion current, {File? file}) async {
  if (kIsWeb) {
    return UpdateSelfCheck(
      pending: false, applied: false, expected: '', actual: current.real,
      exePath: '', installerPath: '', devBuild: false, message: '',
    );
  }
  final state = await loadUpdateState(file: file);
  final expected = (state['expectedVersion'] ?? '').toString();
  final installerPath = (state['installerPath'] ?? '').toString();
  final exe = currentExePath();
  final dev = !isInstalledBuild(exe);
  if (expected.isEmpty) {
    return UpdateSelfCheck(
      pending: false, applied: false, expected: '',
      actual: current.real, exePath: exe, installerPath: '', devBuild: dev, message: '',
    );
  }
  if (!current.isReal) {
    return UpdateSelfCheck(
      pending: true, applied: false, expected: expected, actual: '',
      exePath: exe, installerPath: installerPath, devBuild: dev,
      message: '更新是否生效无法确认：当前 exe "$exe" 的版本读不出来（版本未知），上次更新期望 $expected；'
          '安装包已下载到 "$installerPath"，可手动安装或检查是否装到了别的目录。${devBuildNote(dev)}',
    );
  }
  if (compareVersions(current.real, expected) >= 0) {
    return UpdateSelfCheck(
      pending: false, applied: true, expected: expected, actual: current.real,
      exePath: exe, installerPath: installerPath, devBuild: dev, message: '',
    );
  }
  return UpdateSelfCheck(
    pending: true, applied: false, expected: expected, actual: current.real,
    exePath: exe, installerPath: installerPath, devBuild: dev,
    message: '更新似乎没生效：当前 exe "$exe" 版本 ${current.real}，期望 $expected；'
        '安装包已下载到 "$installerPath"，可手动安装或检查是否装到了别的目录。${devBuildNote(dev)}',
  );
}

/// 跑的是开发构建时的如实说明（不是安装版）。
String devBuildNote(bool dev) =>
    dev ? '（注意：你可能在运行开发构建（不是安装版），安装器装的不会影响这一份）' : '';

/// 把自检结论落盘（便于事后核对；不静默）。
Future<void> saveSelfCheck(UpdateSelfCheck c, {File? file}) => saveUpdateState({
      'updateNotice': c.message,
      'updateNoticePending': c.pending,
      'selfCheckAt': DateTime.now().toIso8601String(),
    }, file: file);

// ───────────────────────── 启动引导（版本事实，唯一一处）─────────────────────────

/// 本次启动的版本事实（供界面如实显示）。
class StartupVersionInfo {
  StartupVersionInfo({
    required this.version,
    required this.exePath,
    required this.devBuild,
    required this.selfCheck,
  });

  final ClientVersion version;
  final String exePath;
  final bool devBuild;
  final UpdateSelfCheck selfCheck;
}

/// 启动引导（**唯一实现**）：读真实版本 + 运行路径 → 自检上次更新是否生效 → 落盘
/// （最近一次启动读数 / 自检文案）；更新已生效则清掉待自检记录。
Future<StartupVersionInfo> loadStartupVersionInfo() async {
  // Web 版没有 exe/安装包：直接给「web」版本，别去调 PackageInfo / 本地文件（避免启动卡在「读取中」）。
  if (kIsWeb) {
    final v = ClientVersion(real: 'web', source: 'web', note: 'Web 版（浏览器，无 exe）');
    return StartupVersionInfo(
      version: v,
      exePath: '',
      devBuild: false,
      selfCheck: UpdateSelfCheck(
        pending: false, applied: false, expected: '', actual: v.real,
        exePath: '', installerPath: '', devBuild: false, message: '',
      ),
    );
  }
  final v = await loadClientVersion();
  final exePath = currentExePath();
  final sc = await checkUpdateApplied(v);
  if (sc.applied) await clearPendingUpdate();
  await saveLastRun(v);
  await saveSelfCheck(sc);
  return StartupVersionInfo(
    version: v,
    exePath: exePath,
    devBuild: !isInstalledBuild(exePath),
    selfCheck: sc,
  );
}
