#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Shared post-deploy helpers for yangmao-ops production runtime deploys.
  Dot-sourced by both scripts/deploy-runtime.ps1 and scripts/auto-update-runtime.ps1:
    - Get-RepoHeadSha: resolve the exact 40-char lowercase main SHA being deployed.
    - Write-DeployedSha: validate and write $RuntimeRoot/deployed-sha.txt.
    - Invoke-RuntimeActivationAndVerify: run the canonical managed extension
      activation CLI, then verify GET /api/browser-extension/health reports the
      deployed target (worker manifest_version == target manifest_version and
      worker build_id == target build_id).
  The server-side activation gate remains the authority on in-flight / risky
  job protection. Deployers first call the preflight endpoint (no activation
  gate and no Chrome stop) before live maintenance; a 409 refusal is surfaced as activation_refused and
  is never bypassed here. auto-update may retry activation-only from its
  persisted pending state, but never answers a refusal with another deploy or
  maintenance restart.
#>

function Get-RepoHeadSha {
  param(
    [Parameter(Mandatory)][string]$RepoRoot,
    [string]$GitExe = 'git'
  )
  $raw = @(& $GitExe -C $RepoRoot rev-parse HEAD 2>&1)
  if ($LASTEXITCODE -ne 0) {
    throw "git rev-parse HEAD failed in $RepoRoot : $(($raw | Select-Object -First 2) -join ' | ')"
  }
  $sha = ([string]($raw | Select-Object -First 1)).Trim()
  if ($sha -cnotmatch '^[0-9a-f]{40}$') {
    throw "Refusing to use invalid HEAD SHA '$sha' (expected 40-char lowercase hex)."
  }
  return $sha
}

function Write-DeployedSha {
  param(
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [Parameter(Mandatory)][string]$Sha
  )
  if ($Sha -cnotmatch '^[0-9a-f]{40}$') {
    throw "Refusing to write deployed-sha: '$Sha' is not a 40-char lowercase hex SHA."
  }
  New-Item -ItemType Directory -Force -Path $RuntimeRoot | Out-Null
  $shaFile = Join-Path $RuntimeRoot 'deployed-sha.txt'
  [IO.File]::WriteAllText($shaFile, $Sha + "`n", [Text.UTF8Encoding]::new($false))
  return $shaFile
}

function Resolve-RuntimePwshExe {
  $pwsh = ''
  try { $pwsh = (Get-Process -Id $PID).Path } catch { $pwsh = '' }
  if (-not $pwsh -or $pwsh -notmatch '(?i)pwsh\.exe$') {
    $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($cmd) { $pwsh = $cmd.Source }
  }
  if (-not $pwsh) { throw 'pwsh.exe not found; cannot run activation CLI' }
  return $pwsh
}

function Get-BlockerSummary {
  param($Blockers)
  if ($null -eq $Blockers) { return '' }
  $parts = @()
  foreach ($prop in $Blockers.PSObject.Properties) {
    if ($prop.Name -eq 'windows') { continue }
    $value = $prop.Value
    if ($null -eq $value) { continue }
    $count = @($value).Count
    if ($count -gt 0) { $parts += ("{0}={1}" -f $prop.Name, $count) }
  }
  return ($parts -join ', ')
}

function Test-RuntimeListenerOpen {
  param(
    [Parameter(Mandatory)][string]$BaseUrl,
    [int]$TimeoutMs = 800
  )
  $client = $null
  try {
    $uri = [Uri]$BaseUrl
    $client = [System.Net.Sockets.TcpClient]::new()
    $connect = $client.ConnectAsync($uri.Host, $uri.Port)
    return ($connect.Wait($TimeoutMs) -and -not $connect.IsFaulted -and -not $connect.IsCanceled -and $client.Connected)
  } catch {
    return $false
  } finally {
    if ($null -ne $client) { $client.Dispose() }
  }
}

function Get-RuntimeActivationPreflight {
  param(
    [Parameter(Mandatory)][string]$BaseUrl,
    [int]$TimeoutSec = 8
  )
  $base = $BaseUrl.TrimEnd('/')
  $result = [ordered]@{
    Clear = $false
    Available = $false
    Source = 'unavailable'
    Summary = ''
    Detail = ''
    StatusCode = 0
  }
  try {
    $resp = Invoke-WebRequest -Method Post -Uri "$base/api/browser-extension/runtime-activation/preflight" `
      -ContentType 'application/json' -Body '{"actor":"deploy-preflight"}' -TimeoutSec $TimeoutSec -SkipHttpErrorCheck
    $result.StatusCode = [int]$resp.StatusCode
    if ([int]$resp.StatusCode -eq 200 -and -not [string]::IsNullOrWhiteSpace($resp.Content)) {
      $body = $resp.Content | ConvertFrom-Json
      if ($body.preflight -eq $true) {
        $result.Available = $true
        $result.Source = 'canonical_preflight'
        $result.Clear = ($body.clear -eq $true)
        $result.Summary = Get-BlockerSummary -Blockers $body.blockers
        if (-not $result.Clear -and -not $result.Summary) { $result.Summary = 'unspecified_blockers' }
        return [pscustomobject]$result
      }
    }
    if ([int]$resp.StatusCode -notin @(404, 405)) {
      $result.Detail = "canonical preflight returned HTTP $([int]$resp.StatusCode)"
      return [pscustomobject]$result
    }
  } catch {
    $result.Detail = "canonical preflight request failed: $($_.Exception.Message)"
  }

  # Transitional deploy compatibility: the live server can still be one release
  # behind the preflight endpoint. Probe the long-standing jobs API for the
  # publish-job subset of the same gate. Once the new server is live the exact
  # canonical endpoint above is always used.
  try {
    $jobsResp = Invoke-WebRequest -Uri "$base/api/browser-extension/jobs" -TimeoutSec $TimeoutSec -SkipHttpErrorCheck
    $result.StatusCode = [int]$jobsResp.StatusCode
    if ([int]$jobsResp.StatusCode -ne 200 -or [string]::IsNullOrWhiteSpace($jobsResp.Content)) {
      $result.Detail = "legacy jobs probe returned HTTP $([int]$jobsResp.StatusCode)"
      return [pscustomobject]$result
    }
    $jobsBody = $jobsResp.Content | ConvertFrom-Json
    $now = Get-Date
    $risky = @()
    foreach ($job in @($jobsBody.jobs)) {
      if ([string]$job.purpose -ne 'publish') { continue }
      $state = [string]$job.state
      $isRisky = $false
      if ($state -eq 'preparing') { $isRisky = $true }
      if ($state -eq 'unknown' -and $job.intent_at) {
        try { $isRisky = ((Get-Date) - [DateTime]::Parse([string]$job.intent_at).ToUniversalTime()).TotalMinutes -lt 10 } catch { $isRisky = $true }
      }
      if ($state -eq 'queued' -and $job.deadline) {
        try { $isRisky = ([DateTime]::Parse([string]$job.deadline).ToUniversalTime() - $now.ToUniversalTime()).TotalSeconds -le 300 } catch { $isRisky = $true }
      }
      if ($isRisky) { $risky += $job }
    }
    $result.Available = $true
    $result.Source = 'legacy_jobs_probe'
    $result.Clear = ($risky.Count -eq 0)
    if ($risky.Count -gt 0) { $result.Summary = "legacy_publish_risk=$($risky.Count)" }
    return [pscustomobject]$result
  } catch {
    # A listening but non-answering workbench is an indeterminate live host, not
    # proof that no publish execution can be interrupted; defer maintenance.
    # Only a closed loopback listener means the request path is already down and
    # deploy remains able to repair the host.
    if (Test-RuntimeListenerOpen -BaseUrl $base) {
      $result.Available = $false
      $result.Clear = $false
      $result.Source = 'workbench_busy'
      $result.Summary = 'workbench API accepts TCP but activation probes did not answer; deferring maintenance'
      $result.Detail = "legacy jobs probe request failed while listener remained open: $($_.Exception.Message)"
      return [pscustomobject]$result
    }
    $result.Available = $true
    $result.Clear = $true
    $result.Source = 'workbench_unreachable'
    $result.Summary = 'workbench API unreachable; host already down or restarting'
    return [pscustomobject]$result
  }
}

function Invoke-RuntimeActivationAndVerify {
  param(
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [Parameter(Mandatory)][string]$BaseUrl,
    [Parameter(Mandatory)][string]$ActivationScript,
    [int]$TimeoutSeconds = 120,
    [int]$HealthTimeoutSeconds = 10,
    [string]$PwshExe = ''
  )
  $base = $BaseUrl.TrimEnd('/')
  $targetPath = Join-Path $RuntimeRoot 'extension-runtime-target.json'
  $result = [ordered]@{
    Ok = $false
    Stage = 'not-started'
    Detail = ''
    Hint = ''
    ActivationExitCode = $null
    CliStage = ''
    TargetManifest = ''
    TargetBuildId = ''
    WorkerManifest = ''
    WorkerBuildId = ''
  }

  if (-not (Test-Path -LiteralPath $ActivationScript -PathType Leaf)) {
    $result.Stage = 'activation_script_missing'
    $result.Detail = "activation CLI missing: $ActivationScript"
    return [pscustomobject]$result
  }
  if (-not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
    $result.Stage = 'target_snapshot_missing'
    $result.Detail = "runtime activation target snapshot missing: $targetPath"
    return [pscustomobject]$result
  }
  try {
    $target = Get-Content -LiteralPath $targetPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    $result.Stage = 'target_snapshot_invalid'
    $result.Detail = "runtime activation target snapshot unreadable: $($_.Exception.Message)"
    return [pscustomobject]$result
  }
  $targetManifest = [string]$target.manifest_version
  $targetBuild = [string]$target.build_id
  $result.TargetManifest = $targetManifest
  $result.TargetBuildId = $targetBuild
  if ([string]::IsNullOrWhiteSpace($targetManifest) -or [string]::IsNullOrWhiteSpace($targetBuild)) {
    $result.Stage = 'target_snapshot_invalid'
    $result.Detail = "runtime activation target snapshot missing manifest_version/build_id: $targetPath"
    return [pscustomobject]$result
  }

  if ([string]::IsNullOrWhiteSpace($PwshExe)) { $PwshExe = Resolve-RuntimePwshExe }
  $actArgs = @(
    '-NoProfile', '-NonInteractive', '-File', $ActivationScript,
    '-BaseUrl', $base,
    '-TimeoutSeconds', [string][Math]::Max(1, $TimeoutSeconds)
  )
  $raw = @(& $PwshExe @actArgs 2>&1 | ForEach-Object { [string]$_ })
  $actExit = $LASTEXITCODE
  $result.ActivationExitCode = $actExit
  $actJson = $null
  for ($i = $raw.Count - 1; $i -ge 0; $i--) {
    $line = $raw[$i].Trim()
    if ($line.StartsWith('{')) {
      try { $actJson = $line | ConvertFrom-Json } catch { $actJson = $null }
      if ($null -ne $actJson) { break }
    }
  }
  $cliStage = ''
  if ($actJson -and $actJson.PSObject.Properties['stage']) { $cliStage = [string]$actJson.stage }
  $result.CliStage = $cliStage

  if ($actExit -ne 0) {
    if ($actExit -eq 2) {
      $result.Stage = 'activation_refused'
      $httpBody = $null
      if ($actJson -and $actJson.PSObject.Properties['response']) { $httpBody = $actJson.response }
      $errMsg = ''
      if ($httpBody -and $httpBody.PSObject.Properties['error']) { $errMsg = [string]$httpBody.error }
      $blockerText = ''
      if ($httpBody -and $httpBody.PSObject.Properties['blockers']) { $blockerText = Get-BlockerSummary -Blockers $httpBody.blockers }
      $detail = "activation refused (HTTP 409 fail-closed): $errMsg"
      if ($blockerText) { $detail += " [blockers: $blockerText]" }
      $result.Detail = $detail
      $result.Hint = 'In-flight/risky job protection held: managed Chrome was not stopped and deployed-sha was not recorded. Re-run scripts/activate-extension-runtime.ps1 after blockers clear.'
      return [pscustomobject]$result
    }
    $err = ''
    if ($actJson -and $actJson.PSObject.Properties['error']) { $err = [string]$actJson.error }
    $httpStatus = ''
    if ($actJson -and $actJson.PSObject.Properties['http_status']) { $httpStatus = [string]$actJson.http_status }
    $tail = (($raw | Where-Object { $_ -and $_.Trim() }) | Select-Object -Last 2) -join ' | '
    switch ($actExit) {
      1 { $result.Stage = 'activation_request_failed' }
      3 { $result.Stage = 'activation_verification_timeout' }
      default { $result.Stage = 'activation_failed' }
    }
    $detail = "activation CLI exit=$actExit"
    if ($cliStage) { $detail += " cli_stage=$cliStage" }
    if ($httpStatus) { $detail += " http=$httpStatus" }
    if ($err) { $detail += " error=$err" }
    elseif ($tail) { $detail += " output=$tail" }
    $result.Detail = $detail
    $result.Hint = 'Activation did not complete; deployed-sha was not recorded.'
    return [pscustomobject]$result
  }

  # Activation CLI reported success; independently confirm the health endpoint
  # reports the exact deployed target (manifest equality, not just >=).
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $HealthTimeoutSeconds))
  $healthUri = "$base/api/browser-extension/health"
  $lastErr = ''
  $sawChromeWorker = $false
  while ($true) {
    try {
      $resp = Invoke-WebRequest -Uri $healthUri -TimeoutSec 5 -SkipHttpErrorCheck
      if ([int]$resp.StatusCode -eq 200 -and -not [string]::IsNullOrWhiteSpace($resp.Content)) {
        $health = $resp.Content | ConvertFrom-Json
        $chromeWorker = $null
        if ($null -ne $health.workers) {
          $chromeWorker = @($health.workers | Where-Object { [string]$_.engine -eq 'chrome' }) | Select-Object -First 1
        }
        if ($null -ne $chromeWorker) {
          $sawChromeWorker = $true
          $workerManifest = [string]$chromeWorker.manifest_version
          $workerBuild = [string]$chromeWorker.build_id
          $result.WorkerManifest = $workerManifest
          $result.WorkerBuildId = $workerBuild
          if (($workerManifest -ceq $targetManifest) -and ($workerBuild -ceq $targetBuild)) {
            $result.Ok = $true
            $result.Stage = 'verified'
            $result.Detail = "worker manifest=$workerManifest build=$workerBuild equals target manifest=$targetManifest build=$targetBuild"
            return [pscustomobject]$result
          }
          $lastErr = "worker manifest=$workerManifest build=$workerBuild != target manifest=$targetManifest build=$targetBuild"
        } else {
          $lastErr = 'health response has no chrome worker'
        }
      } else {
        $lastErr = "health endpoint returned HTTP $([int]$resp.StatusCode)"
      }
    } catch {
      $lastErr = "health request failed: $($_.Exception.Message)"
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($sawChromeWorker) { $result.Stage = 'health_manifest_mismatch' } else { $result.Stage = 'health_worker_missing' }
  $result.Detail = "health verification failed after ${HealthTimeoutSeconds}s: $lastErr"
  $result.Hint = 'Activation CLI returned OK but the worker on /api/browser-extension/health does not equal the deployed target; deployed-sha was not recorded.'
  return [pscustomobject]$result
}
