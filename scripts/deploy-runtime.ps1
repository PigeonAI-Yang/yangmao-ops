#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Canonical decoupled production deployer for yangmao-ops.
  Deploys clean build artifacts (yangmao-ops.exe, dist-next assets, Chrome
  watchdog scripts, and filename-stamped Chrome extension runtime) into a
  dedicated runtime root OUTSIDE the Git working tree so production runtime
  mutations never dirty the repository.
#>
[CmdletBinding()]
param(
  [string]$RuntimeRoot = 'J:\PigeonYang\yangmao-ops-runtime',
  [string]$HostWorkbenchDir = 'J:\PigeonYang\yangmao-ops\state\runtime\workbench',
  [switch]$SkipBuild,
  [switch]$FrontendOnly,
  [switch]$ExtensionOnly,
  [switch]$SyncLiveHost,
  [int]$KeepRollbacks = 3
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$rtWorkbench = Join-Path $RuntimeRoot 'workbench'
$rtAssets = Join-Path $rtWorkbench 'assets'
$rtWatchdog = Join-Path $RuntimeRoot 'watchdog'
$rtExt = Join-Path $RuntimeRoot 'browser-extension'
$rtRollbacks = Join-Path $RuntimeRoot 'rollbacks'

New-Item -ItemType Directory -Force -Path $rtWorkbench, $rtAssets, $rtWatchdog, $rtExt, $rtRollbacks | Out-Null

function Deploy-ExtensionRuntime {
  Write-Host "`n==> Deploying decoupled Chrome extension runtime -> $rtExt" -ForegroundColor Cyan
  $srcExt = Join-Path $repoRoot 'browser-extension'
  # Copy only Git-tracked source files (never copying untracked scratch files,
  # stray background-sw-r*.js files, or backup files)
  $tracked = @(& git -C $repoRoot ls-files -- browser-extension 2>&1)
  if ($LASTEXITCODE -ne 0) { throw "git ls-files browser-extension failed: $(($tracked | Select-Object -First 2) -join ' | ')" }
  foreach ($rel in $tracked) {
    $rel = [string]$rel
    if (-not $rel.StartsWith('browser-extension/')) { continue }
    $name = [IO.Path]::GetFileName($rel)
    if ($name -match '^background-sw-r\d+\.js$' -or $name -match '(\.|-)previous$' -or $name -match '\.bak') { continue }
    $relPath = $rel.Substring('browser-extension/'.Length) -replace '/', [IO.Path]::DirectorySeparatorChar
    $src = Join-Path $srcExt $relPath
    $dst = Join-Path $rtExt $relPath
    New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
  }

  # Generate a unique filename-stamped Service Worker ONLY inside the decoupled runtime dir
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
  $swName = "background-sw-r$stamp.js"
  $bgSrc = Join-Path $srcExt 'background.js'
  Copy-Item $bgSrc (Join-Path $rtExt $swName) -Force

  $manifestPath = Join-Path $rtExt 'manifest.json'
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $manifest.background.service_worker = $swName
  $manifestOut = $manifest | ConvertTo-Json -Depth 20
  [IO.File]::WriteAllText($manifestPath, $manifestOut + "`n", [Text.UTF8Encoding]::new($false))

  # Prune old runtime SW stamps (never prune the active manifest entry; keep newest 2 inactive only)
  $activeSwName = [IO.Path]::GetFileName([string]$manifest.background.service_worker)
  if ([string]::IsNullOrWhiteSpace($activeSwName)) {
    throw "manifest.json does not reference an active service worker file."
  }
  $inactiveSw = @(Get-ChildItem -Path $rtExt -Filter 'background-sw-r*.js' |
    Where-Object { $_.Name -ine $activeSwName })
  $keepInactive = @($inactiveSw | Sort-Object Name -Descending | Select-Object -First 2 | ForEach-Object { $_.Name })
  Get-ChildItem -Path $rtExt -Filter 'background-sw-r*.js' |
    Where-Object { $_.Name -ine $activeSwName -and $keepInactive -notcontains $_.Name } |
    Remove-Item -Force -ErrorAction SilentlyContinue

  Write-Host "PASS extension runtime: $rtExt (version=$($manifest.version), sw=$swName)" -ForegroundColor Green
}

function Deploy-WatchdogRuntime {
  Write-Host "`n==> Deploying decoupled Watchdog runtime -> $rtWatchdog" -ForegroundColor Cyan
  $srcWd = Join-Path $repoRoot 'workbench-watchdog-runtime'
  foreach ($f in @('workbench-chrome-watchdog.ps1', 'workbench-chrome.ps1', 'workbench-chrome-launch.json', 'workbench-chrome-watchdog.json')) {
    $p = Join-Path $srcWd $f
    if (Test-Path -LiteralPath $p) {
      Copy-Item $p (Join-Path $rtWatchdog $f) -Force
    }
  }
  # Also keep a copy inside HostWorkbenchDir\watchdog if SyncLiveHost is set
  if ($SyncLiveHost -and (Test-Path -LiteralPath $HostWorkbenchDir)) {
    $hostWd = Join-Path $HostWorkbenchDir 'watchdog'
    New-Item -ItemType Directory -Force -Path $hostWd | Out-Null
    Copy-Item "$rtWatchdog\*" $hostWd -Force
  }
  Write-Host "PASS watchdog runtime: $rtWatchdog" -ForegroundColor Green
}

function Deploy-FrontendAssets {
  param([string]$TargetAssetsDir)
  $dist = Join-Path $repoRoot 'dist-next'
  if (-not $SkipBuild) {
    Push-Location $repoRoot
    try {
      npm run build:next
      if ($LASTEXITCODE -ne 0) { throw "Vite build:next failed ($LASTEXITCODE)" }
    } finally { Pop-Location }
  }
  if (!(Test-Path (Join-Path $dist 'index.html'))) {
    throw "Missing dist-next/index.html; run without -SkipBuild."
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $TargetAssetsDir 'assets') | Out-Null
  Copy-Item (Join-Path $dist 'index.html') (Join-Path $TargetAssetsDir 'index.html') -Force
  Copy-Item (Join-Path $dist 'assets\*') (Join-Path $TargetAssetsDir 'assets') -Force
}

function Swap-LiveServerExe {
  param([string]$ExeSource, [string]$WorkbenchDir)
  $liveExe = Join-Path $WorkbenchDir 'yangmao-ops.exe'
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  if (Test-Path -LiteralPath $liveExe) {
    Copy-Item $liveExe (Join-Path $rtRollbacks "yangmao-ops-$stamp.exe") -Force
    Get-ChildItem -Path $rtRollbacks -Filter 'yangmao-ops-*.exe' |
      Sort-Object LastWriteTime -Descending |
      Select-Object -Skip $KeepRollbacks |
      Remove-Item -Force -ErrorAction SilentlyContinue
  }

  $pausedFlag = Join-Path $WorkbenchDir 'host\paused'
  $hasHost = Test-Path -LiteralPath (Join-Path $WorkbenchDir 'host')
  if ($hasHost) {
    Set-Content -Path $pausedFlag -Value "deploy-runtime-$stamp" -Encoding ascii
    for ($i = 0; $i -lt 20; $i++) {
      if (-not (Get-NetTCPConnection -LocalPort 8774 -State Listen -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 500
    }
  }
  $still = Get-NetTCPConnection -LocalPort 8774 -State Listen -ErrorAction SilentlyContinue
  if ($still) {
    Stop-Process -Id $still.OwningProcess -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 800
  }

  Copy-Item $ExeSource $liveExe -Force
  if ($hasHost) {
    Remove-Item $pausedFlag -Force -ErrorAction SilentlyContinue
  }

  $ok = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8774/api/workbench-host' -TimeoutSec 3
      Write-Host "PASS live 8774 serving: state=$($r.state) pid=$($r.service_pid)" -ForegroundColor Green
      $ok = $true
      break
    } catch {}
  }
  if (-not $ok) { throw '8774 did not recover after deploy swap!' }
}

if ($ExtensionOnly) {
  Deploy-ExtensionRuntime
  exit 0
}

if ($FrontendOnly) {
  Deploy-FrontendAssets -TargetAssetsDir $rtAssets
  if ($SyncLiveHost -and (Test-Path -LiteralPath $HostWorkbenchDir)) {
    Deploy-FrontendAssets -TargetAssetsDir (Join-Path $HostWorkbenchDir 'assets')
  }
  Write-Host "PASS frontend assets deployed." -ForegroundColor Green
  exit 0
}

# Full decoupled deployment
Deploy-ExtensionRuntime
Deploy-WatchdogRuntime
Deploy-FrontendAssets -TargetAssetsDir $rtAssets

$exeSrc = $null
if (-not $SkipBuild) {
  Push-Location $repoRoot
  try {
    cargo build --release --bin yangmao-ops
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed ($LASTEXITCODE)" }
  } finally { Pop-Location }
}
$candidates = @()
if ($env:CARGO_TARGET_DIR) {
  $candidates += (Join-Path $env:CARGO_TARGET_DIR 'release\yangmao-ops.exe')
}
$candidates += @(
  'J:\CacheBase\cargo-target-shared\release\yangmao-ops.exe',
  (Join-Path $repoRoot 'target\release\yangmao-ops.exe')
)
foreach ($c in $candidates) {
  if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { $exeSrc = $c; break }
}
if (-not $exeSrc) { throw 'Could not locate release yangmao-ops.exe; run without -SkipBuild.' }

Copy-Item $exeSrc (Join-Path $rtWorkbench 'yangmao-ops.exe') -Force
$hash = (Get-FileHash (Join-Path $rtWorkbench 'yangmao-ops.exe') -Algorithm SHA256).Hash
Write-Host "PASS runtime exe staged: $rtWorkbench\yangmao-ops.exe ($hash)" -ForegroundColor Green

if ($SyncLiveHost -and (Test-Path -LiteralPath $HostWorkbenchDir)) {
  Deploy-FrontendAssets -TargetAssetsDir (Join-Path $HostWorkbenchDir 'assets')
  Swap-LiveServerExe -ExeSource $exeSrc -WorkbenchDir $HostWorkbenchDir
}
