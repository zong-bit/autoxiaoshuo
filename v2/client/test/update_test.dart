// 在线升级（客户端）新增断言：
//   · 更新提示条：有新版本 → 显示「有新版本 x.y.z（24.0 MB）」+ 两个动作
//   · 「以后再说」判据：同一版本不再提示、版本变了才再提示（唯一实现 shouldPromptUpdate）
//   · 一键更新：下载进度态（已下载 / 总量）
//   · 更新失败：如实提示原因 + 兜底动作（手动下载 / 打开安装包所在目录），不静默失败
//   · 设置里的「更新：自动检查」开关：默认开、关掉后提交 update.autoCheck=false
//   · 0.7.7：真实版本读取（读 exe 版本资源，读不到如实「版本未知」）
//   · 0.7.7：原地升级（静默参数 + /DIR="<当前程序目录>"）
//   · 0.7.7：更新未生效自检（期望 > 真实 → 如实提示「更新似乎没生效」+ 开发构建提示）
//   · 0.7.7：版本 / 程序路径显示（顶栏，让用户看清跑的是哪一份 exe）
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/update.dart';
import 'package:xiaoshuo_v2_client/widgets/settings_panel.dart';
import 'package:xiaoshuo_v2_client/widgets/update_banner.dart';
import 'package:xiaoshuo_v2_client/widgets/version_label.dart';

Widget _host(Widget child) => MaterialApp(home: Scaffold(body: child));

const _mb24 = 24 * 1024 * 1024;

UpdateInfo _info({
  String latest = '0.7.2',
  int bytes = _mb24,
  bool hasUpdate = true,
  String note = '有新版本 0.7.2（当前 0.7.1）',
}) =>
    UpdateInfo.fromJson({
      'ok': true,
      'latest': {
        'version': latest,
        'file': 'H3剧情工作台_v2_Setup_$latest.exe',
        'bytes': bytes,
        'downloadUrl': '/api/update/download',
      },
      'current': '0.7.1',
      'hasUpdate': hasUpdate,
      'note': note,
    });

// 用一个按钮把对话框真正 push 进 Navigator（对话框成功时会自己 pop）。
Widget _dialogLauncher(Widget Function() build) => MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: ElevatedButton(
            onPressed: () => showDialog<bool>(context: context, barrierDismissible: false, builder: (_) => build()),
            child: const Text('open'),
          ),
        ),
      ),
    );

void main() {
  test('字节 → 人话大小', () {
    expect(formatMb(_mb24), '24.0 MB');
    expect(formatMb(1536), '1.5 KB');
    expect(formatMb(512), '512 B');
  });

  test('「以后再说」判据：同一版本不再提示；版本变了再提示；没有更新/没有包不提示', () {
    expect(shouldPromptUpdate(_info(latest: '0.7.2'), ''), isTrue);
    expect(shouldPromptUpdate(_info(latest: '0.7.2'), '0.7.2'), isFalse, reason: '同版本「以后再说」过 → 不再提示');
    expect(shouldPromptUpdate(_info(latest: '0.7.3'), '0.7.2'), isTrue, reason: '版本变了 → 再提示');
    expect(shouldPromptUpdate(_info(hasUpdate: false), ''), isFalse, reason: '没有更新 → 不提示');
    final noPackages = UpdateInfo.fromJson({'ok': true, 'latest': null, 'current': '0.7.1', 'hasUpdate': false, 'note': '没有可用的安装包'});
    expect(shouldPromptUpdate(noPackages, ''), isFalse, reason: '没有可用安装包 → 不提示');
  });

  testWidgets('更新提示条：显示版本与大小 + 「一键更新」/「以后再说」两个动作', (tester) async {
    var updated = 0;
    var later = 0;
    await tester.pumpWidget(_host(UpdateBanner(info: _info(), onUpdate: () => updated += 1, onLater: () => later += 1)));
    await tester.pump();
    expect(find.text('有新版本 0.7.2（24.0 MB）'), findsOneWidget);
    expect(find.text('一键更新'), findsOneWidget);
    expect(find.text('以后再说'), findsOneWidget);
    await tester.tap(find.text('一键更新'));
    await tester.pump();
    expect(updated, 1);
    await tester.tap(find.text('以后再说'));
    await tester.pump();
    expect(later, 1);
  });

  testWidgets('一键更新：下载进度态（已下载 / 总量）', (tester) async {
    final gate = Completer<void>();
    final info = _info();
    await tester.pumpWidget(_dialogLauncher(() => UpdateProgressDialog(
          info: info,
          runner: (i, onProgress) async {
            onProgress(6 * 1024 * 1024, _mb24);
            await gate.future;
          },
          onOpenFolder: () async {},
          onManualDownload: () async {},
        )));
    await tester.tap(find.text('open'));
    await tester.pump(); // 打开对话框
    await tester.pump(); // 让 runner 跑出第一段进度
    expect(find.textContaining('已下载 6.0 MB / 24.0 MB'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    gate.complete();
    await tester.pumpAndSettle();
  });

  testWidgets('一键更新失败：如实显示原因 + 兜底动作（不静默失败）', (tester) async {
    var opened = 0;
    var manual = 0;
    await tester.pumpWidget(_dialogLauncher(() => UpdateProgressDialog(
          info: _info(),
          runner: (i, onProgress) async {
            throw Exception('下载失败（HTTP 500）：连接中断');
          },
          onOpenFolder: () async => opened += 1,
          onManualDownload: () async => manual += 1,
        )));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('更新失败'), findsWidgets);
    expect(find.textContaining('下载失败（HTTP 500）：连接中断'), findsOneWidget);
    expect(find.text('手动下载'), findsOneWidget);
    expect(find.text('打开安装包所在目录'), findsOneWidget);
    await tester.tap(find.text('手动下载'));
    await tester.pump();
    expect(manual, 1);
    await tester.tap(find.text('打开安装包所在目录'));
    await tester.pump();
    expect(opened, 1);
  });

  testWidgets('设置里的「更新：自动检查」：默认开；关掉后提交 update.autoCheck=false', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1000, 5000));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    Map<String, dynamic>? saved;
    final settings = <String, dynamic>{
      'llm': {'baseUrl': 'http://x/v1', 'apiKey': 'k', 'apiFormat': 'anthropic', 'model': 'M', 'logicModel': 'M', 'timeoutMs': 1000, 'maxConcurrency': 2, 'disableThinking': false, 'mainReasoning': false, 'logicReasoning': true},
      'image': {'upscale': true, 'steps': 8, 'sizes': {}},
      'generation': {'defaultDuration': 15, 'aspectRatio': '16:9 (Widescreen)', 'draft': {}, 'final': {}, 'renderPlan': 'final-only', 'transitions': true, 'fps': 24},
      'compute': {'nodes': []},
      'other': {'seed': null, 'logLevel': 'info'},
      'update': {'autoCheck': true},
    };
    await tester.pumpWidget(_host(SettingsPanel(settings: settings, sources: const {}, onSave: (p) async => saved = p)));
    await tester.pump();
    expect(find.text('更新：自动检查'), findsOneWidget);
    final row = find.ancestor(of: find.text('更新：自动检查'), matching: find.byType(Row)).first;
    final sw = find.descendant(of: row, matching: find.byType(Switch));
    expect(tester.widget<Switch>(sw).value, isTrue, reason: '默认开');
    await tester.tap(sw);
    await tester.pump();
    await tester.tap(find.text('保存'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('已保存'), findsOneWidget);
    expect(saved?['update']?['autoCheck'], false);
  });

  // ───────── 0.7.7：真实版本读取（唯一来源 loadClientVersion）─────────
  test('真实版本：读到就用真实版本（不把编译常量当真）', () async {
    final v = await loadClientVersion(readExeVersion: () async => '0.9.9+7');
    expect(v.isReal, isTrue);
    expect(v.real, '0.9.9', reason: '去掉 +build 后是版本主体');
    expect(v.display, '0.9.9');
    expect(v.source, 'exe');
    expect(v.forUpdateCheck, '0.9.9');
    expect(v.usingFallback, isFalse);
  });

  test('真实版本：读不到 → 如实「版本未知」，兜底常量只标兜底、不冒充真实版本', () async {
    final v = await loadClientVersion(readExeVersion: () async => throw Exception('MissingPluginException'));
    expect(v.isReal, isFalse);
    expect(v.display, '版本未知');
    expect(v.usingFallback, isTrue);
    expect(v.note, contains('MissingPluginException'));
    // 兜底只出现在「发给服务端做更新判断」的字段里，且界面上会标出它是兜底
    expect(v.forUpdateCheck, kClientVersion);
  });

  test('版本比较按数字：0.10.0 > 0.9.9（字符串比会误判）', () {
    expect(compareVersions('0.10.0', '0.9.9') > 0, isTrue);
    expect(compareVersions('0.7.7', '0.7.7') == 0, isTrue);
    expect(compareVersions('0.7.6', '0.7.7') < 0, isTrue);
    expect(normalizeVersion('0.7.7+1'), '0.7.7');
  });

  // ───────── 0.7.7：原地升级参数 ─────────
  test('原地升级：静默参数保留 + 带 /DIR="<当前程序目录>"（实际命令行贴出）', () {
    const exe = r'C:\Users\me\AppData\Local\Temp\h3v2_update\H3剧情工作台_v2_Setup_0.7.7.exe';
    const dir = r'E:\autoxiaoshuo\v2\client\build\windows\x64\runner\Release';
    final args = buildSilentInstallArgs(dir);
    expect(args, containsAll(kSilentInstallArgs));
    expect(args, contains('/DIR=$dir'), reason: '带上当前程序目录做原地升级');
    final cmd = silentInstallCommandLine(exe, dir);
    expect(cmd, contains('/SILENT'));
    expect(cmd, contains('/NOCANCEL'));
    expect(cmd, contains('/CLOSEAPPLICATIONS'));
    expect(cmd, contains('/RESTARTAPPLICATIONS'));
    expect(cmd, contains('/DIR="$dir"'));
    // ignore: avoid_print
    print('实际构造的静默安装命令行：$cmd');
  });

  // ───────── 0.7.7：更新未生效自检（唯一来源 checkUpdateApplied）─────────
  test('自检：期望版本 > 真实版本 → 如实提示「更新似乎没生效」（含路径与兜底说明）', () async {
    final tmp = await Directory.systemTemp.createTemp('h3v2_sc');
    addTearDown(() => tmp.delete(recursive: true));
    final f = File('${tmp.path}${Platform.pathSeparator}update_state.json');
    const installer = r'C:\Temp\h3v2_update\H3剧情工作台_v2_Setup_0.7.7.exe';
    await savePendingUpdate(
      expectedVersion: '0.7.7',
      beforeVersion: '0.7.3',
      exePath: r'E:\autoxiaoshuo\v2\client\build\windows\x64\runner\Release\xiaoshuo_v2_client.exe',
      installerPath: installer,
      file: f,
    );
    // 造出「真实版本 0.7.3 < 期望 0.7.7」
    final v = await loadClientVersion(readExeVersion: () async => '0.7.3');
    final sc = await checkUpdateApplied(v, file: f);
    expect(sc.pending, isTrue);
    expect(sc.applied, isFalse);
    expect(sc.expected, '0.7.7');
    expect(sc.actual, '0.7.3');
    expect(sc.message, contains('更新似乎没生效'));
    expect(sc.message, contains('0.7.3'));
    expect(sc.message, contains('0.7.7'));
    expect(sc.message, contains(installer));
    expect(sc.message, contains('开发构建'), reason: 'flutter_test 的 resolvedExecutable 不在安装目录 → 如实说明');
    // ignore: avoid_print
    print('自检文案：${sc.message}');
  });

  test('自检：真实版本已达到期望 → applied（不再提示）；无记录 → 不提示', () async {
    final tmp = await Directory.systemTemp.createTemp('h3v2_sc2');
    addTearDown(() => tmp.delete(recursive: true));
    final f = File('${tmp.path}${Platform.pathSeparator}update_state.json');

    // 无记录
    final noRecord = await checkUpdateApplied(await loadClientVersion(readExeVersion: () async => '0.7.7'), file: f);
    expect(noRecord.pending, isFalse);
    expect(noRecord.applied, isFalse);
    expect(noRecord.message, isEmpty);

    // 期望 0.7.7，真实 0.7.7 → 已生效
    await savePendingUpdate(expectedVersion: '0.7.7', beforeVersion: '0.7.3', exePath: 'x', installerPath: 'y', file: f);
    final applied = await checkUpdateApplied(await loadClientVersion(readExeVersion: () async => '0.7.7'), file: f);
    expect(applied.applied, isTrue);
    expect(applied.pending, isFalse);
    expect(applied.message, isEmpty);
  });

  test('更新状态同一份文件：写「以后再说」不会冲掉待自检的更新记录', () async {
    final tmp = await Directory.systemTemp.createTemp('h3v2_sc3');
    addTearDown(() => tmp.delete(recursive: true));
    final f = File('${tmp.path}${Platform.pathSeparator}update_state.json');
    await savePendingUpdate(expectedVersion: '0.7.7', beforeVersion: '0.7.3', exePath: 'x', installerPath: 'y', file: f);
    await saveUpdateState({'dismissedVersion': '0.7.9'}, file: f);
    final st = await loadUpdateState(file: f);
    expect(st['expectedVersion'], '0.7.7', reason: '待自检记录保留');
    expect(st['dismissedVersion'], '0.7.9');
  });

  // ───────── 0.7.7：顶栏版本 / 程序路径显示 ─────────
  testWidgets('顶栏版本标签：显示真实版本 + 运行文件路径（开发构建如实标注）', (tester) async {
    await tester.pumpWidget(_host(VersionLabel(
      clientVersion: ClientVersion(real: '0.7.7', source: 'exe', note: '读自 exe 版本资源（ProductVersion）'),
      exePath: r'E:\autoxiaoshuo\v2\client\build\windows\x64\runner\Release\xiaoshuo_v2_client.exe',
      devBuild: true,
    )));
    await tester.pump();
    expect(find.text('H3 剧情工作台 v2 · 0.7.7'), findsOneWidget);
    expect(find.textContaining('运行文件：E:\\autoxiaoshuo'), findsOneWidget);
    expect(find.textContaining('开发构建（非安装版）'), findsOneWidget);
  });

  testWidgets('顶栏版本标签：读不到版本 → 如实「版本未知」并标出编译常量只作兜底', (tester) async {
    await tester.pumpWidget(_host(VersionLabel(
      clientVersion: ClientVersion(real: '', source: 'unknown', note: '读取 exe 版本资源失败：MissingPluginException'),
      exePath: r'C:\Users\me\AppData\Local\Programs\xiaoshuo_v2_client\xiaoshuo_v2_client.exe',
      devBuild: false,
    )));
    await tester.pump();
    expect(find.text('H3 剧情工作台 v2 · 版本未知'), findsOneWidget);
    expect(find.textContaining('编译常量 $kClientVersion 仅兜底'), findsOneWidget);
    expect(find.textContaining('开发构建（非安装版）'), findsNothing);
  });

  testWidgets('更新未生效提示条：原样显示文案 + 打开安装包所在目录（不静默）', (tester) async {
    var opened = 0;
    const msg = '更新似乎没生效：当前 exe "E:\\dev\\xiaoshuo_v2_client.exe" 版本 0.7.3，期望 0.7.7；'
        '安装包已下载到 "C:\\Temp\\h3v2_update\\setup_0.7.7.exe"，可手动安装或检查是否装到了别的目录。';
    await tester.pumpWidget(_host(UpdateNoticeBanner(message: msg, onOpenFolder: () async => opened += 1)));
    await tester.pump();
    expect(find.text(msg), findsOneWidget);
    expect(find.textContaining('更新似乎没生效'), findsOneWidget);
    await tester.tap(find.text('打开安装包所在目录'));
    await tester.pump();
    expect(opened, 1);
  });
}
