use super::{archived, digest, save, window, QUEUE};
use crate::{invalid,ApiResult,App};
use axum::{extract::{Path,State},http::{HeaderMap,StatusCode},Json};
use rusqlite::{params,Connection,OptionalExtension};
use serde::Deserialize;
use serde_json::{json,Value};
use std::{collections::BTreeSet,fs,sync::Arc,time::{Instant,SystemTime}};

// ===== X 六名单只读采集：已配对日常 Chrome 的单张工作指令通道 =====
// 本通道只读时间线，不发帖、不写平台、没有意图和预算概念。
// 服务端是唯一业务时钟：授单、到点、串行节奏、过窗结算都在这里；
// 扩展只按单张工作指令读一份名单并把原件交回。第二列已由旧 Edge
// 班在途覆盖，授单只应落在未达边界的名单上（plan_lists 按 ledger 判定）。
pub(crate) const INTAKE_TASK:&str="x_list_intake";
const INTAKE_ACCOUNT:&str="@ymtuanlive";
// 相邻两次采集之间的最短间隔只复用真实限制：旧班脚本 yangmao-x.ps1 拿到
// 全局互斥后有 30 秒启动缓冲，这是唯一有文献出处的时间常量。名单之间的
// 主要间隔从来是采集时长本身自然形成的（11/28 实测相邻完成间隔 5–35 分钟，
// 即每次采集本身的耗时），不存在"十分钟间隔"的文献依据，故不编造。
// 注意该间隔从 finish 交回起算（旧班从拿到互斥起算），两者都把串行压力下
// 的连续滚动隔开；真正的时间消耗始终是采集本身。
const INTAKE_GAP_SECONDS:i64=30;
const LEASE_INACTIVITY_TIMEOUT_SECONDS:i64=15*60;

// 名单晨班的业务日结构：采集窗口是业务日截止（当天 03:30 北京）向前 24 小时,
// 执行窗从截止开始到下一个业务日边界（次日 03:30）为止。这个地平线来自
// 班结构本身（收据窗 end 是当天 03:30、projection 按同一截止判定）,不是
// 运营规则；旧班没有任何时限常量（collect_list_posts 边界扫描模式连批次
// 上限都没有,死单靠人工监督发现）,所以本通道不编造"十二小时"之类的
// 运营截止。领取租约另有 15 分钟无进展线：服务端以领取、批次落账、可见性
// 回执和扩展续租心跳的最大值衡量活动；同实例更新一代 Service Worker 启动
// 时间晚于领取时间时，旧 worker 已不可能再持有该租约，立即按孤儿单结算并
// 释放串行位，不再等满整个业务日。
pub(crate) fn business_day(now:&chrono::DateTime<chrono::Utc>)->String{
    // 北京时间减去七个半小时落到自然日,就是当前业务日:
    // 03:30 之前属于昨天的班,03:30 起属于今天的班。
    let shifted=*now-chrono::Duration::minutes(210);
    shifted.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
        .date_naive().to_string()
}

fn released_lease_matches(receipt:Option<&str>,lease:&str)->bool{
    if lease.len()!=32{return false}
    let want=digest(lease.as_bytes());
    receipt.and_then(|raw|serde_json::from_str::<Value>(raw).ok())
        .and_then(|v|v["released_lease_sha256"].as_str().map(str::to_owned))
        .is_some_and(|found|found==want)
}

pub(crate) fn intake_schema(c:&Connection)->anyhow::Result<()>{
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_intake_jobs(
      id INTEGER PRIMARY KEY,day TEXT NOT NULL,list_id TEXT NOT NULL,actor TEXT NOT NULL,
      package TEXT NOT NULL,state TEXT NOT NULL,granted_at TEXT NOT NULL,due_at TEXT NOT NULL,
      deadline TEXT NOT NULL,claimed_at TEXT,lease TEXT,receipt TEXT,
      UNIQUE(day,list_id));")?;
    let mut existing=std::collections::BTreeSet::new();
    {
        let mut pragma=c.prepare("PRAGMA table_info(x_list_intake_jobs)")?;
        for name in pragma.query_map([],|r|r.get::<_,String>(1))?{existing.insert(name?);}
    }
    if !existing.contains("file_name"){
        c.execute_batch("ALTER TABLE x_list_intake_jobs ADD COLUMN file_name TEXT")?;
    }
    if !existing.contains("finished_at"){
        c.execute_batch("ALTER TABLE x_list_intake_jobs ADD COLUMN finished_at TEXT")?;
    }
    if !existing.contains("handover"){
        c.execute_batch("ALTER TABLE x_list_intake_jobs ADD COLUMN handover TEXT")?;
    }
    if !existing.contains("visibility_wait"){
        c.execute_batch("ALTER TABLE x_list_intake_jobs ADD COLUMN visibility_wait TEXT")?;
    }
    if !existing.contains("lease_heartbeat"){
        c.execute_batch("ALTER TABLE x_list_intake_jobs ADD COLUMN lease_heartbeat TEXT")?;
    }
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_intake_lane(
      day TEXT PRIMARY KEY,hold_until TEXT NOT NULL,reason TEXT NOT NULL,
      job_id INTEGER,set_at TEXT NOT NULL,cleared TEXT)")?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_intake_prior_attempts(
      job_id INTEGER NOT NULL,attempt INTEGER NOT NULL,due_at TEXT NOT NULL,
      claimed_at TEXT,finished_at TEXT NOT NULL,file_name TEXT NOT NULL,receipt TEXT NOT NULL,
      requeued_at TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,
      PRIMARY KEY(job_id,attempt),FOREIGN KEY(job_id) REFERENCES x_list_intake_jobs(id))")?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_intake_reservations(
      day TEXT NOT NULL,list_id TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL,
      PRIMARY KEY(day,list_id))")?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_intake_batches(
      job_id INTEGER,batch_no INTEGER,rows_json TEXT,row_count INTEGER,
      first_id TEXT,last_id TEXT,sha256 TEXT,received_at TEXT,
      UNIQUE(job_id,batch_no))")?;
    let mut cols=std::collections::BTreeSet::new();
    { let mut pragma=c.prepare("PRAGMA table_info(x_list_intake_jobs)")?;
      for name in pragma.query_map([],|r|r.get::<_,String>(1))?{cols.insert(name?);} }
    for (name,ddl) in [
        ("browser_engine","ALTER TABLE x_list_intake_jobs ADD COLUMN browser_engine TEXT"),
        ("browser_instance_id","ALTER TABLE x_list_intake_jobs ADD COLUMN browser_instance_id TEXT"),
        ("browser_profile_id","ALTER TABLE x_list_intake_jobs ADD COLUMN browser_profile_id TEXT"),
        ("browser_config_version","ALTER TABLE x_list_intake_jobs ADD COLUMN browser_config_version INTEGER"),
    ]{ if !cols.contains(name){c.execute_batch(ddl)?;} }
    Ok(())
}

fn no(m:&str)->crate::ApiError{invalid(StatusCode::CONFLICT,m)}

enum FrozenBrowser{Unchanged,Missing,Changed}

// finish 与 batch 共用同一套浏览器冻结比对：领取时冻结的三元组必须与当前
// 受管 Chrome 快照一致，否则原单不落账，也绝不换实例续采。
fn frozen_browser_state(tx:&Connection,id:i64,snap:Option<&Value>)->anyhow::Result<FrozenBrowser>{
    let Some(snap)=snap else{return Ok(FrozenBrowser::Unchanged)};
    let stored:Option<(Option<String>,Option<String>,Option<i64>)>=tx.query_row(
        "SELECT browser_engine,browser_instance_id,browser_config_version FROM x_list_intake_jobs WHERE id=?1",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(anyhow::Error::from)?;
    Ok(match stored {
        Some((None,None,None))=>FrozenBrowser::Missing,
        Some((Some(engine),Some(instance),Some(version)))
            if engine==snap["engine"] && instance==snap["instance_id"] && version==snap["config_version"] =>FrozenBrowser::Unchanged,
        _=>FrozenBrowser::Changed,
    })
}

fn handed_over_lists(v:&Value)->ApiResult<BTreeSet<String>>{
    let mut selected=BTreeSet::new();
    for item in v["lists"].as_array().ok_or_else(||no("必须明确指定交给 Chrome 的名单编号"))?{
        let id=item.as_str().ok_or_else(||no("名单编号必须是字符串"))?;
        if !QUEUE.iter().any(|s|s.1=="x"&&s.0==id){return Err(no("包含名单队列之外的编号"));}
        selected.insert(id.to_owned());
    }
    if selected.is_empty(){return Err(no("交出清单为空"));}
    Ok(selected)
}

pub(crate) fn validate_plan(path:&str)->anyhow::Result<()>{
    let _=plan_lists(std::path::Path::new(path))?;
    Ok(())
}

pub(crate) fn plan_lists(path:&std::path::Path)->anyhow::Result<Vec<String>>{
    let raw=fs::read(path)?;
    let v:Value=serde_json::from_slice(&raw)?;
    let lists=handed_over_lists(&v).map_err(|e|anyhow::anyhow!(e.1))?;
    Ok(lists.into_iter().collect())
}

// Shared grant core. The HTTP grant action and the morning scheduler both
// enter here so the business day boundary, seven-day ledger lookback, 24-hour
// execution window and boundary skip use one rule set.
pub(crate) fn grant_jobs(
    c: &Connection,
    app: &App,
    day: &str,
    actor: &str,
    lists: &std::collections::BTreeSet<String>,
    at: &str,
    expected_browser: Option<&Value>,
) -> anyhow::Result<Value> {
    crate::valid_day(day).map_err(|e| anyhow::anyhow!(e.1))?;
    if day != business_day(&chrono::DateTime::parse_from_rfc3339(at)?.with_timezone(&chrono::Utc)) {
        anyhow::bail!("授单只接受当前业务日");
    }
    if !crate::task_admin::dispatch_enabled(c, "x-intake")? {
        anyhow::bail!("名单采集车道已暂停，未授单");
    }
    if let Some(hold)=lane_hold(c, at)? {
        anyhow::bail!("账户级停点未解除（{}，持有到 {}），本业务日不再授单",
            hold["reason"].as_str().unwrap_or("unknown"), hold["hold_until"].as_str().unwrap_or(""));
    }
    let end=format!("{day}T03:30:00+08:00");
    let end_dt=chrono::DateTime::parse_from_rfc3339(&end)?.with_timezone(&chrono::Utc);
    let deadline_dt=end_dt+chrono::Duration::hours(24);
    if chrono::DateTime::parse_from_rfc3339(at)? >= deadline_dt {
        anyhow::bail!("该业务日的执行窗已结束，不再授单");
    }
    let snap=crate::browser_routing::browser_snapshot(c,"x-intake")?;
    // 站点核对(item 377 协调契约):调用方可附 expected_browser 四字段快照,
    // 与授单同事务逐字段比对;任一不符整单不授,旧调用方不带此字段照旧。
    if let Some(expected)=expected_browser{
        let mut mismatched=Vec::new();
        for key in ["engine","instance_id","profile_id","config_version"]{
            if expected[key]!=snap[key]{mismatched.push(key);}
        }
        if !mismatched.is_empty(){
            anyhow::bail!("浏览器身份与站点核对值不符（{}），未授单",mismatched.join("、"));
        }
    }
    let mut granted=Vec::new();
    let mut skipped=Vec::new();
    for list in QUEUE.iter().filter(|s|s.1=="x"){
        if !lists.contains(list.0){
            skipped.push(json!({"list_id":list.0,"reason":"not_handed_over"}));continue
        }
        let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs WHERE day=?1 AND list_id=?2)",
            rusqlite::params![day,list.0],|r|r.get(0))?;
        if exists{skipped.push(json!({"list_id":list.0,"reason":"already_granted"}));continue}
        let (proven,receipt)=intake_ledger(app,day,list.0)?;
        if proven.as_deref()==Some(end.as_str()){
            skipped.push(json!({"list_id":list.0,"reason":"boundary_reached"}));continue
        }
        let arrival=shift_evidence(app,day,list.0);
        if arrival.as_array().is_some_and(|entries|entries.iter().any(|e|e["complete"]==true)){
            skipped.push(json!({"list_id":list.0,"reason":"boundary_reached"}));continue
        }
        let start=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d")?
            .checked_sub_signed(chrono::Duration::days(1))
            .map(|d|format!("{d}T03:30:00+08:00"))
            .ok_or_else(|| anyhow::anyhow!("无法计算前一日 03:30 窗口"))?;
        let packet=intake_packet(day,list,&start,&end,receipt.as_deref());
        let deadline=deadline_dt.to_rfc3339();
        let due=if chrono::DateTime::parse_from_rfc3339(at)?>end_dt{at.to_owned()}else{end_dt.to_rfc3339()};
        let handover_record=json!({"specified_by":actor,"at":at,"arrived_evidence":arrival,"reservation":reservation(c,day,list.0)?});
        c.execute("INSERT OR IGNORE INTO x_list_intake_jobs(day,list_id,actor,package,state,granted_at,due_at,deadline,handover,browser_engine,browser_instance_id,browser_profile_id,browser_config_version)
            VALUES(?1,?2,?3,?4,'queued',?5,?6,?7,?8,?9,?10,?11,?12)",
            rusqlite::params![day,list.0,actor,packet.to_string(),at,due,deadline,handover_record.to_string(),
                snap["engine"].as_str(),snap["instance_id"].as_str(),snap["profile_id"].as_str(),snap["config_version"].as_i64()])?;
        let id=c.last_insert_rowid().max(0);
        granted.push(json!({"job_id":id,"list_id":list.0,"start":start,"end":end,
            "due_at":due,"due_at_beijing":crate::content_gates::beijing_rfc3339(Some(&due)),
            "deadline":deadline,"deadline_beijing":crate::content_gates::beijing_rfc3339(Some(&deadline)),
            "handover":handover_record,
            "browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],
                "profile_id":snap["profile_id"],"config_version":snap["config_version"]}}));
    }
    Ok(json!({"granted":granted,"skipped":skipped}))
}
pub(crate) fn schedule_grant(
    app:&App,
    c:&Connection,
    day:&str,
    actor:&str,
    lists:&[String],
    at:&str,
) -> anyhow::Result<Value> {
    let selected: std::collections::BTreeSet<String> = lists.iter().cloned().collect();
    if selected.is_empty(){ anyhow::bail!("交出名单为空"); }
    grant_jobs(c,app,day,actor,&selected,at,None)
}
fn beijing()->chrono::FixedOffset{chrono::FixedOffset::east_opt(28800).unwrap()}

pub(crate) fn technical_partial(receipt:&Value)->bool{
    receipt["boundary_reached"]==false && receipt["stop_scope"]=="job" &&
        // document_changed 中断纳入 technical_partial 族(2026-12-20 站长批准):
        // 形状=stop 在 receipt.stop 字段、detail 为空、outcome null(job42 实证)。
        // 原 four 滚动停点保持不变,新增 document_changed 族。
        // The reader may claim a boundary that the archived original disproves
        // (a repost seen as both context and original). That shift is unfinished.
        (matches!(receipt["stop"].as_str(),Some("scroll_stalled"|"scroll_failed"|"scroll_limit"|"timeline_gap"|"time_budget"
            |"boundary_reached"|"empty_window"))
         || (receipt["stop"].as_str()==Some("x_list_collect_failed:list_intake_document_changed")
             && receipt["detail"].is_null() && receipt["outcome"].is_null()))
}


fn operational_interruption(receipt:&Value)->bool{
    receipt["outcome"]=="undelivered" &&
        matches!(receipt["reason"].as_str(),Some("operator_revoked"|"lease_heartbeat_expired"))
}

fn recent_delivery(c:&Connection,at:&str)->anyhow::Result<bool>{
    Ok(c.query_row("SELECT EXISTS(
      SELECT 1 FROM x_list_intake_jobs WHERE state IN ('received','failed') AND julianday(finished_at)>julianday(?1,?2)
      UNION ALL SELECT 1 FROM x_list_intake_prior_attempts WHERE julianday(finished_at)>julianday(?1,?2))",
      rusqlite::params![at,format!("-{INTAKE_GAP_SECONDS} seconds")],|r|r.get(0))?)
}

fn next_queue_entry(c:&Connection,at:&str,reader_recovery:bool)->anyhow::Result<Option<i64>>{
    Ok(c.query_row("SELECT id FROM x_list_intake_jobs WHERE state='queued'
        AND julianday(due_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
        AND (?2 OR id<>19 OR NOT EXISTS(SELECT 1 FROM x_list_intake_prior_attempts WHERE job_id=19 AND attempt=2))
        ORDER BY julianday(due_at),due_at,id LIMIT 1",rusqlite::params![at,reader_recovery],|r|r.get(0)).optional()?)
}

// The legacy client did not record the navigation stage. Admit only these six
// original production receipts corroborated by the exact-version local reproduction;
// no other legacy document_changed is evidence of a pre-navigation failure.
fn local_entry_failure(id:i64,day:&str,list:&str,raw:&str,receipt:&Value)->bool{
    if receipt["outcome"]!="failed" || receipt["stop_scope"]!="job" ||
        !receipt["visibility_wait"].is_null() || !receipt["detail"]["network_evidence"].is_null(){
        return false;
    }
    let detail=&receipt["detail"]["local_entry"];
    if matches!(receipt["reason"].as_str(),Some("list_intake_local_entry_unavailable"|
        "x_list_collect_failed:list_intake_local_entry_unavailable")){
        return detail["phase"]=="before_navigation" && detail["reason"]=="address_unavailable" &&
            detail["navigation_dispatched"]==false;
    }
    if day!="2026-12-03" || receipt["reason"]!="x_list_collect_failed:list_intake_document_changed"{
        return false;
    }
    const LEGACY:&[(i64,&str,&str)]=&[
        (17, "2082851520417255750", "059947e88aab4dede2c1b66e8cf1d6b498bc034db1d2c3a31f4caa3bd3331db3"),
        (18, "2082167563086151821", "5da93098cbc7eccc524969bd22481f12898b6a25d7becdddea8e47d3554dbb25"),
        (19, "2083262800521224237", "58dc6ae5f369158217941108b72ea99ab5a740c6db8f2aab8ce19e524afc8a06"),
        (20, "2082177169078251627", "5f906c550dafb9a6456240cbfca7d7fe5665ad1bace1fb366256951dbeb04845"),
        (21, "2082167416352579643", "b5697329fbff403a31233a0441c4a797f5f081659152118a76454cd23facf891"),
        (22, "2102660574173606223", "ba6288017f88033d97e4ebfd95ec4fc325fdf30548438dc24ad439f0e3575170"),
    ];
    LEGACY.iter().any(|&(job,source,sha)|id==job && list==source && digest(raw.as_bytes())==sha)
}

fn known_preproof_failed(id:i64,day:&str,list:&str,raw:&str,receipt:&Value,visibility_wait:Option<&str>)->bool{
    id==19 && day=="2026-12-03" && list=="2083262800521224237"
        && receipt["outcome"]=="failed" && receipt["stop_scope"]=="job" && receipt["stop"].is_null()
        && receipt["detail"]["network_evidence"].is_null()
        && digest(raw.as_bytes())=="4624f5d3abfedd45f3866ed3ac2816c86d03170ca78b7b16aa3dbab2875f9d32"
        && visibility_wait.and_then(|v|serde_json::from_str::<Value>(v).ok())
            .is_some_and(|v|v==receipt["visibility_wait"]&&v["phase"]=="before_navigation"&&v["status"]=="resumed")
}

fn known_preproof_prior(c:&Connection,id:i64)->anyhow::Result<bool>{
    let receipt:Option<String>=c.query_row("SELECT receipt FROM x_list_intake_prior_attempts
        WHERE job_id=?1 AND attempt=1 AND file_name=''",[id],|r|r.get(0)).optional()?;
    Ok(receipt.is_some_and(|raw|digest(raw.as_bytes())=="58dc6ae5f369158217941108b72ea99ab5a740c6db8f2aab8ce19e524afc8a06"))
}

// 未达平台零捕获环境失败(2026-12-20 站长批准,h scaffolding msg_05163998fd2d):
// 覆盖 list_intake_document_changed 与 list_intake_account_or_page_unconfirmed
// 两个 reason——前者是导航/文档在到达 X 前或到达后即变,后者是到达 X 但
// 账号/页面确认探测全零渲染。两者共同特征:未产生捕获文件(file_name IS NULL)、
// 未达平台零捕获(无 capture.count>0 的原件)、receipt 形状精确可判。
// 用类别自证(形状判定),不用哈希绑定——与 local_entry_failure 的 6 条
// LEGACY 哈希不同,本类覆盖所有日期的同型失败。
// 2026-12-21 增补 signal timed out 的 activation 零捕获形状(job52 续办通道):
// pre_nav 激活阶段 API 抛错、连时间线都没采起来才可续办;真采了一半的超时
// (count>0 或 batch_count>0)不属于环境失败。
fn activation_zero_capture(detail:&Value)->bool{
    if !detail.is_object() || !detail["network_evidence"].is_null(){return false;}
    let cb=&detail["capture_boundary"];
    if !cb.is_object(){return false;}
    // 零捕获:一条帖子都没采到、一个批次都没跑完,也没有未提取/异常行。
    if cb["count"].as_i64()!=Some(0){return false;}
    if cb["batches_shape"]["batch_count"].as_i64()!=Some(0){return false;}
    if cb["unextracted_rows"]["count"].as_i64().unwrap_or(0)!=0{return false;}
    if cb["anomaly_rows"]["count"].as_i64().unwrap_or(0)!=0{return false;}
    let stop=cb["stop_reason"].as_str().unwrap_or("");
    if stop.strip_prefix("x_list_collect_failed:").unwrap_or(stop)!="signal timed out"{return false;}
    // activation 证据必须落在 pre_nav 阶段且确实失败:pre_nav 记账存在,
    // 且窗口/标签激活 API 明确抛错或失败。仅 win_focused_before=false 不算——
    // 那是正常的「激活前未聚焦」,激活成功后照样能采。
    let act=&detail["activation"];
    if !act.is_object(){return false;}
    let pre=&act["pre_nav"];
    if !pre.is_object(){return false;}
    let has_error=|v:&Value|v.as_str().is_some_and(|s|!s.trim().is_empty());
    let api_error=has_error(&pre["error"]) || has_error(&act["window_birth"]["error"]);
    let update_failed=pre["win_update_ok"].as_bool()==Some(false)
        || pre["tab_update_ok"].as_bool()==Some(false);
    api_error||update_failed
}

pub(crate) fn environment_failed(id:i64,_day:&str,_list:&str,_raw:&str,receipt:&Value)->bool{
    if receipt["outcome"]!="failed" || receipt["stop_scope"]!="job"{
        return false;
    }
    let reason=receipt["reason"].as_str().unwrap_or("");
    // 允许 x_list_collect_failed: 前缀(服务端包装)与裸 reason 两种形态。
    let bare=reason.strip_prefix("x_list_collect_failed:").unwrap_or(reason);
    match bare{
        "list_intake_document_changed"=>{
            // document_changed:导航/文档在到达 X 前或到达后即变。
            // 形状:detail 可为 null 或含 local_entry/list_identity/network_evidence,
            // 关键是没有 capture 数据且 stop_scope=job。
            // visibility_wait 可有可无(before_navigation/during_capture 均可)。
            receipt["detail"].is_object()||receipt["detail"].is_null()
        },
        "list_intake_account_or_page_unconfirmed"=>{
            // account_or_page_unconfirmed:到达 X 但账号/页面确认探测全零渲染。
            // 形状:detail.list_identity 必须存在且含 controls 证据
            // (avatars/profiles/match/exact_url 等字段),证明探测确实跑过
            // 但全零——这与「探测没跑」的 document_changed 区分开。
            let detail=&receipt["detail"];
            let identity=&detail["list_identity"];
            identity.is_object() && identity["controls"].is_object() &&
                identity["controls"]["avatars"].is_number() &&
                identity["controls"]["profiles"].is_number()
        },
        "signal timed out"=>activation_zero_capture(&receipt["detail"]),
        _=>false,
    }
}

// 第四发(attempt==3)一次性部署证明闸:调用方自报的 fix_deployment_proof
// 字段本身不构成证据。服务端单方面实读 browser_extension_runtime 最新行
// (按 last_seen_at 最新,并列取 rowid 最新):(a) 该行 build_id 必须与证明串
// 逐字一致;(b) 该行 last_seen_at 距服务端当前时刻不超过 120 秒,陈旧心跳
// 不算数,库内时刻按 RFC3339 解析。缺字段、空串、无心跳行、build_id 不符、
// 心跳陈旧一律拒授,文案如实说明缺什么。
fn fixproof_verify(tx:&Connection,v:&Value)->ApiResult<()>{
    let proof=v["fix_deployment_proof"].as_str().filter(|s|!s.is_empty())
        .ok_or_else(||no("第四发补缺必须带 fix_deployment_proof 部署证明字段（非空字符串），未登记补缺"))?;
    let row:Option<(String,String)>=tx.query_row(
        "SELECT build_id,last_seen_at FROM browser_extension_runtime ORDER BY last_seen_at DESC,rowid DESC LIMIT 1",
        [],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?;
    let Some((build_id,last_seen))=row else{
        return Err(no("扩展运行时表没有心跳行，无法核验部署证明，未登记补缺"));
    };
    if build_id!=proof{
        return Err(no(&format!("部署证明与扩展运行中 build_id 不符（实读={build_id}），未登记补缺")));
    }
    let seen=chrono::DateTime::parse_from_rfc3339(&last_seen)
        .map_err(|_|no("扩展运行时心跳时刻无法按 RFC3339 解析，未登记补缺"))?;
    if chrono::Utc::now().signed_duration_since(seen.with_timezone(&chrono::Utc)).num_seconds().abs()>120{
        return Err(no("扩展运行时心跳距服务端当前时刻超过 120 秒，部署证明无效，未登记补缺"));
    }
    Ok(())
}

fn prior_attempts(c:&Connection,id:i64)->anyhow::Result<Vec<Value>>{
    let mut stmt=c.prepare("SELECT attempt,due_at,claimed_at,finished_at,file_name,receipt,requeued_at,actor,reason
        FROM x_list_intake_prior_attempts WHERE job_id=?1 ORDER BY attempt")?;
    let rows=stmt.query_map([id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,String>(6)?,
        r.get::<_,String>(7)?,r.get::<_,String>(8)?)))?;
    let mut out=Vec::new();
    for row in rows{
        let (attempt,due,claimed,finished,file,receipt,requeued,actor,reason)=row?;
        out.push(json!({"attempt":attempt,"due_at":due,"claimed_at":claimed,"finished_at":finished,"file":(!file.is_empty()).then_some(file),
            "receipt":serde_json::from_str::<Value>(&receipt)?,"continued_at":requeued,"continued_by":actor,"reason":reason}));
    }
    Ok(out)
}

// 停点分级：针对本名单的请求拒绝只结本单（job），已实见的登录墙、页面挑战、
// 访问拒绝是同一 Chrome 账户级问题（account）——后者派下一列只会撞同一堵墙,
// 所以车道持有到业务日结束,由服务端在 next/claim/grant 一体执行。
// 429 不预设升级:有网络证据时主文档级才算账户级,分页等子请求 429 只是本单
// 的停止理由;没有证据按瞬时分页对待,绝不把瞬时 429 升到全账号。
pub(crate) fn stop_scope(reason:&str,network_evidence:&Value)->&'static str{
    match reason{
        // 已实见的登录墙、页面挑战、访问拒绝、账号不符都是同一 Chrome 账户级
        // 问题：名单页直接看见登录身份与本单账号不同时,派下一列读出来的也是
        // 错误账户的时间线,所以同样持有车道。账号字段只比对,不发登录不重试。
        "x_login_required"|"x_captcha_required"|"x_forbidden"|"x_account_mismatch"=>"account",
        "x_safety_cooldown"=>{
            if network_evidence["request_type"].as_str()==Some("document"){"account"}else{"job"}
        },
        _=>"job",
    }
}

fn lane_hold(tx:&Connection,at:&str)->anyhow::Result<Option<Value>>{
    let row=tx.query_row("SELECT day,hold_until,reason,job_id,set_at FROM x_list_intake_lane
        WHERE cleared IS NULL AND julianday(hold_until)>julianday(?1) ORDER BY set_at DESC LIMIT 1",
        [at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,Option<i64>>(3)?,r.get::<_,String>(4)?))).optional()?;
    Ok(row.map(|(day,until,reason,job,set)|json!({"day":day,"hold_until":until,"reason":reason,"job_id":job,"set_at":set})))
}

// 账户级停点入账：持有到该业务日结束（次日 03:30）为止,届时自然过期,
// 不跨日传染;操作岗可用 clear_hold 显式解除。
fn record_account_hold(tx:&Connection,day:&str,job:i64,reason:&str,at:&str)->anyhow::Result<()>{
    let end=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d")
        .map_err(|e|anyhow::anyhow!("业务日格式错误:{e}"))?+chrono::Duration::days(1);
    let until=format!("{end}T03:30:00+08:00");
    tx.execute("INSERT INTO x_list_intake_lane VALUES(?1,?2,?3,?4,?5,NULL)
        ON CONFLICT(day) DO UPDATE SET hold_until=excluded.hold_until,reason=excluded.reason,
        job_id=excluded.job_id,set_at=excluded.set_at,cleared=NULL",
        rusqlite::params![day,until,reason,job,at])?;
    Ok(())
}

// 届满/失活结算：领单后超过 deadline 仍无交回（浏览器休眠、系统挂起、
// 扩展断线），或租约 15 分钟没有领取后进展证据，本单明确转为 undelivered。
// 收据写明清算时刻、检测方式、原租约与领取/最后活动时刻，lease 列原样保留
// 供迟交对账，原单(package/窗口)一律不动。结算后它不再占用全局串行位，其他
// 名单照常放行；同一天 UNIQUE(day,list_id) 依然阻止重授，恢复只能走带原
// 回执散列的 continue 补缺。本函数在每个读写事务开头惰性执行，不依赖浏览器
// 在线或任何人打开页面。
fn parse_utc(raw:&str)->Option<chrono::DateTime<chrono::Utc>>{
    chrono::DateTime::parse_from_rfc3339(raw).ok().map(|d|d.with_timezone(&chrono::Utc))
}

fn later_time(a:Option<chrono::DateTime<chrono::Utc>>,b:Option<chrono::DateTime<chrono::Utc>>)
    ->Option<chrono::DateTime<chrono::Utc>>{
    match (a,b){(Some(x),Some(y))=>Some(x.max(y)),(Some(x),None)=>Some(x),(None,y)=>y}
}

fn json_observed(value:&Option<Value>)->Option<chrono::DateTime<chrono::Utc>>{
    value.as_ref().and_then(|v|v["observed_at"].as_str()).and_then(parse_utc)
}

fn intake_batch_activity(tx:&Connection,id:i64,claimed:Option<chrono::DateTime<chrono::Utc>>)
    ->anyhow::Result<(Option<chrono::DateTime<chrono::Utc>>,i64,Option<String>)>{
    // 批次表跨补缺保留断点账；当前租约的活动只认本次 claimed_at 之后
    // 收到的批次，上一发留下的旧批次不能替新租约续命。
    let claimed_raw=claimed.map(|d|d.to_rfc3339());
    let (raw,count):(Option<String>,i64)=tx.query_row(
        "SELECT MAX(received_at),COUNT(*) FROM x_list_intake_batches
         WHERE job_id=?1 AND (?2 IS NULL OR julianday(received_at)>=julianday(?2))",
        params![id,claimed_raw],|r|Ok((r.get(0)?,r.get(1)?)))?;
    let parsed=raw.as_deref().and_then(parse_utc);
    Ok((parsed,count,raw))
}

fn worker_restart_after_claim(tx:&Connection,engine:Option<&str>,instance:Option<&str>,
    claimed:chrono::DateTime<chrono::Utc>)->anyhow::Result<Option<chrono::DateTime<chrono::Utc>>>{
    let (Some(engine),Some(instance))=(engine,instance) else{return Ok(None)};
    let mut st=tx.prepare("SELECT booted_at FROM browser_extension_runtime WHERE engine=?1 AND instance_uuid=?2")?;
    let rows=st.query_map(params![engine,instance],|r|r.get::<_,String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.iter().filter_map(|raw|parse_utc(raw)).filter(|booted|*booted>claimed).max())
}

pub(crate) fn settle_expired(tx:&Connection,at:&str)->anyhow::Result<u64>{
    let now=parse_utc(at).ok_or_else(||anyhow::anyhow!("结算时刻格式错误"))?;
    let mut st=tx.prepare("SELECT id,state,lease,claimed_at,visibility_wait,lease_heartbeat,browser_engine,browser_instance_id,deadline
        FROM x_list_intake_jobs
        WHERE (state='queued' AND julianday(deadline)<=julianday(?1))
           OR state IN ('claimed','capturing')")?;
    let rows=st.query_map([at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?,
        r.get::<_,Option<String>>(6)?,r.get::<_,Option<String>>(7)?,r.get::<_,String>(8)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut settled=0;
    for (id,state,lease,claimed,wait,heartbeat,browser_engine,browser_instance,deadline) in rows{
        let deadline_expired=parse_utc(&deadline).is_some_and(|cutoff|cutoff<=now);
        if state=="queued"&&!deadline_expired{continue}
        let wait=wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
        let heartbeat=heartbeat.and_then(|value|serde_json::from_str::<Value>(&value).ok());
        let mut detection=None;
        let mut latest_activity=None;
        let mut worker_reboot=None;
        let mut batch_count=0;
        let mut last_batch_raw=None;
        if state!="queued"{
            let claimed_dt=claimed.as_deref().and_then(parse_utc);
            latest_activity=later_time(latest_activity,claimed_dt);
            latest_activity=later_time(latest_activity,json_observed(&wait));
            latest_activity=later_time(latest_activity,json_observed(&heartbeat));
            let (batch_latest,count,batch_raw)=intake_batch_activity(tx,id,claimed_dt)?;
            batch_count=count;
            last_batch_raw=batch_raw;
            latest_activity=later_time(latest_activity,batch_latest);
            if let Some(claimed_dt)=claimed_dt{
                worker_reboot=worker_restart_after_claim(tx,browser_engine.as_deref(),browser_instance.as_deref(),claimed_dt)?;
            }
            if !deadline_expired{
                if worker_reboot.is_some(){
                    detection=Some("worker_restart");
                }else{
                    let inactive=latest_activity
                        .map(|last|(now-last).num_seconds()>=LEASE_INACTIVITY_TIMEOUT_SECONDS)
                        .unwrap_or(true);
                    if inactive{detection=Some("inactivity_timeout")}
                }
                if detection.is_none(){continue}
            }
        }
        let reason=if !deadline_expired{"lease_heartbeat_expired"}
            else if state=="queued"{"window_closed_before_claim"}
            else if wait.as_ref().is_some_and(|v|v["status"]=="waiting"){"window_closed_while_waiting_for_visibility"}
            else{"claim_expired_without_receipt"};
        let mut receipt=serde_json::json!({"outcome":"undelivered","reason":reason,"visibility_wait":wait,
            "settled_at":at,"claimed_at":claimed,
            "lease_evidence":lease.as_deref().map(|s|format!("{s:.8}")),
            "released_lease_sha256":lease.as_deref().map(|s|digest(s.as_bytes()))});
        if state!="queued"{
            receipt["batches_received"]=json!(batch_count);
            receipt["last_batch_received_at"]=json!(last_batch_raw);
            receipt["last_activity_at"]=json!(latest_activity.map(|d|d.to_rfc3339()));
            receipt["lease_heartbeat"]=json!(heartbeat);
            if let Some(booted)=worker_reboot{
                receipt["worker_restart"]=json!({"booted_at":booted.to_rfc3339(),"browser_engine":browser_engine,
                    "browser_instance_id":browser_instance});
            }
        }
        receipt["note"]=json!(if deadline_expired{
            "业务窗口已关闭；原派单与领取记录保留，活动租约已释放，不重授"
        }else{
            "领取租约无进展或所属 Service Worker 已被新一代取代；原派单与领取记录保留，活动租约已释放，不重授"
        });
        if let Some(kind)=detection{
            receipt["detection"]=json!(kind);
            receipt["inactivity_timeout_seconds"]=json!(LEASE_INACTIVITY_TIMEOUT_SECONDS);
        }
        settled+=tx.execute("UPDATE x_list_intake_jobs SET state='undelivered',receipt=?2,finished_at=?3,lease=NULL,lease_heartbeat=NULL
            WHERE id=?1 AND state IN ('queued','claimed','capturing')",
            rusqlite::params![id,receipt.to_string(),at])?;
    }
    Ok(settled as u64)
}

// From the oldest verified window in this horizon, extend coverage only through touching or overlapping proof.
fn intake_ledger(app:&App,day:&str,list:&str)->anyhow::Result<(Option<String>,Option<String>)>{
    let root=app.docs.join("sources/x/raw");
    let dir=match root.canonicalize(){Ok(p)=>p,Err(_)=>return Ok((None,None))};
    let today=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d")
        .map_err(|_|anyhow::anyhow!("业务日格式错误"))?;
    let oldest=today.checked_sub_signed(chrono::Duration::days(7)).unwrap_or(today);
    let suffix=format!("-list-{list}-morning-");
    let mut intervals=Vec::new();
    for entry in fs::read_dir(&dir)?.flatten(){
        let name=entry.file_name().to_string_lossy().into_owned();
        if !name.get(10..).is_some_and(|s|s.starts_with(&suffix)&&s.ends_with(".json"))
            || !entry.file_type().is_ok_and(|t|t.is_file()){continue}
        let Some(file_day)=name.get(..10)else{continue};
        let Ok(date)=chrono::NaiveDate::parse_from_str(file_day,"%Y-%m-%d")else{continue};
        if date<oldest || date>today{continue}
        let cutoff=format!("{file_day}T03:30:00+08:00");
        let Ok((_bytes,v))=archived(&dir,&entry.path())else{continue};
        let Some((_,Some(from)))=window::inspect_x_window(&v,file_day,&cutoff,list)else{continue};
        let end=chrono::DateTime::parse_from_rfc3339(&cutoff)?;
        intervals.push((from,end,name));
    }
    intervals.sort_unstable();
    let mut coverage=None;
    for (from,end,name) in intervals{
        match coverage.as_ref(){
            None=>coverage=Some((end,name)),
            Some((prior,_)) if from>*prior=>break,
            Some((prior,_)) if end>*prior=>coverage=Some((end,name)),
            _=>{}
        }
    }
    Ok(coverage.map_or((None,None),|(end,name)|(Some(end.to_rfc3339()),Some(name))))
}

// 今日已到账的名单原件证据快照：只列事实（文件、停点原因、边界是否完整），
// 不做任何判定。部分原件不构成覆盖，也不构成交出——它们只是操作岗指定
// 交出范围时应当看到的东西。
fn shift_evidence(app:&App,day:&str,list:&str)->Value{
    let root=app.docs.join("sources/x/raw");
    let Ok(dir)=root.canonicalize() else{return json!([])};
    let prefix=format!("{day}-list-{list}-morning-");
    let cutoff=format!("{day}T03:30:00+08:00");
    let mut out=Vec::new();
    if let Ok(entries)=fs::read_dir(&dir){
        for entry in entries.flatten(){
            let name=entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with(&prefix)||!name.ends_with(".json"){continue}
            let Ok((_bytes,v))=archived(&dir,&entry.path())else{
                out.push(json!({"file":name,"state":"unreadable"}));continue;
            };
            let complete=window::inspect_x(&v,day,&cutoff,list).map(|(_,done)|done).unwrap_or(false);
            out.push(json!({"file":name,"stop":v["boundary"]["stop_reason"],
                "complete":complete,"collected_at":v["collected_at"]}));
        }
    }
    json!(out)
}

// 单张工作指令的包：服务端把窗口、名单、文件命名和完成条件一次算清，
// 扩展只负责读页面并按原格式回交。窗口规则沿用旧班：until 是最早未达
// 边界，daily_start 比它晚一天，end 是当天 03:30；漏采日回补的阶梯由
// 服务端在授单时写进 history_gaps_before_read，扩展不参与推断。
pub(crate) fn intake_packet(day:&str,list:&super::Source,start:&str,end:&str,receipt:Option<&str>)->Value{
    let start_day=&start[..10];
    let end_day=&end[..10];
    let daily_start=if start_day==end_day{
        start.to_string()
    }else{
        let day_before_end=chrono::NaiveDate::parse_from_str(end_day,"%Y-%m-%d").ok()
            .and_then(|d|d.checked_sub_signed(chrono::Duration::days(1)))
            .map(|d|format!("{d}T03:30:00+08:00"));
        match day_before_end{
            Some(candidate) if candidate.as_str()>start=>candidate,
            _=>start.to_string(),
        }
    };
    // 缺口阶梯：从 start 所在的边界日起，逐日列到 end 前一天为止的未补窗口。
    let mut gaps=Vec::new();
    if let (Ok(mut cursor),Ok(last))=(chrono::NaiveDate::parse_from_str(start_day,"%Y-%m-%d"),
        chrono::NaiveDate::parse_from_str(end_day,"%Y-%m-%d")){
        while cursor<last{
            let next=cursor+chrono::Duration::days(1);
            gaps.push(json!([format!("{cursor}T03:30:00+08:00"),format!("{next}T03:30:00+08:00")]));
            cursor=next;
        }
    }
    json!({"list_id":list.0,"list_url":list.2,"account":INTAKE_ACCOUNT,
        "readonly":true,"window":{"date":day,"start":start,"daily_start":daily_start,"end":end,
            "previous_receipt":receipt,"history_gaps_before_read":gaps},
        "collect":{"max_gap_seconds":480,"note":"engagement numbers are as rendered; treat as approximate"}})
}

fn reservation(c:&Connection,day:&str,list:&str)->anyhow::Result<Option<Value>>{
    Ok(c.query_row("SELECT actor,reason,recorded_at FROM x_list_intake_reservations WHERE day=?1 AND list_id=?2",
        params![day,list],|r|Ok(json!({"list_id":list,"actor":r.get::<_,String>(0)?,"reason":r.get::<_,String>(1)?,
            "recorded_at":r.get::<_,String>(2)?}))).optional()?)
}

fn settle_due(app:&App,at:&str)->anyhow::Result<()> {
    let due:bool=crate::connection_read(&app.db)?.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs
            WHERE (state='queued' AND julianday(deadline)<=julianday(?1))
               OR state IN ('claimed','capturing'))",
        [at],|r|r.get(0))?;
    if due {
        let _role=crate::pool::enter_http_write_role("x-list-intake/settle");
        let mut writer=crate::connection(&app.db)?;
        let tx=writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        settle_expired(&tx,at)?;
        tx.commit()?;
    }
    Ok(())
}

fn runtime_activation_pending(c:&Connection,at:&str)->anyhow::Result<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_activation
        WHERE id=1 AND state='pending' AND julianday(expires_at)>julianday(?1))",
        [at],|r|r.get(0))?)
}

fn poll_next(app:&App,reader_recovery:bool)->ApiResult<Value> {
    let at=chrono::Utc::now().to_rfc3339();
    settle_due(app,&at)?;
    // This is only a hint. Claim repeats the lane, browser, clock and queue checks under the writer.
    let mut reader=crate::connection_read(&app.db)?;
    let tx=reader.transaction().map_err(anyhow::Error::from)?;
    if !crate::task_admin::dispatch_enabled(&tx,"x-intake")? {
        return Ok(json!({"job":null,"channel_enabled":false}));
    }
    if runtime_activation_pending(&tx,&at)? {
        return Ok(json!({"job":null,"channel_enabled":true,"activation_pending":true}));
    }
    if let Some(hold)=lane_hold(&tx,&at)? {
        return Ok(json!({"job":null,"channel_enabled":true,"lane_hold":hold}));
    }
    if recent_delivery(&tx,&at)? {return Ok(json!({"job":null}));}
    let browser=crate::browser_routing::browser_snapshot(&tx,"x-intake").map_err(|e|no(&e.to_string()))?;
    if browser["engine"]!="chrome" || browser["managed_by"]!="yangmao-ops" {
        return Ok(json!({"job":null,"browser_blocked":"选定的受管 Chrome 不可用；未借用其他浏览器"}));
    }
    let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs
        WHERE state IN ('claimed','capturing') AND julianday(deadline)>julianday(?1))",
        [at.as_str()],|r|r.get(0)).map_err(anyhow::Error::from)?;
    let id=if busy{None}else{next_queue_entry(&tx,&at,reader_recovery)?};
    Ok(json!({"job":id.map(|id|json!({"id":id}))}))
}

fn intake_lists(app:&App,day:&str)->ApiResult<Value>{
    let now=chrono::Utc::now();
    settle_due(app,&now.to_rfc3339())?;
    let mut ledgers=Vec::new();
    for list in QUEUE.iter().filter(|s|s.1=="x") {
        ledgers.push((list,intake_ledger(app,day,list.0)?));
    }
    let reader=crate::connection_read(&app.db)?;
    let c=&*reader;
    let enabled=crate::task_admin::dispatch_enabled(c,"x-intake")?;
    let hold=lane_hold(c,&now.to_rfc3339())?;
    let mut lists=Vec::new();
    for (list,(proven,receipt)) in ledgers {
        let reservation=reservation(c,day,list.0)?;
        let job:Option<(i64,String,Option<String>,Option<String>,String,String,Option<String>,Option<String>,Option<String>,Option<String>)>=c.query_row(
            "SELECT id,state,claimed_at,receipt,due_at,deadline,finished_at,handover,visibility_wait,file_name FROM x_list_intake_jobs WHERE day=?1 AND list_id=?2",
            rusqlite::params![day,list.0],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?,r.get(8)?,r.get(9)?)))
            .optional().map_err(|e|anyhow::Error::from(e))?;
        let job=if let Some((id,state,claimed,receipt,due,deadline,finished,handover,visibility_wait,file))=job{
            let attempts=prior_attempts(c,id)?;
            let parsed=receipt.as_deref().and_then(|s|serde_json::from_str::<Value>(s).ok());
            let local=state=="failed" && file.is_none() && visibility_wait.is_none() && attempts.is_empty() &&
                claimed.is_some() && finished.is_some() &&
                receipt.as_deref().zip(parsed.as_ref()).is_some_and(|(raw,p)|local_entry_failure(id,day,list.0,raw,p));
            let known_preproof=state=="failed" && file.is_none() && claimed.is_some() && finished.is_some()
                && attempts.len()==1 && receipt.as_deref().zip(parsed.as_ref()).is_some_and(|(raw,p)|
                    known_preproof_failed(id,day,list.0,raw,p,visibility_wait.as_deref()))
                && known_preproof_prior(c,id).map_err(|e|anyhow::Error::from(e))?;
            // 未达平台零捕获环境失败:document_changed/account_or_page_unconfirmed。
            // 证据要件:file_name IS NULL + 捕获行零(无 capture 文件)+
            // receipt 形状精确 + attempt 上限 3(首次与两次补缺重试;第三发
            // 走 fix_deployment_proof 部署证明闸,由 continue 实读核验,
            // preview 无 proof 字符串只用 fixproof_required 如实标注)。
            // 用类别自证(形状判定),不用哈希绑定。
            let environment=state=="failed" && file.is_none() && claimed.is_some() && finished.is_some()
                && attempts.len()<=2 && receipt.as_deref().zip(parsed.as_ref()).is_some_and(|(raw,p)|
                    environment_failed(id,day,list.0,raw,p));
            let partial=state=="received" && parsed.as_ref().is_some_and(technical_partial);
            let operational_finish=finished.is_some() || parsed.as_ref()
                .and_then(|p|p["settled_at"].as_str().or_else(||p["revoked_at"].as_str())).is_some();
            let operational=state=="undelivered" && file.is_none() && operational_finish &&
                parsed.as_ref().is_some_and(operational_interruption);
            let continuation_eligible=enabled && hold.is_none() && day==business_day(&now)
                && chrono::DateTime::parse_from_rfc3339(&deadline).is_ok_and(|cutoff|cutoff>now)
                && (local||known_preproof||environment||partial||operational);
            let continuation_kind=if !continuation_eligible{None}else if local{Some("local_entry_before_navigation")}
                else if known_preproof{Some("known_reader_099_failure")}
                else if environment{Some("environment_zero_capture")}
                else if operational{Some("operational_interruption")}else{Some("technical_partial")};
            let expected_receipt_sha256=if continuation_eligible&&(local||known_preproof||environment||operational){
                receipt.as_deref().map(|r|digest(r.as_bytes()))}else{None};
            Some(json!({"id":id,"state":state,"claimed_at":claimed,"due_at":due,"deadline":deadline,"finished_at":finished,
                "handover":handover.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
                "visibility_wait":visibility_wait.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
                "continuation_eligible":continuation_eligible,"continuation_kind":continuation_kind,
                "fixproof_required":continuation_eligible&&environment&&attempts.len()==2,
                "expected_receipt_sha256":expected_receipt_sha256,"receipt":parsed,"attempt":attempts.len()+1,"prior_attempts":attempts}))
        }else{None};
        let owner=if reservation.is_some()||job.is_some(){"workbench"}else{"legacy"};
        lists.push(json!({"list_id":list.0,"url":list.2,
            "proven_until":proven,"receipt_file":receipt,"execution_owner":owner,"reservation":reservation,"job":job}));
    }
    Ok(json!({"day":day,"lane":INTAKE_TASK,"lists":lists,
        "channel_enabled":enabled,"lane_hold":hold}))
}

pub(crate) async fn intake_apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    // 动作分两层与短帖同构：授单/授予/维护只在工作台页面；领取、交回原件
    // 与只读查询允许已配对扩展。本通道永远只读时间线，没有任何写平台动作。
    let action_field=v["action"].as_str().unwrap_or("");
    if matches!(action_field,"claim"|"finish"|"batch"|"heartbeat") {
        crate::extension_jobs::require_paired(&app,&h)?;
    } else if matches!(action_field,"next"|"visibility"|"reader_terminal") {
        crate::extension_jobs::host_or_paired(&app,&h)?;
    } else {
        crate::same_host(&app,&h)?;
    }
    if action_field=="next"{
        return Ok(Json(poll_next(&app,v["reader_recovery"]=="owned-preproof-v1")?));
    }
    if action_field=="summary"{
        let fallback=chrono::Utc::now().with_timezone(&beijing()).date_naive().to_string();
        let day=v["day"].as_str().filter(|s|s.len()==10).unwrap_or(&fallback);
        return Ok(Json(intake_lists(&app,day)?));
    }
    // Paired read-only terminal probe: answer before any settlement/write tx.
    // The extension uses the original lease to prove a lost finish cannot keep
    // the list lane closed; it must never settle or write business state here.
    if action_field=="reader_terminal"{
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let lease=v["lease"].as_str().filter(|s|s.len()==32);
        let c=crate::connection_read(&app.db)?;
        let row:Option<(String,String)>=match lease{
            Some(l)=>{
                let exact=c.query_row("SELECT state,deadline FROM x_list_intake_jobs WHERE id=?1 AND lease=?2",
                    params![id,l],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?;
                match exact{
                    Some(row)=>Some(row),
                    None=>{
                        let terminal=c.query_row("SELECT state,deadline,receipt FROM x_list_intake_jobs WHERE id=?1",
                            params![id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?)))
                            .optional().map_err(anyhow::Error::from)?;
                        terminal.and_then(|(state,deadline,receipt)|{
                            (matches!(state.as_str(),"received"|"failed"|"undelivered")
                                &&released_lease_matches(receipt.as_deref(),l)).then_some((state,deadline))
                        })
                    }
                }
            },
            None=>c.query_row("SELECT state,deadline FROM x_list_intake_jobs WHERE id=?1",
                params![id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?,
        };
        let Some((state,deadline))=row else{return Ok(Json(json!({"confirmed":false,"reason":"job_or_lease_mismatch"})));};
        let terminal=matches!(state.as_str(),"received"|"failed"|"undelivered");
        let expired=matches!(state.as_str(),"claimed"|"capturing") &&
            chrono::DateTime::parse_from_rfc3339(&deadline).map(|d|d.with_timezone(&chrono::Utc)<=chrono::Utc::now()).unwrap_or(false);
        return Ok(Json(json!({"confirmed":terminal||(lease.is_some()&&expired),"state":state,"expired":expired,"lease_bound":lease.is_some()})));
    }
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e|anyhow::Error::from(e))?;
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    let browser_snapshot=if matches!(action_field,"claim"|"finish"|"batch"|"heartbeat") {
        Some(crate::browser_routing::browser_snapshot(&tx,"x-intake").map_err(|e|no(&e.to_string()))?)
    } else { None };
    // 先结算届满在办单：任何后续串行判定看到的世界都必须已经释放掉
    // 休眠或断线留下的死单。结算只依赖服务端时钟，不依赖浏览器在线。
    settle_expired(&tx,&at)?;
    let action=v["action"].as_str().unwrap_or("");
    let response=match action{
        "reserve"=>{
            let day=v["day"].as_str().unwrap_or("");
            crate::valid_day(day)?;
            let current=chrono::NaiveDate::parse_from_str(&business_day(&now),"%Y-%m-%d").map_err(anyhow::Error::from)?;
            let next=current.succ_opt().ok_or_else(||no("无法确定下一班业务日"))?.to_string();
            if day!=next{return Err(no("班前交接仅限下一业务日，已开班请用当日授单"));}
            let actor=v["actor"].as_str().unwrap_or("").trim();
            let reason=v["reason"].as_str().unwrap_or("").trim();
            if v["legacy_stopped"]!=true || actor.is_empty() || actor.chars().count()>64 || reason.is_empty() || reason.chars().count()>300{
                return Err(no("请记录原采集岗已停领本批名单、无在途请求的确认依据及实际办理人"));
            }
            let mut reserved=Vec::new();
            for list in handed_over_lists(&v)?{
                tx.execute("INSERT OR IGNORE INTO x_list_intake_reservations(day,list_id,actor,reason,recorded_at) VALUES(?1,?2,?3,?4,?5)",
                    params![day,list,actor,reason,at]).map_err(anyhow::Error::from)?;
                let record=reservation(&tx,day,&list)?.ok_or_else(||no("未读回本单班前交接"))?;
                reserved.push(record);
            }
            json!({"day":day,"reserved":reserved,"dispatch_created":false})
        },
        "grant" | "grant_reserved"=>{
            let day=v["day"].as_str().filter(|s|s.len()==10).unwrap_or("");
            crate::valid_day(day)?;
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("授单需要办理人"))}
            let selected=if action=="grant_reserved" {
                if v.get("lists").is_some(){return Err(no("按已登记交接授单不接受另填名单"));}
                let mut selected=std::collections::BTreeSet::new();
                for list in QUEUE.iter().filter(|s|s.1=="x"){
                    if reservation(&tx,day,list.0)?.is_some(){selected.insert(list.0.to_owned());}
                }
                if selected.is_empty(){return Err(no("本班没有已登记交接的名单，未授单"));}
                selected
            }else{handed_over_lists(&v)?};
            // require_reserved=true:所选名单必须全部有班前交接登记,
            // 任一未登记即整单不授;grant_reserved 本身已按登记集收窄。
            if v["require_reserved"]==true{
                for list in &selected{
                    if reservation(&tx,day,list)?.is_none(){
                        return Err(no("存在未登记交接的名单，未授单"));
                    }
                }
            }
            grant_jobs(&tx,&app,day,&actor,&selected,&at,v.get("expected_browser"))
                .map_err(|e|no(&e.to_string()))?
        },
        "continue"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺采集单编号"))?;
            let actor=v["actor"].as_str().unwrap_or("").trim();
            let reason=v["reason"].as_str().unwrap_or("").trim();
            let expected=v["expected_source_sha256"].as_str().unwrap_or("");
            let expected_receipt=v["expected_receipt_sha256"].as_str().unwrap_or("");
            let previous_finish=v["expected_finished_at"].as_str();
            if actor.is_empty() || actor.chars().count()>64 || reason.is_empty() || reason.chars().count()>300 ||
                (expected.len()!=64 && expected_receipt.len()!=64){
                return Err(no("补缺需要办理人、具体原因和上次原件或回执指纹"));
            }
            if !crate::task_admin::dispatch_enabled(&tx,"x-intake")? || lane_hold(&tx,&at)?.is_some(){
                return Err(no("名单采集已暂停或账号有停点，未登记补缺"));
            }
            let row=tx.query_row("SELECT day,list_id,due_at,deadline,claimed_at,finished_at,file_name,receipt,state,visibility_wait
                FROM x_list_intake_jobs WHERE id=?1 AND state IN ('received','failed','undelivered') AND julianday(deadline)>julianday(?2)",
                rusqlite::params![id,at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                    r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?,
                    r.get::<_,Option<String>>(6)?,r.get::<_,Option<String>>(7)?,r.get::<_,String>(8)?,
                    r.get::<_,Option<String>>(9)?)))
                .optional().map_err(anyhow::Error::from)?;
            let Some((day,list,due,deadline,claimed,finished,file,Some(receipt),state,visibility_wait))=row else{
                return Err(no("本班采集单不在可补缺窗口"));
            };
            if day!=business_day(&now){return Err(no("已跨业务日，原单不补采"));}
            let previous:Value=serde_json::from_str(&receipt).map_err(anyhow::Error::from)?;
            let attempt:i64=tx.query_row("SELECT coalesce(max(attempt),0)+1 FROM x_list_intake_prior_attempts WHERE job_id=?1",
                [id],|r|r.get(0)).map_err(anyhow::Error::from)?;
            let failed=state=="failed";
            let received=state=="received";
            // prior_attempts.finished_at 是 NOT NULL。修复前撤销/超时可能只有
            // receipt.revoked_at/settled_at 而主行 finished_at 为空；这里把该
            // 终局时刻显式转入 prior attempt，原行随后重新排队，不手改数据库。
            let prior_finished:String;
            if failed{
                let Some(finished)=finished.clone() else{
                    return Err(no("上次失败缺少完成时刻，未登记补缺"));
                };
                let local=attempt==1 && visibility_wait.is_none() && local_entry_failure(id,&day,&list,&receipt,&previous);
                // Exact #19 receipt, not a general retry for document change after reaching X.
                let known=attempt==2 && known_preproof_failed(id,&day,&list,&receipt,&previous,visibility_wait.as_deref())
                    && known_preproof_prior(&tx,id).map_err(|e|anyhow::Error::from(e))?;
                // 未达平台零捕获环境失败:document_changed/account_or_page_unconfirmed。
                // 用类别自证不用哈希绑定。attempt<=2 维持原状;第四发
                // (attempt==3)走下方一次性 fix_deployment_proof 部署证明闸。
                let env_shape=environment_failed(id,&day,&list,&receipt,&previous);
                // 第四发死亡后无第五发,不许再宽一格:attempt>=4 无条件拒。
                if env_shape && attempt>=4{
                    return Err(no("环境失败类补缺第三发已用尽，本单没有第五发，未登记补缺"));
                }
                let environment=attempt<=3 && env_shape;
                if file.is_some() || claimed.is_none() || previous_finish!=Some(finished.as_str()) || !expected.is_empty() ||
                    expected_receipt!=digest(receipt.as_bytes()) || !(local||known||environment){
                    return Err(no("不能证明此失败属于已核实的本机入口或读取器故障，未登记补缺"));
                }
                // 第四发(attempt==3):调用方自报的 fix_deployment_proof 字段
                // 本身不构成证据,服务端单方面实读 browser_extension_runtime
                // 核验,不符一律拒授并如实说明缺什么。
                if environment && attempt==3{
                    fixproof_verify(&tx,&v)?;
                }
                if known && v["known_reader_recovery"]!=true{
                    return Err(no("本单已到过平台但未产出原件；确认已部署改正后的名单读取器再恢复原单"));
                }
                prior_finished=finished;
            }else if received{
                let Some(finished)=finished.clone() else{
                    return Err(no("上次原件缺少完成时刻，未登记补缺"));
                };
                let file=file.as_ref().ok_or_else(||no("原件记录缺失，未登记补缺"))?;
                if !technical_partial(&previous) || previous["source_sha256"]!=expected || previous["file"]!=file.as_str(){
                    return Err(no("上次原件已变、已到界或属于访问停点，未登记补缺"));
                }
                let docs=app.docs.canonicalize().map_err(anyhow::Error::from)?;
                let root=docs.join("sources/x/raw").canonicalize().map_err(anyhow::Error::from)?;
                if !root.starts_with(&docs) || !file.starts_with(&format!("{day}-list-{list}-morning-")) || file.contains(['/','\\']){
                    return Err(no("上次采集原件不在本单目录"));
                }
                let (bytes,raw)=archived(&root,&root.join(&file))?;
                let cutoff=format!("{day}T03:30:00+08:00");
                if digest(&bytes)!=expected || raw["boundary"]["stop_reason"]!=previous["stop"]
                    || raw["boundary"]["timeline_url_verified"]!=true || !raw["boundary"]["network_stop_evidence"].is_null()
                    || !matches!(window::inspect_x(&raw,&day,&cutoff,&list),Some((_,false))){
                    return Err(no("上次原件不能证明是同名单的技术中断，未登记补缺"));
                }
                prior_finished=finished;
            }else{
                // 操作岗撤销或租约失活不是访问停点，也不是免费重试：必须仍携
                // 带原 undelivered 回执散列。该散列绑定撤销人/撤销时刻或租约
                // 失活证据，因此 operational 臂不另要求冗余 finished_at 输入；
                // 这是修复前 revoke 未写 finished_at 的 job98 的唯一 canonical
                // 重排路径。
                let receipt_finish=previous["settled_at"].as_str()
                    .or_else(||previous["revoked_at"].as_str())
                    .map(str::to_owned);
                let Some(effective_finished)=finished.clone().or(receipt_finish) else{
                    return Err(no("上次未交回缺少终局时刻，未登记补缺"));
                };
                let proof_matches=expected_receipt.len()==64 && expected_receipt==digest(receipt.as_bytes());
                if !operational_interruption(&previous) || file.is_some() || !expected.is_empty() || !proof_matches ||
                    parse_utc(&effective_finished).is_none(){
                    return Err(no("不能证明此未交回属于已核实的采集中断，未登记补缺"));
                }
                prior_finished=effective_finished;
            }
            if shift_evidence(&app,&day,&list).as_array().is_some_and(|entries|entries.iter().any(|e|e["complete"]==true)){
                return Err(no("同名单已有到界原件，未登记补缺"));
            }
            // The prior-attempt table uses NOT NULL for file_name. An empty
            // value represents no file and is projected as null in the read API.
            let prior_file=file.as_deref().unwrap_or("");
            let requeued_due=if failed{due.as_str()}else{at.as_str()};
            tx.execute("INSERT INTO x_list_intake_prior_attempts(job_id,attempt,due_at,claimed_at,finished_at,file_name,receipt,requeued_at,actor,reason)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                rusqlite::params![id,attempt,due,claimed,prior_finished,prior_file,receipt,at,actor,reason]).map_err(anyhow::Error::from)?;
            tx.execute("UPDATE x_list_intake_jobs SET state='queued',due_at=?2,claimed_at=NULL,finished_at=NULL,
                lease=NULL,file_name=NULL,receipt=NULL,visibility_wait=NULL,lease_heartbeat=NULL WHERE id=?1",rusqlite::params![id,requeued_due]).map_err(anyhow::Error::from)?;
            json!({"id":id,"list_id":list,"state":"queued","attempt":attempt+1,"due_at":requeued_due,"deadline":deadline,
                "previous_receipt":previous})
        },
        "claim"=>{
            crate::browser_routing::require_selected(&tx,"x-intake",&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            if let Some(snap)=browser_snapshot.as_ref(){
                let stored:Option<(Option<String>,Option<String>,Option<i64>)>=tx.query_row(
                    "SELECT browser_engine,browser_instance_id,browser_config_version FROM x_list_intake_jobs WHERE id=?1",
                    [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(anyhow::Error::from)?;
                match stored {
                    Some((Some(engine),Some(instance),Some(version))) if engine==snap["engine"] && instance==snap["instance_id"] && version==snap["config_version"] =>{}
                    Some((None,None,None))=>return Err(no("原采集单没有冻结浏览器身份，不能用当前配置补写")),
                    _=>return Err(no("浏览器实例或配置已变化；原采集单停止领取，未重复采集")),
                }
            }
            // 领取时必须与派发同事务重守全部条件：车道开关、到点、交回间隔。
            // next 答出的只是"那一刻可办"，扩展拿到再 claim 之间世界可以变——
            // 暂停车道、时钟跨过间隔边界、另一单抢先领取——少了这里的复核,
            // 暂停后或陈旧 next 的单照样能被领走。
            if !crate::task_admin::dispatch_enabled(&tx,"x-intake").map_err(|e|anyhow::Error::from(e))?{
                return Err(no("名单采集车道已暂停，不能领取"));
            }
            if runtime_activation_pending(&tx,&at)?{
                return Err(no("扩展运行时装载中，暂停领取新单"));
            }
            if let Some(hold)=lane_hold(&tx,&at)?{
                return Err(no(&format!("账户级停点未解除（{}），不能领取",
                    hold["reason"].as_str().unwrap_or("unknown"))))
            }
            let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs
                WHERE state IN ('claimed','capturing') AND id<>?1 AND julianday(deadline)>julianday(?2))",
                rusqlite::params![id,at],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
            if busy{return Err(no("另一份名单正在采集，等它交回"))}
            if recent_delivery(&tx,&at)?{return Err(no("上一份采集刚交回，间隔未满，稍后再领"))}
            if next_queue_entry(&tx,&at,v["reader_recovery"]=="owned-preproof-v1")?!=Some(id){return Err(no("这份采集单尚未轮到，未领取"));}
            let lease:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
            let changed=tx.execute("UPDATE x_list_intake_jobs SET state='claimed',claimed_at=?2,lease=?3
                WHERE id=?1 AND state='queued' AND julianday(deadline)>julianday(?2)
                AND julianday(due_at)<=julianday(?2)",
                rusqlite::params![id,at,lease]).map_err(|e|anyhow::Error::from(e))?;
            if changed!=1{return Err(no("这份采集单不在可领取状态"))}
            let (package,due_at,deadline):(String,String,String)=tx.query_row(
                "SELECT package,due_at,deadline FROM x_list_intake_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|e|anyhow::Error::from(e))?;
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            // 批次 UNIQUE(job_id,batch_no) 同时也是补缺后的断点账。原 job 行
            // 重排后 batch_no 不能重新从 0 覆盖/幂等吞掉旧批次；claim 显式给
            // 出本发应从哪个批次号继续编号，扩展不得自行推断。
            let batch_base:i64=tx.query_row(
                "SELECT COALESCE(MAX(batch_no)+1,0) FROM x_list_intake_batches WHERE job_id=?1",
                [id],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
            let snap=browser_snapshot.ok_or_else(||no("未解析到受管浏览器实例"))?;
            json!({"job":{"id":id,"lease":lease,"packet":packet,"due_at":due_at,"deadline":deadline,
                "batch_base":batch_base,
                "browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}}})
        },
        "visibility"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺采集单编号"))?;
            let lease=v["lease"].as_str().filter(|value|value.len()==32).ok_or_else(||no("缺原单租约"))?;
            let phase=v["phase"].as_str().filter(|value|matches!(*value,"before_navigation"|"during_capture"))
                .ok_or_else(||no("未知的可见性检查阶段"))?;
            let status=v["status"].as_str().filter(|value|matches!(*value,"waiting"|"resumed"))
                .ok_or_else(||no("未知的可见性结果"))?;
            let old=tx.query_row("SELECT visibility_wait FROM x_list_intake_jobs
                WHERE id=?1 AND lease=?2 AND state IN ('claimed','capturing') AND julianday(deadline)>julianday(?3)",
                params![id,lease,at],|r|r.get::<_,Option<String>>(0)).optional().map_err(anyhow::Error::from)?
                .ok_or_else(||no("采集单未在办理，不能更新可见性结果"))?;
            let old=old.and_then(|value|serde_json::from_str::<Value>(&value).ok());
            let same_wait=old.as_ref().is_some_and(|v|v["phase"]==phase&&v["status"]=="waiting");
            if status=="resumed"&&!same_wait{return Err(no("没有对应阶段的等待记录"));}
            let since=if same_wait{old.as_ref().and_then(|v|v["since"].as_str()).unwrap_or(&at)}else{&at};
            let evidence=json!({"phase":phase,"status":status,"since":since,"observed_at":at});
            tx.execute("UPDATE x_list_intake_jobs SET visibility_wait=?2 WHERE id=?1",params![id,evidence.to_string()])
                .map_err(anyhow::Error::from)?;
            json!({"id":id,"visibility_wait":evidence})
        },
        "heartbeat"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let lease=v["lease"].as_str().filter(|value|value.len()==32).ok_or_else(||no("缺原单租约"))?;
            let progress=v["progress"].as_i64().filter(|value|*value>=0)
                .ok_or_else(||no("缺非负采集进度序号"))?;
            let row:Option<(String,Option<String>)>=tx.query_row(
                "SELECT state,lease_heartbeat FROM x_list_intake_jobs WHERE id=?1 AND lease=?2",
                rusqlite::params![id,lease],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?;
            let Some((state,old))=row else{return Err(no("采集单或租约不符"))};
            match frozen_browser_state(&tx,id,browser_snapshot.as_ref()).map_err(anyhow::Error::from)?{
                FrozenBrowser::Unchanged=>{}
                FrozenBrowser::Missing=>return Err(no("原采集单没有冻结浏览器实例，不能续租")),
                FrozenBrowser::Changed=>return Err(no("浏览器实例或配置已变化；本次续租不落账")),
            }
            if state!="claimed"&&state!="capturing"{
                return Err(no("这份采集单不在采集状态，不能续租"));
            }
            let old=old.and_then(|value|serde_json::from_str::<Value>(&value).ok());
            let old_progress=old.as_ref().and_then(|value|value["progress"].as_i64());
            let advanced=old_progress.is_none_or(|previous|progress>previous);
            if advanced{
                let phase=v["phase"].as_str().map(|value|value.chars().take(64).collect::<String>());
                let evidence=json!({"observed_at":at,"progress":progress,"phase":phase});
                tx.execute("UPDATE x_list_intake_jobs SET lease_heartbeat=?2 WHERE id=?1",
                    params![id,evidence.to_string()]).map_err(anyhow::Error::from)?;
                json!({"ok":true,"id":id,"renewed":true,"lease_heartbeat":evidence})
            }else{
                // 同序号心跳只证明 worker 进程还在，不证明采集状态机前进；
                // 因此如实返回 renewed=false，且绝不用它延长失活计时。
                json!({"ok":true,"id":id,"renewed":false,"lease_heartbeat":old})
            }
        },
        "batch"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let lease=v["lease"].as_str().unwrap_or("");
            let row:Option<(String,)>=tx.query_row(
                "SELECT state FROM x_list_intake_jobs WHERE id=?1 AND lease=?2",
                rusqlite::params![id,lease],|r|Ok((r.get(0)?,))).optional().map_err(|e|anyhow::Error::from(e))?;
            let Some((state,))=row else{return Err(no("采集单或租约不符"))};
            match frozen_browser_state(&tx,id,browser_snapshot.as_ref()).map_err(anyhow::Error::from)?{
                FrozenBrowser::Unchanged=>{}
                FrozenBrowser::Missing=>return Err(no("原采集单没有冻结浏览器实例，不能接收批次")),
                FrozenBrowser::Changed=>return Err(no("浏览器实例或配置已变化；本批次不落账，未重复采集")),
            }
            if state!="claimed"&&state!="capturing"{
                return Err(no("这份采集单不在采集状态，不接收批次"));
            }
            let batch_no=v["batch_no"].as_i64().ok_or_else(||no("缺批次编号"))?;
            if batch_no<0{return Err(no("批次编号必须是非负整数"))}
            let rows=v["rows"].as_array().ok_or_else(||no("批次 rows 必须是数组"))?;
            // rows_json 存原始 rows 数组，不在批次层做解析校验：解析判据
            // 只留在 finish 的 inspect_x，避免双轨漂移。
            let rows_json=serde_json::to_string(rows).map_err(anyhow::Error::from)?;
            let row_count=rows.len() as i64;
            let first_id=v["first_id"].as_str().map(str::to_owned);
            let last_id=v["last_id"].as_str().map(str::to_owned);
            let sha256=digest(rows_json.as_bytes());
            // UNIQUE(job_id,batch_no) 幂等：重复重交同一个批次直接吞掉，
            // 不改写首次落盘的内容。
            let changed=tx.execute("INSERT INTO x_list_intake_batches(
                    job_id,batch_no,rows_json,row_count,first_id,last_id,sha256,received_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(job_id,batch_no) DO NOTHING",
                rusqlite::params![id,batch_no,rows_json,row_count,first_id,last_id,sha256,at])
                .map_err(|e|anyhow::Error::from(e))?;
            if changed!=0{
                tx.execute("UPDATE x_list_intake_jobs SET state='capturing' WHERE id=?1 AND state='claimed'",
                    [id]).map_err(anyhow::Error::from)?;
            }
            if changed==0{
                json!({"ok":true,"idempotent":true,"id":id,"batch_no":batch_no})
            }else{
                json!({"ok":true,"id":id,"batch_no":batch_no,"row_count":row_count,"sha256":sha256})
            }
        },
        "finish"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let lease=v["lease"].as_str().unwrap_or("");
            let row:Option<(String,String,String,String,Option<String>)>=tx.query_row("SELECT day,list_id,state,package,visibility_wait
                FROM x_list_intake_jobs WHERE id=?1 AND lease=?2",rusqlite::params![id,lease],
                |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional().map_err(|e|anyhow::Error::from(e))?;
            let row=match row{
                Some(row)=>Some(row),
                None=>{
                    let terminal:Option<(String,String,String,String,Option<String>,Option<String>)>=tx.query_row(
                        "SELECT day,list_id,state,package,visibility_wait,receipt FROM x_list_intake_jobs WHERE id=?1",
                        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))
                        .optional().map_err(|e|anyhow::Error::from(e))?;
                    terminal.and_then(|(day,list_id,state,package,visibility_wait,receipt)|{
                        (matches!(state.as_str(),"received"|"failed"|"undelivered")
                            &&released_lease_matches(receipt.as_deref(),lease))
                            .then_some((day,list_id,state,package,visibility_wait))
                    })
                }
            };
            let Some((day,list_id,state,package,visibility_wait))=row else{return Err(no("采集单或租约不符"))};
            match frozen_browser_state(&tx,id,browser_snapshot.as_ref()).map_err(anyhow::Error::from)?{
                FrozenBrowser::Unchanged=>{}
                FrozenBrowser::Missing=>return Err(no("原采集单没有冻结浏览器实例，不能按新实例交回")),
                FrozenBrowser::Changed=>return Err(no("浏览器实例或配置已变化；本次交回不落账，未重复采集")),
            }
            let visibility_wait=visibility_wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
            if state=="received"{
                // 幂等重交：原件已落账的同一结果直接回回执，不重复写文件。
                let receipt:Option<String>=tx.query_row("SELECT receipt FROM x_list_intake_jobs WHERE id=?1",
                    [id],|r|r.get(0)).optional().map_err(|e|anyhow::Error::from(e))?.flatten();
                return Ok(Json(json!({"ok":true,"idempotent":true,
                    "receipt":receipt.and_then(|s|serde_json::from_str::<Value>(&s).ok())})));
            }
            if state=="undelivered"||state=="failed"{
                // 终态后的迟到交回：不改单、不落账、不重授,但把"浏览器确实
                // 回来过"这个事实记进回执证据。settle_expired 已在本事务开头
                // 把届满的 claimed/capturing 转成 undelivered,所以期限检查
                // 不需要在每个分支重复——走到这里的就是迟到或重复交回。
                let outcome=v["outcome"].as_str().unwrap_or("unknown");
                let late=json!({"at":at,"outcome":format!("{outcome}_arrived_after_settlement"),
                    "reason":v["reason"].clone(),"state_at_arrival":state,"note":"未落账，未改动原单"});
                tx.execute("UPDATE x_list_intake_jobs SET receipt=json_set(COALESCE(receipt,'{}'),'$.late_delivery',json(?2)) WHERE id=?1",
                    rusqlite::params![id,late.to_string()]).map_err(|e|anyhow::Error::from(e))?;
                tx.commit().map_err(|e|anyhow::Error::from(e))?;
                return Ok(Json(json!({"ok":false,"late":true,
                    "note":"这份采集单已终结（届满结算或失败），交回未落账；交回事实已记入回执证据"})));
            }
            if state!="claimed"&&state!="capturing"{return Err(no("这份采集单不在交回状态"))}
            let outcome=v["outcome"].as_str().unwrap_or("");
            match outcome{
                "capture"=>{
                    let capture=&v["capture"];
                    if capture.is_null()||capture["posts"].as_array().is_none(){
                        return Err(no("原件格式不符"))
                    }
                    // 落盘前先验捕获账的身份：名单、业务日、冻结窗口必须与本单
                    // 的冻结包逐字一致。验不过的不落文件——错误名单或错误窗口
                    // 的原件一旦落进 raw/,就可能被投影规则当作别的班的材料;
                    // 但边界未达、滚动停滞、中途停点这些真实的局部结果照旧
                    // 保留,它们是对的材料,只是不完整。
                    let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
                    let pwin=&packet["window"];
                    let want_url=format!("https://x.com/i/lists/{list_id}");
                    let mut mismatches=Vec::new();
                    if capture["list_url"].as_str()!=Some(want_url.as_str()){
                        mismatches.push(format!("list_url: 单={want_url} 件={}",capture["list_url"].as_str().unwrap_or("缺")));
                    }
                    if capture["morning"]["date"].as_str()!=Some(day.as_str()){
                        mismatches.push(format!("morning.date: 单={day} 件={}",capture["morning"]["date"].as_str().unwrap_or("缺")));
                    }
                    for (key,label) in [("start","morning.start"),("daily_start","morning.daily_start"),("end","morning.end")]{
                        let want=pwin[key].as_str().unwrap_or("");
                        if capture["morning"][key].as_str()!=Some(want){
                            mismatches.push(format!("{label}: 单={want} 件={}",capture["morning"][key].as_str().unwrap_or("缺")));
                        }
                    }
                    if capture["boundary"]["until"].as_str()!=pwin["start"].as_str(){
                        mismatches.push(format!("boundary.until: 单={} 件={}",
                            pwin["start"].as_str().unwrap_or("缺"),capture["boundary"]["until"].as_str().unwrap_or("缺")));
                    }
                    if !mismatches.is_empty(){
                        return Err(no(&format!("捕获账与本单冻结身份不符，未落盘：{}",mismatches.join("；"))))
                    }
                    let pretty=serde_json::to_vec_pretty(capture).map_err(anyhow::Error::from)?;
                    if pretty.len()>16*1024*1024{return Err(no("原件超过 16 MiB，未落盘"))}
                    // 用落盘后的同一批字节做校验:文件名 hash8 与实际内容一致,
                    // 谁都不能拿一份改过的内容冒称已接收的原件。
                    let sha_full=super::digest(&pretty);
                    let sha=&sha_full[..8];
                    let name=format!("{day}-list-{list_id}-morning-{}-{sha}.json",
                        now.format("%H%M%S"));
                    let root=app.docs.join("sources/x/raw");
                    fs::create_dir_all(&root).map_err(anyhow::Error::from)?;
                    let canon_root=root.canonicalize().map_err(anyhow::Error::from)?;
                    if !canon_root.starts_with(app.docs.canonicalize().map_err(anyhow::Error::from)?){
                        return Err(no("名单材料目录不在已登记来源内"))
                    }
                    let path=canon_root.join(&name);
                    let tmp=canon_root.join(format!(".{name}.tmp"));
                    if path.try_exists().map_err(anyhow::Error::from)?{
                        let (existing,_)=archived(&canon_root,&path)?;
                        if existing!=pretty{return Err(no("同名名单原件已存在，保留原件，未覆盖"));}
                    }else{
                        fs::write(&tmp,&pretty).map_err(anyhow::Error::from)?;
                        fs::rename(&tmp,&path).map_err(anyhow::Error::from)?;
                    }
                    // 校验与投影同一套规则：解析、窗口、名单 URL、边界证词。
                    let cutoff=format!("{day}T03:30:00+08:00");
                    let parsed:Value=serde_json::from_slice(&pretty).map_err(anyhow::Error::from)?;
                    let inspected=window::inspect_x(&parsed,&day,&cutoff,&list_id);
                    let (window_count,complete)=inspected
                        .map(|(posts,done)|(posts.len(),done)).unwrap_or((0,false));
                    // capture 同样分级:挑战/限流中断的采集带着真实的局部结果落账,
                    // 账户级停点照样持有车道——局部材料不因为车道持有而丢弃。
                    let cap_reason=parsed["boundary"]["stop_reason"].as_str().unwrap_or("unknown");
                    let cap_scope=stop_scope(cap_reason,&parsed["boundary"]["network_stop_evidence"]);
                    let batches_received:i64=tx.query_row(
                        "SELECT COUNT(*) FROM x_list_intake_batches WHERE job_id=?1",
                        [id],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
                    let receipt=json!({"file":name,"source_sha256":sha_full,
                        "window_count":window_count,"boundary_reached":complete,
                        "stop":parsed["boundary"]["stop_reason"].clone(),
                        "stop_scope":cap_scope,"batches_received":batches_received,
                        "received_at":at,"visibility_wait":visibility_wait});
                    tx.execute("UPDATE x_list_intake_jobs SET state='received',receipt=?2,file_name=?3,finished_at=?4
                        WHERE id=?1",rusqlite::params![id,receipt.to_string(),name,at])
                        .map_err(|e|anyhow::Error::from(e))?;
                    if cap_scope=="account"{
                        record_account_hold(&tx,&day,id,cap_reason,&at)?;
                    }
                    json!({"ok":true,"receipt":receipt})
                },
                "failed"|"stop"=>{
                    let reason=v["reason"].as_str().unwrap_or("unknown");
                    let detail=&v["detail"];
                    let scope=stop_scope(reason,&detail["network_evidence"]);
                    let receipt=json!({"outcome":outcome,"reason":reason,"detail":detail.clone(),"at":at,"stop_scope":scope,
                        "visibility_wait":visibility_wait});
                    // 挑战/拒绝/限流诚实终结,绝不自动重试；授权保留给人工,
                    // 同名单当天(UNIQUE)不会再授第二次,重开只能由人工撤销后重新授单。
                    tx.execute("UPDATE x_list_intake_jobs SET state='failed',receipt=?2,finished_at=?3 WHERE id=?1",
                        rusqlite::params![id,receipt.to_string(),at]).map_err(|e|anyhow::Error::from(e))?;
                    // 账户级停点(已实见登录墙/页面挑战/访问拒绝/主文档限流)持有本车道
                    // 到业务日结束——同一 Chrome 账户派下一列只会撞同一堵墙;
                    // 单请求级 429 只结本单,车道其余名单照常。
                    if scope=="account"{
                        record_account_hold(&tx,&day,id,reason,&at)?;
                    }
                    json!({"ok":true,"receipt":receipt})
                },
                _=>return Err(no("交回结果必须是 capture、failed 或 stop")),
            }
        },
        "revoke"=>{
            // 操作岗的人工判定出口：领单后浏览器死掉、串行位被占,自动结算
            // 最坏要到业务日结束才发生。这与旧班的人工监督同构——撤销是判断
            // 不是规则,所以必须由原岗在工作台显式办理并留痕,绝不自动触发。
            // 撤销只影响 queued/claimed/capturing 的在办单:未开始的作废,
            // 在途的按领取失活同族终结;已终结的单不接受撤销。撤销必须同步写
            // finished_at，否则它不是完整终局，也无法 canonical 转入 prior
            // attempt。活动 lease 同步清空；原租约只以 SHA-256 证据留在回执里，
            // 用于识别迟交并留 late_delivery 证据，不能再作为活动租约占用或领取。
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("撤销需要办理人"))}
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let row:Option<(String,Option<String>,Option<String>)>=tx.query_row("SELECT state,claimed_at,lease FROM x_list_intake_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(|e|anyhow::Error::from(e))?;
            let Some((state,claimed,lease))=row else{return Err(no("采集单不存在"))};
            if !matches!(state.as_str(),"queued"|"claimed"|"capturing"){
                return Err(no("这份采集单已终结，不接受撤销"))
            }
            let reason=v["reason"].as_str().unwrap_or("").trim().to_string();
            if reason.is_empty(){return Err(no("撤销需要写明原因"))}
            let receipt=json!({"outcome":"undelivered","reason":"operator_revoked",
                "detail":reason,"revoked_by":actor,"revoked_at":at,"prior_state":state,"claimed_at":claimed,
                "lease_evidence":lease.as_deref().map(|s|format!("{s:.8}")),
                "released_lease_sha256":lease.as_deref().map(|s|digest(s.as_bytes()))});
            tx.execute("UPDATE x_list_intake_jobs SET state='undelivered',receipt=?2,finished_at=?3,lease=NULL,lease_heartbeat=NULL WHERE id=?1",
                rusqlite::params![id,receipt.to_string(),at]).map_err(|e|anyhow::Error::from(e))?;
            json!({"ok":true,"id":id,"receipt":receipt})
        },
        "clear_hold"=>{
            // 操作岗显式解除账户级持有：原班核实账号恢复后的同构动作,
            // 解除的是今天的持有记录,不追溯不改单。新的账户级停点会重新持有。
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("解除持有需要办理人"))}
            let hold=lane_hold(&tx,&at)?;
            let Some(hold)=hold else{return Err(no("当前没有生效的账户级持有"))};
            tx.execute("UPDATE x_list_intake_lane SET cleared=?2 WHERE day=?1 AND cleared IS NULL",
                rusqlite::params![hold["day"].as_str().unwrap_or(""),format!("{actor}@{at}")])
                .map_err(|e|anyhow::Error::from(e))?;
            json!({"ok":true,"cleared":hold})
        },
        _=>return Err(no("未知动作")),
    };
    tx.commit().map_err(|e|anyhow::Error::from(e))?;
    Ok(Json(response))
}

pub(crate) async fn intake_read(State(app):State<Arc<App>>,Path(day):Path<String>,h:HeaderMap)->ApiResult<Json<Value>>{
    crate::same_host(&app,&h)?;crate::valid_day(&day)?;
    Ok(Json(intake_lists(&app,&day)?))
}

// 晨采总盘只读投影：复用本车道既有授单/回执账本，不另建状态。
pub(crate) fn intake_snapshot(app:&App,day:&str)->anyhow::Result<Value>{
    intake_lists(app,day).map_err(anyhow::Error::from)
}

pub(crate) fn handoff_snapshot(app:&App,day:&str)->anyhow::Result<Value>{
    project(app,day,false)
}

// The original operator owns these files. Never navigate to a list from this handoff.
fn project(app:&App,day:&str,receive:bool)->anyhow::Result<Value>{
    let root=app.docs.join("sources/x/raw");
    let dir=match root.canonicalize(){
        Ok(p)=>{anyhow::ensure!(p.starts_with(app.docs.canonicalize()?),"名单材料目录不在已登记来源内");Some(p)}
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>None,
        Err(e)=>return Err(e.into()),
    };
    let mut files=Vec::new();
    if let Some(d)=&dir{
        for entry in fs::read_dir(d)?{
            let entry=entry?;
            let name=entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(day)&&name.ends_with(".json")&&entry.file_type()?.is_file(){
                files.push((name,entry.path()));
            }
        }
    }
    files.sort_by(|a,b|a.0.cmp(&b.0));
    let cutoff=format!("{day}T03:30:00+08:00");
    let summary=archived(&app.docs.canonicalize()?,&app.docs.join("runs").join(day).join("first-pass/morning/receipt.json")).ok()
        .map(|(_,v)|v).filter(|v|v["date"]==day&&v["round"]=="morning"&&v["cutoff"]==cutoff);
    let mut lists=Vec::new();
    let mut added=0;
    for list in QUEUE.iter().filter(|s|s.1=="x"){
        let prefix=format!("{day}-list-{}-morning-",list.0);
        let mut originals=Vec::new();
        let mut ids=BTreeSet::new();
        let mut reached=false;
        let mut accepted=0;
        for (name,path) in files.iter().filter(|(n,_)|n.starts_with(&prefix)){
            let (bytes,v)=match archived(dir.as_ref().unwrap(),path){
                Ok(data)=>data,
                Err(e)=>{originals.push(json!({"file":name,"state":"unreadable","reason":e.to_string()}));continue;}
            };
            let Some((posts,complete))=window::inspect_x(&v,day,&cutoff,list.0) else{
                originals.push(json!({"file":name,"state":"window_or_list_unconfirmed"}));continue;
            };
            let sha=digest(&[list.0.as_bytes(),b"\0",&bytes].concat());
            let existed:bool=crate::connection_read(&app.db)?.query_row("SELECT EXISTS(SELECT 1 FROM native_round_materials WHERE day=?1 AND id=?2)",
                rusqlite::params![day,sha],|r|r.get(0))?;
            if receive&&!existed{
                let writer=crate::connection(&app.db)?;
                save(&writer,day,list,"native_local_evidence",list.2,&bytes)?;
                added+=writer.changes();
            }
            originals.push(json!({"file":name,"source_sha256":digest(&bytes),"observed_at":v["collected_at"],
                "stop":v["boundary"]["stop_reason"],"window_count":posts.len(),"boundary_reached":complete,
                "receipt":(existed||receive).then(||format!("/api/days/{day}/native-material/{sha}"))}));
            ids.extend(posts);reached|=complete;accepted+=1;
        }
        let old_hold=summary.as_ref().and_then(|v|super::source_record(v,list).ok())
            .and_then(|row|super::inherited_x_hold(row,chrono::DateTime::parse_from_rfc3339(&cutoff).ok()?));
        lists.push(json!({"list_id":list.0,"url":list.2,"original_shift_hold":old_hold,
            "state":if reached{"boundary_reached"}else if accepted>0{"partial"}else if old_hold.is_some(){"original_shift_held"}else if originals.is_empty(){"no_source_receipt"}else{"source_unconfirmed"},
            "window_count":(accepted>0).then_some(ids.len()),"originals":originals}));
    }
    Ok(json!({"date":day,"cutoff":cutoff,"source":"existing_operator_receipts","new_online_requests":0,
        "new_materials":added,"lists":lists}))
}

#[derive(Default)]
pub(crate) struct LocalInbox {
    checked:Option<Instant>, signature:Option<(String,Vec<(String,u64,SystemTime)>)>
}
impl LocalInbox {
    pub(crate) fn tick(&mut self,app:&App)->anyhow::Result<()> {
        if self.checked.is_some_and(|when|when.elapsed().as_secs()<60){return Ok(());}
        self.checked=Some(Instant::now());
        let local=chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap());
        if local.time()<chrono::NaiveTime::from_hms_opt(7,30,0).unwrap(){return Ok(());}
        let day=local.date_naive().to_string();
        let root=app.docs.join("sources/x/raw");
        if !root.try_exists()?{return Ok(());}
        let mut signature=Vec::new();
        let prefixes=QUEUE.iter().filter(|s|s.1=="x").map(|s|format!("{day}-list-{}-morning-",s.0)).collect::<Vec<_>>();
        for entry in fs::read_dir(root)?{
            let e=entry?;
            let name=e.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json")||!prefixes.iter().any(|p|name.starts_with(p))||!e.file_type()?.is_file(){continue;}
            let m=e.metadata()?;signature.push((name,m.len(),m.modified()?));
        }
        signature.sort();
        let current=(day.clone(),signature);
        if self.signature.as_ref()==Some(&current){return Ok(());}
        if !current.1.is_empty(){project(app,&day,true)?;}
        self.signature=Some(current);Ok(())
    }
}

pub(crate) async fn read(State(app):State<Arc<App>>,Path(day):Path<String>,h:HeaderMap)->ApiResult<Json<Value>>{
    crate::same_host(&app,&h)?; crate::valid_day(&day)?;
    let v=tokio::task::spawn_blocking(move||project(&app,&day,false)).await
        .map_err(anyhow::Error::from)??;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {actor:String}
pub(crate) async fn receive(State(app):State<Arc<App>>,Path(day):Path<String>,h:HeaderMap,Json(req):Json<Request>)->ApiResult<Json<Value>>{
    crate::same_host(&app,&h)?;crate::valid_day(&day)?;
    if req.actor!="采集"{return Err(crate::invalid(StatusCode::FORBIDDEN,"由原采集岗签收名单材料"));}
    let v=crate::pool::spawn_blocking(move||->anyhow::Result<Value>{
        let _write_role=crate::pool::enter_http_write_role("POST x-list-handoff");
        project(&app,&day,true)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(v))
}

#[cfg(test)]
mod batch_tests{
    use super::*;
    use axum::extract::State;
    use axum::http::{header,HeaderMap,HeaderValue};
    use serde_json::json;
    use std::sync::Arc;

    const LIST:&str="2082851520417255750";
    const LEASE:&str="0123456789abcdef0123456789abcdef";
    const TOKEN:&str="batch-test-token";
    const DAY:&str="2026-12-20";

    // 共享一个临时库、模块内串行：每个新路径首次 connection() 都会跑一遍
    // 全库 DDL（全局 SCHEMA_DONE 锁），逐测试建新库会给并行套件增加写锁竞争。
    static LOCK:std::sync::Mutex<()>=std::sync::Mutex::new(());
    struct Fixture{app:Arc<App>}

    fn headers(token:Option<&str>)->HeaderMap{
        let mut h=HeaderMap::new();
        h.insert(header::HOST,HeaderValue::from_static("127.0.0.1:8774"));
        h.insert(header::ORIGIN,HeaderValue::from_static("http://127.0.0.1:8774"));
        if let Some(token)=token{
            h.insert("x-ym-extension-pairing",HeaderValue::from_str(token).unwrap());
        }
        h
    }

    fn package()->Value{
        json!({"list_id":LIST,"list_url":format!("https://x.com/i/lists/{LIST}"),
            "account":"@ymtuanlive","readonly":true,
            "window":{"date":DAY,"start":"2026-12-19T03:30:00+08:00",
                "daily_start":"2026-12-19T03:30:00+08:00","end":format!("{DAY}T03:30:00+08:00"),
                "previous_receipt":null,"history_gaps_before_read":[]}})
    }

    fn fixture(state:&str,frozen:bool)->Fixture{
        let dir=std::env::temp_dir().join(format!("ym-xlist-batch-{}",std::process::id()));
        fs::create_dir_all(dir.join("docs")).unwrap();
        let mut base=(*crate::finish_entry_tests::test_app()).clone();
        base.db=dir.join("ops.sqlite3");
        base.docs=dir.join("docs");
        let app=Arc::new(base);
        let at=chrono::Utc::now().to_rfc3339();
        let exe="isolated://chrome/managed-profile";
        let c=crate::connection(&app.db).unwrap();
        for table in ["x_list_intake_batches","x_list_intake_prior_attempts","x_list_intake_lane",
            "x_list_intake_jobs","browser_extension_runtime","browser_extension_pairing","browser_extension_activation",
            "desktop_browser_preferences","desktop_browser_identities","desktop_browser_config_versions"]{
            c.execute(&format!("DELETE FROM {table}"),[]).unwrap();
        }
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,?1,?2)",
            params![TOKEN,at]).unwrap();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)",[&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)",
            params![exe,at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)",
            [&at]).unwrap();
        let snap=crate::browser_routing::browser_snapshot(&c,"x-intake").unwrap();
        let (engine,instance,version)=if frozen{
            (Some(snap["engine"].as_str().unwrap().to_owned()),
             Some(snap["instance_id"].as_str().unwrap().to_owned()),
             Some(snap["config_version"].as_i64().unwrap()))
        }else{(None,None,None)};
        let claimed=(chrono::Utc::now()-chrono::Duration::minutes(5)).to_rfc3339();
        let deadline=(chrono::Utc::now()+chrono::Duration::hours(1)).to_rfc3339();
        c.execute("INSERT INTO x_list_intake_jobs(id,day,list_id,actor,package,state,granted_at,due_at,deadline,claimed_at,lease,browser_engine,browser_instance_id,browser_config_version)
            VALUES(1,?1,?2,'tester',?3,?4,?5,?5,?6,?5,?7,?8,?9,?10)",
            params![DAY,LIST,package().to_string(),state,claimed,deadline,LEASE,engine,instance,version]).unwrap();
        Fixture{app}
    }

    async fn post_batch(app:&Arc<App>,h:HeaderMap,body:Value)->ApiResult<Json<Value>>{
        intake_apply(State(app.clone()),h,Json(body)).await
    }

    fn batch_body(batch_no:i64,rows:&Value)->Value{
        let first=rows.as_array().and_then(|r|r.first()).and_then(|r|r["status_id"].as_str());
        let last=rows.as_array().and_then(|r|r.last()).and_then(|r|r["status_id"].as_str());
        json!({"action":"batch","id":1,"lease":LEASE,"batch_no":batch_no,"rows":rows,
            "first_id":first,"last_id":last})
    }

    fn batch_count(app:&Arc<App>)->i64{
        let c=crate::connection(&app.db).unwrap();
        c.query_row("SELECT COUNT(*) FROM x_list_intake_batches WHERE job_id=1",[],|r|r.get(0)).unwrap()
    }

    #[tokio::test]
    async fn batch_accepts_capturing_job_and_persists_raw_rows(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("capturing",true);
        let rows=json!([
            {"status_id":"9001","author":"tester","text":"first"},
            {"status_id":"9002","author":"tester","text":"second","images":["https://pbs.twimg.com/media/a?format=jpg&name=large"]}
        ]);
        let out=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&rows)).await;
        assert!(out.is_ok(),"合法批次必须接收: {:?}",out.err().map(|e|e.1));
        let v=out.unwrap().0;
        assert_eq!(v["ok"],json!(true));
        assert_eq!(v["row_count"],json!(2));
        assert!(v.get("idempotent").is_none(),"首次接收不是幂等重交: {v}");
        {
            let c=crate::connection(&f.app.db).unwrap();
            let (rows_json,row_count,first_id,last_id,sha,received_at):(String,i64,Option<String>,Option<String>,String,String)=c.query_row(
                "SELECT rows_json,row_count,first_id,last_id,sha256,received_at FROM x_list_intake_batches WHERE job_id=1 AND batch_no=0",
                [],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&rows_json).unwrap(),rows,"rows_json 必须存原始 rows 数组");
            assert_eq!(row_count,2);
            assert_eq!(first_id.as_deref(),Some("9001"));
            assert_eq!(last_id.as_deref(),Some("9002"));
            assert_eq!(sha,digest(rows_json.as_bytes()),"sha256 必须对应落盘 rows_json 字节");
            assert!(!received_at.is_empty());
        }
        // 第二批正常追加，与批次号一一对应。
        let rows1=json!([{"status_id":"9003","author":"tester","text":"third"}]);
        let out1=post_batch(&f.app,headers(Some(TOKEN)),batch_body(1,&rows1)).await;
        assert!(out1.is_ok(),"后续批次必须接收: {:?}",out1.err().map(|e|e.1));
        assert_eq!(batch_count(&f.app),2);
    }

    #[tokio::test]
    async fn batch_repeat_is_idempotent_and_keeps_first_payload(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let first=json!([{"status_id":"9101","text":"first"}]);
        let a=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&first)).await.unwrap().0;
        assert_eq!(a["ok"],json!(true));
        let sha_first=a["sha256"].as_str().unwrap().to_owned();
        let again=json!([{"status_id":"9999","text":"different payload"}]);
        let b=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&again)).await.unwrap().0;
        assert_eq!(b["ok"],json!(true));
        assert_eq!(b["idempotent"],json!(true),"重复批次号必须按幂等吞掉: {b}");
        assert_eq!(batch_count(&f.app),1,"重复批次不得新增行");
        let c=crate::connection(&f.app.db).unwrap();
        let (rows_json,sha):(String,String)=c.query_row(
            "SELECT rows_json,sha256 FROM x_list_intake_batches WHERE job_id=1 AND batch_no=0",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&rows_json).unwrap(),first,"幂等重交不得覆盖首次内容");
        assert_eq!(sha,sha_first);
    }

    #[tokio::test]
    async fn batch_rejects_wrong_lease_or_job(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("capturing",true);
        let rows=json!([{"status_id":"9201"}]);
        let bad_lease=json!({"action":"batch","id":1,"lease":"f".repeat(32),"batch_no":0,"rows":rows,
            "first_id":"9201","last_id":"9201"});
        assert!(post_batch(&f.app,headers(Some(TOKEN)),bad_lease).await.is_err(),"错 lease 必须拒");
        let bad_id=json!({"action":"batch","id":99,"lease":LEASE,"batch_no":0,"rows":rows,
            "first_id":"9201","last_id":"9201"});
        assert!(post_batch(&f.app,headers(Some(TOKEN)),bad_id).await.is_err(),"错单号必须拒");
        let no_lease=json!({"action":"batch","id":1,"batch_no":0,"rows":rows,
            "first_id":"9201","last_id":"9201"});
        assert!(post_batch(&f.app,headers(Some(TOKEN)),no_lease).await.is_err(),"缺 lease 必须拒");
        assert_eq!(batch_count(&f.app),0,"被拒批次不得落表");
    }

    #[tokio::test]
    async fn batch_rejects_terminal_and_non_capturing_states(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        for state in ["received","failed","undelivered","queued"]{
            let f=fixture(state,true);
            let rows=json!([{"status_id":"9301"}]);
            let out=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&rows)).await;
            assert!(out.is_err(),"状态 {state} 不得接收批次");
            assert_eq!(batch_count(&f.app),0,"状态 {state} 不得落表");
        }
    }

    #[tokio::test]
    async fn batch_requires_pairing_and_matching_frozen_browser(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let rows=json!([{"status_id":"9401"}]);
        assert!(post_batch(&f.app,headers(None),batch_body(0,&rows)).await.is_err(),"未配对请求必须拒");
        assert!(post_batch(&f.app,headers(Some("wrong-token")),batch_body(0,&rows)).await.is_err(),"错令牌必须拒");
        assert_eq!(batch_count(&f.app),0);
        let ok=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&rows)).await;
        assert!(ok.is_ok(),"配对且冻结浏览器一致时必须放行: {:?}",ok.err().map(|e|e.1));

        let changed=fixture("claimed",true);
        {
            let c=crate::connection(&changed.app.db).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET browser_config_version=-1 WHERE id=1",[]).unwrap();
        }
        assert!(post_batch(&changed.app,headers(Some(TOKEN)),batch_body(0,&rows)).await.is_err(),
            "冻结浏览器三元组变化必须拒");
        assert_eq!(batch_count(&changed.app),0);

        let missing=fixture("claimed",false);
        assert!(post_batch(&missing.app,headers(Some(TOKEN)),batch_body(0,&rows)).await.is_err(),
            "未冻结浏览器身份的原单不得接收批次");
        assert_eq!(batch_count(&missing.app),0);
    }

    #[tokio::test]
    async fn batch_table_unique_constraint_is_enforced(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let c=crate::connection(&f.app.db).unwrap();
        let insert=|job:i64,batch:i64|->rusqlite::Result<usize>{
            c.execute("INSERT INTO x_list_intake_batches(job_id,batch_no,rows_json,row_count,first_id,last_id,sha256,received_at)
                VALUES(?1,?2,'[]',0,NULL,NULL,'x','2026-12-20T00:00:00+00:00')",params![job,batch])
        };
        insert(1,0).unwrap();
        let dup=insert(1,0);
        assert!(dup.is_err(),"UNIQUE(job_id,batch_no) 必须拦截重复行");
        assert!(insert(1,1).is_ok(),"同单不同批次号必须允许");
        assert!(insert(2,0).is_ok(),"不同采集单的同批次号必须允许");
    }



    fn settle_now(app:&Arc<App>)->u64{
        let mut c=crate::connection(&app.db).unwrap();
        let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
        let settled=settle_expired(&tx,&chrono::Utc::now().to_rfc3339()).unwrap();
        tx.commit().unwrap();
        settled
    }

    fn receipt_of(app:&Arc<App>)->(String,Option<String>,Value){
        let c=crate::connection(&app.db).unwrap();
        let (state,finished,receipt):(String,Option<String>,String)=c.query_row(
            "SELECT state,finished_at,receipt FROM x_list_intake_jobs WHERE id=1",[],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        (state,finished,serde_json::from_str(&receipt).unwrap())
    }

    #[test]
    fn worker_restart_settles_orphaned_claim_and_releases_following_job(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let now=chrono::Utc::now();
        let booted=(now-chrono::Duration::minutes(1)).to_rfc3339();
        {
            let c=crate::connection(&f.app.db).unwrap();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
                VALUES('new-worker',?1,'0.3.999','chrome-extension://new-worker','instance-orphan','chrome','managed-test',?1,?1,1)",
                [&booted]).unwrap();
            // 冻结身份使用 fixture 里的 managed-chrome 实例名；这里直接把 runtime
            // 行改成同一实例，验证的是服务端孤儿判定而不是浏览器路由夹具。
            c.execute("UPDATE browser_extension_runtime SET instance_uuid=(SELECT browser_instance_id FROM x_list_intake_jobs WHERE id=1)",[]).unwrap();
            let due=(now-chrono::Duration::minutes(2)).to_rfc3339();
            let deadline=(now+chrono::Duration::hours(1)).to_rfc3339();
            c.execute("INSERT INTO x_list_intake_jobs(id,day,list_id,actor,package,state,granted_at,due_at,deadline)
                VALUES(2,?1,'2082167563086151821','tester','{}','queued',?2,?2,?3)",
                params![DAY,due,deadline]).unwrap();
        }
        assert_eq!(settle_now(&f.app),1,"新一代 worker boot 必须立即结算旧租约");
        let (state,finished,receipt)=receipt_of(&f.app);
        assert_eq!(state,"undelivered");
        assert!(finished.is_some(),"孤儿结算必须写 finished_at");
        assert_eq!(receipt["reason"],json!("lease_heartbeat_expired"));
        assert_eq!(receipt["detection"],json!("worker_restart"));
        assert_eq!(receipt["released_lease_sha256"],json!(digest(LEASE.as_bytes())));
        let c=crate::connection(&f.app.db).unwrap();
        let lease:Option<String>=c.query_row("SELECT lease FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert!(lease.is_none(),"孤儿结算必须释放活动 lease，只保留回执散列证据");
        let at=chrono::Utc::now().to_rfc3339();
        let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs
            WHERE state IN ('claimed','capturing') AND julianday(deadline)>julianday(?1))",[&at],|r|r.get(0)).unwrap();
        assert!(!busy,"孤儿终局后不得继续占用串行位");
        assert_eq!(next_queue_entry(&c,&at,false).unwrap(),Some(2),"后续 queued 单必须变为可领取");
    }

    #[test]
    fn inactive_claim_settles_after_timeout_but_recent_batch_keeps_lease_active(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let inactive=fixture("claimed",true);
        let old=(chrono::Utc::now()-chrono::Duration::minutes(20)).to_rfc3339();
        {
            let c=crate::connection(&inactive.app.db).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET claimed_at=?1 WHERE id=1",[&old]).unwrap();
        }
        assert_eq!(settle_now(&inactive.app),1,"20 分钟无任何进展必须失活结算");
        let (state,finished,receipt)=receipt_of(&inactive.app);
        assert_eq!(state,"undelivered");
        assert!(finished.is_some());
        assert_eq!(receipt["reason"],json!("lease_heartbeat_expired"));
        assert_eq!(receipt["detection"],json!("inactivity_timeout"));

        let active=fixture("claimed",true);
        let old=(chrono::Utc::now()-chrono::Duration::minutes(20)).to_rfc3339();
        let recent=(chrono::Utc::now()-chrono::Duration::minutes(2)).to_rfc3339();
        {
            let c=crate::connection(&active.app.db).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET claimed_at=?1 WHERE id=1",[&old]).unwrap();
            c.execute("INSERT INTO x_list_intake_batches(job_id,batch_no,rows_json,row_count,first_id,last_id,sha256,received_at)
                VALUES(1,0,'[]',0,NULL,NULL,'x',?1)",[&recent]).unwrap();
        }
        assert_eq!(settle_now(&active.app),0,"最近批次必须计入租约活动");
        let state:String=crate::connection(&active.app.db).unwrap()
            .query_row("SELECT state FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"claimed");

        let requeued=fixture("claimed",true);
        let claimed=(chrono::Utc::now()-chrono::Duration::minutes(20)).to_rfc3339();
        let prior_batch=(chrono::Utc::now()-chrono::Duration::minutes(25)).to_rfc3339();
        {
            let c=crate::connection(&requeued.app.db).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET claimed_at=?1 WHERE id=1",[&claimed]).unwrap();
            c.execute("INSERT INTO x_list_intake_batches(job_id,batch_no,rows_json,row_count,first_id,last_id,sha256,received_at)
                VALUES(1,0,'[]',0,NULL,NULL,'x',?1)",[&prior_batch]).unwrap();
        }
        assert_eq!(settle_now(&requeued.app),1,"上一发旧批次不得替当前租约续命");
    }

    #[tokio::test]
    async fn released_lease_is_cleared_but_late_finish_is_recorded_by_receipt_proof(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let old=(chrono::Utc::now()-chrono::Duration::minutes(20)).to_rfc3339();
        {
            let c=crate::connection(&f.app.db).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET claimed_at=?1 WHERE id=1",[&old]).unwrap();
        }
        assert_eq!(settle_now(&f.app),1);
        {
            let c=crate::connection(&f.app.db).unwrap();
            let (lease,heartbeat):(Option<String>,Option<String>)=c.query_row(
                "SELECT lease,lease_heartbeat FROM x_list_intake_jobs WHERE id=1",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert!(lease.is_none()&&heartbeat.is_none(),"失活结算必须清空活动租约痕迹");
        }
        let terminal=post_batch(&f.app,headers(Some(TOKEN)),json!({"action":"reader_terminal","id":1,"lease":LEASE})).await.unwrap().0;
        assert_eq!(terminal["confirmed"],json!(true),"原租约散列必须仍能确认终局");
        let wrong=post_batch(&f.app,headers(Some(TOKEN)),json!({"action":"finish","id":1,
            "lease":"f".repeat(32),"outcome":"failed","reason":"wrong lease"})).await;
        assert!(wrong.is_err(),"错租约不得借终态单写迟交证据");
        let late=post_batch(&f.app,headers(Some(TOKEN)),json!({"action":"finish","id":1,"lease":LEASE,
            "outcome":"failed","reason":"worker woke after settlement"})).await.unwrap().0;
        assert_eq!(late["late"],json!(true),"已释放租约的迟到交回必须按回执散列识别并只留证据: {late}");
        let (_state,_finished,receipt)=receipt_of(&f.app);
        assert_eq!(receipt["late_delivery"]["reason"],json!("worker woke after settlement"));
        assert_eq!(receipt["late_delivery"]["outcome"],json!("failed_arrived_after_settlement"));

        let revoked=fixture("claimed",true);
        let out=post_batch(&revoked.app,headers(None),json!({"action":"revoke","id":1,"actor":"站长","reason":"测试撤销释放租约"})).await.unwrap().0;
        assert_eq!(out["ok"],json!(true));
        let c=crate::connection(&revoked.app.db).unwrap();
        let (lease,finished,receipt):(Option<String>,Option<String>,String)=c.query_row(
            "SELECT lease,finished_at,receipt FROM x_list_intake_jobs WHERE id=1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert!(lease.is_none()&&finished.is_some(),"revoke 必须写 finished_at 并清空活动 lease");
        let receipt:Value=serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["released_lease_sha256"],json!(digest(LEASE.as_bytes())));
    }

    #[tokio::test]
    async fn heartbeat_renews_only_when_capture_progress_advances(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let h=headers(Some(TOKEN));
        let first=post_batch(&f.app,h.clone(),json!({"action":"heartbeat","id":1,"lease":LEASE,"progress":0})).await;
        assert!(first.is_ok(),"首次 heartbeat 必须接受: {:?}",first.err().map(|e|e.1));
        assert_eq!(first.unwrap().0["renewed"],json!(true));
        let observed:String={
            let c=crate::connection(&f.app.db).unwrap();
            let raw:String=c.query_row("SELECT lease_heartbeat FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
            serde_json::from_str::<Value>(&raw).unwrap()["observed_at"].as_str().unwrap().to_owned()
        };
        let same=post_batch(&f.app,h.clone(),json!({"action":"heartbeat","id":1,"lease":LEASE,"progress":0})).await.unwrap().0;
        assert_eq!(same["renewed"],json!(false),"同进度心跳不得续租");
        let advanced=post_batch(&f.app,h.clone(),json!({"action":"heartbeat","id":1,"lease":LEASE,"progress":1})).await.unwrap().0;
        assert_eq!(advanced["renewed"],json!(true));
        let regressed=post_batch(&f.app,h,json!({"action":"heartbeat","id":1,"lease":LEASE,"progress":0})).await.unwrap().0;
        assert_eq!(regressed["renewed"],json!(false),"进度倒退不得续租");
        let c=crate::connection(&f.app.db).unwrap();
        let raw:String=c.query_row("SELECT lease_heartbeat FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        let evidence:Value=serde_json::from_str(&raw).unwrap();
        assert_eq!(evidence["progress"],json!(1));
        assert_ne!(evidence["observed_at"].as_str().unwrap(),observed,"进度前进必须更新续租时刻");
    }



    #[tokio::test]
    async fn activation_pending_blocks_x_list_next_and_claim(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("queued",true);
        let now=chrono::Utc::now();
        let at=now.to_rfc3339();
        let expires=(now+chrono::Duration::minutes(2)).to_rfc3339();
        {
            let c=crate::connection(&f.app.db).unwrap();
            c.execute("INSERT OR REPLACE INTO task_configs(task,enabled,at,weekday,version,effective_at)
                VALUES('x_list_intake',1,'07:30',NULL,1,'2026-01-01T00:00:00Z')",[]).unwrap();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
                VALUES('activation-gate-test',?1,'0.3.999','chrome-extension://activation-gate-test','managed-chrome','chrome','managed-chrome-profile',?1,?1,1)",
                [&at]).unwrap();
            c.execute("INSERT INTO browser_extension_activation(id,request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,updated_at)
                VALUES(1,'activation-gate-test','pending',?1,?2,'tester','{}','{}','{}',?1)",
                params![at,expires]).unwrap();
        }
        let next=intake_apply(State(f.app.clone()),headers(Some(TOKEN)),Json(json!({"action":"next"}))).await.unwrap().0;
        assert_eq!(next["job"],json!(null));
        assert_eq!(next["activation_pending"],json!(true),"pending activation must stop a new x-list lease from being handed out");
        let claim=intake_apply(State(f.app.clone()),headers(Some(TOKEN)),Json(json!({"action":"claim","id":1,
            "browser":{"engine":"chrome","instance_id":"managed-chrome","profile_id":"managed-chrome-profile"}}))).await;
        assert!(claim.is_err(),"pending activation must fail closed in the writer-side claim re-check");
        let state:String=crate::connection(&f.app.db).unwrap()
            .query_row("SELECT state FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"queued","activation gate must not claim or mutate the queued job");
    }

    #[tokio::test]
    async fn continue_requeues_legacy_operator_revoked_job_using_receipt_proof(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let now=chrono::Utc::now();
        let day=business_day(&now);
        let revoked=(now-chrono::Duration::minutes(5)).to_rfc3339();
        let receipt=json!({"outcome":"undelivered","reason":"operator_revoked","detail":"SW restart orphan",
            "revoked_by":"operator","revoked_at":revoked,"prior_state":"capturing","claimed_at":now.to_rfc3339()}).to_string();
        let sha=digest(receipt.as_bytes());
        {
            let c=crate::connection(&f.app.db).unwrap();
            c.execute("INSERT OR IGNORE INTO task_configs(task,enabled,at,weekday,version,effective_at)
                VALUES('x_list_intake',1,'07:30',NULL,1,'2026-01-01T00:00:00Z')",[]).unwrap();
            c.execute("UPDATE x_list_intake_jobs SET day=?1,state='undelivered',receipt=?2,finished_at=NULL WHERE id=1",
                params![day,receipt]).unwrap();
        }
        let wrong=post_batch(&f.app,headers(None),json!({"action":"continue","id":1,"actor":"站长",
            "reason":"错误指纹不得重排","expected_receipt_sha256":"0".repeat(64)})).await;
        assert!(wrong.is_err(),"错误回执证据不得重排未交回单");
        let state:String=crate::connection(&f.app.db).unwrap()
            .query_row("SELECT state FROM x_list_intake_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"undelivered","错误证据不得改动原单");
        let out=post_batch(&f.app,headers(None),json!({"action":"continue","id":1,"actor":"站长",
            "reason":"修复后恢复被孤儿化的晨采单","expected_receipt_sha256":sha})).await;
        assert!(out.is_ok(),"旧 revoke 缺 finished_at 也必须可按回执散列 canonical 重排: {:?}",out.err().map(|e|e.1));
        let body=out.unwrap().0;
        assert_eq!(body["state"],json!("queued"));
        assert_eq!(body["attempt"],json!(2));
        let c=crate::connection(&f.app.db).unwrap();
        let (state,finished,lease,lease_heartbeat):(String,Option<String>,Option<String>,Option<String>)=c.query_row(
            "SELECT state,finished_at,lease,lease_heartbeat FROM x_list_intake_jobs WHERE id=1",[],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!(state,"queued");
        assert!(finished.is_none()&&lease.is_none()&&lease_heartbeat.is_none(),"重排发必须清掉本次租约痕迹");
        let prior_finished:String=c.query_row(
            "SELECT finished_at FROM x_list_intake_prior_attempts WHERE job_id=1 AND attempt=1",[],|r|r.get(0)).unwrap();
        assert_eq!(prior_finished,revoked,"prior attempt 必须承接 receipt.revoked_at 终局时刻");

    }

    #[tokio::test]
    async fn finish_capture_receipt_reports_batches_received(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let f=fixture("claimed",true);
        let rows0=json!([{"status_id":"9501","author":"tester","text":"a"},
            {"status_id":"9502","author":"tester","text":"b"}]);
        let rows1=json!([{"status_id":"9502","author":"tester","text":"b"},
            {"status_id":"9503","author":"tester","text":"c"}]);
        assert!(post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&rows0)).await.is_ok());
        assert!(post_batch(&f.app,headers(Some(TOKEN)),batch_body(1,&rows1)).await.is_ok());
        // 幂等重交不计入已收批次。
        let dup=post_batch(&f.app,headers(Some(TOKEN)),batch_body(0,&rows0)).await.unwrap().0;
        assert_eq!(dup["idempotent"],json!(true));
        let pkg=package();
        let win=&pkg["window"];
        let capture=json!({
            "list_url":format!("https://x.com/i/lists/{LIST}"),
            "account":"@ymtuanlive","success":true,"count":1,
            "collected_at":chrono::Utc::now().to_rfc3339(),
            "final_url":format!("https://x.com/i/lists/{LIST}"),
            "morning":{"date":win["date"],"start":win["start"],"daily_start":win["daily_start"],"end":win["end"]},
            "boundary":{"until":win["start"],"stop_reason":"boundary_reached","complete":true,
                "timeline_gap":false,"timeline_url_verified":true,"network_stop_evidence":null,
                "batches":[["9501","9502"],["9502","9503"]],"older_tail":[]},
            "posts":[{"status_id":"9501","author":"tester","url":"https://x.com/tester/status/9501",
                "text":"a","timeline_kind":"original","posted_at_raw":"2026-12-19T01:00:00+08:00"}]
        });
        let finished=post_batch(&f.app,headers(Some(TOKEN)),json!({
            "action":"finish","id":1,"lease":LEASE,"outcome":"capture","capture":capture
        })).await;
        assert!(finished.is_ok(),"finish capture 必须成功: {:?}",finished.err().map(|e|e.1));
        let receipt=&finished.unwrap().0["receipt"];
        assert_eq!(receipt["batches_received"],json!(2),"receipt 必须报告已收批次数: {receipt}");
        assert_eq!(batch_count(&f.app),2);
        // 终态后迟到/续发批次一律拒收。
        let late_rows=json!([{"status_id":"9504"}]);
        let late=post_batch(&f.app,headers(Some(TOKEN)),batch_body(2,&late_rows)).await;
        assert!(late.is_err(),"received 终态不得接收新批次");
        assert_eq!(batch_count(&f.app),2);
    }
}
