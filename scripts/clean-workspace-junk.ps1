#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Safe allowlist-based sweeper for gitignored disk-bloat leftovers in yangmao-ops.
  Strictly preserves live ops.sqlite3* and active state/runtime/workbench files.
  Use -DryRun to preview what would be removed.
#>
[CmdletBinding()]
param(
  [string]$MainRepo = 'J:\PigeonYang\yangmao-ops',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Remove-SafePath([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return }
  if ($DryRun) {
    Write-Host "[DRY-RUN] would remove: $p" -ForegroundColor Yellow
    return
  }
  $item = Get-Item -LiteralPath $p -Force
  if ($item.PSIsContainer) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      cmd /c rmdir "`"$p`"" | Out-Null
      return
    }
    Get-ChildItem -LiteralPath $p -Directory -Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
      Sort-Object { $_.FullName.Length } -Descending |
      ForEach-Object { cmd /c rmdir "`"$($_.FullName)`"" | Out-Null }
    Remove-Item -LiteralPath $p -Recurse -Force
  } else {
    Remove-Item -LiteralPath $p -Force
  }
}

$count = 0
$stateDir = Join-Path $MainRepo 'state'
if (Test-Path -LiteralPath $stateDir) {
  $stateAllow = @('ops.sqlite3','ops.sqlite3-wal','ops.sqlite3-shm','ops.task-clock.lock','ops.workbench-serving.lock','article-shell','article-auto-dispatch','runtime','verification')
  Get-ChildItem -LiteralPath $stateDir -Force | Where-Object { $stateAllow -notcontains $_.Name } | ForEach-Object {
    Remove-SafePath $_.FullName; $count++
  }

  $rtDir = Join-Path $stateDir 'runtime'
  if (Test-Path -LiteralPath $rtDir) {
    $rtAllow = @('workbench','tx-slow.log')
    Get-ChildItem -LiteralPath $rtDir -Force | Where-Object { $rtAllow -notcontains $_.Name } | ForEach-Object {
      Remove-SafePath $_.FullName; $count++
    }

    $wbDir = Join-Path $rtDir 'workbench'
    if (Test-Path -LiteralPath $wbDir) {
      $wbAllow = @('yangmao-ops.exe','assets','host','host.config.json','desktop','watchdog')
      Get-ChildItem -LiteralPath $wbDir -Force | Where-Object { $wbAllow -notcontains $_.Name } | ForEach-Object {
        Remove-SafePath $_.FullName; $count++
      }
    }
  }
}

Get-ChildItem -LiteralPath (Join-Path $MainRepo 'checks') -Filter '*.sqlite3*' -Force -ErrorAction SilentlyContinue | ForEach-Object {
  Remove-SafePath $_.FullName; $count++
}
Get-ChildItem -LiteralPath (Join-Path $MainRepo 'desktop') -Directory -Filter 'target*' -Force -ErrorAction SilentlyContinue | ForEach-Object {
  Remove-SafePath $_.FullName; $count++
}
$harnessDump = Join-Path $MainRepo 'tools\x-article-publish\harness-cover'
if (Test-Path -LiteralPath $harnessDump) {
  Get-ChildItem -LiteralPath $harnessDump -Recurse -File -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -ge 20MB -or $_.Name -match '\.sqlite3' } |
    ForEach-Object { Remove-SafePath $_.FullName; $count++ }
}
foreach ($sub in @('tools','skills')) {
  $sp = Join-Path $MainRepo $sub
  if (Test-Path -LiteralPath $sp) {
    Get-ChildItem -LiteralPath $sp -Recurse -File -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '\.bak' } |
      ForEach-Object { Remove-SafePath $_.FullName; $count++ }
  }
}

if ($DryRun) {
  Write-Host "DRY-RUN complete: $count item(s) eligible for cleanup." -ForegroundColor Cyan
} else {
  Write-Host "PASS clean-workspace-junk: removed $count stale item(s)." -ForegroundColor Green
}
