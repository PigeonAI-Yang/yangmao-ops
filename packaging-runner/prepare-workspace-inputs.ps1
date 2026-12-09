# prepare-workspace-inputs.ps1 — copy operator inputs (seed/runtime/site/redist) into stage layout.
param(
  [Parameter(Mandatory=$true)][string]$Stage,
  [Parameter(Mandatory=$true)][string]$Inputs
)
$ErrorActionPreference = "Stop"
$wb = Join-Path $Stage "workbench"
New-Item -ItemType Directory -Force -Path $wb | Out-Null

function Copy-Tree($from, $to) {
  if (-not (Test-Path -LiteralPath $from)) { throw "input missing: $from" }
  if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }
  New-Item -ItemType Directory -Force -Path (Split-Path $to -Parent) | Out-Null
  Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
}

Copy-Tree (Join-Path $Inputs "seed")    (Join-Path $wb "seed")
Copy-Tree (Join-Path $Inputs "runtime") (Join-Path $wb "runtime")
Copy-Tree (Join-Path $Inputs "site")    (Join-Path $wb "site")
Copy-Tree (Join-Path $Inputs "redist")  (Join-Path $Stage "redist")

$checks = @(
  (Join-Path $wb "seed\ops.sqlite3"),
  (Join-Path $wb "runtime\python.exe"),
  (Join-Path $wb "site\docs\operations"),
  (Join-Path $Stage "redist\MicrosoftEdgeWebView2RuntimeInstallerX64.exe")
)
$missing = @($checks | Where-Object { -not (Test-Path -LiteralPath $_) })
if ($missing.Count -gt 0) { throw "workspace inputs incomplete: $($missing -join ', ')" }
$sha = [System.Security.Cryptography.SHA256]::Create()
$fs = [System.IO.File]::OpenRead((Join-Path $wb "seed\ops.sqlite3"))
$sum = [System.BitConverter]::ToString($sha.ComputeHash($fs)).Replace("-", "")
$fs.Dispose()
Write-Host "workspace inputs staged, seed sha256 $sum"