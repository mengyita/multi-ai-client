@echo off
setlocal
cd /d %~dp0
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install Node.js LTS from https://nodejs.org then run this again.
  pause
  exit /b 1
)
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set npm_config_electron_mirror=https://npmmirror.com/mirrors/electron/
if not exist node_modules\electron\package.json (
  echo First run: installing dependencies via China mirror. Please wait...
  call npm install --no-audit --no-fund --registry=https://registry.npmmirror.com --loglevel=info
  if errorlevel 1 (
    echo Dependency install failed. Check your network and run this again.
    pause
    exit /b 1
  )
)
if not exist node_modules\electron\dist\electron.exe (
  echo Downloading Electron binary ^(~150MB^) via China mirror. Please wait...
  call node node_modules\electron\install.js
  if errorlevel 1 (
    echo Electron download failed. Check your network and run this again.
    pause
    exit /b 1
  )
)
start "" node_modules\electron\dist\electron.exe .
endlocal
