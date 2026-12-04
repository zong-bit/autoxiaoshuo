# xiaoshuo_v2_client（H3 剧情工作台 · 客户端）

Flutter 桌面客户端（Windows / macOS）+ Web 版。连的是仓库里的 v2 服务端（默认 `http://127.0.0.1:8790`）。

## 连哪个服务端

- 客户端里可设置服务端地址（`lib/server_address.dart`，界面里有入口）。
- **同一台机器**：`http://127.0.0.1:8790`。
- **Mac 连 Windows 上的服务端**：填 `http://<Windows 的局域网 IP>:8790`（Windows 防火墙要放行 8790）。
  macOS 包已经放开 ATS 明文 HTTP 与沙盒网络权限，不需要再改系统设置。

## macOS 打包（必须在 Mac 上做）

Flutter 不能跨平台编译，`.app` 只能在 macOS + Xcode 上产出。

1. 装 Xcode（App Store），然后执行一次：`sudo xcodebuild -license accept`
2. 装 Flutter：`https://flutter.dev`（`flutter doctor` 全绿即可）
3. 在本目录执行：

```bash
./build-macos.command
```

或者手动：

```bash
flutter config --enable-macos-desktop
flutter pub get
flutter build macos --release
```

产物：`build/macos/Build/Products/Release/xiaoshuo_v2_client.app`

- **未做代码签名/公证**：本机自用可直接打开；首次可能被 Gatekeeper 拦 → 右键「打开」，
  或执行 `xattr -cr <app 路径>`。
- 已配好：沙盒网络（连服务端/拉图/拉片）、系统文件选择器（选参考图）、ATS 明文 HTTP、默认窗口 1440×900。

## Windows 打包

见 `build-installer.ps1`（`flutter build windows --release` + Inno Setup 出 `Setup.exe`）。

## 说明

- 自动更新目前只支持 Windows（`lib/update.dart` 已按平台判断，macOS 上不会触发）。
- Web 版画布在浏览器里走 CanvasKit，节点多时会卡；桌面原生（Windows/macOS）明显更快。
