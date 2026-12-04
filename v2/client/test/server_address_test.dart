// 服务端地址持久化（v2 客户端）新增断言：
//   · 默认地址：没保存过 → 回默认 http://127.0.0.1:8790，来源＝默认，并如实说明「未保存过地址」
//   · 保存后读回：保存一次 → 配置文件写入该地址 → 重新加载（模拟重启）读回一致
//   · 非法拒绝：'abc'、'127.0.0.1:8790'（无协议头）→ 拒绝保存并给出**具体原因**
//   · 最近使用列表：最近优先、去重、最多 5 条、可删单条
//   · 来源标注：默认 / 已保存
//   · 对话框：非法地址当场拒绝、显示原因、不保存
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';
import 'package:xiaoshuo_v2_client/server_address.dart';
import 'package:xiaoshuo_v2_client/widgets/connection_notice.dart';
import 'package:xiaoshuo_v2_client/widgets/server_address_dialog.dart';

Directory _tmp() => Directory.systemTemp.createTempSync('h3addr_');

void main() {
  // ───────── ① 默认地址（没保存过） ─────────
  test('默认地址：没保存过 → 回默认 + 来源＝默认 + 如实说明', () async {
    final dir = _tmp();
    final st = await loadServerAddress(dir);
    expect(st.current, kDefaultBase);
    expect(st.current, 'http://127.0.0.1:8790');
    expect(st.source, kSourceDefault);
    expect(st.recent, isEmpty);
    expect(st.note, contains('未保存过地址'));
    expect(sourceLabelOf(st.source), '默认');
    // 文件确实不存在（没凭空造配置）
    expect(await serverAddressFile(dir).exists(), isFalse);
    debugPrint('[verify-①默认] current=${st.current} source=${st.source} note=${st.note} 文件存在=${await serverAddressFile(dir).exists()}');
  });

  // ───────── ① 保存并重启仍生效 ─────────
  test('保存后读回：写入配置文件；模拟重启（重新加载）读回是保存的地址', () async {
    final dir = _tmp();
    final saved = await saveServerAddress('http://100.126.7.11:8790', dir: dir);
    expect(saved.current, 'http://100.126.7.11:8790');
    expect(saved.source, kSourceSaved);

    final raw = await serverAddressFile(dir).readAsString();
    final json = jsonDecode(raw) as Map;
    expect(json['current'], 'http://100.126.7.11:8790', reason: '配置文件里写入了该地址');

    final reloaded = await loadServerAddress(dir); // 模拟一次「重启」
    expect(reloaded.current, 'http://100.126.7.11:8790');
    expect(reloaded.source, kSourceSaved);
    expect(sourceLabelOf(reloaded.source), '已保存');
    debugPrint('[verify-①保存] 文件=${serverAddressFile(dir).path}');
    debugPrint('[verify-①保存] 文件内容=$raw');
    debugPrint('[verify-①保存] 读回 current=${reloaded.current} source=${reloaded.source}');
  });

  // ───────── ② 非法地址被拒 ─────────
  test('非法拒绝：abc / 无协议头 / 空 / 协议不支持 → 抛异常带具体原因', () async {
    final dir = _tmp();
    expect(validateServerAddress('abc'), isNotNull);
    expect(validateServerAddress('127.0.0.1:8790'), contains('http://'));
    expect(validateServerAddress(''), contains('不能为空'));
    expect(validateServerAddress('ftp://x:1'), contains('不支持'));

    Object? e1;
    try {
      await saveServerAddress('abc', dir: dir);
    } catch (e) {
      e1 = e;
    }
    expect(e1, isA<ServerAddressException>());
    expect('$e1', contains('http://'));

    Object? e2;
    try {
      await saveServerAddress('127.0.0.1:8790', dir: dir);
    } catch (e) {
      e2 = e;
    }
    expect(e2, isA<ServerAddressException>());
    expect('$e2', contains('http://'));

    // 被拒 → 没有写出任何配置文件（不许静默吞、也不许写脏数据）
    expect(await serverAddressFile(dir).exists(), isFalse);
    debugPrint('[verify-②] abc -> ${validateServerAddress('abc')}');
    debugPrint('[verify-②] 127.0.0.1:8790 -> ${validateServerAddress('127.0.0.1:8790')}');
    debugPrint('[verify-②] 保存 abc 被拒：$e1');
    debugPrint('[verify-②] 保存 127.0.0.1:8790 被拒：$e2（配置文件存在=${await serverAddressFile(dir).exists()}）');
  });

  // ───────── ② 合法：端口可省 ─────────
  test('合法地址：https 与省略端口都接受；结尾多余 / 被规范化', () async {
    final dir = _tmp();
    expect(validateServerAddress('https://example.com'), isNull);
    expect(validateServerAddress('http://127.0.0.1'), isNull);
    final st = await saveServerAddress('http://127.0.0.1:8790/', dir: dir);
    expect(st.current, 'http://127.0.0.1:8790');
  });

  // ───────── ③ 最近使用列表 ─────────
  test('最近使用：最近优先、去重、最多 5 条、可删单条', () async {
    final dir = _tmp();
    await saveServerAddress('http://t1:1', dir: dir);
    await saveServerAddress('http://t2:2', dir: dir);
    await saveServerAddress('http://t3:3', dir: dir);
    var st = await loadServerAddress(dir);
    expect(st.recent, ['http://t3:3', 'http://t2:2', 'http://t1:1'], reason: '最近优先');
    expect(st.current, 'http://t3:3');

    // 重复保存已存在的地址：去重并提到最前
    await saveServerAddress('http://t1:1', dir: dir);
    st = await loadServerAddress(dir);
    expect(st.recent, ['http://t1:1', 'http://t3:3', 'http://t2:2']);

    // 超过 5 条：只保留最近 5 个
    for (final h in ['t4', 't5', 't6', 't7']) {
      await saveServerAddress('http://$h:0', dir: dir);
    }
    st = await loadServerAddress(dir);
    expect(st.recent.length, kMaxRecentAddresses);
    expect(st.recent, ['http://t7:0', 'http://t6:0', 'http://t5:0', 'http://t4:0', 'http://t1:1']);
    expect(st.recent.contains('http://t2:2'), isFalse, reason: '最早的被挤出');

    // 删单条
    final after = await removeRecentAddress('http://t4:0', dir: dir);
    expect(after.recent.contains('http://t4:0'), isFalse);
    expect(after.recent.length, 4);
    expect(after.current, 'http://t7:0', reason: '删最近列表不影响当前地址');
    final reloaded = await loadServerAddress(dir);
    expect(reloaded.recent, after.recent, reason: '删除已落盘');
    debugPrint('[verify-③] 3 条后=${st.recent}');
    debugPrint('[verify-③] 超过 5 条后=${st.recent}（条数=${st.recent.length}）');
    debugPrint('[verify-③] 删单条 t4:0 后=${after.recent}（当前地址=${after.current}）');
  });

  // ───────── 配置文件损坏/保存值非法 → 回默认并说明 ─────────
  test('配置损坏 或 保存值非法 → 回默认并如实说明，不崩', () async {
    final dirBad = _tmp();
    await serverAddressFile(dirBad).writeAsString('{ not json');
    final stBad = await loadServerAddress(dirBad);
    expect(stBad.current, kDefaultBase);
    expect(stBad.source, kSourceDefault);
    expect(stBad.note, contains('损坏'));

    final dirIllegal = _tmp();
    await serverAddressFile(dirIllegal).writeAsString(jsonEncode({'current': 'nope', 'recent': ['alsoNope']}));
    final stIllegal = await loadServerAddress(dirIllegal);
    expect(stIllegal.current, kDefaultBase);
    expect(stIllegal.source, kSourceDefault);
    expect(stIllegal.note, contains('不合法'));
    expect(stIllegal.recent, isEmpty, reason: '非法的最近地址也被过滤');
  });

  // ───────── 对话框：非法地址当场拒绝、显示原因、不保存 ─────────
  testWidgets('对话框：输入非法地址 → 显示原因、不关闭、不保存；最近使用可点选填入', (tester) async {
    final state = ServerAddressState(
      current: kDefaultBase,
      source: kSourceDefault,
      recent: const ['http://100.126.7.11:8790', 'http://127.0.0.1:8790'],
      note: '未保存过地址，使用默认 $kDefaultBase',
    );
    ServerAddressState? result;
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: ElevatedButton(
            onPressed: () async => result = await showServerAddressDialog(context, state),
            child: const Text('open'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    expect(find.text('服务端地址'), findsOneWidget);
    expect(find.textContaining('来源：默认'), findsWidgets);
    // 最近使用以 chip 形式呈现（可点选/可删）
    expect(find.byType(InputChip), findsNWidgets(2));
    await tester.tap(find.byType(InputChip).first);
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(find.byType(TextField)).controller!.text, 'http://100.126.7.11:8790',
        reason: '点选 chip → 填入输入框');

    // 把输入改成非法（无协议头）→ 点保存 → 当场拒绝、显示原因、对话框不关、结果为空
    await tester.enterText(find.byType(TextField), '127.0.0.1:8790');
    await tester.tap(find.text('保存并重连'));
    await tester.pumpAndSettle();
    expect(result, isNull, reason: '非法不保存、不返回');
    expect(find.text('服务端地址'), findsOneWidget, reason: '对话框仍开着');
    expect(find.textContaining('地址不合法'), findsOneWidget);
    expect(find.textContaining('http://'), findsWidgets, reason: '原因里说清了必须以 http:// 开头');
  });

  // ───────── ④ 连不上如实 ─────────
  test('④ 连不上如实：错误含正在连的地址 + 原因；地址不被自动更改', () async {
    // flutter_test 默认装了 mock HttpClient（所有请求回 400），这里临时关掉以**真连**一个不可达端口。
    final prev = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() => HttpOverrides.global = prev);
    final api = Api('http://127.0.0.1:1');
    Object? thrown;
    try {
      await api.jobs();
    } catch (e) {
      thrown = e;
    }
    expect(thrown, isA<ApiException>());
    expect('$thrown', contains('http://127.0.0.1:1'), reason: '错误里带上正在连的地址');
    expect(api.base, 'http://127.0.0.1:1', reason: '失败后地址不变（程序不自作主张换地址）');
    debugPrint('[verify-④] 连不上如实：$thrown');
    debugPrint('[verify-④] 失败后仍在连的地址=${api.base}（未自动更换）');
  });

  testWidgets('④ 连不上提示条：显示「正在连的地址 + 原因」+「换地址重试」', (tester) async {
    var retried = 0;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ConnectionNotice(
          address: 'http://100.126.7.11:8790',
          error: '无法连接服务端 http://100.126.7.11:8790：SocketException: Connection refused',
          onRetry: () => retried += 1,
        ),
      ),
    ));
    await tester.pump();
    expect(find.textContaining('正在连的地址：http://100.126.7.11:8790'), findsOneWidget);
    expect(find.textContaining('Connection refused'), findsOneWidget);
    await tester.tap(find.text('换地址重试'));
    await tester.pump();
    expect(retried, 1, reason: '换地址重试由用户点');
    debugPrint('[verify-④] 提示条：正在连的地址 + 原因 + 「换地址重试」均已渲染');
  });
}
