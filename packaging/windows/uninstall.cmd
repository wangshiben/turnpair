@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0manage.ps1" -Action Uninstall
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
