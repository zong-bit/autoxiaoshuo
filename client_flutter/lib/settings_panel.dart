import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';

import 'core/api.dart';
import 'core/state.dart';
import 'core/tokens.dart';

const _durationPresets = [5, 8, 10, 12, 15];

const _aspectOptions = <(String, String)>[
  ('16:9 (Widescreen)', '16:9 横屏'),
  ('9:16 (Portrait Widescreen)', '9:16 竖屏'),
  ('4:3 (Standard)', '4:3 传统'),
  ('3:4 (Portrait Standard)', '3:4 竖构图'),
  ('1:1 (Square)', '1:1 方形'),
  ('3:2 (Photo)', '3:2 摄影'),
  ('2:3 (Portrait Photo)', '2:3 竖摄影'),
  ('21:9 (Ultrawide)', '21:9 超宽'),
];

const _draftMpOptions = <(double, String)>[
  (0.4, '0.4MP 最快'),
  (0.6, '0.6MP 清晰'),
];

const _finalMpOptions = <(double, String)>[
  (0.6, '0.6MP 快'),
  (0.9, '0.9MP 标准'),
  (1.2, '1.2MP 高清'),
];

const _positionModeOptions = <(String, String, String)>[
  ('draftFrame', 'H3 抽帧', '视频模型渲染定场草稿后抽帧（推荐）：人物站位最可靠'),
  ('compare', '双轨对比', '图片编辑与 H3 抽帧并行各出一版，视觉模型评审选优：耗时约两倍'),
  ('imageEdit', '图片编辑', '旧版图片编辑链（已弃用）：摆放位置偏差大'),
];

const _characterReanchorOptions = <(String, String, String)>[
  ('off', '关闭', '不干预：尾帧里的人物长相按上一段原样延续（多段续写可能逐段漂移）'),
  ('reanchor', '角色重锚定', '提示词强制：起始帧只当站位/动作依据，人物长相一律以角色参考图替换重画，不管是否漂移都按替换执行'),
  ('reanchor_whitemodel', '重锚定+结构骨架', '在重锚定基础上，进一步把起始帧当纯结构/姿态骨架，丢弃其色彩纹理，全部表面按角色图与场景图重绘'),
];

const _settingsTabs = <(String, String)>[
  ('core', '核心'),
  ('llm', '大模型'),
  ('compute', '算力节点'),
  ('strategy', '生成策略'),
  ('agent', '总控Agent'),
];

/// 运行设置弹窗：完整复刻 React 版 SettingsPanel（5 Tab + 配置档位 + 节点清单 + 音色库）。
class SettingsPanel extends StatefulWidget {
  const SettingsPanel({super.key, required this.state, required this.onClose});
  final AppState state;
  final VoidCallback onClose;

  @override
  State<SettingsPanel> createState() => _SettingsPanelState();
}

class _SettingsPanelState extends State<SettingsPanel> {
  late Map<String, dynamic> _draft;
  String _tab = 'core';

  // 配置档位
  List<dynamic> _profiles = [];
  bool _profileBusy = false;
  String _profileMsg = '';

  // 音色库
  List<dynamic> _audioAssets = [];
  final TextEditingController _newAudioLabel = TextEditingController();
  String _voiceError = '';
  bool _voiceBusy = false;
  Player? _audioPlayer;
  String? _playingAudioId;

  // 视频模板（极速验证候选）
  List<dynamic> _videoTemplates = [];

  bool _saving = false;

  // 后端连接（本机存储，改动即生效，不进 draft）
  late final TextEditingController _server =
      TextEditingController(text: widget.state.base == ServerConfig.defaultBase ? '' : widget.state.base);
  late final TextEditingController _adminKey = TextEditingController(text: widget.state.adminKey);

  AppState get s => widget.state;

  @override
  void initState() {
    super.initState();
    _draft = _clone(s.settings ?? {});
    s.api.listAudioAssets().then((p) {
      if (mounted) setState(() => _audioAssets = ((p as Map)['assets'] as List?) ?? []);
    }).catchError((_) {});
    s.api.listSettingsProfiles().then((p) {
      if (mounted) setState(() => _profiles = ((p as Map)['profiles'] as List?) ?? []);
    }).catchError((_) {});
    s.api.listVideoTemplates().then((p) {
      if (mounted) setState(() => _videoTemplates = ((p as Map)['templates'] as List?) ?? []);
    }).catchError((_) {});
  }

  static Map<String, dynamic> _clone(Map<String, dynamic> src) =>
      jsonDecode(jsonEncode(src)) as Map<String, dynamic>;

  Map<String, dynamic> _sec(String name) {
    final v = _draft[name];
    if (v is Map<String, dynamic>) return v;
    final created = <String, dynamic>{};
    _draft[name] = created;
    return created;
  }

  void _set(String section, String key, dynamic value) {
    setState(() => _sec(section)[key] = value);
  }

  void _setVision(String key, dynamic value) {
    setState(() {
      final llm = _sec('llm');
      final vision = llm['vision'];
      final v = vision is Map<String, dynamic> ? vision : <String, dynamic>{};
      v[key] = value;
      llm['vision'] = v;
    });
  }

  // 算力节点清单（带防御性清洗）：配置档位/历史数据里可能出现 null、非 Map、
  // 缺 id/type 的元素。之前直接 `as Map` / `as Map<String,dynamic>` 会在构建期抛异常，
  // 整个设置面板只剩白屏（用户报"点设为主就白屏"）。这里统一补全成干净结构。
  List<dynamic> get _computeNodes {
    final v = _draft['computeNodes'];
    if (v is! List) {
      final created = <Map<String, dynamic>>[];
      _draft['computeNodes'] = created;
      return created;
    }
    final cleaned = <Map<String, dynamic>>[];
    var changed = false;
    for (var i = 0; i < v.length; i++) {
      final raw = v[i];
      if (raw is! Map) {
        changed = true;
        continue;
      }
      final map = Map<String, dynamic>.from(raw);
      final id = map['id'];
      if (id is! String || id.isEmpty) {
        map['id'] = 'node_${i}_${DateTime.now().microsecondsSinceEpoch}';
        changed = true;
      }
      if (map['type'] != 'image' && map['type'] != 'video') {
        map['type'] = 'video';
        changed = true;
      }
      cleaned.add(map);
    }
    if (changed) _draft['computeNodes'] = cleaned;
    return changed ? cleaned : v;
  }

  void _updateComputeNode(int index, Map<String, dynamic> patch) {
    final nodes = _computeNodes;
    if (index < 0 || index >= nodes.length) return;
    setState(() {
      final list = List<dynamic>.from(nodes);
      list[index] = {...Map<String, dynamic>.from(list[index] as Map), ...patch};
      _draft['computeNodes'] = list;
    });
  }

  void _addComputeNode(String type) {
    setState(() {
      _draft['computeNodes'] = [
        ..._computeNodes,
        {
          'id': 'node_${DateTime.now().millisecondsSinceEpoch}',
          'name': '',
          'type': type,
          'baseUrl': '',
          'enabled': true,
          'primary': false,
          'kinds': <String>[],
        },
      ];
    });
  }

  void _removeComputeNode(int index) {
    final nodes = _computeNodes;
    if (index < 0 || index >= nodes.length) return;
    setState(() {
      final list = List<dynamic>.from(nodes)..removeAt(index);
      _draft['computeNodes'] = list;
    });
  }

  void _setComputePrimary(int index) {
    final nodes = _computeNodes;
    if (index < 0 || index >= nodes.length) return;
    final current = nodes[index];
    if (current is! Map) return;
    final type = current['type'];
    final id = current['id'];
    setState(() {
      _draft['computeNodes'] = nodes
          .map((n) => (n is Map && n['type'] == type)
              ? {...Map<String, dynamic>.from(n), 'primary': n['id'] == id}
              : n)
          .toList();
    });
  }

  void _toggleComputeKind(int index, String kind) {
    final nodes = _computeNodes;
    if (index < 0 || index >= nodes.length) return;
    final node = nodes[index];
    if (node is! Map) return;
    final kinds = ((node['kinds'] as List?) ?? [])
        .map((k) => k == 'roleSheet' ? 'character' : k.toString())
        .toList();
    _updateComputeNode(index, {
      'kinds': kinds.contains(kind) ? kinds.where((k) => k != kind).toList() : [...kinds, kind],
    });
  }

  // ---- 保存 ----
  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      final result = await s.api.saveSettings(_draft);
      if (result is Map<String, dynamic>) {
        s.settings = result;
        _draft = _clone(result);
      }
      s.duration = (_sec('generation')['defaultDuration'] as num?)?.toInt() ?? 10;
      s.inputMode = (_sec('app')['demoMode'] == true) ? 'demo' : 'comfy';
      s.emit();
      // 注意：SettingsPanel 是 Stack 浮层、不是路由，绝不能 Navigator.pop
      // （会把主界面唯一路由弹出 → 黑屏）。关闭走 onClose 回调。
      if (mounted) widget.onClose();
    } catch (e) {
      if (mounted) setState(() => _profileMsg = '保存失败：$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  // ---- 配置档位 ----
  Future<void> _saveProfile() async {
    final name = await _promptText(context, '保存当前设置为档位（同名覆盖）', '档位名称');
    if (name == null || name.trim().isEmpty) return;
    setState(() => _profileBusy = true);
    try {
      final payload = await s.api.saveSettingsProfile(name.trim());
      setState(() {
        _profiles = ((payload as Map)['profiles'] as List?) ?? _profiles;
        _profileMsg = '已保存档位「${name.trim()}」';
      });
    } catch (e) {
      setState(() => _profileMsg = '保存失败：$e');
    } finally {
      setState(() => _profileBusy = false);
    }
  }

  Future<void> _applyProfile(String name) async {
    if (name.isEmpty) return;
    final ok = await _confirm(context, '切换到档位「$name」？当前未保存的修改将丢失。');
    if (!ok) return;
    setState(() => _profileBusy = true);
    try {
      final payload = await s.api.applySettingsProfile(name);
      final applied = (payload as Map)['settings'];
      if (applied is Map<String, dynamic>) {
        setState(() {
          _draft = _clone(applied);
          _profileMsg = '已切换到档位「$name」';
        });
      }
    } catch (e) {
      setState(() => _profileMsg = '切换失败：$e');
    } finally {
      setState(() => _profileBusy = false);
    }
  }

  Future<void> _deleteProfile() async {
    if (_profiles.isEmpty) return;
    final name = await _pickFromList(context, '要删除哪个档位？',
        _profiles.map((p) => (p as Map)['name'].toString()).toList());
    if (name == null) return;
    setState(() => _profileBusy = true);
    try {
      final payload = await s.api.deleteSettingsProfile(name);
      setState(() {
        _profiles = ((payload as Map)['profiles'] as List?) ?? [];
        _profileMsg = '已删除档位「$name」';
      });
    } catch (e) {
      setState(() => _profileMsg = '删除失败：$e');
    } finally {
      setState(() => _profileBusy = false);
    }
  }

  // ---- 音色库 ----
  Future<void> _uploadAudio() async {
    final result = await FilePicker.platform.pickFiles(type: FileType.audio);
    if (result == null || result.files.isEmpty) return;
    final f = result.files.first;
    if (f.path == null) return;
    setState(() {
      _voiceBusy = true;
      _voiceError = '';
    });
    try {
      final asset = await s.api.uploadAudioAsset(File(f.path!), _newAudioLabel.text.trim());
      setState(() {
        _audioAssets = [..._audioAssets, asset];
        _newAudioLabel.clear();
      });
    } catch (e) {
      setState(() => _voiceError = '$e');
    } finally {
      setState(() => _voiceBusy = false);
    }
  }

  Future<void> _renameAudio(dynamic asset, String label) async {
    if (label.isEmpty || label == asset['label']) return;
    try {
      final updated = await s.api.renameAudioAsset(asset['id'].toString(), label);
      setState(() {
        _audioAssets = _audioAssets.map((a) => (a as Map)['id'] == asset['id'] ? updated : a).toList();
      });
    } catch (e) {
      setState(() => _voiceError = '$e');
    }
  }

  Future<void> _deleteAudio(dynamic asset) async {
    setState(() => _voiceBusy = true);
    try {
      await s.api.deleteAudioAsset(asset['id'].toString());
      setState(() => _audioAssets = _audioAssets.where((a) => (a as Map)['id'] != asset['id']).toList());
    } catch (e) {
      setState(() => _voiceError = '$e');
    } finally {
      setState(() => _voiceBusy = false);
    }
  }

  void _toggleAudioPlay(dynamic asset) {
    final id = asset['id'].toString();
    _audioPlayer ??= Player();
    if (_playingAudioId == id) {
      _audioPlayer!.stop();
      setState(() => _playingAudioId = null);
      return;
    }
    final url = s.api.mediaUrl((asset['url'] as String?) ?? '');
    if (url.isEmpty) return;
    _audioPlayer!.open(Media(url), play: true);
    setState(() => _playingAudioId = id);
  }

  @override
  void dispose() {
    _server.dispose();
    _adminKey.dispose();
    _newAudioLabel.dispose();
    _audioPlayer?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: Container(color: Colors.black.withValues(alpha: 0.35)),
          ),
        ),
        Center(
          child: Container(
            width: 640,
            height: MediaQuery.of(context).size.height * 0.86,
            constraints: const BoxConstraints(maxWidth: 720),
            decoration: BoxDecoration(
              color: t.surface,
              borderRadius: BorderRadius.circular(AppTokens.panelRadius),
              border: Border.all(color: t.line),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                // 头部
                Container(
                  height: 44,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  decoration: BoxDecoration(
                    color: t.surface2,
                    border: Border(bottom: BorderSide(color: t.line)),
                  ),
                  child: Row(
                    children: [
                      Icon(Icons.settings_outlined, size: 18, color: t.tealDark),
                      const SizedBox(width: 8),
                      Text('运行设置', style: Txt.panelTitle.copyWith(color: t.ink)),
                      const SizedBox(width: 10),
                      _ChipTagText(
                          text: (_sec('app')['demoMode'] == true) ? '演示' : '实跑', color: t.teal),
                      const Spacer(),
                      IconButton(
                          icon: const Icon(Icons.close, size: 16),
                          onPressed: widget.onClose,
                          color: t.muted),
                    ],
                  ),
                ),
                // Tab 栏
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
                  child: Row(
                    children: [
                      for (final tab in _settingsTabs)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: _TabChip(
                            label: tab.$2,
                            active: _tab == tab.$1,
                            onTap: () => setState(() => _tab = tab.$1),
                          ),
                        ),
                    ],
                  ),
                ),
                // 配置档位条
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
                  child: Row(
                    children: [
                      Text('配置档', style: Txt.small.copyWith(color: t.muted)),
                      const SizedBox(width: 8),
                      Expanded(
                        child: _ProfileDropdown(
                          profiles: _profiles,
                          busy: _profileBusy,
                          onApply: _applyProfile,
                        ),
                      ),
                      const SizedBox(width: 8),
                      _SmallButton(
                          label: _profileBusy ? '保存中…' : '存为档位',
                          icon: Icons.save_outlined,
                          disabled: _profileBusy,
                          onTap: _saveProfile),
                      const SizedBox(width: 6),
                      if (_profiles.isNotEmpty)
                        _SmallButton(
                            label: '删除档位',
                            icon: Icons.delete_outline,
                            disabled: _profileBusy,
                            onTap: _deleteProfile),
                    ],
                  ),
                ),
                if (_profileMsg.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 6, 16, 0),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Text(_profileMsg, style: Txt.tiny.copyWith(color: t.tealDark)),
                    ),
                  ),
                const SizedBox(height: 6),
                // 内容
                Expanded(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                    child: switch (_tab) {
                      'llm' => _buildLlmTab(t),
                      'compute' => _buildComputeTab(t),
                      'strategy' => _buildStrategyTab(t),
                      'agent' => _buildAgentTab(t),
                      _ => _buildCoreTab(t),
                    },
                  ),
                ),
                // 保存
                Container(
                  padding: const EdgeInsets.fromLTRB(16, 10, 16, 14),
                  decoration: BoxDecoration(border: Border(top: BorderSide(color: t.line))),
                  child: Row(
                    children: [
                      Expanded(
                        child: FilledButton.icon(
                          onPressed: _saving ? null : _save,
                          icon: _saving
                              ? const SizedBox(
                                  width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white70))
                              : const Icon(Icons.save_outlined, size: 16),
                          label: Text(_saving ? '保存中…' : '保存设置'),
                          style: FilledButton.styleFrom(
                              backgroundColor: t.teal, minimumSize: const Size.fromHeight(36)),
                        ),
                      ),
                      const SizedBox(width: 10),
                      OutlinedButton(onPressed: widget.onClose, child: const Text('关闭')),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  // ================= 核心 Tab =================
  Widget _buildCoreTab(Tokens t) {
    final gen = _sec('generation');
    final durationValue = ((gen['defaultDuration'] as num?)?.toInt() ?? 10).clamp(4, 15);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _SwitchRow(
          title: '演示模式',
          desc: '不调用 LLM 和 ComfyUI，用本地规则模拟全流程',
          value: _sec('app')['demoMode'] == true,
          onChanged: (v) => _set('app', 'demoMode', v),
        ),
        _SwitchRow(
          title: '深色主题',
          desc: '本机界面配色（保存在客户端，不写后端）',
          value: s.themeMode == ThemeMode.dark,
          onChanged: (v) => s.setThemeMode(v ? ThemeMode.dark : ThemeMode.light),
        ),
        _Group(
          icon: Icons.dns_outlined,
          legend: '后端连接（远程 / 本机）',
          children: [
            _Field(label: '服务器地址', hint: '本机留空=127.0.0.1:8787；远端填 http://IP:8787（自动补 http://）'),
            _TextInput(
              controller: _server,
              placeholder: '留空＝本机',
              onChanged: (v) => s.setServerBase(v),
            ),
            const SizedBox(height: 8),
            _Field(label: '管理密钥', hint: '填对＝操作模式（可建/删/跑任务）；留空或不匹配＝浏览模式（只能看与下载）'),
            _TextInput(
              controller: _adminKey,
              placeholder: 'X-Admin-Key',
              obscure: true,
              onChanged: (v) => s.setAdminKey(v),
            ),
          ],
        ),
        _Group(
          icon: Icons.timer_outlined,
          legend: '视频生成核心参数',
          children: [
            _SwitchRow(
              title: '精修二采',
              desc: '草稿 + 精修双采样（慢，画质最佳）；关闭时为草稿直出（快）',
              value: gen['quality'] == 'final',
              onChanged: (v) => _set('generation', 'quality', v ? 'final' : 'fast'),
            ),
            _SwitchRow(
              title: '高清放大',
              desc: '潜空间 3D 放大 1.5x（独立于二采）；二采开启时精修前放大，关闭时草稿放大直出',
              value: gen['upscale'] == true,
              onChanged: (v) => _set('generation', 'upscale', v),
            ),
            const SizedBox(height: 6),
            _OptionChips(
              title: '画面比例',
              icon: Icons.crop_16_9_outlined,
              options: _aspectOptions,
              value: gen['aspectRatio'] as String? ?? '16:9 (Widescreen)',
              onChanged: (v) => _set('generation', 'aspectRatio', v),
            ),
            const SizedBox(height: 10),
            _OptionChips(
              title: '位置图生成方式',
              icon: Icons.image_outlined,
              options: _positionModeOptions.map((o) => (o.$1, o.$2)).toList(),
              value: gen['positionMode'] as String? ?? 'draftFrame',
              onChanged: (v) => _set('generation', 'positionMode', v),
              hint: _positionModeOptions
                  .firstWhere((o) => o.$1 == (gen['positionMode'] as String? ?? 'draftFrame'),
                      orElse: () => _positionModeOptions.first)
                  .$3,
            ),
            const SizedBox(height: 10),
            _OptionChips(
              title: '草稿分辨率',
              icon: Icons.hd_outlined,
              options: _draftMpOptions.map((o) => (o.$1.toString(), o.$2)).toList(),
              value: ((gen['draftMegapixels'] as num?)?.toDouble() ?? 0.4).toString(),
              onChanged: (v) => _set('generation', 'draftMegapixels', double.parse(v)),
              hint: '融合模型草稿采样分辨率（文戏 0.5MP / 武戏 0.6MP 起步，潜空间 1.5x 放大）',
            ),
            const SizedBox(height: 10),
            _OptionChips(
              title: '精修分辨率',
              icon: Icons.high_quality_outlined,
              options: _finalMpOptions.map((o) => (o.$1.toString(), o.$2)).toList(),
              value: ((gen['finalMegapixels'] as num?)?.toDouble() ?? 0.9).toString(),
              onChanged: (v) => _set('generation', 'finalMegapixels', double.parse(v)),
              hint: '兼容保留；精修分辨率由潜空间 3D 放大 1.5x 控制',
            ),
            const SizedBox(height: 12),
            // 每段时长
            Row(
              children: [
                const Icon(Icons.schedule_outlined, size: 14),
                const SizedBox(width: 6),
                Text('每段视频时长', style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
                const Spacer(),
                Text('$durationValue 秒',
                    style: Txt.base.copyWith(color: t.tealDark, fontWeight: FontWeight.w700)),
              ],
            ),
            Text('LLM 按此时长分段并检测容量；正片约 ${((durationValue * 2.6).ceil()).clamp(2, 999)} 分钟/段',
                style: Txt.tiny.copyWith(color: t.muted)),
            Row(
              children: [
                for (final p in _durationPresets)
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: _OptionPill(
                        label: '$p 秒', active: durationValue == p, onTap: () => _set('generation', 'defaultDuration', p)),
                  ),
              ],
            ),
            Slider(
              min: 4,
              max: 15,
              divisions: 11,
              value: durationValue.toDouble(),
              activeColor: t.teal,
              label: '$durationValue',
              onChanged: (v) => _set('generation', 'defaultDuration', v.round()),
            ),
            const SizedBox(height: 4),
            // 角色音色库
            _AudioAssetsBlock(
              assets: _audioAssets,
              playingId: _playingAudioId,
              busy: _voiceBusy,
              error: _voiceError,
              labelController: _newAudioLabel,
              onUpload: _uploadAudio,
              onRename: _renameAudio,
              onDelete: _deleteAudio,
              onPlay: _toggleAudioPlay,
            ),
          ],
        ),
        _Group(
          icon: Icons.layers_outlined,
          legend: '位置关系与渲染流程',
          children: [
            _SwitchRow(
              title: '极速验证 + 正片',
              desc: '每段先用极速工作流渲染验证版，vLLM 校验通过后再按正式档位生成正片；校验不通过只重试极速验证，不浪费正式渲染。验证链与正式链独立',
              value: gen['fastValidate'] == true,
              onChanged: (v) => _set('generation', 'fastValidate', v),
            ),
            if (gen['fastValidate'] == true)
              Container(
                margin: const EdgeInsets.only(top: 6),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: t.surface2,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: t.line),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _Field(label: '验证模板'),
                    _Dropdown(
                      value: gen['validateTemplate'] as String? ?? '',
                      items: [
                        ('', '默认（正式模板＋极速参数）'),
                        ..._videoTemplates
                            .map((e) => e.toString())
                            .where((name) => name != 'minimax_h3_hybrid')
                            .map((name) => (name, name)),
                      ],
                      onChanged: (v) => _set('generation', 'validateTemplate', v),
                    ),
                    Text('验证模板需与正式模板同节点结构（基于 minimax_h3_hybrid.json 改参数/LoRA 的快模板），放入 server/templates/ 后重开本页生效',
                        style: Txt.tiny.copyWith(color: t.muted)),
                    const SizedBox(height: 8),
                    _Field(label: '验证节点'),
                    _Dropdown(
                      value: gen['validateWorker'] as String? ?? '',
                      items: [
                        ('', '跟随当前链节点（与正片同机）'),
                        ('主渲染节点', '主渲染节点'),
                        ...((((_draft['comfyui'] as Map?)?['nodes']) as List?) ?? [])
                            .where((n) => (n as Map)['baseUrl'] != null && n['enabled'] != false)
                            .map((n) {
                          final label = (n['name'] as String?)?.trim();
                          final v = (label != null && label.isNotEmpty) ? label : n['baseUrl'].toString();
                          return (v, v);
                        }),
                      ],
                      onChanged: (v) => _set('generation', 'validateWorker', v),
                    ),
                    Text('两台机器分工：验证渲染固定提交到「验证节点」，正片仍走场景链节点池；验证机空闲后会自动被池子选中跑新场景正片',
                        style: Txt.tiny.copyWith(color: t.muted)),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '验证步数'),
                              _NumInput(
                                  value: (gen['validateSteps'] as num?)?.toInt() ?? 2,
                                  min: 1,
                                  max: 30,
                                  onChanged: (v) => _set('generation', 'validateSteps', v)),
                            ],
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '验证分辨率（MP）'),
                              _NumInput(
                                  value: (gen['validateMegapixels'] as num?)?.toDouble() ?? 0.25,
                                  min: 0.25,
                                  max: 1.6,
                                  step: 0.05,
                                  onChanged: (v) => _set('generation', 'validateMegapixels', v)),
                            ],
                          ),
                        ),
                      ],
                    ),
                    Text('步数越低越快但动作可能不完整；分辨率越低越快但视觉校验（抽帧 960px）识别变弱，建议不低于 0.25',
                        style: Txt.tiny.copyWith(color: t.muted)),
                  ],
                ),
              ),
          ],
        ),
      ],
    );
  }

  // ================= 大模型 Tab =================
  Widget _buildLlmTab(Tokens t) {
    final llm = _sec('llm');
    final vision = (llm['vision'] as Map?) ?? const {};
    bool masked(dynamic v) => v == '••••••••';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _Group(
          icon: Icons.smart_toy_outlined,
          legend: '大模型',
          children: [
            _Field(label: 'Base URL'),
            _TextInputText(
                value: llm['baseUrl'] as String? ?? '',
                placeholder: 'https://api.openai.com/v1',
                onChanged: (v) => _set('llm', 'baseUrl', v)),
            const SizedBox(height: 8),
            _Field(label: '模型'),
            _TextInputText(
                value: llm['model'] as String? ?? '',
                placeholder: 'gpt-4.1-mini',
                onChanged: (v) => _set('llm', 'model', v)),
            const SizedBox(height: 8),
            _Field(label: '逻辑审查模型', hint: '提示词逻辑、尾帧校验、台词合理性等审查环节使用，可以填更强/更慢的模型'),
            _TextInputText(
                value: llm['logicModel'] as String? ?? '',
                placeholder: '留空则与主模型相同',
                onChanged: (v) => _set('llm', 'logicModel', v)),
            const SizedBox(height: 8),
            _Field(label: '逻辑审查备用模型', hint: '逻辑审查主模型失败（拒答/超时/JSON 错误）时自动切换；备用模型单并发串行'),
            _TextInputText(
                value: llm['logicBackupModel'] as String? ?? '',
                placeholder: '留空则主模型失败时不切换',
                onChanged: (v) => _set('llm', 'logicBackupModel', v)),
            const SizedBox(height: 8),
            _Field(label: 'API Key'),
            _TextInputText(
                value: masked(llm['apiKey']) ? '' : (llm['apiKey'] as String? ?? ''),
                placeholder: masked(llm['apiKey']) ? '已保存，输入新值可覆盖' : 'sk-…',
                obscure: true,
                onChanged: (v) => _set('llm', 'apiKey', v)),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(
                          label: 'API 格式',
                          hint: 'Anthropic 格式把「思考」与「正文」分成不同事件类型，自建服务端关思考时的字段错判 bug 就绕开了；OMLX 同时支持两种'),
                      _Dropdown(
                          value: (llm['apiFormat'] as String?)?.trim().isNotEmpty == true
                              ? (llm['apiFormat'] as String).trim()
                              : 'openai',
                          items: const [
                            ('openai', 'OpenAI 兼容（/chat/completions）'),
                            ('anthropic', 'Anthropic（/v1/messages）'),
                          ],
                          onChanged: (v) => _set('llm', 'apiFormat', v)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: 'Temperature'),
                      _NumInput(
                          value: (llm['temperature'] as num?)?.toDouble() ?? 0.7,
                          min: 0,
                          max: 1.5,
                          step: 0.1,
                          onChanged: (v) => _set('llm', 'temperature', v)),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: 'LLM 并发数', hint: '全局上限：同时最多几个 LLM 请求（本机推理服务器 4 也扛得住，取 3 保险）'),
                      _NumInput(
                          value: (llm['maxConcurrency'] as num?)?.toInt() ?? 3,
                          min: 1,
                          max: 10,
                          onChanged: (v) => _set('llm', 'maxConcurrency', v)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(
                          label: '思考预算（token，0=默认 20000）',
                          hint: '仅 Anthropic 格式生效。思考与正文共用 max_tokens，必须给上限，否则思考会把输出额度吃光、正文一个字都写不出来（会触发截断重试）；后端会自动压到不超过最大输出 Token 的一半'),
                      _NumInput(
                          value: (llm['thinkingBudgetTokens'] as num?)?.toInt() ?? 0,
                          min: 0,
                          max: 32768,
                          step: 256,
                          onChanged: (v) => _set('llm', 'thinkingBudgetTokens', v)),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: '最大输出 Token（思考也算在这份额度里）'),
                      // 上限放到 131072：官方 DeepSeek 实测 32768/49152/65536/131072 都接受，
                      // 之前写死 32768 会把用户输入 clamp 回去，看起来像"改不了"。
                      // 注意 deepseek-flash 的思考与正文共用这份额度，长任务别设太小。
                      _NumInput(
                          value: (llm['maxTokens'] as num?)?.toInt() ?? 8192,
                          min: 256,
                          max: 131072,
                          step: 256,
                          onChanged: (v) => _set('llm', 'maxTokens', v)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: '请求超时（秒）'),
                      _NumInput(
                          value: ((llm['timeoutMs'] as num?)?.toInt() ?? 300000) / 1000,
                          min: 30,
                          max: 1800,
                          step: 30,
                          onChanged: (v) => _set('llm', 'timeoutMs', (v as int? ?? 300) * 1000)),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Text('各模型推理开关（按填写位置生效，与模型名称无关）',
                style: Txt.small.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
            _CheckRow(
                label: '主模型（${llm['model'] ?? '未填写'}）开启推理',
                value: llm['mainReasoning'] != false,
                onChanged: (v) => _set('llm', 'mainReasoning', v)),
            _CheckRow(
                label: '逻辑审查模型（${llm['logicModel'] ?? '未填写'}）开启推理',
                value: llm['logicReasoning'] != false,
                onChanged: (v) => _set('llm', 'logicReasoning', v)),
            _CheckRow(
                label: '逻辑审查备用模型（${llm['logicBackupModel'] ?? '未填写'}）开启推理',
                value: llm['logicBackupReasoning'] != false,
                onChanged: (v) => _set('llm', 'logicBackupReasoning', v)),
            const SizedBox(height: 6),
            _CheckRow(
                label: '视觉辅助生成提示词（发送参考图给模型，更慢）',
                value: llm['visionEnabled'] == true,
                onChanged: (v) => _set('llm', 'visionEnabled', v)),
            const SizedBox(height: 10),
            Text('独立视觉模型（可选）', style: Txt.small.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
            _Field(label: '视觉模型名称',
                hint: '所有带图调用（视觉质检+视觉辅助生成）走此模型，不再占用主模型；主模型支持图片输入时可留空'),
            _TextInputText(
                value: vision['model'] as String? ?? '',
                placeholder: '如 deepseek-v4-flash-vision-exp；留空则质检用逻辑模型、生成用主模型',
                onChanged: (v) => _setVision('model', v)),
            const SizedBox(height: 8),
            _Field(label: '视觉服务地址（可选）'),
            _TextInputText(
                value: vision['baseUrl'] as String? ?? '',
                placeholder: '留空则用主模型地址',
                onChanged: (v) => _setVision('baseUrl', v)),
            const SizedBox(height: 8),
            _Field(label: '视觉模型 API Key（可选）'),
            _TextInputText(
                value: masked(vision['apiKey']) ? '' : (vision['apiKey'] as String? ?? ''),
                placeholder: masked(vision['apiKey']) ? '已保存，输入新值可覆盖' : '留空则用主模型 Key',
                obscure: true,
                onChanged: (v) => _setVision('apiKey', v)),
            const SizedBox(height: 8),
            _Field(label: '图片精度（DeepSeek 视觉模型专用）'),
            _Dropdown(
              value: vision['detail'] as String? ?? '',
              items: const [
                ('', '默认（原图）'),
                ('original', 'original（保持原图）'),
                ('low', 'low（缩到 512×512，更快更省）'),
                ('high', 'high（等同 original）'),
                ('auto', 'auto（自动）'),
              ],
              onChanged: (v) => _setVision('detail', v),
            ),
          ],
        ),
      ],
    );
  }

  // ================= 算力节点 Tab =================
  Widget _buildComputeTab(Tokens t) {
    final nodes = _computeNodes;
    final statusMap = <String, dynamic>{};
    for (final n in (((s.status?['comfyNodes']) as List?) ?? [])) {
      if (n is Map && n['baseUrl'] != null) {
        statusMap[n['baseUrl'].toString().replaceAll(RegExp(r'/+$'), '')] = n;
      }
    }
    final videoCount = nodes.where((n) => n is Map && n['type'] == 'video' && n['enabled'] != false).length;
    final imageCount = nodes.where((n) => n is Map && n['type'] == 'image' && n['enabled'] != false).length;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _Group(
          icon: Icons.memory_outlined,
          legend: 'ComfyUI 统一渲染/生图节点',
          children: [
            Row(
              children: [
                Text('可增删', style: Txt.tiny.copyWith(color: t.tealDark)),
                const SizedBox(width: 8),
                Text(
                  nodes.isEmpty ? '未配置（不并发）' : '视频$videoCount台 · 生图$imageCount台',
                  style: Txt.tiny.copyWith(color: nodes.isEmpty ? t.muted : t.green, fontWeight: FontWeight.w600),
                ),
              ],
            ),
            Text('一个清单统一管理所有生成节点：视频（出视频）与生图（位置图/角色表/场景图/尾帧修复）。每类勾选「设为主」的节点作为该类主地址，其余在线节点参与并发、自动挑最空闲的派活',
                style: Txt.tiny.copyWith(color: t.muted)),
            const SizedBox(height: 8),
            for (int i = 0; i < nodes.length; i++) _NodeCard(
              key: ValueKey((nodes[i] is Map ? nodes[i]['id'] : null) ?? i),
              index: i,
              node: nodes[i] is Map ? Map<String, dynamic>.from(nodes[i] as Map) : <String, dynamic>{},
              statusEntry: statusMap[((nodes[i] is Map ? nodes[i]['baseUrl'] : null) as String? ?? '').toString().replaceAll(RegExp(r'/+$'), '')],
              onUpdate: _updateComputeNode,
              onRemove: _removeComputeNode,
              onPrimary: _setComputePrimary,
              onToggleKind: _toggleComputeKind,
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                _SmallButton(label: '添加视频节点', icon: Icons.add, onTap: () => _addComputeNode('video')),
                const SizedBox(width: 8),
                _SmallButton(label: '添加生图节点', icon: Icons.add, onTap: () => _addComputeNode('image')),
              ],
            ),
            const SizedBox(height: 8),
            _CheckRow(
                label: '启用场景级并发（关闭后所有片段都在主节点排队）',
                value: _sec('comfyui')['parallelScenes'] != false,
                onChanged: (v) => _set('comfyui', 'parallelScenes', v)),
          ],
        ),
      ],
    );
  }

  // ================= 生成策略 Tab =================
  Widget _buildStrategyTab(Tokens t) {
    final gen = _sec('generation');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _Group(
          icon: Icons.radio_button_checked_outlined,
          legend: '生成策略 · 资源与输出',
          children: [
            Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: '生成时参考图上限'),
                      _NumInput(
                          value: (gen['maxRefImages'] as num?)?.toInt() ?? 9,
                          min: 1,
                          max: 9,
                          onChanged: (v) => _set('generation', 'maxRefImages', v)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _Field(label: '单段渲染超时（分钟）', hint: '0 = 自动（按渲染档位自动估算）；手动调大可避免长镜头被误判超时重试'),
                      _NumInput(
                          value: (gen['renderTimeoutMinutes'] as num?)?.toInt() ?? 0,
                          min: 0,
                          max: 180,
                          onChanged: (v) => _set('generation', 'renderTimeoutMinutes', v)),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            _Field(label: '输出目录'),
            Row(
              children: [
                Expanded(
                  child: _TextInputText(
                      value: gen['outputDir'] as String? ?? '',
                      placeholder: '留空则保存到 data/output',
                      onChanged: (v) => _set('generation', 'outputDir', v)),
                ),
                const SizedBox(width: 8),
                _SmallButton(
                  label: '选择…',
                  icon: Icons.folder_open_outlined,
                  onTap: () async {
                    final dir = await FilePicker.platform.getDirectoryPath();
                    if (dir != null) _set('generation', 'outputDir', dir);
                  },
                ),
              ],
            ),
          ],
        ),
        _Group(
          icon: Icons.movie_filter_outlined,
          legend: '画面连续性与尾帧',
          children: [
            _CheckRow(
                label: '自动回传尾帧，作为下一段连续性参考（不是结尾帧）',
                value: gen['useLastFrame'] == true,
                onChanged: (v) => _set('generation', 'useLastFrame', v)),
            _CheckRow(
                label: '高清直出时，把已通过验证的极速草稿视频作为运镜参考传入（跟随草稿机位与运镜，画质仍按正片渲染）',
                value: gen['hqCameraRef'] == true,
                onChanged: (v) => _set('generation', 'hqCameraRef', v)),
            _CheckRow(
                label: '每段生成后自动修复并高清放大尾帧',
                value: gen['autoRepairTailFrame'] == true,
                onChanged: (v) => _set('generation', 'autoRepairTailFrame', v)),
            _CheckRow(
                label: '生成后校验尾帧逻辑，通过后再修复并传给下一段',
                value: gen['validateTailFrame'] == true,
                onChanged: (v) => _set('generation', 'validateTailFrame', v)),
            _OptionChips(
              title: '角色重锚定（治尾帧续写角色漂移）',
              icon: Icons.face_retouching_natural_outlined,
              options: _characterReanchorOptions.map((o) => (o.$1, o.$2)).toList(),
              value: gen['characterReanchor'] as String? ?? 'off',
              onChanged: (v) => _set('generation', 'characterReanchor', v),
              hint: _characterReanchorOptions
                  .firstWhere((o) => o.$1 == (gen['characterReanchor'] as String? ?? 'off'),
                      orElse: () => _characterReanchorOptions.first)
                  .$3,
            ),
          ],
        ),
        _Group(
          icon: Icons.auto_awesome_outlined,
          legend: '自动生成与人工介入',
          children: [
            _CheckRow(
                label: '分段后自动生成缺失角色/场景，并加入参考图',
                value: gen['autoGenerateMissingAssets'] == true,
                onChanged: (v) => _set('generation', 'autoGenerateMissingAssets', v)),
            _CheckRow(
                label: '第一段无上传起始帧时，自动用场景+人物参考图合成开局首帧（定死人物位置，避免首段位置漂移）',
                value: gen['autoOpeningFrame'] == true,
                onChanged: (v) => _set('generation', 'autoOpeningFrame', v)),
            _CheckRow(
                label: '位置图人工确认：合成后暂停任务等你确认（可编辑布局重新合成），确认前不生成视频',
                value: gen['positionManualConfirm'] != false,
                onChanged: (v) => _set('generation', 'positionManualConfirm', v)),
            _CheckRow(
                label: '允许无首帧继续（容错，默认关）：位置图拿不到时（ComfyUI 报错/超时、缺角色参考图、关闭了上面那项）默认硬停报警等人工处理；打开后改为按场景图生成并记警告',
                value: gen['allowNoOpeningFrame'] == true,
                onChanged: (v) => _set('generation', 'allowNoOpeningFrame', v)),
            _CheckRow(
                label: '台词归属 LLM 整体校验：分段后用大模型结合上下文确认每句台词的说话人（正则识别仅作兜底）',
                value: gen['dialogueLLMAttribution'] != false,
                onChanged: (v) => _set('generation', 'dialogueLLMAttribution', v)),
            _CheckRow(
                label: '技术质检：每段成片自动检查时长、音轨、首中末帧黑屏/纯色死画面，不通过自动重试',
                value: gen['technicalQc'] != false,
                onChanged: (v) => _set('generation', 'technicalQc', v)),
          ],
        ),
      ],
    );
  }

  // ================= 总控 Agent Tab =================
  Widget _buildAgentTab(Tokens t) {
    final agent = _sec('agent');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _Group(
          icon: Icons.smart_toy_outlined,
          legend: '总控 Agent（总导演）',
          children: [
            Text('任务级长上下文助手：平时零消耗（惰性），只在「你主动对话」或「位置图连做多版不过 / 极速验证反复不过」两个卡壳点自动求助时激活。模型走独立云端入口（OpenAI 兼容），与本地 vLLM 完全隔离。它只能修改作品内容；总控也解决不了时任务会停止并播放警报音',
                style: Txt.tiny.copyWith(color: t.muted)),
            const SizedBox(height: 6),
            _CheckRow(
                label: '启用总控 Agent',
                value: agent['enabled'] == true,
                onChanged: (v) => _set('agent', 'enabled', v)),
            if (agent['enabled'] == true)
              Container(
                margin: const EdgeInsets.only(top: 6),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: t.surface2,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: t.line),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _Field(label: '云端模型地址'),
                    _TextInputText(
                        value: agent['baseUrl'] as String? ?? '',
                        placeholder: 'https://api.openai.com/v1',
                        onChanged: (v) => _set('agent', 'baseUrl', v)),
                    const SizedBox(height: 8),
                    _Field(label: '模型名'),
                    _TextInputText(
                        value: agent['model'] as String? ?? '',
                        placeholder: 'gpt-4.1',
                        onChanged: (v) => _set('agent', 'model', v)),
                    const SizedBox(height: 8),
                    _Field(label: 'API Key'),
                    _TextInputText(
                        value: agent['apiKey'] as String? ?? '',
                        placeholder: 'sk-...',
                        obscure: true,
                        onChanged: (v) => _set('agent', 'apiKey', v)),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '单次回复上限（token）'),
                              // 上限放到 65536：之前写死 8192，用户填更大的值会被 clamp 弹回（看着像改不了）
                              _NumInput(
                                  value: (agent['maxTokens'] as num?)?.toInt() ?? 2048,
                                  min: 256,
                                  max: 65536,
                                  step: 128,
                                  onChanged: (v) => _set('agent', 'maxTokens', v)),
                            ],
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '对话原文保留轮数', hint: '1 轮＝一问一答'),
                              _NumInput(
                                  value: (agent['dialogueRetention'] as num?)?.toInt() ?? 6,
                                  min: 2,
                                  max: 30,
                                  onChanged: (v) => _set('agent', 'dialogueRetention', v)),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '最大上下文窗口（K 字）',
                                  hint: '1K＝1000 字；附图按每张约 2K 字当量计入；超限强制压缩'),
                              _NumInput(
                                  value: ((agent['maxContextChars'] as num?)?.toInt() ?? 12000) / 1000,
                                  min: 2,
                                  max: 100,
                                  onChanged: (v) => _set('agent', 'maxContextChars', (v as int? ?? 12) * 1000)),
                            ],
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '滚动摘要字数上限'),
                              _NumInput(
                                  value: (agent['summaryMaxChars'] as num?)?.toInt() ?? 4000,
                                  min: 500,
                                  max: 20000,
                                  step: 500,
                                  onChanged: (v) => _set('agent', 'summaryMaxChars', v)),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '注入下游指令块字数上限'),
                              _NumInput(
                                  value: (agent['directivesMaxChars'] as num?)?.toInt() ?? 1200,
                                  min: 200,
                                  max: 8000,
                                  step: 200,
                                  onChanged: (v) => _set('agent', 'directivesMaxChars', v)),
                            ],
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _Field(label: '每次对话最多带图数'),
                              _NumInput(
                                  value: (agent['maxImages'] as num?)?.toInt() ?? 4,
                                  min: 0,
                                  max: 9,
                                  onChanged: (v) => _set('agent', 'maxImages', v)),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    _CheckRow(
                        label: '两个卡壳点自动求助总控（关闭后仅手动对话）',
                        value: agent['consultOnFallback'] != false,
                        onChanged: (v) => _set('agent', 'consultOnFallback', v)),
                    _CheckRow(
                        label: '开启思考（推理模型逐步思考后再回答，更慢但更稳；默认关闭）',
                        value: agent['reasoning'] == true,
                        onChanged: (v) => _set('agent', 'reasoning', v)),
                  ],
                ),
              ),
          ],
        ),
      ],
    );
  }
}

// ================= 节点卡片（算力 Tab） =================
class _NodeCard extends StatelessWidget {
  const _NodeCard({
    super.key,
    required this.index,
    required this.node,
    required this.statusEntry,
    required this.onUpdate,
    required this.onRemove,
    required this.onPrimary,
    required this.onToggleKind,
  });
  final int index;
  final Map<String, dynamic> node;
  final dynamic statusEntry;
  final void Function(int, Map<String, dynamic>) onUpdate;
  final void Function(int) onRemove;
  final void Function(int) onPrimary;
  final void Function(int, String) onToggleKind;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final isVideo = (node['type'] ?? 'video') == 'video';
    final kinds = ((node['kinds'] as List?) ?? []).map((k) => k == 'roleSheet' ? 'character' : k.toString()).toList();
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: t.line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              SizedBox(
                width: 110,
                child: _TextInputText(
                    value: node['name'] as String? ?? '',
                    placeholder: '机器名',
                    dense: true,
                    onChanged: (v) => onUpdate(index, {'name': v})),
              ),
              const SizedBox(width: 6),
              SizedBox(
                width: 86,
                child: _Dropdown(
                    value: isVideo ? 'video' : 'image',
                    dense: true,
                    items: const [('video', '视频'), ('image', '生图')],
                    onChanged: (v) => onUpdate(index, {'type': v})),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: _TextInputText(
                    value: node['baseUrl'] as String? ?? '',
                    placeholder: 'http://127.0.0.1:8188',
                    dense: true,
                    onChanged: (v) => onUpdate(index, {'baseUrl': v})),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Row(
            children: [
              Text('设为主', style: Txt.tiny.copyWith(color: t.muted)),
              Switch(
                value: node['primary'] == true,
                activeThumbColor: t.teal,
                onChanged: (_) => onPrimary(index),
              ),
              const SizedBox(width: 8),
              Text('启用', style: Txt.tiny.copyWith(color: t.muted)),
              Switch(
                value: node['enabled'] != false,
                activeThumbColor: t.teal,
                onChanged: (v) => onUpdate(index, {'enabled': v}),
              ),
              const Spacer(),
              IconButton(
                icon: Icon(Icons.delete_outline, size: 16, color: t.red),
                onPressed: () => onRemove(index),
                tooltip: '删除节点',
              ),
            ],
          ),
          if (isVideo)
            _nodeStatus(t)
          else
            Wrap(
              spacing: 10,
              children: [
                Text('可跑任务（不选=全部）：', style: Txt.tiny.copyWith(color: t.muted)),
                for (final k in const [('openingFrame', '位置图'), ('character', '角色表'), ('scene', '场景图'), ('tailFix', '尾帧修复')])
                  _CheckRow(
                      label: k.$2,
                      value: kinds.contains(k.$1),
                      onChanged: (_) => onToggleKind(index, k.$1)),
              ],
            ),
        ],
      ),
    );
  }

  Widget _nodeStatus(Tokens t) {
    final seen = statusEntry;
    if (seen == null) {
      return Text('未探测（保存后点「检测」刷新状态）', style: Txt.tiny.copyWith(color: t.amber));
    }
    final ok = seen['ok'] == true;
    if (!ok) {
      return Text('连接失败：${(seen['error'] ?? '').toString().substring(0, ((seen['error'] ?? '').toString().length).clamp(0, 80))}',
          style: Txt.tiny.copyWith(color: t.red));
    }
    final identity = seen['identity'];
    final models = seen['models'];
    final parts = <String>[];
    if (identity is Map) {
      parts.add('${identity['device'] ?? '未知设备'}'
          '${identity['vramGB'] != null ? ' · ${identity['vramGB']}GB 显存' : ''}');
    }
    if (models is Map && models['ok'] == true) parts.add('视频模型齐全');
    if (models is Map && models['ok'] == false) {
      final missing = ((models['missing'] as List?) ?? []).map((e) => e.toString()).toList();
      parts.add('缺模型：${missing.take(2).join('、')}${missing.length > 2 ? ' 等${missing.length}项' : ''}（将被跳过）');
    }
    return Text(parts.join(' · '), style: Txt.tiny.copyWith(color: t.green));
  }
}

// ================= 音色库区块 =================
class _AudioAssetsBlock extends StatelessWidget {
  const _AudioAssetsBlock({
    required this.assets,
    required this.playingId,
    required this.busy,
    required this.error,
    required this.labelController,
    required this.onUpload,
    required this.onRename,
    required this.onDelete,
    required this.onPlay,
  });
  final List<dynamic> assets;
  final String? playingId;
  final bool busy;
  final String error;
  final TextEditingController labelController;
  final VoidCallback onUpload;
  final void Function(dynamic, String) onRename;
  final void Function(dynamic) onDelete;
  final void Function(dynamic) onPlay;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: assets.isEmpty ? t.line : t.teal.withValues(alpha: 0.4)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.mic_none, size: 16, color: t.tealDark),
              const SizedBox(width: 6),
              Text('角色音色库', style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
              const SizedBox(width: 8),
              Text(assets.isEmpty ? '模型自动生成' : '${assets.length} 个角色音色',
                  style: Txt.tiny.copyWith(color: assets.isEmpty ? t.muted : t.green)),
            ],
          ),
          Text('每条音色对应一个角色：生成时由 AI 按本段台词自动决定用谁的声音；不上传则全部由模型自动配音',
              style: Txt.tiny.copyWith(color: t.muted)),
          const SizedBox(height: 6),
          for (final asset in assets)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Row(
                children: [
                  SizedBox(
                    width: 130,
                    child: _AudioLabelField(asset: asset, onRename: onRename),
                  ),
                  const SizedBox(width: 6),
                  IconButton(
                    icon: Icon(playingId == asset['id'] ? Icons.stop_rounded : Icons.play_arrow_rounded,
                        size: 18, color: t.tealDark),
                    onPressed: busy ? null : () => onPlay(asset),
                    tooltip: playingId == asset['id'] ? '停止' : '试听',
                  ),
                  Expanded(
                    child: Text((asset['fileName'] ?? asset['id'] ?? '').toString(),
                        style: Txt.tiny.copyWith(color: t.muted),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis),
                  ),
                  IconButton(
                    icon: Icon(Icons.delete_outline, size: 16, color: t.red),
                    onPressed: busy ? null : () => onDelete(asset),
                    tooltip: '删除',
                  ),
                ],
              ),
            ),
          Row(
            children: [
              SizedBox(
                width: 130,
                child: _TextInput(
                    controller: labelController, placeholder: '角色名，如：女一', dense: true),
              ),
              const SizedBox(width: 8),
              _SmallButton(
                  label: busy ? '处理中…' : '上传人声（5—15 秒干净人声）',
                  icon: Icons.upload_outlined,
                  disabled: busy,
                  onTap: onUpload),
            ],
          ),
          if (error.isNotEmpty) Text(error, style: Txt.tiny.copyWith(color: t.red)),
        ],
      ),
    );
  }
}

class _AudioLabelField extends StatefulWidget {
  const _AudioLabelField({required this.asset, required this.onRename});
  final dynamic asset;
  final void Function(dynamic, String) onRename;

  @override
  State<_AudioLabelField> createState() => _AudioLabelFieldState();
}

class _AudioLabelFieldState extends State<_AudioLabelField> {
  late final TextEditingController _c =
      TextEditingController(text: (widget.asset['draftLabel'] ?? widget.asset['label'] ?? '').toString());

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return _TextInput(
        controller: _c,
        placeholder: '角色名',
        dense: true,
        onBlur: () => widget.onRename(widget.asset, _c.text.trim()));
  }
}

// ================= 通用表单控件 =================
class _Group extends StatelessWidget {
  const _Group({required this.icon, required this.legend, required this.children});
  final IconData icon;
  final String legend;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: t.surface,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: t.lineStrong),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Row(
              children: [
                Icon(icon, size: 14, color: t.tealDark),
                const SizedBox(width: 6),
                Text(legend, style: Txt.small.copyWith(color: t.tealDark, fontWeight: FontWeight.w700)),
              ],
            ),
          ),
          ...children,
        ],
      ),
    );
  }
}

class _Field extends StatelessWidget {
  const _Field({required this.label, this.hint});
  final String label;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 3, top: 2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: Txt.small.copyWith(color: t.muted, fontWeight: FontWeight.w600)),
          if (hint != null) Text(hint!, style: Txt.tiny.copyWith(color: t.muted.withValues(alpha: 0.8))),
        ],
      ),
    );
  }
}

class _SwitchRow extends StatelessWidget {
  const _SwitchRow({required this.title, required this.desc, required this.value, required this.onChanged});
  final String title;
  final String desc;
  final bool value;
  final void Function(bool) onChanged;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w600)),
                Text(desc, style: Txt.tiny.copyWith(color: t.muted)),
              ],
            ),
          ),
          Switch(value: value, activeThumbColor: t.teal, onChanged: onChanged),
        ],
      ),
    );
  }
}

class _CheckRow extends StatelessWidget {
  const _CheckRow({required this.label, required this.value, required this.onChanged});
  final String label;
  final bool value;
  final void Function(bool) onChanged;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return InkWell(
      onTap: () => onChanged(!value),
      borderRadius: BorderRadius.circular(6),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(
          children: [
            SizedBox(
              width: 22,
              height: 22,
              child: Checkbox(
                value: value,
                activeColor: t.teal,
                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                onChanged: (v) => onChanged(v ?? false),
              ),
            ),
            const SizedBox(width: 6),
            Expanded(child: Text(label, style: Txt.small.copyWith(color: t.ink))),
          ],
        ),
      ),
    );
  }
}

class _OptionChips extends StatelessWidget {
  const _OptionChips({
    required this.title,
    required this.icon,
    required this.options,
    required this.value,
    required this.onChanged,
    this.hint,
  });
  final String title;
  final IconData icon;
  final List<(String, String)> options;
  final String value;
  final void Function(String) onChanged;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(icon, size: 14, color: t.muted),
            const SizedBox(width: 6),
            Text(title, style: Txt.base.copyWith(color: t.ink, fontWeight: FontWeight.w700)),
          ],
        ),
        const SizedBox(height: 4),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            for (final o in options)
              _OptionPill(label: o.$2, active: value == o.$1, onTap: () => onChanged(o.$1)),
          ],
        ),
        if (hint != null) Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text(hint!, style: Txt.tiny.copyWith(color: t.muted)),
        ),
      ],
    );
  }
}

class _OptionPill extends StatelessWidget {
  const _OptionPill({required this.label, required this.active, required this.onTap});
  final String label;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Material(
      color: active ? t.teal : t.surface2,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(7),
        side: BorderSide(color: active ? t.teal : t.lineStrong),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(7),
        hoverColor: t.teal.withValues(alpha: 0.12),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          child: Text(label,
              style: Txt.tiny.copyWith(
                  color: active ? Colors.white : t.muted, fontWeight: FontWeight.w600)),
        ),
      ),
    );
  }
}

class _ChipTagText extends StatelessWidget {
  const _ChipTagText({required this.text, required this.color});
  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(text, style: Txt.tiny.copyWith(color: color, fontWeight: FontWeight.w600)),
    );
  }
}

class _TabChip extends StatelessWidget {
  const _TabChip({required this.label, required this.active, required this.onTap});
  final String label;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Material(
      color: active ? t.tealSoft : Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(999),
        side: BorderSide(color: active ? t.teal : t.line),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(999),
        hoverColor: t.teal.withValues(alpha: 0.08),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
          child: Text(label,
              style: Txt.small.copyWith(
                  color: active ? t.tealDark : t.muted, fontWeight: FontWeight.w600)),
        ),
      ),
    );
  }
}

class _SmallButton extends StatelessWidget {
  const _SmallButton({required this.label, this.icon, this.onTap, this.disabled = false});
  final String label;
  final IconData? icon;
  final VoidCallback? onTap;
  final bool disabled;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    return Material(
      color: disabled ? t.surface3 : t.tealSoft,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(7),
        side: BorderSide(color: t.lineStrong),
      ),
      child: InkWell(
        onTap: disabled ? null : onTap,
        borderRadius: BorderRadius.circular(7),
        hoverColor: t.teal.withValues(alpha: 0.12),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (icon != null) ...[Icon(icon, size: 13, color: disabled ? t.muted.withValues(alpha: 0.5) : t.tealDark), const SizedBox(width: 4)],
              Text(label,
                  style: Txt.tiny.copyWith(
                      color: disabled ? t.muted.withValues(alpha: 0.5) : t.tealDark,
                      fontWeight: FontWeight.w600)),
            ],
          ),
        ),
      ),
    );
  }
}

/// 受控文本输入：自持 controller，仅当外部值与当前编辑内容不一致时才同步
/// （避免每次 rebuild 新建 controller 导致输入中丢焦点、光标跳动）。
class _TextInputText extends StatefulWidget {
  const _TextInputText({
    required this.value,
    required this.placeholder,
    required this.onChanged,
    this.obscure = false,
    this.dense = false,
  });
  final String value;
  final String placeholder;
  final void Function(String) onChanged;
  final bool obscure;
  final bool dense;

  @override
  State<_TextInputText> createState() => _TextInputTextState();
}

class _TextInputTextState extends State<_TextInputText> {
  late final TextEditingController _c = TextEditingController(text: widget.value);

  @override
  void didUpdateWidget(covariant _TextInputText old) {
    super.didUpdateWidget(old);
    if (_c.text != widget.value) _c.text = widget.value;
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return _TextInput(
      controller: _c,
      placeholder: widget.placeholder,
      obscure: widget.obscure,
      dense: widget.dense,
      onChanged: widget.onChanged,
    );
  }
}

class _TextInput extends StatefulWidget {
  const _TextInput({
    required this.controller,
    required this.placeholder,
    this.onChanged,
    this.onBlur,
    this.obscure = false,
    this.dense = false,
  });
  final TextEditingController controller;
  final String placeholder;
  final void Function(String)? onChanged;
  final VoidCallback? onBlur;
  final bool obscure;
  final bool dense;

  @override
  State<_TextInput> createState() => _TextInputState();
}

class _TextInputState extends State<_TextInput> {
  late final FocusNode _focus;

  @override
  void initState() {
    super.initState();
    _focus = FocusNode();
    _focus.addListener(() {
      if (!_focus.hasFocus) widget.onBlur?.call();
    });
  }

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    OutlineInputBorder border(Color c) => OutlineInputBorder(
          borderRadius: BorderRadius.circular(8),
          borderSide: BorderSide(color: c),
        );
    return TextField(
      controller: widget.controller,
      focusNode: _focus,
      obscureText: widget.obscure,
      onChanged: widget.onChanged,
      style: Txt.small.copyWith(color: t.ink),
      decoration: InputDecoration(
        hintText: widget.placeholder,
        hintStyle: Txt.tiny.copyWith(color: t.muted),
        isDense: widget.dense,
        filled: true,
        fillColor: t.surface2,
        contentPadding: EdgeInsets.symmetric(horizontal: 9, vertical: widget.dense ? 7 : 9),
        border: border(t.lineStrong),
        enabledBorder: border(t.lineStrong),
        focusedBorder: border(t.teal),
      ),
    );
  }
}

class _NumInput extends StatelessWidget {
  const _NumInput({required this.value, required this.min, required this.max, required this.onChanged, this.step = 1});
  final num value;
  final num min;
  final num max;
  final num step;
  final void Function(dynamic) onChanged;

  @override
  Widget build(BuildContext context) {
    final display = step is int || step == 1 ? value.toInt().toString() : value.toString();
    return _TextInputText(
      value: display,
      placeholder: '',
      onChanged: (raw) {
        final v = num.tryParse(raw);
        if (v == null) return;
        final clamped = v.clamp(min, max);
        onChanged(step == 1 ? clamped.toInt() : clamped.toDouble());
      },
    );
  }
}

class _Dropdown extends StatelessWidget {
  const _Dropdown({required this.value, required this.items, required this.onChanged, this.dense = false});
  final String value;
  final List<(String, String)> items;
  final void Function(String) onChanged;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final t = Tokens.of(context);
    final effective = items.any((i) => i.$1 == value) ? value : (items.isEmpty ? '' : items.first.$1);
    return Container(
      decoration: BoxDecoration(
        color: t.surface2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: t.lineStrong),
      ),
      child: DropdownButtonHideUnderline(
        child: DropdownButton<String>(
          value: effective,
          isExpanded: true,
          padding: const EdgeInsets.symmetric(horizontal: 8),
          dropdownColor: t.surface,
          style: Txt.small.copyWith(color: t.ink),
          items: [for (final i in items) DropdownMenuItem(value: i.$1, child: Text(i.$2, overflow: TextOverflow.ellipsis))],
          onChanged: (v) {
            if (v != null) onChanged(v);
          },
        ),
      ),
    );
  }
}

class _ProfileDropdown extends StatelessWidget {
  const _ProfileDropdown({required this.profiles, required this.busy, required this.onApply});
  final List<dynamic> profiles;
  final bool busy;
  final void Function(String) onApply;

  @override
  Widget build(BuildContext context) {
    return _Dropdown(
      value: '',
      items: [
        ('', '切换到档位…'),
        for (final p in profiles)
          (((p as Map)['name'] ?? '').toString(),
              '${p['name']}${p['summary'] != null && (p['summary'] as String).isNotEmpty ? '（${p['summary']}）' : ''}'),
      ],
      onChanged: (v) {
        if (v.isNotEmpty) onApply(v);
      },
    );
  }
}

// ================= 对话框小工具 =================
Future<String?> _promptText(BuildContext context, String title, String hint) async {
  final controller = TextEditingController();
  final result = await showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: TextField(controller: controller, autofocus: true, decoration: InputDecoration(hintText: hint)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.pop(ctx, controller.text), child: const Text('确定')),
      ],
    ),
  );
  controller.dispose();
  return result;
}

Future<bool> _confirm(BuildContext context, String message) async {
  final result = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      content: Text(message),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('确定')),
      ],
    ),
  );
  return result == true;
}

Future<String?> _pickFromList(BuildContext context, String title, List<String> items) async {
  return showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: SizedBox(
        width: 320,
        child: ListView(
          shrinkWrap: true,
          children: [
            for (final item in items)
              ListTile(
                dense: true,
                title: Text(item),
                onTap: () => Navigator.pop(ctx, item),
              ),
          ],
        ),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消'))],
    ),
  );
}
