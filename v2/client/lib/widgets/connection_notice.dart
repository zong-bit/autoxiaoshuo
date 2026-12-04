// 连不上服务端时的**如实**提示条：显示「正在连的地址 + 错误原因」，并给「换地址重试」。
// 绝不自动替用户换地址——重试只能由用户点（用户明确讨厌程序自作主张）。
import 'package:flutter/material.dart';

class ConnectionNotice extends StatelessWidget {
  const ConnectionNotice({super.key, required this.address, required this.error, required this.onRetry});

  final String address; // 正在连的地址
  final String error; // 服务端/网络给的**原话**错误原因
  final VoidCallback onRetry; // 「换地址重试」

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      width: double.infinity,
      color: scheme.errorContainer.withValues(alpha: 0.35),
      padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
      child: Row(children: [
        Icon(Icons.link_off, size: 16, color: scheme.error),
        const SizedBox(width: 8),
        Expanded(child: Text('正在连的地址：$address —— $error', style: TextStyle(fontSize: 12, color: scheme.onErrorContainer))),
        TextButton.icon(onPressed: onRetry, icon: const Icon(Icons.dns_outlined, size: 16), label: const Text('换地址重试')),
      ]),
    );
  }
}
