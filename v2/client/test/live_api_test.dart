// 客户端 × **真实服务端** 联调（需先起 v2 服务端；默认连 127.0.0.1:8790，可用 --dart-define=V2_BASE=... 改）。
// 覆盖：新建任务 → 出现在列表（运行中）→ 会话/日志在长 → 取消真停。
// **默认不跑**：需显式 --dart-define=V2_LIVE=true 才联调（避免常规 flutter test 误连本地服务端/触发 LLM）。
// 服务端不可达时如实跳过（打印原因），不伪装通过。
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';

const _base = String.fromEnvironment('V2_BASE', defaultValue: 'http://127.0.0.1:8790');
const _live = bool.fromEnvironment('V2_LIVE');
const _story = '雨下了一整夜，老周蹲在修表摊的棚子底下抽烟。\n'
    '一个年轻女人踩着水洼走进来，右腿的义肢发出咔哒声。\n'
    '老周递给她一条干毛巾和半碗热汤。\n'
    '女人道谢后把汤喝完，起身往市场口走去。';

Future<T?> _poll<T>(Future<T?> Function() probe, bool Function(T) done, Duration timeout) async {
  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    final value = await probe();
    if (value != null && done(value)) return value;
    await Future<void>.delayed(const Duration(milliseconds: 1500));
  }
  return null;
}

void main() {
  final api = Api(_base);

  test('live: 新建任务 → 客户端列表可见 → 会话/日志在长 → 取消真停', () async {
    if (!_live) {
      debugPrint('[live] 跳过：未开启联调（用 --dart-define=V2_LIVE=true 运行本文件）');
      return;
    }
    try {
      await api.jobs();
    } catch (e) {
      debugPrint('[live] 跳过：服务端 $_base 不可达（$e）——请先 npm run serve 再跑本文件');
      return;
    }

    final created = await api.createJob(name: 'flutter-live', story: _story);
    final jobId = created.jobId;
    debugPrint('[live] 已建任务 jobId=$jobId');
    expect(jobId.startsWith('job-'), isTrue);

    // ① 出现在客户端任务列表
    final jobs = await _poll(() async => await api.jobs(), (r) => r.jobs.any((j) => j.id == jobId), const Duration(seconds: 20));
    expect(jobs, isNotNull, reason: '新建的任务没有出现在 /api/jobs 列表里');
    final Job listed = jobs!.jobs.firstWhere((j) => j.id == jobId);
    debugPrint('[live] 列表可见：${listed.id} running=${listed.running} 会话=${listed.sessionCount} 段=${listed.segments.length}');

    // ② 总控真的跑起来：日志里有 conductor action + call_agent；会话 conductor 在长
    final logJson = await _poll(
      () async => await api.log(jobId, tail: 200),
      (m) {
        final lines = (m['lines'] as List?) ?? const [];
        final hasAction = lines.any((l) => l is Map && l['type'] == 'conductor' && l['phase'] == 'action');
        final hasCall = lines.any((l) => l is Map && l['type'] == 'call_agent');
        return hasAction && hasCall;
      },
      const Duration(minutes: 3),
    );
    expect(logJson, isNotNull, reason: '3 分钟内未看到 conductor action + call_agent');
    final lines = (logJson!['lines'] as List?) ?? const [];
    final actions = lines.where((l) => l is Map && l['type'] == 'conductor' && l['phase'] == 'action').toList();
    final calls = lines.where((l) => l is Map && l['type'] == 'call_agent').toList();
    debugPrint('[live] conductor action=${actions.length}  call_agent=${calls.length}  首个子agent=${calls.isEmpty ? "?" : (calls.first as Map)["agent"]}');

    final agents = await api.sessions(jobId);
    final conductor = agents.agents.where((a) => a.id == 'conductor').toList();
    expect(conductor, isNotEmpty, reason: '没有 conductor 会话');
    debugPrint('[live] 会话：${agents.agents.map((a) => "${a.id}(${a.entries})").join(", ")}');
    expect(conductor.first.entries, greaterThan(0));

    // ③ 取消真停
    final cancel = await api.cancelJob(jobId);
    debugPrint('[live] 取消返回 running=${cancel["running"]} note=${cancel["note"]}');
    expect(cancel['ok'], true);
    final stopped = await _poll(() async => await api.job(jobId), (j) => j.running == false, const Duration(seconds: 90));
    expect(stopped, isNotNull, reason: '取消后 90 秒内 running 仍为 true');
    debugPrint('[live] 取消后 running=${stopped!.running}');
  }, timeout: const Timeout(Duration(minutes: 8)));
}

