// 0.7.9 段参考图**端到端真跑**（本文件**不含 testWidgets**——否则 flutter_test 会把 HttpClient 换成 400 桩，
// 真请求就没了；这条约定与 url_encoding_test.dart 一致）。
//
// 断言（用真实服务端 + 真实素材图，不是假路径）：
//   ① 复刻 t5-live 第 1 段的形状：`refs.json` 的 `file` 为空、`imageId` 失效（enrich 时刻的快照），
//      但三张表里已有 `image.file` → `GET /api/jobs/<id>`（服务端 state.segmentStatus **按 name 回表解析**）
//      必须给出**真实 file** 且 `ready:true`（证明客户端段视图的数据源不依赖那个快照字段）；
//   ② 用 ① 拿到的真实 URL 真请求 `/media`（中文名逐段编码）→ 200 且字节数与磁盘一致（贴状态码/字节数）；
//   ③ 真请求一个不存在的图 → 404（"加载失败"侧）。
//
// 依赖：先起 v2 服务端（默认 127.0.0.1:8790，可用 --dart-define=V2_BASE=... 改）。服务端不可达 → 如实跳过（打印原因）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/models.dart';

const _base = String.fromEnvironment('V2_BASE', defaultValue: 'http://127.0.0.1:8790');
const _dataDir = r'e:\autoxiaoshuo\v2\data';
const _job = 'job-refs-live-test';

Future<bool> _reachable(String base) async {
  try { await Api(base).jobs(); return true; } catch (_) { return false; }
}

// 找一张**真实**素材图（资产集里目录安全、可复制；内容不判）。没有就如实抛（调用方跳过）。
File _anyAssetPng() {
  final dir = Directory('$_dataDir\\_assets');
  final pngs = dir.listSync(recursive: true).whereType<File>().where((f) => f.path.toLowerCase().endsWith('.png')).toList();
  if (pngs.isEmpty) throw StateError('素材库 _assets 里没有 png，无法做真图请求');
  return pngs.first;
}

// 复刻"enrich 早于出图"的形状：refs.json 的 file 空、imageId 失效；表里已有 image.file。
void _provision() {
  final root = '$_dataDir\\$_job';
  Directory(root).createSync(recursive: true);
  Directory('$root\\images').createSync(recursive: true);
  Directory('$root\\segments\\1').createSync(recursive: true);
  final png = _anyAssetPng();
  final dest = File('$root\\images\\character-老周.png');
  if (!dest.existsSync()) png.copySync(dest.path);

  File('$root\\roles.json').writeAsStringSync(jsonEncode({
    'characters': [
      {'name': '老周', 'image': {'id': 'character-老周', 'kind': '角色参考图', 'usage': 'x', 'file': 'images/character-老周.png'}},
    ],
  }));
  File('$root\\scenes.json').writeAsStringSync(jsonEncode({'scenes': []}));
  File('$root\\props.json').writeAsStringSync(jsonEncode({'props': []}));
  File('$root\\segments.json').writeAsStringSync(jsonEncode({
    'segments': [{'index': 1, 'startUnit': 1, 'endUnit': 3, 'scene': '修表摊棚子', 'title': 't', 'summary': 's', 'estSeconds': 15}],
  }));
  File('$root\\segments\\1\\prompt.h3.txt').writeAsStringSync('subject_definitions：测试\n');
  // refs.json 的 file 为空、imageId 失效（与实测 t5-live 第 1 段一致：role-youngwoman 已不等于表里的 character-年轻女人）
  File('$root\\segments\\1\\refs.json').writeAsStringSync(jsonEncode({
    'segment': 1, 'scene': '修表摊棚子',
    'refs': [{'name': '老周', 'type': 'character', 'usage': 'x', 'imageId': 'role-laozhou', 'file': ''}],
    'missing': [], 'notes': '', 'issues': [], 'continuity': null,
  }));
}

void _cleanup() {
  final dir = Directory('$_dataDir\\$_job');
  if (dir.existsSync()) dir.deleteSync(recursive: true);
}

void main() {
  test('② 段参考图端到端：refs.json 的 file 空 → /api/jobs 按 name 回表解析出真实 file → /media 真请求 200', () async {
    if (!await _reachable(_base)) {
      // ignore: avoid_print
      print('[②] 跳过：服务端 $_base 不可达（先起 v2 服务端再跑本文件）');
      return;
    }
    _cleanup();
    _provision();
    try {
      final api = Api(_base);
      // 目标服务端若与本机不是同一份数据（看不到刚创建的测试任务）→ 如实跳过，不伪装失败。
      Job? job;
      try {
        job = await api.job(_job);
      } on ApiException catch (e) {
        // ignore: avoid_print
        print('[②] 跳过：目标服务端 $_base 看不到本机创建的测试任务 $_job（$e）——请用 --dart-define=V2_BASE= 指向本机 v2 服务端');
        return;
      }
      final images = job.segments.single.images;
      expect(images, isNotEmpty, reason: '段视图数据源应给出该段引用的图');
      final img = images.first;
      // ignore: avoid_print
      print('[②] /api/jobs 解析：name=${img.name} imageId=${img.imageId} ready=${img.ready} file=${img.file}');
      expect(img.file, isNotEmpty, reason: 'refs.json 的 file 空，但服务端应按 name 回表解析出真实 file');
      expect(img.ready, isTrue, reason: '解析出的文件必须真实存在');

      // 真请求该 URL（中文名逐段编码）
      final url = api.mediaUrl(_job, img.file);
      final res = await http.get(Uri.parse(url));
      final onDisk = File('$_dataDir\\$_job\\${img.file.replaceAll('/', '\\')}').lengthSync();
      // ignore: avoid_print
      print('[②] media $url -> HTTP ${res.statusCode}，bytes=${res.bodyBytes.length}，磁盘=$onDisk');
      expect(res.statusCode, 200);
      expect(res.bodyBytes.length, onDisk);
      expect(onDisk, greaterThan(0));

      // ③ 真请求一个不存在的图 → 404（"加载失败"侧）
      final miss = await http.get(Uri.parse(api.mediaUrl(_job, 'images/不存在-xyz.png')));
      // ignore: avoid_print
      print('[③] 不存在图 -> HTTP ${miss.statusCode}');
      expect(miss.statusCode, 404);
    } finally {
      _cleanup();
    }
  });
}
