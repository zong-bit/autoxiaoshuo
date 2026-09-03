@echo off
echo Adding ComfyUI to startup...
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"

echo @echo off > "%STARTUP%\ComfyUI.bat"
echo cd /d D:\Comfyui-WF-2026.8.8 >> "%STARTUP%\ComfyUI.bat"
echo start "" "D:\Comfyui-WF-2026.8.8\python\python.exe" "D:\Comfyui-WF-2026.8.8\ComfyUI\main.py" --listen 0.0.0.0 --port 8188 >> "%STARTUP%\ComfyUI.bat"

echo Done. Startup folder:
dir /b "%STARTUP%"
echo.
pause
