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
  [int]$MaxExtraBranches = 5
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

# 2. Check worktrees: forbid nested worktrees inside main repo root, enforce cap
$wtLines = @(git -C $mainRoot worktree list --porcelain)
$wtPaths = @($wtLines | Where-Object { $_ -like 'worktree *' } | ForEach-Object { [IO.Path]::GetFullPath($_.Substring(9).Trim()).TrimEnd('\') })
$mainNorm = [IO.Path]::GetFullPath($mainRoot).TrimEnd('\')
foreach ($w in $wtPaths) {
  if ($w -ine $mainNorm -and $w.StartsWith($mainNorm + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Add-Issue 'no-nested-worktree' "Nested worktree inside main repo root: $w. Create temporary worktrees in sibling folder J:\PigeonYang\yangmao-ops-wt\<branch> instead." $true
  }
}
if ($wtPaths.Count -gt $MaxWorktrees) {
  Add-Issue 'worktree-cap' "Found $($wtPaths.Count) worktrees (limit $MaxWorktrees). Run scripts/pr-finish.ps1 or prune finished worktrees." $false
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

if ($warnings.Count -gt 0) {
  foreach ($w in $warnings) { Write-Host "WARN $w" -ForegroundColor Yellow }
}
if ($failures.Count -gt 0) {
  Write-Host "FAIL repo-hygiene-check ($($failures.Count) violation(s)):" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  $f" -ForegroundColor Red }
  exit 1
}

Write-Host "PASS repo-hygiene-check: worktrees=$($wtPaths.Count)/$MaxWorktrees, extra_branches=$($localBranches.Count)/$MaxExtraBranches, sw_litter=0, main_branch=$mainBranch" -ForegroundColor Green
