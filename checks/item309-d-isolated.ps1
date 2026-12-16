$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8792'
$out = 'J:\PigeonYang\yangmao-ops\state\verification\item309-d-20261217'
$script:events = @()
$script:fails = @()

function Call([string]$method,[string]$path,$body,[string]$label){
  $jsonString = if($null -eq $body){$null}else{($body|ConvertTo-Json -Depth 20 -Compress)}

  try{
    $r=Invoke-WebRequest -UseBasicParsing -Method $method -Uri ($base+$path) -Body $jsonString -ContentType 'application/json; charset=utf-8'
    $v=$r.Content|ConvertFrom-Json
    $script:events += [pscustomobject]@{step=$label;status=[int]$r.StatusCode;response=$v}
  }catch{
    $script:events += [pscustomobject]@{step=$label;status=[int]$_.Exception.Response.StatusCode.value__;response=$_.ErrorDetails.Message}
  }
}
function Get-State { $script:stateCache=(Call 'GET' "/api/days/2026-12-17/daily-production" $null 'readback').response; $script:stateCache }
function Post-Daily($body,[string]$label){ Call 'POST' '/api/days/2026-12-17/daily-production' $body $label }
function Last([string]$label){ $script:events|Where-Object step -eq $label|Select-Object -Last 1 }
function Assert([string]$label,[int]$status){
  $actual=(Last $label).status
  if($actual -ne $status){$script:fails += "$label status=$actual expected=$status"}
}
function File-Ref([string]$path){ @{path=$path;sha256=("a"*64)} }

function Package([string]$revision,[string]$changed=''){
  $prior=$script:stateCache.package
  if($prior){
    $p=$prior|ConvertTo-Json -Depth 30|ConvertFrom-Json
    $p.revision=$revision
  }else{
    $p=@{day='2026-12-17';revision=$revision;approval='哈基米终审消息或附件';shots=@();files=@{}}
    foreach($n in @('口播','繁体口播','屏显','繁体屏显','封面文字','繁体封面','简介','素材清单')){$p.files[$n]=File-Ref $n}
    foreach($section in @('主线','工具','社区')){foreach($i in 1..5){$p.shots+=@{section=$section;image=(File-Ref "$section-$i");line="$section 第 $i 项"}}}
  }
  if($changed){
    $oldHash=$script:stateCache.package.files.$changed.sha256
    $next=if($oldHash -eq ('b'*64)){'c'*64}else{'b'*64}
    $p.files[$changed]=@{path=$p.files[$changed].path;sha256=$next}
  }
  return $p
}
$script:stateCache=$null

$p0=Package 'daily-v1'
$start=@{action='start';actor='CEO';expected_seq=0;request_key='d-start';new_production=$true;package=$p0}
Post-Daily $start 'start'
Assert 'start' 200
$s=Get-State
$roleNames=@($s.tasks.PSObject.Properties.Name); if($roleNames.Count -ne 2){$script:fails+='start 未生成设计与剪辑两张单'}
Post-Daily $start 'start-replay'
Assert 'start-replay' 200
$s=Get-State
$roleNames=@($s.tasks.PSObject.Properties.Name); if($roleNames.Count -ne 2){$script:fails+='重复建单产生了额外岗位单'}

$badStart=@{action='start';actor='CEO';expected_seq=(Last 'start-replay').response.seq;request_key='d-start-bad';new_production=$true;package=(Package 'daily-v1' '口播')}
Post-Daily $badStart 'old-payload-new-key'
Assert 'old-payload-new-key' 409

$design=$s.tasks.'平面设计师';$edit=$s.tasks.'剪辑师'
foreach($x in @(@('claim','平面设计师',$design.id),@('claim','剪辑师',$edit.id))){
  Post-Daily @{action='claim';actor=$x[1];expected_seq=$s.seq;request_key="claim-$($x[1])";role=$x[1];task_id=$x[2];session='A'} "claim-$($x[1])"
  Assert "claim-$($x[1])" 200
  $s=Get-State
}
Post-Daily @{action='checkpoint';actor='剪辑师';expected_seq=$s.seq;request_key='cover-before-deps';role='剪辑师';task_id=$edit.id;session='A';part='简体标准';file=(File-Ref 'early');evidence='early'} 'checkpoint-before-deps'
Assert 'checkpoint-before-deps' 409
foreach($part in @('配音对齐','画面','简体标准','X版','繁体YouTube')){
  Post-Daily @{action='checkpoint';actor='剪辑师';expected_seq=$s.seq;request_key="cp-$part";role='剪辑师';task_id=$edit.id;session='A';part=$part;file=(File-Ref $part);evidence='self-check'} "cp-$part"
  Assert "cp-$part" 200
  $s=Get-State
}
Post-Daily @{action='checkpoint';actor='平面设计师';expected_seq=$s.seq;request_key='cp-cover';role='平面设计师';task_id=$design.id;session='A';part='封面';file=(File-Ref 'cover');evidence='cover-check'} 'cp-cover'
Assert 'cp-cover' 200
$s=Get-State
foreach($role in @('平面设计师','剪辑师')){
  $checks=if($role -eq '剪辑师'){@{文字=$true;形象=$true;比例=$true;开场=$true;工具转社区=$true;结尾=$true;简繁=$true;字幕下划线=$true;口播同步=$true;手机可读=$true;三版成片=$true;原图与文案=$true}}else{@{文字=$true;形象=$true;比例=$true}}
  $task=$s.tasks.$role
  $task=$s.tasks.$role;$body=@{action='deliver';actor=$role;expected_seq=$s.seq;request_key="deliver-$role";role=$role;task_id=$task.id;session='A';preview='preview';checks=$checks;evidence='self-check'}
  if($role -eq '剪辑师'){
    $parts=@('配音对齐','画面','简体标准','X版','繁体YouTube')
    $body.checkpoint_files=@{}
    foreach($part in $parts){$body.checkpoint_files[$part]=File-Ref $part}
    $body.checkpoint_evidence='self-check'
  }
  Post-Daily $body "deliver-$role"
  Assert "deliver-$role" 200
  $s=Get-State
  Post-Daily @{action='receive';actor='CEO';expected_seq=$s.seq;request_key="receive-$role";role=$role;task_id=$task.id;checks=$checks;evidence='CEO acceptance'} "receive-$role"
  Assert "receive-$role" 200
  $s=Get-State
}
if($s.status -ne '制作已验收'){$script:fails+="两岗验收后状态=$($s.status)"}
foreach($platform in @('X','B站','视频号','YouTube')){
  Post-Daily @{action='platform';actor='CEO';expected_seq=$s.seq;request_key="archive-$platform";platform=$platform;state='已交付';owner='站长';evidence="G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery/$platform"} "archive-$platform"
  Assert "archive-$platform" 200
  $s=Get-State
}
Post-Daily @{action='platform';actor='CEO';expected_seq=$s.seq;request_key='unknown-x';platform='X';state='待核';owner='站长';evidence='平台结果未知，禁止重发'} 'unknown-x'
Assert 'unknown-x' 200
$s=Get-State
if($s.platforms.'B站'.state -ne '已交付'){$script:fails+='一个平台未知误改其它平台'}
if($s.platforms.'X'.archived -ne $true){$script:fails+='先归档未落账'}
if($s.platforms.'X'.state -ne '待核'){$script:fails+='平台未知被误写成已确认'}

$p2=Package 'daily-v2' '口播'
Post-Daily @{action='revise';actor='CEO';expected_seq=$s.seq;request_key='revise-voice';package=$p2} 'revise-voice'
Assert 'revise-voice' 200
$s=Get-State
foreach($part in @('配音对齐','简体标准','X版','繁体YouTube')){
  if($null -ne $s.outputs.$part){$script:fails+="口播改版后 $part 未失效"}
}
if($null -eq $s.outputs.'封面'){$script:fails+='口播改版误删封面'}
if($null -eq $s.outputs.画面){$script:fails+='口播改版误删画面'}

$p3=Package 'daily-v3' '封面文字'
Post-Daily @{action='revise';actor='CEO';expected_seq=$s.seq;request_key='revise-cover';package=$p3} 'revise-cover'
Assert 'revise-cover' 200
$s=Get-State
if($null -eq $s.outputs.'配音对齐'){$script:fails+='只换封面误删配音'}
$s=Get-State
Post-Daily @{action='claim';actor='平面设计师';expected_seq=$s.seq;request_key='reclaim-cover';role='平面设计师';task_id=$design.id;session='B'} 'reclaim-cover'
Assert 'reclaim-cover' 200
$s=Get-State
Post-Daily @{action='checkpoint';actor='平面设计师';expected_seq=$s.seq;request_key='cover-new';role='平面设计师';task_id=$design.id;session='B';part='封面';file=(File-Ref 'cover-v3');evidence='cover-check'} 'cover-new'
Assert 'cover-new' 200
$s=Get-State
Post-Daily @{action='deliver';actor='平面设计师';expected_seq=$s.seq;request_key='deliver-cover-new';role='平面设计师';task_id=$design.id;session='B';preview='preview';checks=@{文字=$true;形象=$true;比例=$true};evidence='cover-check'} 'deliver-cover-new'
Assert 'deliver-cover-new' 200
$s=Get-State
Post-Daily @{action='receive';actor='CEO';expected_seq=$s.seq;request_key='receive-cover-new';role='平面设计师';task_id=$design.id;checks=@{文字=$true;形象=$true;比例=$true};evidence='CEO acceptance'} 'receive-cover-new'
Assert 'receive-cover-new' 200
$s=Get-State

$missing=Package 'daily-v4'
$missing.shots=@($missing.shots|Where-Object { -not ($_.section -eq '工具' -and $_.line -eq '工具 第 5 项') })
Post-Daily @{action='revise';actor='CEO';expected_seq=$s.seq;request_key='missing-tool-5';package=$missing} 'missing-tool-5'
Assert 'missing-tool-5' 200
$s=Get-State
if(-not (@($s.missing)|Where-Object {$_ -match '工具第5'})){$script:fails+='工具第5项缺图未显示'}
Post-Daily @{action='claim';actor='剪辑师';expected_seq=$s.seq;request_key='reclaim-edit';role='剪辑师';task_id=$edit.id;session='NEW'} 'reclaim-edit'
Assert 'reclaim-edit' 200
$s=Get-State
Post-Daily @{action='checkpoint';actor='剪辑师';expected_seq=$s.seq;request_key='wrong-session';role='剪辑师';task_id=$edit.id;session='STALE';part='画面';file=(File-Ref 'stale');evidence='stale'} 'wrong-session'
Assert 'wrong-session' 409
$late=@{action='revise';actor='CEO';expected_seq=1;request_key='late-old-seq';package=$p0}
Post-Daily $late 'late-old-seq'
Assert 'late-old-seq' 409
$cancel=@{action='cancel';actor='CEO';expected_seq=$s.seq;request_key='cancel';evidence='站长取消视频，文字版保留'}
Post-Daily $cancel 'cancel'
Assert 'cancel' 200
Post-Daily $cancel 'cancel-replay'
Assert 'cancel-replay' 200
$s=Get-State
if($s.status -ne '视频已取消'){$script:fails+="取消后状态=$($s.status)"}
Post-Daily @{action='revise';actor='CEO';expected_seq=$s.seq;request_key='after-cancel';package=$p0} 'after-cancel'
Assert 'after-cancel' 409

# 归档与平台独立：另开 2026-12-16 隔离期次，包日期与 POST 路径保持一致。
$pd=Package 'daily-v1'; $pd.day='2026-12-16'
$startD=@{action='start';actor='CEO';expected_seq=0;request_key='p-start';new_production=$true;package=$pd}
Call 'POST' '/api/days/2026-12-16/daily-production' $startD 'p-start'
Assert 'p-start' 200
$crossDay=@{action='start';actor='CEO';expected_seq=1;request_key='p-cross-day';new_production=$true;package=$p0}
Call 'POST' '/api/days/2026-12-16/daily-production' $crossDay 'p-cross-day'
Assert 'p-cross-day' 409
$ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
if($ps.package.day -ne '2026-12-16' -or $ps.package.revision -ne 'daily-v1'){$script:fails+='跨日请求改变了隔离快照'}
foreach($role in @('平面设计师','剪辑师')){
  Call 'POST' '/api/days/2026-12-16/daily-production' @{action='claim';actor=$role;expected_seq=$ps.seq;request_key="p-claim-$role";role=$role;task_id=$ps.tasks.$role.id;session='P'} "p-claim-$role"
  Assert "p-claim-$role" 200
  $ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
}
foreach($part in @('配音对齐','画面','简体标准','X版','繁体YouTube')){
  Call 'POST' '/api/days/2026-12-16/daily-production' @{action='checkpoint';actor='剪辑师';expected_seq=$ps.seq;request_key="p-cp-$part";role='剪辑师';task_id=$ps.tasks.'剪辑师'.id;session='P';part=$part;file=(File-Ref $part);evidence='self-check'} "p-cp-$part"
  Assert "p-cp-$part" 200
  $ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
}
Call 'POST' '/api/days/2026-12-16/daily-production' @{action='checkpoint';actor='平面设计师';expected_seq=$ps.seq;request_key='p-cover';role='平面设计师';task_id=$ps.tasks.'平面设计师'.id;session='P';part='封面';file=(File-Ref 'cover');evidence='cover-check'} 'p-cover'
Assert 'p-cover' 200
$ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
foreach($role in @('平面设计师','剪辑师')){
  $checks=if($role -eq '剪辑师'){@{文字=$true;形象=$true;比例=$true;开场=$true;工具转社区=$true;结尾=$true;简繁=$true;字幕下划线=$true;口播同步=$true;手机可读=$true;三版成片=$true;原图与文案=$true}}else{@{文字=$true;形象=$true;比例=$true}}
  Call 'POST' '/api/days/2026-12-16/daily-production' @{action='deliver';actor=$role;expected_seq=$ps.seq;request_key="p-deliver-$role";role=$role;task_id=$ps.tasks.$role.id;session='P';preview='preview';checks=$checks;evidence='self-check'} "p-deliver-$role"
  Assert "p-deliver-$role" 200
  $ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
  Call 'POST' '/api/days/2026-12-16/daily-production' @{action='receive';actor='CEO';expected_seq=$ps.seq;request_key="p-receive-$role";role=$role;task_id=$ps.tasks.$role.id;session='P';checks=$checks;evidence='CEO acceptance'} "p-receive-$role"
  Assert "p-receive-$role" 200
  $ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
}
foreach($platform in @('X','B站','视频号','YouTube')){
  Call 'POST' '/api/days/2026-12-16/daily-production' @{action='platform';actor='CEO';expected_seq=$ps.seq;request_key="p-archive-$platform";platform=$platform;state='已交付';owner='剪辑师';evidence="G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery/$platform"} "p-archive-$platform"
  Assert "p-archive-$platform" 200
  $ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
}
Call 'POST' '/api/days/2026-12-16/daily-production' @{action='platform';actor='CEO';expected_seq=$ps.seq;request_key='p-unknown-x';platform='X';state='待核';owner='站长';evidence='平台结果未知，禁止重发'} 'p-unknown-x'
Assert 'p-unknown-x' 200
$ps=(Call 'GET' '/api/days/2026-12-16/daily-production' $null 'p-read').response
if($ps.platforms.'B站'.state -ne '已交付'){$script:fails+='一个平台未知误改其它平台'}
if($ps.platforms.X.archived -ne $true){$script:fails+='先归档未落账'}
if($ps.platforms.X.state -ne '待核'){$script:fails+='平台未知被误写成已确认'}

$report=[ordered]@{generated_at=(Get-Date).ToUniversalTime().ToString('o');base=$base;events=$script:events;failures=$script:fails;case='D daily isolated replay'}
$report|ConvertTo-Json -Depth 30|Set-Content -LiteralPath (Join-Path $out 'isolated-report.json') -Encoding utf8
if($script:fails.Count){throw "D 回放断言失败：`n$($script:fails -join "`n")"}
'D ISOLATED REPLAY PASS'
