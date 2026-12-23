@echo off
setlocal
cd /d "%~dp0"
set PID_FILE=%~dp0data\kronos.pid
if not exist "%PID_FILE%" (
    echo No data\kronos.pid found. Kronos Standalone may not be running.
    exit /b 0
)
for /f "usebackq tokens=1,2 delims=:" %%a in ("%PID_FILE%") do (
    echo Stopping Kronos Supervisor (PID %%a) and WebUI (PID %%b)...
    taskkill /PID %%b /T /F >nul 2>&1
    taskkill /PID %%a /T /F >nul 2>&1
)
del /f /q "%PID_FILE%" >nul 2>&1
echo Kronos Standalone stopped cleanly.
endlocal
