# 羊毛团工作台桌面壳：离线开发构建并启动。
# 用法：powershell -ExecutionPolicy Bypass -File desktop\run-dev.ps1
# 只构建不启动：desktop\run-dev.ps1 -BuildOnly
param(
  [switch]$BuildOnly,
  [switch]$Next
)

$ErrorActionPreference = 'Stop'
$desktop = $PSScriptRoot

Write-Host '构建桌面壳（离线，使用本机 cargo 缓存）…'
$targetName = if ($Next) { 'target-next' } else { 'target' }
$targetDir = Join-Path $desktop $targetName
$featureArgs = if ($Next) { @("--features","workbench-next") } else { @() }
cargo build --offline @featureArgs --manifest-path (Join-Path $desktop 'Cargo.toml') --target-dir $targetDir
if ($LASTEXITCODE -ne 0) {
  Write-Error 'cargo 构建失败。'
  exit $LASTEXITCODE
}

$exe = Join-Path $targetDir 'debug\yangmao-ops-shell.exe'
Write-Host "构建完成：$exe"
if (-not $BuildOnly) {
  Write-Host '启动桌面壳…（关闭窗口不影响后台服务）'
  if ($Next) { & $exe --next-dev } else { & $exe }
}
