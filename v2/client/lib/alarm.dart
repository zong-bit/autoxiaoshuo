// 闹钟式提醒（用户 2026-10-10 定；2026-10-11 改口径）：有**新**的「待确认工序」时响一声提示音。
// 为什么不是循环：用户 2026-10-11 明确「那个声音响一次就行了」——同一批待确认**只响一次**，不循环、
// 也不因每轮刷新列表而重复响；再来**新的**待确认卡才会再响一次。
//
// 实现：把随包 assets/alarm.wav 落到临时文件，用 Windows 自带 PowerShell 的 SoundPlayer 播放一次；
// 不再需要"停循环"（播完即结束）。**不引入第三方依赖**（无需 pub 网络）。
import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show rootBundle;

// Web 提示音：条件导入（Web 用 Web Audio 合成；其它平台空实现）。
import 'alarm_stub.dart' if (dart.library.js_interop) 'alarm_web.dart' as web_alarm;

class AlarmService {
  AlarmService._();
  static final AlarmService instance = AlarmService._();

  Process? _proc;
  String? _wavPath;
  final Set<String> _acked = {}; // 已「我知道了」的 gateId（不再响）
  final Set<String> _rung = {}; // 已经为它响过一次的 gateId（同一批**不重复响**）

  bool get ringing => _proc != null;

  // 每次刷新任务列表时调用：pendingIds＝当前所有待确认卡的 gateId（跨任务）。
  // 只有出现**没响过的**新待确认卡才响一声；同一批重复调用不会重复响。
  Future<void> update(Iterable<String> pendingIds) async {
    final ids = pendingIds.where((s) => s.isNotEmpty).toList();
    final fresh = ids.where((id) => !_acked.contains(id) && !_rung.contains(id)).toList();
    if (fresh.isEmpty) return;
    _rung.addAll(fresh);
    await _ringOnce();
  }

  // 用户点「我知道了 / 静音本次」：把当前待确认的都记为已确认（不再响），并立即停声。
  Future<void> acknowledgeAll(Iterable<String> pendingIds) async {
    _acked.addAll(pendingIds.where((s) => s.isNotEmpty));
    await _stop();
  }

  Future<String?> _ensureWav() async {
    final cached = _wavPath;
    if (cached != null && File(cached).existsSync()) return cached;
    try {
      final data = await rootBundle.load('assets/alarm.wav');
      final dir = Directory.systemTemp.createTempSync('h3_alarm_');
      final f = File('${dir.path}${Platform.pathSeparator}alarm.wav');
      await f.writeAsBytes(data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes), flush: true);
      _wavPath = f.path;
      return f.path;
    } catch (e) {
      debugPrint('[v2-client] 闹钟音准备失败（不影响运行）：$e');
      return null;
    }
  }

  // 响一声（PlaySync 播完即退出；**没有 while 循环**）。
  Future<void> _ringOnce() async {
    if (_proc != null) return;
    // Web 版：浏览器里不启 PowerShell，改用 index.html 里的 Web Audio 合成两声短音。
    // 注意：浏览器要求先有一次用户点击才能出声（index.html 已在 pointerdown 时解锁 AudioContext）。
    if (kIsWeb) {
      web_alarm.playWebAlarm();
      debugPrint('[v2-client] Web 提示音：响一声（有待确认/等你回答）');
      return;
    }
    final wav = await _ensureWav();
    if (wav == null) return;
    final esc = wav.replaceAll("'", "''");
    try {
      final p = await Process.start('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
        "(New-Object Media.SoundPlayer '$esc').PlaySync()",
      ]);
      _proc = p;
      // 播完自己退出 → 清引用（下次有**新**待确认卡时还能再响一次）。
      unawaited(p.exitCode.then((_) { if (identical(_proc, p)) _proc = null; }));
      debugPrint('[v2-client] 闹钟提醒：响一声（有待确认工序）');
    } catch (e) {
      _proc = null;
      debugPrint('[v2-client] 闹钟播放失败（不影响运行）：$e');
    }
  }

  Future<void> _stop() async {
    final p = _proc;
    _proc = null;
    if (p == null) return;
    try {
      p.kill();
    } catch (_) {}
    debugPrint('[v2-client] 闹钟提醒：已停止');
  }
}
