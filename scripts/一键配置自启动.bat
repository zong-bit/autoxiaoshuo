@echo off
chcp 65001 >nul
echo ====================================
echo   一键配置：自动登录 + RDP自启 + 后台自启
echo ====================================
echo.

:: 1. 导入自动登录注册表
echo [1/4] 配置自动登录...
reg import "W:\scripts\autologon.reg"
if %errorlevel% neq 0 (
    echo 失败！请右键"以管理员身份运行"
    pause
    exit /b 1
)
echo 成功

:: 2. RDP 服务设为自动启动
echo.
echo [2/4] RDP 服务设为自动启动...
sc config TermService start= auto
sc config UmRdpService start= auto
net start TermService 2>nul
echo 成功

:: 3. 创建启动项
echo.
echo [3/4] 创建开机自启项...
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"

echo @echo off > "%STARTUP%\ComfyUI.bat"
echo cd /d "D:\Comfyui-WF-2026.8.8" >> "%STARTUP%\ComfyUI.bat"
echo start "" "D:\Comfyui-WF-2026.8.8\python\python.exe" "D:\Comfyui-WF-2026.8.8\ComfyUI\main.py" --listen 0.0.0.0 --port 8188 >> "%STARTUP%\ComfyUI.bat"

echo @echo off > "%STARTUP%\H3-Workbench.bat"
echo cd /d "W:\" >> "%STARTUP%\H3-Workbench.bat"
echo start "" "W:\server\node.exe" "W:\server\index.js" >> "%STARTUP%\H3-Workbench.bat"
echo 成功

:: 4. 验证
echo.
echo [4/4] 验证配置...
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon
sc qc TermService | findstr START_TYPE

echo.
echo ====================================
echo   全部完成！
echo   下次重启会自动进系统并启动所有后台
echo ====================================
echo.
pause
