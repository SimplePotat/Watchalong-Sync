@echo off
setlocal
if not exist "%~dp0install.ps1" (
    echo Error: install.ps1 was not found next to install.bat.
    echo If you downloaded a ZIP file, extract the whole folder first and then run install.bat.
    echo.
    pause
    exit /b 1
)

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE=powershell"

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

echo "%cmdcmdline:"=%" | find /i "/c" >nul
if not errorlevel 1 (
    echo.
    pause
) else if not "%EXIT_CODE%"=="0" (
    echo.
    pause
)
exit /b %EXIT_CODE%
