<#
.SYNOPSIS
  打包 v2 客户端 Windows 安装包：同步版本号 -> flutter build windows --release -> Inno Setup 出 Setup.exe。

.DESCRIPTION
  版本号只有**一个来源**：v2/client/pubspec.yaml 的 `version:`。
  本脚本把该版本号**同步写入** installer.iss 的 `#define MyAppVersion`，写完回读校验，对不上就非零退出
  （避免"包名写 0.6.0、装出来却写 0.5.x"的自相矛盾）。

  【依赖如实说明】安装包**不是独立绿色包**：
    · 打包过程依赖：本机 Flutter SDK（默认找 仓库\flutter_sdk\flutter\bin\flutter.bat，可用 -FlutterPath 指定）；
      Inno Setup 6 的 ISCC.exe（默认 %LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe，可用 -IsccPath 指定）。
    · 装出来的包：客户端可独立运行，但要连的 v2 服务端由仓库的 scripts\start-v2.ps1 拉起（依赖本机仓库路径 + 已装 node）。
      installer.iss 里那两个「启动/关闭工作台」快捷方式直接调用仓库脚本，故同样依赖 仓库路径 + node。

  用法（在 v2\client 目录下）：
    powershell -ExecutionPolicy Bypass -File .\build-installer.ps1
    powershell -ExecutionPolicy Bypass -File .\build-installer.ps1 -Version 0.6.0
    powershell -ExecutionPolicy Bypass -File .\build-installer.ps1 -NoBuild
    powershell -ExecutionPolicy Bypass -File .\build-installer.ps1 -NoInstaller
#>
param(
  [string]$Version = "",
  [switch]$NoBuild,
  [switch]$NoInstaller,
  [string]$FlutterPath = "",
  [string]$IsccPath = ""
)

$ErrorActionPreference = "Stop"
$clientDir = $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $clientDir)
$pubspec = Join-Path $clientDir "pubspec.yaml"
$iss = Join-Path $clientDir "installer.iss"
$releaseDir = Join-Path $clientDir "build\windows\x64\runner\Release"
$outputDir = Join-Path $clientDir "installer_output"
$exeName = "xiaoshuo_v2_client.exe"

function Fail([string]$message) {
  Write-Host ""
  Write-Host "[失败] $message" -ForegroundColor Red
  exit 1
}

# 统一 UTF-8（无 BOM）读写：installer.iss 含中文，读写错编码会变乱码
function ReadText([string]$path) { return [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8) }
function WriteText([string]$path, [string]$text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $text, $enc)
}

if (-not (Test-Path $pubspec)) { Fail "找不到 pubspec.yaml：$pubspec" }
if (-not (Test-Path $iss)) { Fail "找不到 installer.iss：$iss" }

# ---- 1. 定版本号（单一来源 = pubspec.yaml；-Version 显式给则用它）----
$pubText = ReadText $pubspec
$m = [regex]::Match($pubText, '(?m)^version:[ \t]*(\d+(?:\.\d+)*)(?:\+(\d+))?[ \t]*$')
if (-not $m.Success) { Fail "pubspec.yaml 里读不到 version 字段（应形如 `version: 0.6.0+1`）" }
$curName = $m.Groups[1].Value
$curBuild = if ($m.Groups[2].Success) { $m.Groups[2].Value } else { "" }

if ($Version) {
  $vm = [regex]::Match($Version.Trim(), '^(\d+(?:\.\d+)*)(?:\+(\d+))?$')
  if (-not $vm.Success) { Fail "-Version 格式不对：`"$Version`"（应形如 0.6.0 或 0.6.0+2）" }
  $appVersion = $vm.Groups[1].Value
  $build = if ($vm.Groups[2].Success) { $vm.Groups[2].Value } elseif ($curBuild) { $curBuild } else { "1" }
} else {
  $appVersion = $curName
  $build = if ($curBuild) { $curBuild } else { "1" }
}
Write-Host "目标版本：$appVersion（build $build）"

# ---- 2. 两处一起写（pubspec.yaml 的 version / installer.iss 的 MyAppVersion），再回读校验 ----
$newPub = [regex]::Replace($pubText, '(?m)^version:[ \t]*\d+(?:\.\d+)*(?:\+\d+)?[ \t]*$', "version: $appVersion+$build")
if ($newPub -ne $pubText) { WriteText $pubspec $newPub }

$issText = ReadText $iss
$newIss = [regex]::Replace($issText, '(?m)^#define MyAppVersion[ \t]+"[^"]*"[ \t]*$', "#define MyAppVersion `"$appVersion`"")
if ($newIss -ne $issText) { WriteText $iss $newIss }

$pubCheck = [regex]::Match((ReadText $pubspec), '(?m)^version:\s*(\d+(?:\.\d+)*)').Groups[1].Value
$issCheck = [regex]::Match((ReadText $iss), '(?m)^#define MyAppVersion\s+"([^"]+)"').Groups[1].Value
if ($pubCheck -ne $appVersion) { Fail "pubspec.yaml 写入后回读不一致：期望 $appVersion，实为「$pubCheck」" }
if ($issCheck -ne $appVersion) { Fail "installer.iss 写入后回读不一致：期望 $appVersion，实为「$issCheck」" }
Write-Host "版本号已同步：pubspec.yaml=$pubCheck，installer.iss=$issCheck" -ForegroundColor Cyan

# ---- 3. 构建 exe ----
if (-not $NoBuild) {
  if ($FlutterPath) {
    $flutter = $FlutterPath
  } else {
    $candidate = Join-Path $repoRoot "flutter_sdk\flutter\bin\flutter.bat"
    $flutter = if (Test-Path $candidate) { $candidate } else { "flutter" }
  }
  Write-Host "正在构建 Windows 客户端（flutter build windows --release）..."
  & $flutter build windows --release "--build-name=$appVersion" "--build-number=$build" 2>&1 | Write-Host
  if ($LASTEXITCODE -ne 0) { Fail "flutter build 失败（退出码 $LASTEXITCODE）" }
}
$exe = Join-Path $releaseDir $exeName
if (-not (Test-Path $exe)) { Fail "构建产物不存在：$exe（先不要加 -NoBuild，或确认构建成功）" }

# ---- 4. 打安装包 ----
if ($NoInstaller) {
  Write-Host ""
  Write-Host "[完成] 已跳过打安装包（-NoInstaller）。构建产物：$exe" -ForegroundColor Green
  exit 0
}

$iscc = if ($IsccPath) { $IsccPath } else { Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe" }
if (-not (Test-Path $iscc)) { Fail "找不到 Inno Setup 编译器 ISCC.exe：$iscc（可用 -IsccPath 指定）" }
New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
Write-Host "正在打安装包（ISCC）..."
& $iscc $iss
if ($LASTEXITCODE -ne 0) { Fail "ISCC 打包失败（退出码 $LASTEXITCODE）" }

$setup = Join-Path $outputDir "H3剧情工作台_v2_Setup_$appVersion.exe"
if (-not (Test-Path $setup)) { Fail "打包命令返回成功但找不到产物：$setup" }
$size = (Get-Item $setup).Length
Write-Host ""
Write-Host "[完成] 安装包：$setup" -ForegroundColor Green
Write-Host ("[完成] 大小：{0:N0} 字节（{1:N2} MB），版本 {2}" -f $size, ($size / 1MB), $appVersion) -ForegroundColor Green
Write-Host "[提示] 本安装包依赖 本机仓库路径 + 已装 node（见 installer.iss 顶部说明），不是独立绿色包。" -ForegroundColor Yellow
