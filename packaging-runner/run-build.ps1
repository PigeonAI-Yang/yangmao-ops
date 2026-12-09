$env:HTTPS_PROXY='http://127.0.0.1:17890'
$env:HTTP_PROXY='http://127.0.0.1:17890'
Set-Location 'J:\PigeonYang\release-runner'
python orchestrate.py build *> 'J:\PigeonYang\release-runner\build-run.log'
"EXITCODE=$LASTEXITCODE" | Out-File -Append 'J:\PigeonYang\release-runner\build-run.log' -Encoding utf8