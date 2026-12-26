@echo off
title Codex2Web
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
exit /b %errorlevel%
