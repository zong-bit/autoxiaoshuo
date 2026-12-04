// 首次启动快速设置（2026-12-03 开源化）。
//   · 仅在服务端 settings.setup.done == false 时弹出（新装机器；老配置迁移时默认 true，不打扰）。
//   · 只做「让人能跑起来」的最小配置：ComfyUI 地址、Blender 路径、一个推理节点、同机互斥开关。
//   · 探测只读（/api/setup/probe）；保存走 /api/setup/apply 白名单（服务端会补 setup.done=true）。
//   · 允许「稍后设置」：只标记 done，其余仍然可以进「设置」逐项改。
import 'package:flutter/material.dart';

import '../api.dart';

Future<bool> showFirstRunWizard(BuildContext context, Api api) async {
  final done = await showDialog<bool>(
    context: context,
    barrierDismissible: false,
    builder: (_) => FirstRunWizard(api: api),
  );
  return done == true;
}

class FirstRunWizard extends StatefulWidget {
  const FirstRunWizard({super.key, required this.api});
  final Api api;

  @override
  State<FirstRunWizard> createState() => _FirstRunWizardState();
}

class _FirstRunWizardState extends State<FirstRunWizard> {
  final _comfy = TextEditingController(text: 'http://127.0.0.1:8188');
  final _blender = TextEditingController();
  final _llmName = TextEditingController(text: '主推理端');
  final _llmUrl = TextEditingController();
  final _llmModel = TextEditingController();
  final _llmKey = TextEditingController();
  String _mode = 'single'; // single＝ComfyUI 与 Blender 同机（互斥）；multi＝不同机（各跑各的）
  bool _saving = false;
  String _error = '';
  String _probe = '';

  @override
  void dispose() {
    _comfy.dispose();
    _blender.dispose();
    _llmName.dispose();
    _llmUrl.dispose();
    _llmModel.dispose();
    _llmKey.dispose();
    super.dispose();
  }

  Future<void> _doProbe() async {
    setState(() {
      _probe = '正在探测…';
      _error = '';
    });
    try {
      final out = await widget.api.setupProbe(comfyUrl: _comfy.text.trim(), blenderPath: _blender.text.trim());
      final comfy = Map<String, dynamic>.from((out['comfy'] as Map?) ?? const {});
      final blender = Map<String, dynamic>.from((out['blender'] as Map?) ?? const {});
      final lines = <String>[
        'ComfyUI：${comfy['ok'] == true ? '可用' : '不可用'}${(comfy['error'] ?? '').toString().isEmpty ? '' : '（${comfy['error']}）'}',
        'Blender：${blender['ok'] == true ? '可用' : '不可用'}${(blender['error'] ?? '').toString().isEmpty ? '' : '（${blender['error']}）'}',
      ];
      if (!mounted) return;
      setState(() => _probe = lines.join('\n'));
    } catch (e) {
      if (!mounted) return;
      setState(() => _probe = '探测失败：$e');
    }
  }

  Future<void> _apply({bool skip = false}) async {
    if (_saving) return;
    if (!skip) {
      if (_comfy.text.trim().isEmpty) {
        setState(() => _error = '请填写 ComfyUI 地址（没有就点「稍后设置」）');
        return;
      }
      if (_llmUrl.text.trim().isEmpty || _llmModel.text.trim().isEmpty) {
        setState(() => _error = '请填写推理节点的地址与模型名（没有就点「稍后设置」）');
        return;
      }
      if (!_llmUrl.text.trim().startsWith('http://') && !_llmUrl.text.trim().startsWith('https://')) {
        setState(() => _error = '推理节点地址必须以 http:// 或 https:// 开头');
        return;
      }
    }
    setState(() {
      _saving = true;
      _error = '';
    });
    try {
      final patch = <String, dynamic>{
        'setup': {'done': true, 'mode': _mode},
        if (!skip && _comfy.text.trim().isNotEmpty)
          'compute': {
            'blenderSameHost': _mode == 'single',
            'nodes': [
              {
                'id': 'node-1',
                'name': '默认算力节点',
                'baseUrl': _comfy.text.trim(),
                'roles': ['draft', 'final', 'image'],
                'enabled': true,
                'maxConcurrency': 1,
              }
            ],
          },
        if (!skip && _blender.text.trim().isNotEmpty) 'previs': {'blenderPath': _blender.text.trim()},
        if (!skip && _llmUrl.text.trim().isNotEmpty && _llmModel.text.trim().isNotEmpty)
          'llm': {
            'nodes': [
              {
                'id': 'llm-main',
                'name': _llmName.text.trim().isEmpty ? '主推理端' : _llmName.text.trim(),
                'enabled': true,
                'primary': true,
                'baseUrl': _llmUrl.text.trim(),
                'apiKey': _llmKey.text.trim(),
                'apiFormat': 'openai',
                'model': _llmModel.text.trim(),
                'logicModel': '',
                'maxConcurrency': 4,
                'timeoutMs': 1800000,
                'maxTokens': 32768,
                'supportsImages': true,
                'dropImages': false,
                'agents': <String>[],
                'priority': 0,
              }
            ],
          },
      };
      await widget.api.setupApply(patch);
      if (!mounted) return;
      Navigator.pop(context, true);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '保存失败：$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return AlertDialog(
      title: const Text('首次设置（大约 1 分钟）'),
      content: SizedBox(
        width: 620,
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('只需要填「出片机」和「推理模型」两件事，其余都能之后在「设置」里改。',
                style: TextStyle(fontSize: 12, color: scheme.outline)),
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              initialValue: _mode,
              decoration: const InputDecoration(labelText: '部署方式', isDense: true, border: OutlineInputBorder()),
              items: const [
                DropdownMenuItem(value: 'single', child: Text('单机：ComfyUI 与 Blender 在同一台机器（显存互斥）')),
                DropdownMenuItem(value: 'multi', child: Text('多机：ComfyUI 与 Blender 不在同一台（各自跑，不互斥）')),
              ],
              onChanged: (v) => setState(() => _mode = v ?? 'single'),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _comfy,
              decoration: const InputDecoration(
                labelText: 'ComfyUI 地址（出图/出片）',
                hintText: 'http://127.0.0.1:8188',
                isDense: true,
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _blender,
              decoration: const InputDecoration(
                labelText: 'Blender 路径（可选；3D 预演用）',
                hintText: '例如 D:\\Blender\\blender.exe',
                isDense: true,
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 14),
            const Text('推理节点（OpenAI 兼容接口）', style: TextStyle(fontWeight: FontWeight.w600)),
            const SizedBox(height: 6),
            TextField(
              controller: _llmName,
              decoration: const InputDecoration(labelText: '名称', isDense: true, border: OutlineInputBorder()),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _llmUrl,
              decoration: const InputDecoration(
                labelText: '接口地址（到 /v1 为止）',
                hintText: '例如 http://127.0.0.1:1234/v1',
                isDense: true,
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _llmModel,
              decoration: const InputDecoration(labelText: '模型名', isDense: true, border: OutlineInputBorder()),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _llmKey,
              decoration: const InputDecoration(labelText: 'API Key（可选）', isDense: true, border: OutlineInputBorder()),
            ),
            const SizedBox(height: 10),
            Row(children: [
              OutlinedButton.icon(onPressed: _saving ? null : _doProbe, icon: const Icon(Icons.wifi_tethering, size: 18), label: const Text('探测是否可用')),
              const SizedBox(width: 8),
              if (_probe.isNotEmpty) Expanded(child: SelectableText(_probe, style: const TextStyle(fontSize: 12))),
            ]),
            if (_error.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(_error, style: TextStyle(fontSize: 12, color: scheme.error)),
            ],
          ]),
        ),
      ),
      actions: [
        TextButton(onPressed: _saving ? null : () => _apply(skip: true), child: const Text('稍后设置')),
        FilledButton(onPressed: _saving ? null : () => _apply(), child: Text(_saving ? '保存中…' : '保存并开始')),
      ],
    );
  }
}
