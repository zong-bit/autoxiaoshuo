@echo off
echo ====================================
echo   Auto-Login + RDP + ComfyUI Setup
echo ====================================
echo.

:: Check admin
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo ERROR: Please run as Administrator!
    echo Right-click this file -^> Run as administrator
    pause
    exit /b 1
)

echo [1/3] Setting up auto-login...
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon /t REG_SZ /d 1 /f >nul
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultUserName /t REG_SZ /d selin /f >nul
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultDomainName /t REG_SZ /d 3080ti-pc /f >nul
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultPassword /t REG_SZ /d zxw11089816 /f >nul
echo OK

echo.
echo [2/3] Setting RDP services to auto-start...
sc config TermService start= auto >nul
sc config UmRdpService start= auto >nul
net start TermService 2>nul
echo OK

echo.
echo [3/3] Creating ComfyUI startup...
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"

:: Remove old H3 startup if exists
if exist "%STARTUP%\H3-Workbench.bat" del "%STARTUP%\H3-Workbench.bat"

echo @echo off > "%STARTUP%\ComfyUI.bat"
echo cd /d D:\Comfyui-WF-2026.8.8 >> "%STARTUP%\ComfyUI.bat"
echo start "" "D:\Comfyui-WF-2026.8.8\python\python.exe" "D:\Comfyui-WF-2026.8.8\ComfyUI\main.py" --listen 0.0.0.0 --port 8188 >> "%STARTUP%\ComfyUI.bat"
echo OK

echo.
echo ====================================
echo   Verifying...
echo ====================================
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon
sc qc TermService | findstr START_TYPE
echo.
echo Startup items:
dir /b "%STARTUP%"

echo.
echo ====================================
echo   Done! All configured.
echo   Next reboot will auto-login and
echo   start ComfyUI + RDP
echo ====================================
echo.
pause
