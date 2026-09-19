// 预演录像：把 3D 预演按**剧情时间轴**渲染成 mp4。
//
// 做法：逐帧用 Flutter 的 Canvas 画（和面板里看到的是同一套渲染），把每帧的 RGBA 直接
// 写进 ffmpeg 的 stdin —— **不落中间图片**（否则 1280×720×几千帧要好几 GB）。
// 画面是纯净的：不含名字标签、场景标签、小地图（那些是给操作看的）。
import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import 'previz_math.dart';
import 'previz_painter.dart';
import 'previz_scene.dart';

/// 画一帧预演画面（纯净版：无标签、无小地图）
void paintPrevizFrame(
  Canvas canvas,
  Size size, {
  required PrevizScene scene,
  required PrevizCamera camera,
  required PrevizRenderer renderer,
}) {
  canvas.drawRect(Offset.zero & size, Paint()..color = const Color(0xFF12161A));
  renderer.render(canvas, size, PrevizRenderInput(camera: camera, solids: scene.solids()));
}

/// ffmpeg 位置：优先项目自带的（server/bin），其次 winget 装的，最后交给 PATH
String findFfmpeg() {
  final candidates = <String>[
    r'e:\autoxiaoshuo\server\bin\ffmpeg.exe',
    r'C:\Users\selin\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.0.1-full_build\bin\ffmpeg.exe',
  ];
  for (final path in candidates) {
    if (File(path).existsSync()) return path;
  }
  return 'ffmpeg';
}

class RecordResult {
  const RecordResult({required this.ok, required this.message, this.file});

  final bool ok;
  final String message;
  final String? file;
}

/// 录制 [startSec, endSec) 这段剧情，输出 mp4。
///
/// [seek] 按剧情时间摆放所有角色（录像必须用它推进，位置才和面板一致）；
/// [cameraAt] 按剧情时间给机位 —— **按分镜逐镜切镜**走这条（每镜一个机位，按时间码切）；
/// 传了它就忽略固定的 [camera]（[camera] 是"自由相机录一段"的用法）。
/// [onProgress] 进度回调（0—1）；[shouldCancel] 返回 true 时提前结束（停止按钮）。
Future<RecordResult> recordPreviz({
  required PrevizScene scene,
  PrevizCamera? camera,
  required PrevizRenderer renderer,
  required void Function(double seconds) seek,
  required double startSec,
  required double endSec,
  required String outPath,
  PrevizCamera Function(double seconds)? cameraAt,
  int fps = 12,
  int width = 1280,
  int height = 720,
  void Function(double progress, int done, int total)? onProgress,
  bool Function()? shouldCancel,
}) async {
  if (camera == null && cameraAt == null) {
    return const RecordResult(ok: false, message: '录像失败：没有机位');
  }
  final frameCount = math.max(1, ((endSec - startSec) * fps).ceil());
  Process? process;
  try {
    process = await Process.start(findFfmpeg(), <String>[
      '-nostdin',
      '-loglevel', 'error',
      '-y',
      '-f', 'rawvideo',
      '-pixel_format', 'rgba',
      '-video_size', '${width}x$height',
      '-framerate', '$fps',
      '-i', 'pipe:0',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', '20',
      '-movflags', '+faststart',
      outPath,
    ]);
    // **必须把 ffmpeg 的输出读掉**：不读的话管道写满，ffmpeg 就不走了 —— 表现为"点录像没反应"
    // （实测卡死在这里，画布那一步是好的）
    unawaited(process.stdout.drain<void>());
    unawaited(process.stderr.drain<void>());
    final sink = process.stdin;
    final size = Size(width.toDouble(), height.toDouble());
    for (var i = 0; i < frameCount; i += 1) {
      if (shouldCancel?.call() ?? false) {
        await sink.close();
        await process.exitCode;
        return const RecordResult(ok: false, message: '已取消');
      }
      final seconds = startSec + i / fps;
      seek(seconds);
      // 机位：按分镜逐镜切（cameraAt），或整段用同一个自由相机
      final frameCamera = cameraAt?.call(seconds) ?? camera!;
      final recorder = ui.PictureRecorder();
      final canvas = Canvas(recorder);
      paintPrevizFrame(canvas, size, scene: scene, camera: frameCamera, renderer: renderer);
      final picture = recorder.endRecording();
      final image = await picture.toImage(width, height);
      final data = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
      image.dispose();
      picture.dispose();
      if (data != null) sink.add(data.buffer.asUint8List());
      if (onProgress != null && i % 4 == 0) onProgress(i / frameCount, i, frameCount);
    }
    await sink.close();
    final code = await process.exitCode;
    if (code != 0) {
      return RecordResult(ok: false, message: 'ffmpeg 退出码 $code');
    }
    final file = File(outPath);
    if (!file.existsSync() || file.lengthSync() < 1024) {
      return const RecordResult(ok: false, message: '输出文件异常（没写出来）');
    }
    return RecordResult(ok: true, message: '录好了', file: outPath);
  } catch (error) {
    return RecordResult(ok: false, message: '录像失败：$error');
  }
}

/// 默认输出路径：优先「视频」目录，其次临时目录
String defaultPrevizOutput(String jobId) {
  final home = Platform.environment['USERPROFILE'] ?? Directory.systemTemp.path;
  final videos = Directory('$home\\Videos');
  final dir = videos.existsSync() ? videos : Directory.systemTemp;
  final stamp = DateTime.now().toIso8601String().replaceAll(RegExp(r'[:.]'), '-').substring(0, 19);
  return '${dir.path}\\h3previz_${jobId}_$stamp.mp4';
}
