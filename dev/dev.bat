@echo off
REM Sutu Development Scripts
REM Usage: dev.bat [command] or double-click for menu

setlocal enabledelayedexpansion

set "PROJECT_DIR=%~dp0.."
cd /d "%PROJECT_DIR%"

REM If no argument, show interactive menu
if "%1"=="" goto menu

if "%1"=="install" goto install
if "%1"=="dev" goto dev
if "%1"=="dev-frontend" goto dev_frontend
if "%1"=="build" goto build
if "%1"=="build-release" goto build_release
if "%1"=="test" goto test
if "%1"=="check" goto check
if "%1"=="lint" goto lint
if "%1"=="format" goto format
if "%1"=="clean" goto clean
if "%1"=="sync-icons" goto sync_icons
if "%1"=="deploy-web" goto deploy_web
if "%1"=="deploy-web-production" goto deploy_web_production
if "%1"=="cleanup-web-preview" goto cleanup_web_preview
goto help

:menu
cls
echo.
echo   ============================================
echo        Sutu Development Menu
echo   ============================================
echo.
echo   [1] dev            Start development server
echo   [2] dev-frontend   Start frontend-only dev server (pnpm dev:frontend)
echo   [3] build          Build project (debug)
echo   [4] build-release  Build project (release)
echo   [5] install        Install dependencies
echo   [6] test           Run all tests
echo   [7] check          Run all checks
echo   [8] lint           Run linters
echo   [9] format         Format code
echo   [10] clean          Clean build artifacts
echo   [11] sync-icons    Regenerate all icon assets
echo   [12] deploy-web    Build web bundle and deploy preview to Cloudflare Pages
echo   [13] deploy-web-production  Build web bundle and deploy to Cloudflare Pages production
echo   [14] cleanup-web-preview  Delete current-branch Cloudflare preview deploys
echo   [0] exit           Exit
echo.
set /p choice="  Enter choice [1-14, 0 to exit]: "

if "%choice%"=="1" goto dev
if "%choice%"=="2" goto dev_frontend
if "%choice%"=="3" goto build
if "%choice%"=="4" goto build_release
if "%choice%"=="5" goto install
if "%choice%"=="6" goto test
if "%choice%"=="7" goto check
if "%choice%"=="8" goto lint
if "%choice%"=="9" goto format
if "%choice%"=="10" goto clean
if "%choice%"=="11" goto sync_icons
if "%choice%"=="12" goto deploy_web
if "%choice%"=="13" goto deploy_web_production
if "%choice%"=="14" goto cleanup_web_preview
if "%choice%"=="0" goto end
echo.
echo   Invalid choice, please try again.
timeout /t 2 >nul
goto menu

:install
echo.
echo [Sutu] Installing dependencies...
call pnpm install
if errorlevel 1 goto error
echo [Sutu] Dependencies installed successfully!
goto done

:dev
echo.
echo [Sutu] Starting development server...
call pnpm tauri dev
goto done

:dev_frontend
echo.
echo [Sutu] Starting frontend-only development server...
call pnpm dev:frontend
goto done

:build
echo.
echo [Sutu] Building project (debug)...
call pnpm run build:dev
if errorlevel 1 goto error
cd src-tauri
call cargo build
if errorlevel 1 goto error
echo [Sutu] Build completed!
goto done

:build_release
echo.
echo [Sutu] Building project (release)...
call pnpm run build:dev
if errorlevel 1 goto error
cd src-tauri
call cargo build --release
if errorlevel 1 goto error
echo [Sutu] Release build completed!
echo Output: src-tauri\target\release\
goto done

:test
echo.
echo [Sutu] Running tests...
call pnpm test
if errorlevel 1 goto error
cd src-tauri
call cargo test
if errorlevel 1 goto error
echo [Sutu] All tests passed!
goto done

:check
echo.
echo [Sutu] Running all checks...
call pnpm typecheck
if errorlevel 1 goto error
call pnpm lint
if errorlevel 1 goto error
cd src-tauri
call cargo clippy -- -D warnings
if errorlevel 1 goto error
call cargo test
if errorlevel 1 goto error
cd ..
call pnpm test
if errorlevel 1 goto error
echo [Sutu] All checks passed!
goto done

:lint
echo.
echo [Sutu] Running linters...
call pnpm lint
cd src-tauri
call cargo clippy -- -D warnings
goto done

:format
echo.
echo [Sutu] Formatting code...
call pnpm format
goto done

:clean
echo.
echo [Sutu] Cleaning build artifacts...
if exist node_modules rmdir /s /q node_modules
if exist dist rmdir /s /q dist
cd src-tauri
if exist target rmdir /s /q target
echo [Sutu] Cleaned!
goto done

:sync_icons
echo.
echo [Sutu] Regenerating icon assets...
call pnpm sync:icons
if errorlevel 1 goto error
echo [Sutu] Icon assets updated!
goto done

:deploy_web
echo.
echo [Sutu] Preparing preview web deployment to Cloudflare Pages...

where wrangler >nul 2>&1
if errorlevel 1 (
  echo [Sutu] ERROR: wrangler CLI not found.
  echo [Sutu] Install it first: npm i -g wrangler
  goto done
)

echo [Sutu] Checking Cloudflare auth status...
call wrangler whoami >nul 2>&1
if errorlevel 1 (
  echo [Sutu] ERROR: Cloudflare auth is missing or expired.
  echo [Sutu] Run: wrangler login
  goto done
)

if "%CF_PAGES_PROJECT%"=="" set "CF_PAGES_PROJECT=sutu-web-mvp"
if "%CF_PAGES_PRODUCTION_BRANCH%"=="" set "CF_PAGES_PRODUCTION_BRANCH=master"

if "%CF_PAGES_PROJECT%"=="" (
  echo [Sutu] ERROR: Project name is required.
  goto done
)

if "%CF_PAGES_BRANCH%"=="" (
  set "CURRENT_BRANCH="
  for /f %%i in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "CURRENT_BRANCH=%%i"
  if not "!CURRENT_BRANCH!"=="" (
    if /i not "!CURRENT_BRANCH!"=="HEAD" (
      set /p CF_PAGES_BRANCH="  Deploy branch (empty = current branch: !CURRENT_BRANCH!): "
      if "!CF_PAGES_BRANCH!"=="" set "CF_PAGES_BRANCH=!CURRENT_BRANCH!"
    )
  )
)

if "%CF_PAGES_BRANCH%"=="" (
  echo [Sutu] ERROR: Preview deploy requires a branch.
  goto done
)

if /i "%CF_PAGES_BRANCH%"=="%CF_PAGES_PRODUCTION_BRANCH%" (
  echo [Sutu] ERROR: Branch "%CF_PAGES_BRANCH%" is configured as production.
  echo [Sutu] Use "dev.bat deploy-web-production" for production deploys.
  goto done
)

echo [Sutu] Building web bundle with VITE_RUNTIME_TARGET=web...
set "VITE_RUNTIME_TARGET=web"
call pnpm run build:dev
if errorlevel 1 goto error

if not exist "dist\index.html" (
  echo [Sutu] ERROR: Missing dist\index.html after build.
  goto error
)

echo [Sutu] Deploying dist to project "%CF_PAGES_PROJECT%" on branch "%CF_PAGES_BRANCH%"...
call wrangler pages deploy dist --project-name "%CF_PAGES_PROJECT%" --branch "%CF_PAGES_BRANCH%"
if errorlevel 1 goto error

:deploy_web_after

echo [Sutu] Web deployment completed.
echo [Sutu] Note: local Tauri build/dev flow is unchanged.
goto done

:deploy_web_production
echo.
echo [Sutu] Preparing production web deployment to Cloudflare Pages...

where wrangler >nul 2>&1
if errorlevel 1 (
  echo [Sutu] ERROR: wrangler CLI not found.
  echo [Sutu] Install it first: npm i -g wrangler
  goto done
)

echo [Sutu] Checking Cloudflare auth status...
call wrangler whoami >nul 2>&1
if errorlevel 1 (
  echo [Sutu] ERROR: Cloudflare auth is missing or expired.
  echo [Sutu] Run: wrangler login
  goto done
)

if "%CF_PAGES_PROJECT%"=="" set "CF_PAGES_PROJECT=sutu-web-mvp"
if "%CF_PAGES_PRODUCTION_BRANCH%"=="" set "CF_PAGES_PRODUCTION_BRANCH=master"

set "CURRENT_BRANCH="
for /f %%i in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "CURRENT_BRANCH=%%i"
if "%CURRENT_BRANCH%"=="" (
  echo [Sutu] ERROR: Unable to detect current git branch.
  goto done
)

if /i "%CURRENT_BRANCH%"=="HEAD" (
  echo [Sutu] ERROR: Detached HEAD is not allowed for production deploy.
  goto done
)

if /i not "%CURRENT_BRANCH%"=="%CF_PAGES_PRODUCTION_BRANCH%" (
  echo [Sutu] ERROR: Production deploy must run from branch "%CF_PAGES_PRODUCTION_BRANCH%".
  echo [Sutu] Current branch: %CURRENT_BRANCH%
  goto done
)

echo [Sutu] Building web bundle with VITE_RUNTIME_TARGET=web...
set "VITE_RUNTIME_TARGET=web"
call pnpm run build:dev
if errorlevel 1 goto error

if not exist "dist\index.html" (
  echo [Sutu] ERROR: Missing dist\index.html after build.
  goto error
)

set "WEB_DEPLOY_COMMIT_HASH="
set "WEB_DEPLOY_COMMIT_MESSAGE="
for /f %%i in ('git rev-parse HEAD 2^>nul') do set "WEB_DEPLOY_COMMIT_HASH=%%i"
for /f "delims=" %%i in ('git log -1 --pretty^=%%s 2^>nul') do set "WEB_DEPLOY_COMMIT_MESSAGE=%%i"

echo [Sutu] Deploying dist to project "%CF_PAGES_PROJECT%" on production branch "%CF_PAGES_PRODUCTION_BRANCH%"...
if defined WEB_DEPLOY_COMMIT_HASH (
  if defined WEB_DEPLOY_COMMIT_MESSAGE (
    call wrangler pages deploy dist --project-name "%CF_PAGES_PROJECT%" --branch "%CF_PAGES_PRODUCTION_BRANCH%" --commit-hash "!WEB_DEPLOY_COMMIT_HASH!" --commit-message "!WEB_DEPLOY_COMMIT_MESSAGE!" --commit-dirty=true
  ) else (
    call wrangler pages deploy dist --project-name "%CF_PAGES_PROJECT%" --branch "%CF_PAGES_PRODUCTION_BRANCH%" --commit-hash "!WEB_DEPLOY_COMMIT_HASH!" --commit-dirty=true
  )
) else (
  call wrangler pages deploy dist --project-name "%CF_PAGES_PROJECT%" --branch "%CF_PAGES_PRODUCTION_BRANCH%" --commit-dirty=true
)
if errorlevel 1 goto error

echo [Sutu] Production web deployment completed.
echo [Sutu] Production URL: https://%CF_PAGES_PROJECT%.pages.dev
goto done

:cleanup_web_preview
echo.
echo [Sutu] Cleaning Cloudflare Pages preview deployments for one branch...
set "CLEAN_BRANCH=%2"
set "CLEAN_PROJECT=%CF_PAGES_PROJECT%"
if "%CLEAN_PROJECT%"=="" set "CLEAN_PROJECT=sutu-web-mvp"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cleanup_web_preview.ps1" -ProjectName "%CLEAN_PROJECT%" -Branch "%CLEAN_BRANCH%"
if errorlevel 1 goto error
goto done

:help
echo.
echo  Sutu Development Scripts
echo  ==============================
echo.
echo  Usage: dev.bat [command]
echo.
echo  Commands:
echo    install        Install all dependencies (pnpm + cargo)
echo    dev            Start development server with hot reload
echo    dev-frontend   Start frontend-only development server (pnpm dev:frontend)
echo    build          Build project (debug mode)
echo    build-release  Build project (release mode, optimized)
echo    test           Run all tests (frontend + Rust)
echo    check          Run all checks (typecheck, lint, test)
echo    lint           Run linters only
echo    format         Format all code
echo    clean          Remove all build artifacts
echo    sync-icons     Regenerate all icon assets from src-tauri/icons/icon.png
echo    deploy-web     Build web bundle and deploy preview to Cloudflare Pages
echo    deploy-web-production  Build web bundle and deploy production to Cloudflare Pages
echo    cleanup-web-preview  Delete preview deployments for target branch
echo.
goto done

:error
echo.
echo [Sutu] ERROR: Command failed!
goto done

:done
echo.
pause
goto end

:end
endlocal
