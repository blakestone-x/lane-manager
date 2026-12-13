@echo off
REM Lane Manager launcher for Windows.
REM Double-click this to launch, or copy a shortcut to your desktop.
REM No API key needed: lanes authenticate through your Claude Code login.

setlocal

REM Only the build runs in the package. Relative lane paths use the caller's directory.
if not exist "%~dp0..\dist\index.js" (
  pushd "%~dp0.." || exit /b 1
  echo Building...
  call npm install --silent && call npm run build --silent
  if errorlevel 1 (
    popd
    exit /b 1
  )
  popd
)

node "%~dp0..\dist\index.js" %*

REM Keep the desktop window open on error without hiding the exit status.
set "result=%errorlevel%"
if not "%result%"=="0" if "%~1"=="" pause
exit /b %result%
