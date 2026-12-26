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
  [switch]$NoMerge
)

$ErrorActionPreference = 'Stop'
$here = (git rev-parse --show-toplevel).Trim()
$curBranch = (git branch --show-current).Trim()
$isMainDir = ([IO.Path]::GetFullPath($here).TrimEnd('\') -ieq [IO.Path]::GetFullPath($MainRepo).TrimEnd('\'))

if (-not $NoMerge) {
  Write-Host "==> Watching CI checks for PR #$PrNumber..." -ForegroundColor Cyan
  gh pr checks $PrNumber --watch
  if ($LASTEXITCODE -ne 0) { throw "PR #$PrNumber checks failed." }

  Write-Host "==> Squash-merging PR #$PrNumber..." -ForegroundColor Cyan
  Set-Location $MainRepo
  gh pr merge $PrNumber --squash
  if ($LASTEXITCODE -ne 0) { throw "gh pr merge #$PrNumber failed." }
  if ($curBranch -and $curBranch -ne 'main') {
    git push origin --delete $curBranch 2>$null | Out-Null
  }
} else {
  Set-Location $MainRepo
}
git fetch origin --prune

if (-not $isMainDir) {
  Write-Host "==> Removing temporary worktree: $here" -ForegroundColor Cyan
  git worktree remove --force $here
  git worktree prune
}

if ($curBranch -and $curBranch -ne 'main') {
  git branch -D $curBranch 2>$null | Out-Null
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

& (Join-Path $MainRepo 'scripts\repo-hygiene-check.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "`nPR #$PrNumber merged and repository hygiene verified." -ForegroundColor Green
