@echo off
setlocal
powershell.exe -NoLogo -NoProfile -File "%~dp0install-gamepad-driver.ps1"
if errorlevel 1 pause
