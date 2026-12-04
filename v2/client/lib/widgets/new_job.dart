// 「新建任务」对话框：粘贴原文（必填）+ 可选参考图（本地文件 与/或 从资产集多选）+（顶部）任务集一键填。
// 铁律：原文为空不提交（如实提示原因）；选中的素材只是"引用"——服务端会把它们**复制**进该任务 uploads/。
// 任务集（可复用的一套「原文 ＋ 图 id（＋起始时间）」）：选中后自动填入原文/起始时间/勾选图；也可把当前表单保存/覆盖回任务集。
import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';
import '../platform/pick_files.dart';
import 'library_picker.dart';
import 'presets_view.dart';

class NewJobRequest {
  NewJobRequest({
    required this.name,
    required this.story,
    required this.files,
    this.storyStartTime = '',
    this.assetIds = const [],
    this.assetNames = const [],
    this.presetId = '',
    this.audioAssetIds = const [],
    this.audioAssetNames = const [],
    this.styleGuide = '',
    this.reuseScenes = true,
  });
  final String name;
  final String story;
  final List<LocalPick> files; // 本地选择的参考图（桌面=路径；Web=bytes）
  final String storyStartTime; // 正文起始时间（用户指定；空＝未指定，绝不默认昼夜）
  // 是否复用已有场景白模（用户 2026-11-11）：默认 true；关掉＝本任务重新建模（上次场景建坏了时用）。
  final bool reuseScenes;
  final List<String> assetIds; // 从资产集选中的素材 id
  final List<String> assetNames; // 上面这些素材的显示名（提交后如实回显）
  final String presetId; // 用哪个任务集新建的（可选；用于记该任务集的使用次数）
  final List<String> audioAssetIds; // 音频参考（资产集 kind=audio 的素材 id；最多 3 条，空＝不挂）
  final List<String> audioAssetNames; // 上面这些音频的显示名（提交后如实回显）
  // 总体风格指导（用户手写、任务级权威）：建筑风格/角色设计/材质色彩/时代科技程度等；原样落盘、逐字采用。
  final String styleGuide;
  // 注：用户角色表**不在请求里传**——它挂在任务集上，服务端会从 presetId 对应任务集自动带出。
}

class NewJobDialog extends StatefulWidget {
  const NewJobDialog({
    super.key,
    required this.api,
    this.libraryLoader,
    this.presetsLoader,
    this.presetDetailLoader,
    this.initialPresetId,
    this.presetOnly = false,
  });
  final Api api;
  // 可注入的数据源（测试用）；为空走 api。
  final Future<LibraryResult> Function()? libraryLoader;
  final Future<PresetListResult> Function()? presetsLoader;
  final Future<PresetDetail> Function(String id)? presetDetailLoader;
  final String? initialPresetId; // 从「任务集」窗口点「用这个任务集新建任务」传进来
  // true＝只新建任务集、不建任务（「任务集」窗口的「新建任务集」入口）：主按钮变成「保存为任务集」，
  //   保存成功后关闭本对话框并回传新任务集 id。任务集只记资产集素材 id，所以这个模式不提供本地文件选择。
  final bool presetOnly;

  @override
  State<NewJobDialog> createState() => _NewJobDialogState();
}

class _NewJobDialogState extends State<NewJobDialog> {
  final TextEditingController _name = TextEditingController();
  final TextEditingController _story = TextEditingController();
  final TextEditingController _startTime = TextEditingController();
  final TextEditingController _styleGuide = TextEditingController();
  final List<LocalPick> _files = [];
  final List<LibraryAsset> _picked = [];
  // 场景白模复用：默认开；用户可在新建任务时关掉（上次场景建坏了 → 本任务从头建）。
  bool _reuseScenes = true;
  String _error = '';
  String _pickError = '';
  bool _picking = false;

  // 任务集
  List<Preset> _presets = const [];
  bool _presetsLoading = true;
  String _presetsError = '';
  String? _selectedPresetId;
  List<PresetAssetRef> _missingPresetAssets = const [];
  bool _presetBusy = false;

  // 音频参考（资产集 kind=audio 的素材 id，**最多 kAudioRefMax 条**；空＝不挂）。随任务集保存/带出，也可在此单独选。
  List<String> _audioAssetIds = [];
  List<String> _audioAssetNames = []; // 与 _audioAssetIds 一一对应（显示名）
  int _audioMissingCount = 0; // 任务集里设了音频、但素材已被删的条数（如实标注、不带）

  // 选中任务集带来的「用户角色表」字数（0＝该任务集没设）。角色表挂在任务集上、由服务端自动带出，
  // 这里只**如实显示**"该任务集带角色表：N 字"（用户 2026-10-08：任务里要能看见用了哪份、多少字、来自哪）。
  int _presetCastChars = 0;

  @override
  void initState() {
    super.initState();
    _bootstrap();
  }

  Future<void> _bootstrap() async {
    await _loadPresets();
    if (widget.initialPresetId != null) await _applyPreset(widget.initialPresetId);
  }

  @override
  void dispose() {
    _name.dispose();
    _story.dispose();
    _startTime.dispose();
    _styleGuide.dispose();
    super.dispose();
  }

  Future<void> _loadPresets() async {
    setState(() {
      _presetsLoading = true;
      _presetsError = '';
    });
    try {
      final res = widget.presetsLoader != null ? await widget.presetsLoader!() : await widget.api.presets();
      if (!mounted) return;
      setState(() {
        _presets = res.items;
        _presetsLoading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _presetsError = e.message;
        _presetsLoading = false;
      });
    }
  }

  // 选中任务集 → 自动填入原文/起始时间/勾选图/音频参考；被删的素材如实记下来（标「素材已删除」、不勾选）。
  // 角色表**不由这里传**（挂任务集、服务端自动带出），这里只读出它的字数如实显示。
  Future<void> _applyPreset(String? id) async {
    setState(() {
      _selectedPresetId = id;
      _missingPresetAssets = const [];
      _presetCastChars = 0;
      _error = '';
    });
    if (id == null) return;
    setState(() => _presetBusy = true);
    try {
      final d = widget.presetDetailLoader != null ? await widget.presetDetailLoader!(id) : await widget.api.preset(id);
      if (!mounted) return;
      // 音频参考：素材还在的带上（最多 kAudioRefMax 条）；已被删的**如实标注、不带**（不指向不存在的文件）。
      final auOk = [for (final a in d.preset.audioAssets) if (a.exists) a];
      setState(() {
        _story.text = d.story;
        _startTime.text = d.preset.storyStartTime;
        _picked
          ..clear()
          ..addAll([for (final a in d.assets) if (a.exists) LibraryAsset.fromPresetRef(a)]);
        _missingPresetAssets = [for (final a in d.assets) if (!a.exists) a];
        _audioAssetIds = [for (final a in auOk) a.id];
        _audioAssetNames = [for (final a in auOk) a.name];
        _audioMissingCount = d.preset.missingAudioAssetCount;
        _presetCastChars = d.preset.castSheetChars;
      });
      debugPrint('[v2-client] 已用任务集 ${d.preset.name}（$id）填入：原文 ${d.story.length} 字、'
          '勾选图 ${_picked.length} 张、已删素材 ${_missingPresetAssets.length} 张、起始时间「${d.preset.storyStartTime}」、'
          '音频参考 ${_audioAssetIds.length} 条${_audioMissingCount > 0 ? "（另有 $_audioMissingCount 条已删除，未带上）" : ""}');
    } on ApiException catch (e) {
      if (mounted) setState(() => _presetsError = e.message);
    } finally {
      if (mounted) setState(() => _presetBusy = false);
    }
  }

  // 选音频参考：从资产集 kind=audio 的素材里**多选（最多 kAudioRefMax 条）**（唯一实现＝library_picker 的 AudioPickerDialog）。
  Future<void> _pickAudio() async {
    final res = await showDialog<AudioPickResult>(
      context: context,
      builder: (_) => AudioPickerDialog(api: widget.api, initialIds: _audioAssetIds),
    );
    if (res == null || !mounted) return;
    if (res.cleared) {
      _clearAudio();
      return;
    }
    setState(() {
      _audioAssetIds = [for (final a in res.assets) a.id];
      _audioAssetNames = [for (final a in res.assets) a.name.isEmpty ? a.filename : a.name];
      _audioMissingCount = 0;
    });
  }

  void _clearAudio() => setState(() {
        _audioAssetIds = [];
        _audioAssetNames = [];
        _audioMissingCount = 0;
      });

  void _removeAudio(String id) => setState(() {
        final i = _audioAssetIds.indexOf(id);
        if (i < 0) return;
        _audioAssetIds = [..._audioAssetIds]..removeAt(i);
        _audioAssetNames = [..._audioAssetNames]..removeAt(i);
      });

  Future<void> _saveAsPreset({bool popOnSuccess = false}) async {
    final story = _story.text.trim();
    if (story.isEmpty) {
      setState(() => _error = '原文必填：请先粘贴原文，再保存为任务集。');
      return;
    }
    final ctl = TextEditingController(text: _name.text.trim());
    final castCtl = TextEditingController();
    final res = await showDialog<({String name, String cast})>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('保存为任务集'),
        content: SizedBox(
          width: 560,
          child: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              const Text('把当前表单（原文 ＋ 已选图 ＋ 起始时间 ＋ 音频参考 ＋ 角色表）存成一个可复用的任务集。重名是允许的。', style: TextStyle(fontSize: 12.5, height: 1.5)),
              const SizedBox(height: 10),
              TextField(controller: ctl, autofocus: true, decoration: const InputDecoration(labelText: '任务集名字（必填）', border: OutlineInputBorder())),
              const SizedBox(height: 10),
              // 角色表＝**整体文本**（区别于"表里的角色名"）：你写什么就原样存、原样给 AI，程序不解析。
              TextField(
                controller: castCtl,
                minLines: 5,
                maxLines: 10,
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.5),
                decoration: const InputDecoration(
                  labelText: '角色表（可空）',
                  alignLabelWithHint: true,
                  hintText: '这份角色表是整体文本；表里每行写一个角色（名字｜性别｜年龄段｜声线｜是否仅声音）。\n观澜｜男声｜青年｜冷静精确、语速均匀、句尾短促｜是',
                  helperText: '放"原文给不出、只有作者知道"的信息（性别呈现/年龄段/声线）。留空＝未提供。',
                  helperMaxLines: 2,
                  border: OutlineInputBorder(),
                ),
              ),
            ]),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, (name: ctl.text.trim(), cast: castCtl.text)), child: const Text('保存')),
        ],
      ),
    );
    if (res == null || res.name.isEmpty) return;
    setState(() => _presetBusy = true);
    try {
      final created = await widget.api.createPreset(
        name: res.name, story: story, assetIds: _picked.map((a) => a.id).toList(), storyStartTime: _startTime.text.trim(),
        audioAssetIds: _audioAssetIds, castSheet: res.cast,
      );
      final p = created['preset'];
      var createdId = '';
      if (mounted && p is Map) {
        createdId = (p['id'] ?? '').toString();
        setState(() {
          _selectedPresetId = createdId;
          _presetCastChars = res.cast.trim().length;
        });
      }
      // 只建任务集模式：保存成功即关闭表单、把新 id 交回「任务集」窗口刷新列表。
      if (popOnSuccess && mounted && createdId.isNotEmpty) {
        _snack((created['note'] ?? '已保存为任务集').toString());
        Navigator.pop(context, createdId);
        return;
      }
      await _loadPresets();
      if (mounted) _snack((created['note'] ?? '已保存为任务集').toString());
    } on ApiException catch (e) {
      if (mounted) _snack('保存任务集失败：${e.message}');
    } finally {
      if (mounted) setState(() => _presetBusy = false);
    }
  }

  Future<void> _updateSelectedPreset() async {
    final id = _selectedPresetId;
    if (id == null) return;
    final story = _story.text.trim();
    if (story.isEmpty) {
      setState(() => _error = '原文必填：原文为空，不能更新任务集。');
      return;
    }
    final name = _presets.where((p) => p.id == id).map((p) => p.name).toList();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('更新任务集'),
        content: Text(
          '将用当前表单内容覆盖任务集「${name.isEmpty ? id : name.first}」：\n\n'
          '· 覆盖：**原文 / 已选图 / 起始时间 / 音频参考**；\n'
          '· **将覆盖原任务集，不可恢复**（任务集名不变）。',
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('覆盖更新')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _presetBusy = true);
    try {
      final res = await widget.api.patchPreset(
        id, story: story, assetIds: _picked.map((a) => a.id).toList(), storyStartTime: _startTime.text.trim(),
        audioAssetIds: _audioAssetIds,
      );
      await _loadPresets();
      if (mounted) _snack((res['note'] ?? '已覆盖更新任务集').toString());
    } on ApiException catch (e) {
      if (mounted) _snack('更新任务集失败：${e.message}');
    } finally {
      if (mounted) setState(() => _presetBusy = false);
    }
  }

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message), duration: const Duration(seconds: 8)));
  }

  Future<void> _pick() async {
    setState(() => _picking = true);
    try {
      // 桌面用 path、Web 用 bytes（platform/pick_files 内部分流）。
      final picks = await pickLocalFiles();
      if (picks.isNotEmpty) {
        setState(() {
          _pickError = '';
          for (final pick in picks) {
            final dup = pick.bytes != null
                ? _files.any((x) => x.name == pick.name && x.bytes?.length == pick.bytes?.length)
                : (pick.path.isNotEmpty && _files.any((x) => x.path == pick.path));
            if (!dup) _files.add(pick);
          }
        });
      }
    } catch (e) {
      setState(() => _pickError = '选择文件失败：$e');
    } finally {
      setState(() => _picking = false);
    }
  }

  Future<void> _pickFromLibrary() async {
    final selected = await showDialog<List<LibraryAsset>>(
      context: context,
      builder: (_) => LibraryPickerDialog(api: widget.api, loader: widget.libraryLoader, initial: _picked),
    );
    if (selected == null) return;
    setState(() {
      _picked
        ..clear()
        ..addAll(selected);
      _missingPresetAssets = const []; // 用户重新选了图 → 之前的「已删素材」标注不再适用
    });
  }

  void _submit() {
    final story = _story.text.trim();
    if (story.isEmpty) {
      setState(() => _error = '原文必填：请粘贴要拍的原文（至少 3–5 句）。');
      return;
    }
    Navigator.pop(context, NewJobRequest(
      name: _name.text.trim(),
      story: story,
      files: List.of(_files),
      storyStartTime: _startTime.text.trim(),
      assetIds: _picked.map((a) => a.id).toList(),
      assetNames: _picked.map((a) => a.name).toList(),
      presetId: _selectedPresetId ?? '',
      audioAssetIds: List.of(_audioAssetIds),
      audioAssetNames: List.of(_audioAssetNames),
      styleGuide: _styleGuide.text.trim(),
      reuseScenes: _reuseScenes,
    ));
  }

  // 「音频参考」行（**和任务集放在一起**，用户 2026-10-07 定稿；最多 kAudioRefMax 条＝H3 的 ref_audios 上限）：
  // 显示当前选中的 1..3 条（序号＝挂到 ref_audio_0/1/2 的顺序）；可从资产集音频里选 / 逐条移除 / 清空。
  Widget _audioRow(ColorScheme scheme) {
    final none = _audioAssetIds.isEmpty;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: scheme.secondaryContainer.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          const Text('音频参考', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
          const SizedBox(width: 8),
          Text('人声固定 · 已选 ${_audioAssetIds.length}/$kAudioRefMax', style: TextStyle(fontSize: 11, color: scheme.outline)),
          const Spacer(),
          OutlinedButton.icon(
            onPressed: _presetBusy ? null : _pickAudio,
            icon: const Icon(Icons.graphic_eq, size: 16),
            label: Text(none ? '从资产集选音频' : '改音频参考', style: const TextStyle(fontSize: 12)),
          ),
          if (!none) ...[
            const SizedBox(width: 6),
            TextButton.icon(
              onPressed: _presetBusy ? null : _clearAudio,
              icon: const Icon(Icons.close, size: 15),
              label: const Text('清空', style: TextStyle(fontSize: 12)),
            ),
          ],
        ]),
        if (none)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              _audioMissingCount > 0
                  ? '该任务集里设过 $_audioMissingCount 条音频参考，但那些素材已被删除——如实标注、**不带上**（要用就重新选）。'
                  : '未设置（出片不挂参考音频）。',
              style: TextStyle(fontSize: 11, color: _audioMissingCount > 0 ? scheme.error : scheme.outline),
            ),
          )
        else
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Wrap(spacing: 6, runSpacing: 6, children: [
              for (var i = 0; i < _audioAssetIds.length; i += 1)
                Chip(
                  avatar: CircleAvatar(radius: 8, child: Text('${i + 1}', style: const TextStyle(fontSize: 9))),
                  label: Text(_audioAssetNames[i], style: const TextStyle(fontSize: 11)),
                  onDeleted: _presetBusy ? null : () => _removeAudio(_audioAssetIds[i]),
                  deleteIcon: const Icon(Icons.close, size: 14),
                ),
            ]),
          ),
        if (_audioMissingCount > 0 && !none)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text('另有 $_audioMissingCount 条任务集里的音频已被删除——如实标注、**不带上**。',
                style: TextStyle(fontSize: 11, color: scheme.error)),
          ),
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text(
            '人声固定用的参考音频，**随任务集一起保存**；新建时逐条复制进该任务，出片时按顺序挂到 H3 的 ref_audios.ref_audio_0/1/2'
            '（上限 $kAudioRefMax 条）。留空＝不挂。素材在「资产集」里按类型「音频」上传（wav/mp3/flac/m4a/aac/ogg/opus）。',
            style: TextStyle(fontSize: 11, color: scheme.outline),
          ),
        ),
      ]),
    );
  }

  // 「角色表」提示行（选中任务集时才出现）：只**如实显示**该任务集带了多少字角色表——
  // 角色表挂在任务集上、由服务端自动带出（本对话框不选、不传）。为什么只显示不选：用户 2026-10-08 要求
  // "任务里要能看见引用了哪份、多少字、来自哪个任务集"，而不再是新建时挑一份资产集素材。
  Widget _castHintRow(ColorScheme scheme) {
    final has = _presetCastChars > 0;
    final name = _presets.where((p) => p.id == _selectedPresetId).map((p) => p.name).toList();
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: scheme.secondaryContainer.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        has
            ? '该任务集带角色表：$_presetCastChars 字（来自任务集《${name.isEmpty ? _selectedPresetId : name.first}》）；新建任务时由服务端自动带出（**权威**：性别/年龄段/声线以它为准）。'
            : '该任务集未设角色表（可在「任务集」窗口里为它写一份；放"原文给不出、只有作者知道"的性别/年龄段/声线）。',
        style: TextStyle(fontSize: 11.5, color: scheme.outline, height: 1.5),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return AlertDialog(
      title: Text(widget.presetOnly ? '新建任务集' : '新建任务'),
      content: SizedBox(
        width: 660,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (widget.presetOnly)
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: scheme.secondaryContainer.withValues(alpha: 0.35),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    '任务集＝可复用的一套「原文 ＋ 参考图 ＋ 起始时间 ＋ 音频参考 ＋ 角色表」，保存后可在「任务集」窗口里管理、'
                    '或直接用它新建任务。任务集只记资产集素材（引用不拷贝），所以这里只从资产集选图；'
                    '本地文件请先上传到「资产集」，再来选。',
                    style: TextStyle(fontSize: 11.5, color: scheme.outline, height: 1.5),
                  ),
                )
              else
                PresetBar(
                  presets: _presets,
                  selectedId: _selectedPresetId,
                  loading: _presetsLoading,
                  error: _presetsError,
                  missingAssets: _missingPresetAssets,
                  busy: _presetBusy,
                  onSelect: _applyPreset,
                  onSaveAs: _saveAsPreset,
                  onUpdate: _updateSelectedPreset,
                ),
              const SizedBox(height: 10),
              _audioRow(scheme),
              if (_selectedPresetId != null && !widget.presetOnly) ...[
                const SizedBox(height: 10),
                _castHintRow(scheme),
              ],
              const SizedBox(height: 12),
              TextField(
                controller: _name,
                decoration: const InputDecoration(labelText: '任务名（可选，仅作备注）', hintText: '例如：雨夜修表摊'),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _story,
                minLines: 6,
                maxLines: 12,
                decoration: const InputDecoration(
                  labelText: '原文（必填）',
                  alignLabelWithHint: true,
                  hintText: '把原文粘贴到这里…',
                  border: OutlineInputBorder(),
                ),
              ),
              if (_error.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(_error, style: TextStyle(fontSize: 12, color: scheme.error)),
              ],
              const SizedBox(height: 12),
              TextField(
                controller: _startTime,
                decoration: const InputDecoration(
                  labelText: '正文起始时间（可选，由你指定）',
                  hintText: '例如：夜晚 / 清晨 / 雨夜  —— 不填＝未指定（程序不会替你假定昼夜）',
                  helperText: '起始时间由你指定；此后时间线如何变化，按正文描述走（正文写到天亮就按天亮）。不填时一律按"未指定"如实处理。',
                  helperMaxLines: 2,
                  border: OutlineInputBorder(),
                ),
                style: const TextStyle(fontSize: 13),
              ),
              const SizedBox(height: 12),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _reuseScenes,
                onChanged: (v) => setState(() => _reuseScenes = v),
                title: const Text('复用已有场景白模（推荐）', style: TextStyle(fontSize: 13.5)),
                subtitle: Text(
                  _reuseScenes
                      ? '同一张场景图 + 同一批备注 → 直接复用已建白模，不重复建模。'
                      : '本任务重新建模（不复用全局缓存）。上次场景建坏了时用；同一任务内仍只建一次，不会反复重建。',
                  style: const TextStyle(fontSize: 11.5),
                ),
                secondary: Icon(_reuseScenes ? Icons.replay_circle_filled_outlined : Icons.refresh, size: 20),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _styleGuide,
                minLines: 3,
                maxLines: 8,
                decoration: const InputDecoration(
                  labelText: '总体风格指导（可选，任务级权威）',
                  alignLabelWithHint: true,
                  hintText: '例如：\n· 建筑：锈蚀工业区 + 潮湿筒子楼，混凝土/铁皮/霓虹，拒绝赛博玻璃幕墙\n· 角色设计：旧工装为主，义体粗粝外露、不做流线型\n· 材质色彩：低饱和冷灰打底，只让霓虹与暖灯出彩色',
                  helperText: '建筑风格 / 角色设计 / 材质色彩 / 时代与科技程度——原文没写、只有你知道的总体取向。'
                      '原样交给美术、角色、场景、道具与每段细化，优先级高于模型推断。',
                  helperMaxLines: 2,
                  border: OutlineInputBorder(),
                ),
                style: const TextStyle(fontSize: 13),
              ),
              const SizedBox(height: 14),
              Row(
                children: [
                  // 任务集只记资产集素材 id（引用不拷贝），本地文件进不了任务集——只建任务集模式不给这个入口。
                  if (!widget.presetOnly) ...[
                    OutlinedButton.icon(
                      onPressed: _picking ? null : _pick,
                      icon: const Icon(Icons.add_photo_alternate_outlined, size: 18),
                      label: const Text('选本地文件'),
                    ),
                    const SizedBox(width: 10),
                  ],
                  OutlinedButton.icon(
                    onPressed: _pickFromLibrary,
                    icon: const Icon(Icons.collections_outlined, size: 18),
                    label: const Text('从资产集选图'),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                        widget.presetOnly ? '已选素材 ${_picked.length} 张' : '本地 ${_files.length} 张 · 素材 ${_picked.length} 张',
                        style: TextStyle(fontSize: 12, color: scheme.outline), overflow: TextOverflow.ellipsis),
                  ),
                ],
              ),
              if (_pickError.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(_pickError, style: TextStyle(fontSize: 12, color: scheme.error)),
              ],
              if (_picked.isNotEmpty) ...[
                const SizedBox(height: 8),
                Text('从资产集选中（这些会作为该任务的参考图，复制进任务目录）：', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
                const SizedBox(height: 4),
                Wrap(spacing: 6, runSpacing: 6, children: [
                  for (final a in _picked)
                    Chip(
                      label: Text('${a.name}${a.kindLabel.isEmpty ? '' : '·${a.kindLabel}'}', style: const TextStyle(fontSize: 11)),
                      onDeleted: () => setState(() => _picked.remove(a)),
                      deleteIcon: const Icon(Icons.close, size: 14),
                    ),
                ]),
              ],
              if (_files.isNotEmpty) ...[
                const SizedBox(height: 8),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(8),
                  decoration: BoxDecoration(
                    color: scheme.surfaceContainerHighest.withValues(alpha: 0.4),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      for (var i = 0; i < _files.length; i += 1)
                        Row(children: [
                          const Icon(Icons.image_outlined, size: 15),
                          const SizedBox(width: 6),
                          Expanded(child: Text(_files[i].name, style: const TextStyle(fontSize: 11.5), overflow: TextOverflow.ellipsis)),
                          IconButton(
                            icon: const Icon(Icons.close, size: 15),
                            tooltip: '移除',
                            onPressed: () => setState(() => _files.removeAt(i)),
                          ),
                        ]),
                    ],
                  ),
                ),
              ],
              const SizedBox(height: 10),
              Text(
                '说明：参考图只做本地落盘（存到该任务目录的 uploads/），是否需要、用来干什么由智能体判断，程序不做图像识别。'
                '资产集是跨任务的素材库——新建时选中的素材会被复制进本任务（引用记录写在任务里）。',
                style: TextStyle(fontSize: 11.5, color: scheme.outline),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
        if (widget.presetOnly)
          FilledButton.icon(
            onPressed: _presetBusy ? null : () => _saveAsPreset(popOnSuccess: true),
            icon: const Icon(Icons.bookmark_add_outlined, size: 18),
            label: const Text('保存为任务集'),
          )
        else
          FilledButton.icon(
            onPressed: _presetBusy ? null : _submit,
            icon: const Icon(Icons.play_arrow, size: 18),
            label: const Text('开始'),
          ),
      ],
    );
  }
}
