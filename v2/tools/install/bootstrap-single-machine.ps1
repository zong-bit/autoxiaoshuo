# 「单机省事装」：Blender + ComfyUI 运行时 + 写入基础设置（不下载大模型）。
#
# 前提：已安装 Node.js 18+ 与 Python 3.11/3.12；ComfyUI 的模型请按 models.manifest.json 自行准备。
#
# 用法（在 v2 目录下，管理员 PowerShell 非必需）：
#   powershell -ExecutionPolicy Bypass -File tools\install\bootstrap-single-machine.ps1
#   powershell -ExecutionPolicy Bypass -File tools\install\bootstrap-single-machine.ps1 -ServerUrl http://127.0.0.1:8790
param(
  [string]$ServerUrl = "",
  [string]$Token = "",
  [string]$ComfyDir = "",
  [int]$ComfyPort = 8188
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$root = Split-Path -Parent (Split-Path -Parent $here)   # v2/

Write-Host "== 1/3 下载 Blender =="
& (Join-Path $here "download-blender.ps1") -ServerUrl $ServerUrl -Token $Token

Write-Host "== 2/3 获取 ComfyUI 运行时 =="
$comfyArgs = @{ Port = $ComfyPort; ServerUrl = $ServerUrl; Token = $Token }
if ($ComfyDir) { $comfyArgs["Dest"] = $ComfyDir }
& (Join-Path $here "download-comfyui.ps1") @comfyArgs

Write-Host "== 3/3 启动服务端 =="
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host "没有找到 node：请先安装 Node.js 18+（https://nodejs.org/）"
  exit 1
}
if ($ServerUrl) {
  Write-Host "服务端地址已给（$ServerUrl），请确认它已在运行。"
} else {
  Write-Host "在另一个窗口启动服务端："
  Write-Host "  cd `"$root`""
  Write-Host "  node lib/server.js"
  Write-Host "然后打开客户端（或浏览器 http://127.0.0.1:8790）完成首次设置。"
}

Write-Host ""
Write-Host "完成。模型清单：tools/install/models.manifest.json"
