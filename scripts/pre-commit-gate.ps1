#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Fast (<5s) automatic Git pre-commit gate for yangmao-ops.
  Runs automatically on every local commit when core.hooksPath=.githooks is set.
  Full Rust clippy + Rust tests + 15 extension suites run in scripts/check-all.ps1 and GitHub CI.
#>
$ErrorActionPreference = 'Stop'
$root = (git rev-parse --show-toplevel).Trim()
Push-Location $root

try {
  node checks/repo-guardrails.cjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  node checks/fe-be-contract-check.cjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  node checks/ui-design-system-check.cjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  $staged = git diff --cached --name-only
  if (-not $staged) { exit 0 }

  $extTouched = @($staged | Where-Object { $_ -match '^browser-extension/.*\.js$' })
  if ($extTouched.Count -gt 0) {
    foreach ($f in $extTouched) {
      if (Test-Path $f) {
        node --check $f
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
      }
    }
    if (Test-Path 'node_modules/.bin/eslint.cmd') {
      & 'node_modules/.bin/eslint.cmd' @extTouched
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
  }

  $uiTouched = @($staged | Where-Object { $_ -match '^(ui|workbench-next)/.*\.(ts|tsx)$' })
  if ($uiTouched.Count -gt 0 -and (Test-Path 'node_modules/.bin/tsc.cmd')) {
    & 'node_modules/.bin/tsc.cmd' --noEmit
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
} finally {
  Pop-Location
}
