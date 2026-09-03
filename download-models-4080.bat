@echo off
chcp 65001 >nul
title MiniMax H3 model downloader - 4080 node
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0download-models-4080.ps1"
echo.
pause
