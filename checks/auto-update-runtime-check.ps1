#!/usr/bin/env pwsh
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$autoScript = Join-Path $repoRoot 'scripts\auto-update-runtime.ps1'
$deployScript = Join-Path $repoRoot 'scripts\deploy-runtime.ps1'
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('ym-auto-update-tests-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $testRoot | Out-Null
$script:HealthProcesses = New-Object System.Collections.Generic.List[System.Diagnostics.Process]
$script:PassCount = 0

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

function Pass([string]$Name) {
  $script:PassCount++
  Write-Host "PASS $Name" -ForegroundColor Green
}

function Invoke-TestGit([string]$Repo, [string[]]$GitArgs) {
  $out = @(& git -C $Repo @GitArgs 2>&1)
  if ($LASTEXITCODE -ne 0) {
    throw "git -C $Repo $($GitArgs -join ' ') failed: $(($out | Select-Object -First 4) -join ' | ')"
  }
  return $out
}

function Write-FakeDeploy([string]$Repo, [string]$Body) {
  $scriptsDir = Join-Path $Repo 'scripts'
  New-Item -ItemType Directory -Force -Path $scriptsDir | Out-Null
  $path = Join-Path $scriptsDir 'deploy-runtime.ps1'
  $header = "[CmdletBinding()]`nparam([string]`$RuntimeRoot,[string]`$HostWorkbenchDir,[switch]`$SyncLiveHost)`n"
  [IO.File]::WriteAllText($path, $header + $Body + "`n", [Text.UTF8Encoding]::new($false))
}

function New-FixtureRepo([string]$Base, [string]$SecondDeployBody) {
  $origin = Join-Path $Base 'origin.git'
  $repo = Join-Path $Base 'repo'
  New-Item -ItemType Directory -Force -Path $Base | Out-Null
  & git init --bare $origin | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git init --bare failed' }
  & git init $repo | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git init failed' }
  Invoke-TestGit $repo @('config', 'user.email', 'auto-update-test@example.invalid') | Out-Null
  Invoke-TestGit $repo @('config', 'user.name', 'auto-update-test') | Out-Null
  Invoke-TestGit $repo @('config', 'commit.gpgsign', 'false') | Out-Null

  $firstBody = @'
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeRoot 'workbench') | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\deploy-marker.txt') -Value 'first' -Encoding ASCII
'@
  Write-FakeDeploy -Repo $repo -Body $firstBody
  Set-Content -LiteralPath (Join-Path $repo 'version.txt') -Value 'v1' -Encoding ASCII
  Invoke-TestGit $repo @('add', '.') | Out-Null
  Invoke-TestGit $repo @('commit', '-m', 'fixture v1') | Out-Null
  Invoke-TestGit $repo @('branch', '-M', 'main') | Out-Null
  Invoke-TestGit $repo @('remote', 'add', 'origin', $origin) | Out-Null
  Invoke-TestGit $repo @('push', '-u', 'origin', 'main') | Out-Null
  $firstSha = ((Invoke-TestGit $repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()

  Write-FakeDeploy -Repo $repo -Body $SecondDeployBody
  Set-Content -LiteralPath (Join-Path $repo 'version.txt') -Value 'v2' -Encoding ASCII
  Invoke-TestGit $repo @('add', '.') | Out-Null
  Invoke-TestGit $repo @('commit', '-m', 'fixture v2') | Out-Null
  Invoke-TestGit $repo @('push', 'origin', 'main') | Out-Null
  $secondSha = ((Invoke-TestGit $repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Invoke-TestGit $repo @('reset', '--hard', $firstSha) | Out-Null

  return [pscustomobject]@{ Repo = $repo; Origin = $origin; FirstSha = $firstSha; SecondSha = $secondSha }
}

function Write-FakeGh([string]$Dir) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $path = Join-Path $Dir 'fake-gh.ps1'
  $body = @'
param([Parameter(ValueFromRemainingArguments=$true)][object[]]$Remaining)
Get-Content -LiteralPath $env:FAKE_GH_JSON -Raw
'@
  [IO.File]::WriteAllText($path, $body, [Text.UTF8Encoding]::new($false))
  return $path
}

function Write-CheckRunsJson([string]$Path, [string]$Status, [string]$Conclusion) {
  $run = [pscustomobject]@{ name = 'fixture-ci'; status = $Status; conclusion = $Conclusion }
  $payload = [pscustomobject]@{ total_count = 1; check_runs = @($run) }
  [IO.File]::WriteAllText($Path, ($payload | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
}

function Invoke-AutoUpdateTest {
  param(
    [string]$Repo,
    [string]$Runtime,
    [string]$HostDir,
    [string]$FakeGh,
    [string]$GhJson,
    [string]$HealthUrl = 'http://127.0.0.1:9/api/workbench-host',
    [switch]$DryRun,
    [switch]$Force
  )
  $oldGhJson = $env:FAKE_GH_JSON
  $env:FAKE_GH_JSON = $GhJson
  try {
    $procArgs = @(
      '-NoProfile', '-NonInteractive', '-File', $autoScript,
      '-RepoRoot', $Repo,
      '-RuntimeRoot', $Runtime,
      '-HostWorkbenchDir', $HostDir,
      '-GhExe', $FakeGh,
      '-GitHubRepo', 'PigeonAI-Yang/yangmao-ops',
      '-HealthUrl', $HealthUrl,
      '-HealthTimeoutSec', '4'
    )
    if ($DryRun) { $procArgs += '-DryRun' }
    if ($Force) { $procArgs += '-Force' }
    $out = @(& pwsh @procArgs 2>&1)
    $code = $LASTEXITCODE
  } finally {
    if ($null -eq $oldGhJson) { Remove-Item Env:FAKE_GH_JSON -ErrorAction SilentlyContinue }
    else { $env:FAKE_GH_JSON = $oldGhJson }
  }
  return [pscustomobject]@{ ExitCode = $code; Output = ($out | ForEach-Object { [string]$_ }) -join "`n" }
}

function Get-FreePort {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Start-HealthServer([string]$Dir) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $port = Get-FreePort
  $serverPath = Join-Path $Dir 'health-server.js'
  $serverSource = @'
const http = require('http');
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ state: 'serving' }));
}).listen(port, '127.0.0.1');
'@
  [IO.File]::WriteAllText($serverPath, $serverSource, [Text.UTF8Encoding]::new($false))
  $proc = Start-Process -FilePath 'node' -ArgumentList "`"$serverPath`" $port" -PassThru -WindowStyle Hidden
  $script:HealthProcesses.Add($proc)
  $url = "http://127.0.0.1:$port/api/workbench-host"
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $r = Invoke-RestMethod -Uri $url -TimeoutSec 1
      if ($r.state -eq 'serving') { $ready = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 100
  }
  Assert-True $ready 'health fixture server did not start'
  return $url
}

function Read-Text([string]$Path) {
  return [IO.File]::ReadAllText($Path).Trim()
}

try {
  $swCase = Join-Path $testRoot 'sw-prune'
  $swRuntime = Join-Path $swCase 'runtime'
  $swExt = Join-Path $swRuntime 'browser-extension'
  New-Item -ItemType Directory -Force -Path $swExt | Out-Null
  foreach ($name in @('background-sw-r20990101000000.js', 'background-sw-r20990102000000.js', 'background-sw-r20990103000000.js')) {
    $p = Join-Path $swExt $name
    Set-Content -LiteralPath $p -Value 'stale' -Encoding ASCII
    (Get-Item -LiteralPath $p).LastWriteTime = [DateTime]::new(2099, 1, 1)
  }
  $swOut = @(& pwsh -NoProfile -NonInteractive -File $deployScript -RuntimeRoot $swRuntime -ExtensionOnly 2>&1)
  Assert-True ($LASTEXITCODE -eq 0) "deploy-runtime ExtensionOnly failed: $(($swOut | Select-Object -Last 4) -join ' | ')"
  $manifest = Get-Content -LiteralPath (Join-Path $swExt 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $activeSw = [string]$manifest.background.service_worker
  Assert-True ($activeSw -match '^background-sw-r\d+\.js$') 'manifest does not reference a filename-stamped service worker'
  Assert-True (Test-Path -LiteralPath (Join-Path $swExt $activeSw) -PathType Leaf) 'active manifest service worker was pruned'
  $remainingSw = @(Get-ChildItem -LiteralPath $swExt -Filter 'background-sw-r*.js' | ForEach-Object { $_.Name })
  Assert-True ($remainingSw.Count -eq 3) "expected active plus two inactive SW files, got $($remainingSw.Count)"
  Assert-True ($remainingSw -contains 'background-sw-r20990102000000.js') 'newest inactive SW file missing'
  Assert-True ($remainingSw -contains 'background-sw-r20990103000000.js') 'second-newest inactive SW file missing'
  Assert-True (-not ($remainingSw -contains 'background-sw-r20990101000000.js')) 'oldest inactive SW file was not pruned'
  Pass 'deploy-runtime keeps manifest-active SW while pruning only older inactive stamps'

  $dryCase = Join-Path $testRoot 'dry-dirty'
  $successBody = @'
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeRoot 'workbench') | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\deploy-marker.txt') -Value 'success' -Encoding ASCII
Write-Output 'deploy child output noise'
'@
  $dryFixture = New-FixtureRepo -Base $dryCase -SecondDeployBody $successBody
  $dryRuntime = Join-Path $dryCase 'runtime'
  $dryHost = Join-Path $dryCase 'host'
  $dryGh = Write-FakeGh (Join-Path $dryCase 'bin')
  $dryGhJson = Join-Path $dryCase 'checks-green.json'
  Write-CheckRunsJson -Path $dryGhJson -Status 'completed' -Conclusion 'success'
  New-Item -ItemType Directory -Force -Path (Join-Path $dryFixture.Repo 'video') | Out-Null
  Set-Content -LiteralPath (Join-Path $dryFixture.Repo 'video\clip.txt') -Value 'untracked video ignored' -Encoding ASCII
  $dryEvidenceDir = Join-Path $dryFixture.Repo 'tools\x-article-publish\production-evidence'
  New-Item -ItemType Directory -Force -Path $dryEvidenceDir | Out-Null
  Set-Content -LiteralPath (Join-Path $dryEvidenceDir 'local-evidence.json') -Value '{}' -Encoding ASCII
  $dryRun = Invoke-AutoUpdateTest -Repo $dryFixture.Repo -Runtime $dryRuntime -HostDir $dryHost -FakeGh $dryGh -GhJson $dryGhJson -DryRun
  Assert-True ($dryRun.ExitCode -eq 0) "dry-run exit $($dryRun.ExitCode): $($dryRun.Output)"
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $dryRuntime 'deployed-sha.txt'))) 'dry-run wrote deployed-sha.txt'
  Assert-True ((Get-Content -LiteralPath (Join-Path $dryRuntime 'auto-update.log') -Raw) -match 'DRYRUN would-deploy') 'dry-run did not log would-deploy'
  $headAfterDry = ((Invoke-TestGit $dryFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterDry -eq $dryFixture.FirstSha) 'dry-run merged the fixture repo'

  Invoke-TestGit $dryFixture.Repo @('checkout', '-b', 'release-like') | Out-Null
  $branchRun = Invoke-AutoUpdateTest -Repo $dryFixture.Repo -Runtime $dryRuntime -HostDir $dryHost -FakeGh $dryGh -GhJson $dryGhJson -DryRun
  Assert-True ($branchRun.ExitCode -eq 2) "non-main branch run exit $($branchRun.ExitCode): $($branchRun.Output)"
  Assert-True ((Get-Content -LiteralPath (Join-Path $dryRuntime 'auto-update.log') -Raw) -match 'ABORT branch-not-main') 'non-main branch did not abort'
  $headAfterBranchGuard = ((Invoke-TestGit $dryFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterBranchGuard -eq $dryFixture.FirstSha) 'non-main branch guard did not merge the fixture repo'
  Invoke-TestGit $dryFixture.Repo @('checkout', 'main') | Out-Null

  Add-Content -LiteralPath (Join-Path $dryFixture.Repo 'version.txt') -Value 'dirty' -Encoding ASCII
  $dirtyRun = Invoke-AutoUpdateTest -Repo $dryFixture.Repo -Runtime $dryRuntime -HostDir $dryHost -FakeGh $dryGh -GhJson $dryGhJson -DryRun
  Assert-True ($dirtyRun.ExitCode -eq 2) "dirty-tree run exit $($dirtyRun.ExitCode): $($dirtyRun.Output)"
  Assert-True ((Get-Content -LiteralPath (Join-Path $dryRuntime 'auto-update.log') -Raw) -match 'ABORT dirty-tree') 'dirty tracked tree did not abort'
  Pass 'auto-update dry-run ignores untracked local artifacts but aborts on tracked dirty entries'

  $ciCase = Join-Path $testRoot 'ci-gate'
  $ciFixture = New-FixtureRepo -Base $ciCase -SecondDeployBody $successBody
  $ciRuntime = Join-Path $ciCase 'runtime'
  $ciHost = Join-Path $ciCase 'host'
  $ciGh = Write-FakeGh (Join-Path $ciCase 'bin')
  $ciGhJson = Join-Path $ciCase 'checks.json'
  Write-CheckRunsJson -Path $ciGhJson -Status 'in_progress' -Conclusion ''
  $pendingRun = Invoke-AutoUpdateTest -Repo $ciFixture.Repo -Runtime $ciRuntime -HostDir $ciHost -FakeGh $ciGh -GhJson $ciGhJson
  Assert-True ($pendingRun.ExitCode -eq 0) "pending CI run exit $($pendingRun.ExitCode): $($pendingRun.Output)"
  Assert-True ((Get-Content -LiteralPath (Join-Path $ciRuntime 'auto-update.log') -Raw) -match 'SKIP ci-pending') 'pending CI did not skip deployment'
  $headAfterPending = ((Invoke-TestGit $ciFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterPending -eq $ciFixture.FirstSha) 'pending CI merged the fixture repo'

  Write-CheckRunsJson -Path $ciGhJson -Status 'completed' -Conclusion 'failure'
  $failedRun = Invoke-AutoUpdateTest -Repo $ciFixture.Repo -Runtime $ciRuntime -HostDir $ciHost -FakeGh $ciGh -GhJson $ciGhJson
  Assert-True ($failedRun.ExitCode -eq 0) "failed CI run exit $($failedRun.ExitCode): $($failedRun.Output)"
  Assert-True ((Get-Content -LiteralPath (Join-Path $ciRuntime 'auto-update.log') -Raw) -match 'SKIP ci-failed') 'failed CI did not skip deployment'
  Pass 'auto-update CI gate skips pending and failed check runs without merging'

  $forceCase = Join-Path $testRoot 'force-success'
  $forceFixture = New-FixtureRepo -Base $forceCase -SecondDeployBody $successBody
  $forceRuntime = Join-Path $forceCase 'runtime'
  $forceHost = Join-Path $forceCase 'host'
  $forceGh = Write-FakeGh (Join-Path $forceCase 'bin')
  $forceGhJson = Join-Path $forceCase 'checks-pending.json'
  Write-CheckRunsJson -Path $forceGhJson -Status 'in_progress' -Conclusion ''
  $forceHealth = Start-HealthServer (Join-Path $forceCase 'health')
  $forceRun = Invoke-AutoUpdateTest -Repo $forceFixture.Repo -Runtime $forceRuntime -HostDir $forceHost -FakeGh $forceGh -GhJson $forceGhJson -HealthUrl $forceHealth -Force
  Assert-True ($forceRun.ExitCode -eq 0) "force run exit $($forceRun.ExitCode): $($forceRun.Output)"
  Assert-True ((Read-Text (Join-Path $forceRuntime 'deployed-sha.txt')) -eq $forceFixture.SecondSha) 'successful force deploy did not write target deployed SHA'
  Assert-True ((Read-Text (Join-Path $forceRuntime 'workbench\deploy-marker.txt')) -eq 'success') 'fake deploy marker missing after successful force deploy'
  $headAfterForce = ((Invoke-TestGit $forceFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterForce -eq $forceFixture.SecondSha) 'successful force deploy did not fast-forward fixture repo'
  Pass 'auto-update -Force overrides pending CI and deploys green-path fixture'

  $rollbackCase = Join-Path $testRoot 'rollback'
  $failureBody = @'
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\yangmao-ops.exe') -Value 'broken-runtime' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\broken.txt') -Value 'broken' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $HostWorkbenchDir 'yangmao-ops.exe') -Value 'broken-live' -Encoding ASCII
New-Item -ItemType Directory -Force -Path (Join-Path $HostWorkbenchDir 'watchdog') | Out-Null
Set-Content -LiteralPath (Join-Path $HostWorkbenchDir 'watchdog\workbench-chrome.ps1') -Value 'broken-watchdog' -Encoding ASCII
throw 'simulated deploy failure'
'@
  $rbFixture = New-FixtureRepo -Base $rollbackCase -SecondDeployBody $failureBody
  $rbRuntime = Join-Path $rollbackCase 'runtime'
  $rbHost = Join-Path $rollbackCase 'host'
  $rbWb = Join-Path $rbRuntime 'workbench'
  $rbAssets = Join-Path $rbWb 'assets'
  $rbExt = Join-Path $rbRuntime 'browser-extension'
  $rbWd = Join-Path $rbRuntime 'watchdog'
  New-Item -ItemType Directory -Force -Path $rbAssets, $rbExt, $rbWd, $rbHost | Out-Null
  Set-Content -LiteralPath (Join-Path $rbWb 'yangmao-ops.exe') -Value 'old-runtime-exe' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $rbAssets 'index.html') -Value 'old-asset' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $rbExt 'old.txt') -Value 'old-extension' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $rbWd 'workbench-chrome.ps1') -Value 'old-watchdog' -Encoding ASCII
  [IO.File]::WriteAllText((Join-Path $rbRuntime 'deployed-sha.txt'), $rbFixture.FirstSha + "`n", [Text.UTF8Encoding]::new($false))
  Set-Content -LiteralPath (Join-Path $rbHost 'yangmao-ops.exe') -Value 'old-runtime-exe' -Encoding ASCII
  New-Item -ItemType Directory -Force -Path (Join-Path $rbHost 'assets') | Out-Null
  Set-Content -LiteralPath (Join-Path $rbHost 'assets\index.html') -Value 'old-asset' -Encoding ASCII
  New-Item -ItemType Directory -Force -Path (Join-Path $rbHost 'watchdog') | Out-Null
  Set-Content -LiteralPath (Join-Path $rbHost 'watchdog\workbench-chrome.ps1') -Value 'old-watchdog' -Encoding ASCII
  $rbGh = Write-FakeGh (Join-Path $rollbackCase 'bin')
  $rbGhJson = Join-Path $rollbackCase 'checks-green.json'
  Write-CheckRunsJson -Path $rbGhJson -Status 'completed' -Conclusion 'success'
  $rbHealth = Start-HealthServer (Join-Path $rollbackCase 'health')
  $rbRun = Invoke-AutoUpdateTest -Repo $rbFixture.Repo -Runtime $rbRuntime -HostDir $rbHost -FakeGh $rbGh -GhJson $rbGhJson -HealthUrl $rbHealth
  Assert-True ($rbRun.ExitCode -eq 1) "rollback run exit $($rbRun.ExitCode): $($rbRun.Output)"
  Assert-True ((Read-Text (Join-Path $rbWb 'yangmao-ops.exe')) -eq 'old-runtime-exe') 'rollback did not restore runtime exe'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $rbWb 'broken.txt'))) 'rollback left broken runtime artifact behind'
  Assert-True ((Read-Text (Join-Path $rbHost 'yangmao-ops.exe')) -eq 'old-runtime-exe') 'rollback did not restore live host exe'
  Assert-True ((Read-Text (Join-Path $rbHost 'assets\index.html')) -eq 'old-asset') 'rollback did not restore live host assets'
  Assert-True ((Read-Text (Join-Path $rbHost 'watchdog\workbench-chrome.ps1')) -eq 'old-watchdog') 'rollback did not restore live host watchdog scripts'
  Assert-True ((Read-Text (Join-Path $rbRuntime 'deployed-sha.txt')) -eq $rbFixture.FirstSha) 'rollback did not restore previous deployed SHA'
  Assert-True ((Get-Content -LiteralPath (Join-Path $rbRuntime 'auto-update.log') -Raw) -match 'ROLLBACK rollback-complete') 'rollback completion was not logged'
  Pass 'auto-update rolls back runtime snapshot and live host after deploy failure'

  Write-Host "PASS auto-update-runtime-check: $script:PassCount deterministic suites" -ForegroundColor Green
} finally {
  foreach ($proc in $script:HealthProcesses) {
    if ($proc -and -not $proc.HasExited) {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
  }
  if (Test-Path -LiteralPath $testRoot) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
