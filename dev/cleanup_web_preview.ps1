param(
  [string]$ProjectName = "sutu-web-mvp",
  [string]$Branch = ""
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$message) {
  Write-Host "[Sutu] $message"
}

if ([string]::IsNullOrWhiteSpace($Branch)) {
  try {
    $Branch = (git rev-parse --abbrev-ref HEAD 2>$null).Trim()
  } catch {
    $Branch = ""
  }
}

if ([string]::IsNullOrWhiteSpace($Branch) -or $Branch -eq "HEAD") {
  Write-Host "[Sutu] ERROR: Unable to resolve target branch." -ForegroundColor Red
  exit 1
}

$wranglerCmd = Get-Command wrangler -ErrorAction SilentlyContinue
if ($null -eq $wranglerCmd) {
  Write-Host "[Sutu] ERROR: wrangler CLI not found." -ForegroundColor Red
  exit 1
}

Write-Step "Checking Cloudflare auth..."
try {
  wrangler whoami *> $null
} catch {
  Write-Host "[Sutu] ERROR: Cloudflare auth missing or expired. Run: wrangler login" -ForegroundColor Red
  exit 1
}

Write-Step "Listing preview deployments for project '$ProjectName'..."
$json = wrangler pages deployment list --project-name $ProjectName --environment preview --json
$items = @()
if (-not [string]::IsNullOrWhiteSpace($json)) {
  try {
    $parsed = $json | ConvertFrom-Json
    if ($parsed -is [System.Array]) {
      $items = $parsed
    } elseif ($null -ne $parsed) {
      $items = @($parsed)
    }
  } catch {
    Write-Host "[Sutu] ERROR: Failed to parse deployment list JSON." -ForegroundColor Red
    exit 1
  }
}

$targets = @($items | Where-Object { $_.Branch -eq $Branch })
if ($targets.Count -eq 0) {
  Write-Step "No preview deployments found for branch '$Branch'."
  exit 0
}

Write-Step "Found $($targets.Count) preview deployment(s) for branch '$Branch'. Deleting..."
$failed = 0
foreach ($deployment in $targets) {
  $id = "$($deployment.Id)"
  if ([string]::IsNullOrWhiteSpace($id)) {
    continue
  }
  try {
    wrangler pages deployment delete $id --project-name $ProjectName --force
    Write-Step "Deleted deployment: $id"
  } catch {
    $failed += 1
    Write-Host "[Sutu] ERROR: Failed to delete deployment $id" -ForegroundColor Red
  }
}

if ($failed -gt 0) {
  Write-Host "[Sutu] Completed with $failed failure(s)." -ForegroundColor Yellow
  exit 1
}

Write-Step "Preview deployment cleanup completed."
