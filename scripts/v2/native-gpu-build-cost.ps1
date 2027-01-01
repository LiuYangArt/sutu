param([switch]$RecoveryCompare, [switch]$PanelNativeCompare, [switch]$BrushAssetsCompare, [switch]$LegacySutuCompare)
$ErrorActionPreference = 'Stop'
# Never create extra target directories on a user's checkout. This evidence is produced
# from independent, disposable targets on a GitHub-hosted Windows job.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or !$env:RUNNER_TEMP) {
    throw 'Build-cost comparison is for the disposable hosted Windows runner only'
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$work = Join-Path (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path ('sutu-native-build-cost-' + [Guid]::NewGuid().ToString('N'))
$out = Join-Path $root 'artifacts/v2/native-build-cost'
New-Item -ItemType Directory -Path $work, $out -Force | Out-Null
Push-Location $root
try {
    $toolchain = (rustc -Vv | Out-String).Trim()
    $cargo = (cargo -V | Out-String).Trim()
    $records = @()
    $variants = if ($RecoveryCompare) { @('gpu','gpu-recovery') } elseif ($PanelNativeCompare) { @('panel','panel-native') } elseif ($BrushAssetsCompare) { @('gpu-psd-copy','gpu-brush-assets') } elseif ($LegacySutuCompare) { @('gpu-brush-assets','gpu-legacy-sutu') } else { @('core','gpu','panel') }
    foreach ($variant in $variants) {
        $target = Join-Path $work $variant
        $base = if ($variant -in @('panel','panel-native')) {
            @('--manifest-path','ui/slint-panel/Cargo.toml')
        } else {
            @('-p','sutu-native-host')
        }
        if ($variant -eq 'gpu') { $base += @('--features','gpu-runtime') }
        if ($variant -eq 'gpu-recovery') { $base += @('--features','gpu-recovery') }
        if ($variant -eq 'gpu-psd-copy') { $base += @('--features','gpu-psd-copy') }
        if ($variant -eq 'gpu-brush-assets') { $base += @('--features','gpu-psd-copy,gpu-brush-assets') }
        if ($variant -eq 'gpu-legacy-sutu') { $base += @('--features','gpu-psd-copy,gpu-brush-assets,gpu-legacy-sutu') }
        if ($variant -eq 'panel-native') { $base += @('--features','native-window') }
        $exe = if ($variant -in @('panel','panel-native')) { 'sutu-native-panel.exe' } else { 'sutu-native-host.exe' }
        $featureTree = cargo tree --locked @base -e features
        if ($LASTEXITCODE) { throw "$variant feature tree failed" }
        $featureTree | Set-Content -LiteralPath (Join-Path $out "$variant-features.txt") -Encoding utf8
        if ($variant -eq 'core' -and ($featureTree -match 'wgpu v30')) {
            throw 'Default host unexpectedly links wgpu'
        }
        $elapsed = @{}
        foreach ($pass in @('cold','warm')) {
            # Cold means a new compilation target, not a cold network/registry cache.
            $time = Measure-Command {
                cargo build --locked --release --timings --target-dir $target @base | Out-Host
                if ($LASTEXITCODE) { throw "$variant $pass build failed" }
            }
            $elapsed[$pass] = [Math]::Round($time.TotalMilliseconds,1)
            $timing = Join-Path $target 'cargo-timings/cargo-timing.html'
            if (!(Test-Path -LiteralPath $timing)) { throw "Missing timing report $variant $pass" }
            Copy-Item -LiteralPath $timing -Destination (Join-Path $out "$variant-$pass.html")
        }
        $exePath = Join-Path $target "release/$exe"
        $bytes = ((Get-ChildItem -LiteralPath $target -File -Recurse | Measure-Object Length -Sum).Sum)
        $records += [ordered]@{
            variant = $variant
            coldBuildMs = $elapsed.cold
            warmBuildMs = $elapsed.warm
            releaseExecutableBytes = (Get-Item -LiteralPath $exePath).Length
            targetCacheBytes = $bytes
        }
    }
    $report = [ordered]@{
        commit = (git rev-parse HEAD)
        rust = $toolchain
        cargo = $cargo
        profile = 'release (core/GPU same root settings; Slint panel its own shipping profile)'
        coldMeaning = 'fresh compilation target; registry cache may be warm'
        variants = $records
    }
    $report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $out 'summary.json') -Encoding utf8
    $report | ConvertTo-Json -Depth 5
} finally {
    Pop-Location
}
