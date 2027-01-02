@echo off
cd /d "%~dp0"
rem Preserve the previous session before redirecting. Never start a second
rem native host that could compete for a physical WinTab context.
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; if (Get-Process -Name 'sutu-native-host' -ErrorAction SilentlyContinue) { Write-Host 'Sutu Native is already running. Close it normally before testing another build.'; exit 1 }; $p='input-wintab-last.log'; if ((Test-Path -LiteralPath $p) -and (Get-Item -LiteralPath $p).Length -gt 0) { Copy-Item -LiteralPath $p -Destination ('input-wintab-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)+'.log') }"
if errorlevel 1 (
  pause
  exit /b 1
)
set "SUTU_NATIVE_INPUT_DIAGNOSTICS=1"
"%~dp0sutu-native-host.exe" --native-launch --input-backend wintab --dev-mode > "%~dp0input-wintab-last.log" 2>&1
if errorlevel 1 pause
