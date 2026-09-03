param(
  [switch]$NoBuild,
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$port = 8787
$healthUrl = "http://127.0.0.1:$port/api/health"
$appUrl = "http://127.0.0.1:$port"
$pidFile = Join-Path $root "data\server.pid"

function Test-Server {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $healthUrl -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (Test-Server) {
  Write-Host "工作台已经在运行：$appUrl"
  if (-not $NoBrowser) {
    Start-Process $appUrl
  }
  exit 0
}

if (-not (Test-Path (Join-Path $root "node_modules"))) {
  Write-Host "首次运行，正在安装依赖..."
  & npm.cmd install
  if ($LASTEXITCODE -ne 0) {
    throw "依赖安装失败，请检查网络后重试。"
  }
}

if (-not $NoBuild) {
  Write-Host "正在构建前端..."
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) {
    throw "前端构建失败。"
  }
}

$logsDir = Join-Path $root "data\logs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
$outLog = Join-Path $logsDir "server.out.log"
$errLog = Join-Path $logsDir "server.err.log"
$node = (Get-Command node -ErrorAction Stop).Source

$process = Start-Process -FilePath $node -ArgumentList "server/index.js" -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
Set-Content -LiteralPath $pidFile -Value $process.Id

$ready = $false
for ($i = 0; $i -lt 40; $i += 1) {
  Start-Sleep -Milliseconds 500
  if (Test-Server) {
    $ready = $true
    break
  }
  if ($process.HasExited) {
    $detail = ""
    if (Test-Path $errLog) {
      $detail = (Get-Content $errLog -Raw -ErrorAction SilentlyContinue)
    }
    throw "工作台启动失败：$detail"
  }
}

if (-not $ready) {
  throw "工作台启动超时，请查看 data\logs\server.err.log。"
}

Write-Host "工作台已启动：$appUrl"
if (-not $NoBrowser) {
  Start-Process $appUrl
}
