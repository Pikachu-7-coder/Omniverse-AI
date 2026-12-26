@echo off
setlocal
cd /d "%~dp0"
title Omniverse AI

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is required ^(22.5 or newer^).
  echo  Download it from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo  Installing dependencies for the first time...
  call npm install
  if errorlevel 1 (
    echo  Installation failed. See the messages above.
    pause
    exit /b 1
  )
)

echo  Starting Omniverse AI...
call npm start

if errorlevel 1 (
  echo.
  echo  The router exited with an error. See the messages above.
  pause
)
endlocal
