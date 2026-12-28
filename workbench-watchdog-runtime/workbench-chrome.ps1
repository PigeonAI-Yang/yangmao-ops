[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Status','Stop')][string]$Action,
    [int]$StartupTimeoutSeconds,
    [int]$StartupProbeMilliseconds,
    [int]$HealthTimeoutSeconds,
    [int]$StopTimeoutSeconds = 10,
    [string]$RuntimeRoot = ''
)

$ErrorActionPreference = 'Stop'
$launchConfig = Join-Path $PSScriptRoot 'workbench-chrome-launch.json'
$config = Get-Content -LiteralPath $launchConfig -Raw -Encoding UTF8 | ConvertFrom-Json
$policy = @('--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-renderer-backgrounding')
$runtime = if ($RuntimeRoot) {
    $RuntimeRoot
} else {
    $parentDir = Split-Path $PSScriptRoot -Parent
    $siblingWb = Join-Path $parentDir 'workbench'
    if (Test-Path -LiteralPath (Join-Path $siblingWb 'host') -PathType Container) {
        $siblingWb
    } elseif (Test-Path -LiteralPath (Join-Path $parentDir 'host') -PathType Container) {
        $parentDir
    } else {
        Join-Path $parentDir 'state/runtime/workbench'
    }
}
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
    throw 'The managed Chrome directory must be under the runtime chrome-profiles directory.'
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
        # Chrome omits --user-data-dir whenever it runs on the canonical default
        # User Data directory (including taskbar shortcuts like --source-shortcut-location=taskbar).
        # Always count any default-profile Chrome process as an occupant so the
        # watchdog never fires blind retry launches that spawn duplicate blank windows.
        $usesDefaultDataDir = $isDefaultProfile -and $dirs.Count -eq 0
        $defaultInvocation = $usesDefaultDataDir -and
            ($argList -contains '--profile-directory=Default')
        if ($usesDefaultDataDir) { $same = @($true) }
        if (!$same.Count) { continue }
        $occupants += $proc
        $dirShapeOk = if ($isDefaultProfile) { $dirs.Count -le 1 } else { $dirs.Count -eq 1 }
        $profileShapeOk = if ($isDefaultProfile) { $defaultInvocation } else { $true }
        $ownershipOk = if ($isDefaultProfile) {
            # The default Chrome profile can be restarted by the OS or by the
            # user without retaining the old PID receipt.  Its executable,
            # profile and launch policy are the stable identity; requiring the
            # stale receipt made every ordinary restart look unmanaged.
            $true
        } else { Matches-Launch $proc $ownership }
        if ($dirShapeOk -and $profileShapeOk -and $proc.SessionId -eq $session -and $proc.ExecutablePath -ieq $binary -and
            !($argList -match '^--remote-debugging-(port|pipe)(?:=|$)') -and
            !($policy | Where-Object { $_ -cnotin $argList }) -and $ownershipOk) {
            $managedCandidates += $proc
        }
    }
    $owned = $occupants.Count -eq 1 -and $managedCandidates.Count -eq 1
    [pscustomobject]@{ process_count=$occupants.Count; managed=$owned; pid=if($owned){$managedCandidates[0].ProcessId}else{$null} }
}

$current = Read-Browser
if ($Action -eq 'Stop') {
    if (!($current.managed -eq $true -and [long]$current.pid -gt 0)) {
        if ($current.process_count -gt 0 -or $current.managed) {
            throw 'Chrome occupancy is ambiguous; refusing to stop anything.'
        }
        [pscustomobject]@{ stopped=$false; already_absent=$true; prior_pid=$null; forced=$false; process_count=0; managed=$false; pid=$null }
        return
    }
    $priorPid = [long]$current.pid
    $proc = Get-Process -Id $priorPid -ErrorAction Stop
    $closeRequested = $false
    try { $closeRequested = [bool]$proc.CloseMainWindow() } catch { $closeRequested = $false }
    $deadline = (Get-Date).AddSeconds([Math]::Max(1, $StopTimeoutSeconds))
    while ((Get-Date) -lt $deadline) {
        try { if ($proc.HasExited) { break } } catch { break }
        Start-Sleep -Milliseconds 200
    }
    $forced = $false
    $stillRunning = $false
    try { $stillRunning = -not $proc.HasExited } catch { $stillRunning = $false }
    if ($stillRunning) {
        Stop-Process -Id $priorPid -Force -ErrorAction Stop
        $forced = $true
        $forceDeadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $forceDeadline) {
            if (!(Get-Process -Id $priorPid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 200
        }
    }
    if (Get-Process -Id $priorPid -ErrorAction SilentlyContinue) {
        throw "Managed Chrome process $priorPid did not exit; refusing to report activation."
    }
    # 主进程退出后，Chrome 的子进程/正在退出的进程还会短暂留在进程表里（命令行读不到时按占用计），
    # 单次读回会把刚杀完的换装误判为“仍被占用”。在 watchdog 重新拉起（restart_delay 之后）前
    # 最多再等 1.5 秒让残留退出；仍被占用才拒绝。
    $after = Read-Browser
    $settle = (Get-Date).AddMilliseconds(1500)
    while ($after.process_count -ne 0 -and (Get-Date) -lt $settle) {
        Start-Sleep -Milliseconds 200
        $after = Read-Browser
    }
    if ($after.process_count -ne 0) {
        throw "A Chrome browser process still occupies the managed profile; refusing to report activation. $($after | ConvertTo-Json -Compress)"
    }
    [pscustomobject]@{ stopped=$true; already_absent=$false; prior_pid=$priorPid; forced=$forced;
        close_main_window_requested=$closeRequested; process_count=$after.process_count; managed=$after.managed; pid=$after.pid }
    return
}
if ($Action -eq 'Status' -or $current.managed) { $current; return }
if ($current.process_count) { throw 'The dedicated directory may already be in use; no launch attempted.' }
$defaults = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'workbench-chrome-watchdog.json') -Raw | ConvertFrom-Json
if (!$PSBoundParameters.ContainsKey('StartupTimeoutSeconds')) { $StartupTimeoutSeconds = $defaults.startup_timeout_seconds }
if (!$PSBoundParameters.ContainsKey('StartupProbeMilliseconds')) { $StartupProbeMilliseconds = $defaults.startup_probe_milliseconds }
if (!$PSBoundParameters.ContainsKey('HealthTimeoutSeconds')) { $HealthTimeoutSeconds = $defaults.health_timeout_seconds }
$health = Invoke-WebRequest -Uri $startUrl -NoProxy -MaximumRedirection 0 -TimeoutSec $HealthTimeoutSeconds
if ($health.StatusCode -ne 200) { throw 'The workbench extension maintenance page is unavailable.' }

$argsForChrome = @()
if ($isDefaultProfile) {
    # Do not pass --user-data-dir for Chrome's canonical default profile: it
    # is omitted from the process command line and must be matched that way.
    $argsForChrome += '--profile-directory=Default'
} else {
    $argsForChrome += "--user-data-dir=$data"
}
$argsForChrome += @('--no-first-run', '--no-default-browser-check', '--disable-features=Translate') + $policy
if ($config.fixture_extension) {
    if ($startUrl.Port -eq 8774) { throw 'Fixture extensions cannot run against port 8774.' }
    $extension = Local-Path $config.fixture_extension
    if (!(Test-Path -LiteralPath (Join-Path $extension 'manifest.json') -PathType Leaf)) { throw 'Missing fixture extension.' }
    $argsForChrome += @("--disable-extensions-except=$extension", "--load-extension=$extension",
        '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
}
New-Item -ItemType Directory -Path $data -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path $ownershipPath -Parent) -Force | Out-Null
# 2026-12-11 站长严令治理「恢复未正常关闭的窗口」弹窗:拉起前把崩溃标记改写为正常退出。
try {
    $prefPath = Join-Path (Join-Path $data 'Default') 'Preferences'
    if (Test-Path -LiteralPath $prefPath -PathType Leaf) {
        $prefJson = Get-Content -LiteralPath $prefPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $dirty = $false
        if ($prefJson.profile -and $prefJson.profile.PSObject.Properties['exit_type'] -and $prefJson.profile.exit_type -ne 'Normal') {
            $prefJson.profile.exit_type = 'Normal'; $dirty = $true
        }
        if ($prefJson.session -and $prefJson.session.PSObject.Properties['exit_type'] -and $prefJson.session.exit_type -ne 'Normal') {
            $prefJson.session.exit_type = 'Normal'; $dirty = $true
        }
        # 2026-12-26 站长指令：采集用受管 Chrome 永久禁用自动把英文网页翻译成中文。
        if (-not $prefJson.PSObject.Properties['translate'] -or $null -eq $prefJson.translate) {
            $prefJson | Add-Member -NotePropertyName 'translate' -NotePropertyValue ([pscustomobject]@{ enabled = $false }) -Force
            $dirty = $true
        } elseif (-not $prefJson.translate.PSObject.Properties['enabled'] -or $prefJson.translate.enabled -ne $false) {
            $prefJson.translate | Add-Member -NotePropertyName 'enabled' -NotePropertyValue $false -Force
            $dirty = $true
        }
        if ($prefJson.PSObject.Properties['translate_allowlists']) {
            $allowKeys = @($prefJson.translate_allowlists.PSObject.Properties | Select-Object -ExpandProperty Name)
            if ($allowKeys.Count -gt 0) {
                $prefJson.translate_allowlists = [pscustomobject]@{}
                $dirty = $true
            }
        }
        if (-not $prefJson.PSObject.Properties['translate_blocked_languages']) {
            $prefJson | Add-Member -NotePropertyName 'translate_blocked_languages' -NotePropertyValue @('zh-CN', 'en') -Force
            $dirty = $true
        } else {
            $blocked = @($prefJson.translate_blocked_languages)
            if ($blocked -notcontains 'en') {
                $prefJson.translate_blocked_languages = @($blocked + 'en')
                $dirty = $true
            }
        }
        if ($dirty) {
            $prefOut = $prefJson | ConvertTo-Json -Depth 100 -Compress
            [IO.File]::WriteAllText($prefPath, $prefOut, [Text.UTF8Encoding]::new($false))
        }
    }
    $localStatePath = Join-Path $data 'Local State'
    if (Test-Path -LiteralPath $localStatePath -PathType Leaf) {
        $stateJson = Get-Content -LiteralPath $localStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($stateJson.PSObject.Properties['exited_cleanly'] -and $stateJson.exited_cleanly -ne $true) {
            $stateJson.exited_cleanly = $true
            $stateOut = $stateJson | ConvertTo-Json -Depth 100 -Compress
            [IO.File]::WriteAllText($localStatePath, $stateOut, [Text.UTF8Encoding]::new($false))
        }
    }
} catch { Write-Verbose "exit-state patch skipped: $($_.Exception.Message)" }
$info = [Diagnostics.ProcessStartInfo]::new($binary)
foreach ($arg in $argsForChrome) { $info.ArgumentList.Add($arg) }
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
throw 'Chrome did not read back as the managed profile.'
