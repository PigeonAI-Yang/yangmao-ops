#!/usr/bin/env pwsh
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $repoRoot 'scripts\worktree-cleanup.ps1')

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('worktree-cleanup-test-' + [guid]::NewGuid().ToString('N'))
try {
  $target = Join-Path $testRoot 'target-node-modules'
  $repo = Join-Path $testRoot 'repo'
  $wt = Join-Path $testRoot 'wt'
  New-Item -ItemType Directory -Force -Path (Join-Path $target 'vite'), $repo | Out-Null
  Set-Content -LiteralPath (Join-Path $target 'vite\package.json') -Value '{"name":"vite"}' -Encoding ASCII

  & git init $repo | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git init failed' }
  & git -C $repo config user.email worktree-cleanup-test@example.invalid
  & git -C $repo config user.name worktree-cleanup-test
  & git -C $repo config commit.gpgsign false
  Set-Content -LiteralPath (Join-Path $repo 'f.txt') -Value 'base' -Encoding ASCII
  & git -C $repo add f.txt
  & git -C $repo commit -m base | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git commit failed' }
  & git -C $repo worktree add $wt -b cleanup-test 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'git worktree add failed' }

  $wtLink = Join-Path $wt 'node_modules'
  $nestedDir = Join-Path $wt 'nested'
  New-Item -ItemType Directory -Force -Path $nestedDir | Out-Null
  $nestedLink = Join-Path $nestedDir 'linked-node-modules'
  $wtLinkWin = $wtLink -replace '/', '\'
  $nestedLinkWin = $nestedLink -replace '/', '\'
  $targetWin = $target -replace '/', '\'
  & cmd.exe /c "mklink /J `"$wtLinkWin`" `"$targetWin`" >nul"
  if ($LASTEXITCODE -ne 0) { throw 'mklink root junction failed' }
  & cmd.exe /c "mklink /J `"$nestedLinkWin`" `"$targetWin`" >nul"
  if ($LASTEXITCODE -ne 0) { throw 'mklink nested junction failed' }
  Assert-True (Test-Path -LiteralPath (Join-Path $wtLink 'vite\package.json') -PathType Leaf) 'test junction does not expose target file'

  $pointsBefore = @(Find-WorktreeReparsePoints -Root $wt)
  Assert-True ($pointsBefore.Count -eq 2) "expected two test reparse points, got $($pointsBefore.Count)"
  $removed = Remove-WorktreeReparsePoints -Root $wt
  Assert-True ($removed -eq 2) "expected two reparse points removed, got $removed"
  Assert-True (Test-Path -LiteralPath (Join-Path $target 'vite\package.json') -PathType Leaf) 'junction target file missing after safe unlink'
  Assert-True (-not [IO.Directory]::Exists($wtLink)) 'root junction still exists after safe unlink'
  Assert-True (-not [IO.Directory]::Exists($nestedLink)) 'nested junction still exists after safe unlink'

  $removeOut = @(& git -C $repo worktree remove --force $wt 2>&1)
  $removeCode = $LASTEXITCODE
  Assert-True ($removeCode -eq 0) "git worktree remove failed after safe unlink: $(($removeOut | Select-Object -First 3) -join ' | ')"
  Assert-True (Test-Path -LiteralPath (Join-Path $target 'vite\package.json') -PathType Leaf) 'junction target file missing after git worktree remove'

  $finishText = [IO.File]::ReadAllText((Join-Path $repoRoot 'scripts\pr-finish.ps1'))
  Assert-True ($finishText.Contains('worktree-cleanup.ps1')) 'pr-finish.ps1 does not dot-source worktree-cleanup.ps1'
  Assert-True ($finishText.Contains('Remove-WorktreeReparsePoints')) 'pr-finish.ps1 does not unlink reparse points before git worktree remove'
  Write-Host 'PASS worktree-cleanup-check: junctions are unlinked before git worktree removal without touching targets' -ForegroundColor Green
} finally {
  if (Test-Path -LiteralPath $testRoot) {
    & git -C $repo worktree remove --force $wt 2>$null | Out-Null
    Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
