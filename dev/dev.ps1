# Sutu Development Scripts
# Usage: .\dev.ps1 [command]

param(
    [Parameter(Position=0)]
    [ValidateSet("install", "dev", "build", "build-release", "test", "check", "lint", "format", "clean", "deploy-web", "deploy-web-production", "help")]
    [string]$Command = "help"
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $PSScriptRoot
$DefaultPagesProject = "sutu-web-mvp"
$DefaultProductionBranch = "master"

function Write-Step($message) {
    Write-Host "[Sutu] $message" -ForegroundColor Cyan
}

function Write-Success($message) {
    Write-Host "[Sutu] $message" -ForegroundColor Green
}

function Write-Error($message) {
    Write-Host "[Sutu] ERROR: $message" -ForegroundColor Red
}

function Get-PagesProject() {
    if ($env:CF_PAGES_PROJECT) { return $env:CF_PAGES_PROJECT }
    return $DefaultPagesProject
}

function Get-ProductionBranch() {
    if ($env:CF_PAGES_PRODUCTION_BRANCH) { return $env:CF_PAGES_PRODUCTION_BRANCH }
    return $DefaultProductionBranch
}

function Get-CurrentBranch() {
    $branch = git rev-parse --abbrev-ref HEAD 2>$null
    if ($LASTEXITCODE -ne 0) { return "" }
    return "$branch".Trim()
}

function Assert-WranglerAuth() {
    if (-not (Get-Command wrangler -ErrorAction SilentlyContinue)) {
        throw "wrangler CLI not found. Install: npm i -g wrangler"
    }
    wrangler whoami *> $null
    if ($LASTEXITCODE -ne 0) { throw "Cloudflare auth missing or expired. Run: wrangler login" }
}

function Build-WebBundle() {
    Write-Step "Building web bundle with VITE_RUNTIME_TARGET=web..."
    $env:VITE_RUNTIME_TARGET = "web"
    try {
        pnpm run build:dev
        if ($LASTEXITCODE -ne 0) { throw "Web build failed" }
    }
    finally {
        Remove-Item Env:VITE_RUNTIME_TARGET -ErrorAction SilentlyContinue
    }

    if (-not (Test-Path "dist/index.html")) {
        throw "Missing dist/index.html after web build"
    }
}

function Get-EntryAssetPathFromHtml([string]$html) {
    if (-not $html) { return "" }
    $match = [regex]::Match($html, '<script[^>]+src="/(?<path>assets/[^"]+\.js)"')
    if ($match.Success) {
        return $match.Groups["path"].Value
    }
    return ""
}

function Get-BuiltEntryAssetPath() {
    $html = Get-Content "dist/index.html" -Raw
    $entryAsset = Get-EntryAssetPathFromHtml $html
    if (-not $entryAsset) {
        throw "Unable to resolve built entry asset from dist/index.html"
    }
    return $entryAsset
}

function Invoke-WebPageWithRetry([string]$url, [int]$attempts = 6, [int]$sleepSeconds = 5) {
    $lastError = ""
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        try {
            $response = Invoke-WebRequest -Uri $url -UseBasicParsing -Headers @{
                "Cache-Control" = "no-cache"
                "Pragma"        = "no-cache"
            }
            if ($response.StatusCode -eq 200 -and $response.Content) {
                return $response
            }
            $lastError = "Unexpected status code: $($response.StatusCode)"
        }
        catch {
            $lastError = $_.Exception.Message
        }

        if ($attempt -lt $attempts) {
            Start-Sleep -Seconds $sleepSeconds
        }
    }

    throw "Request to '$url' did not succeed after $attempts attempts. Last error: $lastError"
}

function Get-DeploymentUrlFromOutput([object[]]$deployOutput, [string]$project) {
    $text = ($deployOutput | Out-String)
    $pattern = "https://[a-z0-9-]+\." + [regex]::Escape($project) + "\.pages\.dev"
    $matches = [regex]::Matches($text, $pattern)
    if ($matches.Count -eq 0) {
        return ""
    }
    return $matches[$matches.Count - 1].Value
}

function Get-LatestProductionDeployment([string]$project, [string]$sourcePrefix, [int]$attempts = 6, [int]$sleepSeconds = 5) {
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        $json = wrangler pages deployment list --project-name $project --environment production --json 2>$null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to list Cloudflare production deployments"
        }

        $deployments = $json | ConvertFrom-Json
        $latest = $deployments | Select-Object -First 1
        if ($latest -and (-not $sourcePrefix -or "$($latest.Source)".StartsWith($sourcePrefix))) {
            return $latest
        }

        if ($attempt -lt $attempts) {
            Start-Sleep -Seconds $sleepSeconds
        }
    }

    throw "Unable to find the latest production deployment for source '$sourcePrefix'"
}

function Assert-ProductionDeploymentReady([string]$project, [string]$expectedEntryAsset, [string]$deploymentUrl, [string]$deploymentId) {
    if (-not $deploymentUrl) {
        throw "Unable to determine deployment URL from wrangler output or deployment list"
    }

    $deploymentResponse = Invoke-WebPageWithRetry $deploymentUrl
    $deploymentEntryAsset = Get-EntryAssetPathFromHtml $deploymentResponse.Content
    if ($deploymentEntryAsset -ne $expectedEntryAsset) {
        throw "Deployment URL '$deploymentUrl' returned '$deploymentEntryAsset' instead of expected '$expectedEntryAsset'"
    }

    $productionUrl = "https://$project.pages.dev"
    $productionResponse = Invoke-WebPageWithRetry $productionUrl
    $productionEntryAsset = Get-EntryAssetPathFromHtml $productionResponse.Content
    if ($productionEntryAsset -ne $expectedEntryAsset) {
        $deleteHint = ""
        if ($deploymentId) {
            $deleteHint = " If Cloudflare still shows this deployment queued, delete it with: wrangler pages deployment delete $deploymentId --project-name $project --force"
        }
        throw "Production alias '$productionUrl' still points to '$productionEntryAsset' instead of '$expectedEntryAsset'.$deleteHint"
    }
}

Push-Location $ProjectDir

try {
    switch ($Command) {
        "install" {
            Write-Step "Installing dependencies..."
            pnpm install
            if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }
            Write-Success "Dependencies installed!"
        }

        "dev" {
            Write-Step "Starting development server..."
            pnpm tauri dev
        }

        "build" {
            Write-Step "Building project (debug)..."
            pnpm run build:dev
            if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

            Push-Location src-tauri
            cargo build
            if ($LASTEXITCODE -ne 0) { throw "Rust build failed" }
            Pop-Location

            Write-Success "Build completed!"
        }

        "build-release" {
            Write-Step "Building project (release)..."
            pnpm run build:dev
            if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

            Push-Location src-tauri
            cargo build --release
            if ($LASTEXITCODE -ne 0) { throw "Rust build failed" }
            Pop-Location

            Write-Success "Release build completed!"
            Write-Host "Output: src-tauri\target\release\" -ForegroundColor Yellow
        }

        "test" {
            Write-Step "Running frontend tests..."
            pnpm test
            if ($LASTEXITCODE -ne 0) { throw "Frontend tests failed" }

            Write-Step "Running Rust tests..."
            Push-Location src-tauri
            cargo test
            if ($LASTEXITCODE -ne 0) { throw "Rust tests failed" }
            Pop-Location

            Write-Success "All tests passed!"
        }

        "check" {
            Write-Step "Running TypeScript check..."
            pnpm typecheck
            if ($LASTEXITCODE -ne 0) { throw "TypeScript check failed" }

            Write-Step "Running ESLint..."
            pnpm lint
            if ($LASTEXITCODE -ne 0) { throw "ESLint failed" }

            Write-Step "Running Clippy..."
            Push-Location src-tauri
            cargo clippy -- -D warnings
            if ($LASTEXITCODE -ne 0) { throw "Clippy failed" }

            Write-Step "Running Rust tests..."
            cargo test
            if ($LASTEXITCODE -ne 0) { throw "Rust tests failed" }
            Pop-Location

            Write-Step "Running frontend tests..."
            pnpm test
            if ($LASTEXITCODE -ne 0) { throw "Frontend tests failed" }

            Write-Success "All checks passed!"
        }

        "lint" {
            Write-Step "Running linters..."
            pnpm lint
            Push-Location src-tauri
            cargo clippy -- -D warnings
            Pop-Location
        }

        "format" {
            Write-Step "Formatting code..."
            pnpm format
            Write-Success "Code formatted!"
        }

        "clean" {
            Write-Step "Cleaning build artifacts..."

            if (Test-Path "node_modules") {
                Remove-Item -Recurse -Force "node_modules"
            }
            if (Test-Path "dist") {
                Remove-Item -Recurse -Force "dist"
            }
            if (Test-Path "src-tauri\target") {
                Remove-Item -Recurse -Force "src-tauri\target"
            }

            Write-Success "Cleaned!"
        }

        "deploy-web" {
            Assert-WranglerAuth
            $project = Get-PagesProject
            $productionBranch = Get-ProductionBranch
            $branch = if ($env:CF_PAGES_BRANCH) { $env:CF_PAGES_BRANCH } else { Get-CurrentBranch }

            if (-not $branch -or $branch -eq "HEAD") {
                throw "Preview deploy requires a concrete branch"
            }
            if ($branch -ieq $productionBranch) {
                throw "Branch '$branch' is configured as production. Use deploy-web-production instead"
            }

            Build-WebBundle

            Write-Step "Deploying preview to project '$project' (branch: $branch)..."
            wrangler pages deploy dist --project-name $project --branch $branch
            if ($LASTEXITCODE -ne 0) { throw "Cloudflare preview deploy failed" }

            Write-Success "Preview web deploy completed!"
        }

        "deploy-web-production" {
            Assert-WranglerAuth
            $project = Get-PagesProject
            $productionBranch = Get-ProductionBranch
            $branch = Get-CurrentBranch

            if (-not $branch) {
                throw "Unable to detect current git branch"
            }
            if ($branch -eq "HEAD") {
                throw "Detached HEAD is not allowed for production deploy"
            }
            if ($branch -ine $productionBranch) {
                throw "Production deploy must run from branch '$productionBranch'. Current branch: $branch"
            }

            Build-WebBundle
            $expectedEntryAsset = Get-BuiltEntryAssetPath

            $commitHash = git rev-parse HEAD 2>$null
            $commitMessage = git log -1 --pretty=%s 2>$null
            $sourcePrefix = if ($commitHash) { "$commitHash".Substring(0, [Math]::Min(7, "$commitHash".Length)) } else { "" }

            Write-Step "Deploying production to project '$project' (branch: $productionBranch)..."
            $deployOutput = @()
            if ($commitHash) {
                if ($commitMessage) {
                    $deployOutput = @(wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-hash $commitHash --commit-message $commitMessage --commit-dirty=true 2>&1)
                }
                else {
                    $deployOutput = @(wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-hash $commitHash --commit-dirty=true 2>&1)
                }
            }
            else {
                $deployOutput = @(wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-dirty=true 2>&1)
            }
            $deployOutput | ForEach-Object { Write-Host $_ }
            if ($LASTEXITCODE -ne 0) { throw "Cloudflare production deploy failed" }

            $deploymentUrl = Get-DeploymentUrlFromOutput $deployOutput $project
            $latestDeployment = Get-LatestProductionDeployment $project $sourcePrefix
            if (-not $deploymentUrl -and $latestDeployment -and $latestDeployment.Deployment) {
                $deploymentUrl = "$($latestDeployment.Deployment)"
            }

            Write-Step "Verifying deployment URL and production alias..."
            Assert-ProductionDeploymentReady $project $expectedEntryAsset $deploymentUrl "$($latestDeployment.Id)"

            Write-Success "Production web deploy completed!"
            if ($deploymentUrl) {
                Write-Host "Deployment URL: $deploymentUrl" -ForegroundColor Yellow
            }
            Write-Host "Production URL: https://$project.pages.dev" -ForegroundColor Yellow
        }

        "help" {
            Write-Host ""
            Write-Host "  Sutu Development Scripts" -ForegroundColor Cyan
            Write-Host "  ==============================" -ForegroundColor Cyan
            Write-Host ""
            Write-Host "  Usage: .\dev.ps1 [command]"
            Write-Host ""
            Write-Host "  Commands:"
            Write-Host "    install        " -NoNewline; Write-Host "Install all dependencies" -ForegroundColor Gray
            Write-Host "    dev            " -NoNewline; Write-Host "Start development server with hot reload" -ForegroundColor Gray
            Write-Host "    build          " -NoNewline; Write-Host "Build project (debug mode)" -ForegroundColor Gray
            Write-Host "    build-release  " -NoNewline; Write-Host "Build project (release, optimized)" -ForegroundColor Gray
            Write-Host "    test           " -NoNewline; Write-Host "Run all tests" -ForegroundColor Gray
            Write-Host "    check          " -NoNewline; Write-Host "Run all checks (typecheck, lint, test)" -ForegroundColor Gray
            Write-Host "    lint           " -NoNewline; Write-Host "Run linters only" -ForegroundColor Gray
            Write-Host "    format         " -NoNewline; Write-Host "Format all code" -ForegroundColor Gray
            Write-Host "    clean          " -NoNewline; Write-Host "Remove all build artifacts" -ForegroundColor Gray
            Write-Host "    deploy-web     " -NoNewline; Write-Host "Deploy web preview to Cloudflare Pages" -ForegroundColor Gray
            Write-Host "    deploy-web-production " -NoNewline; Write-Host "Deploy web production to Cloudflare Pages" -ForegroundColor Gray
            Write-Host ""
        }
    }
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
finally {
    Pop-Location
}
