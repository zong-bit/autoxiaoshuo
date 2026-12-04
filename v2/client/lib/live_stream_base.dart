// 服务端推送（SSE）的公共类型：Web 用 EventSource 实现，桌面端不支持（返回 null）。
// 为什么单独放一份：条件导入的两个实现都要引用同一个 LiveStream 类型，避免各写一份导致类型不兼容。
import 'dart:async';

class LiveStream {
  LiveStream({required this.events, required this.close});

  // 每收到一帧 data（已 jsonDecode 的对象）就 add 一次；心跳注释行不会进这里。
  final Stream<Map<String, dynamic>> events;

  // 关闭连接（幂等；上层切换任务/停下/dispose 时调用）。
  final void Function() close;
}
