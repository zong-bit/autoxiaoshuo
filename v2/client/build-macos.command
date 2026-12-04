#!/bin/bash
# 在 macOS 上打包客户端（本机 Flutter + Xcode）。
# 用法：双击本文件，或在终端执行  ./build-macos.command
# 产物：client/build/macos/Build/Products/Release/xiaoshuo_v2_client.app
#
# 说明：
#   · Flutter **不能跨平台编译**：macOS 包必须在 Mac 上打（Windows 上生成不了 .app）。
#   · 首次需要 Xcode（App Store 装）+ 打开一次同意协议：sudo xcodebuild -license accept
#   · 未做代码签名/公证：本机自用直接双击即可；发给别人时让对方右键「打开」或执行
#     xattr -cr /Applications/xiaoshuo_v2_client.app
set -euo pipefail

cd "$(dirname "$0")"

FLUTTER_BIN="${FLUTTER_BIN:-flutter}"
if ! command -v "$FLUTTER_BIN" >/dev/null 2>&1; then
  echo "✗ 找不到 flutter。请先装 Flutter（https://flutter.dev），或用 FLUTTER_BIN=/path/to/flutter 指定。"
  exit 1
fi
if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "✗ 找不到 xcodebuild。请先从 App Store 安装 Xcode，并执行：sudo xcodebuild -license accept"
  exit 1
fi

echo "→ Flutter 版本：$("$FLUTTER_BIN" --version | head -n 1)"
"$FLUTTER_BIN" config --enable-macos-desktop >/dev/null 2>&1 || true
echo "→ 拉依赖…"
"$FLUTTER_BIN" pub get
echo "→ 编译 macOS release…（第一次会比较久）"
"$FLUTTER_BIN" build macos --release

APP="build/macos/Build/Products/Release/xiaoshuo_v2_client.app"
if [ ! -d "$APP" ]; then
  echo "✗ 没找到产物：$APP"
  exit 1
fi
echo ""
echo "✅ 打包完成：$(pwd)/$APP"
echo "   首次打开：右键 →「打开」（未签名，双击可能被 Gatekeeper 拦）；或执行："
echo "   xattr -cr \"$(pwd)/$APP\""
echo ""
open -R "$APP" || true
