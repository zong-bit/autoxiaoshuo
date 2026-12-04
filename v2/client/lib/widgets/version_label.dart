// 版本 / 程序路径显示（**唯一一处**）：让用户一眼看清「自己跑的是哪一份 exe、真实版本是多少」。
// 版本来源只有一处：update.dart 的 loadClientVersion（读 exe 版本资源）；这里只负责展示，不产生版本。
import 'package:flutter/material.dart';

import '../update.dart';

/// 顶栏版本标签：第一行＝版本（真实版本，或如实「版本未知」），第二行＝正在运行的那份 exe 路径；
/// 跑的是开发构建时如实标注。悬停可见完整信息（路径不截断）。
class VersionLabel extends StatelessWidget {
  const VersionLabel({
    super.key,
    required this.clientVersion,
    required this.exePath,
    required this.devBuild,
  });

  final ClientVersion clientVersion;
  final String exePath;
  final bool devBuild;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final title = 'H3 剧情工作台 v2 · ${clientVersion.display}';
    final tip = <String>[
      title,
      if (!clientVersion.isReal) '版本未知：${clientVersion.note}（编译时常量 $kClientVersion 仅作兜底，不代表真实）',
      '运行文件：$exePath',
      if (devBuild) '（开发构建，不是安装版——安装器装到别处不会影响这一份）',
    ];
    return Tooltip(
      message: tip.join('\n'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            title,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          if (!clientVersion.isReal)
            Text(
              '版本未知 · 编译常量 $kClientVersion 仅兜底',
              style: TextStyle(fontSize: 9.5, color: scheme.error),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          Text(
            '运行文件：$exePath${devBuild ? ' · 开发构建（非安装版）' : ''}',
            style: TextStyle(fontSize: 10.5, color: scheme.outline),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }
}
