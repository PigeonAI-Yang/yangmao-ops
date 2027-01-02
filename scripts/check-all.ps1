#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Single deterministic pre-merge gate for yangmao-ops (Poteto harness).
  Runs repo structural guardrails, ESLint, extension syntax & behavior checks,
  TypeScript typecheck + Vite build, Rust clippy, and Rust unit tests.
#>
[CmdletBinding()]
param(
  [switch]$SkipRust
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $root

function Invoke-Step {
  param([string]$Name, [scriptblock]$Action)
  Write-Host "`n==> $Name" -ForegroundColor Cyan
  & $Action
  if ($LASTEXITCODE -ne 0) {
    throw "Gate failed at step: $Name (exit $LASTEXITCODE)"
  }
}

try {
  Invoke-Step '1. Repo structural guardrails + FE-BE contract + UI design-system + anti-tamper gate' {
    node checks/repo-guardrails.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node checks/fe-be-contract-check.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node checks/ui-design-system-check.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node checks/guardrail-tamper-check.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if (-not $env:CI) {
      & (Join-Path $root 'scripts\repo-hygiene-check.ps1')
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    pwsh -NoProfile -NonInteractive -File (Join-Path $root 'checks\repo-hygiene-check-test.ps1')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    pwsh -NoProfile -NonInteractive -File (Join-Path $root 'checks\worktree-cleanup-check.ps1')
  }

  Invoke-Step '2. Browser extension syntax (node --check)' {
    $files = Get-ChildItem browser-extension\*.js
    if ($files.Count -eq 0) { throw 'No extension scripts found' }
    foreach ($f in $files) {
      node --check $f.FullName
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host "PASS syntax: $($files.Count) active extension scripts"
  }

  Invoke-Step '3. Browser extension ESLint (runtime bug rules)' {
    npm run lint:ext
  }

  Invoke-Step '4. Frontend TypeScript typecheck + Vite build + module load check' {
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    npm run build:next
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node checks/ui-module-load-check.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node checks/morning-overview-check.cjs
  }

  Invoke-Step '5. Browser extension behavior tests' {
    $suites = @(
      @('checks/tab-pileup-recovery-20261215.cjs'),
      @('checks/verify-closeout-paths.cjs', 'browser-extension/background.js'),
      @('checks/orphan-sweep-check.cjs'),
      @('checks/verify-x-list-shadow-transport.cjs'),
      @('checks/lane-window-check.cjs'),
      @('checks/night-ssr-signal-check.cjs'),
      @('checks/following-scan-check.cjs'),
      @('checks/growth-ssr-thread-check.cjs'),
      @('checks/growth-injection-timeout-check.cjs'),
      @('checks/follow-close-check.cjs'),
      @('checks/use-and-close-check.cjs'),
      @('checks/x-lists-stoplogic-check.cjs'),
      @('checks/forum-reddit-transport-check.cjs'),
      @('checks/w1-render-transport-check.cjs'),
      @('checks/x-post-metrics-navigation.cjs'),
      @('checks/x-access-stops-check.cjs'),
      @('checks/x-read-activation-check.cjs'),
      @('checks/article-shell.test.cjs'),
      @('tools/x-article-publish/article-blocks.test.mjs'),
      @('checks/file-delivery-convert-check.cjs'),
      @('checks/night-dispatch-check.cjs'),
      @('checks/daily-video-publish-check.cjs'),
      @('checks/wechat-mp-check.cjs'),
      @('checks/x-thread-transport-check.cjs'),
      @('checks/verify-inflight-recovery.cjs', 'browser-extension/background.js'),
      @('checks/extension-boot-contract-check.cjs')
    )
    if (Test-Path 'checks/harness-env/node_modules/jsdom') {
      $suites += ,@('checks/publish-anchor-check.cjs')
      $suites += ,@('checks/relationship-anchor-check.cjs')
      $suites += ,@('checks/shortpost-anchor-check.cjs')
      $suites += ,@('checks/growth-visible-check.cjs')
    }
    foreach ($s in $suites) {
      node @s | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Host "FAIL: $($s[0])" -ForegroundColor Red
        node @s
        exit $LASTEXITCODE
      }
      Write-Host "PASS: $($s[0])"
    }
  }

  Invoke-Step '5a2. WeChat MP publish render/official API unit tests' {
    node --test tools/wechat-mp-publish/render.test.mjs tools/wechat-mp-publish/official-api.test.mjs
  }

  Invoke-Step '5b. Runtime auto-update and deploy pruning tests' {
    pwsh -NoProfile -NonInteractive -File checks/auto-update-runtime-check.ps1
  }

  Invoke-Step '5c. X article quote closeout regression tests' {
    python -X utf8 checks/x-article-quote-closeout-check.py
  }

  Invoke-Step '5d. X article delivery-package import regression tests' {
    python -X utf8 checks/x-article-delivery-import-check.py
  }

  Invoke-Step '5e. X article materialize Windows db path regression tests' {
    python -X utf8 checks/x-article-materialize-db-path-check.py
  }

  if (-not $SkipRust) {
    if (-not $env:CARGO_TARGET_DIR) {
      $sharedTarget = 'J:\PigeonYang\yangmao-ops\target'
      if (Test-Path $sharedTarget) { $env:CARGO_TARGET_DIR = $sharedTarget }
    }

    Invoke-Step '6. Rust clippy (deny correctness/suspicious/await_holding_lock/if_same_then_else)' {
      cargo clippy --locked --bin yangmao-ops
    }

    Invoke-Step '7. Rust server unit tests' {
      cargo test --locked --bin yangmao-ops
    }
  }

  Write-Host "`nALL GATES PASSED." -ForegroundColor Green
} finally {
  Pop-Location
}
