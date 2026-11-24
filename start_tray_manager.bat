@echo off
setlocal
chcp 65001 >nul
title SoloInsight AI Tray Manager

cd /d "%~dp0"

python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python was not found. Please install Python 3.x first.
    pause
    exit /b 1
)

echo [INFO] Checking tray manager dependencies...
python -c "import pystray, PIL" >nul 2>&1
if errorlevel 1 (
    echo [INFO] Installing dependencies from tray_manager\requirements.txt...
    python -m pip install -r tray_manager\requirements.txt
    if errorlevel 1 (
        echo [ERROR] Dependency installation failed.
        echo [ERROR] Try running: python -m pip install -r tray_manager\requirements.txt
        pause
        exit /b 1
    )
)

echo [INFO] Starting SoloInsight AI tray manager...
echo [INFO] Cleaning old server process on port 4000...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$lines = netstat -ano -p tcp | Select-String ':4000';" ^
  "foreach ($line in $lines) {" ^
  "  $text = $line.ToString().Trim();" ^
  "  if ($text -match '\sLISTENING\s+(\d+)$') {" ^
  "    $targetPid = [int]$Matches[1];" ^
  "    if ($targetPid -gt 0 -and $targetPid -ne $PID) { taskkill /F /T /PID $targetPid | Out-Null }" ^
  "  }" ^
  "}" ^
  "exit 0"
python tray_manager\tray_manager.py
if errorlevel 1 (
    echo [ERROR] Failed to start tray manager.
    pause
    exit /b 1
)

echo [INFO] Tray manager process ended. If an error occurred, it should be visible above.
exit /b 0
