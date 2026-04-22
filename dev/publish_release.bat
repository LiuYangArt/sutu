@echo off
setlocal EnableExtensions EnableDelayedExpansion

if not defined CF_PAGES_PROJECT set "CF_PAGES_PROJECT=sutu-web-mvp"
if not defined CF_PAGES_PRODUCTION_BRANCH set "CF_PAGES_PRODUCTION_BRANCH=master"
if not defined RELEASE_HELPER_NONINTERACTIVE set "RELEASE_HELPER_NONINTERACTIVE=0"
if not defined RELEASE_HELPER_NO_PAUSE set "RELEASE_HELPER_NO_PAUSE=0"

cd /d "%~dp0.." || (
    echo [ERROR] Failed to switch to repo root.
    call :maybe_pause
    exit /b 1
)

node -e "const v = require('./package.json').version; const [ma, mi, pa] = v.split('.').map(Number); console.log('set CURRENT_VERSION=' + v); console.log('set NEXT_PATCH=' + ma + '.' + mi + '.' + (pa + 1)); console.log('set NEXT_MINOR=' + ma + '.' + (mi + 1) + '.0'); console.log('set NEXT_MAJOR=' + (ma + 1) + '.0.0');" > versions.bat
if errorlevel 1 (
    echo [ERROR] Failed to read version from package.json.
    call :maybe_pause
    exit /b 1
)

call versions.bat
if errorlevel 1 (
    echo [ERROR] Failed to parse version values.
    del versions.bat >nul 2>nul
    call :maybe_pause
    exit /b 1
)
del versions.bat >nul 2>nul

:menu
if "%RELEASE_HELPER_NONINTERACTIVE%"=="1" goto automation_menu
cls
echo ========================================================
echo                 Sutu Release Helper
echo ========================================================
echo.
echo  Current version: !CURRENT_VERSION!
echo.
echo  Select release type:
echo.
echo  [1] Patch  : bug fixes   (!CURRENT_VERSION! -^> !NEXT_PATCH!)
echo  [2] Minor  : new features (!CURRENT_VERSION! -^> !NEXT_MINOR!)
echo  [3] Major  : breaking changes (!CURRENT_VERSION! -^> !NEXT_MAJOR!)
echo  [4] Exit
echo  [5] Remote package preview (no release)
echo.
echo ========================================================
echo.

set "choice="
set /p "choice=Select [1-5]: "

if "%choice%"=="1" set "vtype=patch"
if "%choice%"=="2" set "vtype=minor"
if "%choice%"=="3" set "vtype=major"
if "%choice%"=="4" goto :eof
if "%choice%"=="5" goto preview_build

if not defined vtype (
    echo Invalid input.
    timeout /t 2 >nul
    goto menu
)
goto after_menu

:automation_menu
set "choice=%RELEASE_HELPER_CHOICE%"
if not defined choice set "choice=1"
echo [AUTO] Select [1-5]: !choice!
if "%choice%"=="1" set "vtype=patch"
if "%choice%"=="2" set "vtype=minor"
if "%choice%"=="3" set "vtype=major"
if "%choice%"=="4" goto :eof
if "%choice%"=="5" goto preview_build
if not defined vtype (
    echo [ERROR] Invalid RELEASE_HELPER_CHOICE: !choice!
    exit /b 1
)

:after_menu

echo.
echo --------------------------------------------------------
echo [0/2] Local pre-release check
echo --------------------------------------------------------
echo.
set "run_local_check="
if "%RELEASE_HELPER_NONINTERACTIVE%"=="1" (
    set "run_local_check=%RELEASE_HELPER_RUN_LOCAL_CHECK%"
    if not defined run_local_check set "run_local_check=N"
    echo [AUTO] Run local checks first? Y/N [Y recommended]: !run_local_check!
) else (
    set /p "run_local_check=Run local checks first? Y/N [Y recommended]: "
)

if /i "!run_local_check!"=="Y" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pre_release_check.ps1"
    if errorlevel 1 (
        echo.
        echo [ERROR] Local checks failed.
        set "force_publish="
        if "%RELEASE_HELPER_NONINTERACTIVE%"=="1" (
            set "force_publish=%RELEASE_HELPER_FORCE_PUBLISH%"
            if not defined force_publish set "force_publish=N"
            echo [AUTO] Continue release anyway? Y/N: !force_publish!
        ) else (
            set /p "force_publish=Continue release anyway? Y/N: "
        )
        if /i not "!force_publish!"=="Y" (
            echo Release cancelled. Returning to menu.
            timeout /t 2 >nul
            set "vtype="
            goto menu
        )
    )
) else (
    echo Local checks skipped.
)

set "release_branch="
for /f %%i in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "release_branch=%%i"
if not defined release_branch (
    echo.
    echo [ERROR] Unable to detect current git branch.
    set "vtype="
    call :maybe_pause
    goto menu
)
if /i "!release_branch!"=="HEAD" (
    echo.
    echo [ERROR] Detached HEAD is not allowed for release.
    echo Please checkout !CF_PAGES_PRODUCTION_BRANCH! branch first.
    set "vtype="
    call :maybe_pause
    goto menu
)
if /i not "!release_branch!"=="!CF_PAGES_PRODUCTION_BRANCH!" (
    echo.
    echo [ERROR] Release is only allowed on !CF_PAGES_PRODUCTION_BRANCH!.
    echo Current branch: !release_branch!
    echo Please merge to !CF_PAGES_PRODUCTION_BRANCH! and retry.
    set "vtype="
    call :maybe_pause
    goto menu
)

call :ensure_remote_branch_ready "!release_branch!"
if errorlevel 1 (
    set "vtype="
    call :maybe_pause
    goto menu
)

call :ensure_clean_git_worktree
if errorlevel 1 (
    set "vtype="
    call :maybe_pause
    goto menu
)

echo.
echo --------------------------------------------------------
echo [1/2] Running npm version !vtype! ...
echo --------------------------------------------------------
echo.
echo  This will:
echo    1. Update package.json version
echo    2. Sync tauri.conf.json and Cargo.toml
echo    3. Create git commit and tag
echo.
call npm version !vtype!
if errorlevel 1 (
    echo.
    echo [ERROR] Version update failed.
    echo Please check local git status.
    call :maybe_pause
    set "vtype="
    goto menu
)

set "released_version="
for /f %%i in ('node -e "process.stdout.write(require('./package.json').version)" 2^>nul') do set "released_version=%%i"
if not defined released_version (
    echo.
    echo [ERROR] Failed to read released version after npm version.
    call :maybe_pause
    set "vtype="
    goto menu
)
set "release_tag=v!released_version!"

echo.
echo --------------------------------------------------------
echo [2/2] Push release tag to GitHub
echo --------------------------------------------------------
echo This will trigger GitHub Actions release build for Windows and macOS.
echo Target branch: !release_branch!
echo Target tag   : !release_tag!
echo.
set "confirm="
if "%RELEASE_HELPER_NONINTERACTIVE%"=="1" (
    set "confirm=%RELEASE_HELPER_CONFIRM_PUSH%"
    if not defined confirm set "confirm=Y"
    echo [AUTO] Push now? Y/N: !confirm!
) else (
    set /p "confirm=Push now? Y/N: "
)

if /i "!confirm!"=="N" (
    echo.
    echo Push cancelled. Version/tag remain local.
    echo You can push later with:
    echo   git push origin !release_branch! !release_tag!
    call :maybe_pause
    goto :eof
)

if /i not "!confirm!"=="Y" (
    echo.
    echo [ERROR] Invalid input: "!confirm!"
    echo Please enter Y or N.
    call :maybe_pause
    set "vtype="
    goto menu
)

echo.
echo Pushing release branch...
git push origin "!release_branch!"
if not !errorlevel! equ 0 (
    echo.
    echo [ERROR] Branch push failed. Check network and git config.
    echo Retry with:
    echo   git push origin !release_branch!
    call :maybe_pause
    goto :eof
)

set "remote_branch_ref="
for /f %%i in ('git ls-remote --heads origin "refs/heads/!release_branch!" 2^>nul') do set "remote_branch_ref=%%i"

if not defined remote_branch_ref (
    echo [ERROR] Branch push returned success, but remote branch !release_branch! was not found.
    echo Please verify remote state before continuing.
    call :maybe_pause
    set "vtype="
    goto menu
)

echo Pushing release tag...
git push origin "refs/tags/!release_tag!:refs/tags/!release_tag!"
if not !errorlevel! equ 0 (
    echo.
    echo [ERROR] Tag push failed. GitHub release workflow is triggered by the tag push.
    echo Retry with:
    echo   git push origin refs/tags/!release_tag!:refs/tags/!release_tag!
    call :maybe_pause
    goto :eof
)

set "remote_tag_ref="
for /f %%i in ('git ls-remote --tags origin "refs/tags/!release_tag!" 2^>nul') do set "remote_tag_ref=%%i"

if not defined remote_tag_ref (
    echo [ERROR] Tag push returned success, but remote tag !release_tag! was not found.
    echo Please verify remote state before continuing.
    call :maybe_pause
    set "vtype="
    goto menu
)

echo.
echo --------------------------------------------------------
echo [3/3] Deploy web production to Cloudflare Pages
echo --------------------------------------------------------
set "WEB_DEPLOY_OK=1"

where wrangler >nul 2>nul
if errorlevel 1 (
    echo [ERROR] wrangler CLI not found.
    echo Install: npm i -g wrangler
    echo Release tag is already pushed. Please deploy web production manually.
    set "WEB_DEPLOY_OK=0"
)

if "!WEB_DEPLOY_OK!"=="1" (
    call wrangler whoami >nul 2>nul
    if errorlevel 1 (
        echo [ERROR] Cloudflare auth missing or expired.
        echo Run: wrangler login
        echo Release tag is already pushed. Please deploy web production manually.
        set "WEB_DEPLOY_OK=0"
    )
)

if "!WEB_DEPLOY_OK!"=="1" (
    echo Building web bundle ^(VITE_RUNTIME_TARGET=web^)...
    set "VITE_RUNTIME_TARGET=web"
    call pnpm run build:dev
    if errorlevel 1 (
        echo [ERROR] Web build failed. Release tag is already pushed.
        echo Please run production web deploy manually after fixing build.
        set "WEB_DEPLOY_OK=0"
    )
)
set "VITE_RUNTIME_TARGET="

if "!WEB_DEPLOY_OK!"=="1" (
    if not exist "dist\index.html" (
        echo [ERROR] Missing dist\index.html after web build.
        echo Release tag is already pushed. Please deploy web production manually.
        set "WEB_DEPLOY_OK=0"
    )
)

if "!WEB_DEPLOY_OK!"=="1" (
    set "WEB_DEPLOY_COMMIT_HASH="
    for /f %%i in ('git rev-parse HEAD 2^>nul') do set "WEB_DEPLOY_COMMIT_HASH=%%i"

    echo Deploying to Cloudflare Pages project: !CF_PAGES_PROJECT! ^(branch: !CF_PAGES_PRODUCTION_BRANCH!^)
    if defined WEB_DEPLOY_COMMIT_HASH (
        call wrangler pages deploy dist --project-name "!CF_PAGES_PROJECT!" --branch "!CF_PAGES_PRODUCTION_BRANCH!" --commit-hash "!WEB_DEPLOY_COMMIT_HASH!" --commit-dirty=true
    ) else (
        call wrangler pages deploy dist --project-name "!CF_PAGES_PROJECT!" --branch "!CF_PAGES_PRODUCTION_BRANCH!" --commit-dirty=true
    )
    if errorlevel 1 (
        echo [ERROR] Web production deploy failed.
        echo Release tag is already pushed. Please retry deploy manually.
        set "WEB_DEPLOY_OK=0"
    ) else (
        echo [OK] Web production deploy succeeded.
    )
)

echo.
echo ========================================================
echo Release push succeeded.
echo Check build progress:
echo https://github.com/LiuYangArt/sutu/actions
echo Public downloads:
echo https://github.com/LiuYangArt/sutu-releases/releases
echo Web production:
echo https://sutu-web-mvp.pages.dev
if "!WEB_DEPLOY_OK!"=="0" (
    echo Web deploy status:
    echo FAILED - please run deploy manually after fixing issues.
)
echo ========================================================

call :maybe_pause
goto :eof

:ensure_remote_branch_ready
set "target_branch=%~1"
if not defined target_branch (
    echo.
    echo [ERROR] Missing target branch for remote sync check.
    exit /b 1
)

echo.
echo [INFO] Fetching origin/!target_branch! before release...
git fetch origin "!target_branch!" >nul 2>nul
if errorlevel 1 (
    echo.
    echo [ERROR] Failed to fetch origin/!target_branch!.
    echo Release aborted before version bump.
    exit /b 1
)

set "ahead_count="
set "behind_count="
for /f "tokens=1,2" %%A in ('git rev-list --left-right --count "!target_branch!...origin/!target_branch!" 2^>nul') do (
    set "ahead_count=%%A"
    set "behind_count=%%B"
)

if not defined ahead_count (
    echo.
    echo [ERROR] Failed to compare local and remote branches.
    echo Release aborted before version bump.
    exit /b 1
)

if not "!behind_count!"=="0" (
    echo.
    echo [ERROR] Local branch is behind origin/!target_branch!.
    echo Local ahead : !ahead_count!
    echo Local behind: !behind_count!
    echo Release aborted before version bump to avoid creating a local-only tag/commit.
    echo Please pull or rebase onto origin/!target_branch! first.
    exit /b 1
)

exit /b 0

:ensure_clean_git_worktree
set "git_status_file=%TEMP%\sutu-release-git-status-%RANDOM%-%RANDOM%.txt"
git update-index --refresh -q >nul 2>nul || git update-index --really-refresh -q >nul 2>nul
git status --short --untracked-files=normal > "%git_status_file%" 2>nul
if errorlevel 1 (
    echo.
    echo [ERROR] Failed to inspect git working tree.
    if exist "%git_status_file%" del "%git_status_file%" >nul 2>nul
    exit /b 1
)

set "git_status_size=0"
for %%A in ("%git_status_file%") do set "git_status_size=%%~zA"

if not "%git_status_size%"=="0" (
    echo.
    echo [ERROR] Git working directory is not clean.
    echo Release versioning uses npm version and requires a clean worktree.
    echo Commit, stash, or discard pending changes before publishing.
    echo.
    echo Pending changes:
    type "%git_status_file%"
    del "%git_status_file%" >nul 2>nul
    exit /b 1
)

del "%git_status_file%" >nul 2>nul
exit /b 0

:preview_build
echo.
echo --------------------------------------------------------
echo Trigger remote package preview (no release)
echo --------------------------------------------------------

set "current_branch="
for /f %%i in ('git rev-parse --abbrev-ref HEAD') do set "current_branch=%%i"
if not defined current_branch set "current_branch=!CF_PAGES_PRODUCTION_BRANCH!"

echo Current branch: !current_branch!
echo Triggering workflow: package-preview.yml
gh workflow run package-preview.yml --ref !current_branch!

if !errorlevel! equ 0 (
    echo.
    echo Remote package preview triggered.
    echo See workflow runs:
    echo https://github.com/LiuYangArt/sutu/actions/workflows/package-preview.yml
) else (
    echo.
    echo [ERROR] Failed to trigger preview workflow.
    set "default_branch="
    for /f %%i in ('gh repo view --json defaultBranchRef --jq ".defaultBranchRef.name" 2^>nul') do set "default_branch=%%i"
    if not defined default_branch set "default_branch=!CF_PAGES_PRODUCTION_BRANCH!"

    echo Default branch: !default_branch!
    echo Current branch: !current_branch!
    echo.
    echo Most likely cause:
    echo - package-preview.yml does not exist on remote default branch yet.
    echo.
    if /i "!current_branch!"=="!default_branch!" (
        set "push_now="
        set /p "push_now=Push current branch now and retry? Y/N: "
        if /i "!push_now!"=="Y" (
            git push -u origin !current_branch!
            if !errorlevel! equ 0 (
                echo.
                echo Retrying workflow trigger...
                gh workflow run package-preview.yml --ref !current_branch!
                if !errorlevel! equ 0 (
                    echo.
                    echo Remote package preview triggered.
                    echo See workflow runs:
                    echo https://github.com/LiuYangArt/sutu/actions/workflows/package-preview.yml
                ) else (
                    echo.
                    echo [ERROR] Retry failed.
                    echo Open Actions page and verify workflow file exists on default branch.
                )
            ) else (
                echo.
                echo [ERROR] Push failed. Could not retry workflow trigger.
            )
        )
    ) else (
        echo Switch to default branch !default_branch! and push workflow file first.
        echo Then retry option [5].
    )
)

call :maybe_pause
goto menu

:maybe_pause
if "%RELEASE_HELPER_NO_PAUSE%"=="1" exit /b 0
pause
exit /b 0
