@echo off
setlocal
powershell.exe -NoProfile -File "%~dp0mobile\Enable-Https.ps1"
if errorlevel 1 echo Setup stopped. Review the message above before retrying.
pause
