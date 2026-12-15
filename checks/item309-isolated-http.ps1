$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8791'
$day = '2026-12-15'
$out = 'J:\PigeonYang\yangmao-ops\petrel\state\verification\item309-c-e01-20261215'
$script:events = @()
$script:externalWrites = 0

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

function Ev([string]$step) { $script:events | Where-Object { $_.step -eq $step } | Select-Object -First 1 }
function StatusOf([string]$step) { (Ev $step).status }
function ResponseOf([string]$step) { (Ev $step).response }
function Fail([string]$message) { throw "断言失败：$message" }
function PackageCount([string]$label) { @((ResponseOf $label).tasks | Where-Object { $_.id -eq $deliveryTask } | ForEach-Object { $_.packages }).Count }
function NotificationCount([string]$label) { @((ResponseOf $label).notifications).Count }
function AssertOpen([string]$label, [int[]]$expected) {
  $open = ResponseOf "$label/open"
  if ((StatusOf "$label/open") -ne 200) { Fail "$label/open 状态异常" }
  $ids = @($open.tasks | ForEach-Object { [int]$_.id } | Sort-Object)
  $want = @($expected | Sort-Object)
  if (($ids -join ',') -ne ($want -join ',')) { Fail "$label/open 实际待办为 $($ids -join ',')，期望 $($want -join ',')" }
}
function AssertStatus([string]$label, [int]$expected) {
  $actual = StatusOf $label
  if ($actual -ne $expected) { Fail "$label 实际状态 $actual，期望 $expected" }
}
function AssertPackageCount([string]$label, [int]$expected) {
  $actual = PackageCount $label
  if ($actual -ne $expected) { Fail "$label 实际包数 $actual，期望 $expected" }
}
function AssertNotificationCount([string]$label, [int]$expected) {
  $actual = NotificationCount $label
  if ($actual -ne $expected) { Fail "$label 实际通知数 $actual，期望 $expected" }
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
  $script:externalWrites += 1
  $resp = $req.GetResponse()
  $value = (New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd() | ConvertFrom-Json
  $script:events += [pscustomobject]@{ step = 'upload-image'; method = 'POST'; path = "/api/days/$day/media/P-TEST-WH-01"; status = [int]$resp.StatusCode; response = $value }
  return $value.id
}

$draftPath = "/api/days/$day/drafts/P-TEST-WH-01/x"
$imageId = UploadImage
$null = Call 'PUT' $draftPath @{ title = '脱敏试点标题 r1'; body = '脱敏试点正文 r1'; expected_revision = 0; plan_item_id = 'PLAN-WH-01'; plan_item_version = 1; owner = '写手'; layout = @{ cover = $null; images = @(@{ media = $imageId; after = 1; alt = '脱敏截图' }) } } 'writer-save-r1'
$submitPayload = @{ action = 'submit_for_review'; actor = '写手'; request_key = 'wh-x-01'; revision = 1; title = '脱敏试点标题 r1'; body = '脱敏试点正文 r1'; source_task = 7001; media_ids = @($imageId); material_refs = @('P-TEST-WH-01') }
$submitted = Call 'POST' "$draftPath/writing-handoff" $submitPayload 'writer-submit'
$responseLost = Call 'POST' "$draftPath/writing-handoff" $submitPayload 'response-lost-replay'
$hid = $submitted.handoff.handoff_id
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-1'
$proofTask = ($chain.chain.steps | Where-Object { $_.action -eq 'submit_for_review' -and $_.task_id } | Select-Object -First 1).task_id

$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'B' } 'proof-claim-B'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'claim'; actor = '校对'; session = 'A' } 'proof-claim-A'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; session = 'A'; result = '落败会话重复交付'; artifact = 'WH-PROOF-A'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'loser-deliver'

$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; session = 'B'; result = '有效会话交付'; artifact = 'WH-PROOF-B'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'proof-deliver'
$null = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'receive'; actor = '哈基米'; session = 'HM-RECEIVE'; package = 1 } 'proof-receive'
$proofRecordPayload = @{ action = 'record_proof'; actor = '校对'; handoff_id = $hid; expected_revision = 1; hard_errors = @(); fact_bottom_lines = @('价格以官方页为准'); scope = '逐字核正文、逐张看原图'; checked_media = @($imageId); evidence_refs = @('脱敏官方页快照') }
$null = Call POST "$draftPath/writing-handoff" $proofRecordPayload 'proof-record'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'notification-before-delete'
$notifyBefore = @($chain.notifications).Count
$dbPath = Join-Path $out 'isolated.sqlite3'
$delNotifySql = "DELETE FROM writing_handoff_notifications WHERE handoff_id='$hid' AND action='record_proof' AND recipient='哈基米';"
$deleted = [int](python -X utf8 -c "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); n=c.execute(sys.argv[2]).rowcount; c.commit(); print(n)" $dbPath $delNotifySql)
$script:externalWrites += $deleted
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'notification-after-delete'
$notifyDeleted = @($chain.notifications).Count
$repairPayload = @{} + $proofRecordPayload
$repairPayload.repair_notification_only = $true
$null = Call POST "$draftPath/writing-handoff" $repairPayload 'notification-repair-replay-first'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'notification-after-repair'
$notifyAfter = @($chain.notifications).Count
$null = Call POST "$draftPath/writing-handoff" $repairPayload 'notification-repair-replay'
ReadBack 'after-proof-record'
AssertOpen 'after-proof-record' @(2)
$null = Call PUT $draftPath @{ title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; expected_revision = 1; plan_item_id = 'PLAN-WH-01'; plan_item_version = 1; owner = '写手'; layout = @{ cover = $null; images = @(@{ media = $imageId; after = 1; alt = '脱敏截图' }) } } 'writer-save-r2'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-2'
$signTask = ($chain.chain.steps | Where-Object { $_.action -eq 'sign_off' -and $_.task_id } | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'claim'; actor = '哈基米'; session = 'HM-1' } 'sign-claim'
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'deliver'; actor = '哈基米'; session = 'HM-1'; result = '终审交付 r2'; artifact = 'WH-SIGN-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'sign-deliver'
$null = Call POST "/api/days/$day/role-work/$signTask/advance-writing" @{ action = 'receive'; actor = 'CEO'; session = 'CEO-SIGN-RECEIVE'; package = 1 } 'sign-receive'
$null = Call POST "$draftPath/writing-handoff" @{ action = 'sign_off'; actor = '哈基米'; handoff_id = $hid; expected_revision = 1; final_revision = 2; title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; change_category = 'wording'; basis = '依据校对两栏改写'; signed_scope = 'X 短帖标题、正文与配图顺序' } 'sign-off'
$ceoRegisterPayload = @{ action = 'ceo_register'; actor = 'CEO'; handoff_id = $hid; expected_revision = 2; target_platform = 'X'; existing_authorization = '脱敏授权'; receipt_ref = 'CEO-R-01'; receive_package_owner = 'CEO' }
$early = Call 'POST' "$draftPath/writing-handoff" $ceoRegisterPayload 'ceo-register-before-actions'
$null = Call POST "$draftPath/workflow" @{ action = 'approve'; revision = 2; note = '正式审核通过'; actor = 'CEO' } 'sign-approve'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-3'
$ceoTask = ($chain.chain.steps | Where-Object { $_.action -eq 'ceo_register' -and $_.task_id } | Select-Object -First 1).task_id
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'claim'; actor = 'CEO'; session = 'CEO-1' } 'ceo-claim'
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'deliver'; actor = 'CEO'; session = 'CEO-1'; result = 'CEO 登记交付 r2'; artifact = 'WH-CEO-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'ceo-deliver'
$earlyAfterDeliver = Call 'POST' "$draftPath/writing-handoff" $ceoRegisterPayload 'ceo-register-before-receive'
$afterEarlyDeliver = Call 'GET' '/api/role-work/open' $null 'after-early-ceo-register/open'
if (@($afterEarlyDeliver.tasks | Where-Object { $_.assignee -eq '写手' -and $_.state -eq 'assigned' }).Count -ne 0) { Fail '未签收登记包却已派发写手交付单' }
if (-not (@($afterEarlyDeliver.tasks | Where-Object { $_.id -eq $ceoTask }).Count)) { Fail '提前登记后 CEO 登记任务消失' }
$null = Call POST "/api/days/$day/role-work/$ceoTask/advance-writing" @{ action = 'receive'; actor = '发布'; session = 'PUB-REG-RECEIVE'; package = 1 } 'ceo-register-receive'
$final = Call 'POST' "$draftPath/writing-handoff" $ceoRegisterPayload 'ceo-register'
ReadBack 'after-ceo-register'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-4'
$deliveryTask = ((ResponseOf 'after-ceo-register/open').tasks | Where-Object { $_.assignee -eq '写手' -and $_.state -eq 'assigned' } | Select-Object -First 1).id
if (-not $deliveryTask) { Fail 'CEO 登记后没有生成写手交付单' }
$afterRegisterIds = @((ResponseOf 'after-ceo-register/open').tasks | ForEach-Object { [int]$_.id } | Sort-Object)
if (($afterRegisterIds -join ',') -ne ($deliveryTask.ToString())) { Fail "登记后待办为 $($afterRegisterIds -join ',')，期望只有交付单 $deliveryTask" }
$beforePublish = Call 'GET' "/api/days/$day/role-work/$deliveryTask" $null 'before-publish-readback'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'claim'; actor = '写手'; session = 'W-1' } 'delivery-claim'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'deliver'; actor = '写手'; session = 'W-1'; result = '按 rev2 正式交付'; artifact = 'WH-DELIVERY-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'delivery-deliver'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'deliver'; actor = '写手'; session = 'W-1'; result = '按 rev2 正式交付'; artifact = 'WH-DELIVERY-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'delivery-deliver-repeat'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'deliver'; actor = '写手'; session = 'W-1'; result = '按 rev2 正式交付'; artifact = 'WH-DELIVERY-2'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 2 } } 'delivery-deliver-after-notice-delete'
$null = Call POST "/api/days/$day/role-work/$deliveryTask/advance-writing" @{ action = 'receive'; actor = 'CEO'; session = 'CEO-R'; package = 1 } 'delivery-receive'
Start-Sleep -Milliseconds 500
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-5'
Start-Sleep -Milliseconds 200
$allTasks = Call 'GET' "/api/days/$day/role-work" $null 'all-tasks-readback'
$publishTask = ($allTasks.tasks | Where-Object { $_.kind -eq 'publish' -and $_.assignee -eq 'CEO' -and $_.state -eq 'assigned' } | Select-Object -First 1).id
$null = Call POST "/api/days/$day/role-work/$publishTask/advance-writing" @{ action = 'claim'; actor = 'CEO'; session = 'PUB-1' } 'publish-claim'
$chain = Call 'GET' "/api/days/$day/writing-handoff/$hid" $null 'chain-readback-6'
$finalChain = $chain
ReadBack 'final'
$oldSubmitPayload = $submitPayload
$null = Call 'POST' "$draftPath/writing-handoff" $oldSubmitPayload 'old-payload-same-key'
$newIntentPayload = @{ action = 'submit_for_review'; actor = '写手'; request_key = 'wh-new-intent'; revision = 2; title = '脱敏试点标题 r2'; body = '脱敏试点正文 r2'; source_task = 7001; media_ids = @($imageId); material_refs = @('P-TEST-WH-01') }
$newIntent = Call 'POST' "$draftPath/writing-handoff" $newIntentPayload 'new-intent-different-key'
$null = Call 'POST' "$draftPath/writing-handoff" $oldSubmitPayload 'old-payload-after-new-intent'
$lateProof = Call POST "/api/days/$day/role-work/$proofTask/advance-writing" @{ action = 'deliver'; actor = '校对'; session = 'B'; result = '旧版迟到'; artifact = 'WH-PROOF-LATE'; binding = @{ fact = 'P-TEST-WH-01'; channel = 'x'; revision = 1 } } 'stale-proof-deliver-late'
$assertions = [ordered]@{
  workflow = [ordered]@{
    ceo_register_before_actions = 'ceo-register-before-actions'
    ceo_register_before_receive = 'ceo-register-before-receive'
    after_writer_submit = 'writer-submit'
    proof_claim_winner = 'proof-claim-B'; proof_receive = 'proof-receive'
    proof_claim_loser = 'proof-claim-A'
    loser_deliver_rejected = 'loser-deliver'
    proof_deliver = 'proof-deliver'
    proof_record = 'proof-record'
    sign_claim = 'sign-claim'
    sign_deliver = 'sign-deliver'
    sign_off = 'sign-off'
    ceo_claim = 'ceo-claim'
    ceo_deliver = 'ceo-deliver'
    ceo_register = 'ceo-register'
    delivery_claim = 'delivery-claim'
    delivery_deliver = 'delivery-deliver'
    delivery_receive = 'delivery-receive'
    publish_claim = 'publish-claim'

    deliver_after_notice_delete = 'delivery-deliver-after-notice-delete'
    notification_after_repair = 'notification-after-repair'
    old_payload_same_key = 'old-payload-same-key'
    new_intent = 'new-intent-different-key'
    old_payload_after_new_intent = 'old-payload-after-new-intent'
  }
  cases = [ordered]@{
    duplicate_delivery = [ordered]@{ initial='delivery-deliver'; repeat='delivery-deliver-repeat'; expected_packages_before=0; expected_packages_after=1 }
    notification_lost_and_repair = [ordered]@{ before='notification-before-delete'; deleted='notification-after-delete'; repair='notification-repair-replay-first'; duplicate='notification-repair-replay'; after='notification-after-repair'; rows_deleted=$deleted; counts=@($notifyBefore,$notifyDeleted,$notifyAfter) }
    stale_revision_late = [ordered]@{ newer_save='writer-save-r2'; late_deliver='stale-proof-deliver-late'; expected_status=409 }
    submit_response_lost = [ordered]@{ initial='writer-submit'; replay='response-lost-replay'; expected_handoff_count=1 }
  }
  final_open_task_ids = $finalOpenIds
  final_chain_actions = 12
}
$requiredEvents = @()
foreach ($section in @($assertions.workflow, $assertions.cases.duplicate_delivery, $assertions.cases.notification_lost_and_repair, $assertions.cases.stale_revision_late, $assertions.cases.submit_response_lost)) {
  foreach ($property in $section.PSObject.Properties) {
    if ($property.Value -is [string]) { $requiredEvents += $property.Value }
  }
}
foreach ($event in ($requiredEvents | Select-Object -Unique)) {
  if (-not (Ev $event)) { Fail "缺少必需事件 $event" }
}
AssertStatus 'ceo-register-before-actions' 409
AssertStatus 'ceo-register-before-receive' 409
AssertStatus 'proof-claim-A' 409
AssertStatus 'loser-deliver' 409
AssertStatus 'proof-claim-B' 200
AssertStatus 'proof-deliver' 200
AssertStatus 'proof-receive' 200
AssertStatus 'delivery-deliver' 200
AssertStatus 'delivery-deliver-repeat' 200
AssertStatus 'delivery-deliver-after-notice-delete' 200
AssertStatus 'notification-repair-replay-first' 200
AssertStatus 'old-payload-same-key' 409
AssertStatus 'new-intent-different-key' 200
AssertStatus 'old-payload-after-new-intent' 409
AssertStatus 'stale-proof-deliver-late' 409
AssertStatus 'response-lost-replay' 200
AssertPackageCount 'notification-before-delete' 0
AssertNotificationCount 'notification-before-delete' $notifyBefore
AssertNotificationCount 'notification-after-delete' $notifyDeleted
AssertNotificationCount 'notification-after-repair' $notifyAfter
if ($deleted -ne 1 -or $notifyDeleted -ne ($notifyBefore - 1) -or $notifyAfter -ne $notifyBefore) { Fail "通知数未按 N→N-1→N 恢复：N=$notifyBefore deleted=$notifyDeleted after=$notifyAfter rows=$deleted" }
if ($newIntent.handoff.handoff_id -eq $hid) { Fail '不同意图复用了原交接单' }
$expectedFailureLabels = @('proof-claim-A','loser-deliver','old-payload-same-key','old-payload-after-new-intent','stale-proof-deliver-late','ceo-register-before-actions','ceo-register-before-receive')
foreach ($event in ($script:events | Where-Object { $_.step -notin @('upload-image') })) {
  $expected = $event.step -in $expectedFailureLabels
  if (-not $expected -and $event.status -ne 200) { Fail "$($event.step) 非预期状态 $($event.status)" }
}
$eventTimePairs = [ordered]@{
  submit_for_review = 'writer-submit'
  record_proof = 'proof-record'
  sign_off = 'sign-off'
  ceo_register = 'ceo-register'
}
foreach ($pair in $eventTimePairs.GetEnumerator()) {
  $eventAt = @((ResponseOf $pair.Value).events | Where-Object { $_.action -eq $pair.Key } | Select-Object -First 1 -ExpandProperty at)
  if (-not $eventAt) { Fail "缺少 $($pair.Key) 业务事件时间" }
  $step = @($finalChain.chain.steps | Where-Object { $_.business_event -eq $pair.Key } | Select-Object -First 1)
  if (-not $step -or $step[0].completed_at -ne $eventAt[0]) { Fail "$($pair.Key) 回读时间 $($step[0].completed_at) 与事件时间 $($eventAt[0]) 不一致" }
}
$finalOpenIds = @((ResponseOf 'final/open').tasks | ForEach-Object { [int]$_.id } | Sort-Object)
if (($finalOpenIds -join ',') -ne ($publishTask.ToString())) { Fail "发布领取后待办为 $($finalOpenIds -join ',')，期望只有发布单 $publishTask" }
$report = [ordered]@{
  generated_at = (Get-Date).ToUniversalTime().ToString('o')
  base_url = $base
  isolated_db = (Join-Path $out 'isolated.sqlite3')
  handoff_id = $hid
  delivery_task = $deliveryTask
  publish_task = $publishTask
  chain_state = $finalChain.chain.state
  steps = $finalChain.chain.steps
  assertions = $assertions
  events = @($script:events)
  api_usage = @(
    'PUT /api/days/:date/drafts/:fact/:channel',
    'POST /api/days/:date/drafts/:fact/:channel/writing-handoff',
    'POST /api/days/:date/role-work/:id/advance-writing',
    'POST /api/days/:date/drafts/:fact/:channel/workflow',
    'GET /api/role-work/open',
    'GET /api/days/:date/role-work',
    'GET /api/days/:date/role-work/:id',
    'GET /api/days/:date/writing-handoff/:id'
  )
}
$report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $out 'isolated-report.json') -Encoding utf8
