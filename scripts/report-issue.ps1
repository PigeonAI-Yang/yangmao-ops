#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Unified GitHub Issue reporter for all Yangmaotuan bots and operators.
  Mechanically enforces repo routing (ops vs web), dual Beijing/UTC timestamps,
  basic secret-leak screening, and external-AI-ready self-contained structure.

.EXAMPLE
  pwsh -NoProfile -File J:\PigeonYang\yangmao-ops\scripts\report-issue.ps1 `
    -Target ops -Kind bug -Severity P1 -Module '采集链路' -Role '资料员-资讯采集' `
    -Title 'X 列表采集单认领返回 409' `
    -Summary '提交 6 张采集单后持续 queued，扩展认领失败' `
    -Repro '1. 提交当日 6 列采集单 2. 观察扩展心跳与 claim 响应' `
    -Evidence 'list_transport.error = list_intake_http_409 (next_id=83)' `
    -Expected '扩展重新配对后自动同步受管实例身份，正常认领采集单'
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('ops', 'web')][string]$Target,
  [ValidateSet('bug', 'feature')][string]$Kind = 'bug',
  [ValidateSet('P0', 'P1', 'P2')][string]$Severity = 'P1',
  [Parameter(Mandatory)][string]$Module,
  [Parameter(Mandatory)][string]$Role,
  [Parameter(Mandatory)][string]$Title,
  [Parameter(Mandatory)][string]$Summary,
  [string]$Repro = '',
  [Parameter(Mandatory)][string]$Evidence,
  [string]$RootCause = '待外部 AI 定位',
  [Parameter(Mandatory)][string]$Expected,
  [string]$Acceptance = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$repoMap = @{
  ops = 'PigeonAI-Yang/yangmao-ops'
  web = 'PigeonAI-Yang/yangmao-operations'
}
$repo = $repoMap[$Target]

# Basic secret-leak guard before pushing anything to GitHub Issues
$allText = @($Title, $Summary, $Repro, $Evidence, $RootCause, $Expected, $Acceptance) -join "`n"
$secretPatterns = @(
  'ghp_[A-Za-z0-9]{20,}',
  'github_pat_[A-Za-z0-9_]{20,}',
  'sk-[A-Za-z0-9]{20,}',
  'auth_token=[A-Za-z0-9]{16,}',
  'ct0=[A-Za-z0-9]{16,}',
  'Bearer\s+[A-Za-z0-9._-]{24,}'
)
foreach ($pat in $secretPatterns) {
  if ($allText -match $pat) {
    throw "Refused to create GitHub issue: detected potential secret/token matching '$pat'. Redact before reporting."
  }
}

if ($Kind -eq 'bug' -and [string]::IsNullOrWhiteSpace($Repro)) {
  throw "Bug reports require -Repro (minimum deterministic reproduction steps)."
}

$utc = (Get-Date).ToUniversalTime()
$bj = $utc.AddHours(8)
$stamp = "北京时间 $($bj.ToString('yyyy-MM-dd HH:mm:ss')) +08:00 ($($utc.ToString('yyyy-MM-ddTHH:mm:ssZ')))"

$prefix = if ($Kind -eq 'bug') {
  if ($Target -eq 'web') { '[Bug][官网] ' } else { '[Bug] ' }
} else {
  if ($Target -eq 'web') { '[Feat][官网] ' } else { '[Feat] ' }
}
$fullTitle = if ($Title.StartsWith('[')) { $Title } else { "$prefix$Title" }

$defaultGates = if ($Target -eq 'ops') {
  @(
    '- [ ] 新增或补充自动化回归测试（测试 DB 仅使用内存库或 OS 临时目录，严禁污染 `state/`）',
    '- [ ] 全量本地门禁通过：`pwsh -NoProfile -File scripts/check-all.ps1` 与云端 CI 全绿',
    '- [ ] 如涉及前端，严格遵守 `--ds-*` token 并验证 Light/Dark 双主题；禁止削弱 `checks/` 或 `.github/workflows/` 门禁'
  ) -join "`n"
} else {
  @(
    '- [ ] `npm run check`（`tsc --noEmit`）0 错误通过',
    '- [ ] 桌面端与手机端（390px）实测无布局错乱、无控制台报错',
    '- [ ] 保持 `SALES_ENABLED=false`，不破坏既有 D1 迁移与静态资源'
  ) -join "`n"
}

$extraAcceptance = if ([string]::IsNullOrWhiteSpace($Acceptance)) { '' } else { "$Acceptance`n" }
$reproSection = if ([string]::IsNullOrWhiteSpace($Repro)) { '' } else { "## 复现步骤`n$Repro`n`n" }

$body = @"
> **面向外部 AI 接单自包含工单** · 目标仓库：``$repo`` · 提单岗位：$Role · 级别：$Severity · 模块：$Module
> 发生/提交时间：$stamp

## 问题现象与影响范围
$Summary

$reproSection## 脱敏实盘证据
$Evidence

## 根因初判与相关代码路径
$RootCause

## 期望行为与可机检验收标准（Definition of Done）
- [ ] 期望行为：$Expected
$extraAcceptance$defaultGates
"@

if ($DryRun) {
  Write-Host "=== DRY-RUN: Target=$repo ===" -ForegroundColor Cyan
  Write-Host "Title: $fullTitle" -ForegroundColor Yellow
  Write-Host $body
  exit 0
}

$tmp = Join-Path $env:TEMP ("ym-issue-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + ".md")
try {
  [IO.File]::WriteAllText($tmp, $body, [Text.UTF8Encoding]::new($false))
  gh issue create --repo $repo --title $fullTitle --body-file $tmp
  if ($LASTEXITCODE -ne 0) { throw "gh issue create failed ($LASTEXITCODE)" }
} finally {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
