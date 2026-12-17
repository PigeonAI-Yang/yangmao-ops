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
  [switch]$Install,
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
if ($Install -and !$Stage) { Fail '-Install requires -Stage' }
if ($RunSetup -and !$Stage) { Fail '-RunSetup requires -Stage' }
if ($Install -and $RunSetup) { Fail '-Install and -RunSetup are mutually exclusive' }
if ($setup -eq $manifestPath) { Fail 'Setup and manifest must be distinct files' }
if ((Get-Item -LiteralPath $setup).Length -gt 1GB) { Fail 'Setup exceeds the 1 GiB client limit' }
$manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
if ($manifestBytes.Length -gt 32KB) { Fail 'manifest exceeds the 32 KiB client limit' }
$manifest = [Text.Encoding]::UTF8.GetString($manifestBytes) | ConvertFrom-Json
if (!$manifest.payload_base64 -or !$manifest.signature_base64) { Fail 'manifest is not a signed update envelope' }
$payloadBytes = [Convert]::FromBase64String($manifest.payload_base64)
$signature = [Convert]::FromBase64String($manifest.signature_base64)
if ($signature.Length -ne 64) { Fail 'signature must be 64 bytes' }
$pub = [Convert]::FromBase64String((Get-Content -LiteralPath $keyPath -Raw).Trim())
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
Write-Output ($by | ConvertTo-Json -Compress)
if (!$Stage) { Write-Output 'validation-only; nothing staged or installed'; return }
$versions = Join-Path $InstallRoot 'versions'
$targetDir = Join-Path $versions $target
$stagedDir = Join-Path $data 'updates' $target
if (Test-Path -LiteralPath $stagedDir) { Fail "update staging already exists: $stagedDir" }
New-Item -ItemType Directory -Force -Path $stagedDir | Out-Null
Copy-Item -LiteralPath $setup -Destination (Join-Path $stagedDir 'Setup.exe') -Force
Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $stagedDir 'release.json') -Force
Write-Output "staged=$stagedDir"
if (!$Install -and !$RunSetup) { Write-Output 'staged only; installation not requested'; return }

$targetInstall = Join-Path $versions $target
if (Test-Path -LiteralPath $targetInstall) { Fail "target installation already exists: $targetInstall" }
$host = Join-Path $targetInstall 'yangmao-ops.exe'
$newBundle = Join-Path $targetInstall 'bundle.json'
$newUpdateConfig = Join-Path $targetInstall 'update.json'
if (!(Test-Path -LiteralPath $host -PathType Leaf)) { Fail "trusted new host not found: $host" }
if (!(Test-Path -LiteralPath $newBundle -PathType Leaf)) { Fail "new bundle manifest not found: $newBundle" }
if (!(Test-Path -LiteralPath $newUpdateConfig -PathType Leaf)) { Fail "new update config not found: $newUpdateConfig" }
$bundle = Get-Content -LiteralPath $newBundle -Raw -Encoding utf8 | ConvertFrom-Json
if ([string]$bundle.version -ne $target) { Fail "new bundle version mismatch: $($bundle.version)" }
if ([string]$bundle.rollback_contract -ne 'workbench-data.v1') { Fail "new rollback contract mismatch: $($bundle.rollback_contract)" }
$config = Get-Content -LiteralPath $newUpdateConfig -Raw -Encoding utf8 | ConvertFrom-Json
$manifestUri = [Uri]$config.manifest_url
if ($manifestUri.Scheme -ne 'https' -or $manifestUri.Host -ne 'github.com' -or $manifestUri.Port -ne 443) { Fail 'new update source must use HTTPS github.com' }
if ($manifestUri.AbsolutePath -notmatch '^/PigeonAI-Yang/yangmao-ops/releases/(latest/download/latest\.json|download/v[0-9]+\.[0-9]+\.[0-9]+/latest\.json)$') { Fail 'new update source is not the private Workbench release manifest' }

$lease = Join-Path $data 'installed.lock'
$lock = [IO.File]::Open($lease, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
try {
  if (!$lock.TryLock(1)) { Fail 'installed Workbench is running; migration stopped before activation' }
  $activeNow = ([IO.File]::ReadAllText((Join-Path $data 'active-version'), [Text.Encoding]::UTF8)).Trim()
  if ($activeNow -ne $installed.Version) { Fail "active-version changed during staging: $activeNow" }
  if ((Compare-Version (Parse-Version $target) (Parse-Version $activeNow)) -le 0) { Fail "target $target is not newer than active $activeNow" }
  $result = & $host "--app-root" $targetInstall "--data-root" $data "apply-installed-update" $target
  if ($LASTEXITCODE -ne 0) { Fail "new installed host activation failed with exit $LASTEXITCODE" }
} finally { $lock.Unlock(0); $lock.Dispose() }
Write-Output "installed=$target"
