 = @('J:\PigeonYang\yangmao-ops\desktop\target\debug\yangmao-ops-shell.exe','J:\PigeonYang\yangmao-ops\desktop\target\release\yangmao-ops-shell.exe')
 =  | Where-Object { Test-Path  }
if () {
  Write-Host ('found: ' + [0])
  Start-Process -FilePath [0] -WindowStyle Normal
  Start-Sleep -Seconds 5
  Get-Process -Name 'yangmao-ops-shell' -ErrorAction SilentlyContinue | Select-Object Id, ProcessName, MainWindowTitle | Format-Table -AutoSize
} else {
  Write-Host 'NO shell exe found'
  if (Test-Path 'J:\PigeonYang\yangmao-ops\desktop') { Get-ChildItem 'J:\PigeonYang\yangmao-ops\desktop' | Select-Object -First 10 Name }
}
