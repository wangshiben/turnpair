@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-gamepad-driver.ps1"
if errorlevel 1 pause
