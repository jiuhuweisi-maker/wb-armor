@echo off
rem Fix Codex desktop update issues: stale SQLite journal, sandbox write ACL, reset model.
title Codex Update Fix
echo ============================================================
echo  Fix Codex after Check for Updates
echo  (readonly database / wont open / no models)
echo ============================================================
echo.
echo  Please quit Codex completely before continuing.
echo.
pause
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-codex-update.ps1"
echo.
timeout /t 8
