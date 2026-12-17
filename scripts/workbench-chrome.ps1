[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Status')][string]$Action,
    [int]$StartupTimeoutSeconds,
    [int]$StartupProbeMilliseconds,
    [int]$HealthTimeoutSeconds
)

$ErrorActionPreference = 'Stop'
$binary = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Google/Chrome/Application/chrome.exe'
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Google/Chrome/User Data'
$policy = @('--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-renderer-backgrounding')
$startUrl = 'http://127.0.0.1:8774/browser-extension'

function Read-Browser {
    $state = Get-Content -LiteralPath (Join-Path $data 'Local State') -Raw -Encoding UTF8 | ConvertFrom-Json
    $profiles = @($state.profile.info_cache.PSObject.Properties | Where-Object { $_.Name -match '^(Default|Profile [0-9]+)$' })
    if ($profiles.Count -ne 1 -or $profiles[0].Name -ne $state.profile.last_used -or
        !(Test-Path -LiteralPath (Join-Path $data (Join-Path $profiles[0].Name 'Preferences')) -PathType Leaf)) {
        throw 'The existing workbench Chrome profile is not uniquely identified.'
    }
    $profile = $profiles[0].Name
    $running = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
        $_.CommandLine -notmatch '(?:^|\s)--type=' -and $_.SessionId -eq (Get-Process -Id $PID).SessionId
    })
    $matches = @($running | Where-Object {
        $command = $_.CommandLine
        $_.ExecutablePath -eq $binary -and $command -notmatch '(?:^|\s)--(?:user-data-dir|remote-debugging-port)(?:=|\s)' -and
        $command -match ('(?:^|\s)"?--profile-directory=' + [regex]::Escape($profile) + '"?(?:\s|$)') -and
        @($policy | Where-Object { $command -notmatch ('(?:^|\s)"?' + [regex]::Escape($_) + '"?(?:\s|$)') }).Count -eq 0
    })
    $managedPid = $null
    if ($matches.Count -eq 1) { $managedPid = $matches[0].ProcessId }
    [pscustomobject]@{ profile=$profile; profile_name=$profiles[0].Value.name; process_count=$running.Count;
        managed=($running.Count -eq 1 -and $matches.Count -eq 1); pid=$managedPid; flags=$policy }
}

if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'The installed Chrome binary could not be found.' }
$current = Read-Browser
if ($Action -eq 'Status' -or $current.managed) { $current; return }
if ($current.process_count) { throw 'Chrome is already running with another launch configuration. Close it normally before starting the workbench browser.' }
$defaults = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'workbench-chrome-watchdog.json') -Raw | ConvertFrom-Json
if (!$PSBoundParameters.ContainsKey('StartupTimeoutSeconds')) { $StartupTimeoutSeconds = $defaults.startup_timeout_seconds }
if (!$PSBoundParameters.ContainsKey('StartupProbeMilliseconds')) { $StartupProbeMilliseconds = $defaults.startup_probe_milliseconds }
if (!$PSBoundParameters.ContainsKey('HealthTimeoutSeconds')) { $HealthTimeoutSeconds = $defaults.health_timeout_seconds }
$health = Invoke-WebRequest -Uri $startUrl -TimeoutSec $HealthTimeoutSeconds
if ($health.StatusCode -ne 200) { throw 'The workbench extension maintenance page is unavailable.' }
$info = [Diagnostics.ProcessStartInfo]::new($binary)
# 2026-12-11 站长严令:拉起浏览器不得再打开扩展维护页或任何多余页面,启动不传 URL。
$args = @("--profile-directory=$($current.profile)") + $policy
foreach ($arg in $args) {
    [void]$info.ArgumentList.Add($arg)
}
[Diagnostics.Process]::Start($info).Dispose()
$end = (Get-Date).AddSeconds($StartupTimeoutSeconds)
do {
    $current = Read-Browser
    if ($current.managed) { $current; return }
    if ($current.process_count -gt 1) { throw 'More than one Chrome browser process appeared; no additional launch attempted.' }
    Start-Sleep -Milliseconds $StartupProbeMilliseconds
} while ((Get-Date) -lt $end)
throw 'Chrome did not read back as the managed instance; no additional launch attempted.'
