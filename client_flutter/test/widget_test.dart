import 'package:flutter_test/flutter_test.dart';

import 'package:xiaoshuo_client/core/tokens.dart';

void main() {
  test('设计令牌可构建', () {
    expect(AppTokens.light(), isNotNull);
    expect(AppTokens.dark(), isNotNull);
  });
}
