#!/usr/bin/env pwsh
[CmdletBinding()]
param(
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$RuntimeRoot = 'J:\PigeonYang\yangmao-ops-runtime',
  [string]$HostWorkbenchDir = 'J:\PigeonYang\yangmao-ops\state\runtime\workbench',
  [string]$HealthUrl = 'http://127.0.0.1:8774/api/workbench-host',
  [string]$GitExe = 'git',
  [string]$GhExe = 'gh',
  [string]$GitHubRepo = '',
  [switch]$DryRun,
  [switch]$Force,
  [switch]$InstallTask,
  [switch]$UninstallTask,
  [int]$HealthTimeoutSec = 45,
  [int]$KeepSnapshots = 3,
  [int]$ActivationTimeoutSec = 120,
  [int]$ActivationHealthTimeoutSec = 10
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime-deploy-lock.ps1')
. (Join-Path $PSScriptRoot 'runtime-post-deploy.ps1')
$script:AutoUpdateTaskName = 'YangmaoOpsAutoUpdate'
$script:WorkbenchTaskName = 'Yangmao-Workbench-Host'
$script:LogPath = Join-Path $RuntimeRoot 'auto-update.log'
$script:LockPath = Get-RuntimeDeployLockPath -RuntimeRoot $RuntimeRoot
$script:HealthUri = [uri]$HealthUrl

function Assert-SafeConfiguration {
  $trimChars = [char[]]@('\', '/')
  $repoFull = [IO.Path]::GetFullPath($RepoRoot).TrimEnd($trimChars)
  $runtimeFull = [IO.Path]::GetFullPath($RuntimeRoot).TrimEnd($trimChars)
  if ($runtimeFull -ieq $repoFull -or $runtimeFull.StartsWith($repoFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "RuntimeRoot must be outside RepoRoot."
  }
  if ($repoFull.StartsWith($runtimeFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "RepoRoot must be outside RuntimeRoot."
  }
  if ($script:HealthUri.Host -notin @('127.0.0.1', 'localhost', '::1')) {
    throw "HealthUrl must be a loopback URL."
  }
  if ($KeepSnapshots -lt 1) { throw 'KeepSnapshots must be at least 1.' }
}

function Write-AutoLog([string]$Level, [string]$Message) {
  New-Item -ItemType Directory -Force -Path (Split-Path $script:LogPath -Parent) | Out-Null
  $line = '{0} {1} {2}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ'), $Level, $Message
  Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
  Write-Host $line
}

function Invoke-Git {
  param([string[]]$GitArgs, [switch]$AllowFail)
  $raw = @(& $GitExe -C $RepoRoot @GitArgs 2>&1)
  $code = $LASTEXITCODE
  $out = @($raw | ForEach-Object { [string]$_ })
  if (-not $AllowFail -and $code -ne 0) {
    throw "git $($GitArgs -join ' ') failed with exit ${code}: $(($out | Select-Object -First 3) -join ' | ')"
  }
  return [pscustomobject]@{ ExitCode = $code; Output = $out }
}

function Get-DirtyEntries {
  $status = (Invoke-Git -GitArgs @('status', '--porcelain=v1', '--untracked-files=normal')).Output
  return @($status | Where-Object { $_ -and $_ -notmatch '^\?\?\s+' })
}

function Get-OriginSlug {
  if (-not [string]::IsNullOrWhiteSpace($GitHubRepo)) { return $GitHubRepo }
  $remote = ((Invoke-Git -GitArgs @('remote', 'get-url', 'origin')).Output | Select-Object -First 1).Trim()
  $normalized = $remote.TrimEnd('/') -replace '\.git$', ''
  if ($normalized -match 'github\.com[:/]([^/]+)/([^/]+)$') {
    return "$($Matches[1])/$($Matches[2])"
  }
  throw "origin is not a GitHub remote: $remote"
}

function Format-CheckRuns($Runs) {
  $parts = @()
  foreach ($run in (@($Runs) | Select-Object -First 3)) {
    $parts += ('{0}:{1}/{2}' -f $run.name, $run.status, [string]$run.conclusion)
  }
  return ($parts -join ',')
}

function Get-CiGate([string]$Sha) {
  if ($Force) {
    return [pscustomobject]@{ State = 'force-override'; Detail = 'Force specified' }
  }
  $slug = Get-OriginSlug
  $endpoint = "repos/$slug/commits/$Sha/check-runs?per_page=100"
  $raw = @(& $GhExe api $endpoint 2>&1)
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    return [pscustomobject]@{ State = 'unknown'; Detail = "gh api failed with exit $code" }
  }
  try {
    $payload = (($raw | ForEach-Object { [string]$_ }) -join "`n") | ConvertFrom-Json
  } catch {
    return [pscustomobject]@{ State = 'unknown'; Detail = 'gh api returned invalid JSON' }
  }
  $runs = @()
  if ($payload.PSObject.Properties['check_runs'] -and $payload.check_runs) {
    $runs = @($payload.check_runs)
  }
  if ($runs.Count -eq 0) {
    return [pscustomobject]@{ State = 'pending'; Detail = 'no check runs reported' }
  }
  $failed = @($runs | Where-Object { @('failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure') -contains $_.conclusion })
  if ($failed.Count -gt 0) {
    return [pscustomobject]@{ State = 'failed'; Detail = (Format-CheckRuns $failed) }
  }
  $pending = @($runs | Where-Object { $_.status -ne 'completed' -or [string]::IsNullOrEmpty([string]$_.conclusion) -or $_.conclusion -eq 'stale' })
  if ($pending.Count -gt 0) {
    return [pscustomobject]@{ State = 'pending'; Detail = (Format-CheckRuns $pending) }
  }
  return [pscustomobject]@{ State = 'green'; Detail = "$($runs.Count) check run(s) green" }
}

function Test-WorkbenchHealth {
  try {
    $result = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 3
    return ($result.state -eq 'serving')
  } catch {
    return $false
  }
}

function Wait-WorkbenchHealth([int]$TimeoutSec) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (Test-WorkbenchHealth) { return $true }
    Start-Sleep -Seconds 1
  }
  return (Test-WorkbenchHealth)
}

function Get-OwnedWorkbenchListener {
  if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) { return $null }
  $port = $script:HealthUri.Port
  if ($port -le 0) { return $null }
  $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
  if ($listeners.Count -eq 0) { return $null }
  $liveExe = [IO.Path]::GetFullPath((Join-Path $HostWorkbenchDir 'yangmao-ops.exe'))
  foreach ($listener in $listeners) {
    $proc = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    $procPath = ''
    try { if ($proc.Path) { $procPath = [IO.Path]::GetFullPath($proc.Path) } } catch { $procPath = '' }
    if ($procPath -and $procPath -ieq $liveExe) {
      return [pscustomobject]@{ ProcessId = $proc.Id; Process = $proc }
    }
  }
  return $null
}

function Clear-OwnedPauseFile {
  $pause = Join-Path (Join-Path $HostWorkbenchDir 'host') 'paused'
  if (-not (Test-Path -LiteralPath $pause -PathType Leaf)) { return }
  $content = ''
  try { $content = (Get-Content -LiteralPath $pause -Raw -Encoding ASCII).Trim() } catch { $content = '' }
  if ($content -match '^(deploy-runtime|auto-update)-') {
    Remove-Item -LiteralPath $pause -Force
  }
}

function Start-WorkbenchSupervisor {
  $config = Join-Path $HostWorkbenchDir 'host.config.json'
  $hostScript = Join-Path $RepoRoot 'scripts\workbench-host.ps1'
  if (-not (Test-Path -LiteralPath $config -PathType Leaf) -or -not (Test-Path -LiteralPath $hostScript -PathType Leaf)) {
    Write-AutoLog 'WARN' 'workbench host config or supervisor script missing; cannot auto-start host'
    return
  }
  $desktopShell = Join-Path (Join-Path $HostWorkbenchDir 'desktop') 'yangmao-ops-shell.exe'
  if (Test-Path -LiteralPath $desktopShell -PathType Leaf) {
    $shellArgs = '--next --tray --host-config "' + $config + '"'
    Start-Process -FilePath $desktopShell -ArgumentList $shellArgs -WorkingDirectory $HostWorkbenchDir -WindowStyle Hidden | Out-Null
    return
  }
  if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    $task = Get-ScheduledTask -TaskName $script:WorkbenchTaskName -ErrorAction SilentlyContinue
    if ($task) {
      Start-ScheduledTask -TaskName $script:WorkbenchTaskName
      return
    }
  }
  $pwsh = ''
  try { $pwsh = (Get-Process -Id $PID).Path } catch { $pwsh = '' }
  if (-not $pwsh -or $pwsh -notmatch '(?i)pwsh\.exe$') {
    $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($cmd) { $pwsh = $cmd.Source }
  }
  if (-not $pwsh) { throw 'pwsh.exe not found; cannot start workbench supervisor' }
  $argLine = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $hostScript + '" -Action Run -Config "' + $config + '"'
  Start-Process -FilePath $pwsh -ArgumentList $argLine -WorkingDirectory $RepoRoot -WindowStyle Hidden | Out-Null
}

function Ensure-WorkbenchServing {
  if (Wait-WorkbenchHealth -TimeoutSec 5) { return }
  Clear-OwnedPauseFile
  $owned = Get-OwnedWorkbenchListener
  if ($owned) {
    Stop-Process -Id $owned.ProcessId -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 800
  }
  Start-WorkbenchSupervisor
  if (-not (Wait-WorkbenchHealth -TimeoutSec $HealthTimeoutSec)) {
    throw "workbench health check did not return serving at $HealthUrl"
  }
}

function Get-RuntimeSnapshotExclusions {
  return @('snapshots', 'rollbacks', 'auto-update.log', 'auto-update.lock')
}

function New-RuntimeSnapshot {
  $snapshotRoot = Join-Path $RuntimeRoot 'snapshots'
  New-Item -ItemType Directory -Force -Path $snapshotRoot | Out-Null
  $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff')
  $dest = Join-Path $snapshotRoot $stamp
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  $excluded = Get-RuntimeSnapshotExclusions
  Get-ChildItem -LiteralPath $RuntimeRoot -Force |
    Where-Object { $excluded -notcontains $_.Name } |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dest -Recurse -Force }
  return $dest
}

function Prune-RuntimeSnapshots {
  $snapshotRoot = Join-Path $RuntimeRoot 'snapshots'
  if (-not (Test-Path -LiteralPath $snapshotRoot -PathType Container)) { return }
  Get-ChildItem -LiteralPath $snapshotRoot -Directory |
    Sort-Object Name -Descending |
    Select-Object -Skip $KeepSnapshots |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

function Restore-RuntimeSnapshot([string]$SnapshotPath) {
  if (-not (Test-Path -LiteralPath $SnapshotPath -PathType Container)) {
    throw "rollback snapshot missing: $SnapshotPath"
  }
  $excluded = Get-RuntimeSnapshotExclusions
  Get-ChildItem -LiteralPath $RuntimeRoot -Force |
    Where-Object { $excluded -notcontains $_.Name } |
    Remove-Item -Recurse -Force
  Get-ChildItem -LiteralPath $SnapshotPath -Force |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $RuntimeRoot -Recurse -Force }
}

function Copy-DirectoryExact([string]$Source, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Source -PathType Container)) { throw "missing directory: $Source" }
  $parent = Split-Path $Destination -Parent
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  if (Test-Path -LiteralPath $Destination) {
    Remove-Item -LiteralPath $Destination -Recurse -Force
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
}

function Restore-LiveHostFromRuntime {
  $rtExe = Join-Path (Join-Path $RuntimeRoot 'workbench') 'yangmao-ops.exe'
  $liveExe = Join-Path $HostWorkbenchDir 'yangmao-ops.exe'
  if (-not (Test-Path -LiteralPath $rtExe -PathType Leaf)) { throw "runtime exe missing after rollback restore: $rtExe" }
  New-Item -ItemType Directory -Force -Path $HostWorkbenchDir | Out-Null
  $hostDir = Join-Path $HostWorkbenchDir 'host'
  New-Item -ItemType Directory -Force -Path $hostDir | Out-Null
  $pause = Join-Path $hostDir 'paused'
  $ownerStamp = 'auto-update-rollback-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff')
  $lockPath = Join-Path $hostDir 'deploy-swap.lock'
  $swapLock = Acquire-SwapLock -LockPath $lockPath -TimeoutSec 30
  $pausedByUs = $false
  $copyError = $null
  $errors = New-Object System.Collections.Generic.List[string]
  $healthPort = if ($script:HealthUri.Port -gt 0) { $script:HealthUri.Port } else { 8774 }

  try {
    if (Test-Path -LiteralPath $pause -PathType Leaf) {
      $existingPause = ''
      try { $existingPause = (Get-Content -LiteralPath $pause -Raw -Encoding UTF8).Trim() } catch { $existingPause = '' }
      if ($existingPause -and $existingPause -notmatch '^(deploy-runtime|auto-update)-') {
        throw "Host is already paused manually ($existingPause). Clear $pause before rollback restore."
      }
    }

    [IO.File]::WriteAllText($pause, $ownerStamp + "`n", [Text.UTF8Encoding]::new($false))
    $pausedByUs = $true
    Stop-LiveExeAndWait -LiveExePath $liveExe -HostDir $hostDir -Port $healthPort -TimeoutSec 20
    try {
      Copy-ExeWithRetry -Source $rtExe -Destination $liveExe -HostDir $hostDir -Port $healthPort -MaxAttempts 12
    } catch {
      $copyError = $_
    }

    $rtAssets = Join-Path (Join-Path $RuntimeRoot 'workbench') 'assets'
    if (Test-Path -LiteralPath $rtAssets -PathType Container) {
      try { Copy-DirectoryExact -Source $rtAssets -Destination (Join-Path $HostWorkbenchDir 'assets') } catch { $errors.Add("assets restore failed: $($_.Exception.Message)") }
    }
    $rtWatchdog = Join-Path $RuntimeRoot 'watchdog'
    if (Test-Path -LiteralPath $rtWatchdog -PathType Container) {
      try {
        $hostWd = Join-Path $HostWorkbenchDir 'watchdog'
        New-Item -ItemType Directory -Force -Path $hostWd | Out-Null
        Copy-Item -Path (Join-Path $rtWatchdog '*') -Destination $hostWd -Recurse -Force
      } catch { $errors.Add("watchdog restore failed: $($_.Exception.Message)") }
    }
    $watchdogControlDir = Join-Path $hostDir 'chrome-watchdog'
    $hostTarget = Join-Path $watchdogControlDir 'extension-runtime-target.json'
    $rtTarget = Join-Path $RuntimeRoot 'extension-runtime-target.json'
    try {
      if (Test-Path -LiteralPath $rtTarget -PathType Leaf) {
        New-Item -ItemType Directory -Force -Path $watchdogControlDir | Out-Null
        Copy-Item -LiteralPath $rtTarget -Destination $hostTarget -Force
      } elseif (Test-Path -LiteralPath $hostTarget -PathType Leaf) {
        Remove-Item -LiteralPath $hostTarget -Force
      }
    } catch { $errors.Add("activation target restore failed: $($_.Exception.Message)") }
  } catch {
    $errors.Add($_.Exception.Message)
  } finally {
    if ($pausedByUs) {
      Remove-OwnedPause -PausedFlag $pause -Token $ownerStamp
    }
    if ($swapLock) { $swapLock.Dispose() }
  }

  if ($null -ne $copyError) {
    $alreadyEquivalent = $false
    try {
      if (Test-Path -LiteralPath $liveExe -PathType Leaf) {
        $srcItem = Get-Item -LiteralPath $rtExe -Force
        $dstItem = Get-Item -LiteralPath $liveExe -Force
        if ($srcItem.Length -eq $dstItem.Length) {
          $srcHash = (Get-FileHash -LiteralPath $rtExe -Algorithm SHA256).Hash
          $dstHash = (Get-FileHash -LiteralPath $liveExe -Algorithm SHA256).Hash
          $alreadyEquivalent = ($srcHash -eq $dstHash)
        }
      }
    } catch { $alreadyEquivalent = $false }
    if (-not $alreadyEquivalent) {
      $errors.Add("rollback exe copy failed: $($copyError.Exception.Message)")
    }
  }
  if ($errors.Count -gt 0) {
    throw ($errors -join '; ')
  }
}

function Install-AutoUpdateTask {
  if (-not [Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([Runtime.InteropServices.OSPlatform]::Windows)) {
    throw 'InstallTask is supported only on Windows.'
  }
  $scriptPath = (Resolve-Path -LiteralPath $PSCommandPath).Path
  foreach ($pair in @(@('script', $scriptPath), @('repo', $RepoRoot), @('runtime', $RuntimeRoot), @('host', $HostWorkbenchDir))) {
    if ($pair[1] -match '[\"\r\n]') { throw "Task path contains unsupported quoting characters: $($pair[0])" }
  }
  $shell = (Get-Process -Id $PID).Path
  if (-not $shell -or $shell -notmatch '(?i)pwsh\.exe$') {
    $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($cmd) { $shell = $cmd.Source }
  }
  if (-not $shell) { throw 'pwsh.exe not found; install must run under PowerShell 7.' }
  $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $argLine = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $scriptPath + '"' +
    ' -RepoRoot "' + $RepoRoot + '" -RuntimeRoot "' + $RuntimeRoot + '" -HostWorkbenchDir "' + $HostWorkbenchDir + '"'
  $action = New-ScheduledTaskAction -Execute $shell -Argument $argLine -WorkingDirectory $RepoRoot
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
  $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -Hidden -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $script:AutoUpdateTaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Write-Host "PASS scheduled task installed: $script:AutoUpdateTaskName (every 5 minutes, user=$currentUser)" -ForegroundColor Green
}

function Uninstall-AutoUpdateTask {
  $task = Get-ScheduledTask -TaskName $script:AutoUpdateTaskName -ErrorAction SilentlyContinue
  if ($task) {
    Unregister-ScheduledTask -TaskName $script:AutoUpdateTaskName -Confirm:$false
    Write-Host "PASS scheduled task removed: $script:AutoUpdateTaskName" -ForegroundColor Green
  } else {
    Write-Host "scheduled task not present: $script:AutoUpdateTaskName"
  }
}

function Get-PendingActivationState([string]$RuntimeRoot) {
  $path = Join-Path $RuntimeRoot 'pending-activation.json'
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
  try {
    $state = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$state.sha -match '^[0-9a-f]{40}$') { return $state }
  } catch {}
  return $null
}

function Write-PendingActivationState {
  param(
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [Parameter(Mandatory)][string]$Sha,
    [int]$Attempts = 0,
    [string]$Stage = 'deployed_pending_activation',
    [string]$Detail = ''
  )
  $path = Join-Path $RuntimeRoot 'pending-activation.json'
  $payload = [pscustomobject]@{
    sha = $Sha
    attempts = $Attempts
    stage = $Stage
    detail = $Detail
    updated_at = [DateTime]::UtcNow.ToString('o')
  }
  [IO.File]::WriteAllText($path, ($payload | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
}

function Clear-PendingActivationState([string]$RuntimeRoot) {
  $path = Join-Path $RuntimeRoot 'pending-activation.json'
  if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
}

function Test-ActivationPreflightClear {
  param([Parameter(Mandatory)][string]$Sha)
  $preflight = Get-RuntimeActivationPreflight -BaseUrl $script:HealthUri.GetLeftPart([UriPartial]::Authority)
  if ($preflight.Clear) { return [pscustomobject]@{ Clear = $true; Detail = ''; Source = [string]$preflight.Source } }
  $detail = if ($preflight.Summary) { [string]$preflight.Summary } elseif ($preflight.Detail) { [string]$preflight.Detail } else { 'unknown blocker' }
  return [pscustomobject]@{ Clear = $false; Detail = $detail; Source = [string]$preflight.Source }
}

function Invoke-AutoUpdate {
  Write-AutoLog 'INFO' "start sha-check dryRun=$($DryRun.IsPresent) force=$($Force.IsPresent)"
  Invoke-Git -GitArgs @('fetch', 'origin', '--prune') | Out-Null
  $targetSha = ((Invoke-Git -GitArgs @('rev-parse', 'origin/main')).Output | Select-Object -First 1).Trim()
  if ($targetSha -notmatch '^[0-9a-f]{40}$') { throw "invalid origin/main SHA: $targetSha" }

  $currentBranch = ((Invoke-Git -GitArgs @('branch', '--show-current')).Output | Select-Object -First 1).Trim()
  if ($currentBranch -ne 'main') {
    Write-AutoLog 'ABORT' "branch-not-main branch=$currentBranch"
    return 2
  }

  $dirty = @(Get-DirtyEntries)
  if ($dirty.Count -gt 0) {
    Write-AutoLog 'ABORT' "dirty-tree entries=$($dirty.Count) first=$(($dirty | Select-Object -First 1))"
    return 2
  }

  $shaFile = Join-Path $RuntimeRoot 'deployed-sha.txt'
  $deployedSha = ''
  if (Test-Path -LiteralPath $shaFile -PathType Leaf) {
    $deployedSha = (Get-Content -LiteralPath $shaFile -Raw -Encoding UTF8).Trim()
  }
  if ($deployedSha -ieq $targetSha) {
    Write-AutoLog 'SKIP' "no-op deployed-sha already matches origin/main $($targetSha.Substring(0, 12))"
    return 0
  }

  $ci = Get-CiGate -Sha $targetSha
  if ($ci.State -notin @('green', 'force-override')) {
    Write-AutoLog 'SKIP' "ci-$($ci.State) sha=$($targetSha.Substring(0, 12)) detail=$($ci.Detail)"
    return 0
  }
  if ($DryRun) {
    Write-AutoLog 'DRYRUN' "would-deploy sha=$targetSha ci=$($ci.State) detail=$($ci.Detail)"
    return 0
  }

  $pendingActivation = Get-PendingActivationState -RuntimeRoot $RuntimeRoot
  if ($null -ne $pendingActivation -and [string]$pendingActivation.sha -ine $targetSha) {
    Clear-PendingActivationState -RuntimeRoot $RuntimeRoot
    $pendingActivation = $null
  }
  $activationOnly = ($null -ne $pendingActivation)
  $preflight = Test-ActivationPreflightClear -Sha $targetSha
  if (-not $preflight.Clear) {
    Write-AutoLog 'SKIP' "activation-preflight-blocked sha=$($targetSha.Substring(0, 12)) source=$($preflight.Source) detail=$($preflight.Detail) activation-only=$activationOnly"
    return 0
  }

  $pwsh = ''
  try { $pwsh = (Get-Process -Id $PID).Path } catch { $pwsh = '' }
  if (-not $pwsh) {
    $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($cmd) { $pwsh = $cmd.Source }
  }
  if (-not $pwsh) { throw 'pwsh.exe not found; cannot run deploy/activation scripts' }

  if ($activationOnly) {
    Write-AutoLog 'INFO' "activation-resume sha=$($targetSha.Substring(0, 12)) attempts=$([int]$pendingActivation.attempts) prior-stage=$($pendingActivation.stage)"
  }

  if (-not $activationOnly) {
  $merge = Invoke-Git -GitArgs @('merge', '--ff-only', 'origin/main') -AllowFail
  if ($merge.ExitCode -ne 0) {
    Write-AutoLog 'ABORT' "merge-failed sha=$($targetSha.Substring(0, 12)) detail=$(($merge.Output | Select-Object -First 2) -join ' | ')"
    return 1
  }

  $headSha = ((Invoke-Git -GitArgs @('rev-parse', 'HEAD')).Output | Select-Object -First 1).Trim()
  if ($headSha -ine $targetSha) {
    Write-AutoLog 'ABORT' "head-mismatch expected=$($targetSha.Substring(0, 12)) actual=$($headSha.Substring(0, 12))"
    return 2
  }
  $postMergeDirty = @(Get-DirtyEntries)
  if ($postMergeDirty.Count -gt 0) {
    Write-AutoLog 'ABORT' "post-merge-dirty-tree entries=$($postMergeDirty.Count) first=$(($postMergeDirty | Select-Object -First 1))"
    return 2
  }

  try {
    $repairedDependencies = Ensure-FrontendDependencies -RepoRoot $RepoRoot
    if ($repairedDependencies) {
      Write-AutoLog 'INFO' "frontend-dependencies repaired npm-ci sha=$($targetSha.Substring(0, 12))"
    }
  } catch {
    Write-AutoLog 'ERROR' "frontend-dependencies sha=$($targetSha.Substring(0, 12)) error=$($_.Exception.Message)"
    return 1
  }

  $snapshot = $null
  try {
    $snapshot = New-RuntimeSnapshot
    Prune-RuntimeSnapshots
  } catch {
    Write-AutoLog 'ABORT' "snapshot-failed error=$($_.Exception.Message)"
    return 1
  }

  try {
    Write-AutoLog 'INFO' "deploying sha=$targetSha snapshot=$(Split-Path $snapshot -Leaf)"
    $deployScript = Join-Path $RepoRoot 'scripts\deploy-runtime.ps1'
    if (-not (Test-Path -LiteralPath $deployScript -PathType Leaf)) { throw "deploy script missing: $deployScript" }
    $pwsh = ''
    try { $pwsh = (Get-Process -Id $PID).Path } catch { $pwsh = '' }
    if (-not $pwsh) {
      $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
      if ($cmd) { $pwsh = $cmd.Source }
    }
    if (-not $pwsh) { throw 'pwsh.exe not found; cannot run deploy script' }
    $deployArgs = @(
      '-NoProfile', '-NonInteractive', '-File', $deployScript,
      '-RuntimeRoot', $RuntimeRoot,
      '-HostWorkbenchDir', $HostWorkbenchDir,
      '-SyncLiveHost',
      '-SkipActivate',
      '-SkipDeployedSha',
      '-RuntimeLockHeldByCaller'
    )
    $deployOutput = @(& $pwsh @deployArgs 2>&1 | ForEach-Object { [string]$_ })
    $deployExit = $LASTEXITCODE
    if ($deployExit -ne 0) {
      $tail = ($deployOutput | Select-Object -Last 4) -join ' | '
      throw "deploy-runtime.ps1 exited with code $deployExit tail=$tail"
    }
    Ensure-WorkbenchServing
  } catch {
    $deployError = $_.Exception.Message
    Write-AutoLog 'ERROR' "deploy-failed sha=$($targetSha.Substring(0, 12)) error=$deployError"
    $rollbackErrors = @()
    try { Restore-RuntimeSnapshot -SnapshotPath $snapshot } catch { $rollbackErrors += "snapshot restore failed: $($_.Exception.Message)" }
    try { Restore-LiveHostFromRuntime } catch { $rollbackErrors += "live host restore failed: $($_.Exception.Message)" }
    try { Ensure-WorkbenchServing } catch { $rollbackErrors += "serving recovery failed: $($_.Exception.Message)" }
    if ($rollbackErrors.Count -eq 0) {
      Write-AutoLog 'ROLLBACK' "rollback-complete restored-snapshot=$(Split-Path $snapshot -Leaf)"
    } else {
      Write-AutoLog 'ERROR' "rollback-failed error=$($rollbackErrors -join '; ')"
    }
    return 1
  }

  }

  # Deployment is live; managed extension activation is the second half of the
  # same contract. Activation failure never rolls back a healthy live host and
  # never records deployed-sha. pending-activation.json makes the next tick an
  # activation-only retry, so a transient 409 cannot become a maintenance
  # stop/start loop.
  if (-not $activationOnly) {
    Write-PendingActivationState -RuntimeRoot $RuntimeRoot -Sha $targetSha -Attempts 0
  }
  $activation = Invoke-RuntimeActivationAndVerify -RuntimeRoot $RuntimeRoot -BaseUrl $script:HealthUri.GetLeftPart([UriPartial]::Authority) -ActivationScript (Join-Path $PSScriptRoot 'activate-extension-runtime.ps1') -TimeoutSeconds $ActivationTimeoutSec -HealthTimeoutSeconds $ActivationHealthTimeoutSec -PwshExe $pwsh
  if (-not $activation.Ok) {
    $attempts = 1
    if ($null -ne $pendingActivation) { $attempts = [int]$pendingActivation.attempts + 1 }
    Write-PendingActivationState -RuntimeRoot $RuntimeRoot -Sha $targetSha -Attempts $attempts -Stage ([string]$activation.Stage) -Detail ([string]$activation.Detail)
    Write-AutoLog 'ERROR' "activation-failed sha=$($targetSha.Substring(0, 12)) stage=$($activation.Stage) detail=$($activation.Detail) deployed-sha=not-recorded activation-only-next=true attempts=$attempts"
    Write-Host "FAIL runtime activation ($($activation.Stage)): $($activation.Detail)" -ForegroundColor Red
    if ($activation.Hint) { Write-Host $activation.Hint -ForegroundColor Yellow }
    return 1
  }

  [void](Write-DeployedSha -RuntimeRoot $RuntimeRoot -Sha $targetSha)
  Clear-PendingActivationState -RuntimeRoot $RuntimeRoot
  Write-AutoLog 'OK' "deployed sha=$targetSha health=serving activation=verified worker-manifest=$($activation.WorkerManifest) build=$($activation.WorkerBuildId)"
  return 0
}

Assert-SafeConfiguration
if ($InstallTask -and $UninstallTask) { throw 'InstallTask and UninstallTask cannot be combined.' }
if ($InstallTask) { Install-AutoUpdateTask; exit 0 }
if ($UninstallTask) { Uninstall-AutoUpdateTask; exit 0 }

New-Item -ItemType Directory -Force -Path $RuntimeRoot | Out-Null
$exitCode = 1
$runtimeLock = $null
try {
  $runtimeLock = Enter-RuntimeDeployLock -RuntimeRoot $RuntimeRoot -TimeoutSeconds 0 -Owner 'auto-update-runtime'
  if (-not $runtimeLock.Acquired) {
    Write-AutoLog 'SKIP' 'lock-held another auto-update or deploy run is active'
    $exitCode = 0
  } else {
    $exitCode = Invoke-AutoUpdate
  }
} catch {
  Write-AutoLog 'ERROR' "unhandled error=$($_.Exception.Message)"
  $exitCode = 1
} finally {
  Exit-RuntimeDeployLock -Lock $runtimeLock
}
exit $exitCode
