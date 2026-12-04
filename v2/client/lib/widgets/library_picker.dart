// 从资产集多选图（**唯一一份实现**）：缩略图 + 名称 + 类型 + 用途备注；支持按类型筛选与关键字搜索。
// 新建任务对话框 与 任务集「改图」都复用这一个（不各写一套）。
// 另有 AudioPickerDialog（单选「音频参考」，kind=audio）——音频不是"图"，单独一个选择器。
import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';
import 'audio_preview.dart';
import 'common.dart';
import 'image_lightbox.dart';

const _pickerTypes = <String, String>{
  '': '全部类型', 'character': '角色', 'scene': '场景',
  'prop': '道具', 'transition': '转场', 'other': '其它',
};

class LibraryPickerDialog extends StatefulWidget {
  const LibraryPickerDialog({super.key, required this.api, this.loader, this.initial = const []});
  final Api api;
  // 可注入的库数据源（测试用）；为空走 api.libraryAssets。
  final Future<LibraryResult> Function()? loader;
  final List<LibraryAsset> initial;

  @override
  State<LibraryPickerDialog> createState() => _LibraryPickerDialogState();
}

class _LibraryPickerDialogState extends State<LibraryPickerDialog> {
  bool _loading = true;
  String _error = '';
  String _type = '';
  String _query = '';
  List<LibraryAsset> _all = const [];
  late final Set<String> _selected = {for (final a in widget.initial) a.id};
  final TextEditingController _search = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final res = widget.loader != null ? await widget.loader!() : await widget.api.libraryAssets(limit: 1000);
      if (!mounted) return;
      setState(() {
        // 这里是「选图」：音频参考（kind=audio）与角色表（kind=cast）都不是图，排除掉
        // （选音频走 AudioPickerDialog，角色表在新建任务里单独选、在资产集里编辑）。
        _all = res.items.where((a) => !a.isAudio && !a.isCast).toList();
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

  List<LibraryAsset> get _shown {
    final q = _query.toLowerCase();
    return _all.where((a) {
      if (_type.isNotEmpty && a.kind != _type) return false;
      if (q.isEmpty) return true;
      return a.name.toLowerCase().contains(q) || a.note.toLowerCase().contains(q) || a.filename.toLowerCase().contains(q);
    }).toList();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 820,
        height: 640,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
            child: Row(children: [
              const Text('从资产集选图', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 15)),
              const SizedBox(width: 12),
              Expanded(child: Text('已选 ${_selected.length} 张', style: TextStyle(fontSize: 12, color: scheme.outline))),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: Row(children: [
              DropdownButton<String>(
                value: _type,
                isDense: true,
                items: [
                  for (final e in _pickerTypes.entries)
                    DropdownMenuItem(value: e.key, child: Text(e.value, style: const TextStyle(fontSize: 12))),
                ],
                onChanged: (v) => setState(() => _type = v ?? ''),
              ),
              const SizedBox(width: 10),
              SizedBox(
                width: 220,
                child: TextField(
                  controller: _search,
                  decoration: const InputDecoration(isDense: true, hintText: '搜索名称/用途/原名', prefixIcon: Icon(Icons.search, size: 16)),
                  style: const TextStyle(fontSize: 12),
                  onChanged: (v) => setState(() => _query = v.trim()),
                ),
              ),
            ]),
          ),
          const Divider(height: 1),
          Expanded(child: _body(scheme)),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: Row(children: [
              const Spacer(),
              TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: _loading ? null : () => Navigator.pop(context, _all.where((a) => _selected.contains(a.id)).toList()),
                child: const Text('确定'),
              ),
            ]),
          ),
        ]),
      ),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return Center(child: Padding(padding: const EdgeInsets.all(24), child: SelectableText('读不到资产集：$_error', textAlign: TextAlign.center, style: TextStyle(color: scheme.error, fontSize: 13))));
    }
    if (_all.isEmpty) {
      return const Center(child: Padding(padding: EdgeInsets.all(24), child: Text('素材库里还没有图——先到「资产集」上传常用角色/场景/道具图。', textAlign: TextAlign.center)));
    }
    final shown = _shown;
    if (shown.isEmpty) return const Center(child: Text('没有匹配的图'));
    final ready = shown.where((a) => a.ready).toList();
    return GridView.extent(
      maxCrossAxisExtent: 210,
      padding: const EdgeInsets.all(12),
      mainAxisSpacing: 10,
      crossAxisSpacing: 10,
      childAspectRatio: 0.72,
      children: [for (final a in shown) _card(scheme, a, ready)],
    );
  }

  // 点缩略图 → 大图查看（唯一实现 image_lightbox）；点卡片其余处仍＝选中/取消（不冲突）。
  void _openLightbox(List<LibraryAsset> ready, LibraryAsset a) {
    showImageLightbox(
      context,
      images: [
        for (final x in ready)
          LightboxImage(
            url: widget.api.assetFileUrl(x.id),
            name: x.name.isEmpty ? x.filename : x.name,
            fileName: x.filename.isEmpty ? x.name : x.filename,
            width: x.width,
            height: x.height,
            bytes: x.bytes,
            type: x.kindLabel.isEmpty ? x.kind : x.kindLabel,
            usage: x.note,
            downloadUrl: widget.api.assetFileUrl(x.id, download: true),
          ),
      ],
      initialIndex: ready.indexOf(a),
    );
  }

  Widget _card(ColorScheme scheme, LibraryAsset a, List<LibraryAsset> ready) {
    final on = _selected.contains(a.id);
    return InkWell(
      onTap: () => setState(() => on ? _selected.remove(a.id) : _selected.add(a.id)),
      child: Container(
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: on ? scheme.primary : scheme.outlineVariant, width: on ? 2 : 1),
          color: scheme.surfaceContainerHighest.withValues(alpha: 0.3),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Expanded(
            child: GestureDetector(
              onTap: a.ready ? () => _openLightbox(ready, a) : null,
              child: ClipRRect(
              borderRadius: const BorderRadius.vertical(top: Radius.circular(7)),
              child: a.ready
                  ? NetworkImageBox(widget.api.assetFileUrl(a.id))
                  : Container(color: scheme.surfaceContainerHighest, alignment: Alignment.center, child: const Text('库文件缺失', style: TextStyle(fontSize: 10))),
            ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(6),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Icon(on ? Icons.check_circle : Icons.circle_outlined, size: 14, color: on ? scheme.primary : scheme.outline),
                const SizedBox(width: 4),
                Expanded(child: Text(a.name, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
              ]),
              Text(a.kindLabel.isEmpty ? a.kind : a.kindLabel, style: TextStyle(fontSize: 10.5, color: scheme.primary)),
              Text(a.note.isEmpty ? '用途备注：（未标注）' : '用途备注：${a.note}', style: TextStyle(fontSize: 10.5, color: scheme.outline), maxLines: 2, overflow: TextOverflow.ellipsis),
            ]),
          ),
        ]),
      ),
    );
  }
}

/// 选音频的返回值：assets＝选中的素材（可有 1..max 条）；cleared=true 表示"清空（不挂音频参考）"。
class AudioPickResult {
  const AudioPickResult(this.assets, {this.cleared = false});
  final List<LibraryAsset> assets;
  final bool cleared;
}

/// 参考音频条数上限：H3 的 MiniMaxH3ReferenceToVideo 节点 `ref_audios` 是 autogrow（min 0、**max 3**）。
const int kAudioRefMax = 3;

/// 「从资产集选音频参考」（**唯一一份实现**）：**多选，最多 kAudioRefMax 条**（人声固定；一个角色一条）。
/// 只列 kind=audio 的素材；可搜索、可「试听」、可「清空（不挂）」。返回 AudioPickResult；取消返回 null。
class AudioPickerDialog extends StatefulWidget {
  const AudioPickerDialog({super.key, required this.api, this.loader, this.initialIds = const [], this.allowClear = true});
  final Api api;
  final Future<LibraryResult> Function()? loader; // 可注入数据源（测试用）；为空走 api.libraryAssets
  final List<String> initialIds; // 当前已选的音频素材 id（打开时高亮）
  final bool allowClear; // 是否给「清空（不挂）」按钮
  @override
  State<AudioPickerDialog> createState() => _AudioPickerDialogState();
}

class _AudioPickerDialogState extends State<AudioPickerDialog> {
  bool _loading = true;
  String _error = '';
  String _query = '';
  List<LibraryAsset> _all = const [];
  late final Set<String> _selected = {...widget.initialIds};
  final TextEditingController _search = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final res = widget.loader != null ? await widget.loader!() : await widget.api.libraryAssets(kind: 'audio', limit: 1000);
      if (!mounted) return;
      setState(() {
        _all = res.items.where((a) => a.isAudio).toList();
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

  List<LibraryAsset> get _shown {
    final q = _query.toLowerCase();
    if (q.isEmpty) return _all;
    return _all.where((a) => a.name.toLowerCase().contains(q) || a.note.toLowerCase().contains(q) || a.filename.toLowerCase().contains(q)).toList();
  }

  // 按列表顺序返回选中项（顺序＝挂到 ref_audio_0/1/2 的顺序）。
  List<LibraryAsset> _pickSelected() {
    final out = <LibraryAsset>[];
    for (final a in _all) {
      if (_selected.contains(a.id)) out.add(a);
    }
    return out;
  }

  void _toggle(LibraryAsset a) {
    setState(() {
      if (_selected.contains(a.id)) {
        _selected.remove(a.id);
      } else if (_selected.length < kAudioRefMax) {
        _selected.add(a.id);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 640,
        height: 560,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
            child: Row(children: [
              const Text('从资产集选音频参考', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 15)),
              const SizedBox(width: 12),
              Expanded(child: Text('只列类型＝音频的素材；最多 $kAudioRefMax 条（已选 ${_selected.length}/$kAudioRefMax）',
                  style: TextStyle(fontSize: 11.5, color: scheme.outline))),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: SizedBox(
              width: 260,
              child: TextField(
                controller: _search,
                decoration: const InputDecoration(isDense: true, hintText: '搜索名称/用途/文件名', prefixIcon: Icon(Icons.search, size: 16)),
                style: const TextStyle(fontSize: 12),
                onChanged: (v) => setState(() => _query = v.trim()),
              ),
            ),
          ),
          const Divider(height: 1),
          Expanded(child: _body(scheme)),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: Row(children: [
              if (widget.allowClear)
                TextButton(
                  onPressed: () => Navigator.pop(context, const AudioPickResult([], cleared: true)),
                  child: const Text('清空（不挂音频参考）'),
                ),
              const Spacer(),
              TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: _selected.isEmpty ? null : () => Navigator.pop(context, AudioPickResult(_pickSelected())),
                child: const Text('确定'),
              ),
            ]),
          ),
        ]),
      ),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return Center(child: Padding(padding: const EdgeInsets.all(24), child: SelectableText('读不到资产集：$_error', textAlign: TextAlign.center, style: TextStyle(color: scheme.error, fontSize: 13))));
    }
    if (_all.isEmpty) {
      return const Center(child: Padding(padding: EdgeInsets.all(24), child: Text('素材库里还没有音频参考——先到「资产集」上传音频（类型选「音频」）。', textAlign: TextAlign.center)));
    }
    final shown = _shown;
    if (shown.isEmpty) return const Center(child: Text('没有匹配的音频'));
    return ListView(padding: const EdgeInsets.fromLTRB(12, 8, 12, 12), children: [
      for (final a in shown) _tile(scheme, a),
    ]);
  }

  Widget _tile(ColorScheme scheme, LibraryAsset a) {
    final on = _selected.contains(a.id);
    final full = !on && _selected.length >= kAudioRefMax;
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      clipBehavior: Clip.antiAlias,
      child: ListTile(
        onTap: full ? null : () => _toggle(a),
        leading: Icon(on ? Icons.check_box : Icons.check_box_outline_blank, color: on ? scheme.primary : scheme.outline),
        title: Row(children: [
          const Icon(Icons.graphic_eq, size: 16),
          const SizedBox(width: 6),
          Expanded(child: Text(a.name, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
          Text(a.id, style: TextStyle(fontSize: 10, color: scheme.outline)),
        ]),
        subtitle: Text('${a.kindLabel.isEmpty ? a.kind : a.kindLabel} · ${a.filename}${a.note.isEmpty ? '' : ' · ${a.note}'}'
            '${a.ready ? '' : '　（文件缺失）'}${full ? '　（已选满 $kAudioRefMax 条）' : ''}',
            style: TextStyle(fontSize: 11, color: a.ready ? scheme.outline : scheme.error), maxLines: 2, overflow: TextOverflow.ellipsis),
        trailing: a.ready
            ? IconButton(
                icon: const Icon(Icons.play_circle_outline, size: 20),
                tooltip: '试听',
                onPressed: () => showAudioPreview(context, url: widget.api.assetFileUrl(a.id), title: a.name.isEmpty ? a.filename : a.name),
              )
            : null,
      ),
    );
  }
}
