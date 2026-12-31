#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Mechanical post-PR cleanup & hygiene workflow for yangmao-ops.
  Watches CI, squash-merges PR, deletes remote & local branches, removes
  external temporary worktrees, fast-forwards main repo, and verifies hygiene.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][int]$PrNumber,
  [string]$MainRepo = 'J:\PigeonYang\yangmao-ops',
  [string]$WorktreePath = '',
  [switch]$NoMerge
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'worktree-cleanup.ps1')

function Get-NormalizedPath([string]$PathValue) {
  $full = [IO.Path]::GetFullPath($PathValue).TrimEnd([IO.Path]::DirectorySeparatorChar)
  return $full.Replace([IO.Path]::DirectorySeparatorChar, '/')
}

if ($WorktreePath) {
  if (-not (Test-Path -LiteralPath $WorktreePath)) { throw "WorktreePath does not exist: $WorktreePath" }
  $here = (git -C $WorktreePath rev-parse --show-toplevel).Trim()
  $curBranch = (git -C $WorktreePath branch --show-current).Trim()
} else {
  $cwdTop = git rev-parse --show-toplevel 2>$null
  $startDir = if ($LASTEXITCODE -eq 0 -and $cwdTop) { $cwdTop.Trim() } else { $MainRepo }
  $here = (git -C $startDir rev-parse --show-toplevel).Trim()
  $curBranch = (git -C $startDir branch --show-current).Trim()
}
$isMainDir = ((Get-NormalizedPath $here) -ieq (Get-NormalizedPath $MainRepo))

$prHeadBranch = ''
Push-Location $MainRepo
try {
  $prView = gh pr view $PrNumber --json headRefName 2>$null
  $prViewExit = $LASTEXITCODE
} finally {
  Pop-Location
}
if ($prViewExit -eq 0 -and $prView) {
  try { $prHeadBranch = (($prView | ConvertFrom-Json).headRefName).Trim() } catch {}
}
if ($isMainDir -and $prHeadBranch -and -not $WorktreePath) {
  $scanPath = ''
  $scanBranch = ''
  foreach ($line in @(git -C $MainRepo worktree list --porcelain)) {
    if ($line -like 'worktree *') {
      $scanPath = $line.Substring(9).Trim()
      $scanBranch = ''
    } elseif ($line -like 'branch refs/heads/*') {
      $scanBranch = $line.Substring('branch refs/heads/'.Length).Trim()
      if ($scanPath -and $scanBranch -eq $prHeadBranch) {
        $here = $scanPath
        $curBranch = $prHeadBranch
        $isMainDir = $false
      }
    }
  }
}
$branchToDelete = if ($prHeadBranch) { $prHeadBranch } else { $curBranch }
if ($prHeadBranch -and -not $isMainDir -and $curBranch -and $curBranch -ne $prHeadBranch) {
  throw "Current worktree branch '$curBranch' does not match PR #$PrNumber head branch '$prHeadBranch'; refusing to clean the wrong worktree."
}

Set-Location $MainRepo
if (-not $NoMerge) {
  Write-Host "==> Watching CI checks for PR #$PrNumber..." -ForegroundColor Cyan
  gh pr checks $PrNumber --watch
  if ($LASTEXITCODE -ne 0) { throw "PR #$PrNumber checks failed." }

  Write-Host "==> Squash-merging PR #$PrNumber..." -ForegroundColor Cyan
  gh pr merge $PrNumber --squash
  if ($LASTEXITCODE -ne 0) { throw "gh pr merge #$PrNumber failed." }
  if ($branchToDelete -and $branchToDelete -ne 'main') {
    git push origin --delete $branchToDelete 2>$null | Out-Null
  }
}
git fetch origin --prune

$cleanupIncomplete = $false
if (-not $isMainDir) {
  Write-Host "==> Removing temporary worktree: $here" -ForegroundColor Cyan
  $unlinkedReparsePoints = Remove-WorktreeReparsePoints -Root $here
  if ($unlinkedReparsePoints -gt 0) {
    Write-Host "Unlinked $unlinkedReparsePoints NTFS reparse point(s) inside the worktree before recursive removal." -ForegroundColor Yellow
  }
  $removeOut = git worktree remove --force $here 2>&1
  $removeCode = $LASTEXITCODE
  git worktree prune

  $hereNorm = Get-NormalizedPath $here
  $stillRegistered = $false
  foreach ($line in @(git worktree list --porcelain)) {
    if ($line -like 'worktree *') {
      $registeredNorm = Get-NormalizedPath $line.Substring(9).Trim()
      if ($registeredNorm -ieq $hereNorm) { $stillRegistered = $true }
    }
  }
  $stillOnDisk = Test-Path -LiteralPath $here
  if ($removeCode -ne 0 -or $stillRegistered -or $stillOnDisk) {
    $cleanupIncomplete = $true
    $detail = (@($removeOut | ForEach-Object { $_.ToString() }) -join ' | ')
    if ($stillRegistered) {
      Write-Warning "git worktree remove could not fully remove $here (exit $removeCode). Close every shell/agent/browser using that directory, then rerun: git worktree remove --force '$here'. $detail"
    } elseif ($stillOnDisk) {
      Write-Warning "Git unregistered $here but the directory still exists, usually because a shell or agent process has it as cwd. Close that process and delete the leftover directory manually. $detail"
    }
  }
}

if ($branchToDelete -and $branchToDelete -ne 'main') {
  git branch -D $branchToDelete 2>$null | Out-Null
}

# Clean up any other local branches fully merged into origin/main
$merged = git branch --merged origin/main | ForEach-Object { $_.Trim().TrimStart('*').Trim() } | Where-Object { $_ -and $_ -ne 'main' }
foreach ($b in $merged) {
  git branch -d $b 2>$null | Out-Null
}

# Fast-forward main repo if clean and on main
$mainBranch = (git branch --show-current).Trim()
$mainDirty = @(git status --porcelain=v1)
if ($mainBranch -eq 'main' -and $mainDirty.Count -eq 0) {
  git merge --ff-only origin/main
} else {
  Write-Warning "Main repo ($MainRepo) is on '$mainBranch' with $($mainDirty.Count) dirty entries; skipped auto ff-only."
}

& (Join-Path $MainRepo 'scripts/repo-hygiene-check.ps1')
$hygieneExit = $LASTEXITCODE
if ($cleanupIncomplete) {
  Write-Host "`nPR #$PrNumber merged, but worktree cleanup is incomplete; finish the warning above before declaring cleanup done." -ForegroundColor Yellow
  exit 2
}
if ($hygieneExit -ne 0) { exit $hygieneExit }
Write-Host "`nPR #$PrNumber merged and repository hygiene verified." -ForegroundColor Green
