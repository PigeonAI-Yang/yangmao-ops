$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"
foreach ($p in $procs) {
    if ($p.CommandLine -like '*User*') {
        $c = ($p.CommandLine -replace '\s+', ' ')
        if ($c.Length -gt 600) { $c = $c.Substring(0, 600) }
        Write-Output ("PID " + $p.ProcessId + " parent " + $p.ParentProcessId)
        Write-Output $c
        Write-Output '---'
    }
}
