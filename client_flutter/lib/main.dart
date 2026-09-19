import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import 'core/state.dart';
import 'core/tokens.dart';
import 'workbench.dart';

/// 后端（局域网 / Tailscale IP）永远直连：
/// 忽略 HTTP_PROXY 等环境变量，否则机器上装过代理软件（v2rayN/Clash 等残留的
/// 用户环境变量）时，请求会被发往 127.0.0.1:某端口 的本地代理，代理没开就报
/// errno=1225 拒绝连接。这会影响 http 包、SSE、Image.network 全部连接。
class _DirectHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    return super.createHttpClient(context)
      ..findProxy = (url) => 'DIRECT';
  }
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  _installErrorSurface();
  HttpOverrides.global = _DirectHttpOverrides();
  final state = AppState();
  await state.init();
  runApp(StudioApp(state: state));
}

/// 兜底错误面：此前构建期抛异常时 release 包只会显示一片白（用户报"设为主就白屏、
/// 无法设置"，但看不到任何原因）。这里做两件事：
///   1) 把异常写进 exe 同级 client_error.log（含堆栈），方便排查；
///   2) 让 ErrorWidget 直接显示异常文本（红框可选中），不再白屏无信息。
void _installErrorSurface() {
  FlutterError.onError = (details) {
    FlutterError.presentError(details);
    _logClientError(details.exceptionAsString(), details.stack);
  };
  ErrorWidget.builder = (details) => _ErrorPanel(details);
}

void _logClientError(String message, StackTrace? stack) {
  try {
    final exeDir = Platform.resolvedExecutable.replaceAll(RegExp(r'[\\/][^\\/]+$'), '');
    File('$exeDir${Platform.pathSeparator}client_error.log').writeAsStringSync(
      '\n===== ${DateTime.now().toIso8601String()} =====\n$message\n${stack ?? ""}\n',
      mode: FileMode.append,
      flush: true,
    );
  } catch (_) {
    // 落盘失败不影响运行
  }
}

class _ErrorPanel extends StatelessWidget {
  const _ErrorPanel(this.details);
  final FlutterErrorDetails details;

  @override
  Widget build(BuildContext context) {
    return Container(
      color: const Color(0xFF2B1B1B),
      padding: const EdgeInsets.all(10),
      child: SingleChildScrollView(
        child: SelectableText(
          '界面出错（已写入 exe 同级 client_error.log）：\n${details.exceptionAsString()}\n\n${details.stack ?? ""}',
          style: const TextStyle(color: Color(0xFFFFB4B4), fontSize: 12, height: 1.4),
        ),
      ),
    );
  }
}

class _DragScrollBehavior extends MaterialScrollBehavior {
  const _DragScrollBehavior();

  @override
  Set<PointerDeviceKind> get dragDevices => {
        PointerDeviceKind.touch,
        PointerDeviceKind.mouse,
        PointerDeviceKind.trackpad,
      };
}

class StudioApp extends StatelessWidget {
  const StudioApp({super.key, required this.state});
  final AppState state;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: state,
      builder: (context, _) {
        return MaterialApp(
          title: 'H3 剧情工作台',
          debugShowCheckedModeBanner: false,
          // 停拍告警横幅的宿主：AppState 从 SSE 回调里通过该 key 弹 SnackBar
          scaffoldMessengerKey: state.scaffoldMessengerKey,
          // Windows 桌面端：允许鼠标按住拖动滚动列表（参考图横排、图库等），否则后边的图选不了
          scrollBehavior: const _DragScrollBehavior(),
          theme: AppTokens.light(),
          darkTheme: AppTokens.dark(),
          themeMode: state.themeMode,
          home: Builder(
            builder: (context) => MediaQuery.withClampedTextScaling(
              minScaleFactor: state.fontScale.value,
              maxScaleFactor: state.fontScale.value,
              child: Workbench(state: state),
            ),
          ),
        );
      },
    );
  }
}
