@echo off
echo Checking for process on port 3000...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :3000 ^| findstr LISTEN') do (
    echo Killing PID %%a
    taskkill /F /PID %%a
)
timeout /t 1 /nobreak >nul 2>&1
echo Building...
call npm run build
if not errorlevel 0 (
    echo Build failed!
    pause
    exit /b 1
)
echo Starting server...
set "AUTH_TOKEN=test"
call npm start
pause