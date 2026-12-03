@echo off
rem Called from the project directory. Export the chosen executable to the launcher.
if not exist "package.json" (
    echo Startup failed: copy the full project folder, including package.json. 1>&2
    exit /b 1
)
set "DOUYIN_NODE="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" call :try_node "%%~$PATH:I"
if not defined DOUYIN_NODE if defined ProgramW6432 call :try_node "%ProgramW6432%\nodejs\node.exe"
if not defined DOUYIN_NODE if defined ProgramFiles call :try_node "%ProgramFiles%\nodejs\node.exe"
if not defined DOUYIN_NODE if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined DOUYIN_NODE call :try_node "%CD%\.runtime\node\node.exe"

if defined DOUYIN_NODE (
    "%DOUYIN_NODE%" --input-type=module -e "import('playwright-core').catch(() => process.exitCode = 1)"
    if not errorlevel 1 exit /b 0
)

"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\prepare-start.ps1"
if errorlevel 1 exit /b 1

if not defined DOUYIN_NODE call :try_node "%CD%\.runtime\node\node.exe"
if defined DOUYIN_NODE exit /b 0
echo Startup failed: Node.js 22 or later was not found. 1>&2
exit /b 1

:try_node
if not exist "%~1" exit /b 1
"%~1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if errorlevel 1 exit /b 1
set "DOUYIN_NODE=%~1"
exit /b 0
