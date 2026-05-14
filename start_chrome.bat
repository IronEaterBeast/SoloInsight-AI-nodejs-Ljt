@echo off
setlocal

set "CHROME_PROFILE=%~dp0data\chrome-profile"
set "CHROME_URL=http://localhost:4000"

if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
) else if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" (
  set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
) else if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" (
  set "CHROME_EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"
) else (
  echo Chrome was not found. Please install Google Chrome first.
  pause
  exit /b 1
)

if not exist "%CHROME_PROFILE%" mkdir "%CHROME_PROFILE%"

start "" "%CHROME_EXE%" ^
  --remote-debugging-port=9222 ^
  --user-data-dir="%CHROME_PROFILE%" ^
  --no-first-run ^
  --no-default-browser-check ^
  "%CHROME_URL%"

endlocal
