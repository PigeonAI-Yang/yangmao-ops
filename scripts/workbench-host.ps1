[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Run','Install','Start','Pause','Resume','Status','Retire')][string]$Action,
    [Parameter(Mandatory)][string]$Config
)
$ErrorActionPreference = 'Stop'
if (![IO.Path]::IsPathFullyQualified($Config)) { throw 'Config must be an absolute path.' }
$cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json -DateKind String
$who = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($cfg.user -ne $who) { throw "Use the designated interactive Windows user: $($cfg.user)" }
foreach ($key in 'app_root','database','site','reader','assets','firefox') {
    $value = $cfg.$key
    if ($value -isnot [string] -or ![IO.Path]::IsPathFullyQualified($value) -or $value -match '["\x00-\x1f]') {
        throw "An absolute, literal $key path is required."
    }
}
$runtime = Join-Path $cfg.app_root 'state/runtime/workbench'
$exe = [IO.Path]::GetFullPath((Join-Path $runtime 'yangmao-ops.exe'))
$hostDir = Join-Path $runtime 'host'
$pause = Join-Path $hostDir 'paused'
$journal = Join-Path $hostDir 'events.jsonl'
$childReceipt = Join-Path $hostDir 'child.json'
$taskName = 'Yangmao-Workbench-Host'
$port = 8774
if (($cfg.relationship_from -isnot [string]) -or $cfg.relationship_from -notmatch '^\d{4}-\d{2}-\d{2}$') {
    throw 'Preserve the present relationship_from date explicitly.'
}
foreach ($key in 'relationship_legacy_baseline','w1_native','forum_w2_native','video_live_clock','video_bili_chrome','video_creator_live') {
    if ($cfg.PSObject.Properties[$key] -and $cfg.$key -isnot [bool]) { throw "Expected a Boolean for $key." }
}
if ($cfg.video_x_live -eq $true) { throw 'This installation does not authorize online X metrics.' }

function Host-Event([string]$event, [hashtable]$extra = @{}) {
    $row = @{ at=[DateTimeOffset]::Now.ToString('o'); event=$event; host_pid=$PID }
    foreach ($key in $extra.Keys) { $row[$key]=$extra[$key] }
    Add-Content -LiteralPath $journal -Encoding UTF8 -Value ($row | ConvertTo-Json -Compress)
}

function Host-Child {
    if (!(Test-Path -LiteralPath $childReceipt)) { return $null }
    $r = Get-Content -LiteralPath $childReceipt -Raw -Encoding UTF8 | ConvertFrom-Json
    $child = Get-Process -Id ([int]$r.pid) -ErrorAction SilentlyContinue
    if (!$child) { return $null }
    try {
        if ($child.Path -eq $exe -and $child.StartTime.ToUniversalTime().Ticks.ToString() -eq [string]$r.born_ticks) {
            return $child
        }
    } catch { return $null }
    return $null
}

function Host-Inputs {
    foreach ($file in @($exe,$cfg.database,$cfg.firefox,(Join-Path $cfg.assets 'index.html'))) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file missing: $file" }
    }
    if ((Get-Item -LiteralPath $cfg.database).Length -lt 100) { throw 'Refusing to start against an empty database.' }
    foreach ($dir in @($cfg.reader,(Join-Path $cfg.site 'docs/operations'))) {
        if (!(Test-Path -LiteralPath $dir -PathType Container)) { throw "Required directory missing: $dir" }
    }
}

function Host-Run {
    New-Item -Path $hostDir -ItemType Directory -Force | Out-Null
    # 站长 12-12 亲令：supervisor 层机器级单例。命名互斥体是内核对象，进程死亡即释放，
    # 覆盖手工拉起/计划任务/任何未来调用路径——host.lock 文件锁今日实证被双 supervisor 绕过。
    $mutexKey = 'Global\yangmao-workbench-host-' + [BitConverter]::ToString(
        [Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($Config.ToLowerInvariant()))
    ).Replace('-','').Substring(0,16).ToLowerInvariant()
    $createdNew = $false
    $mutex = New-Object System.Threading.Mutex($false, $mutexKey, [ref]$createdNew)
    if (!$createdNew) {
        $mutex.Dispose()
        Write-Host "单例冲突: workbench-host supervisor 已在运行，本实例退出"
        return
    }
    try {
        $lease = [IO.File]::Open((Join-Path $hostDir 'host.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] { return }
    try {
        Host-Event 'supervisor_started'
        $delay = 5
        $waiting = $false
        while ($true) {
            $childStart = $null
            $child = Host-Child
            if ($child) {
                Host-Event 'child_adopted' @{pid=$child.Id}
            } elseif (Test-Path -LiteralPath $pause) {
                Host-Event 'maintenance'
                return
            } else {
                if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
                    if (!$waiting) { Host-Event 'waiting_for_existing_listener'; $waiting=$true }
                    Start-Sleep -Seconds 5
                    continue
                }
                $waiting=$false
                try { Host-Inputs } catch {
                    Host-Event 'startup_refused' @{reason=$_.Exception.Message}
                    throw
                }
                $flags = @('serve','--daily','--port',"$port",'--app-root',$cfg.app_root,'--db',$cfg.database,
                    '--site',$cfg.site,'--reader',$cfg.reader,'--assets',$cfg.assets,
                    '--firefox-observer',$cfg.firefox,'--relationship-from',$cfg.relationship_from,'--host-control',$hostDir)
                $switches = @{relationship_legacy_baseline='--relationship-legacy-baseline'; w1_native='--w1-native'
                    forum_w2_native='--forum-w2-native'; video_live_clock='--video-live-clock'; video_bili_chrome='--video-bili-chrome'; video_creator_live='--video-creator-live'}
                foreach ($flag in $switches.GetEnumerator()) {
                    if ($cfg.($flag.Key) -eq $true) { $flags += $flag.Value }
                }
                $argsLine = ($flags | ForEach-Object { '"' + ($_ -replace '(\\+)$','$1$1') + '"' }) -join ' '
                if (Test-Path -LiteralPath $pause) {
                    Host-Event 'maintenance'
                    return
                }
                $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff')
                $child = Start-Process -FilePath $exe -ArgumentList $argsLine -WorkingDirectory $cfg.app_root `
                    -WindowStyle Hidden -RedirectStandardOutput (Join-Path $hostDir "$stamp.out.log") `
                    -RedirectStandardError (Join-Path $hostDir "$stamp.err.log") -PassThru
                $childStart = try { $child.StartTime.ToUniversalTime() } catch { $null }
                if ($childStart) {
                    $record = @{pid=$child.Id; born_ticks=$childStart.Ticks.ToString(); started=$childStart.ToString('o')}
                    $tmp = "$childReceipt.$PID.tmp"
                    [IO.File]::WriteAllText($tmp, ($record | ConvertTo-Json -Compress))
                    [IO.File]::Move($tmp,$childReceipt,$true)
                }
                Host-Event 'child_started' @{pid=$child.Id; stderr="$stamp.err.log"; stdout="$stamp.out.log"}
            }
            $child.WaitForExit()
            if (Test-Path -LiteralPath $pause) {
                Host-Event 'maintenance_stopped' @{pid=$child.Id; exit_code=$child.ExitCode}
                return
            }
            Host-Event 'unexpected_exit' @{pid=$child.Id; exit_code=$child.ExitCode; retry_in_seconds=$delay}
            Start-Sleep -Seconds $delay
            if ($childStart -and ([DateTime]::UtcNow - $childStart).TotalMinutes -ge 2) { $delay=5 }
            else { $delay = [Math]::Min(60, $delay * 2) }
        }
    } finally { $lease.Dispose(); $mutex.Dispose() }
}

switch ($Action) {
    'Run' { Host-Run }
    'Install' {
        Host-Inputs
        if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
            throw 'The task already exists. Inspect it before replacement.'
        }
        $shell = (Get-Process -Id $PID).Path
        if ($shell -notmatch '(?i)[\\/]pwsh\.exe$' -or $PSCommandPath -match '["\x00-\x1f]' -or $Config -match '["\x00-\x1f]') {
            throw 'Install from the fixed PowerShell 7 path and a literal config path.'
        }
        $commandLine = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action Run -Config "' + $Config + '"'
        $job = New-ScheduledTaskAction -Execute $shell -Argument $commandLine -WorkingDirectory $cfg.app_root
        $onLogon = New-ScheduledTaskTrigger -AtLogOn -User $cfg.user
        $principal = New-ScheduledTaskPrincipal -UserId $cfg.user -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
            -RestartCount 4 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DisallowHardTerminate -Priority 4
        Register-ScheduledTask -TaskName $taskName -Action $job -Trigger $onLogon -Principal $principal -Settings $settings
    }
    'Status' {
        Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Select-Object TaskName,State
        if (Test-Path -LiteralPath $pause) { Write-Output 'Maintenance is active.' }
        if (Test-Path -LiteralPath $journal) { Get-Content -LiteralPath $journal -Tail 10 }
    }
    'Pause' {
        New-Item -Path $hostDir -ItemType Directory -Force | Out-Null
        [IO.File]::WriteAllText($pause,[DateTimeOffset]::Now.ToString('o'))
    }
    'Start' {
        if (Test-Path -LiteralPath $pause) { throw 'Maintenance is active. Use Resume after maintenance.' }
        Start-ScheduledTask -TaskName $taskName
    }
    'Resume' {
        if (Test-Path -LiteralPath $pause) {
            $task = Get-ScheduledTask -TaskName $taskName
            if ($task.State -eq 'Running') { throw 'The prior supervisor is still draining. Wait before resuming.' }
            Remove-Item -LiteralPath $pause
        }
        Start-ScheduledTask -TaskName $taskName
    }
    'Retire' {
        if (!(Test-Path -LiteralPath $pause) -or (Host-Child) -or
            (Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
            throw 'Pause first and wait for the owned child and supervisor to exit.'
        }
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
}
