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
start "" pythonw tray_manager\tray_manager.py
if errorlevel 1 (
    echo [ERROR] Failed to start tray manager.
    pause
    exit /b 1
)

echo [INFO] Tray manager started. Check the Windows notification area.
exit /b 0
