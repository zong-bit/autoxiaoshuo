# 一键获取 ComfyUI 运行时（git clone 或 zip），并提示安装 Python 依赖。
#
# 说明：ComfyUI 本体小，**模型很大**（几十 GB 且许可各异）——本脚本不自动下模型；
#   模型清单见 tools/install/models.manifest.json，按需自行下载到 ComfyUI/models/ 对应子目录。
#
# 用法（在 v2 目录下）：
#   powershell -ExecutionPolicy Bypass -File tools\install\download-comfyui.ps1
#   powershell -ExecutionPolicy Bypass -File tools\install\download-comfyui.ps1 -ServerUrl http://127.0.0.1:8790
#
# 可选参数：
#   -Dest      D:\ComfyUI              安装目录（默认 v2/tools/ComfyUI）
#   -Repo      https://github.com/comfyanonymous/ComfyUI.git
#   -Port      8188                    监听端口（写进 settings.compute.nodes 时用）
#   -ServerUrl http://127.0.0.1:8790   给了就把地址写进服务端设置 compute.nodes
#   -Token     <访问令牌>
param(
  [string]$Dest = "",
  [string]$Repo = "https://github.com/comfyanonymous/ComfyUI.git",
  [int]$Port = 8188,
  [string]$ServerUrl = "",
  [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # v2/
if (-not $Dest) { $Dest = Join-Path $root "tools\ComfyUI" }

if (Test-Path (Join-Path $Dest "main.py")) {
  Write-Host "ComfyUI 已存在：$Dest"
} else {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Dest) | Out-Null
  $git = Get-Command git -ErrorAction SilentlyContinue
  if ($git) {
    Write-Host "git clone $Repo → $Dest"
    git clone $Repo $Dest
  } else {
    $zip = Join-Path $env:TEMP "ComfyUI-master.zip"
    Write-Host "未安装 git → 下载 zip"
    Invoke-WebRequest -Uri "https://github.com/comfyanonymous/ComfyUI/archive/refs/heads/master.zip" -OutFile $zip -UseBasicParsing
    Expand-Archive -Path $zip -DestinationPath (Split-Path -Parent $Dest) -Force
    Move-Item (Join-Path (Split-Path -Parent $Dest) "ComfyUI-master") $Dest -Force
  }
}

Write-Host ""
Write-Host "下一步（手动一次）："
Write-Host "  1) 准备 Python 3.11/3.12（建议独立 venv）"
Write-Host "  2) cd `"$Dest`""
Write-Host "  3) python -m pip install -r requirements.txt"
Write-Host "  4) 把工作流需要的模型放进 models/ 对应目录（清单：tools/install/models.manifest.json）"
Write-Host "  5) 启动：python main.py --listen 0.0.0.0 --port $Port"
Write-Host ""

if ($ServerUrl) {
  $headers = @{ "Content-Type" = "application/json" }
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $node = @{
    id             = "node-1"
    name           = "默认算力节点"
    baseUrl        = "http://127.0.0.1:$Port"
    roles          = @("draft", "final", "image")
    enabled        = $true
    maxConcurrency = 1
  }
  $body = @{ compute = @{ nodes = @($node) } } | ConvertTo-Json -Depth 8
  try {
    Invoke-RestMethod -Uri "$($ServerUrl.TrimEnd('/'))/api/settings" -Method Put -Headers $headers -Body $body | Out-Null
    Write-Host "已写入服务端设置：compute.nodes（http://127.0.0.1:$Port）"
  } catch {
    Write-Host "写入服务端设置失败（不影响 ComfyUI 本体）：$($_.Exception.Message)"
  }
}
