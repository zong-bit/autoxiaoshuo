// 资产集视图（**全局素材库**，跨任务、独立存在）：v2/data/_assets/ 里的素材。
// 铁律：空就说空、没引用就写"暂无引用记录"、删除要二次确认、错误如实——不摆假按钮、不造假数据。
//  - 「资产集」页：素材列表（类型筛选 + 搜索 + 上传 + 改名/改类型/改用途 + 下载 + 删除 + 被哪些任务引用）。
//  - 「任务参考图」页（有选中任务时才有）：该任务 uploads/ + 各表 image 引用（agent 产出）；可「收纳进素材库」（显式）。
//    两页**分开显示**、文案说清区别：资产集是跨任务的素材库，任务参考图属于某个任务。
import 'package:flutter/material.dart';

import '../api.dart';
import '../download.dart';
import '../log_mapper.dart';
import '../models.dart';
import '../platform/pick_files.dart';
import 'common.dart';
import 'audio_preview.dart';
import 'image_lightbox.dart';
import 'library_picker.dart';

const _kindOptions = <String, String>{
  '': '全部类型',
  'character': '角色',
  'scene': '场景',
  'prop': '道具',
  'transition': '转场',
  'audio': '音频',
  'other': '其它',
};

// 可「单张收进素材库」的任务参考图类型（与后端 assets.js 的 COLLECTABLE 一致）。
const _collectableTypes = {'character', 'scene', 'prop', 'transition'};

class AssetLibraryDialog extends StatefulWidget {
  const AssetLibraryDialog({
    super.key,
    required this.api,
    this.jobId,
    this.libraryLoader,
    this.jobLoader,
    this.uploader,
    this.deleter,
    this.patcher,
    this.collector,
  });
  final Api api;
  final String? jobId; // 选中任务；为空则只有「资产集」页
  // 可注入的数据源（测试用）；为空则走 api 的真实接口。
  final Future<LibraryResult> Function(String kind)? libraryLoader;
  final Future<AssetResult> Function()? jobLoader;
  final Future<List<LibraryAsset>> Function(String kind)? uploader;
  final Future<void> Function(String id)? deleter;
  final Future<void> Function(String id, String name, String kind, String note)? patcher;
  final Future<Map<String, dynamic>> Function()? collector;

  @override
  State<AssetLibraryDialog> createState() => _AssetLibraryDialogState();
}

class _AssetLibraryDialogState extends State<AssetLibraryDialog> {
  bool _jobMode = false;
  String _kind = '';
  String _query = '';
  String _uploadKind = 'other';
  bool _loading = true;
  bool _busy = false;
  String _error = '';
  LibraryResult? _library;
  AssetResult? _job;
  bool _charMode = false;
  CharacterResult? _chars;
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
      if (_charMode) {
        final res = await widget.api.characters();
        if (!mounted) return;
        setState(() {
          _chars = res;
          _loading = false;
        });
        return;
      }
      if (_jobMode && widget.jobId != null) {
        final res = widget.jobLoader != null ? await widget.jobLoader!() : await widget.api.jobAssets(widget.jobId!);
        if (!mounted) return;
        setState(() {
          _job = res;
          _loading = false;
        });
      } else {
        final res = widget.libraryLoader != null ? await widget.libraryLoader!(_kind) : await widget.api.libraryAssets(kind: _kind);
        if (!mounted) return;
        setState(() {
          _library = res;
          _loading = false;
        });
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _loading = false;
      });
    }
  }

  Future<void> _upload() async {
    setState(() => _busy = true);
    try {
      List<LibraryAsset> added;
      if (widget.uploader != null) {
        added = await widget.uploader!(_uploadKind);
      } else {
        // 桌面用 path、Web 用 bytes（platform/pick_files 内部分流）。
        final picks = await pickLocalFiles();
        if (picks.isEmpty) {
          if (mounted) _snack('没有选择文件');
          return;
        }
        added = await widget.api.uploadToLibrary(picks, kind: _uploadKind);
      }
      if (!mounted) return;
      _snack(added.isEmpty ? '没有新增（已取消或未选择文件）' : '已上传 ${added.length} 个素材');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('上传素材失败：${e.message}');
    } catch (e) {
      if (mounted) _snack('上传素材失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // 给**已有任务**补参考图（用户 2026-12-03 实障：总控让补人物图，界面没地方补）。
  // 走 POST /api/jobs/<id>/uploads 只落盘 → 下一轮【用户参考图清单】会刷新，由 agent 判断用途/认领。
  Future<void> _uploadToJob() async {
    final jobId = widget.jobId;
    if (jobId == null) return;
    setState(() => _busy = true);
    try {
      final picks = await pickLocalFiles();
      if (picks.isEmpty) {
        if (mounted) _snack('没有选择文件');
        return;
      }
      final names = await widget.api.uploadRefs(jobId, picks);
      if (!mounted) return;
      _snack(names.isEmpty
          ? '没有新增（已取消或未选择文件）'
          : '已上传 ${names.length} 张到本任务：${names.join('、')}（下一轮会出现在用户参考图清单里，由 agent 判断用途）');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('上传参考图失败：${e.message}');
    } catch (e) {
      if (mounted) _snack('上传参考图失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // 给**已有任务**从资产集补图（追加、去重）：POST /api/jobs/<id>/library-assets。
  //   总控让补人物图时，直接把资产库里准备好的图挂进本任务（复制副本 + 写入引用记录，带用途备注）。
  Future<void> _attachFromLibrary() async {
    final jobId = widget.jobId;
    if (jobId == null) return;
    final picked = await showDialog<List<LibraryAsset>>(
      context: context,
      builder: (_) => LibraryPickerDialog(api: widget.api),
    );
    if (picked == null || picked.isEmpty || !mounted) return;
    setState(() => _busy = true);
    try {
      final res = await widget.api.attachLibraryAssets(jobId, picked.map((a) => a.id).toList());
      if (!mounted) return;
      _snack((res['note'] ?? '已从资产集补图').toString());
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('补图失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // 改名 / 改类型 / 改用途备注（PATCH）。二次确认由「保存」按钮完成（用户自己核对新值）。
  Future<void> _edit(LibraryAsset a) async {
    final nameCtl = TextEditingController(text: a.name);
    final noteCtl = TextEditingController(text: a.note);
    var kind = a.kind.isEmpty ? 'other' : a.kind;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setLocal) => AlertDialog(
          title: Text('编辑素材「${a.name}」'),
          content: SizedBox(
            width: 420,
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              TextField(controller: nameCtl, decoration: const InputDecoration(labelText: '名字（改名）')),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: kind,
                decoration: const InputDecoration(labelText: '类型'),
                items: [for (final e in _kindOptions.entries) if (e.key.isNotEmpty) DropdownMenuItem(value: e.key, child: Text(e.value))],
                onChanged: (v) => setLocal(() => kind = v ?? 'other'),
              ),
              const SizedBox(height: 10),
              TextField(controller: noteCtl, minLines: 1, maxLines: 3, decoration: const InputDecoration(labelText: '用途备注（这张图用来干什么）')),
            ]),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('保存')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      if (widget.patcher != null) {
        await widget.patcher!(a.id, nameCtl.text.trim(), kind, noteCtl.text.trim());
      } else {
        await widget.api.patchAsset(a.id, name: nameCtl.text.trim(), kind: kind, note: noteCtl.text.trim());
      }
      if (mounted) _snack('已更新「${nameCtl.text.trim()}」');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('更新失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirmDelete(LibraryAsset a) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('从素材库删除'),
        content: Text(
          '确定把「${a.name}」从资产集删除吗？\n\n'
          '· **将直接删除，不可恢复**（不再归档、不保留备份）；\n'
          '· 已引用过这张素材的**任务不受影响**（那是副本），但素材库里将看不到它。',
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      if (widget.deleter != null) {
        await widget.deleter!(a.id);
      } else {
        await widget.api.deleteAsset(a.id);
      }
      if (mounted) _snack('已从素材库直接删除「${a.name}」（不可恢复）');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('删除失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _collect() async {
    final jobId = widget.jobId;
    if (jobId == null) return;
    setState(() => _busy = true);
    try {
      final res = widget.collector != null ? await widget.collector!() : await widget.api.collectJobAssets(jobId);
      final added = (res['added'] as List?)?.length ?? 0;
      final skipped = (res['skipped'] as List?)?.length ?? 0;
      if (mounted) _snack(res['note']?.toString() ?? '已收纳：新增 $added、跳过 $skipped');
    } on ApiException catch (e) {
      if (mounted) _snack('收纳失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // 只收用户点名的这一张（不是整批）；重复收纳/不在可收纳范围都会照实说。
  Future<void> _collectOne(AssetItem a) async {
    final jobId = widget.jobId;
    if (jobId == null || a.file.isEmpty) return;
    setState(() => _busy = true);
    try {
      final res = await widget.api.collectJobAssets(jobId, files: [a.file]);
      final added = (res['added'] as List?)?.length ?? 0;
      final skipped = (res['skipped'] as List?) ?? const [];
      final reason = skipped.isEmpty ? '' : '：${(skipped.first as Map)['reason'] ?? ''}';
      if (mounted) _snack(added > 0 ? '已收进素材库「${a.name}」' : '没有新增$reason');
    } on ApiException catch (e) {
      if (mounted) _snack('收纳失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _download(String url, String name) async {
    try {
      final saved = await saveUrlToFile(url: url, suggestedName: name);
      if (mounted) _snack(saved == null ? '已取消' : '已保存到：$saved');
    } catch (e) {
      if (mounted) _snack('下载失败：$e');
    }
  }

  // 试听音频参考（唯一实现：audio_preview 的 showAudioPreview）。
  void _previewAudio(LibraryAsset a) {
    showAudioPreview(context, url: widget.api.assetFileUrl(a.id), title: a.name.isEmpty ? a.filename : a.name);
  }

  // —— 大图查看（点缩略图 → 唯一的 image_lightbox 组件；列表内可左右切换）——
  List<LightboxImage> _libraryLightbox(List<LibraryAsset> items) => [
        for (final a in items)
          LightboxImage(
            url: widget.api.assetFileUrl(a.id),
            name: a.name.isEmpty ? a.filename : a.name,
            fileName: a.filename.isEmpty ? a.name : a.filename,
            width: a.width,
            height: a.height,
            bytes: a.bytes,
            type: a.kindLabel.isEmpty ? a.kind : a.kindLabel,
            usage: a.note,
            downloadUrl: widget.api.assetFileUrl(a.id, download: true),
          ),
      ];

  void _openLibraryLightbox(List<LibraryAsset> ready, LibraryAsset a) {
    showImageLightbox(context, images: _libraryLightbox(ready), initialIndex: ready.indexOf(a));
  }

  List<LightboxImage> _jobLightbox(List<AssetItem> items) => [
        for (final a in items)
          LightboxImage(
            url: widget.api.mediaUrl(a.jobId, a.file, bytes: a.bytes),
            name: a.name,
            fileName: a.file.split('/').last,
            bytes: a.bytes,
            type: a.typeLabel.isEmpty ? a.type : a.typeLabel,
            usage: a.usage,
          ),
      ];

  void _openJobLightbox(List<AssetItem> ready, AssetItem a) {
    showImageLightbox(context, images: _jobLightbox(ready), initialIndex: ready.indexOf(a));
  }

  void _snack(String message) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 960,
        height: 720,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
            child: Row(children: [
              const Text('资产集', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 14),
              ToggleButtons(
                isSelected: widget.jobId != null
                    ? [!_jobMode && !_charMode, _charMode, _jobMode]
                    : [!_charMode, _charMode],
                onPressed: _busy
                    ? null
                    : (i) {
                        final showJob = widget.jobId != null;
                        final nextJob = showJob && i == 2;
                        final nextChar = !nextJob && i == 1;
                        if (nextJob == _jobMode && nextChar == _charMode) return;
                        setState(() {
                          _jobMode = nextJob;
                          _charMode = nextChar;
                        });
                        _load();
                      },
                children: [
                  const Padding(padding: EdgeInsets.symmetric(horizontal: 10), child: Text('资产集', style: TextStyle(fontSize: 12))),
                  const Padding(padding: EdgeInsets.symmetric(horizontal: 10), child: Text('角色资产表', style: TextStyle(fontSize: 12))),
                  if (widget.jobId != null)
                    const Padding(padding: EdgeInsets.symmetric(horizontal: 10), child: Text('任务参考图', style: TextStyle(fontSize: 12))),
                ],
              ),
              const SizedBox(width: 12),
              Expanded(child: Text(_subtitle(), style: TextStyle(fontSize: 11.5, color: scheme.outline), overflow: TextOverflow.ellipsis)),
              IconButton(icon: const Icon(Icons.refresh, size: 18), tooltip: '刷新', onPressed: _loading || _busy ? null : _load),
              IconButton(icon: const Icon(Icons.close, size: 20), tooltip: '关闭', onPressed: () => Navigator.pop(context)),
            ]),
          ),
          const Divider(height: 1),
          _toolbar(scheme),
          const Divider(height: 1),
          Expanded(child: _body(scheme)),
        ]),
      ),
    );
  }

  String _subtitle() {
    if (_charMode) return '角色资产表：跨任务复用的角色库（性别呈现/年龄段/身高/声线）；缺的字段由模型来问你，程序不替作者填';
    if (_jobMode) return '任务参考图：本任务 uploads/ + 各表引用的图（智能体产出）；**不是**资产集';
    final dir = _library?.dir ?? '';
    return dir.isEmpty ? '资产集＝全局素材库：跨任务、独立存在' : '资产集＝全局素材库（$dir）：跨任务、独立存在';
  }

  Widget _toolbar(ColorScheme scheme) {
    if (_charMode) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
        child: Row(children: [
          Expanded(child: Text('这是跨任务复用的角色库：把「性别呈现 / 年龄段 / 身高 / 声线」写一次、跨任务复用；缺的字段模型会来问你（程序不替作者填）。',
              style: TextStyle(fontSize: 11.5, color: scheme.outline))),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: _busy || _loading ? null : () => _editCharacter(null),
            icon: const Icon(Icons.person_add_alt_1_outlined, size: 16),
            label: const Text('新增角色', style: TextStyle(fontSize: 12)),
          ),
        ]),
      );
    }
    if (_jobMode) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
        child: Row(children: [
          Expanded(child: Text('这些是「任务参考图」（属于本任务）。总控让补图时：从资产库挑现成的点「从资产集加入」，'
              '或用「上传参考图」给本任务传新的（都下一轮生效）；'
              '要长期复用的角色/场景/道具/转场图：可点每张右侧「收进素材库」，或右上「收纳进素材库」整批收。',
              style: TextStyle(fontSize: 11.5, color: scheme.outline))),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: _busy ? null : _attachFromLibrary,
            icon: const Icon(Icons.collections_outlined, size: 16),
            label: const Text('从资产集加入', style: TextStyle(fontSize: 12)),
          ),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: _busy ? null : _uploadToJob,
            icon: const Icon(Icons.upload_file_outlined, size: 16),
            label: const Text('上传参考图', style: TextStyle(fontSize: 12)),
          ),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: _busy ? null : _collect,
            icon: const Icon(Icons.library_add_outlined, size: 16),
            label: const Text('收纳进素材库', style: TextStyle(fontSize: 12)),
          ),
        ]),
      );
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
      child: Row(children: [
        DropdownButton<String>(
          value: _kind,
          isDense: true,
          items: [
            for (final e in _kindOptions.entries)
              DropdownMenuItem(value: e.key, child: Text(e.value, style: const TextStyle(fontSize: 12))),
          ],
          onChanged: _loading ? null : (v) {
            setState(() => _kind = v ?? '');
            _load();
          },
        ),
        const SizedBox(width: 10),
        SizedBox(
          width: 200,
          child: TextField(
            controller: _search,
            decoration: const InputDecoration(isDense: true, hintText: '搜索名字/用途备注/文件名', prefixIcon: Icon(Icons.search, size: 16)),
            style: const TextStyle(fontSize: 12),
            onChanged: (v) => setState(() => _query = v.trim()),
          ),
        ),
        const Spacer(),
        DropdownButton<String>(
          value: _uploadKind,
          isDense: true,
          items: [
            for (final e in _kindOptions.entries)
              if (e.key.isNotEmpty) DropdownMenuItem(value: e.key, child: Text('上传为：${e.value}', style: const TextStyle(fontSize: 12))),
          ],
          onChanged: _busy ? null : (v) => setState(() => _uploadKind = v ?? 'other'),
        ),
        const SizedBox(width: 8),
        FilledButton.tonalIcon(
          onPressed: _busy ? null : _upload,
          icon: const Icon(Icons.upload_file_outlined, size: 16),
          label: const Text('上传素材', style: TextStyle(fontSize: 12)),
        ),
      ]),
    );
  }

  Widget _body(ColorScheme scheme) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return EmptyNotice('读不到资产集', detail: _error, icon: Icons.cloud_off, color: scheme.error);
    }
    if (_charMode) return _charsBody(scheme);
    return _jobMode ? _jobBody(scheme) : _libraryBody(scheme);
  }

  // —— 角色资产表（跨任务复用的角色库 v2/data/_assets/characters.json）——
  Widget _charsBody(ColorScheme scheme) {
    final res = _chars;
    if (res == null || res.characters.isEmpty) {
      return EmptyNotice(
        '角色资产表还是空的',
        detail: '这是跨任务复用的角色库：把「性别呈现 / 年龄段 / 身高 / 声线」写一次，跨任务复用；缺的字段会由模型来问你。点右上「新增角色」开始。',
        icon: Icons.person_outline,
        color: scheme.outline,
      );
    }
    return ListView.separated(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
      itemCount: res.characters.length,
      separatorBuilder: (_, _) => const SizedBox(height: 6),
      itemBuilder: (context, i) {
        final c = res.characters[i];
        final miss = c.missing.map((f) => CharacterEntry.fieldLabels[f] ?? f).join('、');
        return Card(
          margin: EdgeInsets.zero,
          child: ListTile(
            dense: true,
            leading: c.imageAssetId.isEmpty
                ? null
                : ClipRRect(
                    borderRadius: BorderRadius.circular(6),
                    child: Image.network(
                      widget.api.assetFileUrl(c.imageAssetId),
                      width: 48,
                      height: 64,
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) => const SizedBox(width: 48, height: 64, child: Icon(Icons.broken_image_outlined, size: 18)),
                    ),
                  ),
            title: Row(children: [
              Text(c.name, style: const TextStyle(fontWeight: FontWeight.w600)),
              if (c.voiceOnly)
                const Padding(padding: EdgeInsets.only(left: 6), child: Text('（无实体·只闻其声）', style: TextStyle(fontSize: 11, color: Colors.grey))),
              if (c.aliases.isNotEmpty)
                Expanded(child: Padding(padding: const EdgeInsets.only(left: 6), child: Text('别名：${c.aliases.join('、')}', style: const TextStyle(fontSize: 11, color: Colors.grey), overflow: TextOverflow.ellipsis))),
            ]),
            subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('性别呈现：${c.gender.isEmpty ? '（空）' : c.gender}｜年龄段：${c.age.isEmpty ? '（空）' : c.age}｜身高：${c.height.isEmpty ? '（空）' : c.height}',
                  style: const TextStyle(fontSize: 11.5)),
              Text('声线：${c.voice.isEmpty ? '（空）' : c.voice}', style: const TextStyle(fontSize: 11.5)),
              if (miss.isNotEmpty)
                Text('缺：$miss —— 模型会来问你，不自己补', style: TextStyle(fontSize: 11, color: scheme.error)),
            ]),
            trailing: Row(mainAxisSize: MainAxisSize.min, children: [
              IconButton(icon: const Icon(Icons.edit_outlined, size: 18), tooltip: '编辑', onPressed: _busy ? null : () => _editCharacter(c)),
              IconButton(icon: const Icon(Icons.delete_outline, size: 18), tooltip: '删除', onPressed: _busy ? null : () => _confirmDeleteCharacter(c)),
            ]),
          ),
        );
      },
    );
  }

  // 新增/编辑一条（**用户直接改表就生效**，不用再走问答）。
  Future<void> _editCharacter(CharacterEntry? c) async {
    final nameCtl = TextEditingController(text: c?.name ?? '');
    final aliasCtl = TextEditingController(text: (c?.aliases ?? const []).join('、'));
    final genderCtl = TextEditingController(text: c?.gender ?? '');
    final ageCtl = TextEditingController(text: c?.age ?? '');
    final heightCtl = TextEditingController(text: c?.height ?? '');
    final voiceCtl = TextEditingController(text: c?.voice ?? '');
    final noteCtl = TextEditingController(text: c?.note ?? '');
    var voiceOnly = c?.voiceOnly ?? false;
    var imageAssetId = c?.imageAssetId ?? '';
    // 可选参考图：从资产集的图片里挑（音频不列）。读不到就只保留"无"。
    LibraryResult? lib;
    try {
      lib = await widget.api.libraryAssets(limit: 400);
    } catch (_) { /* 读不到就不列，不影响编辑其他字段 */ }
    final images = (lib?.items ?? const <LibraryAsset>[]).where((a) => a.kind != 'audio').toList();
    if (!mounted) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setLocal) => AlertDialog(
          title: Text(c == null ? '新增角色' : '编辑角色「${c.name}」'),
          content: SizedBox(
            width: 460,
            child: SingleChildScrollView(
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                TextField(controller: nameCtl, decoration: const InputDecoration(labelText: '名字（主名，必填）')),
                const SizedBox(height: 8),
                TextField(controller: aliasCtl, decoration: const InputDecoration(labelText: '别名（用「、」分隔；早期叫法也算，如 小女孩、老头）')),
                const SizedBox(height: 8),
                TextField(controller: genderCtl, decoration: const InputDecoration(labelText: '性别呈现（如 女 / 男）')),
                const SizedBox(height: 8),
                TextField(controller: ageCtl, decoration: const InputDecoration(labelText: '年龄段（如 20 出头 / 十三四岁）')),
                const SizedBox(height: 8),
                TextField(controller: heightCtl, decoration: const InputDecoration(labelText: '身高（如 约168cm）')),
                const SizedBox(height: 8),
                TextField(controller: voiceCtl, minLines: 1, maxLines: 3, decoration: const InputDecoration(labelText: '声线（要含性别呈现 + 年龄段 + 音色/语速/句尾）')),
                const SizedBox(height: 4),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  value: voiceOnly,
                  title: const Text('无实体形象（只闻其声：脑内声音/通讯/广播等）', style: TextStyle(fontSize: 12)),
                  onChanged: (v) => setLocal(() => voiceOnly = v),
                ),
                const SizedBox(height: 8),
                InputDecorator(
                  decoration: const InputDecoration(labelText: '参考图（从资产集选，可空）', isDense: true),
                  child: DropdownButton<String>(
                    isExpanded: true,
                    value: imageAssetId,
                    underline: const SizedBox.shrink(),
                    items: [
                      const DropdownMenuItem(value: '', child: Text('（无）')),
                      for (final a in images)
                        DropdownMenuItem(value: a.id, child: Text('${a.name}（${a.kindLabel}）', overflow: TextOverflow.ellipsis)),
                    ],
                    onChanged: (v) => setLocal(() => imageAssetId = v ?? ''),
                  ),
                ),
                if (imageAssetId.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: Image.network(
                        widget.api.assetFileUrl(imageAssetId),
                        height: 140,
                        fit: BoxFit.contain,
                        errorBuilder: (_, _, _) => const Text('图片读不到', style: TextStyle(fontSize: 11)),
                      ),
                    ),
                  ),
                TextField(controller: noteCtl, decoration: const InputDecoration(labelText: '备注（可选）')),
              ]),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('保存')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    final name = nameCtl.text.trim();
    if (name.isEmpty) {
      _snack('名字不能为空');
      return;
    }
    final aliases = aliasCtl.text.split(RegExp(r'[、,，]')).map((s) => s.trim()).where((s) => s.isNotEmpty).toList();
    final payload = <String, dynamic>{
      'name': name,
      'aliases': aliases,
      'gender': genderCtl.text.trim(),
      'age': ageCtl.text.trim(),
      'height': heightCtl.text.trim(),
      'voice': voiceCtl.text.trim(),
      'voiceOnly': voiceOnly,
      'imageAssetId': imageAssetId,
      'note': noteCtl.text.trim(),
    };
    setState(() => _busy = true);
    try {
      if (c == null) {
        await widget.api.createCharacter(payload);
      } else {
        await widget.api.patchCharacter(c.id, payload);
      }
      if (mounted) _snack(c == null ? '已新增「$name」' : '已更新「$name」');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('保存失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirmDeleteCharacter(CharacterEntry c) async {
    final scheme = Theme.of(context).colorScheme;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('从角色资产表删除'),
        content: Text('确定删除「${c.name}」吗？\n\n直接删、不归档、不可恢复。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), style: FilledButton.styleFrom(backgroundColor: scheme.error), child: const Text('删除')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      await widget.api.deleteCharacter(c.id);
      if (mounted) _snack('已删除「${c.name}」');
      await _load();
    } on ApiException catch (e) {
      if (mounted) _snack('删除失败：${e.message}');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _jobBody(ColorScheme scheme) {
    final res = _job;
    final items = res?.items ?? const <AssetItem>[];
    final refs = res?.libraryRefs ?? const <Map<String, dynamic>>[];
    final missing = res?.libraryRefsMissing ?? const <String>[];
    if (items.isEmpty) {
      return const EmptyNotice('这个任务还没有参考图', detail: '智能体产出的定妆图/场景图/道具图/转场图，以及新建时从资产集选中的素材，都会显示在这里。'
          '总控让你补人物图/场景图时，点右上「上传参考图」直接补进本任务。');
    }
    // 能看图（有文件且就绪）的条目＝大图查看的左右切换列表。
    final ready = items.where((a) => a.file.isNotEmpty && a.ready).toList();
    return ListView(padding: const EdgeInsets.fromLTRB(12, 8, 12, 12), children: [
      if (refs.isNotEmpty) _refsBanner(scheme, refs, missing),
      for (final a in items) _jobTile(scheme, a, ready),
    ]);
  }

  Widget _refsBanner(ColorScheme scheme, List<Map<String, dynamic>> refs, List<String> missing) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(color: scheme.secondaryContainer.withValues(alpha: 0.4), borderRadius: BorderRadius.circular(6)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('本任务引用了 ${refs.length} 张资产集素材（已复制进任务 uploads/）', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
        const SizedBox(height: 3),
        for (final r in refs)
          Text('· ${r['name'] ?? ''}（${r['kindLabel'] ?? r['kind'] ?? ''}）→ ${r['file'] ?? ''}', style: TextStyle(fontSize: 11, color: scheme.outline)),
        if (missing.isNotEmpty) Text('找不到的素材 id：${missing.join('、')}', style: TextStyle(fontSize: 11, color: scheme.error)),
      ]),
    );
  }

  Widget _jobTile(ColorScheme scheme, AssetItem a, List<AssetItem> ready) {
    final hasFile = a.file.isNotEmpty && a.ready;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(color: scheme.surfaceContainerHighest.withValues(alpha: 0.35), borderRadius: BorderRadius.circular(6)),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        GestureDetector(
          onTap: hasFile ? () => _openJobLightbox(ready, a) : null,
          child: ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: SizedBox(
            width: 88,
            height: 88,
            child: hasFile
                ? NetworkImageBox(widget.api.mediaUrl(a.jobId, a.file, bytes: a.bytes))
                : Container(
                    color: scheme.surfaceContainerHighest, alignment: Alignment.center,
                    padding: const EdgeInsets.all(4),
                    // 没有图（该条目还没出图）≠ 加载失败：前者照实说"还没有参考图"，后者交给 NetworkImageBox 显示"加载失败 + URL + 原因"。
                    child: Text(a.file.isEmpty ? '该条目还没有参考图' : '文件缺失', textAlign: TextAlign.center, style: TextStyle(fontSize: 10, color: scheme.outline)),
                  ),
          ),
        ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              _chip(scheme, a.typeLabel.isEmpty ? a.type : a.typeLabel),
              const SizedBox(width: 6),
              _chip(scheme, a.isUser ? '用户提供' : '智能体生成', highlight: a.isUser),
              const SizedBox(width: 8),
              Expanded(child: Text(a.name, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
            ]),
            if (a.owner.isNotEmpty) Text('归属：${a.owner}', style: TextStyle(fontSize: 11, color: scheme.outline)),
            Text('用途：${a.usage.isEmpty ? '（未标注）' : a.usage}', style: TextStyle(fontSize: 11, color: scheme.outline), maxLines: 2, overflow: TextOverflow.ellipsis),
            Text('文件：${a.file.isEmpty ? '（无）' : a.file}　${_bytes(a.bytes)}', style: TextStyle(fontSize: 11, color: scheme.outline), overflow: TextOverflow.ellipsis),
            Text(a.referencedBy.isEmpty ? '被哪些段引用：暂无引用记录' : '被哪些段引用：第 ${a.referencedBy.join('、')} 段',
                style: TextStyle(fontSize: 11, color: a.referencedBy.isEmpty ? scheme.outline : scheme.primary), overflow: TextOverflow.ellipsis),
            if (a.note.isNotEmpty) Text(a.note, style: TextStyle(fontSize: 11, color: scheme.tertiary)),
          ]),
        ),
        const SizedBox(width: 8),
        Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          if (hasFile)
            OutlinedButton.icon(
              onPressed: () => _download(widget.api.mediaUrl(a.jobId, a.file), a.file.split('/').last),
              icon: const Icon(Icons.download_outlined, size: 16),
              label: const Text('下载', style: TextStyle(fontSize: 12)),
            ),
          // 只收这一张（挑着收，不是整批收）。
          if (hasFile && _collectableTypes.contains(a.type))
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: OutlinedButton.icon(
                onPressed: _busy ? null : () => _collectOne(a),
                icon: const Icon(Icons.library_add_outlined, size: 16),
                label: const Text('收进素材库', style: TextStyle(fontSize: 12)),
              ),
            ),
        ]),
      ]),
    );
  }

  Widget _libraryBody(ColorScheme scheme) {
    final all = _library?.items ?? const <LibraryAsset>[];
    final q = _query.toLowerCase();
    final items = q.isEmpty
        ? all
        : all.where((a) => a.name.toLowerCase().contains(q) || a.note.toLowerCase().contains(q) || a.filename.toLowerCase().contains(q)).toList();
    if (all.isEmpty) {
      return const EmptyNotice(
        '还没有素材，点上传添加',
        detail: '素材库跨任务、独立存在；新建任务时可从这里一次性多选参考图（选中的素材会复制进该任务的 uploads/）。'
            '这里也能放「音频参考」（类型选音频：wav/mp3/flac/m4a/aac/ogg/opus），供任务集与新建任务引用。',
        icon: Icons.collections_outlined,
      );
    }
    if (items.isEmpty) {
      return EmptyNotice('没有匹配的素材', detail: '换个关键字或类型试试。', icon: Icons.search_off);
    }
    // 网格缩略图（每张卡片＝缩略图 + 名字/类型/用途备注/尺寸/时间/引用 + 下载/编辑/删除）。
    // 音频参考没有图 → 不进「大图查看」列表（音频走卡片上的「试听」）。
    final ready = items.where((a) => a.ready && !a.isAudio).toList();
    return GridView.builder(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
      gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: 280, mainAxisExtent: 340, mainAxisSpacing: 10, crossAxisSpacing: 10),
      itemCount: items.length,
      itemBuilder: (context, i) => _libraryCard(scheme, items[i], ready),
    );
  }

  Widget _libraryCard(ColorScheme scheme, LibraryAsset a, List<LibraryAsset> ready) {
    final used = a.usedBy.isEmpty ? '暂无引用记录' : '被任务引用：${a.usedBy.join('、')}';
    final added = formatStamp(a.createdAt); // 单一格式化实现（同天 HH:mm / 跨天 MM-DD HH:mm）
    return Card(
      clipBehavior: Clip.antiAlias,
      margin: EdgeInsets.zero,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        // 音频参考没有缩略图：显示一个音频占位（试听在下面的操作行）。
        if (a.isAudio)
          Container(
            height: 150,
            color: scheme.secondaryContainer.withValues(alpha: 0.35),
            alignment: Alignment.center,
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              Icon(Icons.graphic_eq, size: 36, color: a.ready ? scheme.primary : scheme.outline),
              const SizedBox(height: 6),
              Text(a.ready ? '音频参考' : '文件缺失', style: TextStyle(fontSize: 10.5, color: scheme.outline)),
            ]),
          )
        else
          GestureDetector(
          onTap: a.ready ? () => _openLibraryLightbox(ready, a) : null,
          child: SizedBox(
          height: 150,
          child: a.ready
              ? NetworkImageBox(widget.api.assetFileUrl(a.id))
              : Container(
                  color: scheme.surfaceContainerHighest, alignment: Alignment.center,
                  child: Text('原图缺失', style: TextStyle(fontSize: 10, color: scheme.outline)),
                ),
        ),
        ),
        Expanded(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(8, 6, 4, 6),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                _chip(scheme, a.kindLabel.isEmpty ? a.kind : a.kindLabel),
                const SizedBox(width: 6),
                Expanded(child: Text(a.name, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis)),
              ]),
              Text(a.isAudio ? '音频文件（无尺寸）' : (a.width > 0 && a.height > 0 ? '${a.width}×${a.height}' : '尺寸未知'), style: TextStyle(fontSize: 10.5, color: scheme.outline)),
              Text('用途备注：${a.note.isEmpty ? '（未标注）' : a.note}', style: TextStyle(fontSize: 10.5, color: scheme.outline), maxLines: 2, overflow: TextOverflow.ellipsis),
              Text('加入：${added.isEmpty ? '未知' : added}　${_bytes(a.bytes)}', style: TextStyle(fontSize: 10.5, color: scheme.outline), overflow: TextOverflow.ellipsis),
              Text(used, style: TextStyle(fontSize: 10.5, color: a.usedBy.isEmpty ? scheme.outline : scheme.primary), maxLines: 1, overflow: TextOverflow.ellipsis),
              const Spacer(),
              Row(children: [
                if (a.ready && a.isAudio) _actIcon(Icons.play_circle_outline, '试听', () => _previewAudio(a)),
                if (a.ready) _actIcon(Icons.download_outlined, '下载', () => _download(widget.api.assetFileUrl(a.id, download: true), a.name.isEmpty ? a.filename : a.name)),
                const Spacer(),
                _actIcon(Icons.edit_outlined, '编辑', _busy ? null : () => _edit(a)),
                _actIcon(Icons.delete_outline, '删除', _busy ? null : () => _confirmDelete(a)),
              ]),
            ]),
          ),
        ),
      ]),
    );
  }

  Widget _actIcon(IconData icon, String tooltip, VoidCallback? onPressed) {
    return IconButton(
      icon: Icon(icon, size: 17),
      tooltip: tooltip,
      visualDensity: VisualDensity.compact,
      padding: EdgeInsets.zero,
      constraints: const BoxConstraints(minWidth: 30, minHeight: 30),
      onPressed: onPressed,
    );
  }

  Widget _chip(ColorScheme scheme, String text, {bool highlight = false}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(
        color: highlight ? scheme.primary : scheme.primaryContainer,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(text, style: TextStyle(fontSize: 10, color: highlight ? scheme.onPrimary : scheme.onPrimaryContainer)),
    );
  }

  String _bytes(int b) {
    if (b <= 0) return '大小未知';
    if (b < 1024) return '$b 字节';
    if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
    return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
  }
}
