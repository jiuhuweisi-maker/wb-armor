@echo off
rem Codex startup-race guard (auto-recover the known JS error dialog).
title Codex Guard
echo ============================================================
echo  Codex startup-race guard
echo ============================================================
echo.
echo  Detects the known Codex desktop startup crash dialog and
echo  automatically restarts Codex once. Keep this window open;
echo  minimize it if you like. Press Ctrl+C or close to stop.
echo.
:loop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0codex-crash-guard.ps1"
echo Guard exited unexpectedly; restarting in 3 seconds...
timeout /t 3 /nobreak >nul
goto loop
