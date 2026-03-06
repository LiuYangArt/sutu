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

            $commitHash = git rev-parse HEAD 2>$null
            $commitMessage = git log -1 --pretty=%s 2>$null

            Write-Step "Deploying production to project '$project' (branch: $productionBranch)..."
            if ($commitHash) {
                if ($commitMessage) {
                    wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-hash $commitHash --commit-message $commitMessage --commit-dirty=true
                }
                else {
                    wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-hash $commitHash --commit-dirty=true
                }
            }
            else {
                wrangler pages deploy dist --project-name $project --branch $productionBranch --commit-dirty=true
            }
            if ($LASTEXITCODE -ne 0) { throw "Cloudflare production deploy failed" }

            Write-Success "Production web deploy completed!"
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
