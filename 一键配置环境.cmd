@echo off
rem One-click: start local proxy services + Codex startup-race guard.
title Codex Guard
echo ============================================================
echo  One-click Codex environment setup
echo  - Starts the four local proxy services (idempotent)
echo  - Starts the Codex startup-race guard in a minimized window
echo ============================================================
echo.
start "Codex Guard" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-env.ps1"
echo.
echo  Guard is running in a minimized window titled "Codex Guard".
echo  Re-running this script will not start a second guard.
echo  Services and guard run independently; closing this window is safe.
echo.
timeout /t 5 >nul
