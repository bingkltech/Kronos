@echo off
setlocal
cd /d "%~dp0"
set STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\KronosStandalone24x7.vbs
set LEGACY_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Kronos247PaperFleet.vbs
if exist "%LEGACY_VBS%" (
    echo Removing legacy conflicting Startup launcher: %LEGACY_VBS%
    del /f /q "%LEGACY_VBS%"
)
for /f "delims=" %%p in ('where pythonw 2^>nul') do set PYW=%%p
if not defined PYW (
    for /f "delims=" %%p in ('where python 2^>nul') do set PYW=%%p
)
set SCRIPT_PATH=%~dp0scripts\standalone_daemon.py

echo Creating hidden Startup autorun launcher at:
echo   %STARTUP_VBS%
(
  echo Set WshShell = CreateObject("WScript.Shell"^)
  echo WshShell.CurrentDirectory = "%~dp0"
  echo WshShell.Run """%PYW%"" -X utf8 ""%SCRIPT_PATH%""", 0, False
) > "%STARTUP_VBS%"

if exist "%STARTUP_VBS%" (
    echo [OK] Kronos Standalone autorun installed. It will start silently on every PC restart/logon.
    echo To remove later: del "%STARTUP_VBS%"
) else (
    echo [ERROR] Could not create Startup launcher.
)
endlocal
