@echo off
setlocal
cd /d "%~dp0"
set PYTHONIOENCODING=utf-8
set KRONOS_INSTANCE_TAG=PC

if exist "%~dp0data\kronos.pid" (
    echo Existing Kronos instance detected. Stopping cleanly before restart...
    call "%~dp0stop_kronos_standalone.bat"
    timeout /t 1 /nobreak >nul
)

echo Starting Kronos Standalone 24/7 Supervisor (Auto-Restart + Auto-Update)...
where pythonw >nul 2>&1
if %ERRORLEVEL%==0 (
    start "" pythonw -X utf8 "%~dp0scripts\standalone_daemon.py"
) else (
    start "" /MIN python -X utf8 "%~dp0scripts\standalone_daemon.py"
)
echo Kronos Standalone launched in background.
echo Dashboard: http://localhost:7070  ^|  Alpha Brain: http://localhost:7070/alpha-brain
echo Logs: %~dp0logs\kronos_standalone.log
endlocal
