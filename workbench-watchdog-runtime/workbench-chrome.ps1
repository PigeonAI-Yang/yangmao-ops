[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Status')][string]$Action,
    [int]$StartupTimeoutSeconds,
    [int]$StartupProbeMilliseconds,
    [int]$HealthTimeoutSeconds
)

$ErrorActionPreference = 'Stop'
$launchConfig = Join-Path $PSScriptRoot 'workbench-chrome-launch.json'
$config = Get-Content -LiteralPath $launchConfig -Raw -Encoding UTF8 | ConvertFrom-Json
$policy = @('--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-renderer-backgrounding')
$runtime = Join-Path (Split-Path $PSScriptRoot -Parent) 'state/runtime/workbench'
$profileRoot = [IO.Path]::GetFullPath((Join-Path $runtime 'chrome-profiles'))
$ownershipPath = Join-Path $runtime 'host/chrome-watchdog/launcher-owner.json'

function Local-Path([string]$value) {
    if ($value -notmatch '^[A-Za-z]:[\\/]') { throw 'Expected an absolute local path.' }
    [IO.Path]::GetFullPath($value).TrimEnd('\','/')
}

$data = Local-Path $config.data_dir
# 2026-12-05 站长指令：受管 Chrome 直接使用默认配置。登录态由 Chrome v20
# app-bound 加密绑定原配置目录，文件复制迁移不可行，故放行默认目录。
$defaultUserData = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Google/Chrome/User Data')).TrimEnd('\','/')
$isDefaultProfile = ($data -ieq $defaultUserData)
if (!$isDefaultProfile -and !$data.StartsWith($profileRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The managed Chrome directory must be under state/runtime/workbench/chrome-profiles.'
}
$folder = [IO.DirectoryInfo]::new($data)
while ($folder -and $folder.FullName -ine (Split-Path $PSScriptRoot -Parent)) {
    $entry = Get-Item -LiteralPath $folder.FullName -Force -ErrorAction SilentlyContinue
    if ($entry -and (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw 'The managed Chrome directory cannot use a file or a junction in its path.'
    }
    $folder = $folder.Parent
}
$binary = if ($config.browser_exe) { Local-Path $config.browser_exe } else {
    Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Google/Chrome/Application/chrome.exe'
}
if (!(Test-Path -LiteralPath $binary -PathType Leaf) -or [IO.Path]::GetFileName($binary) -ine 'chrome.exe') {
    throw 'The configured Chrome executable could not be found.'
}
$startUrl = [uri]$config.start_url
if (!$startUrl.IsAbsoluteUri -or $startUrl.Scheme -ne 'http' -or $startUrl.Host -ne '127.0.0.1' -or
    $startUrl.AbsolutePath -cne '/browser-extension' -or $startUrl.Query -or $startUrl.Fragment -or $startUrl.UserInfo) {
    throw 'Expected a local 127.0.0.1 workbench maintenance URL.'
}

if (!('Yangmao.ChromeCommandLine' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace Yangmao {
    public static class ChromeCommandLine {
        [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern IntPtr CommandLineToArgvW(string command, out int count);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr address);
        public static string[] Parse(string command) {
            var args = CommandLineToArgvW(command, out int count);
            if (args == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                var result = new string[count];
                for (int i=0; i<count; i++)
                    result[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, i * IntPtr.Size));
                return result;
            } finally { LocalFree(args); }
        }
    }
}
'@
}

$session = (Get-Process -Id $PID).SessionId
function Read-Ownership {
    if (!(Test-Path -LiteralPath $ownershipPath -PathType Leaf)) { return }
    try { Get-Content -LiteralPath $ownershipPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return }
}
function Matches-Launch($proc, $ownership) {
    if ($null -eq $ownership -or $ownership.pid -ne $proc.ProcessId -or
        $ownership.data_dir -ine $data -or $ownership.browser_exe -ine $binary) { return $false }
    try {
        $candidate = Get-Process -Id $proc.ProcessId -ErrorAction Stop
        try {
            $candidate.StartTime.ToUniversalTime().Ticks.ToString() -ceq $ownership.started_utc_ticks
        } finally { $candidate.Dispose() }
    } catch { $false }
}
function Read-Browser {
    $ownership = Read-Ownership
    $occupants = @()
    $managedCandidates = @()
    foreach ($proc in Get-CimInstance Win32_Process -Filter "Name='chrome.exe'") {
        if (!$proc.CommandLine) {
            if ($proc.SessionId -eq $session) { $occupants += $proc }
            continue
        }
        $argList = [Yangmao.ChromeCommandLine]::Parse($proc.CommandLine)
        if ($argList -match '^--type(?:=|$)') { continue }
        $dirs = @()
        for ($i = 1; $i -lt $argList.Count; $i++) {
            $arg = $argList[$i]
            if ($arg -match '^--user-data-dir=(.*)$') { $dirs += $Matches[1] }
            elseif ($arg -eq '--user-data-dir' -and $i+1 -lt $argList.Count) { $dirs += $argList[$i+1] }
        }
        $same = @($dirs | Where-Object {
            try { (Local-Path $_) -ieq $data } catch { $false }
        })
        if (!$same.Count) { continue }
        $occupants += $proc
        if ($dirs.Count -eq 1 -and $proc.SessionId -eq $session -and $proc.ExecutablePath -ieq $binary -and
            !($argList -match '^--remote-debugging-(port|pipe)(?:=|$)') -and
            !($policy | Where-Object { $_ -cnotin $argList }) -and (Matches-Launch $proc $ownership)) {
            $managedCandidates += $proc
        }
    }
    $owned = $occupants.Count -eq 1 -and $managedCandidates.Count -eq 1
    [pscustomobject]@{ process_count=$occupants.Count; managed=$owned; pid=if($owned){$managedCandidates[0].ProcessId}else{$null} }
}

$current = Read-Browser
if ($Action -eq 'Status' -or $current.managed) { $current; return }
if ($current.process_count) { throw 'The dedicated directory may already be in use; no launch attempted.' }
$defaults = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'workbench-chrome-watchdog.json') -Raw | ConvertFrom-Json
if (!$PSBoundParameters.ContainsKey('StartupTimeoutSeconds')) { $StartupTimeoutSeconds = $defaults.startup_timeout_seconds }
if (!$PSBoundParameters.ContainsKey('StartupProbeMilliseconds')) { $StartupProbeMilliseconds = $defaults.startup_probe_milliseconds }
if (!$PSBoundParameters.ContainsKey('HealthTimeoutSeconds')) { $HealthTimeoutSeconds = $defaults.health_timeout_seconds }
$health = Invoke-WebRequest -Uri $startUrl -NoProxy -MaximumRedirection 0 -TimeoutSec $HealthTimeoutSeconds
if ($health.StatusCode -ne 200) { throw 'The workbench extension maintenance page is unavailable.' }

$argsForChrome = @("--user-data-dir=$data", '--no-first-run', '--no-default-browser-check') + $policy
if ($config.fixture_extension) {
    if ($startUrl.Port -eq 8774) { throw 'Fixture extensions cannot run against port 8774.' }
    $extension = Local-Path $config.fixture_extension
    if (!(Test-Path -LiteralPath (Join-Path $extension 'manifest.json') -PathType Leaf)) { throw 'Missing fixture extension.' }
    $argsForChrome += @("--disable-extensions-except=$extension", "--load-extension=$extension",
        '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
}
New-Item -ItemType Directory -Path $data -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path $ownershipPath -Parent) -Force | Out-Null
$info = [Diagnostics.ProcessStartInfo]::new($binary)
foreach ($arg in $argsForChrome + @('--new-window',$startUrl.AbsoluteUri)) { $info.ArgumentList.Add($arg) }
$launched = [Diagnostics.Process]::Start($info)
try {
    $receipt = @{pid=$launched.Id; started_utc_ticks=$launched.StartTime.ToUniversalTime().Ticks.ToString();
                 data_dir=$data; browser_exe=$binary} | ConvertTo-Json -Compress
    $pendingOwnership = "$ownershipPath.$PID.pending"
    [IO.File]::WriteAllText($pendingOwnership,$receipt,[Text.UTF8Encoding]::new($false))
    [IO.File]::Move($pendingOwnership,$ownershipPath,$true)
} finally { $launched.Dispose() }
$end = (Get-Date).AddSeconds($StartupTimeoutSeconds)
do {
    $current = Read-Browser
    if ($current.managed) { $current; return }
    if ($current.process_count -gt 1) { throw 'More than one candidate occupied the dedicated directory.' }
    Start-Sleep -Milliseconds $StartupProbeMilliseconds
} while ((Get-Date) -lt $end)
throw 'Chrome did not read back using the dedicated directory.'
