$ErrorActionPreference = 'Stop'
$ext = 'J:\PigeonYang\yangmao-ops\browser-extension'
$cand = 'J:\PigeonYang\yangmao-ops\target\cto-growth-quoted-root-20261130'
Copy-Item "$ext\growth-visible.js" "$ext\growth-visible.js.bak-0.3.28" -Force
Copy-Item "$ext\manifest.json" "$ext\manifest.json.bak-0.3.28" -Force
Copy-Item "$cand\growth-visible.js" "$ext\growth-visible.js" -Force
Copy-Item "$cand\manifest.json" "$ext\manifest.json" -Force
Write-Output 'copied; verify live hashes:'
Write-Output ('growth-visible: ' + (Get-FileHash "$ext\growth-visible.js" -Algorithm SHA256).Hash)
Write-Output ('manifest:       ' + (Get-FileHash "$ext\manifest.json" -Algorithm SHA256).Hash)
