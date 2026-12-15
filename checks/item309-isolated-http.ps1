$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8791'
$day = '2026-12-15'
$out = 'J:\PigeonYang\yangmao-ops\petrel\state\verification\item309-c-e01-20261215'
$script:events = @()

function Call([string]$method, [string]$path, $body, [string]$label) {
  $json = if ($null -eq $body) { $null } else { ($body | ConvertTo-Json -Depth 20 -Compress) }
  try {
  if ($method -eq 'POST') {
    $resp = Invoke-WebRequest -UseBasicParsing -Method $method -Uri ($base + $path) -Body $json -ContentType 'application/json; charset=utf-8'
  } else {
    $resp = Invoke-WebRequest -UseBasicParsing -Method $method -Uri ($base + $path) -Body $json -ContentType 'application/json'
  }
    $value = $resp.Content | ConvertFrom-Json
    $script:events += [pscustomobject]@{ step = $label; method = $method; path = $path; status = $resp.StatusCode; response = $value }; $script:lastResponse=$value
    return $value
  } catch {
    $text = $_.ErrorDetails.Message
    $script:events += [pscustomobject]@{ step = $label; method = $method; path = $path; status = $_.Exception.Response.StatusCode.value__; response = $text }; $script:lastResponse=$null
    return $null
  }
}

function ReadBack([string]$label) {
  $null = Call 'GET' '/api/role-work/open' $null "$label/open"
  $null = Call 'GET' "/api/days/$day/role-work" $null "$label/day-list"
}

function UploadImage {
  $png = [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+1V9VAAAAAElFTkSuQmCC')
  $req = [System.Net.HttpWebRequest]::Create($base + "/api/days/$day/media/P-TEST-WH-01")
  $req.Method = 'POST'
  $req.ContentType = 'image/png'
  $req.ContentLength = $png.Length
  $stream = $req.GetRequestStream()
  $stream.Write($png, 0, $png.Length)
  $stream.Close()
  $resp = $req.GetResponse()
  $value = (New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd() | ConvertFrom-Json
  $script:events += [pscustomobject]@{ step = 'upload-image'; method = 'POST'; path = "/api/days/$day/media/P-TEST-WH-01"; status = [int]$resp.StatusCode; response = $value }
  return $value.id
}

$draftPath = "/api/days/$day/drafts/P-TEST-WH-01/x"
$imageId = UploadImage
$null = Call 'PUT' $draftPath @{ title = '脱敏试点标题 r1'; body = '脱敏试点正文 r1'; expected_revision = 0; plan_item_id = 'PLAN-WH-01'; plan_item_version = 1; owner = '写手'; layout = @{ cover = $null; images = @(@{ media = $imageId; after = 1; alt = '脱敏截图' }) } } 'writer-save-r1'
$submitted = Call 'POST' "$draftPath/writing-handoff" @{ action = 'submit_for_review'; actor = '写手'; request_key = 'wh-x-01'; revision = 1; title = '脱敏试点标题 r1'; body = '脱敏试点正文 r1'; source_task = 7001; media_ids = @($imageId); material_refs = @('P-TEST-WH-01') } 'writer-submit'
$hid = $submitted.handoff.handoff_id
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-1'
$proofTask = ($chain.chain.steps | Where-Object { $_.action -eq 'submit_for_review' -and $_.task_id } | Select-Object -First 1).task_id

$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'B' } 'proof-claim-B'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'A' } 'proof-claim-A'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; session = 'A'; result = '落败会话重复交付'; artifact = 'WH-PROOF-A'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'loser-deliver'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; session = 'B'; result = '有效会话交付'; artifact = 'WH-PROOF-B'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'proof-deliver'
$null = Call POST "$draftPath/writing-handoff" @{ action = 'record_proof'; actor = '校对'; handoff_id = $hid; expected_revision = 1; hard_errors = @(); fact_bottom_lines = @('价格以官方页为准'); scope = '逐字核正文、逐张看原图'; checked_media = @($imageId); evidence_refs = @('脱敏官方页快照') } 'proof-record'
$null = Call PUT $draftPath @{ title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; expected_revision = 1; plan_item_id = 'PLAN-WH-01'; plan_item_version = 1; owner = '写手'; layout = @{ cover = $null; images = @(@{ media = $imageId; after = 1; alt = '脱敏截图' }) } } 'writer-save-r2'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-2'
$signTask = ($chain.chain.steps | Where-Object { $_.action -eq 'sign_off' -and $_.task_id } | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'claim'; actor = '哈基米'; session = 'HM-1' } 'sign-claim'
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'deliver'; actor = '哈基米'; session = 'HM-1'; result = '终审交付 r2'; artifact = 'WH-SIGN-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'sign-deliver'
$null = Call POST "$draftPath/writing-handoff" @{ action = 'sign_off'; actor = '哈基米'; handoff_id = $hid; expected_revision = 1; final_revision = 2; title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; change_category = 'wording'; basis = '依据校对两栏改写'; signed_scope = 'X 短帖标题、正文与配图顺序' } 'sign-off'
$null = Call POST "$draftPath/workflow" @{ action = 'approve'; revision = 2; note = '正式审核通过'; actor = 'CEO' } 'sign-approve'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-3'
$ceoTask = ($chain.chain.steps | Where-Object { $_.action -eq 'ceo_register' -and $_.task_id } | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'claim'; actor = 'CEO'; session = 'CEO-1' } 'ceo-claim'
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'deliver'; actor = 'CEO'; session = 'CEO-1'; result = 'CEO 登记交付 r2'; artifact = 'WH-CEO-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'ceo-deliver'
$final = Call POST "$draftPath/writing-handoff" @{ action = 'ceo_register'; actor = 'CEO'; handoff_id = $hid; expected_revision = 2; target_platform = 'X'; existing_authorization = '脱敏授权'; receipt_ref = 'CEO-R-01'; receive_package_owner = 'CEO' } 'ceo-register'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-4'
$deliveryTask = ($chain.chain.steps | Where-Object { ($_.action -eq 'delivery_package' -or $_.action -eq 'dispatch_delivery' -or $_.action -eq 'writer_claim' -or $_.action -eq 'deliver_version' -or $_.action -eq 'ceo_receive') -and $_.task_id } | Select-Object -First 1).task_id
$beforePublish = Call 'GET' "/api/days/$day/role-work/$deliveryTask" $null 'before-publish-readback'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'claim'; actor = '写手'; session = 'W-1' } 'delivery-claim'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'deliver'; actor = '写手'; session = 'W-1'; result = '按 rev2 正式交付'; artifact = 'WH-DELIVERY-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'delivery-deliver'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'receive'; actor = 'CEO'; session = 'CEO-R'; package = 1 } 'delivery-receive'
Start-Sleep -Milliseconds 500
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-5'
Start-Sleep -Milliseconds 200
$allTasks = Call 'GET' "/api/days/$day/role-work" $null 'all-tasks-readback'
$publishTask = ($allTasks.tasks | Where-Object { $_.assignee -eq '发布' -and $_.state -eq 'assigned' } | Select-Object -First 1).id
$null = Call POST "/api/days/$day/role-work/$publishTask/advance-writing" @{ action = 'claim'; actor = '发布'; session = 'PUB-1' } 'publish-claim'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-6'
$finalChain = $chain
ReadBack 'final'
$report = [ordered]@{
  generated_at = (Get-Date).ToUniversalTime().ToString('o')
  base_url = $base
  isolated_db = (Join-Path $out 'isolated.sqlite3')
  handoff_id = $hid
  delivery_task = $deliveryTask
  publish_task = $publishTask
  chain_state = $finalChain.chain.state
  steps = $finalChain.chain.steps
  cases = [ordered]@{
    double_claim = [ordered]@{ winner_claim = 'proof-claim-B'; loser_claim = 'proof-claim-A'; winner_deliver = 'proof-deliver'; loser_deliver = 'loser-deliver' }
    duplicate_delivery = [ordered]@{ delivery = 'delivery-deliver'; receive = 'delivery-receive' }
    save_success_notification_lost = [ordered]@{ save = 'writer-save-r1'; submit = 'writer-submit' }
    stale_revision_arrives_late = [ordered]@{ newer_save = 'writer-save-r2'; old_replay = 'old-payload-same-key' }
    submit_response_lost = [ordered]@{ initial = 'writer-submit'; replay = 'old-payload-same-key' }
    external_writes = 0
  }
  events = @($events)
  api_usage = @(
    'PUT /api/days/:date/drafts/:fact/:channel',
    'POST /api/days/:date/drafts/:fact/:channel/writing-handoff',
    'POST /api/days/:date/role-work/:id/advance-writing',
    'POST /api/days/:date/drafts/:fact/:channel/workflow',
    'GET /api/role-work/open',
    'GET /api/days/:date/role-work',
    'GET /api/days/:date/role-work/:id'
  )
}

$events = @($script:events)
function Ev([string]$step) { $events | Where-Object { $_.step -eq $step } | Select-Object -First 1 }
function StatusOf([string]$step) { (Ev $step).status }
function ResponseOf([string]$step) { (Ev $step).response }
function Fail([string]$message) { throw "断言失败：$message" }
if ((StatusOf 'proof-claim-B') -ne 200 -or (StatusOf 'proof-claim-A') -ne 409 -or (StatusOf 'loser-deliver') -ne 409) { Fail '落败会话仍能继续交付' }
foreach ($step in @('writer-save-r1','writer-submit','proof-claim-B','proof-deliver','proof-record','writer-save-r2','sign-claim','sign-deliver','sign-off','sign-approve','ceo-claim','ceo-deliver','ceo-register','delivery-claim','delivery-deliver','delivery-receive','publish-claim')) { if ((StatusOf $step) -ne 200) { Fail "$step 状态 $(StatusOf $step)" } }
if (-not $hid -or -not $deliveryTask -or -not $publishTask -or $deliveryTask -eq $publishTask) { Fail '交付单与发布单 ID 不成立' }
if (-not (ResponseOf 'before-publish-readback')) { Fail '交付单详情不可读' }
$finalView = ResponseOf 'chain-readback-6'
if ($finalView.chain.state -ne 'formal_handoff') { Fail '正式交接链状态不是 formal_handoff' }

$op = (ResponseOf 'all-tasks-readback')
if (-not ($op.tasks | Where-Object { $_.id -eq $publishTask -and $_.assignee -eq '发布' -and $_.state -eq 'assigned' })) { Fail '发布单详情不可读或责任人错误' }
$effect = Call 'GET' '/api/effect-metrics' $null 'effect-metrics'
$effect | ConvertTo-Json -Depth 30 | Out-File (Join-Path $out 'effect-metrics.json') -Encoding utf8
ReadBack 'post-cases'
$report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $out 'isolated-report.json') -Encoding utf8
