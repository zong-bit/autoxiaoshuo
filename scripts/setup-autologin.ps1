# 配置自动登录 + RDP自启 + 后台服务自启
# 需要管理员权限运行

$ErrorActionPreference = "Stop"

Write-Host "=== 1. 配置自动登录 ==="
$winlogonPath = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
Set-ItemProperty -Path $winlogonPath -Name "AutoAdminLogon" -Value "1" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultUserName" -Value "selin" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultDomainName" -Value "3080ti-pc" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultPassword" -Value "zxw11089816" -Type String -Force

$cfg = Get-ItemProperty $winlogonPath
Write-Host "AutoAdminLogon:" $cfg.AutoAdminLogon
Write-Host "DefaultUserName:" $cfg.DefaultUserName
Write-Host "DefaultPassword:" $(if($cfg.DefaultPassword){"已设置"}else{"未设置"})

Write-Host "`n=== 2. RDP 服务设为自动 ==="
Set-Service -Name TermService -StartupType Automatic
Set-Service -Name UmRdpService -StartupType Automatic
Get-Service TermService, UmRdpService | Select-Object Name, Status, StartType | Format-Table -AutoSize

Write-Host "`n=== 3. 配置 ComfyUI 开机自启 ==="
$startupDir = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup"
$comfyBat = Join-Path $startupDir "ComfyUI.bat"
@"
@echo off
cd /d "D:\Comfyui-WF-2026.8.8"
start "" "D:\Comfyui-WF-2026.8.8\python\python.exe" "D:\Comfyui-WF-2026.8.8\ComfyUI\main.py" --listen 0.0.0.0 --port 8188
"@ | Set-Content -Path $comfyBat -Encoding ASCII
Write-Host "已创建: $comfyBat"

Write-Host "`n=== 4. 配置 H3 工作台开机自启 ==="
$h3Bat = Join-Path $startupDir "H3-Workbench.bat"
@"
@echo off
cd /d "W:\"
start "" "W:\server\node.exe" "W:\server\index.js"
"@ | Set-Content -Path $h3Bat -Encoding ASCII
Write-Host "已创建: $h3Bat"

Write-Host "`n=== 完成 ==="
Write-Host "自动登录、RDP自启、ComfyUI自启、H3工作台自启 全部配置完毕"
Write-Host "重启后会自动进入桌面并启动所有后台服务"
pause
