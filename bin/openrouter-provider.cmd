@echo off
setlocal
for /f "tokens=2 delims=:" %%A in ('chcp') do set "OLDCP=%%A"
chcp 65001 >nul
bun "%~dp0..\cli.ts" %*
set "RC=%ERRORLEVEL%"
if defined OLDCP chcp%OLDCP% >nul
exit /b %RC%
