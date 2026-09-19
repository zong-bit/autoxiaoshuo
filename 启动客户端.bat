@echo off
cd /d "%~dp0"

set "EXE=%~dp0client_flutter\build\windows\x64\runner\Release\xiaoshuo_client.exe"

if not exist "%EXE%" (
  echo.
  echo [ERROR] Client exe not found:
  echo   %EXE%
  echo.
  echo Build it first in the client_flutter folder:
  echo   flutter build windows --release
  echo.
  pause
  exit /b 1
)

start "" "%EXE%"
exit /b 0
