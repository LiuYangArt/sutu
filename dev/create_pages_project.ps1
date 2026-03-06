param(
  [string]$ProjectName = "sutu-web-mvp",
  [string]$ProductionBranch = "master"
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$message) {
  Write-Host "[Sutu] $message"
}

function Get-ProjectName($item) {
  if ($null -eq $item) { return "" }
  if ($item.PSObject.Properties.Match("name").Count -gt 0) {
    return "$($item.name)"
  }
  if ($item.PSObject.Properties.Match("Project Name").Count -gt 0) {
    return "$($item.'Project Name')"
  }
  return ""
}

function Get-ProjectDomains($item) {
  if ($null -eq $item) { return @() }
  if ($item.PSObject.Properties.Match("domains").Count -gt 0) {
    return @($item.domains)
  }
  if ($item.PSObject.Properties.Match("Project Domains").Count -gt 0) {
    return @("$($item.'Project Domains')")
  }
  return @()
}

function Get-ProjectProductionBranch($item) {
  if ($null -eq $item) { return "" }
  if ($item.PSObject.Properties.Match("production_branch").Count -gt 0) {
    return "$($item.production_branch)"
  }
  if ($item.PSObject.Properties.Match("productionBranch").Count -gt 0) {
    return "$($item.productionBranch)"
  }
  if ($item.PSObject.Properties.Match("Production Branch").Count -gt 0) {
    return "$($item.'Production Branch')"
  }
  return ""
}

if ([string]::IsNullOrWhiteSpace($ProjectName)) {
  Write-Host "[Sutu] ERROR: ProjectName is required." -ForegroundColor Red
  exit 1
}

$wranglerCmd = Get-Command wrangler -ErrorAction SilentlyContinue
if ($null -eq $wranglerCmd) {
  Write-Host "[Sutu] ERROR: wrangler CLI not found. Install: npm i -g wrangler" -ForegroundColor Red
  exit 1
}

Write-Step "Checking Cloudflare auth..."
try {
  wrangler whoami *> $null
} catch {
  Write-Host "[Sutu] ERROR: Cloudflare auth missing or expired. Run: wrangler login" -ForegroundColor Red
  exit 1
}

Write-Step "Checking existing Pages projects..."
$projectListJson = wrangler pages project list --json
$projects = @()
if (-not [string]::IsNullOrWhiteSpace($projectListJson)) {
  $parsed = $projectListJson | ConvertFrom-Json
  if ($parsed -is [System.Array]) {
    $projects = $parsed
  } elseif ($null -ne $parsed) {
    $projects = @($parsed)
  }
}

$targetName = $ProjectName.Trim().ToLowerInvariant()
$existing = $projects | Where-Object { (Get-ProjectName $_).Trim().ToLowerInvariant() -eq $targetName } | Select-Object -First 1
if ($null -ne $existing) {
  Write-Step "Project '$ProjectName' already exists. Skip creation."
  $existingProductionBranch = Get-ProjectProductionBranch $existing
  if (-not [string]::IsNullOrWhiteSpace($existingProductionBranch)) {
    Write-Host "  Production branch: $existingProductionBranch"
    if ($existingProductionBranch -ne $ProductionBranch) {
      Write-Host "  [WARN] Expected production branch '$ProductionBranch' but Pages is configured with '$existingProductionBranch'." -ForegroundColor Yellow
      Write-Host "  [WARN] Update the Pages project settings or recreate the project before production deploy." -ForegroundColor Yellow
    }
  }
  Write-Step "Domains:"
  foreach ($domain in (Get-ProjectDomains $existing)) {
    if (-not [string]::IsNullOrWhiteSpace("$domain")) {
      Write-Host "  - $domain"
    }
  }
  exit 0
}

Write-Step "Creating Pages project '$ProjectName' (production branch: $ProductionBranch)..."
wrangler pages project create $ProjectName --production-branch $ProductionBranch
$createExitCode = $LASTEXITCODE

Write-Step "Verifying project creation..."
$verifyJson = wrangler pages project list --json
$verifyProjects = @()
if (-not [string]::IsNullOrWhiteSpace($verifyJson)) {
  $verifyParsed = $verifyJson | ConvertFrom-Json
  if ($verifyParsed -is [System.Array]) {
    $verifyProjects = $verifyParsed
  } elseif ($null -ne $verifyParsed) {
    $verifyProjects = @($verifyParsed)
  }
}

$created = $verifyProjects | Where-Object { (Get-ProjectName $_).Trim().ToLowerInvariant() -eq $targetName } | Select-Object -First 1
if ($null -eq $created) {
  if ($createExitCode -ne 0) {
    Write-Host "[Sutu] ERROR: Create command failed and project was not found." -ForegroundColor Red
    exit 1
  }
  Write-Host "[Sutu] ERROR: Project '$ProjectName' was not found after creation." -ForegroundColor Red
  exit 1
}

if ($createExitCode -ne 0) {
  Write-Step "Project already exists or create returned non-zero, but target project is present."
  exit 0
}

Write-Step "Project created successfully."
Write-Step "Domains:"
foreach ($domain in (Get-ProjectDomains $created)) {
  if (-not [string]::IsNullOrWhiteSpace("$domain")) {
    Write-Host "  - $domain"
  }
}

Write-Step "Next:"
Write-Host "  1) set CF_PAGES_PROJECT=$ProjectName" 
Write-Host "  2) dev\dev.bat deploy-web"
Write-Host "  3) dev\dev.bat deploy-web-production"
