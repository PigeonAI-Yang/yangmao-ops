[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Register','Run')][string]$Action,
    [int]$ParentPid = 0,
    [string]$RuntimeRoot = ''
)

$ErrorActionPreference = 'Stop'
$taskName = 'Yangmao-Workbench-Chrome-Watchdog'
$launcher = Join-Path $PSScriptRoot 'workbench-chrome.ps1'
$workbenchRuntime = if ($RuntimeRoot) {
    $RuntimeRoot
} else {
    $parentDir = Split-Path $PSScriptRoot -Parent
    $siblingWb = Join-Path $parentDir 'workbench'
    if (Test-Path -LiteralPath (Join-Path $siblingWb 'host') -PathType Container) {
        $siblingWb
    } elseif (Test-Path -LiteralPath (Join-Path $parentDir 'host') -PathType Container) {
        $parentDir
    } else {
        Join-Path $parentDir 'state\runtime\workbench'
    }
}
$runtime = Join-Path $workbenchRuntime 'host\chrome-watchdog'
$settingsPath = Join-Path $runtime 'settings.json'
$defaultsPath = Join-Path $PSScriptRoot 'workbench-chrome-watchdog.json'
if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Missing launcher: $launcher" }

function Read-Config {
    $path = if (Test-Path -LiteralPath $settingsPath) { $settingsPath } else { $defaultsPath }
    Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
}
if ($Action -eq 'Register') {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'Watchdog task already registered.' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $shellExe = (Get-Process -Id $PID).Path
    $argsLine = '-NoProfile -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action Run -RuntimeRoot "' + $workbenchRuntime + '"'
    $taskAction = New-ScheduledTaskAction -Execute $shellExe -Argument $argsLine -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $config = Read-Config
    $options = @{
        MultipleInstances='IgnoreNew'; ExecutionTimeLimit=[TimeSpan]::Zero; RestartCount=$config.scheduler_retry_limit
        RestartInterval=(New-TimeSpan -Minutes $config.scheduler_retry_minutes); StartWhenAvailable=$true
        AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true; Priority=4
    }
    $settings = New-ScheduledTaskSettingsSet @options
    Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
    Start-ScheduledTask -TaskName $taskName
    return
}

New-Item -ItemType Directory -Path $runtime -Force | Out-Null
$lockPath = Join-Path $runtime 'watchdog.lock'
$log = Join-Path $runtime 'events.jsonl'
$statusPath = Join-Path $runtime 'status.json'
$lock = [IO.File]::Open($lockPath,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
function Write-Event([string]$name,$detail) {
    $row = @{at=[DateTimeOffset]::Now.ToString('o'); event=$name; detail=$detail} | ConvertTo-Json -Compress
    [IO.File]::AppendAllText($log,$row + [Environment]::NewLine,[Text.UTF8Encoding]::new($false))
}
function Write-Status([string]$state,$browserPid,$detail,[int]$launchSeconds=0) {
    $row = @{at=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); activation=$activation; state=$state;
        browser_pid=$browserPid; detail=$detail; next_check_seconds=$pauseSeconds+$launchSeconds} |
        ConvertTo-Json -Compress
    $pending = "$statusPath.$PID.pending"
    [IO.File]::WriteAllText($pending,$row,[Text.UTF8Encoding]::new($false))
    [IO.File]::Move($pending,$statusPath,$true)
}
try {
    Write-Event 'watchdog_started' @{pid=$PID; parent_pid=$ParentPid; runtime_root=$workbenchRuntime}
    $previousPid = $null
    $failure = $null
    $authStop = $null
    $attempts = 0
    $nextStart = $null
    $activation = $null
    while ($true) {
        if ($ParentPid -gt 0 -and !(Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
            Write-Event 'parent_exited' @{pid=$PID; parent_pid=$ParentPid}
            break
        }
        $config = Read-Config
        $pauseSeconds = [int]$config.poll_seconds
        if ($pauseSeconds -lt 1) { throw 'Invalid Chrome watchdog check interval.' }
        if ($activation -ne [long]$config.activation -or !$config.enabled) {
            $authStop = $null
            $failure = $null
            $previousPid = $null
            $attempts = 0
            $nextStart = $null
            $activation = [long]$config.activation
        }
        if (!$config.enabled) {
            Write-Status 'disabled' $null $null
            Start-Sleep -Seconds $pauseSeconds
            continue
        }
        if ($authStop) {
            Write-Status 'blocked' $null "启动预检 HTTP $authStop。请先处理该响应，再关闭并重新启用保活。"
            Start-Sleep -Seconds $pauseSeconds
            continue
        }
        try {
            $browser = & $launcher -Action Status -RuntimeRoot $workbenchRuntime
            if (!($browser.managed -eq $true -and [long]$browser.pid -gt 0)) {
                if ($previousPid) {
                    Write-Event 'browser_missing' @{pid=$previousPid}
                    $previousPid = $null
                }
                if ($browser.process_count -gt 0 -or $browser.pid -or $browser.managed) {
                    Write-Status 'blocked' $null '检测到 Chrome 进程，但无法确认是受管实例。'
                    Start-Sleep -Seconds $pauseSeconds
                    continue
                }
                if ($attempts -ge $config.retry_limit) {
                    Write-Status 'blocked' $null "已达拉起次数上限。$failure 处理后请关闭并重新启用保活。"
                    Start-Sleep -Seconds $pauseSeconds
                    continue
                }
                if (!$nextStart) { $nextStart = [DateTimeOffset]::UtcNow.AddSeconds($config.restart_delay_seconds) }
                if ([DateTimeOffset]::UtcNow -lt $nextStart) {
                    Write-Status 'starting' $null $failure
                    Start-Sleep -Seconds $pauseSeconds
                    continue
                }
                $currentConfig = Read-Config
                if (!$currentConfig.enabled -or [long]$currentConfig.activation -ne $activation) { continue }
                $launchSeconds = $config.startup_timeout_seconds + $config.health_timeout_seconds +
                    [Math]::Ceiling($config.startup_probe_milliseconds / 1000)
                Write-Status 'starting' $null $null $launchSeconds
                $attempts++
                $browser = & $launcher -Action Start -RuntimeRoot $workbenchRuntime -StartupTimeoutSeconds $config.startup_timeout_seconds -StartupProbeMilliseconds $config.startup_probe_milliseconds -HealthTimeoutSeconds $config.health_timeout_seconds
                if (!($browser.managed -eq $true -and [long]$browser.pid -gt 0)) { throw 'Launcher did not confirm managed Chrome.' }
                Write-Event 'browser_restarted' @{pid=$browser.pid}
            }
            if ($failure) { Write-Event 'launcher_recovered' @{pid=$browser.pid}; $failure = $null }
            $previousPid = $browser.pid
            $attempts = 0
            $nextStart = $null
            Write-Status 'running' $browser.pid $null
            Start-Sleep -Seconds $pauseSeconds
        } catch {
            $message = $_.Exception.Message
            $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode }
            if ($message -ne $failure) {
                Write-Event 'launcher_error' @{message=$message; http=$status}
                $failure = $message
            }
            if ($status -in @(401,403,429)) {
                Write-Event 'operator_required' @{http=$status}
                $authStop = $status
            }
            Write-Status 'blocked' $null $message
            $nextStart = [DateTimeOffset]::UtcNow.AddSeconds($config.retry_delay_seconds)
            Start-Sleep -Seconds $pauseSeconds
        }
    }
} finally { $lock.Dispose() }
