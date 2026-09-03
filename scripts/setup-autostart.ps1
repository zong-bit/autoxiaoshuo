# Auto-Login + RDP + ComfyUI startup setup
# Requires admin - will prompt for UAC

$ErrorActionPreference = "Stop"

# Check if running as admin
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    # Relaunch as admin
    Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -Verb RunAs
    exit
}

Write-Host "=== 1/3 Setting up auto-login ===" -ForegroundColor Cyan
$winlogonPath = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
Set-ItemProperty -Path $winlogonPath -Name "AutoAdminLogon" -Value "1" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultUserName" -Value "selin" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultDomainName" -Value "3080ti-pc" -Type String -Force
Set-ItemProperty -Path $winlogonPath -Name "DefaultPassword" -Value "zxw11089816" -Type String -Force
Write-Host "OK" -ForegroundColor Green

Write-Host "`n=== 2/3 Setting RDP services to auto ===" -ForegroundColor Cyan
Set-Service -Name TermService -StartupType Automatic
Set-Service -Name UmRdpService -StartupType Automatic
Start-Service TermService -ErrorAction SilentlyContinue
Get-Service TermService, UmRdpService | Select-Object Name, StartType | Format-Table -AutoSize

Write-Host "`n=== 3/3 Adding ComfyUI to startup ===" -ForegroundColor Cyan
$startupDir = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup"
$comfyBat = Join-Path $startupDir "ComfyUI.bat"
@"
@echo off
cd /d D:\Comfyui-WF-2026.8.8
start "" "D:\Comfyui-WF-2026.8.8\python\python.exe" "D:\Comfyui-WF-2026.8.8\ComfyUI\main.py" --listen 0.0.0.0 --port 8188
"@ | Set-Content -Path $comfyBat -Encoding ASCII
Write-Host "Created: $comfyBat" -ForegroundColor Green

Write-Host "`n=== VERIFY ===" -ForegroundColor Yellow
$cfg = Get-ItemProperty $winlogonPath
Write-Host "AutoAdminLogon: $($cfg.AutoAdminLogon)"
Write-Host "DefaultUserName: $($cfg.DefaultUserName)"
Write-Host "DefaultPassword: $(if($cfg.DefaultPassword){'SET'}else{'NOT SET'})"
Write-Host "RDP StartType: $((Get-Service TermService).StartType)"
Write-Host "Startup items:"
Get-ChildItem $startupDir | Select-Object -ExpandProperty Name | ForEach-Object { Write-Host "  - $_" }

Write-Host "`nAll done! Press Enter to close." -ForegroundColor Green
Read-Host
