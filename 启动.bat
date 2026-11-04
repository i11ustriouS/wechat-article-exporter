@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto NONODE
node "%~dp0server.mjs"
echo.
pause
exit /b 0
:NONODE
echo.
echo   Node.js not found.
echo   Install Node.js 22 or newer: https://nodejs.org/
echo.
pause
exit /b 1