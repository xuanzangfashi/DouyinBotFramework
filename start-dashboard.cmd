@echo off
setlocal EnableExtensions DisableDelayedExpansion

pushd "%~dp0" || exit /b 1
call ".\prepare-start.cmd"
if not errorlevel 1 "%DOUYIN_NODE%" "%CD%\dashboard.mjs" %*
set "DOUYIN_EXIT=%ERRORLEVEL%"
popd
exit /b %DOUYIN_EXIT%
