// v0.9.9 断言（Q2 客户端展示）：
//   用户原话：「之前的任务我看到有质控说不通过，但是有没有重新出我也不知道」。
//   → 处理链要如实说因果：有重出＝「已于 HH:mm 重出」；无重出＝「尚未重出」（**不许留空、不许假装完成**）。
//   2026-10-07 补第三档：总控裁决过＝「总控已裁决：接受，不重出（依据…）」——
//   此前"已裁决接受"与"根本没人管"都显示 ⚠️ 尚未重出，用户被绕进去。
//   口径唯一一份实现在 handling_mapper.handlingPhrase（段视图 / 处理链弹窗共用）。
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/handling_mapper.dart';
import 'package:xiaoshuo_v2_client/models.dart';

JobHandling _h({required bool done, required bool ok, String at = '', HandlingDecision? decision}) => JobHandling(
      segment: 3,
      agent: 'qc:video',
      status: 'escalated',
      targetLabel: '第 3 段正片',
      summary: '第 3 段正片需重出',
      verdictAt: '2026-10-06T04:00:00',
      escalations: const [],
      reout: HandlingReout(done: done, ok: ok, count: done ? 1 : 0, at: at, detail: done ? '已重出（第 3 段正片出片）' : ''),
      decision: decision,
    );

void main() {
  test('Q2：有重出 → 显示「已重出 + 时间」', () {
    final p = handlingPhrase(_h(done: true, ok: true, at: '2026-10-06T04:12:00'));
    expect(p, contains('已于'));
    expect(p, contains('04:12'));
    expect(p, contains('重出'));
    expect(p, isNot(contains('尚未重出')));
  });

  test('Q2：无重出 → 明确显示「尚未重出」（不留空、不假装已完成）', () {
    final p = handlingPhrase(_h(done: false, ok: false));
    expect(p, contains('尚未重出'));
    expect(p, contains('第 3 段正片'));
  });

  test('Q2：重出失败也如实说（不当作已完成）', () {
    final p = handlingPhrase(_h(done: true, ok: false, at: '2026-10-06T04:20:00'));
    expect(p, contains('尝试重出但失败'));
  });

  // 2026-10-07 新增：总控裁决过 → 与"还没人管"必须能分开（用户报障：分不清）
  test('Q2：总控已裁决「接受，不重出」→ 显示裁决 + 依据，且**不再**显示"尚未重出"', () {
    final p = handlingPhrase(_h(
      done: false,
      ok: false,
      decision: HandlingDecision(decision: 'accept', reason: '模型细节还原限制不判失败，不值得为它烧 GPU', at: '2026-10-07T06:26:00'),
    ));
    expect(p, contains('总控已裁决：接受，不重出'));
    expect(p, contains('模型细节还原限制不判失败'));
    expect(p, isNot(contains('尚未重出')));
  });

  test('Q2：总控已裁决「要重出」→ 如实显示（不代表已经出了）', () {
    final p = handlingPhrase(_h(
      done: false,
      ok: false,
      decision: HandlingDecision(decision: 'rerender', reason: '尾帧没落到钻入蹲下', at: '2026-10-07T06:26:00'),
    ));
    expect(p, contains('总控已裁决：要重出'));
    expect(p, contains('尾帧没落到钻入蹲下'));
  });

  test('Q2：升级了、既没重出也没裁决 → 「尚未重出（待总控裁决）」（与"已裁决"分开）', () {
    final p = handlingPhrase(_h(done: false, ok: false));
    expect(p, contains('尚未重出（待总控裁决）'));
  });

  test('Q2：Job.fromJson 带回 handling（随快照曝光，客户端有据可依）', () {
    final job = Job.fromJson({
      'id': 'job-x',
      'handling': [
        {
          'segment': 3, 'agent': 'qc:video', 'status': 'escalated', 'targetLabel': '第 3 段正片',
          'summary': 's', 'verdictAt': '2026-10-06T04:00:00', 'escalations': [],
          'reout': {'done': true, 'ok': true, 'count': 1, 'at': '2026-10-06T04:12:00', 'detail': '已重出（第 3 段正片出片）'},
        },
      ],
    });
    expect(job.handling.length, 1);
    expect(job.handling.first.segment, 3);
    expect(job.handling.first.reout.done, true);
    expect(handlingPhrase(job.handling.first), contains('已于'));
  });

  test('Q2：Job.fromJson 带回**总控裁决**（服务端 record_decision 落盘的字段）', () {
    final job = Job.fromJson({
      'id': 'job-x',
      'handling': [
        {
          'id': 'qc-9', 'segment': 1, 'agent': 'qc:video', 'status': 'escalated', 'targetLabel': '第 1 段正片',
          'summary': 's', 'verdictAt': '2026-10-07T06:04:00', 'escalations': [],
          'reout': {'done': false, 'ok': false, 'count': 0, 'at': '', 'detail': ''},
          'decision': {'decision': 'accept', 'reason': '模型细节还原限制不判失败', 'at': '2026-10-07T06:26:00'},
          'pending': false,
        },
      ],
    });
    expect(job.handling.first.decision?.decision, 'accept');
    expect(job.handling.first.decision?.reason, '模型细节还原限制不判失败');
    expect(handlingPhrase(job.handling.first), contains('总控已裁决：接受，不重出'));
  });
}
