$env:HTTPS_PROXY='http://127.0.0.1:17890'
$env:HTTP_PROXY='http://127.0.0.1:17890'
Set-Location 'J:\PigeonYang\release-runner'
python orchestrate.py publish *> 'J:\PigeonYang\release-runner\publish-run.log'
"EXITCODE=$LASTEXITCODE" | Out-File -Append 'J:\PigeonYang\release-runner\publish-run.log' -Encoding utf8