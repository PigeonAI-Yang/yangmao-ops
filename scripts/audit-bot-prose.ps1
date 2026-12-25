#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Poteto prose-bloat & anti-rebound auditor for the 12 Yangmaotuan bots and shared skills.
  Exits non-zero if any bot MEMORY.md rebounds past budget or accumulates shift diaries,
  or if yangmao-web/skills contains backup/cache junk.
#>
$ErrorActionPreference = 'Stop'

$botsRoot = 'C:\Users\yangda01\.orca\bots'
$skillsRoot = 'J:\PigeonYang\yangmao-web\skills'
$ymtBots = @('ymt-ceo','bot','bot-2','bot-3','bot-4','bot-5','bot-6','bot-7','bot-8','ui','bot-10','bot-11')

$maxBytes = 16384
$maxLines = 45
$diaryPattern = '23:45 班实证|晨采实证（|晚间收束.*结案|班实证（item|收口实证（|补缺实证（'

$failures = [System.Collections.Generic.List[string]]::new()
$totalBytes = 0

foreach ($b in $ymtBots) {
  $memPath = Join-Path $botsRoot "$b\MEMORY.md"
  if (-not (Test-Path $memPath)) { continue }
  $bytes = (Get-Item $memPath).Length
  $totalBytes += $bytes
  $lines = Get-Content $memPath | Where-Object { $_.Trim() -ne '' -and $_.Trim() -ne '# Memory' -and $_.Trim() -notmatch '^## ' }
  if ($bytes -gt $maxBytes) {
    $failures.Add("[$b] MEMORY.md exceeds ${maxBytes}B budget (actual: ${bytes}B)")
  }
  if ($lines.Count -gt $maxLines) {
    $failures.Add("[$b] MEMORY.md exceeds ${maxLines} facts budget (actual: $($lines.Count))")
  }
  foreach ($l in $lines) {
    if ($l -match $diaryPattern) {
      $snippet = if ($l.Length -gt 60) { $l.Substring(0, 60) + '...' } else { $l }
      $failures.Add("[$b] Shift/item diary leaked into MEMORY.md: $snippet")
    }
  }
}

if (Test-Path $skillsRoot) {
  $junk = Get-ChildItem $skillsRoot -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '\.bak|__pycache__|\.pyc$|\.tmp$|^\.item\d+-backup' }
  foreach ($j in $junk) {
    $failures.Add("[shared-skills] Forbidden backup/cache artifact in yangmao-web/skills: $($j.FullName)")
  }
}

if ($failures.Count -gt 0) {
  Write-Host "FAIL audit-bot-prose ($($failures.Count) violation(s)):" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  $f" -ForegroundColor Red }
  exit 1
}

Write-Host "PASS audit-bot-prose: 12 Yangmaotuan bots clean (total MEMORY.md = $totalBytes B, 0 diary leaks, 0 shared-skills junk)" -ForegroundColor Green
