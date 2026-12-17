<#
.SYNOPSIS
Validate an explicitly selected offline Workbench migration package and stage it for the new installer.
Staging never downloads, signs, edits a signed asset, or activates a version.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$SetupPath,
  [Parameter(Mandatory=$true)][string]$ManifestPath,
  [Parameter(Mandatory=$true)][string]$PublicKeyPath,
  [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\Yangmao\Workbench'),
  [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'YangmaoWorkbenchData'),
  [switch]$Stage,
  [switch]$RunSetup
)
$ErrorActionPreference = 'Stop'
function Fail([string]$message) { throw $message }
function Parse-Version([string]$v) {
  if ($v -notmatch '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$') { Fail "invalid version: $v" }
  return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}
function Compare-Version([int[]]$a, [int[]]$b) {
  for ($i=0; $i -lt 3; $i++) { if ($a[$i] -ne $b[$i]) { return [Math]::Sign($a[$i] - $b[$i]) } }
  return 0
}
function Resolve-Installed-Version([string]$root, [string]$dataRoot) {
  $marker = Join-Path $dataRoot 'active-version'
  if (!(Test-Path -LiteralPath $marker -PathType Leaf)) { Fail "active-version marker not found: $marker" }
  $version = ([IO.File]::ReadAllText($marker, [Text.Encoding]::UTF8)).Trim()
  $null = Parse-Version $version
  $workbench = Join-Path $root 'versions' $version 'workbench'
  $bundlePath = Join-Path $workbench 'bundle.json'
  if (!(Test-Path -LiteralPath $bundlePath -PathType Leaf)) { Fail "installed bundle not found: $bundlePath" }
  $bundle = Get-Content -LiteralPath $bundlePath -Raw -Encoding utf8 | ConvertFrom-Json
  if ([string]$bundle.version -ne $version) { Fail "bundle version does not match active-version: $($bundle.version)" }
  if ([string]$bundle.rollback_contract -ne 'workbench-data.v1') { Fail "unsupported rollback contract: $($bundle.rollback_contract)" }
  $hostExe = Join-Path $workbench 'yangmao-ops.exe'
  if (!(Test-Path -LiteralPath $hostExe -PathType Leaf)) { Fail "installed host not found: $hostExe" }
  return [pscustomobject]@{ Version=$version; Bundle=$bundle; HostExe=$hostExe; Workbench=$workbench }
}
foreach ($pair in @(@('SetupPath',$SetupPath),@('ManifestPath',$ManifestPath),@('PublicKeyPath',$PublicKeyPath))) {
  if (!(Test-Path -LiteralPath $pair[1] -PathType Leaf)) { Fail "$($pair[0]) does not exist: $($pair[1])" }
}
$setup = (Resolve-Path -LiteralPath $SetupPath).Path
$manifestPath = (Resolve-Path -LiteralPath $ManifestPath).Path
$keyPath = (Resolve-Path -LiteralPath $PublicKeyPath).Path
if ($RunSetup -and !$Stage) { Fail '-RunSetup requires -Stage' }
if ($setup -eq $manifestPath) { Fail 'Setup and manifest must be distinct files' }
if ((Get-Item -LiteralPath $setup).Length -gt 1GB) { Fail 'Setup exceeds the 1 GiB client limit' }
$manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
if ($manifestBytes.Length -gt 32KB) { Fail 'manifest exceeds the 32 KiB client limit' }
$manifest = [Text.Encoding]::UTF8.GetString($manifestBytes) | ConvertFrom-Json
if (!$manifest.payload_base64 -or !$manifest.signature_base64) { Fail 'manifest is not a signed update envelope' }
$payloadBytes = [Convert]::FromBase64String($manifest.payload_base64)
$signature = [Convert]::FromBase64String($manifest.signature_base64)
if ($signature.Length -ne 64) { Fail 'signature must be 64 bytes' }
$keySource = (Get-Content -LiteralPath $keyPath -Raw).Trim()
$pub = [Convert]::FromBase64String($keySource)
if ($pub.Length -ne 64) { Fail 'public key must be 64 bytes' }
$oid = [Security.Cryptography.Oid]::new('1.2.840.10045.3.1.7')
$ecc = [Security.Cryptography.ECCurve]::CreateFromOid($oid)
$ecdsa = [Security.Cryptography.ECDsa]::Create()
$okImport = $false
foreach ($factory in @(
  { [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve]::CreateFromOid([Security.Cryptography.Oid]::new('1.2.840.10045.3.1.7'))) },
  { [Security.Cryptography.ECDsa]::Create() }
)) {
  try {
    $candidate = & $factory
    $point = [Security.Cryptography.ECPoint]::new()
    $point.X = [byte[]]$pub[0..31]
    $point.Y = [byte[]]$pub[32..63]
    $params = [Security.Cryptography.ECParameters]::new()
    $params.Curve = $ecc
    $params.Q = $point
    $params.D = $null
    $candidate.ImportParameters($params)
    $ecdsa = $candidate
    $okImport = $true
    break
  } catch { if ($candidate) { $candidate.Dispose() } }
}
if (!$okImport) { Fail 'trusted public key is not a valid P-256 point' }
$der = [Security.Cryptography.DSASignatureFormat]::IeeeP1363FixedFieldConcatenation
$ok = $ecdsa.VerifyHash([Security.Cryptography.SHA256]::HashData($payloadBytes), $signature, $der)
if (!$ok) { Fail 'manifest signature rejected by trusted public key' }
$release = [Text.Encoding]::UTF8.GetString($payloadBytes) | ConvertFrom-Json
if ($release.schema_version -ne 1 -or $release.platform -ne 'windows-x64') { Fail 'unsupported signed manifest schema/platform' }
$target = [string]$release.version
$null = Parse-Version $target
if (![Uri]::TryCreate([string]$release.setup_url, [UriKind]::Absolute, [ref]$null)) { Fail 'invalid setup_url' }
$uri = [Uri]$release.setup_url
if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'github.com' -or $uri.Port -ne 443 -or $uri.Fragment) { Fail 'setup_url is not a GitHub HTTPS release asset' }
if ($uri.AbsolutePath -notmatch '^/PigeonAI-Yang/yangmao-ops/releases/download/v[0-9]+\.[0-9]+\.[0-9]+/YangmaoWorkbench-Setup-x64\.exe$') { Fail 'setup_url is not the expected private Workbench release asset' }
if ($uri.AbsolutePath -notlike "*/v$target/*") { Fail 'setup_url version does not match signed manifest version' }
$sha = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sha -ne [string]$release.sha256) { Fail 'setup SHA-256 does not match signed manifest' }
$size = (Get-Item -LiteralPath $setup).Length
if ($size -ne [int64]$release.size) { Fail 'setup size does not match signed manifest' }
$sig = Get-AuthenticodeSignature -LiteralPath $setup
if ($sig.Status -ne 'Valid') { Fail "Authenticode status is $($sig.Status)" }
$by = [pscustomobject]@{
  version=$target; bytes=$size; sha256=$sha; setup_url=$uri.AbsoluteUri
  authenticode_signer=$sig.SignerCertificate.Subject; authenticode_not_after=$sig.SignerCertificate.NotAfter
}
$data = (Resolve-Path -LiteralPath $DataRoot).Path
$installed = Resolve-Installed-Version $InstallRoot $data
if ((Compare-Version (Parse-Version $target) (Parse-Version $installed.Version)) -le 0) {
  Fail "target $target is not newer than installed $($installed.Version)"
}
if ($RunSetup) {
  $expectedRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\Yangmao\Workbench'))
  $actualRoot = [IO.Path]::GetFullPath($InstallRoot)
  if (-not [string]::Equals($actualRoot, $expectedRoot, [StringComparison]::OrdinalIgnoreCase)) {
    Fail 'explicit installation is only allowed in the default program directory'
  }
}
Write-Output ($by | ConvertTo-Json -Compress)
if (!$Stage) { Write-Output 'validation-only; nothing staged or installed'; return }
$versions = Join-Path $InstallRoot 'versions'
$stagedDir = Join-Path $data 'updates' $target
$stagedSetup = Join-Path $stagedDir 'Setup.exe'
$stagedManifest = Join-Path $stagedDir 'release.json'
if (Test-Path -LiteralPath $stagedDir) {
  $existingSetup = Join-Path $stagedDir 'Setup.exe'
  $existingManifest = Join-Path $stagedDir 'release.json'
  if (!(Test-Path -LiteralPath $existingSetup -PathType Leaf) -or !(Test-Path -LiteralPath $existingManifest -PathType Leaf)) {
    Fail "conflicting staged update directory: $stagedDir"
  }
  if ((Get-FileHash -LiteralPath $existingSetup -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sha) { Fail "staged Setup conflicts with selected package: $stagedDir" }
  $stagedBytes = [IO.File]::ReadAllBytes($existingManifest)
  if ($stagedBytes.Length -gt 32KB) { Fail 'staged manifest exceeds the 32 KiB client limit' }
  if ([Convert]::ToBase64String($stagedBytes) -ne [Convert]::ToBase64String($manifestBytes)) { Fail "staged manifest conflicts with selected package: $stagedDir" }
  Write-Output "stage-reused=$stagedDir"
} else {
  New-Item -ItemType Directory -Force -Path $stagedDir | Out-Null
  [IO.File]::Copy($setup, $stagedSetup, $false)
  [IO.File]::Copy($manifestPath, $stagedManifest, $false)
  Write-Output "staged=$stagedDir"
}
if (!$RunSetup) { Write-Output 'staged only; installation not requested'; return }

$targetInstall = Join-Path $versions $target
if (Test-Path -LiteralPath $targetInstall) { Fail "target installation already exists: $targetInstall" }
$expectedHost = Join-Path $targetInstall 'workbench\yangmao-ops.exe'
if ((Get-FileHash -LiteralPath $stagedSetup -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sha) { Fail 'staged Setup bytes differ from the signed package' }
$hold = [IO.File]::Open($stagedSetup, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $setupProcess = Start-Process -FilePath $stagedSetup -ArgumentList /S -WindowStyle Hidden -PassThru -Wait
  if ($setupProcess.ExitCode -ne 0) { Fail "trusted Setup failed with exit $($setupProcess.ExitCode)" }
} finally { $hold.Dispose() }
if (!(Test-Path -LiteralPath $expectedHost -PathType Leaf)) { Fail "Setup did not install trusted host: $expectedHost" }
$bundlePath = Join-Path $targetInstall 'workbench\bundle.json'
$updatePath = Join-Path $targetInstall 'workbench\update.json'
if (!(Test-Path -LiteralPath $bundlePath -PathType Leaf)) { Fail "new bundle manifest not found: $bundlePath" }
if (!(Test-Path -LiteralPath $updatePath -PathType Leaf)) { Fail "new update config not found: $updatePath" }
$bundle = Get-Content -LiteralPath $bundlePath -Raw -Encoding utf8 | ConvertFrom-Json
if ([string]$bundle.version -ne $target) { Fail "new bundle version mismatch: $($bundle.version)" }
if ([string]$bundle.rollback_contract -ne 'workbench-data.v1') { Fail "new rollback contract mismatch: $($bundle.rollback_contract)" }
$config = Get-Content -LiteralPath $updatePath -Raw -Encoding utf8 | ConvertFrom-Json
$manifestUri = [Uri]$config.manifest_url
if ($manifestUri.Scheme -ne 'https' -or $manifestUri.Host -ne 'github.com' -or $manifestUri.Port -ne 443) { Fail 'new update source must use HTTPS github.com' }
if ($manifestUri.AbsolutePath -notmatch '^/PigeonAI-Yang/yangmao-ops/releases/(latest/download/latest\.json|download/v[0-9]+\.[0-9]+\.[0-9]+/latest\.json)$') { Fail 'new update source is not the private Workbench release manifest' }
$activeNow = ([IO.File]::ReadAllText((Join-Path $data 'active-version'), [Text.Encoding]::UTF8)).Trim()
if ($activeNow -ne $installed.Version) { Fail "active-version changed during Setup: $activeNow" }
if ((Compare-Version (Parse-Version $target) (Parse-Version $activeNow)) -le 0) { Fail "target $target is not newer than active $activeNow" }
& $expectedHost activate-installed-migration $activeNow $target
if ($LASTEXITCODE -ne 0) { Fail "new host activation failed with exit $LASTEXITCODE" }
$nowActive = ([IO.File]::ReadAllText((Join-Path $data 'active-version'), [Text.Encoding]::UTF8)).Trim()
if ($nowActive -ne $target) { Fail "activation readback mismatch: active-version is $nowActive" }
Write-Output "installed=$target"
