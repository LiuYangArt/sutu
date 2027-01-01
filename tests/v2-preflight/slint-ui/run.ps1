param([switch]$Demo)
$ErrorActionPreference = 'Stop'
$settings = 'CARGO_TARGET_DIR', 'SLINT_LIVE_PREVIEW', 'SUTU_PANEL_GENERATION', 'SUTU_PANEL_SOURCE'
$saved = @{}
foreach ($key in $settings) { $saved[$key] = [Environment]::GetEnvironmentVariable($key) }
Push-Location $PSScriptRoot
try {
    $root = (Resolve-Path '../../..').Path
    $output = Join-Path $root 'artifacts/v2/windows/slint-ui'
    if (!$env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $output 'target' }
    $run = Join-Path $output (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
    New-Item -ItemType Directory -Path $run | Out-Null
    Write-Host "Run folder $run"
    $env:SLINT_LIVE_PREVIEW = '1'
    $env:SUTU_PANEL_GENERATION = 'A'
    $env:SUTU_PANEL_SOURCE = (Resolve-Path 'ui/panel.slint').Path
    if (!$Demo) {
        $copy = Join-Path $run 'sandbox.slint'
        Copy-Item -LiteralPath $env:SUTU_PANEL_SOURCE -Destination $copy
        $env:SUTU_PANEL_SOURCE = $copy
    }
    $hostExe = Join-Path $run 'sutu-host-probe.exe'
    $panel = Join-Path $env:CARGO_TARGET_DIR 'debug/sutu-panel-probe.exe'
    rustc --edition 2021 -O host.rs -o $hostExe
    if ($LASTEXITCODE) { throw 'Host build failed' }
    cargo build --locked --features slint/live-preview
    if ($LASTEXITCODE) { throw 'Panel build failed' }
    $before = (Get-Item -LiteralPath $hostExe).LastWriteTimeUtc
    if ($Demo) { & $hostExe $panel --demo } else { & $hostExe $panel }
    if ($LASTEXITCODE) { throw 'Probe failed' }
    if ($before -ne (Get-Item -LiteralPath $hostExe).LastWriteTimeUtc) { throw 'Host was rebuilt' }
    Write-Host "PASS host executable unchanged"
} finally {
    foreach ($key in $settings) { [Environment]::SetEnvironmentVariable($key, $saved[$key]) }
    Pop-Location
}
