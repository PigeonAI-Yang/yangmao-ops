$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"
Write-Output ("total chrome.exe: " + $procs.Count)

$groups = @{}
foreach ($p in $procs) {
    $cl = $p.CommandLine
    if (-not $cl) {
        $key = 'NO_CMDLINE_ACCESS'
    } elseif ($cl -match '--user-data-dir=\\"([^\\"]+)\\"') {
        $key = $Matches[1]
    } elseif ($cl -match '--user-data-dir=([^ ]+)') {
        $key = $Matches[1]
    } else {
        $key = 'system-default-profile'
    }
    if (-not $groups.ContainsKey($key)) { $groups[$key] = 0 }
    $groups[$key] += 1
}
Write-Output '--- process count by user-data-dir ---'
foreach ($k in $groups.Keys) {
    Write-Output ($groups[$k].ToString() + ' procs  <-  ' + $k)
}

Write-Output '--- master processes (no --type=) ---'
$found = 0
foreach ($p in $procs) {
    if ($p.CommandLine -and ($p.CommandLine -notmatch '--type=')) {
        $found += 1
        $c = ($p.CommandLine -replace '\s+', ' ')
        $cut = $c
        if ($cut.Length -gt 350) { $cut = $cut.Substring(0, 350) }
        Write-Output ("PID " + $p.ProcessId + " parent " + $p.ParentProcessId + ": " + $cut)
    }
}
if ($found -eq 0) { Write-Output 'none visible (masters may hide cmdline)' }

Write-Output '--- distinct parent pids ---'
$parents = @{}
foreach ($p in $procs) {
    $k = $p.ParentProcessId
    if (-not $parents.ContainsKey($k)) { $parents[$k] = 0 }
    $parents[$k] += 1
}
foreach ($k in $parents.Keys) {
    Write-Output ("parent " + $k + " -> " + $parents[$k] + " children")
}
