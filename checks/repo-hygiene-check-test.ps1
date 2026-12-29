#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Isolated regression tests for scripts/repo-hygiene-check.ps1.
  Builds a disposable git repository in the OS temp dir and uses a fake gh
  command so merged/open/offline PR states are deterministic.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$hygieneScript = Join-Path $repoRoot 'scripts\repo-hygiene-check.ps1'
$testRoot = Join-Path $env:TEMP ("yangmao-hygiene-test-" + [guid]::NewGuid().ToString('n'))
$failures = New-Object System.Collections.Generic.List[string]

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { $failures.Add($Message) }
}

function Invoke-HygieneInRepo([string]$Repo, [string]$FakeGhDir, [string[]]$ExtraArgs = @()) {
  $oldPath = $env:PATH
  $env:PATH = $FakeGhDir + [IO.Path]::PathSeparator + $oldPath
  Push-Location $Repo
  try {
    $args = @('-NoProfile','-NonInteractive','-File',$hygieneScript) + $ExtraArgs
    $out = & pwsh @args 2>&1
    $code = $LASTEXITCODE
    return [pscustomobject]@{ Code = $code; Text = (@($out | ForEach-Object { $_.ToString() }) -join "`n") }
  } finally {
    Pop-Location
    $env:PATH = $oldPath
  }
}

function Write-FakePrJson([string]$Path, [string]$Json) {
  [IO.File]::WriteAllText($Path, $Json, [System.Text.Encoding]::ASCII)
}

try {
  New-Item -ItemType Directory -Path $testRoot -Force | Out-Null
  $main = Join-Path $testRoot 'main'
  git init -b main $main | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git init failed' }
  git -C $main config user.email hygiene-test@example.invalid
  git -C $main config user.name 'Hygiene Test'
  Set-Content -LiteralPath (Join-Path $main 'README.md') -Value 'test' -Encoding ASCII
  git -C $main add README.md
  git -C $main commit -m initial | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git commit failed' }

  git -C $main branch fix/merged
  $wtMerged = Join-Path $testRoot 'wt-merged'
  git -C $main worktree add $wtMerged fix/merged | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git worktree add failed' }

  $fakeGhDir = Join-Path $testRoot 'fake-gh'
  New-Item -ItemType Directory -Path $fakeGhDir -Force | Out-Null
  $fakeJson = Join-Path $testRoot 'prs.json'
  Write-FakePrJson $fakeJson '[{"number":7,"state":"MERGED","headRefName":"fix/merged","mergedAt":"2026-01-01T00:00:00Z"}]'
  $env:HYGIENE_FAKE_PR_JSON = $fakeJson
  Remove-Item Env:HYGIENE_FAKE_PR_FAIL -ErrorAction SilentlyContinue
  Remove-Item Env:YANGMAO_HERDR_TERMINALS_JSON -ErrorAction SilentlyContinue
  $ghCmd = Join-Path $fakeGhDir 'gh.cmd'
  [IO.File]::WriteAllText($ghCmd, "@echo off`r`nif defined HYGIENE_FAKE_PR_FAIL exit /b 1`r`ntype `"%HYGIENE_FAKE_PR_JSON%`"`r`n", [System.Text.Encoding]::ASCII)

  # Negative: a clean worktree whose branch PR is MERGED must be a hard failure.
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 1) "merged clean worktree should fail; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -match '\[merged-worktree\]') "merged clean worktree failure should name [merged-worktree]: $($r.Text)"

  # Positive while leased: a Herdr terminal actively working inside the merged worktree is still active work.
  $fakeTerminals = Join-Path $testRoot 'terminals.json'
  $terminalDoc = @{
    terminals = @{
      active = @{
        cwd = $wtMerged
        last_cwd = $wtMerged
        state = 'live'
        pid = $PID
        status = @{ state = 'working' }
        foreground = @{ pid = $PID; cwd = $wtMerged }
      }
    }
  }
  [IO.File]::WriteAllText($fakeTerminals, ($terminalDoc | ConvertTo-Json -Depth 8 -Compress), [System.Text.Encoding]::ASCII)
  $env:YANGMAO_HERDR_TERMINALS_JSON = $fakeTerminals
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 0) "actively leased merged worktree should pass; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -notmatch '\[merged-worktree\]') "actively leased merged worktree must not produce merged-worktree failure: $($r.Text)"

  # A lease held by the terminal running the check itself must not self-mask the failure.
  $oldHcTerminalId = $env:HC_TERMINAL_ID
  $terminalDoc.terminals.active.address = 't-self-test'
  [IO.File]::WriteAllText($fakeTerminals, ($terminalDoc | ConvertTo-Json -Depth 8 -Compress), [System.Text.Encoding]::ASCII)
  $env:HC_TERMINAL_ID = 't-self-test'
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 1) "self terminal lease should not mask merged worktree; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -match '\[merged-worktree\]') "self terminal lease should produce merged-worktree failure: $($r.Text)"
  if ($null -eq $oldHcTerminalId) { Remove-Item Env:HC_TERMINAL_ID -ErrorAction SilentlyContinue } else { $env:HC_TERMINAL_ID = $oldHcTerminalId }
  $terminalDoc.terminals.active.PSObject.Properties.Remove('address')

  # Once that terminal is merely done/idle, the lease no longer masks the merged leftover.
  $terminalDoc.terminals.active.status.state = 'done'
  [IO.File]::WriteAllText($fakeTerminals, ($terminalDoc | ConvertTo-Json -Depth 8 -Compress), [System.Text.Encoding]::ASCII)
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 1) "done terminal lease should not mask merged worktree; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -match '\[merged-worktree\]') "done terminal lease should produce merged-worktree failure: $($r.Text)"
  Remove-Item Env:YANGMAO_HERDR_TERMINALS_JSON -ErrorAction SilentlyContinue

  # Positive: dirty worktrees are active work and must not be flagged as merged leftovers.
  Set-Content -LiteralPath (Join-Path $wtMerged 'active-note.txt') -Value 'active work' -Encoding ASCII
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 0) "dirty active worktree should pass; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -notmatch '\[merged-worktree\]') "dirty active worktree must not produce merged-worktree failure: $($r.Text)"
  Remove-Item -LiteralPath (Join-Path $wtMerged 'active-note.txt') -Force

  # Positive: an OPEN PR means the branch is still active.
  Write-FakePrJson $fakeJson '[{"number":7,"state":"OPEN","headRefName":"fix/merged","mergedAt":null}]'
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 0) "open PR worktree should pass; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -notmatch '\[merged-worktree\]') "open PR worktree must not produce merged-worktree failure: $($r.Text)"

  # Positive: no PR yet means the branch may be unpushed active work.
  Write-FakePrJson $fakeJson '[]'
  $r = Invoke-HygieneInRepo $main $fakeGhDir
  Assert-True ($r.Code -eq 0) "no-PR worktree should pass; got exit $($r.Code): $($r.Text)"

  # Offline/degraded gh: merged detection is skipped, but local hard caps still apply.
  $env:HYGIENE_FAKE_PR_FAIL = '1'
  $r = Invoke-HygieneInRepo $main $fakeGhDir @('-GhTimeoutSeconds','1')
  Assert-True ($r.Code -eq 0) "offline gh should not fail merged detection; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -match 'merged-worktree-scan-skipped') "offline gh should emit scan-skipped warning: $($r.Text)"
  $r = Invoke-HygieneInRepo $main $fakeGhDir @('-MaxWorktreesHard','1','-GhTimeoutSeconds','1')
  Assert-True ($r.Code -eq 1) "hard worktree cap should still fail while offline; got exit $($r.Code): $($r.Text)"
  Assert-True ($r.Text -match '\[worktree-hard-cap\]') "offline hard-cap failure should name [worktree-hard-cap]: $($r.Text)"
} finally {
  Remove-Item Env:HYGIENE_FAKE_PR_JSON -ErrorAction SilentlyContinue
  Remove-Item Env:HYGIENE_FAKE_PR_FAIL -ErrorAction SilentlyContinue
  Remove-Item Env:YANGMAO_HERDR_TERMINALS_JSON -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $testRoot) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($failures.Count -gt 0) {
  Write-Host "FAIL repo-hygiene-check-test ($($failures.Count) assertion(s)):" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  $f" -ForegroundColor Red }
  exit 1
}
Write-Host 'PASS repo-hygiene-check-test: merged/lease/dirty/open/no-pr/offline/hard-cap cases' -ForegroundColor Green
