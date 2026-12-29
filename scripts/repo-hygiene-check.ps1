#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Mechanical repository hygiene check for yangmao-ops.
  Prevents worktree pileups, nested worktrees inside the repo root, stale
  merged branches, and runtime background-sw-r*.js litter from ever returning.
#>
[CmdletBinding()]
param(
  [switch]$Strict,
  [int]$MaxWorktrees = 3,
  [int]$MaxExtraBranches = 5,
  [int]$MaxWorktreesHard = 8,
  [int]$GhTimeoutSeconds = 10
)

$ErrorActionPreference = 'Stop'
$top = (git rev-parse --show-toplevel).Trim()
$commonGitDir = (git rev-parse --git-common-dir).Trim()
if (-not [IO.Path]::IsPathRooted($commonGitDir)) {
  $commonGitDir = [IO.Path]::GetFullPath((Join-Path $top $commonGitDir))
}
$mainRoot = Split-Path $commonGitDir -Parent
$failures = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

function Add-Issue([string]$rule, [string]$msg, [bool]$isHard = $true) {
  if ($isHard -or $Strict) {
    $failures.Add("[$rule] $msg")
  } else {
    $warnings.Add("[$rule] $msg")
  }
}

# 1. No untracked browser-extension/background-sw-r*.js inside the git tree
$swFiles = @(Get-ChildItem -Path (Join-Path $top 'browser-extension') -Filter 'background-sw-r*.js' -ErrorAction SilentlyContinue)
if ($swFiles.Count -gt 0) {
  Add-Issue 'no-runtime-sw-in-repo' "Found $($swFiles.Count) runtime background-sw-r*.js file(s) inside git repo browser-extension/. Deploy extension via scripts/deploy-runtime.ps1 into J:\PigeonYang\yangmao-ops-runtime\browser-extension instead." $true
}

# 2. Check worktrees: forbid nested worktrees inside main repo root, enforce caps,
# and hard-fail clean worktrees whose branch PR has already merged.
$wtLines = @(git -C $mainRoot worktree list --porcelain)
$wtEntries = New-Object System.Collections.Generic.List[object]
$currentWt = $null
foreach ($line in $wtLines) {
  if ($line -like 'worktree *') {
    if ($null -ne $currentWt) { $wtEntries.Add([pscustomobject]$currentWt) }
    $currentWt = [ordered]@{
      Path = [IO.Path]::GetFullPath($line.Substring(9).Trim()).TrimEnd('\')
      Branch = ''
    }
  } elseif ($null -ne $currentWt -and $line -like 'branch refs/heads/*') {
    $currentWt.Branch = $line.Substring('branch refs/heads/'.Length).Trim()
  }
}
if ($null -ne $currentWt) { $wtEntries.Add([pscustomobject]$currentWt) }
$wtPaths = @($wtEntries | ForEach-Object { $_.Path })
$mainNorm = [IO.Path]::GetFullPath($mainRoot).TrimEnd('\')
foreach ($w in $wtPaths) {
  if ($w -ine $mainNorm -and $w.StartsWith($mainNorm + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Add-Issue 'no-nested-worktree' "Nested worktree inside main repo root: $w. Create temporary worktrees in sibling folder J:\PigeonYang\yangmao-ops-wt\<branch> instead." $true
  }
}
if ($wtPaths.Count -gt $MaxWorktreesHard) {
  Add-Issue 'worktree-hard-cap' "Found $($wtPaths.Count) worktrees (hard limit $MaxWorktreesHard). Remove finished worktrees before running the gate again." $true
} elseif ($wtPaths.Count -gt $MaxWorktrees) {
  Add-Issue 'worktree-cap' "Found $($wtPaths.Count) worktrees (soft limit $MaxWorktrees, hard limit $MaxWorktreesHard). Run scripts/pr-finish.ps1 or prune finished worktrees." $false
}

function Get-PrIndexWithTimeout([string]$RepoPath, [int]$TimeoutSeconds) {
  $ghCommand = Get-Command gh -ErrorAction SilentlyContinue
  if ($null -eq $ghCommand) {
    return @{ Ok = $false; Rows = @(); Reason = 'gh executable was not found on PATH' }
  }
  $ghPath = $ghCommand.Source
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.WorkingDirectory = $RepoPath
  $ghArgs = @('pr','list','--state','all','--json','number,state,headRefName,mergedAt','--limit','1000')
  if ([IO.Path]::GetExtension($ghPath) -in @('.cmd','.bat')) {
    $psi.FileName = $(if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' })
    $quotedGh = '"' + $ghPath + '"'
    $psi.Arguments = '/d /s /c "' + $quotedGh + ' ' + ($ghArgs -join ' ') + '"'
  } else {
    $psi.FileName = $ghPath
    foreach ($arg in $ghArgs) { $psi.ArgumentList.Add($arg) }
  }
  $proc = [System.Diagnostics.Process]::new()
  $proc.StartInfo = $psi
  try {
    if (-not $proc.Start()) {
      return @{ Ok = $false; Rows = @(); Reason = 'gh process failed to start' }
    }
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
      try { $proc.Kill($true) } catch { try { $proc.Kill() } catch {} }
      return @{ Ok = $false; Rows = @(); Reason = "gh pr list timed out after $TimeoutSeconds seconds" }
    }
    $proc.WaitForExit()
    $stdout = $stdoutTask.Result
    $stderr = $stderrTask.Result.Trim()
    if ($proc.ExitCode -ne 0) {
      $detail = $(if ($stderr) { $stderr } else { "exit $($proc.ExitCode)" })
      return @{ Ok = $false; Rows = @(); Reason = "gh pr list failed: $detail" }
    }
    try {
      $rows = @($stdout | ConvertFrom-Json)
    } catch {
      return @{ Ok = $false; Rows = @(); Reason = 'gh pr list did not return valid JSON' }
    }
    return @{ Ok = $true; Rows = $rows; Reason = '' }
  } catch {
    return @{ Ok = $false; Rows = @(); Reason = "gh pr list could not run: $($_.Exception.Message)" }
  } finally {
    $proc.Dispose()
  }
}

function ConvertTo-NormalizedRepoPath([string]$PathValue) {
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return '' }
  try {
    $full = [IO.Path]::GetFullPath($PathValue).TrimEnd([IO.Path]::DirectorySeparatorChar)
    return $full.Replace([IO.Path]::DirectorySeparatorChar, '/')
  } catch {
    return ''
  }
}

function Get-ActiveHerdrDirectories {
  $terminalsPath = if ($env:YANGMAO_HERDR_TERMINALS_JSON) { $env:YANGMAO_HERDR_TERMINALS_JSON } else { 'J:\Applications\Alma-Data\local-herdr-core\default\terminals.json' }
  if (-not (Test-Path -LiteralPath $terminalsPath)) { return @() }
  try {
    $data = (Get-Content -LiteralPath $terminalsPath -Raw | ConvertFrom-Json)
  } catch {
    return @()
  }
  if ($null -eq $data -or $null -eq $data.terminals) { return @() }
  $livePids = @{}
  foreach ($proc in Get-Process -ErrorAction SilentlyContinue) { $livePids[$proc.Id] = $true }
  $dirs = New-Object System.Collections.Generic.List[string]
  $currentTerminalAddress = $env:HC_TERMINAL_ID
  foreach ($prop in $data.terminals.PSObject.Properties) {
    $terminal = $prop.Value
    if ($currentTerminalAddress -and $terminal.address -eq $currentTerminalAddress) { continue }
    if ($terminal.state -ne 'live') { continue }
    if ($null -eq $terminal.status -or $terminal.status.state -ne 'working') { continue }
    $pidAlive = $false
    foreach ($candidatePid in @($terminal.pid, $(if ($terminal.foreground) { $terminal.foreground.pid } else { $null }))) {
      if ($candidatePid -and $livePids.ContainsKey([int]$candidatePid)) { $pidAlive = $true }
    }
    if (-not $pidAlive) { continue }
    $candidateDirs = @($terminal.cwd, $terminal.last_cwd)
    if ($terminal.foreground) { $candidateDirs += $terminal.foreground.cwd }
    foreach ($dir in $candidateDirs) {
      $norm = ConvertTo-NormalizedRepoPath $dir
      if ($norm -and -not $dirs.Contains($norm)) { $dirs.Add($norm) }
    }
  }
  return @($dirs)
}

function Test-PathInside([string]$ChildPath, [string]$ParentPath) {
  $child = ConvertTo-NormalizedRepoPath $ChildPath
  $parent = ConvertTo-NormalizedRepoPath $ParentPath
  if (-not $child -or -not $parent) { return $false }
  return ($child -ieq $parent -or $child.StartsWith($parent + '/', [StringComparison]::OrdinalIgnoreCase))
}

$cleanBranchWts = @($wtEntries | Where-Object {
  $_.Path -ine $mainNorm -and $_.Branch -and @(git -C $_.Path status --porcelain=v1 --untracked-files=all 2>$null).Count -eq 0
})
if ($cleanBranchWts.Count -gt 0) {
  $prIndex = Get-PrIndexWithTimeout $mainRoot $GhTimeoutSeconds
  if (-not $prIndex.Ok) {
    $warnings.Add("[merged-worktree-scan-skipped] $($prIndex.Reason); only the hard worktree count cap was enforced.")
  } else {
    $activeHerdrDirs = @(Get-ActiveHerdrDirectories)
    foreach ($wt in $cleanBranchWts) {
      $hasActiveHerdrLease = $false
      foreach ($activeDir in $activeHerdrDirs) {
        if (Test-PathInside $activeDir $wt.Path) { $hasActiveHerdrLease = $true; break }
      }
      if ($hasActiveHerdrLease) { continue }
      $prs = @($prIndex.Rows | Where-Object { $_.headRefName -eq $wt.Branch })
      if (@($prs | Where-Object { $_.state -eq 'OPEN' }).Count -gt 0) { continue }
      $mergedPr = @($prs | Where-Object { $_.state -eq 'MERGED' } | Select-Object -First 1)
      if ($mergedPr.Count -gt 0) {
        Add-Issue 'merged-worktree' "Clean worktree $($wt.Path) is still registered for merged branch $($wt.Branch) (PR #$($mergedPr[0].number)). Finish with scripts/pr-finish.ps1 or remove the worktree." $true
      }
    }
  }
}

# 3. Check stale local branches
$localBranches = @(git -C $mainRoot for-each-ref --format='%(refname:short)' refs/heads/ | Where-Object { $_ -ne 'main' })
if ($localBranches.Count -gt $MaxExtraBranches) {
  Add-Issue 'stale-branches' "Found $($localBranches.Count) non-main local branches (limit $MaxExtraBranches). Clean up merged/obsolete branches." $false
}

# 4. Check main checkout branch & drift (clear inherited GIT_DIR/GIT_WORK_TREE inside git hooks)
$savedGitDir = $env:GIT_DIR
$savedGitWt = $env:GIT_WORK_TREE
try {
  Remove-Item Env:GIT_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:GIT_WORK_TREE -ErrorAction SilentlyContinue
  $mainBranch = (git -C $mainRoot branch --show-current).Trim()
} finally {
  if ($null -ne $savedGitDir) { $env:GIT_DIR = $savedGitDir }
  if ($null -ne $savedGitWt) { $env:GIT_WORK_TREE = $savedGitWt }
}
if ($mainBranch -ne 'main') {
  Add-Issue 'main-not-on-main' "Main repo ($mainRoot) is checked out on '$mainBranch' instead of 'main'." $false
}

# 5. Poteto disk-bloat gate: strict allowlist for gitignored state/ so ad-hoc test DBs never pile up
$stateDir = Join-Path $mainRoot 'state'
if (Test-Path -LiteralPath $stateDir) {
  $stateAllow = @('ops.sqlite3','ops.sqlite3-wal','ops.sqlite3-shm','ops.task-clock.lock','ops.workbench-serving.lock','article-shell','article-auto-dispatch','runtime','verification')
  $strayState = @(Get-ChildItem -LiteralPath $stateDir -Force -ErrorAction SilentlyContinue | Where-Object { $stateAllow -notcontains $_.Name })
  if ($strayState.Count -gt 0) {
    $sample = ($strayState | Select-Object -First 5 -ExpandProperty Name) -join ', '
    Add-Issue 'state-allowlist' "Found $($strayState.Count) unauthorized entry/entries in state/ ($sample). Put scratch/test DBs in OS temp dir (`$env:TEMP) or run scripts/clean-workspace-junk.ps1." $true
  }

  $rtDir = Join-Path $stateDir 'runtime'
  if (Test-Path -LiteralPath $rtDir) {
    $rtAllow = @('workbench','tx-slow.log')
    $strayRt = @(Get-ChildItem -LiteralPath $rtDir -Force -ErrorAction SilentlyContinue | Where-Object { $rtAllow -notcontains $_.Name })
    if ($strayRt.Count -gt 0) {
      $sample = ($strayRt | Select-Object -First 5 -ExpandProperty Name) -join ', '
      Add-Issue 'runtime-allowlist' "Found $($strayRt.Count) unauthorized entry/entries in state/runtime/ ($sample). Use scripts/deploy-runtime.ps1 (rolling rollbacks live in J:\PigeonYang\yangmao-ops-runtime\rollbacks)." $true
    }

    $wbDir = Join-Path $rtDir 'workbench'
    if (Test-Path -LiteralPath $wbDir) {
      $wbAllow = @('yangmao-ops.exe','assets','host','host.config.json','desktop','watchdog')
      $strayWb = @(Get-ChildItem -LiteralPath $wbDir -Force -ErrorAction SilentlyContinue | Where-Object { $wbAllow -notcontains $_.Name })
      if ($strayWb.Count -gt 0) {
        $sample = ($strayWb | Select-Object -First 5 -ExpandProperty Name) -join ', '
        Add-Issue 'workbench-allowlist' "Found $($strayWb.Count) manual backup/previous artifact(s) in state/runtime/workbench/ ($sample). Run scripts/clean-workspace-junk.ps1." $true
      }
    }
  }
}

# 6. Ban stray untracked SQLite copies in checks/, abandoned desktop/target*, harness dumps & .bak junk in tools/skills
foreach ($rootToCheck in (@($top, $mainRoot) | Select-Object -Unique)) {
  $chkDb = @(Get-ChildItem -LiteralPath (Join-Path $rootToCheck 'checks') -Filter '*.sqlite3*' -Force -ErrorAction SilentlyContinue)
  if ($chkDb.Count -gt 0) {
    Add-Issue 'no-checks-sqlite' "Found $($chkDb.Count) stray *.sqlite3* file(s) in checks/ ($($chkDb[0].Name)). Put test DBs in OS temp dir or run scripts/clean-workspace-junk.ps1." $true
  }
  $deskTargets = @(Get-ChildItem -LiteralPath (Join-Path $rootToCheck 'desktop') -Directory -Filter 'target*' -Force -ErrorAction SilentlyContinue)
  if ($deskTargets.Count -gt 0) {
    Add-Issue 'no-desktop-target-bloat' "Found desktop build cache dir(s) ($($deskTargets.Name -join ', ')). Build desktop into shared CARGO_TARGET_DIR or clean via scripts/clean-workspace-junk.ps1." $false
  }
  $harnessDump = Join-Path $rootToCheck 'tools\x-article-publish\harness-cover'
  if (Test-Path -LiteralPath $harnessDump) {
    $bigHarness = @(Get-ChildItem -LiteralPath $harnessDump -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge 20MB -or $_.Name -match '\.sqlite3' })
    if ($bigHarness.Count -gt 0) {
      Add-Issue 'no-harness-dump' "Found $($bigHarness.Count) large/sqlite3 dump file(s) under tools/x-article-publish/harness-cover ($($bigHarness[0].Name)). Run scripts/clean-workspace-junk.ps1." $true
    }
  }
  foreach ($sub in @('tools','skills')) {
    $sp = Join-Path $rootToCheck $sub
    if (Test-Path -LiteralPath $sp) {
      $baks = @(Get-ChildItem -LiteralPath $sp -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '\.bak' })
      if ($baks.Count -gt 0) {
        Add-Issue 'no-bak-junk' "Found $($baks.Count) .bak file(s) under $sub/ ($($baks[0].Name)). Remove backup litter instead of leaving it in the repo." $true
      }
    }
  }
}

if ($warnings.Count -gt 0) {
  foreach ($w in $warnings) { Write-Host "WARN $w" -ForegroundColor Yellow }
}
if ($failures.Count -gt 0) {
  Write-Host "FAIL repo-hygiene-check ($($failures.Count) violation(s)):" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  $f" -ForegroundColor Red }
  exit 1
}

Write-Host "PASS repo-hygiene-check: worktrees=$($wtPaths.Count)/$MaxWorktrees soft/$MaxWorktreesHard hard, extra_branches=$($localBranches.Count)/$MaxExtraBranches, sw_litter=0, state_junk=0, main_branch=$mainBranch" -ForegroundColor Green
