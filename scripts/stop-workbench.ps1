$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "data\server.pid"
$candidates = @()

# 判断某个 PID 是不是"正在跑 server/index.js 的 node 进程"。
# 命令行里的路径分隔符可能是 \ 或 /，也可能是相对路径（node server/index.js），
# 所以统一用 *server*index.js* 匹配，不依赖分隔符（用 *server/index.js* 会漏掉 server\index.js）。
function Test-WorkbenchProcess([int]$procId) {
  $detail = Get-CimInstance Win32_Process -Filter "ProcessId = $procId"
  if (-not $detail) { return $false }
  if ($detail.Name -ne "node.exe") { return $false }
  return ($detail.CommandLine -like "*server*index.js*")
}

if (Test-Path $pidFile) {
  $storedId = 0
  [void][int]::TryParse((Get-Content $pidFile -Raw -ErrorAction SilentlyContinue), [ref]$storedId)
  if ($storedId -gt 0 -and (Test-WorkbenchProcess $storedId)) {
    $candidates += $storedId
  }
}

if (-not $candidates) {
  $connection = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($connection) {
    $ownerId = [int]$connection.OwningProcess
    if (Test-WorkbenchProcess $ownerId) {
      $candidates += $ownerId
    }
  }
}

if (-not $candidates) {
  Write-Host "未发现正在运行的后端服务（8787 端口没有 node 服务在监听）。"
  exit 0
}

foreach ($procId in $candidates) {
  Stop-Process -Id $procId -Force
  Write-Host "已关闭后端服务进程：$procId"
}

if (Test-Path $pidFile) {
  [System.IO.File]::Delete($pidFile)
}
