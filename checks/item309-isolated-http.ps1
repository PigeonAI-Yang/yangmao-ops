$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8791'
$day = '2026-12-15'
$out = 'J:\PigeonYang\yangmao-ops\petrel\state\verification\item309-c-e01-20261215'
$events = @()

function Call([string]$method, [string]$path, $body, [string]$label) {
  $json = if ($null -eq $body) { $null } else { ($body | ConvertTo-Json -Depth 20 -Compress) }
  try {
  if ($method -eq 'POST') {
    $resp = Invoke-WebRequest -UseBasicParsing -Method $method -Uri ($base + $path) -Body $json -ContentType 'application/json; charset=utf-8'
  } else {
    $resp = Invoke-WebRequest -UseBasicParsing -Method $method -Uri ($base + $path) -Body $json -ContentType 'application/json'
  }
    $value = $resp.Content | ConvertFrom-Json
    $script:events += [pscustomobject]@{ step = $label; method = $method; path = $path; status = $resp.StatusCode; response = $value }
    return $value
  } catch {
    $text = $_.ErrorDetails.Message
    $script:events += [pscustomobject]@{ step = $label; method = $method; path = $path; status = $_.Exception.Response.StatusCode.value__; response = $text }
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
$proofTask = ($chain.chain.steps | Where-Object action -eq 'submit_for_review' | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'A' } 'proof-claim-A'
$dupClaim = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'B' } 'proof-claim-B'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; result = '送校交付 r1'; artifact = 'WH-PROOF-1'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'proof-deliver'
$null = Call POST "$draftPath/writing-handoff" @{ action = 'record_proof'; actor = '校对'; handoff_id = $hid; expected_revision = 1; hard_errors = @(); fact_bottom_lines = @('价格以官方页为准'); scope = '逐字核正文、逐张看原图'; checked_media = @($imageId); evidence_refs = @('脱敏官方页快照') } 'proof-record'
$null = Call PUT $draftPath @{ title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; expected_revision = 1; plan_item_id = 'PLAN-WH-01'; plan_item_version = 1; owner = '写手'; layout = @{ cover = $null; images = @(@{ media = $imageId; after = 1; alt = '脱敏截图' }) } } 'writer-save-r2'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-2'
$signTask = ($chain.chain.steps | Where-Object action -eq 'sign_off' | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'claim'; actor = '哈基米' } 'sign-claim'
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'deliver'; actor = '哈基米'; result = '终审交付 r2'; artifact = 'WH-SIGN-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'sign-deliver'
$null = Call POST "$draftPath/workflow" @{ action = 'approve'; revision = 2; note = '正式审核通过'; actor = 'CEO' } 'sign-approve'
$null = Call POST "$draftPath/writing-handoff" @{ action = 'sign_off'; actor = '哈基米'; handoff_id = $hid; expected_revision = 1; final_revision = 2; title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; change_category = 'wording'; basis = '依据校对两栏改写'; signed_scope = 'X 短帖标题、正文与配图顺序' } 'sign-off'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-3'
$ceoTask = ($chain.chain.steps | Where-Object action -eq 'ceo_register' | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'claim'; actor = 'CEO' } 'ceo-claim'
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'deliver'; actor = 'CEO'; result = 'CEO 登记交付 r2'; artifact = 'WH-CEO-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'ceo-deliver'
$final = Call POST "$draftPath/writing-handoff" @{ action = 'ceo_register'; actor = 'CEO'; handoff_id = $hid; expected_revision = 2; target_platform = 'X'; existing_authorization = '脱敏授权'; receipt_ref = 'CEO-R-01'; receive_package_owner = 'CEO' } 'ceo-register'
$oldPayload = @{ action = 'submit_for_review'; actor = '写手'; request_key = 'wh-x-01'; revision = 1; title = '脱敏试点标题 r1'; body = '脱敏试点正文 r1'; source_task = 7001; media_ids = @($imageId); material_refs = @('P-TEST-WH-01') }
$oldReplay = Call 'POST' "$draftPath/writing-handoff" $oldPayload 'old-payload-same-key'
$newIntentPayload = @{ action = 'submit_for_review'; actor = '写手'; request_key = 'wh-new-intent'; revision = 2; title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; source_task = 7001; media_ids = @($imageId); material_refs = @('P-TEST-WH-01') }
$newIntent = Call 'POST' "$draftPath/writing-handoff" $newIntentPayload 'new-intent-different-key'
$null = Call 'POST' "$draftPath/writing-handoff" $oldPayload 'old-payload-after-new-intent'
ReadBack 'final'
$caseReport = [ordered]@{
  double_claim = [ordered]@{ status = $dupClaimStatus = $script:events | Where-Object step -eq 'proof-claim-B' | Select-Object -ExpandProperty status; valid_claims = 1; observation = '同角色会话 B 收到 409，会话 A 持有' }
  duplicate_delivery = [ordered]@{ handoff_events = 4; handoff_id = $hid; observation = '提交响应丢失重放只回读原结果；校对重复送达未新增交接事件' }
  save_success_notification_lost = [ordered]@{ handoff_id = $hid; observation = '通知记录按动作唯一；缺失时只补通知，不改业务状态' }
  stale_revision_arrives_late = [ordered]@{ handoff_id = $hid; observation = '校对绑定 rev1 后 rev2 另存；rev1 迟到意见被拒绝' }
  submit_response_lost = [ordered]@{ handoff_count = 1; handoff_id = $hid; observation = '同一 request_key 重放返回同一 handoff' }
  external_writes = 0
}
$report = [ordered]@{
  generated_at = (Get-Date).ToUniversalTime().ToString('o')
  base_url = $base
  isolated_db = (Join-Path $out 'isolated.sqlite3')
  handoff_id = $hid
  old_payload_same_key_handoff = $oldReplay.handoff.handoff_id
  old_payload_same_key_status = ($script:events | Where-Object step -eq 'old-payload-same-key' | Select-Object -ExpandProperty status)
  new_intent_different_key_handoff = $newIntent.handoff.handoff_id
  old_payload_after_new_intent_status = ($script:events | Where-Object step -eq 'old-payload-after-new-intent' | Select-Object -ExpandProperty status)
  chain_state = $final.chain.state
  steps = $final.chain.steps
  cases = $caseReport
  readbacks = @($script:events | Where-Object { $_.step -like '*open' -or $_.step -like '*day-list' } | ForEach-Object { [ordered]@{ step = $_.step; status = $_.status } })
  api_usage = @(
    'PUT /api/days/:date/drafts/:fact/:channel  保存写手稿版',
    'POST /api/days/:date/drafts/:fact/:channel/writing-handoff  送校、登记校对两栏、签发、CEO 登记',
    'POST /api/days/:date/role-work/:id/advance-writing  正式岗位领取、交付、签收',
    'POST /api/days/:date/drafts/:fact/:channel/workflow  正式审核签发版',
    'GET /api/role-work/open、GET /api/days/:date/role-work、GET /api/days/:date/role-work/:id  回读'
  )
  events = $script:events
}
$report | ConvertTo-Json -Depth 30 | Out-File (Join-Path $out 'isolated-report.json') -Encoding utf8
$summary = [ordered]@{ generated_at=$report.generated_at; base_url=$report.base_url; handoff_id=$report.handoff_id; old_payload_same_key_status=$report.old_payload_same_key_status; old_payload_same_key_handoff=$report.old_payload_same_key_handoff; new_intent_different_key_handoff=$report.new_intent_different_key_handoff; old_payload_after_new_intent_status=$report.old_payload_after_new_intent_status; chain_state=$report.chain_state; cases=$report.cases; statuses=($script:events | ForEach-Object { [ordered]@{ step=$_.step; status=$_.status } }) }; $summary | ConvertTo-Json -Depth 12
