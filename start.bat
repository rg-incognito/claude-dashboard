@echo off
title Claude Command Center
cd /d "%~dp0"
if not exist node_modules (
    echo Installing dependencies...
    call npm install
)
echo.
echo   Starting Claude Command Center...
echo   Open: http://localhost:3847
echo.
node server.js
pause
