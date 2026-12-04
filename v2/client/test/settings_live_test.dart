// 设置 × **真实服务端** 联调（走客户端 Api 的 GET/PUT，验证 Dart 侧契约）。
// **默认不跑**：需 `--dart-define=V2_LIVE=true`（可选 `--dart-define=V2_BASE=...`）才联调，避免常规 flutter test 误连。
// 服务端不可达时如实跳过（打印原因），不伪装通过。
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_v2_client/api.dart';

const _base = String.fromEnvironment('V2_BASE', defaultValue: 'http://127.0.0.1:8790');
const _live = bool.fromEnvironment('V2_LIVE');

void main() {
  test('live: 设置 GET → PUT 改一项 → GET 一致 → 非法值 400', () async {
    if (!_live) {
      debugPrint('[settings-live] 跳过：未开启联调（用 --dart-define=V2_LIVE=true 运行本文件）');
      return;
    }
    final api = Api(_base);
    try {
      await api.getSettings();
    } catch (e) {
      debugPrint('[settings-live] 跳过：服务端 $_base 不可达（$e）');
      return;
    }
    final before = await api.getSettings();
    final settings = Map<String, dynamic>.from(before['settings'] as Map);
    final gen = Map<String, dynamic>.from(settings['generation'] as Map);
    final orig = (gen['defaultDuration'] as num).toInt();
    final next = orig == 15 ? 14 : 15;

    final put = await api.putSettings({'generation': {'defaultDuration': next}});
    final putGen = Map<String, dynamic>.from((put['settings'] as Map)['generation'] as Map);
    expect(putGen['defaultDuration'], next);
    final sources = Map<String, dynamic>.from(put['sources'] as Map);
    expect(sources['generation.defaultDuration'], 'edited');

    final after = await api.getSettings();
    final afterGen = Map<String, dynamic>.from((after['settings'] as Map)['generation'] as Map);
    expect(afterGen['defaultDuration'], next);

    await api.putSettings({'generation': {'defaultDuration': orig}});

    Object? thrown;
    try {
      await api.putSettings({'generation': {'fps': 999}});
    } catch (e) {
      thrown = e;
    }
    expect(thrown, isA<ApiException>());
    expect('$thrown', contains('generation.fps'));
    debugPrint('[settings-live] PUT 生效 defaultDuration $orig → $next；非法 fps 被拒：$thrown');
  });
}
