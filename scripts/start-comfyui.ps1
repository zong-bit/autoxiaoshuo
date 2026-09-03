$ErrorActionPreference = 'Stop'

$python = 'F:\Comfyui-WF-2026.8.8\python\python.exe'
$main = 'F:\Comfyui-WF-2026.8.8\ComfyUI\main.py'
$workdir = 'F:\Comfyui-WF-2026.8.8\ComfyUI'
$logDir = Join-Path $workdir 'user'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$out = Join-Path $logDir 'comfyui-hybrid.out.log'
$err = Join-Path $logDir 'comfyui-hybrid.err.log'
$argsList = @(
  $main,
  '--dont-upcast-attention',
  '--preview-method',
  'auto',
  '--disable-smart-memory',
  '--disable-cuda-malloc'
)

$process = Start-Process -FilePath $python -ArgumentList $argsList -WorkingDirectory $workdir -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
Write-Output "STARTED_PID=$($process.Id)"

$ready = $false
for ($i = 0; $i -lt 120; $i += 1) {
  Start-Sleep -Seconds 1
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8188/system_stats' -TimeoutSec 2
    if ($response.StatusCode -eq 200) {
      $ready = $true
      break
    }
  } catch {
  }
}

if ($ready) {
  Write-Output 'COMFY_READY'
} else {
  Write-Output 'COMFY_NOT_READY'
  if (Test-Path $err) {
    Get-Content $err -Tail 80
  }
  exit 1
}
