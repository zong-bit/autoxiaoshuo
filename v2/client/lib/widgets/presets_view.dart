// 任务集视图：
//   · PresetBar：「新建任务」对话框顶部的「任务集」下拉 + 保存为任务集 / 更新该任务集为当前内容。
//   · PresetLibraryDialog：与「资产集」并列的管理入口（列表 + 改名/编辑原文/改图/删除 + 用这个任务集新建任务）。
// 铁律：空就说空；被删的素材如实标「素材已删除」（不勾选、不静默忽略）；删除要二次确认「直接删除、不可恢复」。
import 'package:flutter/material.dart';

import '../api.dart';
import '../log_mapper.dart';
import '../models.dart';
import 'common.dart';
import 'library_picker.dart';

String _presetMeta(Preset p) {
  final used = p.lastUsedAt.isEmpty ? '未使用' : '最近 ${formatStamp(p.lastUsedAt)}';
  // 角色表**有才标**（用户 2026-10-08：任务集上要能看见"带角色表、多少字"；一份都没写就不占版面）。
  final cast = p.castSheetChars > 0 ? ' · 角色表 ${p.castSheetChars} 字' : '';
  return '${p.storyChars} 字 · ${p.assetCount} 图$cast · $used · 用过 ${p.useCount} 次';
}

// 任务集「音频参考」的人话（唯一一份）：未设 / 名字列表（含已删除的如实标注）。
String presetAudioLabel(Preset p) {
  if (p.audioAssetIds.isEmpty) return '未设';
  final parts = <String>[];
  for (final a in p.audioAssets) {
    final name = a.name.isEmpty ? a.id : a.name;
    parts.add(a.exists ? name : '$name（已删除，新建时不带上）');
  }
  // audioAssets 解析不到的（不该发生，但如实兜底成 id）——只补差集，不重复。
  for (final id in p.audioAssetIds) {
    if (!p.audioAssets.any((a) => a.id == id)) parts.add(id);
  }
  final missing = p.missingAudioAssetCount;
  return '${parts.length} 条：${parts.join('、')}${missing > 0 ? '（其中 $missing 条已删除）' : ''}';
}

Preset? _findPreset(List<Preset> presets, String? id) {
  if (id == null) return null;
  for (final p in presets) {
    if (p.id == id) return p;
  }
  return null;
}

/// 新建任务对话框顶部的「任务集」条（纯展示 + 回调，数据由 NewJobDialog 管）。
class PresetBar extends StatelessWidget {
  const PresetBar({
    super.key,
    required this.presets,
    required this.selectedId,
    required this.onSelect,
    required this.onSaveAs,
    required this.onUpdate,
    this.missingAssets = const [],
    this.loading = false,
    this.error = '',
    this.busy = false,
  });
  final List<Preset> presets;
  final String? selectedId; // null＝不用任务集
  final ValueChanged<String?> onSelect;
  final VoidCallback onSaveAs;
  final VoidCallback? onUpdate; // 未选中任务集时为空
  final List<PresetAssetRef> missingAssets; // 选中任务集里已被删除的素材（如实标、未勾选）
  final bool loading;
  final String error;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final sel = _findPreset(presets, selectedId);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: scheme.secondaryContainer.withValues(alpha: 0.35),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          const Text('任务集', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
          const SizedBox(width: 10),
          if (loading)
            const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
          else
            Flexible(
              child: DropdownButton<String?>(
                value: selectedId,
                isDense: true,
                isExpanded: true,
                hint: const Text('（不用任务集）', style: TextStyle(fontSize: 12)),
                items: [
                  const DropdownMenuItem<String?>(value: null, child: Text('（不用任务集）', style: TextStyle(fontSize: 12))),
                  for (final p in presets)
                    DropdownMenuItem<String?>(
                      value: p.id,
                      child: Text('${p.name}（${p.storyChars} 字 · ${p.assetCount} 图 · ${p.lastUsedAt.isEmpty ? "未使用" : "最近 ${formatStamp(p.lastUsedAt)}"}）',
                          style: const TextStyle(fontSize: 12), overflow: TextOverflow.ellipsis),
                    ),
                ],
                onChanged: busy ? null : onSelect,
              ),
            ),
          const SizedBox(width: 8),
          TextButton.icon(
            onPressed: busy ? null : onSaveAs,
            icon: const Icon(Icons.bookmark_add_outlined, size: 16),
            label: const Text('保存为任务集', style: TextStyle(fontSize: 12)),
          ),
          TextButton.icon(
            onPressed: busy || selectedId == null ? null : onUpdate,
            icon: const Icon(Icons.save_outlined, size: 16),
            label: const Text('更新该任务集为当前内容', style: TextStyle(fontSize: 12)),
          ),
        ]),
        if (sel != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text('音频参考：${presetAudioLabel(sel)}（人声固定，最多 $kAudioRefMax 条；随任务集带出）',
                style: TextStyle(fontSize: 11.5, color: sel.missingAudioAssetCount > 0 ? scheme.error : scheme.outline)),
          ),
        if (error.isNotEmpty) Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text('读不到任务集：$error', style: TextStyle(fontSize: 11.5, color: scheme.error)),
        ),
        if (!loading && error.isEmpty && presets.isEmpty) Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text('还没有任务集：填好表单后点「保存为任务集」。', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
        ),
        if (selectedId != null && missingAssets.isNotEmpty) Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Wrap(spacing: 6, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
            Text('该任务集里有 ${missingAssets.length} 张素材已被删除（如实标注、不勾选）：',
                style: TextStyle(fontSize: 11, color: scheme.error)),
            for (final m in missingAssets)
              Chip(
                label: Text('素材已删除${m.id.isEmpty ? "" : "（${m.id}）"}', style: TextStyle(fontSize: 11, color: scheme.onErrorContainer)),
                backgroundColor: scheme.errorContainer,
                visualDensity: VisualDensity.compact,
              ),
          ]),
        ),
      ]),
    );
  }
}

/// 任务集管理窗口（顶栏入口，与「资产集」并列）。
class PresetLibraryDialog extends StatefulWidget {
  const PresetLibraryDialog({
    super.key,
    required this.api,
    this.onCreateJobWith,
    this.onCreateNew,
    this.listLoader,
    this.detailLoader,
  });
  final Api api;
  // 「用这个任务集新建任务」：把选中的任务集 id 交回外层（外层据此打开新建任务对话框并预填）。
  final void Function(String presetId)? onCreateJobWith;
  // 「新建任务集」：打开新建表单（只建任务集、不建任务），返回新建的任务集 id（取消/失败＝null）。
  final Future<String?> Function()? onCreateNew;
  // 可注入数据源（测试用）；为空走 api。
  final Future<PresetListResult> Function()? listLoader;
  final Future<PresetDetail> Function(String id)? detailLoader;

  @override
  State<PresetLibraryDialog> createState() => _PresetLibraryDialogState();
}

class _PresetLibraryDialogState extends State<PresetLibraryDialog> {
  bool _loading = true;
  bool _busy = false;
  String _error = '';
  List<Preset> _items = const [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final res = widget.listLoader != null ? await widget.listLoader!() : await widget.api.presets();
      if (!mounted) return;
      setState(() {
        _items = res.items;
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _loading = false;
      });
    }
  }

  Future<PresetDetail> _detail(String id) =>
      widget.detailLoader != null ? widget.detailLoader!(id) : widget.api.preset(id);

  // 「新建任务集」：打开同一套新建表单（只建任务集、不建任务），保存成功回来刷新列表。
  Future<void> _createNew() async {
    final id = await widget.onCreateNew?.call();
    if (!mounted || id == null || id.isEmpty) return;
    _snack('已新建任务集');
    await _load();
  }

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _rename(Preset p) async {
    final ctl = TextEditingController(text: p.name);
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('改名任务集「${p.name}」'),
        content: TextField(controller: ctl, autofocus: true, decoration: const InputDecoration(labelText: '任务集名字')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctl.text.trim()), child: const Text('保存')),
        ],
      ),
    );
    if (name == null || name.isEmpty) return;
    await _mutate(() => widget.api.patchPreset(p.id, name: name), '已改名');
  }

  Future<void> _editStory(Preset p) async {
    final detail = await _detail(p.id);
    if (!mounted) return;
    final ctl = TextEditingController(text: detail.story);
    final story = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('编辑原文「${p.name}」'),
        content: SizedBox(
          width: 640,
          child: TextField(controller: ctl, minLines: 6, maxLines: 14, decoration: const InputDecoration(labelText: '原文（必填）', border: OutlineInputBorder())),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctl.text), child: const Text('保存')),
        ],
      ),
    );
    if (story == null || story.trim().isEmpty) return;
    await _mutate(() => widget.api.patchPreset(p.id, story: story), '已更新原文');
  }

  Future<void> _editImages(Preset p) async {
    final detail = await _detail(p.id);
    if (!mounted) return;
    final initial = [
      for (final a in detail.assets)
        if (a.exists) LibraryAsset.fromPresetRef(a),
    ];
    final picked = await showDialog<List<LibraryAsset>>(
      context: context,
      builder: (_) => LibraryPickerDialog(api: widget.api, initial: initial),
    );
    if (picked == null) return;
    final missing = detail.assets.where((a) => !a.exists).length;
    await _mutate(
      () => widget.api.patchPreset(p.id, assetIds: picked.map((a) => a.id).toList()),
      missing > 0 ? '已更新图（原任务集里有 $missing 张素材已删除，本次改图后按新选择记）' : '已更新图',
    );
  }

  // 编辑这份任务集的**用户角色表**（整体文本，原样存/原样给；空＝清空为"未提供"）。
  // 口径提醒：一份角色表＝**整体文本**；"表里每行"才是一个角色（表名≠角色名）。
  Future<void> _editCast(Preset p) async {
    final detail = await _detail(p.id);
    if (!mounted) return;
    final ctl = TextEditingController(text: detail.castSheet);
    final text = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('编辑角色表「${p.name}」'),
        content: SizedBox(
          width: 640,
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text(
              '这份角色表是整体文本；表里每行写一个角色（名字｜性别｜年龄段｜声线｜是否仅声音）。\n'
              '你写什么就原样存、原样给 AI——程序不解析表里字段、不改你的字。留空＝未提供。',
              style: TextStyle(fontSize: 12, height: 1.5),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: ctl,
              minLines: 8,
              maxLines: 16,
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.5),
              decoration: const InputDecoration(
                hintText: '观澜｜男声｜青年｜冷静精确、语速均匀、句尾短促｜是',
                border: OutlineInputBorder(),
              ),
            ),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctl.text), child: const Text('保存')),
        ],
      ),
    );
    if (text == null) return; // 取消 → 不改
    await _mutate(() => widget.api.patchPreset(p.id, castSheet: text),
        text.trim().isEmpty ? '已把该任务集的角色表清空（未提供）' : '已更新该任务集的角色表');
  }

  Future<void> _editAudio(Preset p) async {
    final detail = await _detail(p.id);
    if (!mounted) return;
    final res = await showDialog<AudioPickResult>(
      context: context,
      builder: (_) => AudioPickerDialog(api: widget.api, initialIds: detail.preset.audioAssetIds),
    );
    if (res == null) return;
    if (res.cleared) {
      await _mutate(() => widget.api.patchPreset(p.id, audioAssetIds: const []), '已把该任务集的音频参考清空（不挂）');
      return;
    }
    final picked = res.assets;
    if (picked.isEmpty) return;
    await _mutate(
      () => widget.api.patchPreset(p.id, audioAssetIds: [for (final a in picked) a.id]),
      '已更新音频参考：${picked.map((a) => a.name).join('、')}（${picked.length} 条）',
    );
  }

  Future<void> _delete(Preset p) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除任务集'),
        content: Text(
          '确定删除任务集「${p.name}」吗？\n\n'
          '· **将直接删除，不可恢复**（不归档、不保留备份）；\n'
          '· 只删这一套「原文＋图 id＋音频参考」；**素材库与已有任务都不受影响**。',
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await _mutate(() => widget.api.deletePreset(p.id), '已直接删除任务集（不可恢复）');
  }

  Future<void> _mutate(Future<Map<String, dynamic>> Function() action, String fallback) async {
    setState(() => _busy = true);
    try {
      final res = await action();
      _snack((res['note'] ?? fallback).toString());
      await _load();
    } on ApiException catch (e) {
      _snack('操作失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 860,
        height: 680,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
            child: Row(children: [
              const Text('任务集', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 14),
              Expanded(
                child: Text(
                  '任务集＝可复用的一套「原文 ＋ 参考图 id（＋起始时间 ＋ 音频参考 ＋ 角色表）」：独立于任务、与资产集同级；'
                  '只记图 id / 音频 id（引用不拷贝），新建任务时才把图与音频复制进该任务。'
                  '「角色表」是**整体文本**（表里每行才是一个角色），随任务集复用、新建任务时自动带出。',
                  style: TextStyle(fontSize: 11.5, color: scheme.outline), overflow: TextOverflow.ellipsis, maxLines: 2,
                ),
              ),
              if (widget.onCreateNew != null) ...[
                FilledButton.tonalIcon(
                  onPressed: _busy ? null : _createNew,
                  icon: const Icon(Icons.add, size: 16),
                  label: const Text('新建任务集', style: TextStyle(fontSize: 12)),
                ),
                const SizedBox(width: 6),
              ],
              IconButton(icon: const Icon(Icons.refresh, size: 18), tooltip: '刷新', onPressed: _loading || _busy ? null : _load),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          Expanded(child: _body(scheme)),
        ]),
      ),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return EmptyNotice('读不到任务集', detail: _error, icon: Icons.cloud_off, color: scheme.error);
    }
    if (_items.isEmpty) {
      return const EmptyNotice(
        '还没有任务集：点右上角「新建任务集」',
        detail: '任务集用来反复测同一段原文＋同一套图：保存后，下次新建任务一键填入、或一键用同一套再跑一次。'
            '也可以在「新建任务」表单里填好后点「保存为任务集」。',
        icon: Icons.bookmark_border,
      );
    }
    return ListView.separated(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
      itemCount: _items.length,
      separatorBuilder: (_, _) => const SizedBox(height: 8),
      itemBuilder: (context, i) => _card(scheme, _items[i]),
    );
  }

  Widget _card(ColorScheme scheme, Preset p) {
    final missing = p.missingAssetCount > 0;
    return Container(
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(color: scheme.surfaceContainerHighest.withValues(alpha: 0.35), borderRadius: BorderRadius.circular(8)),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: SizedBox(
            width: 92,
            height: 92,
            child: p.thumbAssetId.isEmpty
                ? Container(color: scheme.surfaceContainerHighest, alignment: Alignment.center, child: Text(p.assetCount == 0 ? '无参考图' : '素材已删除', textAlign: TextAlign.center, style: TextStyle(fontSize: 10, color: scheme.outline)))
                : NetworkImageBox(widget.api.assetFileUrl(p.thumbAssetId)),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Expanded(child: Text(p.name, style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis)),
              Text(p.id, style: TextStyle(fontSize: 10.5, color: scheme.outline)),
            ]),
            Text(_presetMeta(p), style: TextStyle(fontSize: 11.5, color: scheme.outline)),
            Text('起始时间：${p.storyStartTime.isEmpty ? '未指定' : p.storyStartTime}', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
            Text('音频参考：${presetAudioLabel(p)}', style: TextStyle(fontSize: 11.5, color: p.missingAudioAssetCount > 0 ? scheme.error : scheme.outline)),
            if (missing)
              Text('有 ${p.missingAssetCount} 张素材已被删除（新建时如实标注、不勾选）', style: TextStyle(fontSize: 11, color: scheme.error)),
            const SizedBox(height: 6),
            Wrap(spacing: 6, runSpacing: 4, children: [
              FilledButton.tonalIcon(
                onPressed: _busy ? null : () => widget.onCreateJobWith?.call(p.id),
                icon: const Icon(Icons.add, size: 16),
                label: const Text('用这个任务集新建任务', style: TextStyle(fontSize: 11.5)),
              ),
              OutlinedButton.icon(onPressed: _busy ? null : () => _rename(p), icon: const Icon(Icons.edit_outlined, size: 15), label: const Text('改名', style: TextStyle(fontSize: 11.5))),
              OutlinedButton.icon(onPressed: _busy ? null : () => _editStory(p), icon: const Icon(Icons.article_outlined, size: 15), label: const Text('编辑原文', style: TextStyle(fontSize: 11.5))),
              OutlinedButton.icon(onPressed: _busy ? null : () => _editImages(p), icon: const Icon(Icons.collections_outlined, size: 15), label: const Text('改图', style: TextStyle(fontSize: 11.5))),
              OutlinedButton.icon(onPressed: _busy ? null : () => _editAudio(p), icon: const Icon(Icons.graphic_eq, size: 15), label: const Text('改音频参考', style: TextStyle(fontSize: 11.5))),
              OutlinedButton.icon(onPressed: _busy ? null : () => _editCast(p), icon: const Icon(Icons.people_alt_outlined, size: 15), label: const Text('编辑角色表', style: TextStyle(fontSize: 11.5))),
              OutlinedButton.icon(
                onPressed: _busy ? null : () => _delete(p),
                icon: const Icon(Icons.delete_outline, size: 15),
                label: const Text('删除', style: TextStyle(fontSize: 11.5)),
                style: OutlinedButton.styleFrom(foregroundColor: scheme.error),
              ),
            ]),
          ]),
        ),
      ]),
    );
  }
}
