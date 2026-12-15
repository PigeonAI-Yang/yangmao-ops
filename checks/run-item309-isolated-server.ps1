$ErrorActionPreference = 'Stop'
$out = 'J:\PigeonYang\yangmao-ops\petrel\state\verification\item309-c-e01-20261215'
$exe = 'J:\PigeonYang\yangmao-ops\petrel\target\debug\yangmao-ops.exe'
$db = Join-Path $out 'isolated.sqlite3'
$root = 'J:\PigeonYang\yangmao-ops\petrel'
$p = Start-Process -FilePath $exe -ArgumentList @('serve','--port','8791','--db',$db,'--site',$root,'--reader',$root,'--app-root',$root,'--assets','dist-next','--daily') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $out 'server.stdout.log') -RedirectStandardError (Join-Path $out 'server.stderr.log')
$p.Id | Out-File (Join-Path $out 'server.pid') -Encoding ascii
Start-Sleep -Seconds 3
try {
  (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8791/api/role-work/open').StatusCode
} catch {
  $_.Exception.Response.StatusCode.value__
}
