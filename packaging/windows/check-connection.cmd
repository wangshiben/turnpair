@echo off
setlocal
powershell.exe -NoLogo -NoProfile -File "%~dp0manage.ps1" -Action Check
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
