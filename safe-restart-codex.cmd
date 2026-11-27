@echo off
rem Safely restart Codex to avoid the local-host race dialog.
title Codex Safe Restart
echo ============================================================
echo  Codex safe restart
echo ============================================================
echo.
echo [1/3] Checking for stale Codex main processes...
set /a tries=0
:check
set /a tries+=1
set "FOUND="
for /f "tokens=1" %%p in ('tasklist /FI "IMAGENAME eq ChatGPT.exe" /NH ^| findstr /I "ChatGPT.exe"') do set "FOUND=1"
for /f "tokens=1" %%p in ('tasklist /FI "IMAGENAME eq Codex.exe" /NH ^| findstr /I "Codex.exe"') do set "FOUND=1"
if defined FOUND (
  if %tries% LEQ 15 (
    echo   Stale process still running, waiting... ^(%tries%/15^)
    timeout /t 1 /nobreak >nul
    goto check
  )
  echo   Timed out. Quit Codex from the tray icon, then run this script again.
  timeout /t 5
  exit /b 1
)
echo   No stale process found.

echo [2/3] Waiting for the app-server port to be released...
timeout /t 3 /nobreak >nul

echo [3/3] Launching Codex via the MSIX execution alias...
start "" "chatgpt-desktop.exe"

echo.
echo  Launched. If an error dialog still appears:
echo    1) Click OK to let the app exit
echo    2) Run this script again (known issue: second start succeeds)
echo.
timeout /t 4
