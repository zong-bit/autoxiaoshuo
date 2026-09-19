import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';
import 'job_history_dialog.dart';

/// 底部成片条：横向展示已生成视频缩略卡（点卡片在大播放窗播放）+ 打包下载。
class GeneratedMediaPanel extends StatelessWidget {
  const GeneratedMediaPanel({
    super.key,
    required this.state,
    required this.onPlay,
    required this.onCollapse,
    required this.onError,
    required this.onNotice,
  });
  final AppState state;
  final void Function(Map<String, dynamic>) onPlay;
  final VoidCallback onCollapse;
  final void Function(String) onError;
  final void Function(String) onNotice;

  Future<void> _downloadAll() async {
    final id = state.jobId;
    if (id == null) return;
    final url = Uri.parse(state.api.downloadUrl(id));
    try {
      await launchUrl(url, mode: LaunchMode.externalApplication);
      onNotice('已在浏览器打开打包下载');
    } catch (e) {
      onError('打开下载失败：$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final results = ((state.job?['results'] as List?) ?? const []).cast<Map<String, dynamic>>();
    final withVideo = results.where((r) => (r['videoUrl'] as String?)?.isNotEmpty == true).toList();
    return PanelShell(
      title: '已生成视频',
      icon: Icons.folder_open_outlined,
      onToggleCollapse: onCollapse,
      headExtra: Text('${withVideo.length} 段', style: Txt.tiny.copyWith(color: t.muted)),
      actions: [
        MiniButton(
          label: '历史任务',
          icon: Icons.history,
          onTap: () => showDialog(
            context: context,
            builder: (_) => JobHistoryDialog(state: state, onError: onError),
          ),
        ),
        if (withVideo.isNotEmpty)
          MiniButton(label: '打包下载', icon: Icons.download_outlined, onTap: _downloadAll),
      ],
      child: withVideo.isEmpty
          ? Center(child: Text('还没有生成任何视频', style: Txt.small.copyWith(color: t.muted)))
          : ListView.builder(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.all(AppTokens.gap),
              itemCount: withVideo.length,
              itemBuilder: (context, i) {
                final r = withVideo[i];
                final active = state.activeMedia?['segmentIndex'] == r['segmentIndex'];
                return Container(
                  width: 200,
                  margin: EdgeInsets.only(right: i == withVideo.length - 1 ? 0 : 10),
                  decoration: BoxDecoration(
                    color: t.surface2,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: active ? t.teal : t.line),
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: InkWell(
                    onTap: () => onPlay(r),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Expanded(
                          child: Container(
                            color: Colors.black,
                            child: Center(
                              child: Icon(Icons.play_circle_outline, color: t.teal, size: 34),
                            ),
                          ),
                        ),
                        Padding(
                          padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '第 ${r['segmentIndex']} 段 · ${(r['title'] as String?) ?? ''}',
                                style: Txt.tiny.copyWith(color: t.ink, fontWeight: FontWeight.w600),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              },
            ),
    );
  }
}
