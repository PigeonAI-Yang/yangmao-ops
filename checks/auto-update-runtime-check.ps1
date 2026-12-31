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
. (Join-Path $repoRoot 'scripts\runtime-deploy-lock.ps1')
. (Join-Path $repoRoot 'scripts\runtime-post-deploy.ps1')

$script:MockApiNodeSource = @'
const http = require('http');
const fs = require('fs');
const port = Number(process.argv[2]);
const version = process.argv[3] || 'unknown';
const targetPath = process.argv[4] || '';
const apiMode = process.argv[5] || 'healthy';
const logPath = process.argv[6] || '';
function readTarget() {
  if (!targetPath) return null;
  try { return JSON.parse(fs.readFileSync(targetPath, 'utf8')); } catch (e) { return null; }
}
function logLine(line) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, line + '\n'); } catch (e) {}
}
const server = http.createServer((req, res) => {
  const url = String(req.url || '').split('?')[0];
  logLine((req.method || '') + ' ' + url);
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (apiMode === 'preflight-drop' &&
      (url === '/api/browser-extension/runtime-activation/preflight' || url === '/api/browser-extension/jobs')) {
    req.socket.destroy();
    return;
  }
  if (url === '/api/workbench-host') {
    return send(200, { managed: true, state: 'serving', service_pid: process.pid, version: version });
  }
  if (url === '/api/browser-extension/runtime-activation/preflight') {
    if (req.method === 'POST') {
      if (apiMode === 'preflight-blocked') {
        return send(200, {
          preflight: true,
          clear: false,
          now: new Date().toISOString(),
          blockers: {
            preparing: [{ id: 1, purpose: 'publish', state: 'preparing' }],
            unknown_submission_risk: [],
            queued_deadline_within_activation_window: [],
            desktop_open_requests: [],
            desktop_shot_requests: [],
            worker_telemetry_busy: [],
            interruptible_read_only: { x_list_active_captures: [], worker_telemetry_busy: [] },
            windows: { activation_gate_seconds: 120 }
          }
        });
      }
      return send(200, {
        preflight: true,
        clear: true,
        now: new Date().toISOString(),
        blockers: {
          preparing: [], unknown_submission_risk: [], queued_deadline_within_activation_window: [],
          desktop_open_requests: [], desktop_shot_requests: [], worker_telemetry_busy: [],
          interruptible_read_only: { x_list_active_captures: [], worker_telemetry_busy: [] },
          windows: { activation_gate_seconds: 120 }
        }
      });
    }
    return send(405, { error: 'method not allowed' });
  }
  if (url === '/api/browser-extension/runtime-activation') {
    const target = readTarget();
    if (req.method === 'POST') {
      if (apiMode === 'refused') {
        return send(409, {
          accepted: false,
          error: 'fail-closed: active or risky extension jobs present',
          blockers: {
            preparing: [{ id: 1, kind: 'publish' }],
            unknown_submission_risk: [],
            queued_deadline_within_activation_window: [],
            desktop_open_requests: [],
            desktop_shot_requests: [],
            worker_telemetry_busy: [],
            windows: { activation_gate_seconds: 120 }
          },
          prior_worker: null,
          prior_jobs: { active_jobs: [] },
          target: target
        });
      }
      return send(202, {
        accepted: true,
        request_id: 'fixture-request',
        activation: { state: 'pending', target: target },
        prior_worker: null,
        prior_jobs: { active_jobs: [] },
        target: target
      });
    }
    return send(200, {
      readonly: true,
      target: target,
      status: { state: 'completed', outcome: 'completed_on_target', target_match: true }
    });
  }
  if (url === '/api/browser-extension/health') {
    const target = readTarget() || {};
    const manifest = String(target.manifest_version || '');
    const workerManifest = apiMode === 'manifest-mismatch' ? '999.0.0' : manifest;
    const now = new Date().toISOString();
    return send(200, {
      readonly: true,
      state: 'healthy',
      worker: {
        state: 'healthy',
        heartbeat_fresh: true,
        latest_build_id: target.build_id,
        latest_manifest_version: workerManifest,
        selection_basis: 'latest_chrome_worker'
      },
      workers: [{
        engine: 'chrome',
        build_id: target.build_id,
        manifest_version: workerManifest,
        booted_at: now,
        last_seen_at: now
      }]
    });
  }
  if (url === '/api/browser-extension/window-health') {
    return send(200, { posting: { status: 'ok' }, heartbeat_age_min: 0, queued: 0, inflight: 0 });
  }
  if (url === '/api/browser-extension/jobs') {
    return send(200, { jobs: [], terminal: [] });
  }
  return send(404, { error: 'not found' });
});
server.listen(port, '127.0.0.1');
'@

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

function Test-RequestLogLine([string]$LogText, [string]$Line) {
  return (@($LogText -split "`r?`n" | Where-Object { $_ -eq $Line }).Count -gt 0)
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
  $header = @'
[CmdletBinding()]
param([string]$RuntimeRoot,[string]$HostWorkbenchDir,[switch]$SyncLiveHost,[switch]$SkipActivate,[switch]$SkipDeployedSha,[switch]$RuntimeLockHeldByCaller)
New-Item -ItemType Directory -Force -Path $RuntimeRoot | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'fake-deploy-args.txt') -Value (($PSBoundParameters.Keys | Sort-Object) -join ',') -Encoding ASCII
'@
  [IO.File]::WriteAllText($path, $header + "`n" + $Body + "`n", [Text.UTF8Encoding]::new($false))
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
  Set-Content -LiteralPath (Join-Path $repo 'package.json') -Value '{"name":"auto-update-fixture","private":true}' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $repo 'package-lock.json') -Value '{"name":"auto-update-fixture","lockfileVersion":3,"packages":{}}' -Encoding ASCII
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

function Write-FakeNpm([string]$Dir, [string]$LogPath, [switch]$Fail) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $path = Join-Path $Dir 'npm.cmd'
  $logWin = $LogPath -replace '/', '\'
  $installLines = if ($Fail) { 'exit /b 1' } else {
    @'
mkdir "%CD%\node_modules\.bin" 2>nul
mkdir "%CD%\node_modules\vite" 2>nul
echo @rem fake vite>"%CD%\node_modules\.bin\vite.cmd"
echo {"name":"vite"}>"%CD%\node_modules\vite\package.json"
exit /b 0
'@
  }
  $body = @"
@echo off
echo npm %* >>"$logWin"
if /I "%~1"=="ci" (
$installLines
)
exit /b 0
"@
  [IO.File]::WriteAllText($path, $body, [Text.Encoding]::ASCII)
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
    [string]$PathPrefix = '',
    [switch]$DryRun,
    [switch]$Force,
    [int]$ActivationHealthTimeoutSec = 0
  )
  if (-not $PathPrefix) {
    $PathPrefix = Join-Path $testRoot 'default-fake-npm'
    if (-not (Test-Path -LiteralPath (Join-Path $PathPrefix 'npm.cmd') -PathType Leaf)) {
      Write-FakeNpm -Dir $PathPrefix -LogPath (Join-Path $testRoot 'default-npm-called.log') | Out-Null
    }
  }
  $oldGhJson = $env:FAKE_GH_JSON
  $oldPath = $env:PATH
  $env:FAKE_GH_JSON = $GhJson
  if ($PathPrefix) { $env:PATH = $PathPrefix + [IO.Path]::PathSeparator + $env:PATH }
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
    if ($ActivationHealthTimeoutSec -gt 0) { $procArgs += @('-ActivationHealthTimeoutSec', [string]$ActivationHealthTimeoutSec) }
    $out = @(& pwsh @procArgs 2>&1)
    $code = $LASTEXITCODE
  } finally {
    if ($null -eq $oldGhJson) { Remove-Item Env:FAKE_GH_JSON -ErrorAction SilentlyContinue }
    else { $env:FAKE_GH_JSON = $oldGhJson }
    $env:PATH = $oldPath
  }
  return [pscustomobject]@{ ExitCode = $code; Output = ($out | ForEach-Object { [string]$_ }) -join "`n" }
}

function Get-FreePort {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Start-HealthServer([string]$Dir, [string]$TargetPath = '', [string]$Mode = 'healthy', [string]$LogPath = '') {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $port = Get-FreePort
  $serverPath = Join-Path $Dir 'health-server.js'
  [IO.File]::WriteAllText($serverPath, $script:MockApiNodeSource, [Text.UTF8Encoding]::new($false))
  $argLine = "`"$serverPath`" $port mock `"$TargetPath`" $Mode `"$LogPath`""
  $proc = Start-Process -FilePath 'node' -ArgumentList $argLine -PassThru -WindowStyle Hidden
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

function Compare-VersionText([string]$Left, [string]$Right) {
  $l = @($Left -split '\.' | ForEach-Object { [int]$_ })
  $r = @($Right -split '\.' | ForEach-Object { [int]$_ })
  $count = [Math]::Max($l.Count, $r.Count)
  for ($i = 0; $i -lt $count; $i++) {
    $lv = if ($i -lt $l.Count) { $l[$i] } else { 0 }
    $rv = if ($i -lt $r.Count) { $r[$i] } else { 0 }
    if ($lv -lt $rv) { return -1 }
    if ($lv -gt $rv) { return 1 }
  }
  return 0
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
  $seededSw = @('background-sw-r20990101000000.js', 'background-sw-r20990102000000.js', 'background-sw-r20990103000000.js')
  $activeSws = New-Object System.Collections.Generic.List[string]
  $deployedVersions = New-Object System.Collections.Generic.List[string]
  $sourceVersion = [string]((Get-Content -LiteralPath (Join-Path $repoRoot 'browser-extension\manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
  foreach ($iteration in @(1, 2)) {
    $swOut = @(& pwsh -NoProfile -NonInteractive -File $deployScript -RuntimeRoot $swRuntime -ExtensionOnly 2>&1)
    Assert-True ($LASTEXITCODE -eq 0) "deploy-runtime ExtensionOnly failed: $(($swOut | Select-Object -Last 4) -join ' | ')"
    $manifest = Get-Content -LiteralPath (Join-Path $swExt 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $activeSw = [string]$manifest.background.service_worker
    Assert-True ($activeSw -match '^background-sw-r\d+\.js$') 'manifest does not reference a filename-stamped service worker'
    Assert-True (Test-Path -LiteralPath (Join-Path $swExt $activeSw) -PathType Leaf) 'active manifest service worker is missing'
    $activeSws.Add($activeSw)
    $deployedVersions.Add([string]$manifest.version)
    if ($iteration -eq 1) {
      # Simulate a runtime rollback/reinstall losing the deployed manifest while the
      # Chrome profile still remembers its registration version. The deploy high-water
      # mark must prevent reuse even though the visible manifest fell back to source.
      $manifest.version = $sourceVersion
      [IO.File]::WriteAllText((Join-Path $swExt 'manifest.json'), ($manifest | ConvertTo-Json -Depth 20) + "`n", [Text.UTF8Encoding]::new($false))
      Start-Sleep -Milliseconds 1100
    }
  }
  Assert-True ($activeSws[0] -ne $activeSws[1]) 'test requires two distinct deployment stamps'
  $remainingSw = @(Get-ChildItem -LiteralPath $swExt -Filter 'background-sw-r*.js' | ForEach-Object { $_.Name })
  Assert-True ($remainingSw.Count -eq 5) "expected three preexisting plus two deployed SW files, got $($remainingSw.Count): $($remainingSw -join ',')"
  foreach ($name in $seededSw + @($activeSws)) {
    Assert-True ($remainingSw -contains $name) "SW file $name was pruned even though Chrome registration state is unreadable"
  }
  Pass 'deploy-runtime preserves every filename-stamped SW when Chrome registration state is unreadable'
  Assert-True ($deployedVersions.Count -eq 2) 'test did not capture both deployed runtime versions'
  Assert-True ($deployedVersions[0] -ne $sourceVersion) "first deployed version must rotate away from source version $sourceVersion"
  Assert-True ($deployedVersions[1] -ne $deployedVersions[0]) "deployed versions must rotate every deployment: $($deployedVersions -join ',')"
  Assert-True ((Compare-VersionText $deployedVersions[1] $deployedVersions[0]) -gt 0) "second deployed version must be monotonically newer even after simulated runtime rollback: $($deployedVersions -join ' -> ')"
  $versionState = Get-Content -LiteralPath (Join-Path $swRuntime 'extension-version-state.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  Assert-True ([string]$versionState.version -eq $deployedVersions[1]) 'deploy version high-water mark does not match the latest runtime manifest version'
  $sourceVersionAfter = [string]((Get-Content -LiteralPath (Join-Path $repoRoot 'browser-extension\manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
  Assert-True ($sourceVersionAfter -eq $sourceVersion) 'deploy-runtime must rotate only the runtime manifest and leave the source manifest version unchanged'
  $activationTargetPath = Join-Path $swRuntime 'extension-runtime-target.json'
  Assert-True (Test-Path -LiteralPath $activationTargetPath -PathType Leaf) 'deploy-runtime did not write extension-runtime-target.json'
  $activationTarget = Get-Content -LiteralPath $activationTargetPath -Raw -Encoding UTF8 | ConvertFrom-Json
  Assert-True ([string]$activationTarget.service_worker -eq $activeSws[1]) 'activation target does not name the active stamped service worker'
  Assert-True ([string]$activationTarget.manifest_version -eq $deployedVersions[1]) 'activation target manifest version does not match the deployed runtime manifest'
  $activeSwText = [IO.File]::ReadAllText((Join-Path $swExt $activeSws[1]))
  $buildMatch = [regex]::Match($activeSwText, 'const BUILD_ID = "([^"]+)";')
  Assert-True $buildMatch.Success 'active service worker has no BUILD_ID for activation target verification'
  Assert-True ([string]$activationTarget.build_id -eq [string]$buildMatch.Groups[1].Value) 'activation target build_id does not match the active service worker BUILD_ID'
  Pass 'deploy-runtime rotates runtime extension version monotonically so Chrome re-registers the service worker on browser load'
  Pass 'deploy-runtime writes a machine-verifiable extension activation target snapshot'

  $activationCli = Join-Path $repoRoot 'scripts/activate-extension-runtime.ps1'
  Assert-True (Test-Path -LiteralPath $activationCli -PathType Leaf) 'canonical activation CLI is missing'
  $parseErrors = $null
  [void][System.Management.Automation.PSParser]::Tokenize((Get-Content -LiteralPath $activationCli -Raw -Encoding UTF8), [ref]$parseErrors)
  Assert-True ($parseErrors.Count -eq 0) "canonical activation CLI has PowerShell parse errors: $(($parseErrors | Select-Object -First 1).Message)"
  Assert-True ((Get-Content -LiteralPath $activationCli -Raw -Encoding UTF8).Contains('/api/browser-extension/runtime-activation')) 'canonical activation CLI does not use the canonical runtime activation API'
  Pass 'canonical activation CLI parses and uses the runtime activation API'

  $dryCase = Join-Path $testRoot 'dry-dirty'
  $successBody = @'
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeRoot 'workbench') | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\deploy-marker.txt') -Value 'success' -Encoding ASCII
$fixtureTarget = [pscustomobject]@{ build_id = 'fixture-build'; manifest_version = '0.9.1'; service_worker = 'background-sw-r20990101000000.js'; generated_at = '2026-12-29T00:00:00Z'; runtime_extension_dir = (Join-Path $RuntimeRoot 'browser-extension') }
[IO.File]::WriteAllText((Join-Path $RuntimeRoot 'extension-runtime-target.json'), ($fixtureTarget | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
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

  $preflightCase = Join-Path $testRoot 'preflight-blocked'
  $preflightFixture = New-FixtureRepo -Base $preflightCase -SecondDeployBody $successBody
  $preflightRuntime = Join-Path $preflightCase 'runtime'
  $preflightHost = Join-Path $preflightCase 'host'
  $preflightGh = Write-FakeGh (Join-Path $preflightCase 'bin')
  $preflightGhJson = Join-Path $preflightCase 'checks-green.json'
  Write-CheckRunsJson -Path $preflightGhJson -Status 'completed' -Conclusion 'success'
  $preflightHealth = Start-HealthServer (Join-Path $preflightCase 'health') -TargetPath (Join-Path $preflightRuntime 'extension-runtime-target.json') -Mode 'preflight-blocked'
  $preflightRun = Invoke-AutoUpdateTest -Repo $preflightFixture.Repo -Runtime $preflightRuntime -HostDir $preflightHost -FakeGh $preflightGh -GhJson $preflightGhJson -HealthUrl $preflightHealth -Force
  Assert-True ($preflightRun.ExitCode -eq 0) "preflight-blocked run exit $($preflightRun.ExitCode): $($preflightRun.Output)"
  Assert-True ($preflightRun.Output -match 'activation-preflight-blocked') "preflight-blocked run did not skip explicitly: $($preflightRun.Output)"
  Assert-True ($preflightRun.Output -match 'preparing=1') "preflight-blocked skip did not include blocker detail: $($preflightRun.Output)"
  $headAfterPreflight = ((Invoke-TestGit $preflightFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterPreflight -eq $preflightFixture.FirstSha) 'preflight-blocked run merged the fixture repo'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $preflightRuntime 'workbench\deploy-marker.txt'))) 'preflight-blocked run deployed despite in-flight publish blocker'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $preflightRuntime 'pending-activation.json'))) 'preflight-blocked run created pending activation state without deploying'
  Pass 'auto-update defers before merge/deploy when canonical activation preflight reports in-flight publish work'

  $forceCase = Join-Path $testRoot 'force-success'
  $forceFixture = New-FixtureRepo -Base $forceCase -SecondDeployBody $successBody
  $forceRuntime = Join-Path $forceCase 'runtime'
  $forceHost = Join-Path $forceCase 'host'
  $forceGh = Write-FakeGh (Join-Path $forceCase 'bin')
  $forceGhJson = Join-Path $forceCase 'checks-pending.json'
  Write-CheckRunsJson -Path $forceGhJson -Status 'in_progress' -Conclusion ''
  $forceLog = Join-Path $forceCase 'requests.log'
  $forceHealth = Start-HealthServer (Join-Path $forceCase 'health') -TargetPath (Join-Path $forceRuntime 'extension-runtime-target.json') -Mode 'healthy' -LogPath $forceLog
  $forceRun = Invoke-AutoUpdateTest -Repo $forceFixture.Repo -Runtime $forceRuntime -HostDir $forceHost -FakeGh $forceGh -GhJson $forceGhJson -HealthUrl $forceHealth -Force
  Assert-True ($forceRun.ExitCode -eq 0) "force run exit $($forceRun.ExitCode): $($forceRun.Output)"
  Assert-True ((Read-Text (Join-Path $forceRuntime 'deployed-sha.txt')) -eq $forceFixture.SecondSha) 'successful force deploy did not write target deployed SHA'
  Assert-True ((Read-Text (Join-Path $forceRuntime 'workbench\deploy-marker.txt')) -eq 'success') 'fake deploy marker missing after successful force deploy'
  $headAfterForce = ((Invoke-TestGit $forceFixture.Repo @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()
  Assert-True ($headAfterForce -eq $forceFixture.SecondSha) 'successful force deploy did not fast-forward fixture repo'
  $forceDeployArgs = (Read-Text (Join-Path $forceRuntime 'fake-deploy-args.txt')) -split ','
  foreach ($requiredArg in @('SyncLiveHost', 'SkipActivate', 'SkipDeployedSha', 'RuntimeLockHeldByCaller')) {
    Assert-True ($forceDeployArgs -contains $requiredArg) "auto-update did not pass -$requiredArg to deploy-runtime.ps1 (got: $($forceDeployArgs -join ','))"
  }
  $forceLogText = [IO.File]::ReadAllText((Join-Path $forceRuntime 'auto-update.log'))
  Assert-True ($forceLogText -match 'OK deployed sha=') 'successful auto-update did not log OK deployed'
  Assert-True ($forceLogText -match 'activation=verified') 'successful auto-update OK log does not record activation=verified'
  $forceRequests = Read-Text $forceLog
  Assert-True (Test-RequestLogLine $forceRequests 'POST /api/browser-extension/runtime-activation') 'auto-update did not call the canonical runtime activation API'
  Assert-True ($forceRequests -match 'GET /api/browser-extension/health') 'auto-update did not verify /api/browser-extension/health after activation'
  Pass 'auto-update -Force overrides pending CI and deploys green-path fixture'

  function New-DependencyFixture([string]$CaseDir) {
    $fixture = New-FixtureRepo -Base $CaseDir -SecondDeployBody $successBody
    $runtime = Join-Path $CaseDir 'runtime'
    $hostDir = Join-Path $CaseDir 'host'
    New-Item -ItemType Directory -Force -Path $hostDir | Out-Null
    Set-Content -LiteralPath (Join-Path $hostDir 'yangmao-ops.exe') -Value 'old-live' -Encoding ASCII
    $bin = Join-Path $CaseDir 'bin'
    $gh = Write-FakeGh $bin
    $ghJson = Join-Path $CaseDir 'checks-green.json'
    Write-CheckRunsJson -Path $ghJson -Status 'completed' -Conclusion 'success'
    $npmLog = Join-Path $CaseDir 'npm-invocations.log'
    $healthUrl = Start-HealthServer (Join-Path $CaseDir 'health') -TargetPath (Join-Path $runtime 'extension-runtime-target.json')
    return [pscustomobject]@{ Fixture = $fixture; Runtime = $runtime; Host = $hostDir; Bin = $bin; Gh = $gh; GhJson = $ghJson; NpmLog = $npmLog; HealthUrl = $healthUrl }
  }

  $depMissingCase = Join-Path $testRoot 'deps-missing-self-heal'
  $depMissing = New-DependencyFixture $depMissingCase
  Write-FakeNpm -Dir $depMissing.Bin -LogPath $depMissing.NpmLog | Out-Null
  $depMissingRun = Invoke-AutoUpdateTest -Repo $depMissing.Fixture.Repo -Runtime $depMissing.Runtime -HostDir $depMissing.Host -FakeGh $depMissing.Gh -GhJson $depMissing.GhJson -PathPrefix $depMissing.Bin -HealthUrl $depMissing.HealthUrl -Force
  Assert-True ($depMissingRun.ExitCode -eq 0) "missing dependency self-heal run exit $($depMissingRun.ExitCode): $($depMissingRun.Output)"
  Assert-True (Test-Path -LiteralPath $depMissing.NpmLog -PathType Leaf) 'missing node_modules did not invoke npm ci before deploy'
  Assert-True ((Read-Text $depMissing.NpmLog) -match '^npm ci') "dependency self-heal did not run npm ci first: $(Read-Text $depMissing.NpmLog)"
  Assert-True (Test-Path -LiteralPath (Join-Path $depMissing.Fixture.Repo 'node_modules\vite\package.json') -PathType Leaf) 'npm ci self-heal did not produce the vite package before deploy'
  Assert-True ((Read-Text (Join-Path $depMissing.Runtime 'workbench\deploy-marker.txt')) -eq 'success') 'dependency self-heal did not continue into a successful deploy'
  Pass 'auto-update self-heals missing frontend dependencies with npm ci before deploy-runtime can touch the live host'

  $depFailCase = Join-Path $testRoot 'deps-install-fails-before-live-host'
  $depFail = New-DependencyFixture $depFailCase
  Write-FakeNpm -Dir $depFail.Bin -LogPath $depFail.NpmLog -Fail | Out-Null
  $depFailRun = Invoke-AutoUpdateTest -Repo $depFail.Fixture.Repo -Runtime $depFail.Runtime -HostDir $depFail.Host -FakeGh $depFail.Gh -GhJson $depFail.GhJson -PathPrefix $depFail.Bin -HealthUrl $depFail.HealthUrl -Force
  Assert-True ($depFailRun.ExitCode -ne 0) 'npm ci failure unexpectedly continued deployment'
  Assert-True (Test-Path -LiteralPath $depFail.NpmLog -PathType Leaf) 'npm failure fixture never invoked npm ci'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $depFail.Runtime 'workbench\deploy-marker.txt'))) 'npm ci failure still ran deploy-runtime'
  Assert-True ((Read-Text (Join-Path $depFail.Host 'yangmao-ops.exe')) -eq 'old-live') 'npm ci failure changed the live host exe'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $depFail.Host 'host\paused'))) 'npm ci failure left the live host paused'
  Assert-True ($depFailRun.Output -match 'frontend-dependencies') "npm ci failure did not produce an explicit frontend-dependencies error: $($depFailRun.Output)"
  Pass 'auto-update fails explicitly before live-host maintenance when npm ci cannot repair frontend dependencies'

  $depJunctionCase = Join-Path $testRoot 'deps-junction-refused-before-live-host'
  $depJunction = New-DependencyFixture $depJunctionCase
  Write-FakeNpm -Dir $depJunction.Bin -LogPath $depJunction.NpmLog | Out-Null
  $junctionTarget = Join-Path $depJunctionCase 'shared-node-modules-target'
  New-Item -ItemType Directory -Force -Path $junctionTarget | Out-Null
  Set-Content -LiteralPath (Join-Path $junctionTarget 'keep.txt') -Value 'shared-target' -Encoding ASCII
  $junctionLink = Join-Path $depJunction.Fixture.Repo 'node_modules'
  & cmd.exe /c "mklink /J `"$junctionLink`" `"$junctionTarget`" >nul"
  if ($LASTEXITCODE -ne 0) { throw 'test junction creation failed' }
  $depJunctionRun = Invoke-AutoUpdateTest -Repo $depJunction.Fixture.Repo -Runtime $depJunction.Runtime -HostDir $depJunction.Host -FakeGh $depJunction.Gh -GhJson $depJunction.GhJson -PathPrefix $depJunction.Bin -HealthUrl $depJunction.HealthUrl -Force
  Assert-True ($depJunctionRun.ExitCode -ne 0) 'junctioned node_modules unexpectedly continued deployment'
  Assert-True ($depJunctionRun.Output -match 'junction/symlink') "junctioned node_modules did not fail explicitly: $($depJunctionRun.Output)"
  Assert-True (-not (Test-Path -LiteralPath $depJunction.NpmLog)) 'junctioned node_modules invoked npm ci instead of refusing deployment'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $depJunction.Runtime 'workbench\deploy-marker.txt'))) 'junctioned node_modules still ran deploy-runtime'
  Assert-True ((Read-Text (Join-Path $junctionTarget 'keep.txt')) -eq 'shared-target') 'junction target was modified during refusal'
  Assert-True ((Read-Text (Join-Path $depJunction.Host 'yangmao-ops.exe')) -eq 'old-live') 'junctioned node_modules changed the live host exe'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $depJunction.Host 'host\paused'))) 'junctioned node_modules left the live host paused'
  Pass 'auto-update refuses junctioned node_modules explicitly before npm or live-host mutation'

  $depPresentCase = Join-Path $testRoot 'deps-present-no-reinstall'
  $depPresent = New-DependencyFixture $depPresentCase
  Write-FakeNpm -Dir $depPresent.Bin -LogPath $depPresent.NpmLog | Out-Null
  $presentBin = Join-Path $depPresent.Fixture.Repo 'node_modules\.bin'
  $presentVite = Join-Path $depPresent.Fixture.Repo 'node_modules\vite'
  New-Item -ItemType Directory -Force -Path $presentBin, $presentVite | Out-Null
  Set-Content -LiteralPath (Join-Path $presentBin 'vite.cmd') -Value '@rem existing vite' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $presentVite 'package.json') -Value '{"name":"vite"}' -Encoding ASCII
  $depPresentRun = Invoke-AutoUpdateTest -Repo $depPresent.Fixture.Repo -Runtime $depPresent.Runtime -HostDir $depPresent.Host -FakeGh $depPresent.Gh -GhJson $depPresent.GhJson -PathPrefix $depPresent.Bin -HealthUrl $depPresent.HealthUrl -Force
  Assert-True ($depPresentRun.ExitCode -eq 0) "present dependency run exit $($depPresentRun.ExitCode): $($depPresentRun.Output)"
  Assert-True (-not (Test-Path -LiteralPath $depPresent.NpmLog)) 'healthy node_modules was reinstalled unnecessarily'
  Pass 'auto-update reuses a healthy vite installation instead of running npm ci on every deploy'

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

  # Live swap race & recovery regression tests (Issue #218)
  function Start-MockHostSupervisor {
    param([string]$CaseDir, [string]$HostWbDir, [int]$Port, [string]$Mode, [string]$TargetPath = '', [string]$ApiMode = 'healthy', [string]$LogPath = '')
    $supScript = Join-Path $CaseDir 'mock-supervisor.ps1'
    $httpScript = Join-Path $CaseDir 'mock-http.js'
    $httpSource = $script:MockApiNodeSource
    [IO.File]::WriteAllText($httpScript, $httpSource, [Text.UTF8Encoding]::new($false))

    $supSource = @'
param([string]$HostWbDir, [int]$Port, [string]$Mode, [string]$HttpScript, [string]$TargetPath = '', [string]$ApiMode = 'healthy', [string]$LogPath = '')
$ErrorActionPreference = 'Stop'
$liveExe = Join-Path $HostWbDir 'yangmao-ops.exe'
$hostDir = Join-Path $HostWbDir 'host'
$paused = Join-Path $hostDir 'paused'
$stopFlag = Join-Path $hostDir 'mock-stop'
$lockStream = $null
$httpProc = $null

function Stop-Http {
  if ($script:httpProc -and -not $script:httpProc.HasExited) {
    Stop-Process -Id $script:httpProc.Id -Force -ErrorAction SilentlyContinue
    try { $script:httpProc.WaitForExit(2000) | Out-Null } catch {}
  }
  $script:httpProc = $null
}

function Release-Lock {
  if ($script:lockStream) {
    $script:lockStream.Dispose()
    $script:lockStream = $null
  }
}

try {
  while (-not (Test-Path -LiteralPath $stopFlag)) {
    if (Test-Path -LiteralPath $paused) {
      if ($httpProc) {
        Stop-Http
        if ($Mode -eq 'delayed-release') {
          Start-Sleep -Milliseconds 900
          Release-Lock
        } elseif ($Mode -ne 'stubborn-lock') {
          Release-Lock
        }
      } elseif ($Mode -ne 'stubborn-lock') {
        Release-Lock
      }
      Start-Sleep -Milliseconds 100
      continue
    }

    if (-not $httpProc -and (Test-Path -LiteralPath $liveExe -PathType Leaf)) {
      $content = ''
      try { $content = [IO.File]::ReadAllText($liveExe).Trim() } catch { $content = '' }
      if ($Mode -eq 'bad-new-exe' -and $content -eq 'bad-new-exe') {
        Start-Sleep -Milliseconds 100
        continue
      }
      if (-not $lockStream) {
        try {
          $lockStream = [IO.File]::Open($liveExe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        } catch {
          Start-Sleep -Milliseconds 100
          continue
        }
      }
      $httpProc = Start-Process -FilePath 'node' -ArgumentList "`"$HttpScript`" $Port `"$content`" `"$TargetPath`" $ApiMode `"$LogPath`"" -PassThru -WindowStyle Hidden
    }
    Start-Sleep -Milliseconds 100
  }
} finally {
  Stop-Http
  Release-Lock
}
'@
    [IO.File]::WriteAllText($supScript, $supSource, [Text.UTF8Encoding]::new($false))
    $supArgLine = "-NoProfile -NonInteractive -File `"$supScript`" -HostWbDir `"$HostWbDir`" -Port $Port -Mode $Mode -HttpScript `"$httpScript`" -TargetPath `"$TargetPath`" -ApiMode $ApiMode -LogPath `"$LogPath`""
    $proc = Start-Process -FilePath 'pwsh' -ArgumentList $supArgLine -PassThru -WindowStyle Hidden
    $script:HealthProcesses.Add($proc)
    $url = "http://127.0.0.1:$Port/api/workbench-host"
    $ready = $false
    for ($i = 0; $i -lt 50; $i++) {
      try {
        $r = Invoke-RestMethod -Uri $url -TimeoutSec 1
        if ($r.state -eq 'serving') { $ready = $true; break }
      } catch {}
      Start-Sleep -Milliseconds 150
    }
    Assert-True $ready "mock host supervisor ($Mode) did not reach serving on $url"
    return [pscustomobject]@{ Process = $proc; Url = $url; StopFlag = (Join-Path $HostWbDir 'host\mock-stop') }
  }

  function New-AutoRollbackLockFixture {
    param([string]$CaseDir, [string]$Mode, [string]$LiveContent = 'old-runtime-exe')
    $failureBody = @'
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeRoot 'workbench') | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\yangmao-ops.exe') -Value 'broken-runtime' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $RuntimeRoot 'workbench\broken.txt') -Value 'broken' -Encoding ASCII
throw 'simulated deploy failure before live swap'
'@
    $fixture = New-FixtureRepo -Base $CaseDir -SecondDeployBody $failureBody
    $runtime = Join-Path $CaseDir 'runtime'
    $hostWb = Join-Path $CaseDir 'host-wb'
    $wb = Join-Path $runtime 'workbench'
    $assets = Join-Path $wb 'assets'
    $ext = Join-Path $runtime 'browser-extension'
    $wd = Join-Path $runtime 'watchdog'
    New-Item -ItemType Directory -Force -Path $assets, $ext, $wd, (Join-Path $hostWb 'host') | Out-Null
    Set-Content -LiteralPath (Join-Path $wb 'yangmao-ops.exe') -Value 'old-runtime-exe' -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $assets 'index.html') -Value 'old-asset' -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $ext 'old.txt') -Value 'old-extension' -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $wd 'workbench-chrome.ps1') -Value 'old-watchdog' -Encoding ASCII
    [IO.File]::WriteAllText((Join-Path $runtime 'deployed-sha.txt'), $fixture.FirstSha + "`n", [Text.UTF8Encoding]::new($false))
    Set-Content -LiteralPath (Join-Path $hostWb 'yangmao-ops.exe') -Value $LiveContent -Encoding ASCII
    New-Item -ItemType Directory -Force -Path (Join-Path $hostWb 'assets'), (Join-Path $hostWb 'watchdog') | Out-Null
    Set-Content -LiteralPath (Join-Path $hostWb 'assets\index.html') -Value 'old-asset' -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $hostWb 'watchdog\workbench-chrome.ps1') -Value 'old-watchdog' -Encoding ASCII
    $gh = Write-FakeGh (Join-Path $CaseDir 'bin')
    $ghJson = Join-Path $CaseDir 'checks-green.json'
    Write-CheckRunsJson -Path $ghJson -Status 'completed' -Conclusion 'success'
    $port = Get-FreePort
    $sup = Start-MockHostSupervisor -CaseDir $CaseDir -HostWbDir $hostWb -Port $port -Mode $Mode
    return [pscustomobject]@{ Fixture = $fixture; Runtime = $runtime; Host = $hostWb; Gh = $gh; GhJson = $ghJson; Sup = $sup }
  }

  function Invoke-AutoRollbackLockCase {
    param([string]$Name, [string]$Mode, [string]$LiveContent = 'old-runtime-exe')
    $caseDir = Join-Path $testRoot $Name
    $case = New-AutoRollbackLockFixture -CaseDir $caseDir -Mode $Mode -LiveContent $LiveContent
    try {
      $run = Invoke-AutoUpdateTest -Repo $case.Fixture.Repo -Runtime $case.Runtime -HostDir $case.Host -FakeGh $case.Gh -GhJson $case.GhJson -HealthUrl $case.Sup.Url -Force
      Assert-True ($run.ExitCode -eq 1) "auto-update rollback lock case $Name exit $($run.ExitCode): $($run.Output)"
      Assert-True (-not (Test-Path -LiteralPath (Join-Path $case.Host 'host\paused'))) "auto-update rollback $Mode left host/paused behind"
      Assert-True ((Read-Text (Join-Path $case.Host 'yangmao-ops.exe')) -eq 'old-runtime-exe') "auto-update rollback $Mode did not preserve or restore the old live exe"
      $res = Invoke-RestMethod -Uri $case.Sup.Url -TimeoutSec 3
      Assert-True ($res.state -eq 'serving' -and $res.version -eq 'old-runtime-exe') "auto-update rollback $Mode did not restore old-version serving: $($res | ConvertTo-Json -Compress)"
    } finally {
      Set-Content -LiteralPath $case.Sup.StopFlag -Value 'stop' -Encoding ASCII
    }
  }

  Invoke-AutoRollbackLockCase -Name 'auto-rollback-delayed-lock' -Mode 'delayed-release' -LiveContent 'drifted-live-exe'
  Pass 'auto-update rollback waits through a brief live-exe lock, restores the old binary, clears paused, and resumes serving'

  Invoke-AutoRollbackLockCase -Name 'auto-rollback-stubborn-lock' -Mode 'stubborn-lock'
  Pass 'auto-update rollback never strands host/paused even when the old exe copy remains locked; intact old version resumes serving'

  # Suite A: live exe still locked briefly after port closes -> deploy waits/retries and succeeds
  $swapOkCase = Join-Path $testRoot 'swap-delayed-lock'
  $swapOkRt = Join-Path $swapOkCase 'runtime'
  $swapOkHost = Join-Path $swapOkCase 'host-wb'
  $swapOkHostCtrl = Join-Path $swapOkHost 'host'
  New-Item -ItemType Directory -Force -Path $swapOkRt, $swapOkHostCtrl | Out-Null
  Set-Content -LiteralPath (Join-Path $swapOkHost 'yangmao-ops.exe') -Value 'v1-old' -Encoding ASCII
  $newExeOk = Join-Path $swapOkCase 'new-v2.exe'
  Set-Content -LiteralPath $newExeOk -Value 'v2-new' -Encoding ASCII
  $swapOkPort = Get-FreePort
  $supOk = Start-MockHostSupervisor -CaseDir $swapOkCase -HostWbDir $swapOkHost -Port $swapOkPort -Mode 'delayed-release'
  $outOk = @(& pwsh -NoProfile -NonInteractive -File $deployScript `
    -RuntimeRoot $swapOkRt -HostWorkbenchDir $swapOkHost -HealthUrl $supOk.Url `
    -ExeSourceOverride $newExeOk -LiveSwapOnly -SyncLiveHost -DrainTimeoutSec 6 -HealthTimeoutSec 8 -CopyRetryAttempts 12 2>&1)
  $codeOk = $LASTEXITCODE
  Assert-True ($codeOk -eq 0) "delayed-lock swap failed ($codeOk): $(($outOk | Select-Object -Last 6) -join ' | ')"
  Assert-True ((Read-Text (Join-Path $swapOkHost 'yangmao-ops.exe')) -eq 'v2-new') 'delayed-lock swap did not replace live exe'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $swapOkHostCtrl 'paused'))) 'delayed-lock swap left host/paused behind'
  $resOk = Invoke-RestMethod -Uri $supOk.Url -TimeoutSec 3
  Assert-True ($resOk.state -eq 'serving' -and $resOk.version -eq 'v2-new') "delayed-lock swap did not serve new version: $($resOk | ConvertTo-Json -Compress)"
  Set-Content -LiteralPath $supOk.StopFlag -Value 'stop' -Encoding ASCII
  Pass 'deploy-runtime -SyncLiveHost waits through post-port exe lock and swaps cleanly'

  # Suite B: live exe stubbornly locked -> swap fails cleanly, removes paused, original resumes serving
  $swapLockCase = Join-Path $testRoot 'swap-stubborn-lock'
  $swapLockRt = Join-Path $swapLockCase 'runtime'
  $swapLockHost = Join-Path $swapLockCase 'host-wb'
  $swapLockHostCtrl = Join-Path $swapLockHost 'host'
  New-Item -ItemType Directory -Force -Path $swapLockRt, $swapLockHostCtrl | Out-Null
  Set-Content -LiteralPath (Join-Path $swapLockHost 'yangmao-ops.exe') -Value 'v1-original' -Encoding ASCII
  $newExeLock = Join-Path $swapLockCase 'new-blocked.exe'
  Set-Content -LiteralPath $newExeLock -Value 'v2-blocked' -Encoding ASCII
  $swapLockPort = Get-FreePort
  $supLock = Start-MockHostSupervisor -CaseDir $swapLockCase -HostWbDir $swapLockHost -Port $swapLockPort -Mode 'stubborn-lock'
  $outLock = @(& pwsh -NoProfile -NonInteractive -File $deployScript `
    -RuntimeRoot $swapLockRt -HostWorkbenchDir $swapLockHost -HealthUrl $supLock.Url `
    -ExeSourceOverride $newExeLock -LiveSwapOnly -SyncLiveHost -DrainTimeoutSec 3 -HealthTimeoutSec 8 -CopyRetryAttempts 3 2>&1)
  $codeLock = $LASTEXITCODE
  Assert-True ($codeLock -ne 0) 'stubborn-lock swap unexpectedly succeeded'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $swapLockHostCtrl 'paused'))) 'stubborn-lock failure left host/paused behind'
  Assert-True ((Read-Text (Join-Path $swapLockHost 'yangmao-ops.exe')) -eq 'v1-original') 'stubborn-lock failure corrupted original exe'
  $resLock = Invoke-RestMethod -Uri $supLock.Url -TimeoutSec 3
  Assert-True ($resLock.state -eq 'serving' -and $resLock.version -eq 'v1-original') "stubborn-lock recovery did not restore serving: $($resLock | ConvertTo-Json -Compress)"
  Set-Content -LiteralPath $supLock.StopFlag -Value 'stop' -Encoding ASCII
  Pass 'deploy-runtime -SyncLiveHost clears paused and restores original serving on locked-exe copy failure'

  # Suite C: new exe fails to reach serving -> automatic rollback restores previous exe and serving
  $swapBadCase = Join-Path $testRoot 'swap-bad-new-exe'
  $swapBadRt = Join-Path $swapBadCase 'runtime'
  $swapBadHost = Join-Path $swapBadCase 'host-wb'
  $swapBadHostCtrl = Join-Path $swapBadHost 'host'
  New-Item -ItemType Directory -Force -Path $swapBadRt, $swapBadHostCtrl | Out-Null
  Set-Content -LiteralPath (Join-Path $swapBadHost 'yangmao-ops.exe') -Value 'good-old-exe' -Encoding ASCII
  $newExeBad = Join-Path $swapBadCase 'bad-new.exe'
  Set-Content -LiteralPath $newExeBad -Value 'bad-new-exe' -Encoding ASCII
  $swapBadPort = Get-FreePort
  $supBad = Start-MockHostSupervisor -CaseDir $swapBadCase -HostWbDir $swapBadHost -Port $swapBadPort -Mode 'bad-new-exe'
  $outBad = @(& pwsh -NoProfile -NonInteractive -File $deployScript `
    -RuntimeRoot $swapBadRt -HostWorkbenchDir $swapBadHost -HealthUrl $supBad.Url `
    -ExeSourceOverride $newExeBad -LiveSwapOnly -SyncLiveHost -DrainTimeoutSec 4 -HealthTimeoutSec 4 -CopyRetryAttempts 6 2>&1)
  $codeBad = $LASTEXITCODE
  Assert-True ($codeBad -ne 0) 'bad-new-exe swap unexpectedly succeeded'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $swapBadHostCtrl 'paused'))) 'bad-new-exe rollback left host/paused behind'
  Assert-True ((Read-Text (Join-Path $swapBadHost 'yangmao-ops.exe')) -eq 'good-old-exe') 'bad-new-exe failure did not roll back live exe'
  $resBad = Invoke-RestMethod -Uri $supBad.Url -TimeoutSec 3
  Assert-True ($resBad.state -eq 'serving' -and $resBad.version -eq 'good-old-exe') "bad-new-exe rollback did not restore serving: $($resBad | ConvertTo-Json -Compress)"
  Set-Content -LiteralPath $supBad.StopFlag -Value 'stop' -Encoding ASCII
  Pass 'deploy-runtime -SyncLiveHost rolls back to previous exe and restores serving when new binary fails health'

  # Shared runtime deploy lock + post-deploy activation/verification wiring
  $lockHelperPath = Join-Path $repoRoot 'scripts\runtime-deploy-lock.ps1'
  Assert-True (Test-Path -LiteralPath $lockHelperPath -PathType Leaf) 'shared runtime deploy lock helper is missing'
  $deploySrc = Get-Content -LiteralPath $deployScript -Raw -Encoding UTF8
  $autoSrc = Get-Content -LiteralPath $autoScript -Raw -Encoding UTF8
  Assert-True ($deploySrc.Contains('runtime-deploy-lock.ps1')) 'deploy-runtime.ps1 does not dot-source the shared runtime deploy lock helper'
  Assert-True ($autoSrc.Contains('runtime-deploy-lock.ps1')) 'auto-update-runtime.ps1 does not dot-source the shared runtime deploy lock helper'
  Assert-True ($deploySrc.Contains('runtime-post-deploy.ps1')) 'deploy-runtime.ps1 does not dot-source the shared post-deploy helper'
  Assert-True ($autoSrc.Contains('runtime-post-deploy.ps1')) 'auto-update-runtime.ps1 does not dot-source the shared post-deploy helper'
  Assert-True ((Get-RuntimeDeployLockPath -RuntimeRoot (Join-Path $testRoot 'lock-path-probe')) -eq (Join-Path (Join-Path $testRoot 'lock-path-probe') 'auto-update.lock')) 'shared runtime deploy lock path drifted from auto-update.lock'
  $badShaThrew = $false
  try { [void](Write-DeployedSha -RuntimeRoot (Join-Path $testRoot 'bad-sha') -Sha 'ABCDEF') } catch { $badShaThrew = $true }
  Assert-True $badShaThrew 'Write-DeployedSha accepted a non-40-hex SHA'
  Pass 'shared runtime deploy lock path equals auto-update.lock and deployed-sha rejects invalid SHA'

  $lockCase = Join-Path $testRoot 'deploy-lock'
  $lockRt = Join-Path $lockCase 'runtime'
  New-Item -ItemType Directory -Force -Path $lockRt | Out-Null
  $lockPath = Get-RuntimeDeployLockPath -RuntimeRoot $lockRt
  $held = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  try {
    $timeoutOut = @(& pwsh -NoProfile -NonInteractive -File $deployScript -RuntimeRoot $lockRt -ExtensionOnly -DeployLockTimeoutSec 1 2>&1 | ForEach-Object { [string]$_ })
    $timeoutCode = $LASTEXITCODE
    Assert-True ($timeoutCode -ne 0) 'deploy-runtime -ExtensionOnly succeeded while the shared runtime lock was held'
    Assert-True (($timeoutOut -join "`n") -match 'Timed out after 1s waiting for runtime deploy lock') "deploy-runtime lock timeout did not report the explicit timeout error: $($timeoutOut -join ' | ')"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $lockRt 'browser-extension\manifest.json'))) 'deploy-runtime mutated the runtime while the lock was held'

    $lockAuRuntime = Join-Path $lockCase 'auto-update-runtime'
    New-Item -ItemType Directory -Force -Path $lockAuRuntime | Out-Null
    $lockHeldPath = Get-RuntimeDeployLockPath -RuntimeRoot $lockAuRuntime
    $lockHeldStream = [IO.File]::Open($lockHeldPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
      $lockSkip = Invoke-AutoUpdateTest -Repo $dryFixture.Repo -Runtime $lockAuRuntime -HostDir (Join-Path $lockCase 'host') -FakeGh $dryGh -GhJson $dryGhJson
    } finally {
      $lockHeldStream.Dispose()
    }
    Assert-True ($lockSkip.ExitCode -eq 0) "auto-update while lock held exit $($lockSkip.ExitCode): $($lockSkip.Output)"
    Assert-True ((Get-Content -LiteralPath (Join-Path $lockAuRuntime 'auto-update.log') -Raw) -match 'SKIP lock-held') 'auto-update did not SKIP when the shared runtime lock was held'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $lockAuRuntime 'deployed-sha.txt'))) 'auto-update wrote deployed-sha while lock held'
  } finally {
    $held.Dispose()
  }
  $afterReleaseOut = @(& pwsh -NoProfile -NonInteractive -File $deployScript -RuntimeRoot $lockRt -ExtensionOnly -DeployLockTimeoutSec 5 2>&1 | ForEach-Object { [string]$_ })
  Assert-True ($LASTEXITCODE -eq 0) "deploy-runtime -ExtensionOnly failed after lock release: $(($afterReleaseOut | Select-Object -Last 3) -join ' | ')"

  $waitCase = Join-Path $testRoot 'deploy-lock-wait'
  $waitRt = Join-Path $waitCase 'runtime'
  New-Item -ItemType Directory -Force -Path $waitRt | Out-Null
  $readyFile = Join-Path $waitCase 'holder-ready.txt'
  $holderScript = Join-Path $waitCase 'lock-holder.ps1'
  $holderSource = @'
param([string]$RepoRoot, [string]$RuntimeRoot, [string]$ReadyFile)
. (Join-Path $RepoRoot 'scripts\runtime-deploy-lock.ps1')
$lock = Enter-RuntimeDeployLock -RuntimeRoot $RuntimeRoot -TimeoutSeconds 5 -Owner 'test-holder'
if (-not $lock.Acquired) { exit 3 }
Set-Content -LiteralPath $ReadyFile -Value 'ready' -Encoding ASCII
Start-Sleep -Milliseconds 2500
Exit-RuntimeDeployLock -Lock $lock
'@
  [IO.File]::WriteAllText($holderScript, $holderSource, [Text.UTF8Encoding]::new($false))
  $holderProc = Start-Process -FilePath 'pwsh' -ArgumentList "-NoProfile -NonInteractive -File `"$holderScript`" -RepoRoot `"$repoRoot`" -RuntimeRoot `"$waitRt`" -ReadyFile `"$readyFile`"" -PassThru -WindowStyle Hidden
  $script:HealthProcesses.Add($holderProc)
  $holderReady = $false
  for ($i = 0; $i -lt 60; $i++) {
    if (Test-Path -LiteralPath $readyFile) { $holderReady = $true; break }
    Start-Sleep -Milliseconds 100
  }
  Assert-True $holderReady 'lock holder fixture did not acquire the shared lock'
  $waitStart = Get-Date
  $waitOut = @(& pwsh -NoProfile -NonInteractive -File $deployScript -RuntimeRoot $waitRt -ExtensionOnly -DeployLockTimeoutSec 20 2>&1 | ForEach-Object { [string]$_ })
  $waitCode = $LASTEXITCODE
  $waitElapsed = ((Get-Date) - $waitStart).TotalMilliseconds
  Assert-True ($waitCode -eq 0) "deploy-runtime did not wait for lock release (exit $waitCode): $(($waitOut | Select-Object -Last 3) -join ' | ')"
  Assert-True ($waitElapsed -ge 800) "deploy-runtime did not actually wait for the lock holder (elapsed=$([int]$waitElapsed)ms)"
  try {
    $lockProbe = [IO.File]::Open((Get-RuntimeDeployLockPath -RuntimeRoot $waitRt), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $lockProbe.Dispose()
  } catch {
    Assert-True $false 'deploy-runtime did not release the runtime deploy lock after waiting'
  }
  Pass 'deploy-runtime waits for the shared lock and times out explicitly when it stays held'

  $helperCase = Join-Path $testRoot 'activation-helper'
  $helperRt = Join-Path $helperCase 'runtime'
  New-Item -ItemType Directory -Force -Path $helperRt | Out-Null
  $helperTargetPath = Join-Path $helperRt 'extension-runtime-target.json'
  $helperTarget = [pscustomobject]@{ build_id = 'helper-build'; manifest_version = '0.3.999'; service_worker = 'background-sw-r20990101000000.js'; generated_at = '2026-12-29T00:00:00Z'; runtime_extension_dir = (Join-Path $helperRt 'browser-extension') }
  [IO.File]::WriteAllText($helperTargetPath, ($helperTarget | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
  $helperHealthyBase = ([uri](Start-HealthServer (Join-Path $helperCase 'healthy') -TargetPath $helperTargetPath -Mode 'healthy')).GetLeftPart([UriPartial]::Authority)

  $helperActivationScript = Join-Path $repoRoot 'scripts\activate-extension-runtime.ps1'
  $helperHealthy = Invoke-RuntimeActivationAndVerify -RuntimeRoot $helperRt -BaseUrl $helperHealthyBase -ActivationScript $helperActivationScript -TimeoutSeconds 20 -HealthTimeoutSeconds 3
  Assert-True $helperHealthy.Ok "healthy activation helper failed: $($helperHealthy | ConvertTo-Json -Compress)"
  Assert-True ($helperHealthy.Stage -eq 'verified') "healthy activation helper stage=$($helperHealthy.Stage)"
  Assert-True ($helperHealthy.WorkerManifest -ceq '0.3.999' -and $helperHealthy.TargetManifest -ceq '0.3.999') 'healthy activation helper manifest fields mismatch'

  $helperRefusedBase = ([uri](Start-HealthServer (Join-Path $helperCase 'refused') -TargetPath $helperTargetPath -Mode 'refused')).GetLeftPart([UriPartial]::Authority)
  $helperRefused = Invoke-RuntimeActivationAndVerify -RuntimeRoot $helperRt -BaseUrl $helperRefusedBase -ActivationScript $helperActivationScript -TimeoutSeconds 20 -HealthTimeoutSeconds 3
  Assert-True (-not $helperRefused.Ok) 'refused activation helper unexpectedly succeeded'
  Assert-True ($helperRefused.Stage -eq 'activation_refused') "refused activation helper stage=$($helperRefused.Stage)"
  Assert-True ($helperRefused.ActivationExitCode -eq 2) "refused activation helper exit=$($helperRefused.ActivationExitCode)"
  Assert-True ($helperRefused.Detail -match 'fail-closed' -and $helperRefused.Detail -match 'preparing=1') "refused activation helper detail missing blockers: $($helperRefused.Detail)"

  $helperMismatchBase = ([uri](Start-HealthServer (Join-Path $helperCase 'mismatch') -TargetPath $helperTargetPath -Mode 'manifest-mismatch')).GetLeftPart([UriPartial]::Authority)
  $helperMismatch = Invoke-RuntimeActivationAndVerify -RuntimeRoot $helperRt -BaseUrl $helperMismatchBase -ActivationScript $helperActivationScript -TimeoutSeconds 20 -HealthTimeoutSeconds 1
  Assert-True (-not $helperMismatch.Ok) 'manifest-mismatch activation helper unexpectedly succeeded'
  Assert-True ($helperMismatch.Stage -eq 'health_manifest_mismatch') "manifest-mismatch helper stage=$($helperMismatch.Stage)"
  Assert-True ($helperMismatch.ActivationExitCode -eq 0) "manifest-mismatch helper expected CLI exit 0, got $($helperMismatch.ActivationExitCode)"
  Assert-True ($helperMismatch.WorkerManifest -eq '999.0.0') "manifest-mismatch helper worker manifest=$($helperMismatch.WorkerManifest)"
  Pass 'activation helper passes exact target match and fails closed on refused or manifest mismatch'

  foreach ($failureMode in @(
      @{ Mode = 'refused'; Stage = 'activation_refused' },
      @{ Mode = 'manifest-mismatch'; Stage = 'health_manifest_mismatch' }
    )) {
    $failCase = Join-Path $testRoot ("activation-fail-" + $failureMode.Mode)
    $failFixture = New-FixtureRepo -Base $failCase -SecondDeployBody $successBody
    $failRuntime = Join-Path $failCase 'runtime'
    $failHost = Join-Path $failCase 'host'
    $failGh = Write-FakeGh (Join-Path $failCase 'bin')
    $failGhJson = Join-Path $failCase 'checks-green.json'
    Write-CheckRunsJson -Path $failGhJson -Status 'completed' -Conclusion 'success'
    $failLog = Join-Path $failCase 'requests.log'
    $failHealth = Start-HealthServer (Join-Path $failCase 'health') -TargetPath (Join-Path $failRuntime 'extension-runtime-target.json') -Mode $failureMode.Mode -LogPath $failLog
    $failRun = Invoke-AutoUpdateTest -Repo $failFixture.Repo -Runtime $failRuntime -HostDir $failHost -FakeGh $failGh -GhJson $failGhJson -HealthUrl $failHealth -Force -ActivationHealthTimeoutSec 1
    Assert-True ($failRun.ExitCode -ne 0) "auto-update activation failure ($($failureMode.Mode)) unexpectedly exited 0"
    Assert-True ($failRun.Output -match 'FAIL runtime activation') "auto-update activation failure ($($failureMode.Mode)) did not print prominent FAIL"
    $failLogText = [IO.File]::ReadAllText((Join-Path $failRuntime 'auto-update.log'))
    Assert-True ($failLogText -match ("ERROR activation-failed .*stage=" + [regex]::Escape($failureMode.Stage))) "auto-update activation failure ($($failureMode.Mode)) did not log ERROR stage=$($failureMode.Stage): $failLogText"
    Assert-True ($failLogText -match 'deployed-sha=not-recorded') "auto-update activation failure ($($failureMode.Mode)) did not record deployed-sha=not-recorded"
    Assert-True ($failLogText -notmatch 'OK deployed') "auto-update activation failure ($($failureMode.Mode)) logged silent OK"
    Assert-True ($failLogText -notmatch 'ROLLBACK') "auto-update activation failure ($($failureMode.Mode)) rolled back a healthy deployment"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $failRuntime 'deployed-sha.txt'))) "auto-update activation failure ($($failureMode.Mode)) wrote deployed-sha.txt"
    Assert-True ((Read-Text (Join-Path $failRuntime 'workbench\deploy-marker.txt')) -eq 'success') "auto-update activation failure ($($failureMode.Mode)) lost the deployed runtime marker"
    Assert-True (Test-RequestLogLine (Read-Text $failLog) 'POST /api/browser-extension/runtime-activation') "auto-update activation failure ($($failureMode.Mode)) never called runtime activation"
    Assert-True (Test-Path -LiteralPath (Join-Path $failRuntime 'pending-activation.json')) "auto-update activation failure ($($failureMode.Mode)) did not record pending activation state"

    Remove-Item -LiteralPath (Join-Path $failRuntime 'workbench\deploy-marker.txt') -Force
    $retryRun = Invoke-AutoUpdateTest -Repo $failFixture.Repo -Runtime $failRuntime -HostDir $failHost -FakeGh $failGh -GhJson $failGhJson -HealthUrl $failHealth -Force -ActivationHealthTimeoutSec 1
    Assert-True ($retryRun.ExitCode -ne 0) "auto-update activation retry ($($failureMode.Mode)) unexpectedly exited 0"
    Assert-True ($retryRun.Output -match 'activation-resume') "auto-update activation retry ($($failureMode.Mode)) did not use pending activation state: $($retryRun.Output)"
    Assert-True ($retryRun.Output -notmatch 'deploying sha=') "auto-update activation retry ($($failureMode.Mode)) redeployed and restarted maintenance: $($retryRun.Output)"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $failRuntime 'workbench\deploy-marker.txt'))) "auto-update activation retry ($($failureMode.Mode)) reran deploy-runtime"
    $retryState = Get-Content -LiteralPath (Join-Path $failRuntime 'pending-activation.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ([int]$retryState.attempts -eq 2) "auto-update activation retry ($($failureMode.Mode)) did not increment attempts (got $($retryState.attempts))"
  }
  Pass 'auto-update activation failure logs ERROR, skips deployed-sha, and retries activation-only without maintenance restart'

  function New-FullDeployFixture {
    param([string]$CaseDir, [string]$ApiMode)
    $rt = Join-Path $CaseDir 'runtime'
    $hostWb = Join-Path $CaseDir 'host-wb'
    New-Item -ItemType Directory -Force -Path $rt, (Join-Path $hostWb 'host') | Out-Null
    Set-Content -LiteralPath (Join-Path $hostWb 'yangmao-ops.exe') -Value 'v1-old' -Encoding ASCII
    $newExe = Join-Path $CaseDir 'new-v2.exe'
    Set-Content -LiteralPath $newExe -Value 'v2-new' -Encoding ASCII
    $port = Get-FreePort
    $targetPath = Join-Path $rt 'extension-runtime-target.json'
    $logPath = Join-Path $CaseDir 'requests.log'
    $sup = Start-MockHostSupervisor -CaseDir $CaseDir -HostWbDir $hostWb -Port $port -Mode 'delayed-release' -TargetPath $targetPath -ApiMode $ApiMode -LogPath $logPath
    return [pscustomobject]@{ Runtime = $rt; Host = $hostWb; NewExe = $newExe; Sup = $sup; TargetPath = $targetPath; LogPath = $logPath }
  }

  function Invoke-FullDeployRun {
    param($Fixture, [switch]$SkipActivate)
    $deployArgs = @(
      '-NoProfile', '-NonInteractive', '-File', $deployScript,
      '-RuntimeRoot', $Fixture.Runtime,
      '-HostWorkbenchDir', $Fixture.Host,
      '-HealthUrl', $Fixture.Sup.Url,
      '-ExeSourceOverride', $Fixture.NewExe,
      '-SkipBuild', '-SyncLiveHost',
      '-DrainTimeoutSec', '6', '-HealthTimeoutSec', '10', '-CopyRetryAttempts', '12',
      '-ActivationTimeoutSec', '20', '-ActivationHealthTimeoutSec', '3'
    )
    if ($SkipActivate) { $deployArgs += '-SkipActivate' }
    $out = @(& pwsh @deployArgs 2>&1 | ForEach-Object { [string]$_ })
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = ($out -join "`n") }
  }

  $expectedHead = ((Invoke-TestGit $repoRoot @('rev-parse', 'HEAD')) | Select-Object -First 1).Trim()

  $fullBlockedCase = Join-Path $testRoot 'deploy-full-preflight-blocked'
  $fullBlocked = New-FullDeployFixture -CaseDir $fullBlockedCase -ApiMode 'preflight-blocked'
  try {
    $fullBlockedRun = Invoke-FullDeployRun -Fixture $fullBlocked
    Assert-True ($fullBlockedRun.ExitCode -ne 0) 'full deploy with preflight blocked unexpectedly exited 0'
    Assert-True ($fullBlockedRun.Output -match 'runtime activation preflight blocked live host maintenance') "full deploy blocked did not report preflight refusal: $($fullBlockedRun.Output)"
    Assert-True ($fullBlockedRun.Output -match 'preparing=1') "full deploy blocked output missing preparing detail: $($fullBlockedRun.Output)"
    Assert-True ((Read-Text (Join-Path $fullBlocked.Host 'yangmao-ops.exe')) -eq 'v1-old') 'preflight-blocked deploy swapped the live exe'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullBlocked.Host 'host\paused'))) 'preflight-blocked deploy left the host paused'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullBlocked.Runtime 'deployed-sha.txt'))) 'preflight-blocked deploy wrote deployed-sha'
    Pass 'deploy-runtime refuses to enter live host maintenance while activation preflight reports in-flight publish work'
  } finally {
    Set-Content -LiteralPath $fullBlocked.Sup.StopFlag -Value 'stop' -Encoding ASCII
  }

  $fullBusyCase = Join-Path $testRoot 'deploy-full-preflight-listener-busy'
  $fullBusy = New-FullDeployFixture -CaseDir $fullBusyCase -ApiMode 'preflight-drop'
  try {
    $fullBusyRun = Invoke-FullDeployRun -Fixture $fullBusy
    Assert-True ($fullBusyRun.ExitCode -ne 0) 'full deploy with indeterminate preflight unexpectedly exited 0'
    Assert-True ($fullBusyRun.Output -match 'runtime activation preflight blocked live host maintenance') "indeterminate preflight did not block maintenance: $($fullBusyRun.Output)"
    Assert-True ($fullBusyRun.Output -match 'workbench_busy') "indeterminate preflight did not preserve the busy-probe source: $($fullBusyRun.Output)"
    Assert-True ((Read-Text (Join-Path $fullBusy.Host 'yangmao-ops.exe')) -eq 'v1-old') 'indeterminate preflight deploy swapped the live exe'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullBusy.Host 'host\paused'))) 'indeterminate preflight deploy left the host paused'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullBusy.Runtime 'deployed-sha.txt'))) 'indeterminate preflight deploy wrote deployed-sha'
    Pass 'deploy-runtime defers live host maintenance when activation probes drop while the workbench listener stays open'
  } finally {
    Set-Content -LiteralPath $fullBusy.Sup.StopFlag -Value 'stop' -Encoding ASCII
  }

  $fullOkCase = Join-Path $testRoot 'deploy-full-activate'
  $fullOk = New-FullDeployFixture -CaseDir $fullOkCase -ApiMode 'healthy'
  try {
    $fullOkRun = Invoke-FullDeployRun -Fixture $fullOk
    Assert-True ($fullOkRun.ExitCode -eq 0) "full deploy + activation failed ($($fullOkRun.ExitCode)): $($fullOkRun.Output)"
    Assert-True ($fullOkRun.Output -match 'PASS runtime activation verified') "full deploy did not print PASS runtime activation verified: $($fullOkRun.Output)"
    Assert-True ($fullOkRun.Output -match 'PASS deployed-sha recorded') "full deploy did not print PASS deployed-sha recorded: $($fullOkRun.Output)"
    $recordedSha = Read-Text (Join-Path $fullOk.Runtime 'deployed-sha.txt')
    Assert-True ($recordedSha -cmatch '^[0-9a-f]{40}$') "deployed-sha.txt is not a 40-char lowercase hex SHA: '$recordedSha'"
    Assert-True ($recordedSha -eq $expectedHead) "deployed-sha.txt '$recordedSha' != repo HEAD '$expectedHead'"
    $fullOkRequests = Read-Text $fullOk.LogPath
    Assert-True (Test-RequestLogLine $fullOkRequests 'POST /api/browser-extension/runtime-activation') 'full deploy did not call runtime activation API'
    Assert-True ($fullOkRequests -match 'GET /api/browser-extension/health') 'full deploy did not verify browser-extension health after activation'
    $installedTarget = (Read-Text (Join-Path $fullOk.Host 'host\chrome-watchdog\extension-runtime-target.json')) | ConvertFrom-Json
    $runtimeTarget = (Read-Text $fullOk.TargetPath) | ConvertFrom-Json
    Assert-True ([string]$installedTarget.manifest_version -eq [string]$runtimeTarget.manifest_version -and [string]$installedTarget.build_id -eq [string]$runtimeTarget.build_id) 'installed activation target snapshot does not match runtime target'
    Assert-True ((Read-Text (Join-Path $fullOk.Host 'yangmao-ops.exe')) -eq 'v2-new') 'full deploy did not swap live exe'
    $lockProbe = [IO.File]::Open((Get-RuntimeDeployLockPath -RuntimeRoot $fullOk.Runtime), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $lockProbe.Dispose()
    Pass 'deploy-runtime full deploy acquires shared lock, writes deployed-sha, activates extension, and verifies target manifest health'
  } finally {
    Set-Content -LiteralPath $fullOk.Sup.StopFlag -Value 'stop' -Encoding ASCII
  }

  $fullSkipCase = Join-Path $testRoot 'deploy-full-skip-activate'
  $fullSkip = New-FullDeployFixture -CaseDir $fullSkipCase -ApiMode 'healthy'
  try {
    $fullSkipRun = Invoke-FullDeployRun -Fixture $fullSkip -SkipActivate
    Assert-True ($fullSkipRun.ExitCode -eq 0) "full deploy -SkipActivate failed ($($fullSkipRun.ExitCode)): $($fullSkipRun.Output)"
    Assert-True ($fullSkipRun.Output -match 'SKIP runtime activation') "full deploy -SkipActivate did not print SKIP runtime activation: $($fullSkipRun.Output)"
    Assert-True (-not ($fullSkipRun.Output -match 'PASS runtime activation verified')) 'full deploy -SkipActivate still reported activation verification'
    $skipSha = Read-Text (Join-Path $fullSkip.Runtime 'deployed-sha.txt')
    Assert-True ($skipSha -eq $expectedHead) "full deploy -SkipActivate deployed-sha '$skipSha' != '$expectedHead'"
    $skipRequests = Read-Text $fullSkip.LogPath
    Assert-True (-not (Test-RequestLogLine $skipRequests 'POST /api/browser-extension/runtime-activation')) 'full deploy -SkipActivate still called runtime activation API'
    Assert-True (-not ($skipRequests -match 'GET /api/browser-extension/health')) 'full deploy -SkipActivate still verified browser-extension health'
    Pass 'deploy-runtime -SkipActivate records deployed-sha without calling activation'
  } finally {
    Set-Content -LiteralPath $fullSkip.Sup.StopFlag -Value 'stop' -Encoding ASCII
  }

  $fullRefusedCase = Join-Path $testRoot 'deploy-full-refused'
  $fullRefused = New-FullDeployFixture -CaseDir $fullRefusedCase -ApiMode 'refused'
  try {
    $fullRefusedRun = Invoke-FullDeployRun -Fixture $fullRefused
    Assert-True ($fullRefusedRun.ExitCode -ne 0) 'full deploy with activation refused unexpectedly exited 0'
    Assert-True ($fullRefusedRun.Output -match 'FAIL runtime activation \(activation_refused\)') "full deploy refused did not print prominent FAIL activation_refused: $($fullRefusedRun.Output)"
    Assert-True ($fullRefusedRun.Output -match 'fail-closed') "full deploy refused output missing fail-closed detail: $($fullRefusedRun.Output)"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullRefused.Runtime 'deployed-sha.txt'))) 'full deploy wrote deployed-sha.txt even though activation was refused'
    Assert-True ((Read-Text (Join-Path $fullRefused.Host 'yangmao-ops.exe')) -eq 'v2-new') 'full deploy refused did not leave deployed live host in place'
    Pass 'deploy-runtime activation refusal exits non-zero, prints FAIL, and does not record deployed-sha'
  } finally {
    Set-Content -LiteralPath $fullRefused.Sup.StopFlag -Value 'stop' -Encoding ASCII
  }

  Write-Host "PASS auto-update-runtime-check: $script:PassCount deterministic suites" -ForegroundColor Green
} finally {
  foreach ($proc in $script:HealthProcesses) {
    if ($proc -and -not $proc.HasExited) {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
  }
  $testRootPattern = [regex]::Escape($testRoot)
  foreach ($proc in @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match $testRootPattern })) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $testRoot) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
