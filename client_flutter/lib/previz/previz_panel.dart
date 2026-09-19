// 3D 预演面板：整章地图（真实数据）+ 剧情走位 + 自由漫游相机 + 俯视小地图。
//
// 数据不再手摆：世界方位来自 sceneMapWorld、房间尺寸/门洞/家具来自 sceneLayouts、
// 角色走位来自 segments 的剧情顺序（见 previz_chapter.dart）。
// 拖视角的铁律（沿用全项目口径）：拖拽全程不 setState，只改相机参数 + 递增一个 repaint 信号。
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter/scheduler.dart';

import '../core/state.dart';
import 'previz_chapter.dart';
import 'previz_math.dart';
import 'previz_minimap.dart';
import 'previz_painter.dart';
import 'previz_prop_mesh.dart';
import 'previz_record.dart';
import 'previz_rig.dart';
import 'previz_scene.dart';
import 'previz_shots.dart';
import 'previz_skin.dart';

/// 自由漫游相机：一个机位 + 一个朝向（游戏里那套）
class _FreeCamera {
  V3 eye = const V3(0, 1.7, 7);
  double yawDeg = 180;
  double pitchDeg = -6;
  double fovDeg = 52;

  PrevizCamera toCamera() {
    final yaw = yawDeg * math.pi / 180;
    final pitch = pitchDeg * math.pi / 180;
    final dir = V3(
      math.sin(yaw) * math.cos(pitch),
      math.sin(pitch),
      math.cos(yaw) * math.cos(pitch),
    );
    return PrevizCamera(eye: eye, target: eye + dir, fovDeg: fovDeg);
  }

  (V3, V3) get basis {
    final yaw = yawDeg * math.pi / 180;
    return (V3(math.sin(yaw), 0, math.cos(yaw)), V3(-math.cos(yaw), 0, math.sin(yaw)));
  }

  void move({double forward = 0, double strafe = 0, double lift = 0, required double meters}) {
    final (f, r) = basis;
    eye = eye + f * (forward * meters) + r * (strafe * meters) + V3(0, 1, 0) * (lift * meters);
  }

  /// 把"按分镜算出来的机位"套回来（分镜模式下面板每帧都这么同步）
  void apply(PrevizCamera camera) {
    eye = camera.eye;
    final dir = (camera.target - camera.eye);
    if (dir.length < 1e-4) return;
    yawDeg = math.atan2(dir.x, dir.z) * 180 / math.pi;
    pitchDeg = math.asin(dir.normalized.y.clamp(-1.0, 1.0)) * 180 / math.pi;
    fovDeg = camera.fovDeg;
  }
}

/// 浮层入口：全屏遮罩 + 一块大面板（与设置/流水线浮层同一种做法）
class PrevizOverlay extends StatelessWidget {
  const PrevizOverlay({super.key, required this.state, required this.onClose});

  final AppState state;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    return Positioned.fill(
      child: ColoredBox(
        color: const Color(0xCC000000),
        child: Padding(
          padding: const EdgeInsets.all(28),
          child: Material(
            color: const Color(0xFF12161A),
            borderRadius: BorderRadius.circular(12),
            clipBehavior: Clip.antiAlias,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Container(
                  height: 40,
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  color: const Color(0xFF1B1F24),
                  child: Row(
                    children: <Widget>[
                      const Icon(Icons.view_in_ar_outlined, size: 16, color: Colors.white70),
                      const SizedBox(width: 8),
                      const Text('3D 预演（整章地图 · 方块 + 胶囊人）',
                          style: TextStyle(fontSize: 13, color: Colors.white, fontWeight: FontWeight.w600)),
                      const Spacer(),
                      IconButton(
                        onPressed: onClose,
                        icon: const Icon(Icons.close, size: 18, color: Colors.white70),
                      ),
                    ],
                  ),
                ),
                Expanded(child: PrevizPanel(state: state)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class PrevizPanel extends StatefulWidget {
  const PrevizPanel({super.key, required this.state});

  final AppState state;

  @override
  State<PrevizPanel> createState() => _PrevizPanelState();
}

class _PrevizPanelState extends State<PrevizPanel> with SingleTickerProviderStateMixin {
  final _FreeCamera _camera = _FreeCamera();
  final ValueNotifier<int> _repaint = ValueNotifier<int>(0);
  final PrevizRenderer _renderer = PrevizRenderer();
  final Set<LogicalKeyboardKey> _pressed = <LogicalKeyboardKey>{};

  ChapterScene? _chapter;
  String? _error;
  late final Ticker _ticker;

  Duration _last = Duration.zero;
  bool _playing = true;
  bool _cameraThroughWall = false;

  /// 镜头模式：true＝按分镜逐镜切镜（机位由 ShotDirector 算），false＝自由相机（WASD 自己飞）
  bool _shotMode = true;
  final ShotDirector _director = ShotDirector();

  /// 播放头（**剧情时间**，秒）：时间轴是权威 —— 播到第几秒决定角色在哪、做什么
  double _playhead = 0;
  double _speed = 1; // 真实时长（用户口径：按真实时间，配快进）

  // ---- 录像（最后一步：按时间轴逐帧渲染 → ffmpeg 合成 mp4）----
  bool _recording = false;
  double _recordProgress = 0;
  bool _cancelRecord = false;
  String? _recordMessage;
  String? _recordFile;

  static final Set<LogicalKeyboardKey> _moveKeys = <LogicalKeyboardKey>{
    LogicalKeyboardKey.keyW,
    LogicalKeyboardKey.keyA,
    LogicalKeyboardKey.keyS,
    LogicalKeyboardKey.keyD,
    LogicalKeyboardKey.keyQ,
    LogicalKeyboardKey.keyE,
    LogicalKeyboardKey.arrowUp,
    LogicalKeyboardKey.arrowDown,
    LogicalKeyboardKey.arrowLeft,
    LogicalKeyboardKey.arrowRight,
    LogicalKeyboardKey.shiftLeft,
    LogicalKeyboardKey.shiftRight,
  };

  @override
  void initState() {
    super.initState();
    _ticker = createTicker(_onTick)..start();
    _load();
  }

  @override
  void dispose() {
    _ticker.dispose();
    _repaint.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final lib = await PoseLibrary.load();
      // 打开面板时主动拉一次最新任务：state 里的 job 可能是旧快照（世界地图/房间几何是
      // 任务跑完之后才补上的），不主动拉就会一直提示"没有数据"
      Map<String, dynamic>? job = widget.state.job;
      final jobId = widget.state.jobId;
      if (jobId != null) {
        try {
          job = await widget.state.api.getJob(jobId) as Map<String, dynamic>;
        } catch (_) {
          // 拉不到就用手里这份
        }
      }
      final chapter = ChapterBuilder.build(job: job, lib: lib);
      if (!mounted) return;
      if (chapter == null) {
        // 报清楚缺哪一块：只说"没有数据"的话，下次还得靠猜（实测踩过）
        final world = job?['sceneMapWorld'];
        final layouts = job?['sceneLayouts'];
        final sceneCount = (world is Map ? world['places'] : null) is List
            ? (world!['places'] as List).length
            : 0;
        setState(() => _error = <String>[
              '搭不出 3D 现场，缺这些：',
              '· 任务数据：${job == null ? "没拿到（jobId=${widget.state.jobId ?? "无"}）" : "有"}',
              '· 世界地图：${world == null ? "缺（任务跑到 P1 时生成）" : "$sceneCount 个场景"}',
              '· 房间几何：${layouts == null ? "缺（手动跑 scripts/gen-scene-layouts.mjs 生成）" : "有"}',
              '· 分段：${(job?['segments'] as List?)?.length ?? 0} 段',
            ].join('\n'));
        return;
      }
      _chapter = chapter;
      // 人形底模（开源 Mixamo Xbot）：加载到了就用它画人，没有就退回胶囊人
      final mesh = await CharacterMesh.load();
      if (mesh != null) chapter.scene.attachCharacterMesh(mesh);
      // 道具底模（开源 Quaternius CC0 素材）：有就用底模画家具，没有就退回部件拼装低模
      final propMeshes = await PropMeshLibrary.load();
      if (propMeshes != null) chapter.scene.attachPropMeshes(propMeshes);
      chapter.updateActors(0);
      _focusAll();
      _shotMode = true; // 打开面板默认按分镜看（拖一下视角就接管成自由相机）
      if (!mounted) return;
      setState(() {});
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '$e');
    }
  }

  /// 把相机拉到能看见整张地图的位置（手动定位 = 切回自由相机）
  void _focusAll() {
    final chapter = _chapter;
    if (chapter == null) return;
    _shotMode = false;
    final bounds = chapter.scene.bounds();
    _camera.eye = V3(
      bounds.center.x + bounds.radius * 0.45,
      bounds.radius * 0.85,
      bounds.center.z + bounds.radius * 1.35,
    );
    _camera.pitchDeg = -26;
    _camera.yawDeg = 180;
    _repaint.value += 1;
  }

  void _jumpTo(PrevizRoom room) {
    _shotMode = false;
    _camera.eye = room.toWorld(V3(0, 1.7, room.depth / 2 + math.max(4.0, room.depth * 0.7)));
    _camera.yawDeg = 180;
    _camera.pitchDeg = -6;
    _repaint.value += 1;
  }

  void _onTick(Duration elapsed) {
    final dt = _last == Duration.zero ? 0.0 : (elapsed - _last).inMicroseconds / 1e6;
    _last = elapsed;
    final chapter = _chapter;
    if (chapter == null) return;

    if (_playing) {
      _playhead += dt * _speed;
      if (_playhead >= chapter.totalSeconds) _playhead = 0; // 走完循环重播
    }
    // 角色位置/动作/朝向全部由"当前剧情时间"决定（不是按米数积分）
    chapter.updateActors(_playhead);

    // 分镜模式：机位由当前这一镜决定（每帧重算 → 时间码一到就切镜）
    if (_shotMode) {
      final camera = _shotCameraAt(chapter, _playhead);
      if (camera != null) _camera.apply(camera);
      _repaint.value += 1;
      return;
    }

    final fast = _pressed.contains(LogicalKeyboardKey.shiftLeft) ||
        _pressed.contains(LogicalKeyboardKey.shiftRight);
    final forward = (_pressed.contains(LogicalKeyboardKey.keyW) ||
            _pressed.contains(LogicalKeyboardKey.arrowUp)
        ? 1.0
        : 0.0) -
        (_pressed.contains(LogicalKeyboardKey.keyS) || _pressed.contains(LogicalKeyboardKey.arrowDown)
            ? 1.0
            : 0.0);
    final strafe = (_pressed.contains(LogicalKeyboardKey.keyD) ||
            _pressed.contains(LogicalKeyboardKey.arrowRight)
        ? 1.0
        : 0.0) -
        (_pressed.contains(LogicalKeyboardKey.keyA) || _pressed.contains(LogicalKeyboardKey.arrowLeft)
            ? 1.0
            : 0.0);
    final lift = (_pressed.contains(LogicalKeyboardKey.keyE) ? 1.0 : 0.0) -
        (_pressed.contains(LogicalKeyboardKey.keyQ) ? 1.0 : 0.0);
    if (forward != 0 || strafe != 0 || lift != 0) {
      _camera.move(forward: forward, strafe: strafe, lift: lift, meters: (fast ? 12.0 : 4.0) * dt);
    }
    _repaint.value += 1;
  }

  /// 当前这一镜（某一时刻）该用哪台机位；没有分镜数据就返回 null（保持自由相机）
  PrevizCamera? _shotCameraAt(ChapterScene chapter, double seconds) {
    final shot = chapter.shotAt(seconds);
    if (shot == null) return null;
    return _director.cameraFor(
      shot: shot,
      scene: chapter.scene,
      seconds: seconds,
      throughWall: _cameraThroughWall,
    );
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    final key = event.logicalKey;
    if (!_moveKeys.contains(key)) return KeyEventResult.ignored;
    if (event is KeyDownEvent || event is KeyRepeatEvent) {
      _pressed.add(key);
    } else if (event is KeyUpEvent) {
      _pressed.remove(key);
    }
    return KeyEventResult.handled;
  }

  void _replay() {
    final chapter = _chapter;
    if (chapter == null) return;
    _playhead = 0;
    chapter.updateActors(0);
    setState(() => _playing = true);
    _repaint.value += 1;
  }

  /// 秒 → mm:ss
  String _clock(double seconds) {
    final total = seconds.clamp(0, 36000).round();
    final m = (total ~/ 60).toString().padLeft(2, '0');
    final s = (total % 60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  /// 录像：按**剧情时间轴**逐帧渲染，RGB 数据直接喂给 ffmpeg（不留中间图片）。
  /// 分镜模式＝按分镜逐镜切镜出片（每镜一个机位，按时间码切）；自由相机模式＝用你调好的机位。
  Future<void> _record({bool onlyCurrentSegment = false}) async {
    final chapter = _chapter;
    if (chapter == null || _recording) return;
    final slot = chapter.segments.isEmpty ? null : chapter.segments[chapter.segmentIndexAt(_playhead)];
    final startSec = onlyCurrentSegment && slot != null ? slot.startSec : 0.0;
    final endSec = onlyCurrentSegment && slot != null ? slot.endSec : chapter.totalSeconds;
    final useShots = _shotMode && chapter.shots.isNotEmpty;
    setState(() {
      _recording = true;
      _cancelRecord = false;
      _recordProgress = 0;
      _recordFile = null;
      _recordMessage = '录制中…';
    });
    final result = await recordPreviz(
      scene: chapter.scene,
      camera: useShots ? null : _camera.toCamera(),
      cameraAt: useShots
          ? (seconds) => _shotCameraAt(chapter, seconds) ?? _camera.toCamera()
          : null,
      renderer: _renderer,
      seek: chapter.updateActors,
      startSec: startSec,
      endSec: endSec,
      outPath: defaultPrevizOutput(widget.state.jobId ?? 'job'),
      onProgress: (progress, done, total) {
        if (!mounted) return;
        setState(() {
          _recordProgress = progress;
          _recordMessage = '录制中 $done/$total 帧';
        });
      },
      shouldCancel: () => _cancelRecord,
    );
    if (!mounted) return;
    setState(() {
      _recording = false;
      _recordProgress = 0;
      _recordMessage = result.message;
      _recordFile = result.file;
    });
    chapter.updateActors(_playhead); // 画面回到你当前的时间点
  }

  /// 导出 scene_plan：把"每镜要发生什么"（谁在场、在哪、什么动作/体位、什么镜头）落成 JSON。
  /// 它既是切镜依据的可核对版本，也是将来交给 AI 视频模型的接口。
  Future<void> _exportShotPlan() async {
    final chapter = _chapter;
    if (chapter == null) return;
    try {
      final path = defaultPrevizOutput(widget.state.jobId ?? 'job').replaceAll('.mp4', '.scene_plan.json');
      final payload = <String, dynamic>{
        'source': 'chapter previz scene_plan（客户端本地推导，不回写任务数据）',
        'totalSeconds': chapter.totalSeconds,
        'segments': chapter.shotPlans.map((plan) => plan.toJson()).toList(),
      };
      await File(path).writeAsString(const JsonEncoder.withIndent('  ').convert(payload));
      if (!mounted) return;
      setState(() => _recordMessage = 'scene_plan 已导出：$path');
    } catch (error) {
      if (!mounted) return;
      setState(() => _recordMessage = '导出失败：$error');
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_error != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(28),
          child: Text(_error!, textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.orangeAccent, fontSize: 13)),
        ),
      );
    }
    if (_chapter == null) {
      return const Center(child: CircularProgressIndicator());
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        _toolbar(),
        _timelineBar(),
        Expanded(
          child: Focus(
            autofocus: true,
            onKeyEvent: _onKey,
            child: _viewport(),
          ),
        ),
      ],
    );
  }

  /// 时间轴：按**分段真实时长**累计的进度条，可拖拽定位、显示当前段号与场景
  Widget _timelineBar() {
    final chapter = _chapter!;
    final total = math.max(1.0, chapter.totalSeconds);
    final slot = chapter.segments.isEmpty ? null : chapter.segments[chapter.segmentIndexAt(_playhead)];
    return Container(
      color: const Color(0xFF161A1F),
      padding: const EdgeInsets.symmetric(horizontal: 14),
      child: Row(
        children: <Widget>[
          SizedBox(
            width: 52,
            child: Text(_clock(_playhead),
                style: const TextStyle(fontSize: 12, color: Colors.white70, fontFamily: 'monospace')),
          ),
          Expanded(
            child: SliderTheme(
              data: SliderTheme.of(context).copyWith(trackHeight: 3),
              child: Slider(
                value: _playhead.clamp(0, total),
                max: total,
                onChanged: (value) {
                  _playhead = value;
                  chapter.updateActors(value);
                  setState(() {});
                  _repaint.value += 1;
                },
              ),
            ),
          ),
          SizedBox(
            width: 52,
            child: Text(_clock(total),
                style: const TextStyle(fontSize: 12, color: Colors.white38, fontFamily: 'monospace')),
          ),
          const SizedBox(width: 10),
          SizedBox(
            width: 340,
            child: Text(
              slot == null
                  ? ''
                  : '第 ${slot.index + 1}/${chapter.segments.length} 段 · ${slot.scene}${chapter.shotCountOf(slot.index) > 0 ? " · 镜 ${chapter.shotNumberAt(_playhead)}/${chapter.shotCountOf(slot.index)}" : ""}${slot.title.isEmpty ? "" : " · ${slot.title}"}',
              style: const TextStyle(fontSize: 12, color: Colors.white70),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          const SizedBox(width: 10),
          // 当前这一镜的摄影语言（分镜里写的，不是编的）
          SizedBox(
            width: 300,
            child: Text(
              _shotMode ? (chapter.shotAt(_playhead) == null
                  ? '没有分镜数据'
                  : '${chapter.shotAt(_playhead)!.cameraDesc}${chapter.shotAt(_playhead)!.lens.isEmpty ? "" : " · ${chapter.shotAt(_playhead)!.lens}"}') : '自由相机',
              style: const TextStyle(fontSize: 11, color: Colors.white38),
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ],
      ),
    );
  }

  Widget _toolbar() {
    final chapter = _chapter!;
    final rooms = chapter.roomByScene.values.toList();
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      color: const Color(0xFF1B1F24),
      child: Wrap(
        spacing: 10,
        runSpacing: 8,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: <Widget>[
          IconButton(
            tooltip: _playing ? '暂停' : '播放',
            onPressed: () => setState(() => _playing = !_playing),
            icon: Icon(_playing ? Icons.pause : Icons.play_arrow, size: 18),
          ),
          _chipButton('重播', _replay, icon: Icons.replay),
          const Text('快进', style: TextStyle(fontSize: 12, color: Colors.white70)),
          SizedBox(
            width: 84,
            child: DropdownButton<double>(
              value: _speed,
              isDense: true,
              isExpanded: true,
              items: const <double>[1, 2, 4, 8]
                  .map((value) => DropdownMenuItem<double>(
                        value: value,
                        child: Text('${value.toInt()}×', style: const TextStyle(fontSize: 12)),
                      ))
                  .toList(),
              onChanged: (value) => setState(() => _speed = value ?? 1),
            ),
          ),
          _chipButton(_shotMode ? '镜头：分镜' : '镜头：自由', () {
            setState(() => _shotMode = !_shotMode);
          }, icon: _shotMode ? Icons.videocam : Icons.pan_tool_alt),
          SizedBox(
            height: 30,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Checkbox(
                  value: _cameraThroughWall,
                  visualDensity: VisualDensity.compact,
                  materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  onChanged: (v) => setState(() => _cameraThroughWall = v ?? false),
                ),
                const Text('相机可穿墙', style: TextStyle(fontSize: 12, color: Colors.white70)),
              ],
            ),
          ),
          _chipButton('全图', _focusAll, icon: Icons.map_outlined),
          // ---- 录像（最后一步：按时间轴出预演片）----
          if (_recording) ...<Widget>[
            SizedBox(
              width: 150,
              child: LinearProgressIndicator(value: _recordProgress, minHeight: 6),
            ),
            Text(_recordMessage ?? '录制中',
                style: const TextStyle(fontSize: 12, color: Colors.orangeAccent)),
            _chipButton('停止', () => setState(() => _cancelRecord = true), icon: Icons.stop),
          ] else ...<Widget>[
            _chipButton('录整片', () => _record(), icon: Icons.videocam_outlined),
            _chipButton('录本段', () => _record(onlyCurrentSegment: true), icon: Icons.movie_outlined),
            if (chapter.shotPlans.isNotEmpty)
              _chipButton('导出分镜计划', _exportShotPlan, icon: Icons.data_object_outlined),
            if (_recordMessage != null)
              Text(_recordMessage!,
                  style: const TextStyle(fontSize: 12, color: Colors.white70)),
            if (_recordFile != null)
              _chipButton(
                '打开视频',
                () => Process.run('explorer', <String>['/select,', _recordFile!]),
                icon: Icons.folder_open,
              ),
          ],
          ...rooms.take(8).map((room) => _chipButton(room.name, () => _jumpTo(room))),
          Text(
            chapter.region.isEmpty ? '' : chapter.region,
            style: const TextStyle(fontSize: 12, color: Colors.white38),
          ),
          const Text('WASD 移动 · QE 升降 · Shift 加速 · 拖拽转头 · 滚轮前后推',
              style: TextStyle(fontSize: 11, color: Colors.white38)),
          if (chapter.scene.routeIssues().isNotEmpty)
            Text(
              '⚠ ${chapter.scene.routeIssues().join('；')}',
              style: const TextStyle(fontSize: 11, color: Colors.orangeAccent),
            ),
        ],
      ),
    );
  }

  Widget _chipButton(String label, VoidCallback onTap, {IconData? icon}) => OutlinedButton.icon(
        onPressed: onTap,
        icon: icon == null ? const SizedBox.shrink() : Icon(icon, size: 14),
        label: Text(label, style: const TextStyle(fontSize: 12), overflow: TextOverflow.ellipsis),
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(48, 28),
          padding: const EdgeInsets.symmetric(horizontal: 10),
          side: const BorderSide(color: Colors.white24),
        ),
      );

  Widget _viewport() {
    return Listener(
      onPointerSignal: (event) {
        if (event is PointerScrollEvent) {
          final (f, _) = _camera.basis;
          _camera.eye = _camera.eye + f * (event.scrollDelta.dy * 0.02);
          _repaint.value += 1;
        }
      },
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onPanUpdate: (details) {
          // 分镜模式下手动拖视角 = 接管相机（切回自由相机）
          if (_shotMode) {
            setState(() => _shotMode = false);
          }
          _camera.yawDeg -= details.delta.dx * 0.28;
          _camera.pitchDeg = (_camera.pitchDeg - details.delta.dy * 0.22).clamp(-85.0, 85.0);
          _repaint.value += 1;
        },
        child: CustomPaint(
          painter: _PrevizPainter(
            scene: _chapter!.scene,
            camera: _camera,
            renderer: _renderer,
            repaint: _repaint,
            keepCameraInside: !_cameraThroughWall,
          ),
          size: Size.infinite,
        ),
      ),
    );
  }
}

class _PrevizPainter extends CustomPainter {
  _PrevizPainter({
    required this.scene,
    required this.camera,
    required this.renderer,
    required this.repaint,
    required this.keepCameraInside,
  }) : super(repaint: repaint);

  final PrevizScene scene;
  final _FreeCamera camera;
  final PrevizRenderer renderer;
  final ValueNotifier<int> repaint;

  /// 相机不许穿墙（拍屋内时用）；关掉就是可以穿（角色出门这类镜头要用）
  final bool keepCameraInside;

  @override
  void paint(Canvas canvas, Size size) {
    // 视口裁剪：不加这一句，近处物体投影到画面外的顶点会被画到工具栏/按钮上面去（实测过）
    canvas.clipRect(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, Paint()..color = const Color(0xFF12161A));

    final cam = camera.toCamera();
    if (keepCameraInside) {
      scene.keepCameraInside(cam);
    }
    renderer.render(canvas, size, PrevizRenderInput(camera: cam, solids: scene.solids()));
    // 名字标签 / 场景标签 / 小地图只给操作看；录像走 recordPreviz（那条路不画这些）
    _drawNameTags(canvas, size, cam);
    _drawSceneLabels(canvas, size, cam);
    drawMinimap(canvas: canvas, viewport: size, scene: scene, camera: cam);
  }

  /// 人物名字标签：吊在头顶上方
  void _drawNameTags(Canvas canvas, Size size, PrevizCamera cam) {
    for (final actor in scene.actors) {
      if (actor.hidden) continue;
      final top = actor.posture == PrevizPosture.standing
          ? actor.position + V3(0, actor.heightMeters + 0.32, 0)
          : actor.position + V3(0, actor.surfaceY + 0.55, 0);
      _text(canvas, size, cam, top, actor.name, Color(actor.color), 12);
    }
  }

  /// 场景名标签：吊在房间上方，方便对照"这一段在哪儿"
  void _drawSceneLabels(Canvas canvas, Size size, PrevizCamera cam) {
    for (final room in scene.rooms) {
      final top = room.worldOffset + V3(0, room.height + 1.1, 0);
      _text(canvas, size, cam, top, room.name, const Color(0x99B9C7D2), 11);
    }
  }

  void _text(Canvas canvas, Size size, PrevizCamera cam, V3 world, String label, Color color, double fontSize) {
    final view = cam.toView(world);
    if (view.z >= -cam.near) return;
    final p = cam.project(view, size.width, size.height);
    final painter = TextPainter(
      text: TextSpan(
        text: label,
        style: TextStyle(fontSize: fontSize, color: color, fontWeight: FontWeight.w600),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    painter.paint(canvas, Offset(p.x - painter.width / 2, p.y - painter.height));
  }

  @override
  bool shouldRepaint(covariant _PrevizPainter old) => true;
}
