$d1 = Compare-Object (Get-Content 'J:\PigeonYang\yangmao-ops\browser-extension\growth-visible.js') (Get-Content 'J:\PigeonYang\yangmao-ops\target\cto-growth-quoted-root-20261130\growth-visible.js')
Write-Output ('growth-visible diff lines: ' + $d1.Count)
$d1 | Select-Object -First 60 | ForEach-Object { Write-Output ($_.SideIndicator + ' ' + $_.InputObject) }
$d2 = Compare-Object (Get-Content 'J:\PigeonYang\yangmao-ops\browser-extension\manifest.json') (Get-Content 'J:\PigeonYang\yangmao-ops\target\cto-growth-quoted-root-20261130\manifest.json')
Write-Output ('manifest diff lines: ' + $d2.Count)
$d2 | ForEach-Object { Write-Output ($_.SideIndicator + ' ' + $_.InputObject) }
