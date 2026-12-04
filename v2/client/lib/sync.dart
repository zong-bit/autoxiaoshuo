// 「只刷新变化的部分」用的**结构比较**（唯一一份实现）：
// 把任务列表 / agent 列表 / 会话消息序列压缩成签名，签名没变就不 setState（不重建整棵树、不丢滚动位置）。
// 只做结构比较（计数/时间/阶段灯），不解读内容。
import 'models.dart';

/// 任务列表签名：id + 运行态 + 段数/成片数/会话数 + 每段阶段灯。
String jobsSignature(List<Job> jobs) {
  final b = StringBuffer();
  for (final j in jobs) {
    b.write('${j.id}|${j.running ? 1 : 0}|${j.sessionCount}|${j.segmentCount}|${j.videoCount}|');
    for (final s in j.segments) {
      b.write('#${s.index}:${s.stage}:${s.hasVideo ? 1 : 0}:${s.hasTail ? 1 : 0},');
    }
    b.write(';');
  }
  return b.toString();
}

/// agent 列表签名：id + 条数 + 最后更新时间（时间变＝有新消息）。
String agentsSignature(List<AgentInfo> agents) {
  final b = StringBuffer();
  for (final a in agents) {
    b.write('${a.id}:${a.entries}:${a.lastAt};');
  }
  return b.toString();
}

/// 会话消息签名：条数 + 最后一条的角色/时间（只在"有新消息"时才需要重载会话流）。
String entriesSignature(List<SessionEntry> entries) {
  if (entries.isEmpty) return '0';
  final last = entries.last;
  return '${entries.length}:${last.role}:${last.at}:${last.text.length}';
}

/// 该 agent 的会话是否"变多了/变了"（用它决定要不要重拉会话流与重建消息区）。
bool entriesChanged(List<SessionEntry> prev, List<SessionEntry> next) =>
    entriesSignature(prev) != entriesSignature(next);

/// agent 列表是否变了。
bool agentsChanged(List<AgentInfo> prev, List<AgentInfo> next) =>
    agentsSignature(prev) != agentsSignature(next);

/// 任务列表是否变了。
bool jobsChanged(List<Job> prev, List<Job> next) => jobsSignature(prev) != jobsSignature(next);
