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
  [string]$HealthUrl = 'http://127.0.0.1:8774/api/workbench-host',
  [int]$DrainTimeoutSec = 20,
  [int]$HealthTimeoutSec = 20,
  [int]$SwapLockTimeoutSec = 30,
  [int]$CopyRetryAttempts = 12,
  [string]$ExeSourceOverride = '',
  [switch]$SkipBuild,
  [switch]$FrontendOnly,
  [switch]$ExtensionOnly,
  [switch]$LiveSwapOnly,
  [switch]$SyncLiveHost,
  [int]$KeepRollbacks = 3,
  [int]$DeployLockTimeoutSec = 600,
  [int]$ActivationTimeoutSec = 120,
  [int]$ActivationHealthTimeoutSec = 10,
  [switch]$SkipActivate,
  [switch]$SkipDeployedSha,
  [switch]$RuntimeLockHeldByCaller
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime-deploy-lock.ps1')
. (Join-Path $PSScriptRoot 'runtime-post-deploy.ps1')
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$rtWorkbench = Join-Path $RuntimeRoot 'workbench'
$rtAssets = Join-Path $rtWorkbench 'assets'
$rtWatchdog = Join-Path $RuntimeRoot 'watchdog'
$rtExt = Join-Path $RuntimeRoot 'browser-extension'
$rtRollbacks = Join-Path $RuntimeRoot 'rollbacks'
$healthUri = [uri]$HealthUrl
$healthPort = if ($healthUri.Port -gt 0) { $healthUri.Port } else { 8774 }

New-Item -ItemType Directory -Force -Path $rtWorkbench, $rtAssets, $rtWatchdog, $rtExt, $rtRollbacks | Out-Null

function Get-ExtensionVersionParts {
  param([string]$Version, [string]$Label)
  $rawParts = $Version -split '\.'
  if ($rawParts.Count -lt 1 -or $rawParts.Count -gt 4) {
    throw "$Label extension version '$Version' is not a valid 1-to-4-part numeric version."
  }
  $parts = @()
  foreach ($part in $rawParts) {
    if ($part -notmatch '^\d+$' -or [int64]$part -gt 65535) {
      throw "$Label extension version '$Version' has a non-numeric or out-of-range segment."
    }
    $parts += [int]$part
  }
  return ,$parts
}

function Compare-ExtensionVersionParts {
  param([int[]]$Left, [int[]]$Right)
  $count = [Math]::Max($Left.Count, $Right.Count)
  for ($i = 0; $i -lt $count; $i++) {
    $l = if ($i -lt $Left.Count) { $Left[$i] } else { 0 }
    $r = if ($i -lt $Right.Count) { $Right[$i] } else { 0 }
    if ($l -lt $r) { return -1 }
    if ($l -gt $r) { return 1 }
  }
  return 0
}

function Get-NextDeployedExtensionVersion {
  param([string]$SourceVersion, [string]$PreviousRuntimeVersion, [string]$PersistedVersion)
  $sourceParts = Get-ExtensionVersionParts -Version $SourceVersion -Label 'source'
  $baseParts = $sourceParts
  foreach ($candidate in @(
      @($PreviousRuntimeVersion, 'existing runtime'),
      @($PersistedVersion, 'persisted deploy state')
    )) {
    $candidateVersion = [string]$candidate[0]
    if ([string]::IsNullOrWhiteSpace($candidateVersion)) { continue }
    $candidateParts = Get-ExtensionVersionParts -Version $candidateVersion -Label ([string]$candidate[1])
    if ((Compare-ExtensionVersionParts -Left $candidateParts -Right $baseParts) -gt 0) {
      $baseParts = $candidateParts
    }
  }

  $next = @($baseParts)
  for ($i = $next.Count - 1; $i -ge 0; $i--) {
    if ($next[$i] -lt 65535) {
      $next[$i]++
      break
    }
    $next[$i] = 0
    if ($i -eq 0) { throw "Cannot increment extension version '$($baseParts -join '.')' without exceeding Chrome's 65535 segment limit." }
  }
  return ($next -join '.')
}

function Deploy-ExtensionRuntime {
  Write-Host "`n==> Deploying decoupled Chrome extension runtime -> $rtExt" -ForegroundColor Cyan
  $srcExt = Join-Path $repoRoot 'browser-extension'
  $previousRuntimeVersion = ''
  $existingRuntimeManifest = Join-Path $rtExt 'manifest.json'
  if (Test-Path -LiteralPath $existingRuntimeManifest -PathType Leaf) {
    try {
      $previousRuntimeVersion = [string]((Get-Content -LiteralPath $existingRuntimeManifest -Raw -Encoding UTF8 | ConvertFrom-Json).version)
    } catch {
      throw "Existing runtime manifest is unreadable; refusing to deploy without a monotonic service-worker registration version: $($_.Exception.Message)"
    }
    if ([string]::IsNullOrWhiteSpace($previousRuntimeVersion)) {
      throw 'Existing runtime manifest has no version; refusing to deploy without a monotonic service-worker registration version.'
    }
  }
  $persistedVersion = ''
  $versionStatePath = Join-Path $RuntimeRoot 'extension-version-state.json'
  if (Test-Path -LiteralPath $versionStatePath -PathType Leaf) {
    try {
      $persistedVersion = [string]((Get-Content -LiteralPath $versionStatePath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
    } catch {
      throw "Extension version deploy state is unreadable; refusing to risk reusing a Chrome service-worker registration version: $($_.Exception.Message)"
    }
  }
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
  # Chrome considers an extension service worker already registered only when the
  # registration prefs version equals the extension version. Filename rotation alone
  # is invisible to that check, so a same-version unpacked extension can restart with
  # the old registration even when the manifest now names a new stamped script. Rotate
  # the runtime-only version monotonically on every deploy; on the next browser load
  # Chrome treats it as a different extension version and re-registers the worker.
  $manifest.version = Get-NextDeployedExtensionVersion -SourceVersion ([string]$manifest.version) -PreviousRuntimeVersion $previousRuntimeVersion -PersistedVersion $persistedVersion
  $manifestOut = $manifest | ConvertTo-Json -Depth 20
  [IO.File]::WriteAllText($manifestPath, $manifestOut + "`n", [Text.UTF8Encoding]::new($false))
  # Keep the high-water mark outside browser-extension/. Runtime extension files can
  # be restored or recreated while the Chrome profile still remembers the last
  # registered version; reusing that version would silently skip re-registration.
  $versionStateOut = [pscustomobject]@{ version = [string]$manifest.version; updated_at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Depth 4
  [IO.File]::WriteAllText($versionStatePath, $versionStateOut + "`n", [Text.UTF8Encoding]::new($false))

  # Service worker retention invariant: never prune filename-stamped service workers here.
  # The active manifest entry is not the only live reference: Chrome's Service Worker
  # Database for an unpacked MV3 extension can still point at an older stamped file after
  # later deploys, and this deployer cannot safely read that registration state while the
  # browser is running. Without a trustworthy registration read, recency is not evidence
  # that a file is unreferenced; deleting it breaks self-bootstrap on the next browser start.
  $activeSwName = [IO.Path]::GetFileName([string]$manifest.background.service_worker)
  if ([string]::IsNullOrWhiteSpace($activeSwName)) {
    throw "manifest.json does not reference an active service worker file."
  }
  $swText = [IO.File]::ReadAllText((Join-Path $rtExt $activeSwName))
  $buildMatch = [regex]::Match($swText, 'const BUILD_ID = "([^"]+)";')
  if (-not $buildMatch.Success) {
    throw "active service worker $activeSwName has no BUILD_ID; refusing to write an unverifiable activation target."
  }
  $activationTarget = [pscustomobject]@{
    build_id = [string]$buildMatch.Groups[1].Value
    manifest_version = [string]$manifest.version
    service_worker = [string]$activeSwName
    generated_at = (Get-Date).ToUniversalTime().ToString('o')
    runtime_extension_dir = $rtExt
  }
  $activationTargetPath = Join-Path $RuntimeRoot 'extension-runtime-target.json'
  [IO.File]::WriteAllText($activationTargetPath, ($activationTarget | ConvertTo-Json -Depth 6 -Compress) + "`n", [Text.UTF8Encoding]::new($false))
  $retainedSwCount = @(Get-ChildItem -Path $rtExt -Filter 'background-sw-r*.js').Count

  Write-Host "PASS extension runtime: $rtExt (version=$($manifest.version), sw=$swName, build=$($activationTarget.build_id), retained_sw=$retainedSwCount)" -ForegroundColor Green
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

function Get-LiveExeProcessIds {
  param([string]$LiveExePath, [string]$HostDir, [int]$Port)
  $fullTarget = [IO.Path]::GetFullPath($LiveExePath)
  $pids = New-Object System.Collections.Generic.HashSet[int]

  $childReceipt = Join-Path $HostDir 'child.json'
  if (Test-Path -LiteralPath $childReceipt -PathType Leaf) {
    try {
      $rec = Get-Content -LiteralPath $childReceipt -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($rec -and $rec.pid) {
        $proc = Get-Process -Id ([int]$rec.pid) -ErrorAction SilentlyContinue
        if ($proc -and -not $proc.HasExited) {
          $pPath = ''
          try { if ($proc.Path) { $pPath = [IO.Path]::GetFullPath($proc.Path) } } catch { $pPath = '' }
          if (-not $pPath -or $pPath -ieq $fullTarget) {
            [void]$pids.Add($proc.Id)
          }
        }
      }
    } catch {}
  }

  $baseName = [IO.Path]::GetFileNameWithoutExtension($fullTarget)
  if ($baseName) {
    foreach ($proc in @(Get-Process -Name $baseName -ErrorAction SilentlyContinue)) {
      if (-not $proc -or $proc.HasExited) { continue }
      $pPath = ''
      try { if ($proc.Path) { $pPath = [IO.Path]::GetFullPath($proc.Path) } } catch { $pPath = '' }
      if ($pPath -and $pPath -ieq $fullTarget) {
        [void]$pids.Add($proc.Id)
      }
    }
  }

  if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    foreach ($conn in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
      $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
      if (-not $proc -or $proc.HasExited) { continue }
      $pPath = ''
      try { if ($proc.Path) { $pPath = [IO.Path]::GetFullPath($proc.Path) } } catch { $pPath = '' }
      if ($pPath -and $pPath -ieq $fullTarget) {
        [void]$pids.Add($proc.Id)
      }
    }
  }

  return @($pids)
}

function Test-PortListening {
  param([int]$Port)
  if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    return (@(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).Count -gt 0)
  }
  return $false
}

function Acquire-SwapLock {
  param([string]$LockPath, [int]$TimeoutSec)
  New-Item -ItemType Directory -Force -Path (Split-Path $LockPath -Parent) | Out-Null
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSec))
  while ($true) {
    try {
      return [IO.File]::Open($LockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch [IO.IOException] {
      if ((Get-Date) -ge $deadline) {
        throw "Timed out waiting for deploy swap lock: $LockPath"
      }
      Start-Sleep -Milliseconds 250
    }
  }
}

function Remove-OwnedPause {
  param([string]$PausedFlag, [string]$Token)
  if (-not (Test-Path -LiteralPath $PausedFlag -PathType Leaf)) { return }
  $current = ''
  try { $current = (Get-Content -LiteralPath $PausedFlag -Raw -Encoding UTF8).Trim() } catch { $current = '' }
  if ($current -eq $Token) {
    Remove-Item -LiteralPath $PausedFlag -Force -ErrorAction SilentlyContinue
  }
}

function Stop-LiveExeAndWait {
  param([string]$LiveExePath, [string]$HostDir, [int]$Port, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSec))
  while ((Get-Date) -lt $deadline) {
    $livePids = @(Get-LiveExeProcessIds -LiveExePath $LiveExePath -HostDir $HostDir -Port $Port)
    $listening = Test-PortListening -Port $Port
    if ($livePids.Count -eq 0 -and -not $listening) { return }
    Start-Sleep -Milliseconds 250
  }

  $remaining = @(Get-LiveExeProcessIds -LiveExePath $LiveExePath -HostDir $HostDir -Port $Port)
  if ($remaining.Count -eq 0 -and (Test-PortListening -Port $Port)) {
    # Fallback only if port is still held by an unattributed listener whose path matches live exe
    foreach ($conn in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
      $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
      if (-not $proc) { continue }
      $pPath = ''
      try { if ($proc.Path) { $pPath = [IO.Path]::GetFullPath($proc.Path) } } catch { $pPath = '' }
      if ($pPath -ieq [IO.Path]::GetFullPath($LiveExePath)) {
        $remaining += $proc.Id
      }
    }
  }

  foreach ($procId in ($remaining | Select-Object -Unique)) {
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  }

  if ($remaining.Count -gt 0) {
    $killDeadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $killDeadline) {
      $stillAlive = @(Get-LiveExeProcessIds -LiveExePath $LiveExePath -HostDir $HostDir -Port $Port)
      if ($stillAlive.Count -eq 0) { break }
      Start-Sleep -Milliseconds 200
    }
  }
}

function Copy-ExeWithRetry {
  param([string]$Source, [string]$Destination, [string]$HostDir, [int]$Port, [int]$MaxAttempts = 12)
  $attempts = [Math]::Max(1, $MaxAttempts)
  $lastErr = $null
  for ($i = 1; $i -le $attempts; $i++) {
    try {
      [IO.File]::Copy($Source, $Destination, $true)
      return
    } catch [IO.IOException], [UnauthorizedAccessException] {
      $lastErr = $_
      $holders = @(Get-LiveExeProcessIds -LiveExePath $Destination -HostDir $HostDir -Port $Port)
      foreach ($procId in $holders) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      }
      if ($i -lt $attempts) {
        Start-Sleep -Milliseconds 250
      }
    }
  }
  throw "Failed to replace $Destination after $attempts attempts: $($lastErr.Exception.Message)"
}

function Wait-LiveServing {
  param([string]$Url, [int]$TimeoutSec, [int]$Port)
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSec))
  $taskPokeAttempted = $false
  $startedAt = Get-Date
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-RestMethod -Uri $Url -TimeoutSec 3
      if ($r -and $r.state -eq 'serving') { return $r }
    } catch {}
    if (-not $taskPokeAttempted -and $Port -eq 8774 -and ((Get-Date) - $startedAt).TotalSeconds -ge 3) {
      $taskPokeAttempted = $true
      if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
        $task = Get-ScheduledTask -TaskName 'Yangmao-Workbench-Host' -ErrorAction SilentlyContinue
        if ($task -and $task.State -eq 'Ready') {
          try { Start-ScheduledTask -TaskName 'Yangmao-Workbench-Host' -ErrorAction SilentlyContinue } catch {}
        }
      }
    }
    Start-Sleep -Milliseconds 500
  }
  try {
    $r = Invoke-RestMethod -Uri $Url -TimeoutSec 3
    if ($r -and $r.state -eq 'serving') { return $r }
  } catch {}
  return $null
}

function Swap-LiveServerExe {
  param([string]$ExeSource, [string]$WorkbenchDir)
  $liveExe = Join-Path $WorkbenchDir 'yangmao-ops.exe'
  $hostDir = Join-Path $WorkbenchDir 'host'
  $hasHost = Test-Path -LiteralPath $hostDir -PathType Container
  $lockPath = if ($hasHost) { Join-Path $hostDir 'deploy-swap.lock' } else { Join-Path $RuntimeRoot 'deploy-swap.lock' }
  $swapLock = Acquire-SwapLock -LockPath $lockPath -TimeoutSec $SwapLockTimeoutSec

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $pauseToken = "deploy-runtime-$stamp-$PID"
  $pausedFlag = Join-Path $hostDir 'paused'
  $pausedByUs = $false
  $exeReplaced = $false
  $rollbackExe = $null

  try {
    if ($hasHost -and (Test-Path -LiteralPath $pausedFlag -PathType Leaf)) {
      $existingPause = ''
      try { $existingPause = (Get-Content -LiteralPath $pausedFlag -Raw -Encoding UTF8).Trim() } catch { $existingPause = '' }
      if ($existingPause -and $existingPause -notmatch '^(deploy-runtime|auto-update)-') {
        throw "Host is already paused manually ($existingPause). Clear $pausedFlag before running -SyncLiveHost."
      }
    }

    if (Test-Path -LiteralPath $liveExe -PathType Leaf) {
      $rollbackExe = Join-Path $rtRollbacks "yangmao-ops-$stamp-$PID.exe"
      Copy-Item -LiteralPath $liveExe -Destination $rollbackExe -Force
      Get-ChildItem -Path $rtRollbacks -Filter 'yangmao-ops-*.exe' |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip $KeepRollbacks |
        Remove-Item -Force -ErrorAction SilentlyContinue
    }

    try {
      if ($hasHost) {
        [IO.File]::WriteAllText($pausedFlag, $pauseToken + "`n", [Text.UTF8Encoding]::new($false))
        $pausedByUs = $true
      }

      Stop-LiveExeAndWait -LiveExePath $liveExe -HostDir $hostDir -Port $healthPort -TimeoutSec $DrainTimeoutSec
      Copy-ExeWithRetry -Source $ExeSource -Destination $liveExe -HostDir $hostDir -Port $healthPort -MaxAttempts $CopyRetryAttempts
      $exeReplaced = $true

      if ($pausedByUs) {
        Remove-OwnedPause -PausedFlag $pausedFlag -Token $pauseToken
        $pausedByUs = $false
      }

      $serving = Wait-LiveServing -Url $HealthUrl -TimeoutSec $HealthTimeoutSec -Port $healthPort
      if (-not $serving) {
        throw "$HealthUrl did not recover to serving after deploy swap!"
      }
      Write-Host "PASS live $healthPort serving: state=$($serving.state) pid=$($serving.service_pid)" -ForegroundColor Green
    } catch {
      $origErr = $_.Exception.Message
      Write-Warning "Live swap failed ($origErr); running automatic recovery..."

      if ($exeReplaced -and $rollbackExe -and (Test-Path -LiteralPath $rollbackExe -PathType Leaf)) {
        try {
          if ($hasHost -and -not $pausedByUs) {
            [IO.File]::WriteAllText($pausedFlag, $pauseToken + "`n", [Text.UTF8Encoding]::new($false))
            $pausedByUs = $true
          }
          Stop-LiveExeAndWait -LiveExePath $liveExe -HostDir $hostDir -Port $healthPort -TimeoutSec ([Math]::Min($DrainTimeoutSec, 10))
          Copy-ExeWithRetry -Source $rollbackExe -Destination $liveExe -HostDir $hostDir -Port $healthPort -MaxAttempts $CopyRetryAttempts
        } catch {
          Write-Warning "Rollback copy failed: $($_.Exception.Message)"
        }
      }

      if ($pausedByUs) {
        Remove-OwnedPause -PausedFlag $pausedFlag -Token $pauseToken
        $pausedByUs = $false
      }

      $recovered = Wait-LiveServing -Url $HealthUrl -TimeoutSec $HealthTimeoutSec -Port $healthPort
      if ($recovered) {
        throw "Live swap failed ($origErr); service recovered on previous binary (state=$($recovered.state) pid=$($recovered.service_pid))."
      }
      throw "Live swap failed ($origErr); automatic recovery did not reach serving at $HealthUrl. Safe recovery: confirm $pausedFlag is removed and restart the workbench host supervisor."
    }
  } finally {
    if ($pausedByUs) {
      Remove-OwnedPause -PausedFlag $pausedFlag -Token $pauseToken
    }
    if ($swapLock) {
      $swapLock.Dispose()
    }
  }
}

function Invoke-DeployRuntimeMain {
  if ($ExtensionOnly) {
    Deploy-ExtensionRuntime
    $script:DeployExitCode = 0
    return
  }

  if ($FrontendOnly) {
    Deploy-FrontendAssets -TargetAssetsDir $rtAssets
    if ($SyncLiveHost -and (Test-Path -LiteralPath $HostWorkbenchDir)) {
      Deploy-FrontendAssets -TargetAssetsDir (Join-Path $HostWorkbenchDir 'assets')
    }
    Write-Host "PASS frontend assets deployed." -ForegroundColor Green
    $script:DeployExitCode = 0
    return
  }

  # Full decoupled deployment (unless -LiveSwapOnly)
  if (-not $LiveSwapOnly) {
    Deploy-ExtensionRuntime
    Deploy-WatchdogRuntime
    Deploy-FrontendAssets -TargetAssetsDir $rtAssets
  }

  $exeSrc = $null
  if (-not [string]::IsNullOrWhiteSpace($ExeSourceOverride)) {
    if (-not (Test-Path -LiteralPath $ExeSourceOverride -PathType Leaf)) {
      throw "ExeSourceOverride not found: $ExeSourceOverride"
    }
    $exeSrc = (Resolve-Path -LiteralPath $ExeSourceOverride).Path
  } else {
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
  }
  if (-not $exeSrc) { throw 'Could not locate release yangmao-ops.exe; run without -SkipBuild.' }

  Copy-Item $exeSrc (Join-Path $rtWorkbench 'yangmao-ops.exe') -Force
  $hash = (Get-FileHash (Join-Path $rtWorkbench 'yangmao-ops.exe') -Algorithm SHA256).Hash
  Write-Host "PASS runtime exe staged: $rtWorkbench\yangmao-ops.exe ($hash)" -ForegroundColor Green

  $liveHostSynced = $false
  if (($SyncLiveHost -or $LiveSwapOnly) -and (Test-Path -LiteralPath $HostWorkbenchDir)) {
    $preflightBase = $healthUri.GetLeftPart([UriPartial]::Authority)
    $preflight = Get-RuntimeActivationPreflight -BaseUrl $preflightBase
    if (-not $preflight.Clear) {
      $summary = if ($preflight.Summary) { $preflight.Summary } elseif ($preflight.Detail) { $preflight.Detail } else { 'unknown blocker' }
      throw "runtime activation preflight blocked live host maintenance ($($preflight.Source)): $summary"
    }
    Write-Host "PASS runtime activation preflight clear before live host maintenance ($($preflight.Source))." -ForegroundColor Green
    if (-not $LiveSwapOnly) {
      Deploy-FrontendAssets -TargetAssetsDir (Join-Path $HostWorkbenchDir 'assets')
    }
    Swap-LiveServerExe -ExeSource $exeSrc -WorkbenchDir $HostWorkbenchDir
    if (-not $LiveSwapOnly) {
      $activationTargetPath = Join-Path $RuntimeRoot 'extension-runtime-target.json'
      if (-not (Test-Path -LiteralPath $activationTargetPath -PathType Leaf)) {
        throw "Missing activation target snapshot after successful live swap: $activationTargetPath"
      }
      $watchdogControlDir = Join-Path (Join-Path $HostWorkbenchDir 'host') 'chrome-watchdog'
      New-Item -ItemType Directory -Force -Path $watchdogControlDir | Out-Null
      Copy-Item -LiteralPath $activationTargetPath -Destination (Join-Path $watchdogControlDir 'extension-runtime-target.json') -Force
      Write-Host "PASS activation target snapshot installed: $watchdogControlDir\extension-runtime-target.json" -ForegroundColor Green
      $liveHostSynced = $true
    }
  }

  if (-not $LiveSwapOnly) {
    if (-not $liveHostSynced) {
      Write-Host 'WARN live host not synced (-SyncLiveHost off or host dir missing); skipped deployed-sha recording and runtime activation.' -ForegroundColor Yellow
      $script:DeployExitCode = 0
      return
    }
    $deploySha = $null
    if (-not $SkipDeployedSha) {
      $deploySha = Get-RepoHeadSha -RepoRoot $repoRoot
    }
    if ($SkipActivate) {
      Write-Host 'SKIP runtime activation (-SkipActivate).' -ForegroundColor Yellow
    } else {
      $activationScript = Join-Path $PSScriptRoot 'activate-extension-runtime.ps1'
      $activationBase = $healthUri.GetLeftPart([UriPartial]::Authority)
      $activation = Invoke-RuntimeActivationAndVerify -RuntimeRoot $RuntimeRoot -BaseUrl $activationBase -ActivationScript $activationScript -TimeoutSeconds $ActivationTimeoutSec -HealthTimeoutSeconds $ActivationHealthTimeoutSec
      if (-not $activation.Ok) {
        Write-Host "FAIL runtime activation ($($activation.Stage)): $($activation.Detail)" -ForegroundColor Red
        if ($activation.Hint) { Write-Host $activation.Hint -ForegroundColor Yellow }
        $script:DeployExitCode = 1
        return
      }
      Write-Host "PASS runtime activation verified: worker manifest=$($activation.WorkerManifest) build=$($activation.WorkerBuildId) == target manifest=$($activation.TargetManifest) build=$($activation.TargetBuildId)" -ForegroundColor Green
    }
    if (-not $SkipDeployedSha) {
      $shaFile = Write-DeployedSha -RuntimeRoot $RuntimeRoot -Sha $deploySha
      Write-Host "PASS deployed-sha recorded: $deploySha -> $shaFile" -ForegroundColor Green
    } else {
      Write-Host 'SKIP deployed-sha recording (-SkipDeployedSha).' -ForegroundColor Yellow
    }
  }
  $script:DeployExitCode = 0
  return
}

function Invoke-DeployRuntimeEntry {
  $script:DeployExitCode = 0
  $runtimeLock = $null
  try {
    if ($RuntimeLockHeldByCaller) {
      Write-Host 'INFO runtime deploy lock already held by caller.' -ForegroundColor DarkGray
    } else {
      try {
        $runtimeLock = Enter-RuntimeDeployLock -RuntimeRoot $RuntimeRoot -TimeoutSeconds ([Math]::Max(1, $DeployLockTimeoutSec)) -Owner 'deploy-runtime'
      } catch {
        Write-Host "FAIL runtime deploy lock: $($_.Exception.Message)" -ForegroundColor Red
        return 1
      }
      Write-Host "PASS runtime deploy lock acquired: $($runtimeLock.Path)" -ForegroundColor Green
    }
    Invoke-DeployRuntimeMain | Out-Host
    return $script:DeployExitCode
  } finally {
    if ($runtimeLock) { Exit-RuntimeDeployLock -Lock $runtimeLock }
  }
}

exit (Invoke-DeployRuntimeEntry)
