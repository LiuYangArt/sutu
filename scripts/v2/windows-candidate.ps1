# Only rewrite metadata in the disposable hosted checkout, before Tauri reads its config.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REF -ne 'refs/heads/v2/tauri-merge-candidate' -or
    (git rev-parse HEAD) -ne $env:GITHUB_SHA -or (git status --porcelain)) {
    throw 'Expected clean hosted candidate checkout'
}
$id = 'com.sutu.tauricandidate'
$meta = Get-Content app.meta.json -Raw | ConvertFrom-Json
if ($meta.identifier -ne 'com.sutu') { throw 'Unexpected base identity' }
$meta.identifier = $id
$meta.configDirName = $id
$meta.displayName = 'SutuCandidate'
$meta.displayNameZh = 'SutuCandidate'
$meta.storagePrefix = 'sutu-tauricandidate'
$meta.logTarget = 'sutu_candidate'
$meta | ConvertTo-Json | Set-Content app.meta.json -Encoding utf8NoBOM
pnpm sync:app-meta
if ($LASTEXITCODE) { throw 'Metadata generation failed' }
$config = Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json
if ($config.identifier -ne $id -or $config.productName -ne $meta.displayName -or
    $config.app.windows[0].title -notlike 'SutuCandidate *') { throw 'Invalid app identity' }
pnpm exec tauri build --no-bundle
if ($LASTEXITCODE) { throw 'Release build failed' }
git diff --exit-code -- Cargo.lock
if ($LASTEXITCODE) { throw 'Dependency lock changed' }
New-Item -Type Directory candidate-output | Out-Null
$exe = "$PWD\candidate-output\SutuCandidate.exe"
Copy-Item src-tauri/target/release/sutu.exe $exe
$production = @("$env:APPDATA\com.sutu", "$env:LOCALAPPDATA\com.sutu", "$env:TEMP\sutu-autosave.ora")
$workspace = "$env:APPDATA\$id\workspaces\current"
$ready = "$env:APPDATA\$id\candidate-canvas-ready.txt"
$web = "$env:LOCALAPPDATA\$id\EBWebView"
function Assert-NoProductionWrites {
    foreach ($item in $production) {
        if (Test-Path $item) { throw "Unexpected production path: $item" }
    }
}
Assert-NoProductionWrites
if ((Test-Path $ready) -or (Test-Path $workspace) -or (Test-Path $web)) { throw 'Expected a new profile' }
foreach ($key in @('SUTU_WORKSPACE_DB_PATH', 'WEBVIEW2_USER_DATA_FOLDER')) {
    $blocked = Start-Process $exe -Environment @{ $key = "$env:TEMP\reject-me" } -PassThru
    if (!$blocked.WaitForExit(10000) -or $blocked.ExitCode -ne 78) { throw "Override accepted: $key" }
}
Write-Host "Hosted session interactive=$([Environment]::UserInteractive)"
$app = Start-Process $exe -PassThru
try {
    for ($i = 0; $i -lt 90; $i++) {
        Start-Sleep 1
        $app.Refresh()
        if ($app.HasExited) { throw 'Candidate closed before smoke check' }
        if ((Test-Path $ready) -and $app.MainWindowHandle -ne 0 -and (Test-Path $workspace) -and (Test-Path $web)) { break }
    }
    if ($i -eq 90) {
        throw "Isolation unverified: workspace=$(Test-Path $workspace), WebView=$(Test-Path $web), window=$($app.MainWindowHandle)"
    }
    Write-Host "Candidate ready pid=$($app.Id) hwnd=$($app.MainWindowHandle) responding=$($app.Responding)"
    if (!$app.CloseMainWindow()) { throw 'Window refused close request' }
    if (!$app.WaitForExit(30000)) { throw 'Close timed out' }
    if ($app.ExitCode -ne 0) {
        throw "Abnormal shutdown: $($app.ExitCode)"
    }
} finally {
    Get-ChildItem "$env:APPDATA\$id" -Filter 'candidate-*.txt' -Name
    Write-Host "Exited=$($app.HasExited) DB=$(Test-Path "$workspace\workspace.db") WAL=$(Test-Path "$workspace\workspace.db-wal")"
    if (!$app.HasExited) { $app.Kill() }
}
Assert-NoProductionWrites
node scripts/v2/check-windows-recovery.mjs "$workspace\workspace.db"
if ($LASTEXITCODE) { throw 'Recovery unavailable' }
$hash = (Get-FileHash $exe -Algorithm SHA256).Hash
"commit=$env:GITHUB_SHA`nsha256=$hash`nidentifier=$id" | Tee-Object candidate-output/identity.txt
