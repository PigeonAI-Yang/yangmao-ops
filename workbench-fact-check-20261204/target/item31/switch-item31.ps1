$ErrorActionPreference = 'Stop'
$repo = 'J:\PigeonYang\yangmao-ops'
$runtime = Join-Path $repo 'state\runtime\workbench'
$exe = Join-Path $runtime 'yangmao-ops.exe'
$assets = Join-Path $runtime 'assets'
$index = Join-Path $assets 'index.html'
$config = Join-Path $runtime 'host.config.json'
$hostScript = Join-Path $repo 'scripts\workbench-host.ps1'
$pause = Join-Path $runtime 'host\paused'
$task = 'Yangmao-Workbench-Host'
$origin = 'http://127.0.0.1:8774'
$oldExe = '1ae18694700738de22ddcddad192dca0ff40cccb97e34fd0ac72df972a8948d5'
$newExe = '09893f2a5f5f028fbe9ef478d5d5ae9b1ebfa374c87488a4d0eab2b307e174d0'
$oldEntry = '144c6dd3b21551476cebe1a25092948c5800d05518d840f10f135b914549a47c'
$newEntry = '296f573401f773f8fdc370eddd9e021bae9c4c8cf4951911ff2d0f90908a518d'
$priorAssets = [ordered]@{
  'assets/index-47d159219fc4fee7.js' = '47d159219fc4fee702cf524131e98dca52979087da3a92ce1c797672e4ba9855'
  'assets/index-1c95f50fbb553341.css' = '1c95f50fbb553341f598367c3cf055092c5599572f8aa08302cb473d01703be1'
  'assets/brand-CzEYE2JS.svg' = 'cb897c15496298dd44c1b298f2b10428441f4e69b5753348f35da3d62cb2aa2a'
}
$freshJs = 'assets/index-ec4ea217a21744da.js'
$freshSha = 'ec4ea217a21744dac97edaf248538a6b7d91e00f51d295b1bba3f5904efa1a27'
$candidate = Join-Path $PSScriptRoot 'candidate'
$binary = Join-Path $PSScriptRoot 'backend\target\release\yangmao-ops.exe'
$nonce = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmssZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
$backup = Join-Path $PSScriptRoot "rollback-$nonce"
$maintenance = $false
$exeChanged = $false
$entryChanged = $false
$pausedAt = $null

function Sha([string]$file) {
  $entry = Get-Item -LiteralPath $file
  if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unsafe file $file" }
  (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
}
function Eq([string]$want,[string]$got,[string]$label) {
  if ($want -notmatch '^[0-9a-f]{64}$' -or $got -ne $want) { throw "$label SHA-256 mismatch: $got != $want" }
}
function FileEq([string]$file,[string]$want) { Eq $want (Sha $file) $file }
function HttpEq([string]$path,[string]$want) {
  $resp = Invoke-WebRequest -Uri "$origin/$path" -NoProxy -MaximumRedirection 0 -TimeoutSec 8
  $got = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($resp.RawContentStream.ToArray())).ToLowerInvariant()
  Eq $want $got "GET /$path"
  Write-Host "GET /$path $($resp.StatusCode) $got"
}
function HostStatus {
  Invoke-RestMethod -Uri "$origin/api/workbench-host" -NoProxy -MaximumRedirection 0 -TimeoutSec 5
}
function Assert-Serving($status) {
  if (!$status.managed -or $status.state -ne 'serving' -or (Test-Path -LiteralPath $pause)) { throw 'Managed service is not serving' }
  $listen = @(Get-NetTCPConnection -LocalPort 8774 -State Listen)
  if ($listen.Count -ne 1 -or $listen[0].LocalAddress -ne '127.0.0.1' -or
      $listen[0].OwningProcess -ne $status.service_pid -or (Get-Process -Id $status.service_pid).Path -ine $exe) {
    throw 'Unexpected managed listener'
  }
}
function Wait-Serving {
  $until = [DateTimeOffset]::UtcNow.AddSeconds(32)
  while ([DateTimeOffset]::UtcNow -lt $until) {
    try { $status = HostStatus } catch {
      if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -in @(401,403,429)) { throw }
      Start-Sleep -Milliseconds 350
      continue
    }
    if ($status.managed -and $status.state -eq 'serving') {
      Assert-Serving $status
      return $status
    }
    Start-Sleep -Milliseconds 350
  }
  throw 'Managed host did not start serving'
}
function Wait-Drained {
  $until = [DateTimeOffset]::UtcNow.AddSeconds(35)
  while ([DateTimeOffset]::UtcNow -lt $until) {
    if ((Get-ScheduledTask -TaskName $task).State -ne 'Running' -and
         !(Get-NetTCPConnection -LocalPort 8774 -State Listen -ErrorAction SilentlyContinue)) { return }
    Start-Sleep -Milliseconds 300
  }
  throw 'Managed host did not drain; no forced shutdown'
}
function Assert-Idle {
  $data = python -B -X utf8 (Join-Path $repo 'target\growth-home-abandon-105-20261203\window.py')
  if ($LASTEXITCODE) { throw "Stopped on business activity or inability to verify idle: $data" }
  $result = $data | ConvertFrom-Json
  if (!$result.active -or @($result.active.PSObject.Properties | Where-Object Value -ne 0).Count) { throw "Work in progress: $data" }
  Write-Host "Idle verified: $data"
}
function Replace-Exact([string]$from,[string]$to,[string]$wantFrom,[string]$wantTo) {
  FileEq $from $wantFrom
  FileEq $to $wantTo
  $pending = "$to.item31-$nonce.pending"
  [IO.File]::Copy($from,$pending,$false)
  FileEq $pending $wantFrom
  $visited = "$to.item31-$nonce-$($wantTo.Substring(0,8)).previous"
  [IO.File]::Replace($pending,$to,$visited)
}
function Rollback {
  if (!(Test-Path -LiteralPath $pause)) {
    & $hostScript -Action Pause -Config $config
  }
  Wait-Drained
  if ($exeChanged) { Replace-Exact (Join-Path $backup 'yangmao-ops.exe') $exe $oldExe $newExe }
  if ($entryChanged) { Replace-Exact (Join-Path $backup 'index.html') $index $oldEntry $newEntry }
  FileEq $exe $oldExe
  FileEq $index $oldEntry
  & $hostScript -Action Resume -Config $config
  $restored = Wait-Serving
  HttpEq '' $oldEntry
  foreach ($path in $priorAssets.Keys) { HttpEq $path $priorAssets[$path] }
  Write-Host "Rollback verified, serving PID $($restored.service_pid)"
}

foreach ($dir in @($runtime,$assets,(Join-Path $assets 'assets'))) {
  $entry = Get-Item -LiteralPath $dir
  if (!$entry.PSIsContainer -or $entry.FullName -ine $dir -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected production directory $dir"
  }
}
$configSha = Sha $config
$previous = HostStatus
Assert-Serving $previous
FileEq $exe $oldExe
FileEq $index $oldEntry
HttpEq '' $oldEntry
FileEq $binary $newExe
FileEq (Join-Path $candidate 'index.html') $newEntry
FileEq (Join-Path $candidate $freshJs) $freshSha
foreach ($path in $priorAssets.Keys) {
  FileEq (Join-Path $assets $path) $priorAssets[$path]
  HttpEq $path $priorAssets[$path]
}
Assert-Idle
New-Item -ItemType Directory -Path (Join-Path $backup 'assets') | Out-Null
[IO.File]::Copy($exe,(Join-Path $backup 'yangmao-ops.exe'),$false)
[IO.File]::Copy($index,(Join-Path $backup 'index.html'),$false)
FileEq (Join-Path $backup 'yangmao-ops.exe') $oldExe
FileEq (Join-Path $backup 'index.html') $oldEntry
foreach ($path in $priorAssets.Keys) {
  [IO.File]::Copy((Join-Path $assets $path),(Join-Path $backup $path),$false)
  FileEq (Join-Path $backup $path) $priorAssets[$path]
}
Write-Host "Rollback backup $backup"
$destJs = Join-Path $assets $freshJs
if (!(Test-Path -LiteralPath $destJs)) {
  $assetPending = "$destJs.$nonce.pending"
  [IO.File]::Copy((Join-Path $candidate $freshJs),$assetPending,$false)
  FileEq $assetPending $freshSha
  [IO.File]::Move($assetPending,$destJs)
}
FileEq $destJs $freshSha
HttpEq $freshJs $freshSha
$now = HostStatus
Assert-Serving $now
if ($now.service_pid -ne $previous.service_pid) { throw 'Managed service changed during preflight' }
FileEq $exe $oldExe
FileEq $index $oldEntry
FileEq $config $configSha
HttpEq '' $oldEntry
Assert-Idle

try {
  $pausedAt = [DateTimeOffset]::Now
  $maintenance = $true
  & $hostScript -Action Pause -Config $config
  Wait-Drained
  Assert-Idle
  FileEq $index $oldEntry
  FileEq $config $configSha
  Replace-Exact $binary $exe $newExe $oldExe
  $exeChanged = $true
  Replace-Exact (Join-Path $candidate 'index.html') $index $newEntry $oldEntry
  $entryChanged = $true
  & $hostScript -Action Resume -Config $config
  $current = Wait-Serving
  $resumedAt = [DateTimeOffset]::Now
  if ($current.service_pid -eq $previous.service_pid) { throw 'Host PID did not change' }
  FileEq $exe $newExe
  FileEq $index $newEntry
  FileEq $config $configSha
  HttpEq '' $newEntry
  HttpEq $freshJs $freshSha
  foreach ($path in $priorAssets.Keys) { HttpEq $path $priorAssets[$path] }
  $workflow = Invoke-RestMethod -Uri "$origin/api/days/2026-12-01/drafts/P-20261201-33/x/workflow" -NoProxy -TimeoutSec 8
  if ($workflow.day -ne '2026-12-01' -or $workflow.fact -ne 'P-20261201-33' -or !$workflow.versions) {
    throw 'Original draft workflow readback did not match'
  }
  python -B -X utf8 (Join-Path $PSScriptRoot 'live-readonly.py')
  if ($LASTEXITCODE) { throw 'Read-only browser smoke failed' }
  Assert-Serving (HostStatus)
  $record = [ordered]@{
    pause_local = $pausedAt.ToString('o'); serving_local = $resumedAt.ToString('o')
    verified_local = [DateTimeOffset]::Now.ToString('o'); started_at = $current.started_at
    before_pid = $previous.service_pid; service_pid = $current.service_pid; managed = $current.managed; state = $current.state
    old_exe = $oldExe; exe_sha256 = $newExe; old_entry = $oldEntry; entry_sha256 = $newEntry
    new_js = $freshSha; backup_dir = $backup; config_sha256 = $configSha; validation = 'GET only'
  }
  $record | ConvertTo-Json | Tee-Object -FilePath (Join-Path $PSScriptRoot "cutover-$nonce.json")
} catch {
  $failure = $_
  Write-Host "Cutover stopped: $failure"
  if ($maintenance) { Rollback }
  throw $failure
}
