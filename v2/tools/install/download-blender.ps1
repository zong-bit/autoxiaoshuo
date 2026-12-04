# 一键下载 Blender（portable zip）并解压到 v2/tools/blender
#
# 用法（在 v2 目录下）：
#   powershell -ExecutionPolicy Bypass -File tools\install\download-blender.ps1
#   powershell -ExecutionPolicy Bypass -File tools\install\download-blender.ps1 -ServerUrl http://127.0.0.1:8790
#
# 可选参数：
#   -Version 4.2.11           Blender 版本
#   -Mirror  https://...      下载镜像（默认阿里云；失败会给出官方地址让你手动下）
#   -ServerUrl http://...     给了就顺带写进服务端设置 previs.blenderPath
#   -Token   <访问令牌>      服务端开了 security.apiToken 时传
param(
  [string]$Version = "4.2.11",
  [string]$Mirror = "https://mirrors.aliyun.com/blender/release/Blender4.2",
  [string]$ServerUrl = "",
  [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # v2/
$tools = Join-Path $root "tools"
$dest = Join-Path $tools "blender"
$zip = Join-Path $tools "blender-$Version-windows-x64.zip"
$fileName = "blender-$Version-windows-x64.zip"
$url = "$($Mirror.TrimEnd('/'))/$fileName"

New-Item -ItemType Directory -Force -Path $tools | Out-Null
if (Test-Path $dest) {
  Write-Host "目标目录已存在：$dest（先删掉再跑，或直接用）"
} else {
  if (-not (Test-Path $zip)) {
    Write-Host "下载 $url"
    try {
      Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    } catch {
      Write-Host "镜像下载失败：$($_.Exception.Message)"
      Write-Host "请手动下载 https://download.blender.org/release/Blender4.2/$fileName 放到 $tools 后重跑本脚本"
      exit 1
    }
  }
  Write-Host "解压到 $dest"
  Expand-Archive -Path $zip -DestinationPath $dest -Force
}

$exe = Get-ChildItem -Path $dest -Recurse -Filter blender.exe -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $exe) {
  Write-Host "没找到 blender.exe（解压结构可能变了）：$dest"
  exit 1
}
Write-Host "Blender 可执行文件：$exe"

if ($ServerUrl) {
  $headers = @{ "Content-Type" = "application/json" }
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $body = @{ previs = @{ blenderPath = $exe } } | ConvertTo-Json -Depth 6
  try {
    Invoke-RestMethod -Uri "$($ServerUrl.TrimEnd('/'))/api/settings" -Method Put -Headers $headers -Body $body | Out-Null
    Write-Host "已写入服务端设置：previs.blenderPath"
  } catch {
    Write-Host "写入服务端设置失败（不影响文件下载）：$($_.Exception.Message)"
  }
}
