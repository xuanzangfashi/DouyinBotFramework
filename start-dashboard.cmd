@echo off
setlocal

where.exe /q node.exe
if errorlevel 1 goto bundled
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) < 22 ? 1 : 0)"
if errorlevel 1 goto bundled
node.exe "%~dp0dashboard.mjs" %*
exit /b %errorlevel%

:bundled
set "BOT_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%BOT_NODE%" (
    echo Node.js 22 or later is required. Install Node.js and reopen PowerShell. 1>&2
    exit /b 1
)
"%BOT_NODE%" "%~dp0dashboard.mjs" %*
exit /b %errorlevel%
