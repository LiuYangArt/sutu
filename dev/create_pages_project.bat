@echo off
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
set "PROJECT_NAME=%~1"
set "PRODUCTION_BRANCH=%~2"

if "%PROJECT_NAME%"=="" set "PROJECT_NAME=sutu-web-mvp"
if "%PRODUCTION_BRANCH%"=="" set "PRODUCTION_BRANCH=master"

powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%create_pages_project.ps1" -ProjectName "%PROJECT_NAME%" -ProductionBranch "%PRODUCTION_BRANCH%"
set "exit_code=%errorlevel%"

if not "%exit_code%"=="0" (
  echo [Sutu] ERROR: create_pages_project failed.
)

exit /b %exit_code%
