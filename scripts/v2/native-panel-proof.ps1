param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$old = [Environment]::GetEnvironmentVariable('SUTU_NATIVE_PANEL_GENERATION')
$target = Join-Path $root 'target'
$hostExe = Join-Path $target 'debug/sutu-native-host.exe'
$panelExe = Join-Path $target 'debug/sutu-native-panel.exe'
$manifest = Join-Path $root 'ui/slint-panel/Cargo.toml'
$work = Join-Path $root ('artifacts/v2/native-slint/panel-proof-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff'))
$copy = Join-Path $work 'panel-a.exe'
$flags = @('--locked')
if ($Offline) { $flags += '--offline' }

Push-Location $root
try {
    New-Item -ItemType Directory -Path $work | Out-Null
    cargo build @flags -p sutu-native-host
    if ($LASTEXITCODE) { throw 'Host build failed' }
    $hostHash = (Get-FileHash -LiteralPath $hostExe -Algorithm SHA256).Hash
    $hostMtime = (Get-Item -LiteralPath $hostExe).LastWriteTimeUtc
    $env:SUTU_NATIVE_PANEL_GENERATION = 'A'
    cargo build @flags --manifest-path $manifest --target-dir $target
    if ($LASTEXITCODE) { throw 'Panel A failed' }
    Copy-Item -LiteralPath $panelExe -Destination $copy
    $hashA = (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash
    $env:SUTU_NATIVE_PANEL_GENERATION = 'B'
    $elapsed = Measure-Command {
        cargo build @flags --manifest-path $manifest --target-dir $target | Out-Host
        if ($LASTEXITCODE) { throw 'Panel B failed' }
    }
    $hashB = (Get-FileHash -LiteralPath $panelExe -Algorithm SHA256).Hash
    if ($hashA -eq $hashB) { throw 'Panel binaries did not change' }
    if ($hostHash -ne (Get-FileHash -LiteralPath $hostExe -Algorithm SHA256).Hash -or
        $hostMtime -ne (Get-Item -LiteralPath $hostExe).LastWriteTimeUtc) {
        throw 'Host was recompiled or replaced'
    }
    & $panelExe --library-probe
    if ($LASTEXITCODE) { throw 'Shared Slint UI library integration failed' }
    & $hostExe --panel-probe $copy $panelExe
    if ($LASTEXITCODE) { throw 'Independent panel process integration failed' }
    $report = [ordered]@{
        workingTreeHead = (git rev-parse HEAD)
        panelRebuildMs = [math]::Round($elapsed.TotalMilliseconds, 1)
        hostSha256 = $hostHash
        panelASha256 = $hashA
        panelBSha256 = $hashB
        independentHostUnchanged = $true
        sameDocumentRoundtrip = $true
        sharedLibraryProbe = $true
        physicalPen = $false
        present = $false
    }
    $report | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $work 'summary.json') -Encoding utf8
    $report | ConvertTo-Json
} finally {
    [Environment]::SetEnvironmentVariable('SUTU_NATIVE_PANEL_GENERATION', $old)
    # Only our own one-off duplicate binary; keep JSON evidence and shared target.
    if (Test-Path -LiteralPath $copy) {
        $resolved = (Resolve-Path -LiteralPath $copy).Path
        if ($resolved -eq $copy -and $resolved.StartsWith($work + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $resolved -Force
        }
    }
    Pop-Location
}
