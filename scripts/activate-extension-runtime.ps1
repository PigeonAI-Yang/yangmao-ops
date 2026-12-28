#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Canonical managed extension runtime activation entrypoint.
  Requests the local workbench API to stop only the managed Chrome instance,
  lets the existing watchdog restart it, then verifies the new worker build,
  heartbeat freshness, and posting-lane health from machine-readable APIs.
#>
[CmdletBinding()]
param(
  [string]$BaseUrl = 'http://127.0.0.1:8774',
  [int]$TimeoutSeconds = 120,
  [int]$PollMilliseconds = 1000,
  [bool]$RequirePostingOk = $true
)

$ErrorActionPreference = 'Stop'
$base = $BaseUrl.TrimEnd('/')

function Invoke-JsonApi {
  param(
    [Parameter(Mandatory)][string]$Method,
    [Parameter(Mandatory)][string]$Path,
    [object]$Body = $null
  )
  $args = @{
    Method = $Method
    Uri = "$base$Path"
    TimeoutSec = 30
    SkipHttpErrorCheck = $true
  }
  if ($null -ne $Body) {
    $args.ContentType = 'application/json'
    $args.Body = ($Body | ConvertTo-Json -Depth 20 -Compress)
  }
  $response = Invoke-WebRequest @args
  $json = $null
  if (-not [string]::IsNullOrWhiteSpace($response.Content)) {
    try { $json = $response.Content | ConvertFrom-Json } catch { $json = $null }
  }
  return [pscustomobject]@{ status = [int]$response.StatusCode; body = $json; raw = $response.Content }
}

function Compare-ManifestVersion {
  param([string]$Actual, [string]$Target)
  if ([string]::IsNullOrWhiteSpace($Actual) -or [string]::IsNullOrWhiteSpace($Target)) { return $false }
  $a = @($Actual -split '\.' | ForEach-Object { [int]$_ })
  $t = @($Target -split '\.' | ForEach-Object { [int]$_ })
  $count = [Math]::Max($a.Count, $t.Count)
  for ($i = 0; $i -lt $count; $i++) {
    $av = if ($i -lt $a.Count) { $a[$i] } else { 0 }
    $tv = if ($i -lt $t.Count) { $t[$i] } else { 0 }
    if ($av -lt $tv) { return $false }
    if ($av -gt $tv) { return $true }
  }
  return $true
}

function Write-FinalJson {
  param([object]$Payload, [int]$ExitCode)
  $Payload | ConvertTo-Json -Depth 30 -Compress | Write-Output
  exit $ExitCode
}

$startedAt = Get-Date
try {
  $request = Invoke-JsonApi -Method POST -Path '/api/browser-extension/runtime-activation' -Body @{ actor = 'official-cli' }
} catch {
  Write-FinalJson -ExitCode 1 -Payload ([pscustomobject]@{
    ok = $false
    stage = 'request'
    error = "canonical activation API unreachable or invalid: $($_.Exception.Message)"
  })
}

if ($request.status -eq 409) {
  Write-FinalJson -ExitCode 2 -Payload ([pscustomobject]@{
    ok = $false
    stage = 'refused_fail_closed'
    http_status = $request.status
    response = $request.body
  })
}
if ($request.status -lt 200 -or $request.status -ge 300 -or $null -eq $request.body) {
  Write-FinalJson -ExitCode 1 -Payload ([pscustomobject]@{
    ok = $false
    stage = 'request'
    http_status = $request.status
    raw = $request.raw
  })
}

$target = $request.body.target
if ($null -eq $target -and $null -ne $request.body.activation) {
  $target = $request.body.activation.activation.target
}
if ($null -eq $target) {
  Write-FinalJson -ExitCode 1 -Payload ([pscustomobject]@{
    ok = $false
    stage = 'target_readback'
    error = 'activation response did not include the deployed runtime target'
    response = $request.body
  })
}

$deadline = $startedAt.AddSeconds([Math]::Max(1, $TimeoutSeconds))
$lastActivation = $null
$lastHealth = $null
$lastWindowHealth = $null
$lastJobs = $null
$lastError = ''
while ((Get-Date) -lt $deadline) {
  try {
    $activation = Invoke-JsonApi -Method GET -Path '/api/browser-extension/runtime-activation'
    $health = Invoke-JsonApi -Method GET -Path '/api/browser-extension/health'
    $windowHealth = Invoke-JsonApi -Method GET -Path '/api/browser-extension/window-health'
    if ($activation.status -eq 200) { $lastActivation = $activation.body }
    if ($health.status -eq 200) { $lastHealth = $health.body }
    if ($windowHealth.status -eq 200) { $lastWindowHealth = $windowHealth.body }

    $workers = @()
    if ($null -ne $lastHealth -and $null -ne $lastHealth.workers) { $workers = @($lastHealth.workers) }
    $chromeWorker = $workers | Where-Object { $_.engine -eq 'chrome' } | Select-Object -First 1
    $buildOk = $null -ne $chromeWorker -and [string]$chromeWorker.build_id -eq [string]$target.build_id
    $manifestOk = $null -ne $chromeWorker -and (Compare-ManifestVersion -Actual ([string]$chromeWorker.manifest_version) -Target ([string]$target.manifest_version))
    $heartbeatOk = $null -ne $lastHealth -and $null -ne $lastHealth.worker -and $lastHealth.worker.heartbeat_fresh -eq $true
    $postingOk = -not $RequirePostingOk -or ($null -ne $lastWindowHealth -and $null -ne $lastWindowHealth.posting -and $lastWindowHealth.posting.status -eq 'ok')
    if ($buildOk -and $manifestOk -and $heartbeatOk -and $postingOk) {
      $jobs = Invoke-JsonApi -Method GET -Path '/api/browser-extension/jobs'
      if ($jobs.status -eq 200) { $lastJobs = $jobs.body }
    }
    $harmedJobs = @()
    if ($null -ne $lastJobs) {
      $jobRows = @()
      if ($null -ne $lastJobs.jobs) { $jobRows += @($lastJobs.jobs) }
      if ($null -ne $lastJobs.terminal) { $jobRows += @($lastJobs.terminal) }
      foreach ($prior in @($request.body.prior_jobs.active_jobs)) {
        $current = $jobRows | Where-Object { [int64]$_.id -eq [int64]$prior.id } | Select-Object -First 1
        if ($null -ne $current -and @('unknown', 'not_submitted') -contains [string]$current.state -and [string]$current.state -ne [string]$prior.state) {
          $harmedJobs += [pscustomobject]@{ id = $prior.id; before = $prior.state; after = $current.state }
        }
      }
    }
    $jobsOk = $null -ne $lastJobs -and $harmedJobs.Count -eq 0

    if ($buildOk -and $manifestOk -and $heartbeatOk -and $postingOk -and $jobsOk) {
      Write-FinalJson -ExitCode 0 -Payload ([pscustomobject]@{
        ok = $true
        elapsed_seconds = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 3)
        target = $target
        request = $request.body
        activation = $lastActivation
        health = $lastHealth
        window_health = $lastWindowHealth
        jobs = $lastJobs
        job_integrity = [pscustomobject]@{ ok = $true; harmed_jobs = @() }
      })
    }
  } catch {
    $lastError = $_.Exception.Message
  }
  Start-Sleep -Milliseconds ([Math]::Max(100, $PollMilliseconds))
}

Write-FinalJson -ExitCode 3 -Payload ([pscustomobject]@{
  ok = $false
  stage = 'verification_timeout'
  elapsed_seconds = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 3)
  target = $target
  request = $request.body
  activation = $lastActivation
  health = $lastHealth
  window_health = $lastWindowHealth
  jobs = $lastJobs
  job_integrity = [pscustomobject]@{ ok = ($null -ne $lastJobs -and $harmedJobs.Count -eq 0); harmed_jobs = $harmedJobs }
  error = $lastError
})
