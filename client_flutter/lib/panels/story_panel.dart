import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';

/// 剧情面板：小说/剧本双模式输入 + 生成分段 + 字数统计 + 折叠。
class StoryPanel extends StatefulWidget {
  const StoryPanel({
    super.key,
    required this.state,
    required this.onError,
    required this.onNotice,
  });
  final AppState state;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<StoryPanel> createState() => _StoryPanelState();
}

class _StoryPanelState extends State<StoryPanel> {
  late final TextEditingController _storyCtrl;
  late final TextEditingController _notesCtrl;
  late final TextEditingController _styleGuideCtrl;

  AppState get s => widget.state;

  @override
  void initState() {
    super.initState();
    _storyCtrl = TextEditingController(text: s.story);
    _notesCtrl = TextEditingController(text: s.notes);
    _styleGuideCtrl = TextEditingController(text: s.styleGuide);
  }

  @override
  void dispose() {
    _storyCtrl.dispose();
    _notesCtrl.dispose();
    _styleGuideCtrl.dispose();
    super.dispose();
  }

  int get _sentenceCount => _storyCtrl.text
      .split(RegExp(r'[。！？!?；;\n]+'))
      .where((p) => p.trim().isNotEmpty)
      .length;

  static const _freeCameraMarker = '## 运镜模式：自由运镜';
  bool get _freeCamera => s.notes.contains(_freeCameraMarker);

  /// 切换自由运镜：在 notes 里增删标记行（对应 React toggleFreeCamera）
  void _toggleFreeCamera(bool enabled) {
    final lines = s.notes.split(RegExp(r'\r?\n'));
    final base = lines
        .where((l) => !l.trim().startsWith(_freeCameraMarker))
        .join('\n')
        .replaceAll(RegExp(r'\n{3,}'), '\n\n')
        .trim();
    final next = enabled
        ? '${base.isNotEmpty ? '$base\n\n' : ''}$_freeCamera（不写固定机位，机位参考与运镜手法由 LLM 按剧情自动选择）'
        : base;
    setState(() {
      s.notes = next;
      _notesCtrl.text = next;
    });
    s.scheduleStoryDraftSave();
  }

  Future<void> _importTxt() async {
    final result = await FilePicker.platform.pickFiles(type: FileType.custom, allowedExtensions: ['txt']);
    if (result == null || result.files.isEmpty) return;
    final path = result.files.single.path;
    if (path == null) return;
    try {
      final content = await File(path).readAsString();
      _storyCtrl.text = content;
      s.story = content;
      setState(() {});
    } catch (e) {
      widget.onError('读取文件失败：$e');
    }
  }

  Future<void> _generateSegments() async {
    if (s.segmenting) return;
    s.setSegmenting(true);
    try {
      final result = await s.api.segment({
        'story': _storyCtrl.text,
        'notes': _notesCtrl.text,
        'defaultDuration': s.duration,
        'demoMode': s.engine == 'demo',
        'images': s.images,
        if (s.inputMode == 'screenplay') 'inputMode': 'screenplay',
      });
      if (result is Map) {
        s.notes = (result['notes'] as String?) ?? _notesCtrl.text;
        _notesCtrl.text = s.notes;
        final segs = result['segments'];
        if (segs is List) {
          s.segments = segs;
          s.story = _storyCtrl.text;
          s.setStoryCollapsed(true);
          // 分段后自动保存为剧本项目（对应 React 版 persistSegments）
          await _persistSegments();
        }
        widget.onNotice('分段完成：${s.segments.length} 段');
      }
    } catch (e) {
      widget.onError('分段失败：$e');
    } finally {
      s.setSegmenting(false);
    }
  }

  /// 保存当前剧本+分段为项目（有 activeProjectId 则覆盖，否则新建）。
  Future<void> _persistSegments({bool manual = false}) async {
    final story = _storyCtrl.text;
    if (story.trim().isEmpty) return;
    try {
      Map? existing;
      if (s.activeProjectId != null) {
        for (final p in s.projects) {
          if (p['id'] == s.activeProjectId) {
            existing = p as Map;
            break;
          }
        }
      }
      final firstLine = story.trim().split(RegExp(r'\r?\n')).first.trim();
      final title = (existing?['title'] as String?)?.trim();
      final saved = await s.api.saveProject({
        if (existing != null) 'id': existing['id'],
        'title': (title != null && title.isNotEmpty)
            ? title
            : (firstLine.length > 30 ? firstLine.substring(0, 30) : (firstLine.isEmpty ? '未命名剧本' : firstLine)),
        'story': story,
        'notes': _notesCtrl.text,
        'segments': s.segments,
        'images': s.images,
      });
      if (saved is Map) s.activeProjectId = saved['id'] as String?;
      s.projects = (await s.api.listProjects()) as List<dynamic>;
      if (mounted) setState(() {});
      if (manual) widget.onNotice('剧本已保存');
    } catch (e) {
      widget.onError('剧本保存失败：$e');
    }
  }

  Future<void> _loadProject(String id) async {
    try {
      final project = await s.api.getProject(id);
      if (project is! Map) return;
      setState(() {
        s.story = (project['story'] as String?) ?? '';
        s.notes = (project['notes'] as String?) ?? '';
        s.segments = (project['segments'] as List?) ?? [];
        s.activeProjectId = id;
        _storyCtrl.text = s.story;
        _notesCtrl.text = s.notes;
      });
      s.scheduleStoryDraftSave();
      widget.onNotice('已载入剧本：${project['title'] ?? id}');
    } catch (e) {
      widget.onError('载入失败：$e');
    }
  }

  Future<void> _deleteProject() async {
    final id = s.activeProjectId;
    if (id == null) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除剧本'),
        content: const Text('确定删除当前剧本项目吗？分段记录会一并删除。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('删除')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await s.api.deleteProject(id);
      s.activeProjectId = null;
      s.projects = (await s.api.listProjects()) as List<dynamic>;
      if (mounted) setState(() {});
    } catch (e) {
      widget.onError('删除失败：$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return PanelShell(
      title: s.inputMode == 'screenplay' ? '剧本直入' : '小说 / 剧情',
      icon: Icons.menu_book_outlined,
      collapsed: s.storyCollapsed,
      onToggleCollapse: () => s.setStoryCollapsed(!s.storyCollapsed),
      headExtra: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _ModeToggle(state: s),
          const SizedBox(width: 8),
          Text('${_storyCtrl.text.length} 字 · $_sentenceCount 句',
              style: Txt.tiny.copyWith(color: t.muted)),
        ],
      ),
      actions: [
        MiniButton(label: '导入 txt', icon: Icons.upload_file, onTap: _importTxt),
        const SizedBox(width: 6),
        MiniButton(
          label: s.segmenting ? '分段中…' : '生成分段',
          icon: s.segmenting ? Icons.hourglass_top : Icons.auto_awesome,
          primary: true,
          disabled: s.segmenting || _storyCtrl.text.trim().isEmpty,
          onTap: _generateSegments,
        ),
        const SizedBox(width: 6),
      ],
      child: s.storyCollapsed
          ? const SizedBox.shrink()
          : Padding(
              padding: const EdgeInsets.all(10),
              child: Column(
                children: [
                  Expanded(
                    child: Row(
                children: [
                  Expanded(
                    flex: 3,
                    child: TextField(
                      controller: _storyCtrl,
                      maxLines: null,
                      expands: true,
                      textAlignVertical: TextAlignVertical.top,
                      style: Txt.base.copyWith(color: t.ink),
                      decoration: InputDecoration(
                        hintText: s.inputMode == 'screenplay'
                            ? '粘贴结构化剧本：场景N：/片段N｜/画面：/台词：/角色简表…'
                            : '粘贴小说原文，系统会自动分段并生成 H3 提示词…',
                        hintStyle: Txt.small.copyWith(color: t.muted),
                        filled: true,
                        fillColor: t.surface2,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: t.line),
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: t.line),
                        ),
                        contentPadding: const EdgeInsets.all(10),
                      ),
                      onChanged: (v) {
                        s.story = v;
                        s.scheduleStoryDraftSave();
                        setState(() {});
                      },
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    flex: 2,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        InkWell(
                          onTap: () => _toggleFreeCamera(!_freeCamera),
                          borderRadius: BorderRadius.circular(6),
                          child: Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: Row(
                              children: [
                                Icon(
                                  _freeCamera ? Icons.check_box : Icons.check_box_outline_blank,
                                  size: 15,
                                  color: _freeCamera ? t.teal : t.muted,
                                ),
                                const SizedBox(width: 5),
                                Expanded(
                                  child: Text(
                                    '自由运镜模式（不写固定机位，LLM 自动选择机位与运镜）',
                                    style: Txt.tiny.copyWith(color: t.muted),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        Expanded(
                          child: TextField(
                            controller: _notesCtrl,
                            maxLines: null,
                            expands: true,
                            textAlignVertical: TextAlignVertical.top,
                            style: Txt.small.copyWith(color: t.ink),
                            decoration: InputDecoration(
                              labelText: '全局导演笔记（可选）',
                              labelStyle: Txt.small.copyWith(color: t.muted),
                              hintText: '固定机位示例：A机=正面平视中景…；自由运镜示例：参考机位=正面中景/过肩/特写；运镜手法=上摇、正反打…',
                              hintStyle: Txt.tiny.copyWith(color: t.muted),
                              filled: true,
                              fillColor: t.surface2,
                              border: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(8),
                                borderSide: BorderSide(color: t.line),
                              ),
                              enabledBorder: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(8),
                                borderSide: BorderSide(color: t.line),
                              ),
                              contentPadding: const EdgeInsets.all(10),
                            ),
                            onChanged: (v) {
                              s.notes = v;
                              s.scheduleStoryDraftSave();
                            },
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 10),
                  // 风格总纲：用户显式指定的全片视觉/世界观指导，作为 A0 的最高优先级依据
                  // （高于模型从原文自行推断题材）。原来只能塞进"全局导演笔记"，那个框的
                  // 提示文案全是机位/运镜，引导不到风格上。
                  Expanded(
                    flex: 2,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Padding(
                          padding: const EdgeInsets.only(bottom: 4),
                          child: Text(
                            '风格总纲（可选 · A0 最高优先级依据）',
                            style: Txt.tiny.copyWith(color: t.muted),
                          ),
                        ),
                        Expanded(
                          child: TextField(
                            controller: _styleGuideCtrl,
                            maxLines: null,
                            expands: true,
                            textAlignVertical: TextAlignVertical.top,
                            style: Txt.small.copyWith(color: t.ink),
                            decoration: InputDecoration(
                              hintText: '例：赛博朋克；全员义体化，义体集中在四肢与眼周；霓虹湿地、旧工业锈蚀；禁止日系小清新',
                              hintStyle: Txt.tiny.copyWith(color: t.muted),
                              filled: true,
                              fillColor: t.surface2,
                              border: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(8),
                                borderSide: BorderSide(color: t.line),
                              ),
                              enabledBorder: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(8),
                                borderSide: BorderSide(color: t.line),
                              ),
                              contentPadding: const EdgeInsets.all(10),
                            ),
                            onChanged: (v) {
                              s.styleGuide = v;
                              s.scheduleStoryDraftSave();
                            },
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                    ),
                  ),
                  const SizedBox(height: 8),
                  _projectBar(t),
                ],
              ),
            ),
    );
  }

  /// 剧本历史栏：下拉选历史项目 + 保存分段 + 删除（对应 React 版 project-bar）
  Widget _projectBar(Tokens t) {
    final id = s.activeProjectId;
    return Row(
      children: [
        Expanded(
          child: Container(
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 8),
            decoration: BoxDecoration(
              color: t.surface2,
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: t.lineStrong),
            ),
            child: DropdownButtonHideUnderline(
              child: DropdownButton<String>(
                isExpanded: true,
                value: (id != null && s.projects.any((p) => p['id'] == id)) ? id : '',
                dropdownColor: t.surface,
                style: Txt.small.copyWith(color: t.ink),
                items: [
                  const DropdownMenuItem(value: '', child: Text('复用分段…', style: TextStyle(fontStyle: FontStyle.italic))),
                  for (final p in s.projects)
                    DropdownMenuItem(
                      value: p['id'] as String,
                      child: Text(
                        '${p['title'] ?? p['id']} · ${(p['segments'] as List?)?.length ?? 0} 段',
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                ],
                onChanged: (v) {
                  if (v != null && v.isNotEmpty) _loadProject(v);
                },
              ),
            ),
          ),
        ),
        const SizedBox(width: 8),
        MiniButton(
          label: '保存分段',
          icon: Icons.save_outlined,
          onTap: () => _persistSegments(manual: true),
        ),
        if (id != null) ...[
          const SizedBox(width: 4),
          InkWell(
            onTap: _deleteProject,
            borderRadius: BorderRadius.circular(6),
            child: Padding(
              padding: const EdgeInsets.all(5),
              child: Icon(Icons.delete_outline, size: 16, color: t.red),
            ),
          ),
        ],
        const SizedBox(width: 8),
        Flexible(
          child: Text('分段后自动保存', style: Txt.tiny.copyWith(color: t.muted)),
        ),
      ],
    );
  }
}

class _ModeToggle extends StatelessWidget {
  const _ModeToggle({required this.state});
  final AppState state;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    Widget btn(String label, String value) {
      final active = state.inputMode == value;
      return InkWell(
        onTap: () => state.setInputMode(value),
        borderRadius: BorderRadius.circular(6),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
          decoration: BoxDecoration(
            color: active ? t.teal : Colors.transparent,
            borderRadius: BorderRadius.circular(6),
          ),
          child: Text(label,
              style: Txt.tiny.copyWith(color: active ? Colors.white : t.muted, fontWeight: FontWeight.w600)),
        ),
      );
    }

    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: t.surface3,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(mainAxisSize: MainAxisSize.min, children: [btn('小说', 'novel'), btn('剧本', 'screenplay')]),
    );
  }
}
