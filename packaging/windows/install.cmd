@echo off
setlocal
powershell.exe -NoLogo -NoProfile -File "%~dp0manage.ps1" -Action Install
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
