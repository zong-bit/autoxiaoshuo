// 顶栏「算力利用率」实时条（用户 2026-11-09）：放在顶栏中间的空白处，
// 一眼能判断**两台 ComfyUI 是不是都在出片、3080 备用推理端用了多少、本机 4080 推理端用了多少、Mac 主推理端用了多少**——不用打开设置。
//
// 起算口径（用户 2026-11-09 / 2026-11-11）：
//   · ComfyUI 两个节点：**从第一次草稿开始算**（之前的准备/建模阶段 GPU 本来就闲着，不该进分母）；
//   · 推理端（3080 备用 + 本机 4080 + Mac 主推理）：**从开始任务开始算**。
//   百分比用"自起算点以来"的累计值；鼠标悬停另看 5/15/60 分钟滚动值与当前队列。
// 数据口径与服务端完全一致（GET /api/compute/nodes → utilization.since / llm.since / llmLocal.since / llmPrimary.since）。
// 只读展示：错就如实显示"读不到"，不造假数据；每 15 秒自动刷新一次。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';

class ComputeUtilizationBar extends StatefulWidget {
  const ComputeUtilizationBar({super.key, required this.api, this.refreshSeconds = 15});

  final Api api;
  final int refreshSeconds;

  @override
  State<ComputeUtilizationBar> createState() => _ComputeUtilizationBarState();
}

class _ComputeUtilizationBarState extends State<ComputeUtilizationBar> {
  Timer? _timer;
  List<Map<String, dynamic>> _nodes = const [];
  List<Map<String, dynamic>> _gpus = const [];
  Map<String, dynamic>? _llm;
  Map<String, dynamic>? _llmPrimary;
  Map<String, dynamic>? _llmLocal;
  Map<String, dynamic>? _localGpu;
  Map<String, dynamic>? _meta;
  String _error = '';
  bool _loaded = false;
  bool _inFlight = false;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(Duration(seconds: widget.refreshSeconds), (_) => _load());
  }

  @override
  void didUpdateWidget(covariant ComputeUtilizationBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 换服务端地址 → 立刻用新地址拉一次（旧数据不属于新服务端）。
    if (oldWidget.api.base != widget.api.base) {
      _nodes = const [];
      _gpus = const [];
      _llm = null;
      _llmPrimary = null;
      _llmLocal = null;
      _localGpu = null;
      _meta = null;
      _loaded = false;
      _load();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    if (_inFlight) return; // 节点离线时探测要几秒，别让定时器叠着发
    _inFlight = true;
    try {
      final body = await widget.api.computeStatus();
      if (!mounted) return;
      final raw = (body['nodes'] as List?) ?? const [];
      final gpuRaw = (body['gpus'] as List?) ?? const [];
      setState(() {
        _nodes = raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
        _gpus = gpuRaw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
        _llm = _asMap(body['llm']);
        _llmPrimary = _asMap(body['llmPrimary']);
        _llmLocal = _asMap(body['llmLocal']);
        _localGpu = _asMap(body['localGpu']);
        _meta = _asMap(body['utilizationMeta']);
        _error = '';
        _loaded = true;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e';
        _loaded = true;
      });
    } finally {
      _inFlight = false;
    }
  }

  // 任意 Map → Map<String, dynamic>（JSON 解出来的键可能不是 String 静态类型）。
  Map<String, dynamic>? _asMap(dynamic v) =>
      v is Map ? v.map((k, val) => MapEntry('$k', val)) : null;

  String _pct(dynamic ratio) {
    final v = ratio is num ? ratio.toDouble() : null;
    if (v == null) return '—';
    return '${(v * 100).round()}%';
  }

  double? _num(dynamic v) => v is num ? v.toDouble() : null;

  // since 形如 {startedAt,minutes,samples,busyRatio,idleRatio}（自起算点以来的累计值）
  Widget _chip({
    required ColorScheme scheme,
    required IconData icon,
    required String label,
    required Map<String, dynamic>? since,
    required String emptyText,
    required String tooltip,
    bool muted = false,
  }) {
    final busy = _num(since?['busyRatio']);
    final idle = _num(since?['idleRatio']);
    final tone = muted
        ? scheme.outline
        : (busy == null
            ? scheme.outline
            : (busy >= 0.6 ? scheme.primary : (busy > 0 ? scheme.tertiary : scheme.outline)));
    final ratioText = busy == null ? emptyText : '利用率 ${_pct(busy)}｜空闲 ${_pct(idle)}';
    return Tooltip(
      message: tooltip,
      waitDuration: const Duration(milliseconds: 300),
      child: Container(
        margin: const EdgeInsets.only(right: 8),
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: 0.10),
          borderRadius: BorderRadius.circular(7),
          border: Border.all(color: tone.withValues(alpha: 0.45), width: 0.8),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Icon(icon, size: 13, color: tone),
          const SizedBox(width: 4),
          Text(label, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: tone)),
          const SizedBox(width: 6),
          Text(ratioText, style: TextStyle(fontSize: 11.5, color: tone)),
        ]),
      ),
    );
  }

  String _dur(dynamic minutes) {
    final m = (minutes as num?)?.toInt();
    if (m == null) return '';
    return m < 60 ? '$m 分钟' : '${m ~/ 60} 小时 ${m % 60} 分钟';
  }

  // "自起算点以来"的一句（锚点未到 → 如实说还没开始）
  String _sinceText(Map<String, dynamic>? since, String notStarted) {
    if (since == null || _num(since['busyRatio']) == null) return notStarted;
    return '利用率 ${_pct(since['busyRatio'])}／空闲 ${_pct(since['idleRatio'])}'
        '（${_dur(since['minutes'])}，样本 ${since['samples'] ?? 0}）';
  }

  String _windowsText(Map<String, dynamic>? windows, {String unit = '利用率'}) {
    final parts = <String>[];
    for (final minutes in const ['5', '15', '60']) {
      final w = _asMap(windows?[minutes]);
      if (w == null) continue;
      parts.add('$minutes分 ${_pct(w['busyRatio'])}');
    }
    return parts.isEmpty ? '$unit：—' : '$unit：${parts.join(' / ')}';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (!_loaded) {
      return Align(
        alignment: Alignment.centerLeft,
        child: Text('算力利用率读取中…', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
      );
    }
    if (_nodes.isEmpty && _error.isNotEmpty) {
      return Align(
        alignment: Alignment.centerLeft,
        child: Text(
          '算力利用率读不到：${_error.length > 60 ? '${_error.substring(0, 60)}…' : _error}',
          style: TextStyle(fontSize: 11.5, color: scheme.outline),
          overflow: TextOverflow.ellipsis,
        ),
      );
    }
    final samples = (_meta?['samples'] as num?)?.toInt() ?? 0;
    final sampleSec = ((_meta?['sampleMs'] as num?)?.toInt() ?? 10000) ~/ 1000;
    // **GPU 综合利用率**（用户 2026-11-25）：同一块显卡上的"出片"和"推理"是同一份占用，
    //   按主机合并成一个数（并集：任一方忙即算忙）。服务端给了 gpus 就用它，老服务端回退到分项。
    if (_gpus.isNotEmpty) {
      final gpuChips = <Widget>[];
      for (final g in _gpus) {
        final since = _asMap(g['since']);
        final windows = _asMap(g['windows']);
        final members = (g['members'] as List?) ?? const [];
        final detail = members.map((m) {
          final mm = _asMap(m) ?? const <String, dynamic>{};
          final b = _num(mm['sinceBusy']);
          final kind = '${mm['kind'] ?? ''}';
          final isComfy = kind == 'comfy';
          final isLocalGpu = kind == 'local-gpu';
          final label = isComfy ? '出片' : (isLocalGpu ? '白模/动作' : '推理');
          return '  · $label：${b == null ? '—' : _pct(b)}';
        }).join('\n');
        // **实时状态**（用户 2026-11-25）：此刻这块卡在干什么——出片 / 推理 / 白模 / 动作 / 空闲。
        //   本机优先用服务端直读的 localGpu（不经过 10 秒采样），出片一结束就能立刻切走。
        final st = _asMap(g['status']) ?? const <String, dynamic>{};
        var statusLabel = '${st['label'] ?? ''}';
        final host = '${g['host'] ?? ''}';
        if ((host == '127.0.0.1' || host == 'localhost' || host == '::1') && _localGpu != null) {
          final h = '${_localGpu!['holder'] ?? ''}';
          final live = h == 'blender'
              ? '白模渲染中'
              : (h == 'motion' || h == 'kimodo')
                  ? '动作生成中'
                  : h == 'llm'
                      ? 'LLM 推理中'
                      : h == 'comfy'
                          ? '出片中'
                          : (h.isEmpty ? '' : '占用中（$h）');
          if (live.isNotEmpty) statusLabel = live;
        }
        final tooltip = '${g['label']}（${g['host']}）· GPU 综合利用率\n'
            '当前：${statusLabel.isEmpty ? '—' : statusLabel}\n'
            '本任务自起算点以来：${_sinceText(since, '还没开始')}\n'
            '滚动窗口：${_windowsText(windows)}\n'
            '构成（并集，任一方忙即算忙）：\n$detail\n'
            '采样：每 $sampleSec 秒一次，滚动样本 $samples 条';
        gpuChips.add(_chip(
          scheme: scheme,
          icon: Icons.developer_board,
          label: '${g['label']} GPU${statusLabel.isEmpty ? '' : ' · $statusLabel'}',
          since: since,
          emptyText: '还没开始',
          tooltip: tooltip,
        ));
      }
      return ClipRect(
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(children: gpuChips),
        ),
      );
    }
    final chips = <Widget>[];
    for (final n in _nodes) {
      if (n['enabled'] == false) continue;
      final util = _asMap(n['utilization']);
      final since = _asMap(util?['since']);
      final gpuSince = _asMap(util?['gpuSince']);
      final windows = _asMap(util?['windows']);
      final online = n['online'] == true;
      final spare = (n['spareSlots'] as num?)?.toInt() ?? 0;
      final tooltip = StringBuffer()
        ..writeln('${n['name']}（${n['baseUrl']}）')
        ..writeln('本任务自第一次草稿以来：${_sinceText(since, '还没开始（等第一次草稿）')}')
        ..writeln('GPU（含同机 LLM 占用）：本任务自第一次草稿 ${_sinceText(gpuSince, '—')}')
        ..writeln('滚动窗口：${_windowsText(windows)}')
        ..writeln('当前：${online ? '运行 ${n['queueRunning'] ?? 0}／等待 ${n['queuePending'] ?? 0}（本进程在途 ${n['inFlight'] ?? 0}，还能再排 $spare）' : '离线'}')
        ..write('采样：每 $sampleSec 秒一次，滚动样本 $samples 条');
      chips.add(_chip(
        scheme: scheme,
        icon: online ? Icons.memory : Icons.memory_outlined,
        label: '${n['name']}',
        since: since,
        emptyText: '等第一次草稿',
        tooltip: tooltip.toString(),
        muted: !online,
      ));
    }
    final llm = _llm;
    if (llm != null && llm['enabled'] == true) {
      final since = _asMap(llm['since']);
      final windows = _asMap(llm['windows']);
      final cur = _asMap(llm['current']) ?? const <String, dynamic>{};
      final known = cur['known'] != false;
      final tooltip = '备用推理端（3080，和 ComfyUI 共用一块 GPU）\n'
          '本任务自任务开始以来：${_sinceText(since, '还没开始（任务未开始）')}\n'
          '滚动窗口：${_windowsText(windows)}\n'
          '当前：${known ? 'state=${(cur['state'] ?? '').toString().isEmpty ? '?' : cur['state']}、排队 ${cur['queued'] ?? 0}' : '探测不到（/metrics 不通）'}';
      chips.add(_chip(
        scheme: scheme,
        icon: Icons.psychology_outlined,
        label: '3080 推理',
        since: since,
        emptyText: '等任务开始',
        tooltip: tooltip,
        muted: !known,
      ));
    }
    // 本机推理端（4080 上的 Strata）：和上面那格「3080 推理」同一口径、同一位置。
    //   忙的判据是**调度在途请求数**（本机端只有调度在调），因此不依赖它的 /metrics 长什么样。
    final llmLocal = _llmLocal;
    if (llmLocal != null && llmLocal['enabled'] == true) {
      final since = _asMap(llmLocal['since']);
      final windows = _asMap(llmLocal['windows']);
      final cur = _asMap(llmLocal['current']) ?? const <String, dynamic>{};
      final known = cur['known'] != false;
      final tooltip = '本机推理端（4080 上的 Strata，和本机 ComfyUI 共用一块 GPU）\n'
          '本任务自任务开始以来：${_sinceText(since, '还没开始（任务未开始）')}\n'
          '滚动窗口：${_windowsText(windows)}\n'
          '当前：${known ? '在途 ${cur['inFlight'] ?? 0} 路（state=${(cur['state'] ?? '').toString().isEmpty ? '?' : cur['state']}）' : '探测不到'}';
      chips.add(_chip(
        scheme: scheme,
        icon: Icons.psychology,
        label: '4080 推理',
        since: since,
        emptyText: '等任务开始',
        tooltip: tooltip,
        muted: !known,
      ));
    }
    final llmPrimary = _llmPrimary;
    if (llmPrimary != null && llmPrimary['enabled'] == true) {
      final since = _asMap(llmPrimary['since']);
      final windows = _asMap(llmPrimary['windows']);
      final cur = _asMap(llmPrimary['current']) ?? const <String, dynamic>{};
      final known = cur['known'] != false;
      final tooltip = '主推理端（Mac，Splash）\n'
          '本任务自任务开始以来：${_sinceText(since, '还没开始（任务未开始）')}\n'
          '滚动窗口：${_windowsText(windows)}\n'
          '当前：${known ? 'state=${(cur['state'] ?? '').toString().isEmpty ? '?' : cur['state']}、排队 ${cur['queued'] ?? 0}' : '探测不到（/metrics 不通）'}';
      chips.add(_chip(
        scheme: scheme,
        icon: Icons.memory_outlined,
        label: 'Mac 主推理',
        since: since,
        emptyText: '等任务开始',
        tooltip: tooltip,
        muted: !known,
      ));
    }
    if (chips.isEmpty) {
      return Align(
        alignment: Alignment.centerLeft,
        child: Text('没有已启用的算力节点', style: TextStyle(fontSize: 11.5, color: scheme.outline)),
      );
    }
    return ClipRect(
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(children: chips),
      ),
    );
  }
}
