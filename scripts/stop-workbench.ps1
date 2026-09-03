$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "data\server.pid"
$candidates = @()

if (Test-Path $pidFile) {
  $storedId = [int](Get-Content $pidFile -ErrorAction Stop)
  $process = Get-Process -Id $storedId -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -eq "node") {
    $detail = Get-CimInstance Win32_Process -Filter "ProcessId = $storedId"
    if ($detail -and $detail.CommandLine -like "*server/index.js*") {
      $candidates += $storedId
    }
  }
}

if (-not $candidates) {
  $connection = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($connection) {
    $ownerId = $connection.OwningProcess
    $detail = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId"
    if ($detail -and $detail.Name -eq "node.exe" -and $detail.CommandLine -like "*server/index.js*") {
      $candidates += $ownerId
    }
  }
}

foreach ($id in $candidates) {
  Stop-Process -Id $id -Force
  Write-Host "已关闭工作台进程：$id"
}

if (Test-Path $pidFile) {
  [System.IO.File]::Delete($pidFile)
}

if (-not $candidates) {
  Write-Host "未发现正在运行的工作台服务。"
}
