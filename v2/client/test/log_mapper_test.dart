// 运行日志翻译（log_mapper.dart）的断言 + 真实日志对照。
// 1) 用任务里点名的几条日志做单测：必须翻译成中文句子、默认不含原始字段名。
// 2) 读一条**真实** log.ndjson，把前若干条「原始 JSON → 中文句子」打印出来做人工核对（找不到就跳过）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:xiaoshuo_v2_client/log_mapper.dart';

void main() {
  test('翻译：call_agent 完成 → 中文句子', () {
    final l = translateLogLine({
      'type': 'call_agent', 'agent': 'roles', 'phase': 'done', 'round': 1,
      'output': 'roles.json', 'count': 2, 'skipped': 1, 'elapsedMs': 20546,
    });
    expect(l.headline, contains('角色提取'));
    expect(l.headline, contains('完成'));
    expect(l.headline, contains('20.5 秒'));
    expect(l.headline, isNot(contains('elapsedMs')));
    expect(l.headline, isNot(contains('{')));
  });

  test('翻译：出片失败 → 「第 1 段出片失败：…」', () {
    final l = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 1, 'phase': 'fail',
      'error': '参考图引用对不上：character:年轻女人（没有已生成的参考图）',
    });
    expect(l.headline, startsWith('第 1 段出片失败'));
    expect(l.headline, contains('参考图引用对不上'));
  });

  test('翻译：总控动作 → 「总控第 3 轮：并发出 N 个动作 —— …」', () {
    final l = translateLogLine({
      'type': 'conductor', 'phase': 'action', 'turn': 3, 'say': '继续推进',
      'done': false,
      'calls': [
        {'tool': 'call_media', 'args': {'kind': 'image', 'type': 'prop', 'name': '工牌'}},
        {'tool': 'call_media', 'args': {'kind': 'video', 'segment': 1, 'tier': 'final'}},
      ],
    });
    expect(l.headline, contains('总控第 3 轮'));
    expect(l.headline, contains('并发出 2 个动作'));
    expect(l.headline, contains('工牌'));
    expect(l.headline, contains('第 1 段'));
    expect(l.headline, contains('正片档'));
  });

  test('翻译：选节点（回退）→ 如实写出「已回退到 X，原因 Y」', () {
    final l = translateLogLine({
      'type': 'compute', 'phase': 'select', 'role': 'final', 'roleLabel': '出片·正片档', 'ok': true, 'idle': true,
      'node': {'id': 'node-1', 'name': '默认算力节点', 'baseUrl': 'http://127.0.0.1:8188'},
      'note': '没有任何节点声明「出片·正片档」角色（该角色组为空）——已回退到「默认算力节点」，原因：没有节点承担该角色',
    });
    expect(l.headline, contains('选节点'));
    expect(l.detail, contains('已回退到'));
    expect(l.detail, contains('原因'));
  });

  test('翻译：认不出的类型如实标记，不假装看懂', () {
    final l = translateLogLine({'type': 'some-new-type', 'foo': 1});
    expect(l.headline, contains('未识别的日志类型'));
    expect(l.hasRaw, isTrue);
  });

  test('翻译：当轮输入被裁剪（facts-trimmed）→ 人话写明省了多少、全文在哪', () {
    final l = translateLogLine({
      'type': 'facts-trimmed', 'agent': 'enrich', 'round': 1,
      'contextChars': 65536, 'turnCharsAfterTrim': 52034,
      'factsCharsBefore': 188924, 'factsCharsAfter': 51958, 'stillOver': false,
      'trims': [
        {'path': 'script.json', 'omitted': 'script.json 全文 → 摘要+路径', 'charsBefore': 100242, 'charsAfter': 164, 'omittedChars': 100078},
        {'path': 'segments.json', 'omitted': 'segments.json 全文 → 摘要+路径', 'charsBefore': 37055, 'charsAfter': 167, 'omittedChars': 36888},
      ],
    });
    expect(l.headline, contains('超上限'));
    expect(l.headline, contains('script.json'));
    expect(l.headline, contains('摘要+路径'));
    expect(l.headline, contains('136966')); // 省下的总字符数
    expect(l.headline, isNot(contains('omittedChars')));
    expect(l.detail, contains('read_file 读取 script.json'));
  });

  test('翻译：当轮输入超上限如实停下（budgetStop）→ 写明未发出 + 详情在 detail', () {
    final l = translateLogLine({
      'type': 'session-turn', 'agent': 'enrich', 'round': 1, 'ok': false, 'budgetStop': true,
      'contextChars': 65536, 'turnCharsBefore': 300107,
      'error': '本轮输入超出上下文上限，如实停下并升级（未发送该请求）：需要 300107 字符 / 上限 65536 字符。',
    });
    expect(l.headline, contains('超上下文上限'));
    expect(l.headline, contains('如实停下'));
    expect(l.headline, contains('未把超限请求发出去'));
    expect(l.detail, contains('需要 300107 字符'));
  });

  test('翻译：出片完成带上「这次做了几步」的人话（pipelineNote：先正片定义再可选增强）', () {
    final both = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 1, 'tier': 'final', 'phase': 'done',
      'bytes': 5752894, 'durationSeconds': 15, 'elapsedMs': 120000,
      'pipelineNote': '正片档：1024×576、10 步；潜空间放大＝已启用（1.5×）；二次采样＝已启用（denoise 0.2）',
    });
    expect(both.headline, contains('第 1 段出片完成'));
    expect(both.headline, contains('正片档：1024×576、10 步'));
    expect(both.headline, contains('潜空间放大＝已启用（1.5×）'));
    final onlySecond = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 2, 'tier': 'final', 'phase': 'done',
      'bytes': 1000, 'durationSeconds': 15, 'elapsedMs': 1000,
      'pipelineNote': '正片档：1024×576、10 步；潜空间放大＝未启用；二次采样＝已启用（denoise 0.2）',
    });
    expect(onlySecond.headline, contains('潜空间放大＝未启用'));
    final none = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 3, 'tier': 'final', 'phase': 'done',
      'bytes': 1000, 'durationSeconds': 15, 'elapsedMs': 1000,
      'pipelineNote': '正片档：1024×576、10 步；潜空间放大＝未启用；二次采样＝未启用',
    });
    expect(none.headline, contains('潜空间放大＝未启用；二次采样＝未启用'));
  });

  test('翻译：出图完成带 SeedVR 放大状态（出图放大 ≠ 出片潜空间放大）', () {
    final off = translateLogLine({
      'type': 'call_media', 'kind': 'image', 'imageType': 'character', 'name': '老周', 'phase': 'done',
      'bytes': 1000, 'elapsedMs': 500,
      'sizeNote': 'SeedVR 放大已关闭，按设定尺寸直出（成图像素尺寸＝设定尺寸）',
    });
    expect(off.headline, contains('出图完成'));
    expect(off.headline, contains('SeedVR 放大已关闭'));
    expect(off.headline, isNot(contains('潜空间')));
  });

  test('时间格式化：同天 HH:mm / 跨天 MM-DD HH:mm / ISO 不再原样显示', () {
    final now = DateTime(2026, 10, 6, 15, 30);
    // 同一天 → HH:mm（不带时区、不带毫秒）
    expect(formatStamp('2026-10-06T09:05:00', now: now), '09:05');
    // 跨天 → MM-DD HH:mm
    expect(formatStamp('2026-10-05T23:59:59', now: now), '10-05 23:59');
    // 毫秒被去掉
    expect(formatStamp('2026-10-06T09:05:00.123', now: now), '09:05');
    // 带 Z/时区的 ISO 不再原样显示；形状只可能是 HH:mm 或 MM-DD HH:mm
    final iso = formatStamp('2026-10-06T04:12:33.123Z', now: now);
    expect(iso, isNot(contains('T')));
    expect(iso, isNot(contains('.')));
    expect(iso, isNot(contains('Z')));
    expect(iso, matches(RegExp(r'^(\d{2}-\d{2} )?\d{2}:\d{2}$')));
    // 空 → 空；认不出的串 → 原样（认不出就说认不出，不编假时间）
    expect(formatStamp(''), '');
    expect(formatStamp('不是时间'), '不是时间');
  });

  test('翻译：排队中 / 排队结束开始生成 → 排队与生成是两件事（v0.8.1）', () {
    final q = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 2, 'tier': 'final', 'phase': 'queue',
      'nodeName': '算力节点 2', 'note': '已进入节点队列：排队中（排在它前面还有任务/前序任务未完成）',
    });
    expect(q.headline, contains('排队中'));
    expect(q.headline, contains('算力节点 2'));
    final g = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 2, 'tier': 'final', 'phase': 'generating',
      'nodeName': '算力节点 2', 'queueMs': 360000,
    });
    expect(g.headline, contains('排队结束、开始生成'));
    expect(g.headline, contains('6.0 分钟'));
    // 完成事件带上「排队 → 生成」两段真实时长
    final d = translateLogLine({
      'type': 'call_media', 'kind': 'video', 'segment': 2, 'tier': 'final', 'phase': 'done',
      'bytes': 1000, 'durationSeconds': 15, 'elapsedMs': 5520000, 'queueMs': 360000, 'generationMs': 5400000,
    });
    expect(d.headline, contains('排队 6.0 分钟'));
    expect(d.headline, contains('生成 90 分钟'));
  });

  test('翻译：总控外部故障升级 → 中文句子（v0.8.1）', () {
    final l = translateLogLine({
      'type': 'conductor', 'phase': 'escalated', 'turn': 2, 'reason': '外部故障在短时间内重复',
      'error': '外部故障重复 2 次，如实停下并升级：\n- 哪台节点：算力节点 2（http://100.114.128.1:8188）',
    });
    expect(l.headline, contains('如实停下并升级'));
    expect(l.headline, contains('外部故障'));
  });

  test('真实日志对照：原始 JSON → 中文句子', () {
    final file = File('../data/t5-live/log.ndjson');
    if (!file.existsSync()) {
      // 真实日志不在（CI/换机）→ 如实跳过，不假装跑过
      // ignore: avoid_print
      print('[log_mapper_test] 跳过：找不到真实日志 ${file.absolute.path}');
      return;
    }
    final lines = file.readAsLinesSync().where((s) => s.trim().isNotEmpty).toList();
    expect(lines, isNotEmpty);
    // 每种 type 取一条打印对照
    final seen = <String>{};
    var printed = 0;
    for (final raw in lines) {
      final e = Map<String, dynamic>.from(jsonDecode(raw) as Map);
      final type = (e['type'] ?? '').toString();
      if (!seen.add('$type/${e['phase'] ?? ''}')) continue;
      final l = translateLogLine(e);
      // ignore: avoid_print
      print('--- [$type] 原始：${raw.length > 220 ? '${raw.substring(0, 220)}…' : raw}');
      // ignore: avoid_print
      print('    翻译：${l.headline.replaceAll('\n', ' / ')}${l.detail.isEmpty ? '' : ' ｜ ${l.detail.replaceAll('\n', ' / ')}'}');
      expect(l.headline.trim(), isNotEmpty);
      printed += 1;
      if (printed >= 14) break;
    }
    expect(printed, greaterThan(0));
  });
}
