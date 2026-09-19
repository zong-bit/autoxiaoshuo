import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

import '../core/state.dart';
import '../core/tokens.dart';
import 'common.dart';

/// 参考图库：按 kind 分 Tab（全部/角色/场景/位置图/其他），支持上传/删除。
class ReferencePanel extends StatefulWidget {
  const ReferencePanel({
    super.key,
    required this.state,
    required this.onError,
    required this.onNotice,
  });
  final AppState state;
  final void Function(String) onError;
  final void Function(String) onNotice;

  @override
  State<ReferencePanel> createState() => _ReferencePanelState();
}

class _ReferencePanelState extends State<ReferencePanel> {
  String _tab = 'all';

  // 资产集（整套图库快照）：保存/切换/更新/删除
  List<dynamic> _assetSets = [];
  String _selectedSet = '';
  bool _savingSet = false;
  final TextEditingController _newSetName = TextEditingController();
  String _setMsg = '';
  String _setBusy = '';

  // 缺失资产区（第一期）：进入面板/任务变化时拉清单，单条生成
  List<dynamic> _missing = [];
  bool _missingLoading = false;
  final Set<String> _generating = {}; // "kind:name" 生成中
  String _lastMissingJobId = '';

  // 图片说明扫描（用户 2026-09-19 定稿）：把图库的图"看"一遍写说明，供选用与对齐。
  // 扫描不在任何任务里（图库没有事件流），所以进度靠轮询 describeStatus 拿；失败原因也在面板上显形。
  Map<String, dynamic>? _describeStatus;
  bool _describeBusy = false;
  Timer? _describePoll;
  final Set<String> _redescribing = {}; // 正在「重新扫描」的单张图 id
  final Set<String> _describeOpen = {}; // 卡片上展开了说明的图 id（默认折叠）

  @override
  void initState() {
    super.initState();
    widget.state.api.listAssetSets().then((p) {
      if (mounted) setState(() => _assetSets = ((p as Map)['sets'] as List?) ?? []);
    }).catchError((_) {});
    widget.state.addListener(_onStateChanged);
    _loadMissing();
    // 拉一次扫描状态：上传后立即后台扫的进度/结果就是从这里看到的（不必等用户去点"扫一遍"）
    _refreshDescribeStatus();
  }

  @override
  void dispose() {
    widget.state.removeListener(_onStateChanged);
    _describePoll?.cancel();
    _newSetName.dispose();
    super.dispose();
  }

  void _onStateChanged() {
    if (!mounted) return;
    // 任务切换时重新拉清单；任务运行中图片数变化（生成完成）时也刷新
    if ((widget.state.jobId ?? '') != _lastMissingJobId) {
      _loadMissing();
      return;
    }
    final running = _generating.isNotEmpty;
    if (running && (widget.state.job?['images'] as List?)?.length != _imageCountAtStart) {
      _loadMissing();
    }
  }

  int _imageCountAtStart = -1;

  Future<void> _loadMissing() async {
    final id = widget.state.jobId;
    _lastMissingJobId = id ?? '';
    if (id == null) {
      if (mounted) setState(() => _missing = []);
      return;
    }
    setState(() {
      _missingLoading = true;
    });
    try {
      final payload = await widget.state.api.missingAssets(id) as Map;
      if (mounted) {
        setState(() {
          _missing = (payload['missing'] as List?) ?? [];
          _missingLoading = false;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _missingLoading = false);
    }
  }

  Future<void> _generateOne(Map<dynamic, dynamic> item) async {
    final id = widget.state.jobId;
    if (id == null) return;
    final name = item['name'].toString();
    final kind = item['kind'].toString();
    final key = '$kind:$name';
    if (_generating.contains(key)) return;
    setState(() {
      _generating.add(key);
      _imageCountAtStart = (widget.state.job?['images'] as List?)?.length ?? -1;
    });
    try {
      await widget.state.api.generateAsset(id, {'name': name, 'kind': kind});
      widget.onNotice('「$name」开始生成，完成后自动刷新');
      _startPolling();
    } catch (e) {
      setState(() => _generating.remove(key));
      widget.onError('生成失败：$e');
    }
  }

  // 生成是后端异步的：轮询任务图片数，新增即视为完成并刷新清单
  void _startPolling() {
    Future.doWhile(() async {
      await Future.delayed(const Duration(seconds: 4));
      if (!mounted || _generating.isEmpty) return false;
      await widget.state.refreshJob();
      final now = (widget.state.job?['images'] as List?)?.length ?? -1;
      if (now > _imageCountAtStart) {
        await widget.state.refreshImages();
        await _loadMissing();
        if (mounted) setState(() => _generating.clear());
        return false;
      }
      return true;
    });
  }

  Future<bool> _confirm(String text) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('资产集'),
        content: Text(text),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('确定')),
        ],
      ),
    );
    return ok == true;
  }

  Future<void> _saveSet() async {
    final name = _newSetName.text.trim();
    if (name.isEmpty || _setBusy.isNotEmpty) return;
    setState(() => _setBusy = 'save');
    try {
      final payload = await widget.state.api.saveAssetSet(name);
      setState(() {
        _assetSets = ((payload as Map)['sets'] as List?) ?? _assetSets;
        _selectedSet = name;
        _savingSet = false;
        _setMsg = '已保存资产集「$name」';
      });
      _newSetName.clear();
    } catch (e) {
      setState(() => _setMsg = '保存失败：$e');
    }
    if (mounted) setState(() => _setBusy = '');
  }

  Future<void> _updateSet() async {
    if (_selectedSet.isEmpty || _setBusy.isNotEmpty) return;
    if (!await _confirm('用当前图库更新资产集「$_selectedSet」？该集旧快照将被覆盖。')) return;
    setState(() => _setBusy = 'update');
    try {
      final payload = await widget.state.api.saveAssetSet(_selectedSet);
      setState(() {
        _assetSets = ((payload as Map)['sets'] as List?) ?? _assetSets;
        _setMsg = '已更新资产集「$_selectedSet」';
      });
    } catch (e) {
      setState(() => _setMsg = '更新失败：$e');
    }
    if (mounted) setState(() => _setBusy = '');
  }

  Future<void> _applySet() async {
    if (_selectedSet.isEmpty || _setBusy.isNotEmpty) return;
    if (!await _confirm('切换到资产集「$_selectedSet」？当前图库会被覆盖（没存进资产集的改动将丢失）。')) return;
    setState(() => _setBusy = 'apply');
    try {
      final payload = await widget.state.api.applyAssetSet(_selectedSet) as Map;
      await widget.state.refreshImages();
      setState(() => _setMsg = '已切换到「${(payload['applied'] as Map?)?['name'] ?? _selectedSet}」');
    } catch (e) {
      setState(() => _setMsg = '切换失败：$e');
    }
    if (mounted) setState(() => _setBusy = '');
  }

  Future<void> _removeSet() async {
    if (_selectedSet.isEmpty || _setBusy.isNotEmpty) return;
    if (!await _confirm('删除资产集「$_selectedSet」？只删快照，不影响当前图库。')) return;
    setState(() => _setBusy = 'delete');
    try {
      final payload = await widget.state.api.deleteAssetSet(_selectedSet);
      setState(() {
        _assetSets = ((payload as Map)['sets'] as List?) ?? _assetSets;
        _selectedSet = '';
        _setMsg = '资产集已删除';
      });
    } catch (e) {
      setState(() => _setMsg = '删除失败：$e');
    }
    if (mounted) setState(() => _setBusy = '');
  }

  bool _match(String kind) {
    switch (_tab) {
      case 'character':
        return kind == 'character';
      case 'scene':
        return kind == 'scene';
      case 'position':
        return kind == 'position' || kind == 'blocking';
      case 'sceneMap':
        return kind == 'sceneMap';
      case 'other':
        return !['character', 'scene', 'position', 'blocking', 'sceneMap'].contains(kind);
      default:
        return true;
    }
  }

  Future<void> _upload() async {
    // 先问类别再选文件（用户 2026-09-19 定稿）：类别必选、**默认不预选**——入库 kind 默认落 "other"
    // 正是"明明上传了场景图、程序到处判成没有场景图"的根因（matchSceneImage 只认 kind === "scene"），
    // 给个默认值用户就永远想不起来改，所以未选时提交按钮直接禁用。
    final choice = await _askUploadKind();
    if (choice == null) return;
    final kind = choice.$1;
    final typedLabel = choice.$2;
    final result = await FilePicker.platform.pickFiles(allowMultiple: true, type: FileType.image);
    if (result == null) return;
    var uploaded = 0;
    for (final f in result.files) {
      if (f.path == null) continue;
      try {
        await widget.state.api.uploadImage(
          File(f.path!),
          // 名称可留空：留空就沿用文件名（后端也会兜底，不会崩）
          typedLabel.isNotEmpty ? typedLabel : f.name.split('.').first,
          kind,
        );
        uploaded += 1;
      } catch (e) {
        widget.onError('上传失败：$e');
      }
    }
    // 沿用既有刷新方式
    await widget.state.refreshImages();
    if (uploaded > 0) widget.onNotice('已上传 $uploaded 张参考图（类别：${_kindLabel(kind)}）');
    // 上传成功后服务端会**立即后台扫这一张**写说明（不阻塞上传）：这里拉一次状态，
    // 正在扫就开轮询，进度与结果（含失败原因）都在面板顶部的说明扫描条上显形。
    await _refreshDescribeStatus();
  }

  /// 上传前的类别选择对话框：未选类别时提交按钮禁用，并给一句明确提示。
  /// 返回 (kind, label)；label 为空串＝用文件名。
  Future<(String, String)?> _askUploadKind() async {
    String? kind;
    final labelController = TextEditingController();
    final picked = await showDialog<(String, String)>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialog) => AlertDialog(
          title: const Text('上传参考图'),
          content: SizedBox(
            width: 420,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('图片类别（必选）', style: Txt.tiny.copyWith(color: Tokens.of(ctx).muted)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final k in _uploadKinds)
                      InkWell(
                        onTap: () => setDialog(() => kind = k.$1),
                        borderRadius: BorderRadius.circular(999),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                          decoration: BoxDecoration(
                            color: kind == k.$1 ? Tokens.of(ctx).tealSoft : Colors.transparent,
                            border: Border.all(
                                color: kind == k.$1 ? Tokens.of(ctx).teal : Tokens.of(ctx).line),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(k.$2,
                              style: Txt.tiny.copyWith(
                                  color: kind == k.$1
                                      ? Tokens.of(ctx).tealDark
                                      : Tokens.of(ctx).muted,
                                  fontWeight: FontWeight.w600)),
                        ),
                      ),
                  ],
                ),
                if (kind == null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text('请先选择图片类别：类别决定程序能不能在流水线里找到这张图',
                        style: Txt.tiny.copyWith(color: Tokens.of(ctx).amber, fontWeight: FontWeight.w600)),
                  ),
                const SizedBox(height: 14),
                TextField(
                  controller: labelController,
                  decoration: const InputDecoration(
                    labelText: '名称',
                    hintText: '可留空——留空就用文件名',
                  ),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
            TextButton(
              onPressed: kind == null ? null : () => Navigator.pop(ctx, (kind!, labelController.text.trim())),
              child: const Text('选图并上传'),
            ),
          ],
        ),
      ),
    );
    labelController.dispose();
    return picked;
  }

  /// 类别的中文名（提示语与上传回执用同一份，不另写一套）
  static String _kindLabel(String kind) {
    for (final k in [..._uploadKinds, ..._kinds]) {
      if (k.$1 == kind) return k.$2;
    }
    return kind;
  }

  /// 上传入口只给这四类（与后端 store.js 的 UPLOAD_IMAGE_KINDS 一一对应）：
  /// 地图/位置图/站位标注等只由程序产出，不接受上传（后端会 400 拒绝）。
  static const _uploadKinds = [
    ('scene', '场景图'),
    ('character', '角色参考图'),
    ('prop', '道具参考图'),
    ('other', '其他'),
  ];

  static const _kinds = [
    ('character', '角色'),
    ('scene', '场景'),
    ('prop', '道具'),
    ('position', '位置图'),
    // 场景地图（P1 末尾生成）：方块标出每个场景的位置与人物移动路线，用来核对"场景连不连得上"
    ('sceneMap', '地图'),
    ('blocking', '站位标注'),
    ('other', '其他'),
  ];

  Future<void> _editAsset(Map<String, dynamic> image) async {
    final s = widget.state;
    final controller = TextEditingController(text: image['label']?.toString() ?? '');
    String kind = image['kind']?.toString() ?? 'other';
    final isAsset = ['character', 'scene', 'prop'].contains(kind);
    final promptUsed = image['promptUsed']?.toString() ?? '';
    final promptOverride = image['promptOverride']?.toString() ?? '';
    final promptController = TextEditingController(text: promptOverride.isNotEmpty ? promptOverride : promptUsed);
    bool customPrompt = promptOverride.isNotEmpty;
    bool saving = false;
    final changed = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialog) => AlertDialog(
          title: const Text('编辑资产'),
          content: SizedBox(
            width: 420,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  TextField(
                    controller: controller,
                    autofocus: true,
                    decoration: const InputDecoration(labelText: '名称'),
                  ),
                  const SizedBox(height: 12),
                  Text('类型', style: Txt.tiny.copyWith(color: Tokens.of(ctx).muted)),
                  const SizedBox(height: 4),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      for (final k in _kinds)
                        InkWell(
                          onTap: () => setDialog(() => kind = k.$1),
                          borderRadius: BorderRadius.circular(999),
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                            decoration: BoxDecoration(
                              color: kind == k.$1 ? Tokens.of(ctx).tealSoft : Colors.transparent,
                              border: Border.all(
                                  color: kind == k.$1 ? Tokens.of(ctx).teal : Tokens.of(ctx).line),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(k.$2,
                                style: Txt.tiny.copyWith(
                                    color: kind == k.$1 ? Tokens.of(ctx).tealDark : Tokens.of(ctx).muted,
                                    fontWeight: FontWeight.w600)),
                          ),
                        ),
                    ],
                  ),
                  if (isAsset) ...[
                    const SizedBox(height: 14),
                    Row(
                      children: [
                        Expanded(
                          child: Text('生成提示词', style: Txt.tiny.copyWith(color: Tokens.of(ctx).muted)),
                        ),
                        if (customPrompt)
                          TextButton(
                            onPressed: () => setDialog(() {
                              customPrompt = false;
                              promptController.text = promptUsed;
                            }),
                            child: const Text('恢复默认'),
                          ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    TextField(
                      controller: promptController,
                      maxLines: 6,
                      decoration: InputDecoration(
                        hintText: promptUsed.isEmpty ? '（该图没有提示词快照）' : '留空＝用系统自动拼装',
                        border: const OutlineInputBorder(),
                      ),
                      onChanged: (value) {
                        if (!customPrompt && value.trim().isNotEmpty && value.trim() != promptUsed.trim()) {
                          setDialog(() => customPrompt = true);
                        }
                      },
                    ),
                    if (customPrompt)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text('已自定义：下次生成该资产时用这段提示词',
                            style: Txt.tiny.copyWith(color: Tokens.of(ctx).amber)),
                      ),
                  ],
                ],
              ),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
            TextButton(
              onPressed: saving ? null : () async {
                final label = controller.text.trim();
                if (label.isEmpty) return;
                setDialog(() => saving = true);
                final body = <String, dynamic>{'label': label, 'kind': kind};
                if (isAsset) {
                  final text = promptController.text.trim();
                  // 与快照相同＝未自定义＝清空 override（恢复默认）
                  body['promptOverride'] = (customPrompt && text.isNotEmpty && text != promptUsed.trim()) ? text : '';
                }
                try {
                  await s.api.updateImage(image['id'].toString(), body);
                  if (ctx.mounted) Navigator.pop(ctx, true);
                } catch (e) {
                  setDialog(() => saving = false);
                  widget.onError('保存失败：$e');
                }
              },
              child: Text(saving ? '保存中…' : '保存'),
            ),
          ],
        ),
      ),
    );
    controller.dispose();
    promptController.dispose();
    if (changed == true) {
      await s.refreshImages();
      await s.refreshJob();
      widget.onNotice('资产已更新');
    }
  }

  Future<void> _delete(dynamic image) async {
    final id = image['id'];
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除参考图'),
        content: Text('确定删除「${image['label'] ?? id}」吗？引用它的分段会失去该图。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('删除')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await widget.state.api.deleteImage(id.toString());
      await widget.state.refreshImages();
    } catch (e) {
      // 已确认的图被后端锁定拒绝，错误必须让用户看到（不可静默失败）
      widget.onError('删除失败：$e');
    }
  }

  /// 人工确认（锁定）：只代表「这张图是权威的、别改别删」，
  /// 不代表它必须被用到某个场景里——所以这里不碰任何参考图清单。
  Future<void> _confirmImage(dynamic image) async {
    final id = image['id'].toString();
    final label = image['label'] ?? id;
    try {
      await widget.state.api.confirmImage(id);
      // 沿用面板既有刷新方式：重拉图库列表，卡片状态随之更新
      await widget.state.refreshImages();
      widget.onNotice('已人工确认「$label」并锁定：如需再改或删除，请先取消确认');
    } catch (e) {
      widget.onError('确认失败：$e');
    }
  }

  /// 取消人工确认：解除锁定后，编辑/删除入口重新可用
  Future<void> _unconfirmImage(dynamic image) async {
    final id = image['id'].toString();
    final label = image['label'] ?? id;
    try {
      await widget.state.api.unconfirmImage(id);
      await widget.state.refreshImages();
      widget.onNotice('已取消确认「$label」，可以再编辑或删除了');
    } catch (e) {
      widget.onError('取消确认失败：$e');
    }
  }

  /// 拉一次扫描状态：扫描进行中才开轮询（空闲时零请求）。
  /// 上传后立即后台扫的结果也在这里现形——用户不必回面板点"扫一遍"才看得到说明。
  Future<void> _refreshDescribeStatus() async {
    try {
      final status = await widget.state.api.describeStatus() as Map<String, dynamic>;
      if (!mounted) return;
      setState(() {
        _describeStatus = status;
        _describeBusy = status['scanning'] == true;
      });
      if (status['scanning'] == true) _startDescribePoll();
    } catch (_) {
      // 状态拉不到不影响图库正常使用：不弹错、只是没有进度显示
    }
  }

  /// 「扫一遍」/「重扫全部」：后台跑，前端只负责起任务 + 轮询进度
  Future<void> _scanDescribe({bool force = false}) async {
    if (_describeBusy) return;
    setState(() => _describeBusy = true);
    try {
      final payload = await widget.state.api.scanImageDescribe(force: force) as Map;
      final total = payload['total'] ?? 0;
      widget.onNotice(
        force
            ? '开始重扫全部图片（共 $total 张）：逐张看图写说明，3 并发'
            : '开始扫描图片说明（共 $total 张）：已有说明且图没变的会自动跳过',
      );
      _startDescribePoll();
    } catch (e) {
      if (mounted) setState(() => _describeBusy = false);
      widget.onError('扫描启动失败：$e');
    }
  }

  void _startDescribePoll() {
    _describePoll?.cancel();
    _describePoll = Timer.periodic(const Duration(seconds: 2), (timer) async {
      if (!mounted) {
        timer.cancel();
        return;
      }
      Map<String, dynamic>? status;
      try {
        status = await widget.state.api.describeStatus() as Map<String, dynamic>;
      } catch (_) {
        return; // 一次拉不到就等下一拍，不要因为抖动停掉进度显示
      }
      if (!mounted) {
        timer.cancel();
        return;
      }
      setState(() {
        _describeStatus = status;
        _describeBusy = status!['scanning'] == true;
      });
      if (status['scanning'] == true) return;
      timer.cancel();
      _describePoll = null;
      await widget.state.refreshImages();
      if (!mounted) return;
      final described = status['described'] ?? 0;
      final failed = status['failed'] ?? 0;
      widget.onNotice(failed == 0
          ? '图片说明扫描完成：新生成 $described 条说明'
          : '图片说明扫描完成：新生成 $described 条，$failed 张失败（原因见面板顶部的说明扫描条）');
    });
  }

  /// 单张「重新扫描」：显式动作＝强制重扫（后端据此放行"已人工确认（锁定）"的图）
  Future<void> _rescanOne(Map<String, dynamic> image) async {
    final id = image['id'].toString();
    final label = image['label'] ?? id;
    if (_redescribing.contains(id)) return;
    setState(() => _redescribing.add(id));
    try {
      await widget.state.api.redescribeImage(id);
      await widget.state.refreshImages();
      widget.onNotice('「$label」的图片说明已重新扫描');
    } catch (e) {
      // 失败必须让用户看到原因（不静默）：模型没启用视觉、图文件读不到、已确认锁定这类都会被拒
      widget.onError('「$label」重新扫描失败：$e');
    } finally {
      if (mounted) setState(() => _redescribing.remove(id));
    }
  }

  /// 说明的展示行：按图片类别取对应字段（与后端 describe 的字段分组同一口径）。
  /// 返回 (字段名, 内容) 列表——summary 在最前，tags 在最后。
  static List<(String, String)> _describeLines(Map describe) {
    final kind = describe['kind']?.toString() ?? 'other';
    final List<(String, String)> fields = switch (kind) {
      'character' => const [
          ('wardrobe', '穿着'),
          ('hair', '发型'),
          ('body', '身体/义体'),
          ('carried', '身上携带'),
          ('condition', '状态'),
          ('view', '视角'),
          ('background', '背景'),
        ],
      'scene' => const [
          ('space', '空间'),
          ('lighting', '光线'),
          ('palette', '色调'),
          ('materials', '材质'),
          ('scale', '尺度'),
        ],
      'prop' => const [
          ('appearance', '外观'),
          ('material', '材质'),
          ('state', '状态'),
        ],
      _ => const [],
    };
    final lines = <(String, String)>[];
    final summary = describe['summary']?.toString().trim() ?? '';
    if (summary.isNotEmpty) lines.add(('一句话', summary));
    for (final field in fields) {
      final value = describe[field.$1]?.toString().trim() ?? '';
      if (value.isNotEmpty) lines.add((field.$2, value));
    }
    final tags = (describe['tags'] as List?)?.map((e) => e.toString()).where((e) => e.isNotEmpty).toList() ?? const [];
    if (tags.isNotEmpty) lines.add(('关键词', tags.join('、')));
    return lines;
  }

  /// 卡片上的小按钮（图标＋文字，圆角小胶囊，与卡片已有的编辑/删除小按钮同款）
  Widget _cardPill({
    required IconData icon,
    required String label,
    required VoidCallback onTap,
    required String tooltip,
    required Color background,
  }) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(5),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
          decoration: BoxDecoration(
            color: background,
            borderRadius: BorderRadius.circular(5),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 13, color: Colors.white),
              const SizedBox(width: 3),
              Text(label, style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w600)),
            ],
          ),
        ),
      ),
    );
  }

  /// 卡片右上角的纯图标按钮（编辑/删除）；已确认锁定后置灰并给出悬停说明
  Widget _cardIconButton({
    required IconData icon,
    required VoidCallback? onTap,
    required String tooltip,
  }) {
    final disabled = onTap == null;
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(5),
        child: Container(
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: Colors.black.withValues(alpha: disabled ? 0.28 : 0.5),
            borderRadius: BorderRadius.circular(5),
          ),
          child: Icon(icon, size: 14, color: disabled ? Colors.white38 : Colors.white),
        ),
      ),
    );
  }

  /// 未分类的上传图：用户上传（source=upload）且类别为空/other。
  /// 与后端 store.js 的入库默认值与 sceneImages.js 的 isUnclassifiedUpload 同一口径：
  /// 这类图程序不参与场景/角色/道具匹配（等于白上传），必须在图库里显形并催用户补类别。
  static bool _isUnclassifiedUpload(Map image) {
    final kind = (image['kind'] as String? ?? '').trim();
    return (image['source'] as String? ?? '') == 'upload' && (kind.isEmpty || kind == 'other');
  }

  static List<Map<String, dynamic>> _unclassifiedUploads(List<dynamic> images) => images
      .whereType<Map>()
      .where(_isUnclassifiedUpload)
      .map((image) => image.cast<String, dynamic>())
      .toList();

  /// 图片说明扫描条（用户 2026-09-19 定稿）：面板顶部的「扫一遍」入口 + 进度 + 失败原因。
  /// 为什么常驻且与「未分类」提示条同一区域：把图库"看一遍"只有这一个入口，而上传后自动扫的
  /// 进度与失败也只在面板上显形；两条各占一行，互不遮挡。
  Widget _describeBar(Tokens t) {
    final status = _describeStatus;
    final scanning = _describeBusy && status?['scanning'] != false;
    final total = (status?['total'] as num?)?.toInt() ?? 0;
    final done = (status?['done'] as num?)?.toInt() ?? 0;
    final failed = (status?['failed'] as num?)?.toInt() ?? 0;
    final described = (status?['described'] as num?)?.toInt() ?? 0;
    final skipped = (status?['skipped'] as num?)?.toInt() ?? 0;
    final current = status?['current']?.toString() ?? '';
    // 失败原因必须在面板上看得见（用户定稿：失败要能看到原因），不能只报"有几张失败"
    final notices = (status?['notices'] as List?)?.map((e) => e.toString()).toList() ?? const <String>[];
    String body(String line) {
      final index = line.indexOf('｜');
      return index >= 0 ? line.substring(index + 1) : line;
    }

    final failures = notices
        .map(body)
        .where((line) => line.contains('失败') || line.contains('没能落库') || line.contains('异常'))
        .toList();
    return Container(
      margin: const EdgeInsets.fromLTRB(10, 6, 10, 0),
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border.all(color: t.line),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.image_search_outlined, size: 13, color: t.muted),
              const SizedBox(width: 4),
              Text('图片说明', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w700)),
              const SizedBox(width: 8),
              _describeBtn(t, '扫一遍', scanning ? null : () => _scanDescribe()),
              const SizedBox(width: 4),
              _describeBtn(t, '重扫全部', scanning ? null : () => _scanDescribe(force: true)),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  scanning
                      ? '识别中 $done/$total${current.isNotEmpty ? ' · 当前：$current' : ''}'
                      : total > 0
                          ? '上次：新生成 $described 条，跳过 $skipped 张，失败 $failed 张'
                          : '为每张图写一份内容说明（穿着/携带道具/状态/空间光线），下游据此选用与对齐',
                  style: Txt.tiny.copyWith(color: scanning ? t.tealDark : t.muted),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          if (scanning) ...[
            const SizedBox(height: 4),
            ClipRRect(
              borderRadius: BorderRadius.circular(3),
              child: LinearProgressIndicator(
                value: total > 0 ? done / total : null,
                minHeight: 4,
                backgroundColor: t.surface3,
                valueColor: AlwaysStoppedAnimation<Color>(t.teal),
              ),
            ),
          ],
          if (!scanning && failures.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                '失败：${failures.take(2).join('；')}${failures.length > 2 ? ' 等' : ''}',
                style: Txt.tiny.copyWith(color: t.red),
              ),
            ),
        ],
      ),
    );
  }

  /// 说明扫描条上的小按钮（与缺失资产区的"生成"按钮同款）
  Widget _describeBtn(Tokens t, String label, VoidCallback? onTap) {
    final enabled = onTap != null;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(6),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: enabled ? t.teal : t.surface3,
          borderRadius: BorderRadius.circular(6),
        ),
        child: Text(label,
            style: Txt.tiny.copyWith(color: enabled ? Colors.white : t.muted, fontWeight: FontWeight.w600)),
      ),
    );
  }

  /// 未分类提示条：数量 + 前几张图名，直接告诉用户"类别不对程序就找不到它们"
  Widget _unclassifiedBar(Tokens t, List<Map<String, dynamic>> unclassified) {
    final names = unclassified.take(3).map((image) => '「${image['label'] ?? '未命名'}」').join('、');
    final rest = unclassified.length > 3 ? ' 等' : '';
    return Container(
      margin: const EdgeInsets.fromLTRB(10, 6, 10, 0),
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
      decoration: BoxDecoration(
        color: t.amberSoft,
        border: Border.all(color: t.amber),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        '有 ${unclassified.length} 张上传图还没分类（$names$rest）：类别不对程序就找不到它们——点卡片上的「未分类」即可补上',
        style: Txt.tiny.copyWith(color: t.amber, fontWeight: FontWeight.w700),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.state;
    final t = Tokens.of(context);
    final images = (s.images.where((i) => _match((i as Map)['kind'] as String? ?? 'other'))).toList();
    final unclassified = _unclassifiedUploads(s.images);
    return PanelShell(
      title: '参考图库',
      icon: Icons.photo_library_outlined,
      actions: [
        if (s.isOperator)
          MiniButton(label: '上传', icon: Icons.add_photo_alternate_outlined, onTap: _upload),
      ],
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 10, 4),
            child: Row(
              children: [
                for (final tab in const [('all', '全部'), ('character', '角色'), ('scene', '场景'), ('position', '位置图'), ('other', '其他')])
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: InkWell(
                      onTap: () => setState(() => _tab = tab.$1),
                      borderRadius: BorderRadius.circular(999),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                        decoration: BoxDecoration(
                          color: _tab == tab.$1 ? t.tealSoft : Colors.transparent,
                          border: Border.all(color: _tab == tab.$1 ? t.teal : t.line),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(tab.$2,
                            style: Txt.tiny.copyWith(
                                color: _tab == tab.$1 ? t.tealDark : t.muted, fontWeight: FontWeight.w600)),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          // 图片说明扫描条与未分类提示条同在面板顶部（各自一行，互不遮挡）：
          // 说明条是"把图库看一遍"的入口与进度；未分类提示条是"这类图程序一张都不会用"的警示。
          if (s.isOperator) _describeBar(t),
          if (unclassified.isNotEmpty) _unclassifiedBar(t, unclassified),
          if (s.isOperator) _assetSetBar(t),
          if (widget.state.jobId != null) _missingAssetsSection(t),
          Expanded(
            child: images.isEmpty
                ? Center(child: Text('该分类暂无图片', style: Txt.small.copyWith(color: t.muted)))
                : GridView.builder(
                    padding: const EdgeInsets.all(10),
                    gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                      maxCrossAxisExtent: 220,
                      childAspectRatio: 16 / 9,
                      crossAxisSpacing: 8,
                      mainAxisSpacing: 8,
                    ),
                    itemCount: images.length,
                    itemBuilder: (context, i) {
                      final image = images[i] as Map<String, dynamic>;
                      final imageId = image['id'].toString();
                      // 人工确认（锁定）状态：字段可能不存在＝未确认
                      final confirmed = image['confirmed'] == true;
                      // 未分类的上传图（kind 缺失/other）：程序按 kind 认图，这张图等于白上传
                      final unclassifiedImage = _isUnclassifiedUpload(image);
                      // 看图说明（P-1 扫描/上传时生成）：默认折叠，点卡片上的「说明」展开看客观事实
                      final describe = image['describe'] is Map ? image['describe'] as Map : null;
                      final describeLines = describe == null ? const <(String, String)>[] : _describeLines(describe);
                      final describeOpen = _describeOpen.contains(imageId);
                      final url = s.api.mediaUrl(image['url'] as String? ?? '');
                      return Stack(
                        fit: StackFit.expand,
                        children: [
                          GestureDetector(
                            onTap: () => showImageLightbox(context,
                                url: url, title: image['label'] as String? ?? '未命名'),
                            child: ClipRRect(
                              borderRadius: BorderRadius.circular(8),
                              child: Image.network(
                                url,
                                fit: BoxFit.cover,
                                errorBuilder: (_, _, _) => Container(
                                    color: t.surface3,
                                    child: Icon(Icons.broken_image_outlined, color: t.muted)),
                              ),
                            ),
                          ),
                          Positioned(
                            left: 0,
                            right: 0,
                            bottom: 0,
                            child: Container(
                              padding: const EdgeInsets.fromLTRB(6, 3, 6, 3),
                              decoration: BoxDecoration(
                                color: Colors.black.withValues(alpha: 0.55),
                                borderRadius: const BorderRadius.vertical(bottom: Radius.circular(8)),
                              ),
                              child: Row(
                                children: [
                                  // 「人工」标记（source=upload）：人自己上传/自己合成的图。
                                  // 程序对这类图的处置与 AI 生成图完全不同——不修改、不重做、不判合格
                                  // （位置图/开场帧尤其如此，见服务端 isHumanSuppliedImage），标出来才好一眼分辨。
                                  if ((image['source'] as String? ?? '') == 'upload') ...[
                                    Container(
                                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                                      decoration: BoxDecoration(
                                        color: t.teal,
                                        borderRadius: BorderRadius.circular(3),
                                      ),
                                      child: Text('人工',
                                          style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
                                    ),
                                    const SizedBox(width: 4),
                                  ],
                                  // 「未分类」徽章（配色沿用既有徽章体系，取告警色 amber）：kind 还是 other 的
                                  // 上传图，程序按 kind 认图 → 它不参与场景/角色/道具匹配，等于白上传。
                                  // 徽章本身就是入口：点一下复用既有的编辑对话框改类别（不另造一套改法）。
                                  if (unclassifiedImage) ...[
                                    Tooltip(
                                      message: '未分类：程序按类别认图（场景/角色/道具），这张图现在不参与任何匹配——点这里补上类别',
                                      child: InkWell(
                                        onTap: (s.isOperator && !confirmed) ? () => _editAsset(image) : null,
                                        borderRadius: BorderRadius.circular(3),
                                        child: Container(
                                          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                                          decoration: BoxDecoration(
                                            color: t.amber,
                                            borderRadius: BorderRadius.circular(3),
                                          ),
                                          child: Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              const Icon(Icons.edit_outlined, size: 10, color: Colors.white),
                                              const SizedBox(width: 2),
                                              Text('未分类',
                                                  style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
                                            ],
                                          ),
                                        ),
                                      ),
                                    ),
                                    const SizedBox(width: 4),
                                  ],
                                  // 「已确认（锁定）」徽章：告诉用户这张图是权威图，别改别删
                                  if (confirmed) ...[
                                    Container(
                                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                                      decoration: BoxDecoration(
                                        color: t.teal,
                                        borderRadius: BorderRadius.circular(3),
                                      ),
                                      child: Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          const Icon(Icons.lock_outline, size: 10, color: Colors.white),
                                          const SizedBox(width: 2),
                                          Text('已确认（锁定）',
                                              style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
                                        ],
                                      ),
                                    ),
                                    const SizedBox(width: 4),
                                  ],
                                  Expanded(
                                    child: Text(
                                      image['label'] as String? ?? '未命名',
                                      style: Txt.tiny.copyWith(color: Colors.white),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  // 「说明」徽章（配色沿用既有徽章体系，取主题色）：点开/收起这张图的看图说明。
                                  // 默认折叠——卡片很小，说明只在用户真要核对穿着/道具时才展开。
                                  if (describeLines.isNotEmpty) ...[
                                    const SizedBox(width: 4),
                                    Tooltip(
                                      message: describeOpen
                                          ? '收起这张图的看图说明'
                                          : '这张图的看图说明（默认折叠）：点开看穿着、发型、携带道具、状态、视角等客观事实',
                                      child: InkWell(
                                        onTap: () => setState(() =>
                                            describeOpen ? _describeOpen.remove(imageId) : _describeOpen.add(imageId)),
                                        borderRadius: BorderRadius.circular(3),
                                        child: Container(
                                          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                                          decoration: BoxDecoration(
                                            color: t.teal,
                                            borderRadius: BorderRadius.circular(3),
                                          ),
                                          child: Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              Icon(describeOpen ? Icons.expand_less : Icons.expand_more,
                                                  size: 10, color: Colors.white),
                                              const SizedBox(width: 2),
                                              Text(describeOpen ? '收起' : '说明',
                                                  style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
                                            ],
                                          ),
                                        ),
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                          if (s.isOperator)
                            Positioned(
                              top: 4,
                              left: 4,
                              // 未确认＝「人工确认」（主题色实心）；已确认＝「取消确认」（半透明黑）
                              child: confirmed
                                  ? _cardPill(
                                      icon: Icons.lock_open_outlined,
                                      label: '取消确认',
                                      onTap: () => _unconfirmImage(image),
                                      tooltip: '取消人工确认，解除锁定后可再编辑或删除',
                                      background: Colors.black.withValues(alpha: 0.5),
                                    )
                                  : _cardPill(
                                      icon: Icons.verified_outlined,
                                      label: '人工确认',
                                      onTap: () => _confirmImage(image),
                                      tooltip: '确认这张图是权威图：确认后将锁定，不能改标签/类型/提示词，也不能删除',
                                      background: t.teal,
                                    ),
                            ),
                          if (s.isOperator)
                            Positioned(
                              top: 4,
                              right: 4,
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  // 「重新扫描」：显式动作＝强制重扫这一张（已确认锁定的图也允许，那是唯一被允许的覆盖途径）
                                  _cardIconButton(
                                    icon: Icons.refresh_outlined,
                                    onTap: _redescribing.contains(imageId) ? null : () => _rescanOne(image),
                                    tooltip: _redescribing.contains(imageId)
                                        ? '正在重新扫描这张图的说明…'
                                        : '重新扫描这张图的说明（看图写说明；已人工确认锁定的图也允许）',
                                  ),
                                  const SizedBox(width: 4),
                                  _cardIconButton(
                                    icon: Icons.edit_outlined,
                                    onTap: confirmed ? null : () => _editAsset(image),
                                    tooltip: confirmed ? '已锁定，需先取消确认' : '编辑名称/类型/提示词',
                                  ),
                                  const SizedBox(width: 4),
                                  _cardIconButton(
                                    icon: Icons.delete_outline,
                                    onTap: confirmed ? null : () => _delete(image),
                                    tooltip: confirmed ? '已锁定，需先取消确认' : '删除这张参考图',
                                  ),
                                ],
                              ),
                            ),
                          // 展开的看图说明（默认折叠）：盖在图上显示客观事实，点任意处收起。
                          // 放最后＝盖住图片与按钮，避免展开时误点到编辑/删除。
                          if (describeOpen && describeLines.isNotEmpty)
                            Positioned.fill(
                              child: GestureDetector(
                                onTap: () => setState(() => _describeOpen.remove(imageId)),
                                child: Container(
                                  color: Colors.black.withValues(alpha: 0.85),
                                  padding: const EdgeInsets.fromLTRB(8, 8, 8, 8),
                                  child: SingleChildScrollView(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        for (final line in describeLines)
                                          Padding(
                                            padding: const EdgeInsets.only(bottom: 4),
                                            child: RichText(
                                              text: TextSpan(children: [
                                                TextSpan(
                                                    text: '${line.$1}：',
                                                    style: Txt.tiny.copyWith(
                                                        color: t.teal, fontWeight: FontWeight.w700)),
                                                TextSpan(
                                                    text: line.$2,
                                                    style: Txt.tiny.copyWith(color: Colors.white)),
                                              ]),
                                            ),
                                          ),
                                        Text('点任意处收起',
                                            style: Txt.tiny.copyWith(color: Colors.white54)),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }

  /// 缺失资产区（第一期）：名称＋出场段数＋生成按钮；外貌已变提示重生成
  Widget _missingAssetsSection(Tokens t) {
    if (_missingLoading && _missing.isEmpty) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(10, 4, 10, 4),
        child: Row(children: [
          const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
          const SizedBox(width: 8),
          Text('正在检查缺失资产…', style: Txt.tiny.copyWith(color: t.muted)),
        ]),
      );
    }
    if (_missing.isEmpty) return const SizedBox.shrink();
    const kindLabel = {'character': '角色', 'scene': '场景', 'prop': '道具'};
    return Container(
      margin: const EdgeInsets.fromLTRB(10, 4, 10, 2),
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
      decoration: BoxDecoration(
        color: t.surface2,
        border: Border.all(color: t.line),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('缺失资产（${_missing.length}）——缺少参考图，点击生成补图',
              style: Txt.tiny.copyWith(color: t.amber, fontWeight: FontWeight.w700)),
          const SizedBox(height: 4),
          ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 140),
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: _missing.length,
              itemBuilder: (context, i) {
                final item = _missing[i] as Map;
                final name = item['name'].toString();
                final kind = item['kind'].toString();
                final key = '$kind:$name';
                final busy = _generating.contains(key);
                final segmentCount = item['segmentCount'];
                final stale = item['appearancesStale'] == true && kind == 'character';
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 2),
                  child: Row(
                    children: [
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                        decoration: BoxDecoration(
                          color: t.surface3,
                          borderRadius: BorderRadius.circular(4),
                        ),
                        child: Text(kindLabel[kind] ?? kind,
                            style: Txt.tiny.copyWith(color: t.muted)),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          stale ? '$name（外貌已变，旧图作废，需重生成）' : name,
                          style: Txt.tiny.copyWith(
                              color: stale ? t.amber : t.ink, fontWeight: FontWeight.w600),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (segmentCount is num && segmentCount > 1)
                        Text('出场 $segmentCount 段', style: Txt.tiny.copyWith(color: t.muted)),
                      const SizedBox(width: 6),
                      if (widget.state.isOperator)
                        InkWell(
                          onTap: busy ? null : () => _generateOne(Map<dynamic, dynamic>.from(item)),
                          borderRadius: BorderRadius.circular(6),
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                            decoration: BoxDecoration(
                              color: busy ? t.surface3 : t.teal,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: busy
                                ? const SizedBox(
                                    width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                                : Text('生成', style: Txt.tiny.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
                          ),
                        ),
                    ],
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  /// 资产集条：整套图库快照的 保存/切换/更新/删除（对应 React 版 asset-set-bar）
  Widget _assetSetBar(Tokens t) {
    Widget btn(String label, VoidCallback? onTap) {
      final enabled = onTap != null && _setBusy.isEmpty;
      return InkWell(
        onTap: enabled ? onTap : null,
        borderRadius: BorderRadius.circular(6),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          decoration: BoxDecoration(
            color: enabled ? t.teal : t.surface3,
            borderRadius: BorderRadius.circular(6),
          ),
          child: Text(label,
              style: Txt.tiny.copyWith(color: enabled ? Colors.white : t.muted, fontWeight: FontWeight.w600)),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 0, 10, 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.layers_outlined, size: 13, color: t.muted),
              const SizedBox(width: 4),
              Text('资产集', style: Txt.tiny.copyWith(color: t.muted, fontWeight: FontWeight.w700)),
              const SizedBox(width: 8),
              if (_savingSet)
                Expanded(
                  child: Row(
                    children: [
                      Expanded(
                        child: SizedBox(
                          height: 26,
                          child: TextField(
                            controller: _newSetName,
                            autofocus: true,
                            style: Txt.small.copyWith(color: t.ink),
                            decoration: const InputDecoration(
                              hintText: '新资产集名称',
                              isDense: true,
                              contentPadding: EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            ),
                            onSubmitted: (_) => _saveSet(),
                            onChanged: (_) => setState(() {}),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      btn('确认保存', _newSetName.text.trim().isEmpty ? null : _saveSet),
                      const SizedBox(width: 4),
                      btn('取消', () => setState(() => _savingSet = false)),
                    ],
                  ),
                )
              else
                Expanded(
                  child: Container(
                    height: 26,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    decoration: BoxDecoration(
                      color: t.surface2,
                      borderRadius: BorderRadius.circular(6),
                      border: Border.all(color: t.lineStrong),
                    ),
                    child: DropdownButtonHideUnderline(
                      child: DropdownButton<String>(
                        isExpanded: true,
                        value: _assetSets.any((set) => set['name'] == _selectedSet) ? _selectedSet : '',
                        dropdownColor: t.surface,
                        style: Txt.tiny.copyWith(color: t.ink),
                        items: [
                          const DropdownMenuItem(value: '', child: Text('— 选择资产集 —')),
                          for (final set in _assetSets)
                            DropdownMenuItem(
                              value: set['name'] as String,
                              child: Text(
                                '${set['name']}（${set['summary'] ?? ''}）',
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                        ],
                        onChanged: (v) => setState(() => _selectedSet = v ?? ''),
                      ),
                    ),
                  ),
                ),
            ],
          ),
          if (!_savingSet)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Wrap(
                spacing: 4,
                runSpacing: 4,
                children: [
                  btn(_setBusy == 'apply' ? '切换中…' : '切换', _selectedSet.isEmpty ? null : _applySet),
                  btn(_setBusy == 'update' ? '更新中…' : '更新集', _selectedSet.isEmpty ? null : _updateSet),
                  btn('存当前', () => setState(() => _savingSet = true)),
                  btn(_setBusy == 'delete' ? '删除中…' : '删除集', _selectedSet.isEmpty ? null : _removeSet),
                ],
              ),
            ),
          if (_setMsg.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(_setMsg, style: Txt.tiny.copyWith(color: t.tealDark)),
            ),
        ],
      ),
    );
  }
}
