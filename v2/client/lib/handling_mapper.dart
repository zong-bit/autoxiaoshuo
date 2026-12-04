// 「处理链」→ 人话的**唯一一份**实现（段视图 / 待处置弹窗 / 日志都用这一份）。
//
// 用户原话（2026-10-06）：「之前的任务我看到有质控说不通过，但是有没有重新出我也不知道」。
// 这里把因果如实说出来——**绝不假装已完成、绝不把"尚未重出"留空**：
//   · 总控裁决过 → 「质检判需修正（第 1 段正片）→ 总控已裁决：接受，不重出（依据…）」
//   · 有重出（call_media）→ 「质检判需修正（第 3 段正片）→ 已于 04:12 重出」
//   · 没有重出 → 「质检判需修正（第 3 段正片）→ 尚未重出（待总控裁决）」
// 2026-10-07 补裁决这一档：此前只有"有没有重出"，于是「总控已裁决接受」和「根本没人管」
//   长得一模一样（都显示 ⚠️ 尚未重出），用户被绕进去。
import 'log_mapper.dart' show formatStamp;
import 'models.dart';

/// 一条处理链 → 一句话（唯一口径）。只做「字段 → 人话」映射，不猜内容。
String handlingPhrase(JobHandling h) {
  final target = h.targetLabel.trim().isEmpty ? '产物' : h.targetLabel.trim();
  final verdict = h.status == 'fixed' ? '质检已就地修正' : '质检判需修正';
  final d = h.decision;
  final r = h.reout;
  final String tail;
  if (d != null && d.decision.isNotEmpty) {
    final belief = d.decision == 'accept' ? '接受，不重出' : '要重出';
    final why = d.reason.trim().isEmpty ? '' : '（${d.reason.trim()}）';
    tail = '总控已裁决：$belief$why';
  } else if (!r.done) {
    tail = h.status == 'escalated' ? '尚未重出（待总控裁决）' : '尚未重出';
  } else {
    final at = formatStamp(r.at);
    tail = r.ok ? '已于 $at 重出' : '已于 $at 尝试重出但失败';
  }
  return '$verdict（$target）→ $tail';
}
