# v2 守护脚本：由 Windows 计划任务每 5 分钟跑一次（不挂在编辑器/终端的进程树里，
# 所以编辑器更新重启不会把它和它拉起的东西一起带走）。
#   1) ComfyUI 8188 不在监听 → 用整合包的 python 拉起来
#   2) 8188 正常 → 交给 tools/video-fix-watch.mjs 判断超分（已完成/失败/在跑/该拉起）
$ErrorActionPreference = 'SilentlyContinue'
$V2 = 'E:\autoxiaoshuo\v2'
$COMFY = 'F:\Comfyui-WF-2026.8.8'
$NODE = 'C:\Program Files\nodejs\node.exe'
$log = Join-Path $V2 'tmp-keepalive.log'

function Write-Log($msg) {
  Add-Content -Path $log -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
}

$listen = Get-NetTCPConnection -LocalPort 8188 -State Listen
# 启动中（进程已在、端口还没开）不要再拉第二个：两个实例会抢显存/端口。
$starting = Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like '*ComfyUI\main.py*' -or $_.CommandLine -like '*ComfyUI/main.py*' }
if (-not $listen -and $starting) {
  Write-Log 'ComfyUI 进程已在启动中，等端口'
  exit 0
}
if (-not $listen) {
  Write-Log 'ComfyUI 8188 未监听 → 启动'
  Start-Process -FilePath (Join-Path $COMFY 'python\python.exe') `
    -ArgumentList (Join-Path $COMFY 'ComfyUI\main.py'), '--listen', '0.0.0.0', '--dont-upcast-attention', '--preview-method', 'auto', '--disable-smart-memory', '--cuda-malloc' `
    -WorkingDirectory (Join-Path $COMFY 'ComfyUI') -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $V2 'tmp-comfyui.out.log') `
    -RedirectStandardError (Join-Path $V2 'tmp-comfyui.err.log')
  exit 0
}

# ComfyUI 在 → 只做超分看护（脚本内部会判断该不该拉起）
$out = & $NODE (Join-Path $V2 'tools\video-fix-watch.mjs') 2>&1
Write-Log ('watch: ' + (($out | Out-String).Trim() -replace "`r?`n", ' '))
