// 0.7.8 URL 编码口径（用户报「资产集/任务里的图都不能预览」）——**真跑验证**：
//   ① URL 构造：逐段编码（保留 '/'），中文/特殊字符不残留原文；query 也编码；
//   ② 真拉中文名图：用 ① 构造的 URL 真请求 /media 与 /api/assets/<id>/file，断言 200 且字节数与磁盘一致；
//   ③ 远端一致性：base 换成 100.126.7.11 时 URL 指向该 host，且不残留 127.0.0.1；
//
// 说明（如实）：Dart 的 `Uri.parse` / `Uri.base.resolve` 会把非 ASCII 自动做 UTF-8 百分号编码，
// 因此「中文文件名」本身在很多路径上也能取到；逐段编码真正防的是**文件名里合法、URL 里有特殊含义**的
// 字符（空格 / `#` / `?` / `%` / `&` …）被当成分隔符。② 同时证明本机服务端对该口径取图为 200。
//
// 注意：本文件**不含 `testWidgets`**——否则 flutter_test 会全局接管 HttpClient，把真请求替换成 400 桩。
// 「图片加载失败如实显示」的组件测试单独放在 `image_failure_test.dart`。
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import 'package:xiaoshuo_v2_client/api.dart';

const _base = String.fromEnvironment('V2_BASE', defaultValue: 'http://127.0.0.1:8790');
const _remote = 'http://100.126.7.11:8790';
const _dataDir = r'e:\autoxiaoshuo\v2\data';

Future<bool> _reachable(String base) async {
  try {
    await Api(base).jobs();
    return true;
  } catch (_) {
    return false;
  }
}

void main() {
  // ───────── ① URL 编码单测（不联网）─────────
  test('① mediaUrl：逐段编码、保留分隔符、不残留未编码中文', () {
    final api = Api(_base);
    final u = api.mediaUrl('t5-live', 'images/character-老周.png');
    // ignore: avoid_print
    print('[①] mediaUrl = $u');
    expect(u.contains('/media/t5-live/images/'), isTrue, reason: '必须保留 / 作为分隔符');
    expect(u.endsWith('character-%E8%80%81%E5%91%A8.png'), isTrue);
    expect(u.contains('老周'), isFalse, reason: '不得残留未编码中文');
    // 已 ASCII 的文件名保持原样
    final v = api.mediaUrl('t5-live', 'segments/1/video.final.mp4');
    expect(v, '$_base/media/t5-live/segments/1/video.final.mp4');
    // 用户点名的素材名（汤叔-卖汤老头）
    final t = api.mediaUrl('t5-live', 'uploads/汤叔-卖汤老头.png');
    // ignore: avoid_print
    print('[①] tangshu  = $t');
    expect(t.contains('汤叔'), isFalse);
    expect(t.contains('%E6%B1%A4%E5%8F%94-%E5%8D%96%E6%B1%A4%E8%80%81%E5%A4%B4.png'), isTrue);
    // 其它中文名（资产集素材名/场景名）同样编码
    final s = api.mediaUrl('t5-live', 'images/scene-修表摊棚子.png');
    // ignore: avoid_print
    print('[①] scene    = $s');
    expect(s.contains('修表摊棚子'), isFalse);
    expect(s.contains('%E4%BF%AE%E8%A1%A8%E6%91%8A%E6%A3%9A%E5%AD%90'), isTrue);
  });

  test('① 文件名里 URL 特殊字符（空格/#/?）被编码，不会切错路径', () {
    final api = Api(_base);
    final u = api.mediaUrl('job-x', 'images/a b#c?d.png');
    // ignore: avoid_print
    print('[①] special  = $u');
    expect(u.contains('a%20b%23c%3Fd.png'), isTrue);
    // 解析回来：path 段还原为原文件名，且不再有 fragment/query
    final parsed = Uri.parse(u);
    expect(parsed.fragment, isEmpty);
    expect(parsed.query, isEmpty);
    expect(parsed.pathSegments.last, 'a b#c?d.png');
  });

  test('① assetFileUrl / downloadUrl / downloadAllUrl / mediaInfoUrl 都编码', () {
    final api = Api(_base);
    final asset = api.assetFileUrl('asset-a4649845');
    final assetDl = api.assetFileUrl('asset-a4649845', download: true);
    final dl = api.downloadUrl('t5-live', 1);
    final dlDraft = api.downloadUrl('t5-live', 2, tier: 'draft');
    final all = api.downloadAllUrl('t5-live');
    final mi = api.mediaInfoUrl('t5-live', 'images/character-老周.png');
    // ignore: avoid_print
    print('[①] asset    = $asset');
    // ignore: avoid_print
    print('[①] dl       = $dl');
    // ignore: avoid_print
    print('[①] mediaInfo= $mi');
    expect(asset, '$_base/api/assets/asset-a4649845/file');
    expect(assetDl, '$_base/api/assets/asset-a4649845/file?download=1');
    expect(dl, '$_base/api/jobs/t5-live/download?segment=1&tier=final');
    expect(dlDraft, '$_base/api/jobs/t5-live/download?segment=2&tier=draft');
    // 打包默认档已改为 auto（全部已出片子：正片优先、只有草稿的段含草稿）。
    expect(all, '$_base/api/jobs/t5-live/download/all?tier=auto');
    // mediainfo 的 query 值也编码，且能被解析还原
    expect(mi, contains('?path=images%2Fcharacter-%E8%80%81%E5%91%A8.png'));
    expect(mi.contains('老周'), isFalse);
    expect(Uri.parse(mi).queryParameters['path'], 'images/character-老周.png');
  });

  // ───────── ③ 远端一致性（不联网）─────────
  test('③ base 换成远端时，构造出的 URL 指向该 host（不残留默认 127.0.0.1）', () {
    final api = Api(_remote);
    final u = api.mediaUrl('t5-live', 'images/character-老周.png');
    final a = api.assetFileUrl('asset-a4649845');
    final d = api.downloadUrl('t5-live', 1);
    final mi = api.mediaInfoUrl('t5-live', 'images/character-老周.png');
    // ignore: avoid_print
    print('[③] remote media = $u');
    // ignore: avoid_print
    print('[③] remote asset = $a');
    for (final url in [u, a, d, mi]) {
      expect(Uri.parse(url).host, '100.126.7.11', reason: '必须用配置的 base');
      expect(url.contains('127.0.0.1'), isFalse, reason: '不得残留默认 host');
    }
  });

  // ───────── ② 真拉中文名图（联网；服务端不可达则如实跳过）─────────
  test('② 真请求 /media 中文名图：HTTP 200 且字节数与磁盘一致', () async {
    if (!await _reachable(_base)) {
      // ignore: avoid_print
      print('[②] 跳过：服务端 $_base 不可达（先起 v2 服务端再跑本文件）');
      return;
    }
    final fixture = File('$_dataDir\\t5-live\\images\\character-老周.png');
    if (!fixture.existsSync()) {
      // 如实跳过：本机没有 t5-live 夹具（该任务已被清理）——不是取图失败，是"没有可测的样本"。
      // ignore: avoid_print
      print('[②] 跳过：夹具不存在 ${fixture.path}（该任务已清理；有 t5-live 时本断言仍可跑）');
      return;
    }
    final api = Api(_base);
    final rel = 'images/character-老周.png';
    final url = api.mediaUrl('t5-live', rel);
    final res = await http.get(Uri.parse(url));
    final onDisk = fixture.lengthSync();
    // ignore: avoid_print
    print('[②] media  $url -> HTTP ${res.statusCode}，bytes=${res.bodyBytes.length}，磁盘=$onDisk');
    expect(res.statusCode, 200);
    expect(res.bodyBytes.length, onDisk);
    expect(onDisk, greaterThan(0));
  });

  test('② 真请求 /api/assets/<中文名素材 id>/file：HTTP 200 且字节数一致', () async {
    if (!await _reachable(_base)) {
      // ignore: avoid_print
      print('[②] 跳过：服务端 $_base 不可达');
      return;
    }
    final api = Api(_base);
    final lib = await api.libraryAssets();
    // 找一条**名称含中文**的素材（用户报的「资产集」里的中文名素材）
    final item = lib.items.firstWhere(
      (a) => a.name.runes.any((r) => r > 0x7f),
      orElse: () => throw StateError('素材库里没有中文名素材，无法验证'),
    );
    final url = api.assetFileUrl(item.id);
    final res = await http.get(Uri.parse(url));
    final onDisk = File('${lib.dir}\\${item.id}\\${item.filename}').lengthSync();
    // ignore: avoid_print
    print('[②] asset  name="${item.name}" id=${item.id} url=$url -> HTTP ${res.statusCode}，bytes=${res.bodyBytes.length}，磁盘=$onDisk');
    expect(res.statusCode, 200);
    expect(res.bodyBytes.length, onDisk);
    expect(res.bodyBytes.length, item.bytes);
  });
}
