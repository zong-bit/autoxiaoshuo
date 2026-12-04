// 桌面端自动拉起服务端（2026-12-03 开源化）：
//   · 仅当本地配置 serverMode == 'spawn' 且地址是**本机回环**时尝试；Web 端永远不做（浏览器不能起进程）。
//   · 先探一次 /api/jobs：已在线就直接用（不重复起第二个进程）。
//   · 验不过服务端目录/入口文件就**如实返回失败原因**，绝不假装成功。
//   · 拉起后轮询直到就绪（默认 60 秒）；超时也如实返回。
import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart' show kIsWeb;

import 'api.dart';
import 'server_address.dart';

bool _isLoopback(String host) {
  final h = host.toLowerCase();
  return h == '127.0.0.1' || h == 'localhost' || h == '::1' || h == '[::1]';
}

class ServerLaunchResult {
  const ServerLaunchResult({required this.status, this.message = ''});
  // attached＝本来就开着；spawned＝本次拉起并就绪；skipped＝不需要/不适用；failed＝失败（message 是原因）。
  final String status;
  final String message;
}

/// 尝试确保本机服务端可用（已在线/自动拉起）。不会抛异常。
Future<ServerLaunchResult> ensureServerRunning(ServerAddressState st) async {
  if (kIsWeb) return const ServerLaunchResult(status: 'skipped', message: 'Web 端不能拉起服务端');
  if (st.serverMode != 'spawn') return const ServerLaunchResult(status: 'skipped', message: '未启用自动拉起');
  final uri = Uri.tryParse(st.current);
  if (uri == null || !_isLoopback(uri.host)) {
    return const ServerLaunchResult(status: 'skipped', message: '地址不是本机回环，不能自动拉起');
  }
  // 在线探测（用真实接口，不是 ping 端口）。
  final probe = Api(st.current, token: st.token);
  try {
    await probe.jobs();
    return const ServerLaunchResult(status: 'attached');
  } on ApiException {
    // 连不上 → 继续尝试拉起
  } finally {
    probe.dispose();
  }

  final serverDir = st.serverDir.trim();
  if (serverDir.isEmpty) {
    return const ServerLaunchResult(status: 'failed', message: '未配置「服务端目录」（设置 → 服务端地址 → 自动拉起）');
  }
  final sep = Platform.pathSeparator;
  final script = File('$serverDir${sep}lib${sep}server.js');
  if (!await script.exists()) {
    return ServerLaunchResult(status: 'failed', message: '服务端入口不存在：${script.path}');
  }
  final node = st.nodePath.trim().isEmpty ? 'node' : st.nodePath.trim();
  try {
    await Process.start(
      node,
      [script.path],
      workingDirectory: serverDir,
      mode: ProcessStartMode.detached,
      runInShell: false,
    );
  } catch (e) {
    return ServerLaunchResult(status: 'failed', message: '启动服务端失败：$e');
  }

  final deadline = DateTime.now().add(const Duration(seconds: 60));
  while (DateTime.now().isBefore(deadline)) {
    await Future<void>.delayed(const Duration(milliseconds: 700));
    final p = Api(st.current, token: st.token);
    try {
      await p.jobs();
      return const ServerLaunchResult(status: 'spawned');
    } on ApiException {
      // 还没就绪，继续等
    } finally {
      p.dispose();
    }
  }
  return const ServerLaunchResult(status: 'failed', message: '服务端已启动但 60 秒内未就绪（看服务端日志/端口 8790）');
}
