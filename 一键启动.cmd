@echo off
rem Start the four local proxy services (idempotent).
title Start Local Services
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
echo.
pause
