import 'package:flutter/material.dart';

import '../../core/state.dart';
import '../../core/tokens.dart';
import 'stage_meta.dart';

/// 注册表浏览器：左侧七类注册表，右侧条目卡片式展示；关键字段可编辑，保存回写后端
/// （PUT 会自动标记 humanConfirmed——人工改过的数据绝不被 Agent 重跑冲掉）。
class RegistryBrowser extends StatefulWidget {
  const RegistryBrowser({super.key, required this.state, required this.onError});
  final AppState state;
  final void Function(String) onError;

  @override
  State<RegistryBrowser> createState() => _RegistryBrowserState();
}

class _RegistryBrowserState extends State<RegistryBrowser> {
  String _kind = 'sceneRegistry';
  Map<String, dynamic>? _draft; // 当前 kind 的可编辑副本
  bool _dirty = false;
  bool _saving = false;

  AppState get s => widget.state;

  Map<String, dynamic> get _registries {
    final r = s.job?['registries'];
    return r is Map ? r.cast<String, dynamic>() : {};
  }

  Map<String, dynamic>? get _current => _registries[_kind] is Map
      ? (_registries[_kind] as Map).cast<String, dynamic>()
      : null;

  void _selectKind(String kind) {
    setState(() {
      _kind = kind;
      _draft = null;
      _dirty = false;
    });
  }

  Map<String, dynamic> _ensureDraft() {
    if (_draft != null) return _draft!;
    final src = _current ?? {};
    // 深拷贝，编辑不污染 snapshot 原数据
    final copy = (src as Map).cast<String, dynamic>();
    final entries = _listKey != null ? (copy[_listKey!] as List?) : null;
    if (entries != null) {
      copy[_listKey!] = entries.map((e) => Map<String, dynamic>.from(e as Map)).toList();
    }
    _draft = copy;
    return _draft!;
  }

  String? get _listKey {
    switch (_kind) {
      case 'narrativeSkeleton': return 'chapters';
      case 'characterRegistry': return 'characters';
      case 'propRegistry': return 'props';
      case 'sceneRegistry': return 'scenes';
      case 'transitionRegistry': return 'transitions';
      case 'soundRegistry': return 'soundscapes';
      default: return null;
    }
  }

  Future<void> _save() async {
    if (s.jobId == null || _draft == null) return;
    setState(() => _saving = true);
    try {
      await s.api.putRegistry(s.jobId!, _kind, _draft!);
      await s.refreshJob();
      if (mounted) {
        setState(() {
          _dirty = false;
          _draft = null;
        });
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('注册表已保存（标记为人工确认）'), duration: Duration(seconds: 2)));
      }
    } catch (e) {
      widget.onError('保存失败：$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final data = _draft ?? _current;
    return Row(
      children: [
        // 左侧 kind 列表
        Container(
          width: 150,
          decoration: BoxDecoration(border: Border(right: BorderSide(color: t.line))),
          child: ListView(
            padding: const EdgeInsets.symmetric(vertical: 8),
            children: [
              for (final (kind, label) in kRegistryKinds)
                _KindTile(
                  label: label,
                  count: _countOf(kind),
                  active: _kind == kind,
                  onTap: () => _selectKind(kind),
                ),
            ],
          ),
        ),
        // 右侧条目
        Expanded(
          child: data == null
              ? Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.inbox_outlined, size: 36, color: t.muted),
                      const SizedBox(height: 8),
                      Text('该注册表还没有数据\n（流水线对应阶段跑完后出现）',
                          textAlign: TextAlign.center,
                          style: Txt.small.copyWith(color: t.muted)),
                    ],
                  ),
                )
              : Column(
                  children: [
                    Expanded(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(14),
                        child: _kind == 'visualBible'
                            ? _VisualBibleEditor(draft: _ensureDraft(), onChanged: () => setState(() => _dirty = true))
                            : _kind == 'scriptRegistry'
                                ? _ScriptViewer(data: data)
                                : _EntryListEditor(
                                    kind: _kind,
                                    listKey: _listKey!,
                                    draft: _ensureDraft(),
                                    onChanged: () => setState(() => _dirty = true),
                                  ),
                      ),
                    ),
                    if (_dirty)
                      Container(
                        padding: const EdgeInsets.fromLTRB(14, 8, 14, 12),
                        decoration: BoxDecoration(border: Border(top: BorderSide(color: t.line))),
                        child: Row(
                          children: [
                            Text('有未保存的修改', style: Txt.small.copyWith(color: t.amber)),
                            const Spacer(),
                            TextButton(onPressed: () => setState(() { _draft = null; _dirty = false; }), child: const Text('放弃修改')),
                            const SizedBox(width: 8),
                            FilledButton.icon(
                              onPressed: _saving ? null : _save,
                              icon: _saving
                                  ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                                  : const Icon(Icons.save_outlined, size: 16),
                              label: const Text('保存'),
                              style: FilledButton.styleFrom(backgroundColor: t.teal),
                            ),
                          ],
                        ),
                      ),
                  ],
                ),
        ),
      ],
    );
  }

  int _countOf(String kind) {
    final data = _registries[kind];
    if (data is! Map) return 0;
    if (kind == 'visualBible') return data['tone'] != null || data['atmosphereSuffix'] != null ? 1 : 0;
    if (kind == 'scriptRegistry') return data['scenes'] is List ? (data['scenes'] as List).length : 0;
    final key = switch (kind) {
      'narrativeSkeleton' => 'chapters',
      'characterRegistry' => 'characters',
      'propRegistry' => 'props',
      'sceneRegistry' => 'scenes',
      'transitionRegistry' => 'transitions',
      'soundRegistry' => 'bindings',
      _ => null,
    };
    return key == null || data[key] is! List ? 0 : (data[key] as List).length;
  }
}

class _KindTile extends StatelessWidget {
  const _KindTile({required this.label, required this.count, required this.active, required this.onTap});
  final String label;
  final int count;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return InkWell(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        decoration: BoxDecoration(
          color: active ? t.tealSoft : Colors.transparent,
          border: Border(left: BorderSide(color: active ? t.teal : Colors.transparent, width: 3)),
        ),
        child: Row(
          children: [
            Expanded(child: Text(label, style: Txt.small.copyWith(color: active ? t.tealDark : t.ink, fontWeight: active ? FontWeight.w700 : FontWeight.w500))),
            Text('$count', style: Txt.tiny.copyWith(color: t.muted)),
          ],
        ),
      ),
    );
  }
}

/// 可编辑字段（文本）
/// 必须是**受控**输入框：此前用 TextFormField(initialValue:) 是"非受控"的——切换注册表种类/
/// 条目后 Flutter 会复用同一个 State，输入框里留着上一个注册表的文字（实测：角色注册表里
/// 的角色名显示成场景名「拆解铺」「场景」），而用户一编辑就把这个残留值写进当前条目，
/// 保存后直接把注册表写脏。改为自持 controller，外部值变化时同步。
class _Field extends StatefulWidget {
  const _Field({required this.label, required this.value, required this.onChanged, this.maxLines = 1});
  final String label;
  final String value;
  final void Function(String) onChanged;
  final int maxLines;

  @override
  State<_Field> createState() => _FieldState();
}

class _FieldState extends State<_Field> {
  late final TextEditingController _controller = TextEditingController(text: widget.value);

  @override
  void didUpdateWidget(covariant _Field oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 外部值变了（换注册表/换条目/刷新/重跑）就同步进输入框。
    // 用户正在输入时 onChanged 已即时把文字写回条目，两边相等，不会打断输入。
    if (widget.value != _controller.text) {
      _controller.value = TextEditingValue(
        text: widget.value,
        selection: TextSelection.collapsed(offset: widget.value.length),
      );
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(widget.label, style: Txt.tiny.copyWith(color: t.muted)),
          const SizedBox(height: 3),
          TextField(
            controller: _controller,
            maxLines: widget.maxLines,
            style: Txt.small.copyWith(color: t.ink),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(7), borderSide: BorderSide(color: t.line)),
              enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(7), borderSide: BorderSide(color: t.line)),
              focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(7), borderSide: BorderSide(color: t.teal, width: 1.4)),
            ),
            onChanged: widget.onChanged,
          ),
        ],
      ),
    );
  }
}

class _VisualBibleEditor extends StatelessWidget {
  const _VisualBibleEditor({required this.draft, required this.onChanged});
  final Map<String, dynamic> draft;
  final VoidCallback onChanged;

  static const _fields = <(String, String)>[
    ('tone', '整体色调'),
    ('palette', '色彩板（主色/辅色/点缀色 + 各自用在哪）'),
    ('lighting', '光照风格'),
    ('materials', '材质质感'),
    ('eraTexture', '时代与科技质感'),
    ('cameraLanguage', '镜头语言'),
    ('characterStyling', '角色造型总则（全片角色的造型原则）'),
    ('atmosphereSuffix', '氛围后缀（追加进所有生图/视频提示词）'),
    ('negativeStyle', '风格禁忌'),
  ];

  // 这两类字段内容长，给两行更便于核对
  static const _twoLineKeys = {'palette', 'characterStyling', 'eraTexture', 'cameraLanguage', 'atmosphereSuffix'};

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final moods = (draft['locationMoods'] as List?) ?? const [];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('视觉设计书（风格圣经）', style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
        const SizedBox(height: 4),
        Text('这是全片的总视觉设计：角色造型、道具材质、场景底图、转场、位置图、视频提示词都由它派生，改动即影响全片。',
            style: Txt.tiny.copyWith(color: t.muted)),
        const SizedBox(height: 12),
        for (final (key, label) in _fields)
          _Field(
            label: label,
            value: draft[key] as String? ?? '',
            maxLines: _twoLineKeys.contains(key) ? 2 : 1,
            onChanged: (v) { draft[key] = v; onChanged(); },
          ),
        // 各地点氛围基调：基调要覆盖全片地点，逐个地点给差异（下游场景底图按名取用）
        if (moods.isNotEmpty) ...[
          const SizedBox(height: 6),
          Text('各地点氛围基调（共 ${moods.length} 个地点）', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
          const SizedBox(height: 4),
          for (final m in moods.whereType<Map>())
            Padding(
              padding: const EdgeInsets.only(bottom: 3),
              child: Text('· ${m['scene'] ?? ''}：${m['mood'] ?? ''}',
                  style: Txt.tiny.copyWith(color: t.ink, height: 1.4)),
            ),
        ],
      ],
    );
  }
}

/// 标准剧本只读视图：A5 产物供人工审阅，正文由后端派生；审阅后如需改动走在线对话
class _ScriptViewer extends StatelessWidget {
  const _ScriptViewer({required this.data});
  final Map<String, dynamic> data;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final text = (data['text'] as String?)?.trim() ?? '';
    final scenes = (data['scenes'] as List?) ?? const [];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('标准剧本（${scenes.length} 场）', style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
        const SizedBox(height: 4),
        Text('A5 由叙事骨架+注册表转写，台词逐字保留原文。此处供审阅；如需改动请在在线对话处理。',
            style: Txt.tiny.copyWith(color: t.muted)),
        const SizedBox(height: 12),
        if (text.isEmpty)
          Text('（剧本正文为空）', style: Txt.small.copyWith(color: t.muted))
        else
          SelectableText(
            text,
            style: Txt.small.copyWith(color: t.ink, height: 1.5, fontFamily: 'Consolas, monospace'),
          ),
      ],
    );
  }
}

class _EntryListEditor extends StatelessWidget {
  const _EntryListEditor({required this.kind, required this.listKey, required this.draft, required this.onChanged});
  final String kind;
  final String listKey;
  final Map<String, dynamic> draft;
  final VoidCallback onChanged;

  // 每类注册表的可编辑字段（D4：先开放关键字段）
  static const _fieldsByKind = <String, List<(String, String, int)>>{
    'narrativeSkeleton': [('title', '节拍标题', 1), ('location', '地点', 1), ('mood', '情绪', 1), ('summary', '剧情概要', 3)],
    'characterRegistry': [('name', '角色名', 1), ('age', '年龄', 1), ('height', '身高', 1), ('appearanceAnchor', '外貌锚点', 3), ('wardrobe', '服装', 2), ('build', '体态', 1), ('voiceDescription', '声线描述', 2), ('voiceAssetId', '音色资产ID（留空=模型自动配音）', 1)],
    'propRegistry': [('name', '道具名', 1), ('appearanceAnchor', '外观锚点', 3), ('trajectory', '流转轨迹', 2)],
    'sceneRegistry': [('name', '场景名', 1), ('space', '空间结构', 3), ('lighting', '光照', 1), ('palette', '色彩', 1), ('visualAnchor', '视觉锚点', 3), ('baseImagePrompt', '基准图提示词', 3)],
    'transitionRegistry': [('fromScene', '从场景', 1), ('toScene', '到场景', 1), ('description', '衔接设计', 3), ('reason', '硬切理由', 2)],
    'soundRegistry': [('ambience', '底噪/环境音', 2), ('eventSounds', '事件音', 2), ('moodAudio', '情绪音', 2)],
  };

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final entries = (draft[listKey] as List?) ?? [];
    final fields = _fieldsByKind[kind] ?? [];
    final title = kRegistryKinds.firstWhere((e) => e.$1 == kind).$2;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('$title（${entries.length} 条）', style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
        const SizedBox(height: 10),
        for (var i = 0; i < entries.length; i++)
          _EntryCard(
            index: i,
            // 直接编辑 draft 列表里的条目 Map（_ensureDraft 已做过深拷贝），改动即落到草稿
            entry: entries[i] as Map<String, dynamic>,
            fields: fields,
            kind: kind,
            technique: kind == 'transitionRegistry',
            onChanged: onChanged,
          ),
        if (entries.isEmpty) Text('（空）', style: Txt.small.copyWith(color: t.muted)),
      ],
    );
  }
}

class _EntryCard extends StatelessWidget {
  const _EntryCard({required this.index, required this.entry, required this.fields, required this.kind, required this.technique, required this.onChanged});
  final int index;
  final Map<String, dynamic> entry;
  final List<(String, String, int)> fields;
  final String kind;
  final bool technique;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final confirmed = entry['humanConfirmed'] == true;
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: confirmed ? t.teal.withValues(alpha: 0.5) : t.line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                entry['id'] == null && entry['segmentIndex'] != null
                    ? '第${(entry['segmentIndex'] as num? ?? index) + 1}段'
                    : '${entry['id'] ?? '#${index + 1}'}',
                style: Txt.tiny.copyWith(color: t.muted),
              ),
              const SizedBox(width: 8),
              if (confirmed)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(color: t.tealSoft, borderRadius: BorderRadius.circular(5)),
                  child: Text('人工确认', style: Txt.tiny.copyWith(color: t.tealDark)),
                ),
              // 无实体角色（只闻其声：神秘声音/电话里的人…）：标出来，说明它不出参考图、不进位置图
              if (entry['voiceOnly'] == true) ...[
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(color: t.amber.withValues(alpha: 0.18), borderRadius: BorderRadius.circular(5)),
                  child: Text('无实体 · 仅声音', style: Txt.tiny.copyWith(color: t.amber)),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          // 道具的「交互 / 仅展示」是个布尔（不是文本字段），单独给一个开关。
          // 关闭＝仅展示：只是一次性陈设，画面可自由简化、生成不出来就不要它，不为它牺牲构图
          // （用户定稿 2026-09-13）。默认开＝严格，与旧数据行为一致。
          if (kind == 'propRegistry')
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Row(
                children: [
                  SizedBox(
                    height: 24,
                    width: 24,
                    child: Checkbox(
                      value: entry['interactive'] != false,
                      onChanged: (v) {
                        entry['interactive'] = v ?? true;
                        onChanged();
                      },
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '交互道具（角色会拿/用/碰）。关闭＝仅展示：画面可简化，画不出来就不要它',
                      style: Txt.tiny.copyWith(color: t.muted),
                    ),
                  ),
                ],
              ),
            ),
          if (technique)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('转场手法', style: Txt.tiny.copyWith(color: t.muted)),
                  const SizedBox(height: 3),
                  DropdownButton<String>(
                    value: kTransitionTechniques.contains(entry['technique']) ? entry['technique'] as String : '硬切',
                    isDense: true,
                    style: Txt.small.copyWith(color: t.ink),
                    items: [for (final tech in kTransitionTechniques) DropdownMenuItem(value: tech, child: Text(tech))],
                    onChanged: (v) { entry['technique'] = v ?? '硬切'; onChanged(); },
                  ),
                ],
              ),
            ),
          for (final (key, label, lines) in fields)
            _Field(
              label: label,
              value: entry[key] as String? ?? '',
              maxLines: lines,
              onChanged: (v) { entry[key] = v; onChanged(); },
            ),
        ],
      ),
    );
  }
}

/// 与后端 schema.js TRANSITION_TECHNIQUES 一致
const List<String> kTransitionTechniques = [
  '动作承接', '物件桥梁', '感官延续', '视线引导', '遮挡转场',
  '运动模糊', '光影过渡', '声音先行', '相似构图', '对话牵引', '硬切',
];
