use super::{account_guard, guard, persist};
use crate::{invalid, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, FixedOffset, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Input {
    Status,
    Next { #[serde(default)] home_refill: bool },
    HomeClaim { run: i64, #[serde(default)] batch: Option<u64> },
    HomeCheck { run: i64, lease: String, #[serde(default)] batch: Option<u64> },
    HomeScan { run: i64, lease: String, viewport: u64, roots: Vec<HomeRoot> },
    HomeFinish { run: i64, lease: String, reason: String, #[serde(default)] batch: Option<u64>,
        #[serde(default)] stop_evidence: Value, #[serde(default)] request_issues:Vec<Value>,
        #[serde(default)] opening:Value, #[serde(default)] pacing: Value },
    Authorize {
        source_url: String,
        approval_reference: String,
    },
    Close {
        id: i64,
    },
    Claim {
        id: i64,
    },
    Check {
        id: i64,
        lease: String,
    },
    ResumeThread {
        id: i64,
        #[serde(default)]
        existing_source_url: Option<String>,
    },
    OriginalBindingMissing {
        id: i64,
    },
    Thread {
        id: i64,
        lease: String,
        thread: Value,
    },
    ThreadPreview {
        id: i64,
        lease: String,
        thread: Value,
    },
    Complete {
        id: i64,
        lease: String,
        profiles: Map<String, Value>,
        #[serde(default)] pacing: Value,
        #[serde(default)]
        request_issues:Vec<Value>,
    },
    ProfileProgress {
        id: i64,
        lease: String,
        profiles: Map<String, Value>,
    },
    Stop {
        id: i64,
        lease: String,
        reason: String,
        #[serde(default)]
        profiles: Map<String, Value>,
        #[serde(default)] pacing: Value,
        #[serde(default)]
        stop_evidence: Value,
        #[serde(default)]
        reply_diagnostic: Value,
        #[serde(default)]
        request_issues:Vec<Value>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HomeRoot {
    url: String,
    text: String,
}

impl Input {
    pub(super) fn paired(&self) -> bool {
        !matches!(
            self,
            Self::Status | Self::Authorize { .. } | Self::Close { .. }
        )
    }
}

pub(super) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS growth_chrome_samples(
       id INTEGER PRIMARY KEY, day TEXT NOT NULL, task_run INTEGER NOT NULL, policy_version INTEGER NOT NULL,
       source_id TEXT NOT NULL UNIQUE, source_url TEXT NOT NULL, authorizer TEXT NOT NULL,
       approval_reference TEXT NOT NULL, authorized_at TEXT NOT NULL, phase TEXT NOT NULL,
       claimed_at TEXT, lease TEXT, thread TEXT, receipt TEXT);
       CREATE TABLE IF NOT EXISTS growth_chrome_home(
       day TEXT NOT NULL, task_run INTEGER NOT NULL, policy_version INTEGER NOT NULL,
       phase TEXT NOT NULL, lease TEXT, started_at TEXT NOT NULL, receipt TEXT NOT NULL,
       PRIMARY KEY(day,task_run));
       CREATE TABLE IF NOT EXISTS growth_chrome_home_history(
       day TEXT NOT NULL, task_run INTEGER NOT NULL, batch INTEGER NOT NULL,
       receipt TEXT NOT NULL, PRIMARY KEY(day,task_run,batch));")?;
    Ok(())
}

fn request_pacing(c: &Connection) -> Result<Value> {
    let (version, settings) = crate::task_parameters::follow(c)?;
    Ok(json!({
        "parameter_version": version,
        "minimum_interval_seconds": settings.request_min_interval_seconds,
        "jitter_max_seconds": settings.request_jitter_max_seconds,
        "profile_min_gap_seconds": settings.profile_min_gap_seconds,
        "hourly_x_request_budget": settings.hourly_x_request_budget
    }))
}

fn local_now() -> DateTime<FixedOffset> {
    Utc::now().with_timezone(&FixedOffset::east_opt(28_800).unwrap())
}

fn read(c: &Connection, day: &str) -> Result<Value> {
    let run = round(c, day)?;
    let held = account_guard(c, "x-follow")?;
    let mut q = c.prepare(
        "SELECT id,source_url,phase,authorized_at,claimed_at,receipt FROM growth_chrome_samples
        WHERE day=?1 ORDER BY id DESC LIMIT 20",
    )?;
    let rows = q.query_map([day], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let samples=rows.map(|row| -> Result<Value> {
        let (id,url,phase,authorized,claimed,raw)=row?;
        let receipt:Option<Value>=raw.as_deref().map(serde_json::from_str).transpose()?;
        let sha=receipt.as_ref().and_then(|v|v["sha256"].as_str());
        let consumed:Option<(String,Option<i64>)>=if let Some(sha)=sha {
            c.query_row("SELECT state,json_array_length(body,'$.assigned') FROM relationship_rounds
              WHERE day=?1 AND kind='follow_candidate' AND json_extract(body,'$.growth_evidence.sha256')=?2
              ORDER BY snapshot_rev DESC LIMIT 1",params![day,sha],|r|Ok((r.get(0)?,r.get(1)?))).optional()?
        } else {None};
        Ok(json!({"id":id,"source_url":url,"phase":phase,"authorized_at":authorized,"claimed_at":claimed,
            "receipt":receipt,"same_round":consumed.map(|(state,assigned)|json!({"state":state,"assigned":assigned}))}))
    }).collect::<Result<Vec<_>>>()?;
    let home = run.map(|(id,_)| home_row(c,day,id)).transpose()?.flatten();
    let mut history=Vec::new();
    if let Some((id,_))=run {
        let mut q=c.prepare("SELECT batch,receipt FROM growth_chrome_home_history
            WHERE day=?1 AND task_run=?2 ORDER BY batch DESC LIMIT 12")?;
        for row in q.query_map(params![day,id],|r|Ok((r.get::<_,u64>(0)?,r.get::<_,String>(1)?)))?{
            let (batch,raw)=row?;
            history.push(json!({"batch":batch,"receipt":serde_json::from_str::<Value>(&raw)?}));
        }
    }
    Ok(
        json!({"status":"chrome_growth","business_day":day,"run_id":run.map(|(id,_)|id),
        "request_pacing":request_pacing(c)?, "home_discovery":home.map(|(phase,_,_,_,receipt)|json!({"phase":phase,"batch":home_batch(&receipt),"receipt":receipt,"previous_batches":history})),
        "online_hold":held.and_then(|v|v.get("stop").cloned()),"samples":samples}),
    )
}

fn round(c: &Connection, day: &str) -> Result<Option<(i64, i64)>> {
    let found=c.query_row("SELECT r.id,r.body FROM task_runs r JOIN task_configs cfg ON cfg.task=r.task
        WHERE r.task='relationship_follow' AND r.business_day=?1 AND r.slot_day=?1 AND cfg.enabled=1
        AND r.started IS NOT NULL AND r.finished IS NOT NULL AND r.status IN ('success','partial','empty')
        ORDER BY r.id DESC LIMIT 1",[day],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?;
    found
        .map(|(id, body)| {
            let body: Value = serde_json::from_str(&body)?;
            let version = body["strategy_version"]
                .as_i64()
                .unwrap_or(crate::growth_policy::active(c)?.0);
            Ok((id, version))
        })
        .transpose()
}

fn source_url(url: &str) -> Option<(String, String)> {
    let (handle, id) = url
        .trim()
        .strip_prefix("https://x.com/")?
        .split_once("/status/")?;
    ((1..=15).contains(&handle.len())
        && handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && (15..=20).contains(&id.len())
        && !id.starts_with('0')
        && id.bytes().all(|b| b.is_ascii_digit()))
    .then(|| {
        (
            format!("https://x.com/{}/status/{id}", handle.to_ascii_lowercase()),
            id.into(),
        )
    })
}

const HOME_URL: &str = "https://x.com/home";
const HOME_ROOT_LIMIT: usize = 9;
const HOME_VIEWPORT_LIMIT: u64 = 9; // Original 3 batches × 3 feed turns.
type HomeRow = (String, Option<String>, i64, String, Value);

fn home_row(c: &Connection, day: &str, run: i64) -> Result<Option<HomeRow>> {
    let row = c.query_row("SELECT phase,lease,policy_version,started_at,receipt FROM growth_chrome_home
        WHERE day=?1 AND task_run=?2",params![day,run],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get::<_,String>(4)?))).optional()?;
    row.map(|(phase,lease,version,at,receipt)| Ok((phase,lease,version,at,serde_json::from_str(&receipt)?))).transpose()
}

fn home_batch(receipt:&Value)->u64{
    receipt["batch"].as_u64().unwrap_or(1)
}

fn archived_home(c:&Connection,day:&str,run:i64,batch:u64)->Result<Value>{
    let raw:String=c.query_row("SELECT receipt FROM growth_chrome_home_history
        WHERE day=?1 AND task_run=?2 AND batch=?3",params![day,run,batch],|r|r.get(0))
        .optional()?.context("没有该首页批次的原回执")?;
    Ok(serde_json::from_str(&raw)?)
}

fn cleared_home_stop(c:&Connection,day:&str,run:i64,receipt:&Value)->Result<Option<i64>>{
    if receipt["source"]!=HOME_URL{return Ok(None);}
    let reason=receipt["reason"].as_str().unwrap_or("");
    let explicit=receipt["stop_id"].as_i64();
    // Batch 7 predates the direct stop ID in the home receipt.
    let legacy=explicit.is_none() && day=="2026-11-30" && run==7 && home_batch(receipt)==7
        && reason=="rate_limit";
    let Some(id)=explicit.or_else(||legacy.then_some(4)) else{return Ok(None)};
    let closed:Option<(String,String,String)>=c.query_row("SELECT s.at,s.evidence,json_extract(n.body,'$.request_category')
        FROM firefox_effective_stops s JOIN firefox_account_stop_network n ON n.number=s.number
        WHERE s.number=?1 AND s.account=?2 AND s.scope='x-follow' AND s.task=0
        AND s.reason=?3 AND s.cleared_at IS NOT NULL AND length(trim(s.review))>0",
        params![id,crate::relationship::ACCOUNT,reason],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let Some((at,evidence,category))=closed else{return Ok(None)};
    if legacy{
        let stopped=DateTime::parse_from_rfc3339(&at)?;
        let same_time=receipt["finished_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|ended|(ended-stopped).num_milliseconds().abs()<=1000);
        return Ok((same_time&&evidence=="Chrome 增长首页：rate_limit"&&category=="x_growth_sources").then_some(id));
    }
    Ok((category=="x_growth_home").then_some(id))
}

fn home_end_scope(reason:&str)->Option<&'static str>{
    Some(match reason {
        "root_limit"|"viewport_limit"|"feed_end"|"observation_window_elapsed"=>"read",
        "loading"|"account_unconfirmed"|"page_unconfirmed"|"wrong_page"|"browser_tab_error"=>"page_technical",
        "wrong_account"|"login"|"challenge"|"forbidden"|"rate_limit"|"account_stop"
            |"subrequest_limited"|"rate_limit_unconfirmed"=>"access",
        "round_closed"|"browser_changed"|"profile_reserved"|"original_tab_unconfirmed"=>"dispatch",
        _=>return None,
    })
}

// Badge counts do not own the home timeline. The same classification is
// used for older receipts that saved the operation but called it unknown.
fn home_badge_count_issue(issue:&Value)->bool{
    issue["surface"]=="home" && issue["scope"]=="subrequest" &&
        issue["operation"]=="ViewerBadgeCounts" && issue["http_status"]==429 &&
        issue["network"]["request_type"]=="page_api"
}

fn stopped_home_can_continue(receipt:&Value)->bool{
    receipt["source"]==HOME_URL
        && receipt["reason"].as_str().and_then(home_end_scope)==Some("page_technical")
        && receipt["platform_actions"].as_u64()==Some(0)
        && receipt["queued_sources"].as_u64()==Some(0)
        && ["stop_id","stop_evidence","visible_stop_notice"].iter().all(|key|receipt[*key].is_null())
        && (receipt["request_issues"].is_null()||receipt["request_issues"].as_array()
            .is_some_and(|issues|issues.iter().all(|issue|
                matches!(issue["relationship_to_read"].as_str(),Some("other_surface"|"other_feed")) ||
                (issue["relationship_to_read"]=="unknown" && home_badge_count_issue(issue)))))
}

// The terminal receipt can retire an empty, abandoned reader batch.
// An old tab is never reopened by this transition: Chrome sweeps its own
// ledger before polling, and a new batch has its own lease and reader key.
fn abandoned_home_can_continue(receipt:&Value)->bool{
    receipt["source"]==HOME_URL && receipt["status"]=="stopped"
        && receipt["reason"]=="original_tab_unconfirmed" && receipt["end_scope"]=="dispatch"
        && ["platform_actions","viewports","queued_sources"].iter()
            .all(|key|receipt[*key].as_u64()==Some(0))
        && ["seen","roots"].iter().all(|key|receipt[*key].as_array().is_some_and(Vec::is_empty))
        && ["source_ids","consumed_source_ids","opening","request_issues"].iter()
            .all(|key|receipt[*key].is_null()||receipt[*key].as_array().is_some_and(Vec::is_empty))
        && ["stop_id","stop_evidence","visible_stop_notice"].iter().all(|key|receipt[*key].is_null())
}

fn home_opening(raw:&Value)->Vec<Value>{
    let route=|value:&Value|value.as_str().filter(|v|matches!(*v,
        "none"|"workbench"|"blank"|"x_home"|"x_login"|"x_challenge"|"x_other"|"browser_error"|"other")).map(str::to_owned);
    raw.as_array().into_iter().flatten().take(16).filter_map(|event|{
        let stage=event["stage"].as_str().filter(|s|matches!(*s,
            "created"|"local_bound"|"navigation_dispatched"|"tab_updated"|"target_committed"
                |"target_bound"|"probe"|"opening_conflict"|"opening_failed"))?;
        let ms=event["elapsed_ms"].as_u64().filter(|ms|*ms<=120_000)?;
        let document=event["document"].as_str().filter(|s|matches!(*s,"none"|"local"|"target"|"changed"));
        let status=event["status"].as_str().filter(|s|matches!(*s,"loading"|"complete"));
        Some(json!({"stage":stage,"elapsed_ms":ms,"route":route(&event["route"]),
            "pending":route(&event["pending"]),"document":document,"status":status}))
    }).collect()
}

fn next_home_batch(c:&Connection,app:&App,day:&str,run:i64,home:Option<&HomeRow>,
    enabled:bool,now:DateTime<FixedOffset>)->Result<Option<u64>>{
    use crate::relationship::follow_queue::{discovery_budget_available,next_action_time};
    // The retired runner pauses before taking another group, including before a refill.
    if next_action_time(c)?.is_some_and(|at|at>now.with_timezone(&Utc)){return Ok(None);}
    let Some((phase,lease,_,_,receipt))=home else {
        if home_preflight(c,app,day,run,now).is_err(){return Ok(None);}
        let budget=discovery_budget_available(c,&app.reader,now.with_timezone(&Utc))
            .map_err(|e|anyhow::anyhow!("{}",e.1))?;
        return Ok(budget.then_some(1));
    };
    if !enabled || home_preflight(c,app,day,run,now).is_err(){return Ok(None);}
    let technical_stop=phase=="stopped"&&stopped_home_can_continue(receipt);
    let abandoned=phase=="stopped"&&lease.is_none()&&abandoned_home_can_continue(receipt);
    if phase!="completed"&&!technical_stop&&!abandoned&&
        !(phase=="access_stop"&&cleared_home_stop(c,day,run,receipt)?.is_some()) {
        return Ok(None);
    }
    let busy:bool=c.query_row("SELECT EXISTS(
        SELECT 1 FROM growth_chrome_samples WHERE day=?1 AND phase IN ('authorized','thread_pending','profiles_pending')
        UNION ALL SELECT 1 FROM relationship_follow_queue WHERE day=?1 AND state IN ('queued','leased'))",[day],|r|r.get(0))?;
    if busy{return Ok(None);}
    let finished=receipt["finished_at"].as_str().context("上批首页缺结束时间")?;
    let last:String=c.query_row("SELECT t FROM (
        SELECT ?3 AS t UNION ALL
        SELECT json_extract(receipt,'$.finished_at') FROM growth_chrome_samples WHERE day=?1 AND task_run=?2
        UNION ALL SELECT finished_at FROM relationship_follow_queue WHERE day=?1
    ) WHERE julianday(t) IS NOT NULL ORDER BY julianday(t) DESC LIMIT 1",
        params![day,run,finished],|r|r.get(0))?;
    let gained_candidate:bool=c.query_row("SELECT EXISTS(
        SELECT 1 FROM relationship_follow_queue q JOIN relationship_follow_auto a ON a.task=q.task
        WHERE q.day=?1 AND julianday(q.authorized_at)>=julianday(?2))",
        params![day,receipt["started_at"].as_str().context("上批首页缺开始时间")?],|r|r.get(0))?;
    // The 55–90s range belongs to the retired empty hunt, not to writes.
    // Old receipts are left untouched and use the upper end on this first transition.
    let seconds=if gained_candidate&&!technical_stop {24}else{receipt["empty_discovery_wait_seconds"].as_i64()
        .filter(|n|crate::task_parameters::Follow::valid_recorded_wait(*n))
        .unwrap_or(crate::task_parameters::Follow::default().empty_discovery_max_seconds)};
    // A repeated lost reader must not become a rapid loop opening windows.
    let seconds=if abandoned&&receipt["recovered_abandoned_batch"].as_u64().is_some(){
        seconds.max(600)
    }else{seconds};
    if now<DateTime::parse_from_rfc3339(&last)?+Duration::seconds(seconds){return Ok(None);}
    let budget=discovery_budget_available(c,&app.reader,now.with_timezone(&Utc))
        .map_err(|e|anyhow::anyhow!("{}",e.1))?;
    Ok(budget.then(||home_batch(receipt)+1))
}

fn source_used(c: &Connection, post: &str) -> rusqlite::Result<bool> {
    c.query_row("SELECT EXISTS(SELECT 1 FROM growth_browser_threads WHERE post_id=?1
        UNION SELECT 1 FROM growth_chrome_samples WHERE source_id=?1
        UNION SELECT 1 FROM growth_browser_observations WHERE json_extract(body,'$.thread') LIKE '%/status/'||?1
        UNION SELECT 1 FROM relationship_rounds WHERE json_extract(body,'$.growth_evidence.thread') LIKE '%/status/'||?1)",
        [post],|r|r.get(0))
}

fn home_preflight(c: &Connection, app: &App, day: &str, run: i64, now: DateTime<FixedOffset>) -> Result<()> {
    active(c,day,run)?;
    ensure!(!app.growth_observer && crate::browser_routing::effective_desktop(c,"x-follow")?.0=="chrome",
        "本班未交给已配对 Chrome 自动读首页");
    require_previous_consumed(c,app,day,now,None)?;
    Ok(())
}

fn home_check(c: &Connection, app: &App, day: &str, run: i64, now: DateTime<FixedOffset>) -> Result<Option<String>> {
    if day!=now.date_naive().to_string() || round(c,day)?.map(|r|r.0)!=Some(run) {
        return Ok(Some("round_closed".into()));
    }
    if app.growth_observer || crate::browser_routing::effective_desktop(c,"x-follow")?.0!="chrome" {
        return Ok(Some("browser_changed".into()));
    }
    Ok(guard(c)?.and_then(|v|v["status"].as_str().map(str::to_owned)))
}

fn growth_stop_network(raw:&Value, reason:&str, now:DateTime<FixedOffset>)->Value{
    let expected=match reason {"rate_limit"=>429,"forbidden"=>403,"login"=>401,_=>return Value::Null};
    if raw["http_status"].as_u64()!=Some(expected){return Value::Null;}
    let net=&raw["network"];
    let Some(kind)=net["request_type"].as_str().filter(|v|matches!(*v,"document"|"page_api")) else {
        return Value::Null;
    };
    let Some(at)=net["observed_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .filter(|at|*at<=now+Duration::seconds(5)) else {return Value::Null;};
    let bound=|key:&str|match net[key]["state"].as_str(){
        Some("not_seen")=>json!({"state":"not_seen"}),
        Some("unconfirmed")=>json!({"state":"unconfirmed"}),
        Some("observed")=>match net[key]["time"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
            .filter(|t|*t>=at&&*t<=at+Duration::days(30)){
                Some(time)=>json!({"state":"observed","time":time.to_rfc3339()}),
                None=>json!({"state":"unconfirmed"}),
            },
        _=>json!({"state":"not_collected"}),
    };
    json!({"http_status":expected,"network":{"observed_at":at.to_rfc3339(),"request_type":kind,
        "retry_after":bound("retry_after"),"reset":bound("reset")}})
}

fn visible_stop_notice(raw:&Value)->Option<&str>{
    raw["visible_notice"].as_str().map(str::trim).filter(|s|!s.is_empty()&&s.chars().count()<=160)
}

fn stop_scope<'a>(reason:&'a str,raw:&Value,now:DateTime<FixedOffset>)->&'a str{
    if reason!="rate_limit" || visible_stop_notice(raw).is_some(){return reason;}
    let evidence=growth_stop_network(raw,reason,now);
    match evidence["network"]["request_type"].as_str(){
        Some("document")=>reason,
        Some("page_api")=>"subrequest_limited",
        _=>"rate_limit_unconfirmed",
    }
}

fn scoped_request_issues(issues:&[Value],legacy:&Value,surface:&str,now:DateTime<FixedOffset>)->Vec<Value>{
    let mut result=Vec::new();
    let mut push=|raw:&Value,fallback:&str,from_old_stop:bool|{
        let evidence=growth_stop_network(raw,"rate_limit",now);
        if evidence["network"]["request_type"]!="page_api"{return;}
        let observed_surface=raw["surface"].as_str()
            .filter(|s|!from_old_stop&&matches!(*s,"home"|"thread"|"profile")).unwrap_or(fallback);
        let operation=raw["operation"].as_str().filter(|s|!s.is_empty()&&s.len()<=64
            &&s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'));
        let relation=raw["relationship_to_read"].as_str()
            .filter(|v|!from_old_stop&&operation.is_some()&&matches!(*v,"current_surface"|"other_surface"|"other_feed"))
            .unwrap_or("unknown");
        let mut entry=json!({"scope":"subrequest","surface":observed_surface,"operation":operation,
            "relationship_to_read":relation,"http_status":429,"network":evidence["network"]});
        if relation=="unknown"&&home_badge_count_issue(&entry) {
            entry["relationship_to_read"]="other_surface".into();
        }
        if !result.contains(&entry){result.push(entry);}
    };
    for issue in issues.iter().take(12){push(issue,surface,false);}
    push(legacy,surface,true);
    result
}

fn home_terminal(c: &Connection, day: &str, run: i64, version: i64, mut receipt: Value,
    reason: &str, now: DateTime<FixedOffset>, raw: &Value, request_issues:&[Value]) -> Result<Value> {
    let reason=stop_scope(reason,raw,now);
    let remote=matches!(reason,"login"|"challenge"|"forbidden"|"rate_limit");
    let network=growth_stop_network(raw,reason,now);
    if remote && account_guard(c,"x-follow")?.is_none() {
        crate::browser_work::record_observed_stop(c,crate::relationship::ACCOUNT,0,reason,"x-follow",
            "x_growth_home","Chrome 增长首页",&network)?;
        receipt["stop_id"]=account_guard(c,"x-follow")?.and_then(|g|g["stop"]["id"].as_i64()).into();
    }
    if !network.is_null(){receipt["stop_evidence"]=network;}
    if let Some(notice)=visible_stop_notice(raw){receipt["visible_stop_notice"]=json!(notice);}
    let issues=scoped_request_issues(request_issues,raw,"home",now);
    if !issues.is_empty(){receipt["request_issues"]=json!(issues);}
    let captured=matches!(reason,"root_limit"|"viewport_limit"|"feed_end"|"observation_window_elapsed")
        || (reason=="subrequest_limited"&&receipt["viewports"].as_u64().is_some_and(|n|n>0));
    let mut queued=0;
    let mut source_ids=Vec::new();
    if captured {
        for url in receipt["roots"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let (url,post)=source_url(url).context("首页原帖标识无效")?;
            if source_used(c,&post)?{continue;}
            queued+=c.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase) VALUES(?1,?2,?3,?4,?5,'工作台关注班','原班首页自动发现',?6,'authorized')",
                params![day,run,version,post,url,now.to_rfc3339()])?;
            source_ids.push(c.last_insert_rowid());
        }
    }
    if receipt["parameter_version"].is_i64() {
        receipt["source_ids"]=json!(source_ids);
        receipt["consumed_source_ids"]=json!([]);
    }
    let phase=if remote||reason=="account_stop" {"access_stop"}
        else if captured {"completed"}
        else {"stopped"};
    receipt["status"]=json!(phase);
    receipt["reason"]=json!(reason);
    receipt["end_scope"]=json!(home_end_scope(reason));
    receipt["queued_sources"]=json!(queued);
    receipt["finished_at"]=json!(now.to_rfc3339());
    if phase=="completed" || phase=="stopped"&&(stopped_home_can_continue(&receipt)||abandoned_home_can_continue(&receipt)) {
        // Batches claimed before this release retain the historical default.
        let settings:crate::task_parameters::Follow=receipt.get("parameters").cloned()
            .map(serde_json::from_value).transpose()?.unwrap_or_default();
        let min=settings.empty_discovery_min_seconds;
        let width=settings.empty_discovery_max_seconds-min+1;
        let seconds:i64=c.query_row("SELECT ?1 + ((random() % ?2) + ?2) % ?2",
            params![min,width],|r|r.get(0))?;
        receipt["empty_discovery_wait_seconds"]=json!(seconds);
        receipt["empty_discovery_parameter_version"]=json!(receipt["parameter_version"].as_i64().unwrap_or(0));
    }
    c.execute("UPDATE growth_chrome_home SET phase=?3,lease=NULL,receipt=?4 WHERE day=?1 AND task_run=?2",
        params![day,run,phase,receipt.to_string()])?;
    Ok(receipt)
}

fn active(c: &Connection, day: &str, run: i64) -> Result<()> {
    ensure!(
        round(c, day)?.map(|r| r.0) == Some(run),
        "当前业务日关注尚未启动，或该车道已关闭"
    );
    if let Some(stop) = guard(c)? {
        anyhow::bail!(
            "关注采样暂停：{}",
            stop["status"].as_str().unwrap_or("unavailable")
        );
    }
    Ok(())
}

fn require_previous_consumed(
    c: &Connection,
    app: &App,
    day: &str,
    now: DateTime<FixedOffset>,
    next_source: Option<i64>,
) -> Result<()> {
    let input = crate::relationship_parity::load_dispatch_capture(&app.reader.join(".scratch"));
    if let Some((sha, raw)) = input.record() {
        let v: Value = serde_json::from_str(raw).context("当前增长原件不可读，先核对再采样")?;
        let observed = DateTime::parse_from_rfc3339(
            v["observed_at"]
                .as_str()
                .context("当前增长原件缺观测时间")?,
        )?;
        if observed
            .with_timezone(now.offset())
            .date_naive()
            .to_string()
            == day
        {
            let consumed:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_rounds
                WHERE day=?1 AND kind='follow_candidate' AND json_extract(body,'$.growth_evidence.sha256')=?2)",
                params![day,sha],|r|r.get(0))?;
            ensure!(consumed, "前一份原件尚未由本日关注运行入账");
            ensure!(
                now >= observed + Duration::seconds(24),
                "还未到前批的接续时间"
            );
            let open:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue q
                JOIN relationship_follow_auto a ON a.task=q.task
                LEFT JOIN relationship_follow_rank p ON p.task=q.task
                WHERE q.day=?1 AND q.state IN ('queued','leased')
                AND NOT EXISTS(SELECT 1 FROM growth_chrome_home h
                    JOIN json_each(h.receipt,'$.source_ids') member
                    WHERE h.day=q.day AND h.task_run=p.home_run
                    AND json_extract(h.receipt,'$.batch')=p.home_batch AND member.value=?2))",
                params![day,next_source],|r|r.get(0))?;
            ensure!(!open, "前批关注尚未完成办理");
        }
    } else {
        ensure!(
            !app.reader
                .join(".scratch/workbench-growth-capture.json")
                .try_exists()?,
            "增长原件已存在但不可读，先保留原件核对"
        );
    }
    Ok(())
}

struct Job {
    run: i64,
    version: i64,
    url: String,
    phase: String,
    lease: Option<String>,
    thread: Option<String>,
}
fn get(c: &Connection, day: &str, id: i64) -> Result<Job> {
    c.query_row("SELECT task_run,policy_version,source_url,phase,lease,thread FROM growth_chrome_samples WHERE day=?1 AND id=?2",
        params![day,id],|r|Ok(Job{run:r.get(0)?,version:r.get(1)?,url:r.get(2)?,phase:r.get(3)?,lease:r.get(4)?,thread:r.get(5)?}))
        .optional()?.context("没有由原岗放行的本单采样")
}

const PROFILE_CHECK_TTL: std::time::Duration = std::time::Duration::from_secs(45 * 60);

fn profile_check_cache() -> std::sync::MutexGuard<'static, std::collections::HashMap<String, (i64, std::time::Instant)>> {
    use std::sync::{Mutex,OnceLock};
    static CACHE:OnceLock<Mutex<std::collections::HashMap<String,(i64,std::time::Instant)>>> = OnceLock::new();
    let mut cache=CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e|e.into_inner());
    cache.retain(|_,(_,checked)|checked.elapsed()<PROFILE_CHECK_TTL);
    cache
}

fn as_authors(
    c: &Connection,
    app: &App,
    topic: &str,
    replies: &[Value],
    version: i64,
    now: DateTime<FixedOffset>,
) -> Result<(Vec<String>, BTreeSet<String>)> {
    let policy = crate::growth_policy::at_version(c, version)?;
    let mut skip =
        crate::relationship_parity::legacy_skip(&app.reader.join(".scratch"), &Value::Null, now)?;
    let mut ids = c.prepare(
        "SELECT target FROM relationship_cases WHERE account=?1 AND intent='follow_candidate'",
    )?;
    for row in ids.query_map([crate::relationship::ACCOUNT], |r| r.get::<_, String>(0))? {
        skip.insert(row?);
    }
    skip.extend(profile_check_cache().keys().cloned());
    let mut seen = BTreeSet::new();
    let authors = replies
        .iter()
        .filter_map(|r| {
            let (url, _) = source_url(r["url"].as_str()?)?;
            let author = url.strip_prefix("https://x.com/")?.split_once('/')?.0;
            let body = r["text"].as_str()?;
            (policy.eligible_reply(topic, author, r["verified"] == true, body)
                && !skip.contains(author)
                && seen.insert(author.to_owned()))
            .then(|| author.to_owned())
        })
        .take(3)
        .collect();
    Ok((authors, skip))
}

fn thread_observation<'a>(job: &Job, thread: &'a Value) -> Result<(&'a str, Vec<Value>)> {
    ensure!(
        thread["account"] == crate::relationship::ACCOUNT
            && thread["sort"] == "latest_confirmed"
            && thread["url"] == job.url,
        "缺同账号、精确原帖或可见的最新排序证据"
    );
    let topic=thread["text"].as_str().filter(|s| !s.is_empty()&&s.chars().count()<=2000)
        .context("缺原帖正文")?;
    let raw=thread["replies"].as_array().context("缺当前可见回复")?;
    ensure!(raw.len()<=60,"来源回复超出原可见范围");
    let mut seen=BTreeSet::new();
    let replies=raw.iter().map(|row| -> Result<Value> {
        let (url,id)=source_url(row["url"].as_str().unwrap_or_default()).context("回复缺永久链接")?;
        ensure!(url!=job.url&&seen.insert(id),"回复重复或等于原帖");
        let text=row["text"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=2000)
            .context("缺回复文本")?;
        let verified=row["verified"].as_bool().context("缺认证观察结果")?;
        Ok(json!({"url":url,"text":text,"verified":verified}))
    }).collect::<Result<Vec<_>>>()?;
    Ok((topic,replies))
}

fn reply_scan(thread:&Value,replies:usize)->Result<Option<Value>>{
    let Some(scan)=thread.get("reply_scan") else {return Ok(None)};
    let screens=scan["viewports"].as_u64().filter(|n|(1..=11).contains(n))
        .context("缺实际回复屏数")?;
    let empty=scan["empty_viewports"].as_u64().filter(|n|*n<=screens&&*n<=4)
        .context("连续空屏数不合范围")?;
    let reason=scan["reason"].as_str().context("缺回复采样结束理由")?;
    ensure!(match reason {
        "authors_ready"=>replies>=3,
        "reply_limit"=>replies==60,
        "consecutive_no_new"=>empty==4,
        "viewport_limit"=>screens==11,
        "scroll_no_movement"=>{
            let scroll=&thread["reply_diagnostic"]["last_scroll"];
            scroll["from"].as_f64().zip(scroll["to"].as_f64())
                .is_some_and(|(from,to)|(to-from).abs()<1.0)
        },
        _=>false,
    },"回复采样结束理由与本次观察不符");
    Ok(Some(json!({"viewports":screens,"empty_viewports":empty,"reason":reason})))
}

fn reply_diagnostic(raw:&Value)->Value{
    let Some(screens)=raw["viewports"].as_array().filter(|v|v.len()<=11)
        else {return Value::Null;};
    let read_count=|v:&Value|v.as_u64().filter(|n|*n<=u32::MAX as u64);
    let offset=|v:&Value|v.as_f64().filter(|n|n.is_finite()&&n.abs()<=100_000_000.0);
    let visibility=|v:&Value|v.as_str().filter(|s|matches!(*s,"visible"|"hidden")).map(str::to_owned);
    let waiting=&raw["first_screen_wait"];
    let wait_observation=|screen:&Value|{
        let state=screen["state"].as_str().filter(|s|matches!(*s,"loading"|"not_mounted"|"ready"|"error"))?;
        Some(json!({"state":state,"root_reply_count":read_count(&screen["root_reply_count"]),
            "root_reply_label":screen["root_reply_label"].as_str().filter(|s|s.chars().count()<=100),
            "mounted":read_count(&screen["mounted"]),"scoped_mounted":read_count(&screen["scoped_mounted"]),
            "parsed":read_count(&screen["parsed"]),"scroll_y":offset(&screen["scroll_y"]),
            "document_visibility":visibility(&screen["document_visibility"]),
            "reply_region_busy":screen["reply_region_busy"].as_bool(),
            "reply_region_error":screen["reply_region_error"].as_bool()}))
    };
    let first_screen_wait=wait_observation(&waiting["first"]).zip(wait_observation(&waiting["last"]))
        .zip(waiting["elapsed_ms"].as_u64().filter(|n|*n<=90_000))
        .map(|((first,last),elapsed_ms)|json!({"first":first,"last":last,"elapsed_ms":elapsed_ms}));
    let sort=&raw["sort"];
    let sort_control=|view:&Value|{
        let counters=["root_controls","scoped_controls","outside_root_controls","unsupported_root_controls",
            "unsupported_column_controls","native_triggers","generic_triggers","menus","linked_menus",
            "choices","direct_choices","selected_latest_choices","active_sort_controls"];
        let mut clean=Map::new();
        for k in counters {
            clean.insert(k.to_owned(),json!(read_count(&view[k])?));
        }
        for k in ["trigger_expanded","recency_requested"] {
            clean.insert(k.to_owned(),json!(view[k].as_bool()));
        }
        clean.insert("surface_visibility".to_owned(),json!(visibility(&view["surface_visibility"])));
        Some(Value::Object(clean))
    };
    let sort=sort_control(&sort["first"]).zip(sort_control(&sort["last"])).map(|(first,last)| {
        let attempts=sort["attempts"].as_array().into_iter().flatten().take(6).filter_map(|a| {
            let step=a["step"].as_str().filter(|s|matches!(*s,"open"|"latest"))?;
            let result=a["result"].as_str().filter(|s|matches!(*s,
                "sort_menu_requested"|"latest_requested"|"loading"|"latest_sort_unconfirmed"|
                "sort_action_unconfirmed"|"thread"|"thread_unconfirmed"|"wrong_page"|
                "page_unconfirmed"|"browser_tab_error"|"account_mismatch"|"account_unconfirmed"|
                "subrequest_limited"|"login"|"challenge"|"forbidden"|"rate_limit"))?;
            Some(json!({"step":step,"result":result,"same_document":a["same_document"].as_bool()}))
        }).collect::<Vec<_>>();
        json!({"first":first,"last":last,"attempts":attempts})
    });
    if screens.is_empty()&&first_screen_wait.is_none()&&sort.is_none(){return Value::Null;}
    let viewports=screens.iter().map(|screen|{
        let r=&screen["rejected"];
        json!({"root_reply_count":read_count(&screen["root_reply_count"]),
            "root_reply_label":screen["root_reply_label"].as_str().filter(|s|s.chars().count()<=100),
            "scroll_y":offset(&screen["scroll_y"]),
            "scrollable_ancestor":screen["scrollable_ancestor"].as_bool(),
            "document_visibility":visibility(&screen["document_visibility"]),
            "reply_region_busy":screen["reply_region_busy"].as_bool(),
            "reply_region_error":screen["reply_region_error"].as_bool(),
            "mounted":read_count(&screen["mounted"]),"rendered":read_count(&screen["rendered"]),
            "scoped_mounted":read_count(&screen["scoped_mounted"]),
            "scoped_rendered_in_view":read_count(&screen["scoped_rendered_in_view"]),
            "parsed":read_count(&screen["parsed"]),
            "rejected":{"author_header":read_count(&r["author_header"]),"permalink":read_count(&r["permalink"]),
            "author_identity":read_count(&r["author_identity"]),"reply_text":read_count(&r["reply_text"]),
            "excluded_context":read_count(&r["excluded_context"])}})
    }).collect::<Vec<_>>();
    let displayed=viewports.iter().filter_map(|v|v["root_reply_count"].as_u64()).max()
        .or_else(||first_screen_wait.as_ref().and_then(|w|w["last"]["root_reply_count"].as_u64()));
    let end=raw["end_reason"].as_str().filter(|r|
        matches!(*r,"reply_limit"|"authors_ready"|"consecutive_no_new"|"viewport_limit"|"scroll_no_movement"
            |"reply_region_error"|"reply_first_screen_timeout"));
    let scroll=&raw["last_scroll"];
    let motion=offset(&scroll["from"]).zip(offset(&scroll["to"]))
        .map(|(from,to)|json!({"from":from,"to":to,"moved":(to-from).abs()>=1.0}));
    let mut diagnostic=json!({"root_reply_count":displayed,"viewports":viewports,"end_reason":end,"last_scroll":motion});
    if let Some(wait)=first_screen_wait{diagnostic["first_screen_wait"]=wait;}
    if let Some(sort)=sort{diagnostic["sort"]=sort;}
    diagnostic
}

fn explicit_zero_replies(diagnostic:&Value,scan:Option<&Value>)->bool {
    let Some(viewports)=diagnostic["viewports"].as_array() else {return false;};
    diagnostic["root_reply_count"]==0
        && scan.and_then(|s|s["viewports"].as_u64())==Some(viewports.len() as u64)
        && viewports.iter().all(|screen|{
            screen["parsed"]==0 && screen["reply_region_busy"]!=true && screen["reply_region_error"]!=true
            && ["author_header","permalink","author_identity","reply_text"]
                .into_iter().all(|key|screen["rejected"][key]==0)
        })
}

fn checked_profiles(
    c: &Connection,
    thread: &Value,
    version: i64,
    profiles: Map<String, Value>,
    now: DateTime<FixedOffset>,
) -> Result<Map<String, Value>> {
    let authors = thread["authors"].as_array().context("缺本单作者样本清单")?;
    ensure!(
        profiles.len() <= authors.len()
            && profiles
                .keys()
                .all(|author| authors.iter().any(|v| v.as_str() == Some(author))),
        "资料样本有原帖以外的对象"
    );
    let policy = crate::growth_policy::at_version(c, version)?;
    let mut checked = Map::new();
    for (author, profile) in profiles {
        let state = profile["state"].as_str().context("资料样本缺状态")?;
        if !matches!(state, "verified_follow_control" | "activity_incomplete") {
            ensure!(
                matches!(
                    state,
                    "already_followed"
                        | "profile_unconfirmed"
                        | "uid_unconfirmed"
                        | "loading"
                        | "wrong_page"
                        | "page_unconfirmed"
                        | "account_unconfirmed"
                        | "response_incomplete"
                        | "original_tab_unconfirmed"
                        | "browser_tab_error"
                ),
                "资料样本状态不明确"
            );
            checked.insert(author, json!({"state":state}));
            continue;
        }
        let uid = profile["uid"]
            .as_str()
            .filter(|uid| {
                (1..=24).contains(&uid.len())
                    && !uid.starts_with('0')
                    && uid.bytes().all(|c| c.is_ascii_digit())
            })
            .context("资料样本缺可核 UID")?;
        ensure!(profile["already_followed"] == false, "资料页关系状态未核清");
        let rows = profile["rows"].as_array().context("资料页缺活动样本")?;
        ensure!(rows.len() <= 60, "资料页活动样本超出原可见范围");
        let mut seen = BTreeSet::new();
        let rows=rows.iter().filter_map(|row|{
            let id=row["id"].as_str()?;
            let at=DateTime::parse_from_rfc3339(row["timestamp"].as_str()?).ok()?;
            if at>now || !(15..=20).contains(&id.len())||!id.bytes().all(|n|n.is_ascii_digit())||!seen.insert(id) {return None;}
            let reply=row["reply"].as_bool()?;
            let repost=row["repost"].as_bool().unwrap_or(false);
            let peer=row["peer"].as_str().filter(|peer|(1..=15).contains(&peer.len())&&
                peer.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')&&!repost);
            Some(json!({"id":id,"timestamp":at,"reply":reply&&peer.is_some(),"peer":peer,"repost":repost}))
        }).take(policy.sample_limit).collect::<Vec<_>>();
        let activity_end = profile["activity_end"].as_str().filter(|v| {
            matches!(*v, "sample_limit" | "no_new_posts" | "scroll_limit" | "deadline"
                | "document_changed" | "interrupted" | "scroll_unconfirmed" | "subrequest_limited")
        });
        checked.insert(
            author,
            json!({"state":state,"uid":uid,"already_followed":false,"rows":rows,"activity_end":activity_end}),
        );
    }
    Ok(checked)
}

fn profile_report(thread: &Value, checked: &Map<String, Value>, min_samples: usize) -> Value {
    let authors = thread["authors"].as_array().map(Vec::as_slice).unwrap_or_default();
    let gaps: Vec<_> = authors.iter().filter_map(|a| {
        let author = a.as_str()?;
        let row = checked.get(author);
        let state = row.and_then(|r| r["state"].as_str()).unwrap_or("not_read");
        let samples = row.and_then(|r| r["rows"].as_array()).map_or(0, Vec::len);
        let state = match state {
            "verified_follow_control" if samples < min_samples => "sample_insufficient",
            "verified_follow_control" | "already_followed" => return None,
            state => state,
        };
        Some(json!({"author":author,"state":state,"samples":samples,
            "reason":row.and_then(|r|r["activity_end"].as_str())}))
    }).collect();
    let count = checked.values().filter(|row| matches!(
        row["state"].as_str(),Some("verified_follow_control" | "already_followed"))).count();
    json!({"planned":authors.len(),"read":count,"gaps":gaps})
}

fn recorded_profiles(thread: &Value) -> Map<String, Value> {
    thread["recorded_profiles"].as_object().cloned().unwrap_or_default()
}

fn merge_profiles(recorded: &mut Map<String, Value>, incoming: Map<String, Value>) {
    for (author, value) in incoming {
        recorded.entry(author).or_insert(value);
    }
}

fn apply_inner(app: &App, day: &str, actor: &str, input: Input) -> Result<Value> {
    ensure!(
        app.daily && actor == "采集",
        "仅日常工作台原采集岗可操作增长素材"
    );
    let mut c = crate::connection(&app.db)?;
    if matches!(input, Input::Status) {
        return read(&c, day);
    }
    let now = local_now();
    ensure!(
        day == now.date_naive().to_string()
            || matches!(&input, Input::Check { .. } | Input::Stop { .. }
                | Input::HomeCheck { .. } | Input::HomeFinish { .. }),
        "只能为当前北京时间业务日采样"
    );
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut profile_checks:Vec<(i64,Vec<String>)>=Vec::new();
    let value = match input {
        Input::Status => unreachable!(),
        Input::Next { home_refill } => {
            if let Some(stop)=guard(&tx)? {
                return Ok(json!({"status":"growth_dispatch","business_day":day,"home":null,"job":null,"stop":stop}));
            }
            let round = round(&tx,day)?;
            let home = round.map(|(run,_)| run)
                .map(|run| home_row(&tx,day,run)).transpose()?.flatten();
            if let Some(((run,_),record))=round.zip(home.as_ref()).filter(|(_,r)|r.0=="observing") {
                let batch=home_batch(&record.4);
                let offer=(batch==1||home_refill).then(||json!({"run":run,"batch":batch}));
                return Ok(json!({"status":"growth_dispatch","business_day":day,"home":offer,"request_pacing":request_pacing(&tx)?}));
            }
            let pending: Option<(i64, String, i64)> = tx.query_row(
                "SELECT id,phase,task_run FROM growth_chrome_samples WHERE day=?1
                 AND phase IN ('authorized','thread_pending','profiles_pending')
                 ORDER BY phase='authorized',id LIMIT 1",
                [day], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
            ).optional()?;
            let job = match pending {
                Some((id, phase, run))
                    if phase != "authorized" ||
                        (round.map(|row| row.0) == Some(run) && guard(&tx)?.is_none()
                            && require_previous_consumed(&tx,app,day,now,Some(id)).is_ok()) =>
                    Some(json!({"id":id,"phase":phase})),
                _ => None,
            };
            let offer_home=if let Some((run,_))=round.filter(|_|job.is_none()) {
                next_home_batch(&tx,app,day,run,home.as_ref(),home_refill,now)?
                    .map(|batch|json!({"run":run,"batch":batch}))
            } else { None };
            json!({"status":"growth_dispatch","business_day":day,"job":job,"home":offer_home,"request_pacing":request_pacing(&tx)?})
        }
        Input::HomeClaim { run, batch } => {
            let prior=home_row(&tx,day,run)?;
            let requested=batch.unwrap_or(1);
            let existing=prior.as_ref().filter(|r|home_batch(&r.4)==requested);
            if let Some((phase,_,version,at,receipt))=existing {
                if phase=="observing" && now-DateTime::parse_from_rfc3339(at)?>=Duration::minutes(2) {
                    home_terminal(&tx,day,run,*version,receipt.clone(),"original_tab_unconfirmed",now,&Value::Null,&[])?
                } else { json!({"status":phase,"dispatch":"already_claimed"}) }
            } else {
                ensure!(next_home_batch(&tx,app,day,run,prior.as_ref(),batch.is_some(),now)?==Some(requested),
                    "还不能领取该首页批次；原批次或原班条件已变");
                let version=crate::growth_policy::active(&tx)?.0;
                let (parameter_version,parameters)=crate::task_parameters::follow(&tx)?;
                let in_flight: bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM growth_chrome_samples
                    WHERE day=?1 AND phase IN ('thread_pending','profiles_pending'))",[day],|r|r.get(0))?;
                ensure!(!in_flight,"原班已有在办原帖");
                let mut recovered_stop=None;
                let mut recovered_abandoned=None;
                if let Some((phase,lease,_,_,receipt))=prior {
                    if phase=="stopped"&&lease.is_none()&&abandoned_home_can_continue(&receipt) {
                        recovered_abandoned=Some(home_batch(&receipt));
                    }
                    if phase=="access_stop" { recovered_stop=cleared_home_stop(&tx,day,run,&receipt)?; }
                    tx.execute("INSERT INTO growth_chrome_home_history VALUES(?1,?2,?3,?4)",
                        params![day,run,home_batch(&receipt),receipt.to_string()])?;
                }
                let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0))?;
                let mut receipt=json!({"status":"observing","business_day":day,"parent_run":run,"policy_version":version,
                    "batch":requested,"source":HOME_URL,"started_at":now.to_rfc3339(),"viewports":0,"seen":[],"roots":[],
                    "platform_actions":0,"resumed_after_stop":recovered_stop,
                    "parameter_version":parameter_version,"parameters":parameters});
                if let Some(old)=recovered_abandoned{receipt["recovered_abandoned_batch"]=json!(old);}
                tx.execute("INSERT INTO growth_chrome_home VALUES(?1,?2,?3,'observing',?4,?5,?6)
                    ON CONFLICT(day,task_run) DO UPDATE SET policy_version=excluded.policy_version,phase=excluded.phase,
                    lease=excluded.lease,started_at=excluded.started_at,receipt=excluded.receipt",
                    params![day,run,version,lease,now.to_rfc3339(),receipt.to_string()])?;
                json!({"status":"home_claimed","lease":lease,"run":run,"batch":requested,"account":crate::relationship::ACCOUNT,"source_url":HOME_URL})
            }
        }
        Input::HomeCheck { run, lease, batch } => {
            let (phase,saved,_,_,receipt)=home_row(&tx,day,run)?.context("没有原班首页观察")?;
            let requested=batch.unwrap_or(1);
            if requested!=home_batch(&receipt){
                let receipt=archived_home(&tx,day,run,requested)?;
                return Ok(json!({"status":receipt["status"],"dispatch":"terminal","receipt":receipt}));
            }
            if phase=="observing" {
                ensure!(saved.as_deref()==Some(&lease),"不是本班首页领取");
                json!({"status":phase,"dispatch":home_check(&tx,app,day,run,now)?,"receipt":receipt})
            } else { json!({"status":phase,"dispatch":"terminal","receipt":receipt}) }
        }
        Input::HomeScan { run, lease, viewport, roots } => {
            let (phase,saved,version,_,mut receipt)=home_row(&tx,day,run)?.context("没有原班首页观察")?;
            ensure!(phase=="observing"&&saved.as_deref()==Some(&lease),"不是本班首页领取");
            ensure!(home_check(&tx,app,day,run,now)?.is_none(),"本班首页观察已暂停");
            let read=receipt["viewports"].as_u64().unwrap_or(0);
            if viewport>read {
                ensure!(viewport==read+1&&viewport<=HOME_VIEWPORT_LIMIT&&roots.len()<=60,"超出原班可见首页观察范围");
                let policy=crate::growth_policy::at_version(&tx,version)?;
                let mut seen=receipt["seen"].as_array().cloned().unwrap_or_default();
                let mut accepted=receipt["roots"].as_array().cloned().unwrap_or_default();
                for root in roots {
                    let Some((url,post))=source_url(&root.url) else { continue };
                    let id=json!(post);
                    if seen.contains(&id){continue;}
                    seen.push(id);
                    let body=root.text.trim();
                    if accepted.len()<HOME_ROOT_LIMIT && !url.starts_with("https://x.com/ymtuanlive/")
                        && !body.is_empty() && body.chars().count()<=2000
                        && policy.matches_topic(body) && !source_used(&tx,&post)? {
                        accepted.push(json!(url));
                    }
                }
                receipt["viewports"]=json!(viewport);
                receipt["seen"]=json!(seen);
                receipt["roots"]=json!(accepted);
                tx.execute("UPDATE growth_chrome_home SET receipt=?3 WHERE day=?1 AND task_run=?2",
                    params![day,run,receipt.to_string()])?;
            }
            json!({"status":"observing","viewports":receipt["viewports"],"matching_sources":receipt["roots"].as_array().map_or(0,Vec::len)})
        }
        Input::HomeFinish { run, lease, reason, batch, stop_evidence, request_issues, opening, pacing } => {
            let (phase,saved,version,_,mut receipt)=home_row(&tx,day,run)?.context("没有原班首页观察")?;
            let requested=batch.unwrap_or(1);
            if requested!=home_batch(&receipt){return archived_home(&tx,day,run,requested);}
            if phase!="observing" { return Ok(receipt); }
            ensure!(saved.as_deref()==Some(&lease),"不是本班首页领取");
            ensure!(home_end_scope(&reason).is_some(),"首页观察结束原因无效");
            receipt["request_pacing"]=pacing;
            let opening=home_opening(&opening);
            if !opening.is_empty(){receipt["opening"]=json!(opening);}
            let blocked=home_check(&tx,app,day,run,now)?;
            let reason=if matches!(reason.as_str(),"login"|"challenge"|"forbidden"|"rate_limit"){reason}
                else {blocked.unwrap_or(reason)};
            home_terminal(&tx,day,run,version,receipt,&reason,now,&stop_evidence,&request_issues)?
        }

        Input::Authorize {
            source_url: url,
            approval_reference,
        } => {
            let (url, post) =
                source_url(&url).context("请选择获准的 X 原帖永久链接，不要附查询参数")?;
            let note = approval_reference.trim();
            ensure!(
                !note.is_empty() && note.chars().count() <= 200,
                "请记明这条原帖的来源或放行依据"
            );
            let (run, version) =
                round(&tx, day)?.context("当前业务日关注尚未启动，或该车道已关闭")?;
            active(&tx, day, run)?;
            ensure!(!source_used(&tx,&post)?, "同一原帖已有采样或已领取，不再重开");
            let (parameter_version,_)=crate::task_parameters::follow(&tx)?;
            tx.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase,receipt) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'authorized',?9)",
                params![day,run,version,post,url,actor,note,now.to_rfc3339(),
                    json!({"parameter_version":parameter_version}).to_string()])?;
            json!({"status":"authorized","id":tx.last_insert_rowid(),"source_url":url,"run":run})
        }
        Input::Close { id } => {
            let job = get(&tx, day, id)?;
            ensure!(
                matches!(
                    job.phase.as_str(),
                    "authorized" | "thread_pending" | "profiles_pending"
                ),
                "本单已经结束"
            );
            let reason = if job.phase == "authorized" {
                "closed_before_browser_claim"
            } else {
                "closed_without_complete_observation"
            };
            let receipt = json!({"status":"stopped","reason":reason,"actor":actor,"parent_run":job.run,
                "thread":job.url,"finished_at":now.to_rfc3339(),"platform_actions":0});
            tx.execute("UPDATE growth_chrome_samples SET phase='stopped',receipt=?2,lease=NULL WHERE id=?1",
                params![id,receipt.to_string()])?;
            receipt
        }
        Input::Claim { id } => {
            let job = get(&tx, day, id)?;
            if job.phase != "authorized" {
                return Ok(json!({"status":"observation_already_claimed","phase":job.phase}));
            }
            active(&tx, day, job.run)?;
            require_previous_consumed(&tx, app, day, now,Some(id))?;
            let in_flight: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM growth_chrome_samples
                 WHERE day=?1 AND phase IN ('thread_pending','profiles_pending'))",
                [day], |r| r.get(0),
            )?;
            ensure!(!in_flight, "本班已有在办的采样");
            let lease: String =
                tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))?;
            let (_, post) = source_url(&job.url).context("原帖链接不可用")?;
            tx.execute(
                "INSERT INTO growth_browser_threads VALUES(?1,?2,?3,?4)",
                params![post, day, format!("chrome-{id}"), job.url],
            )?;
            tx.execute("UPDATE growth_chrome_samples SET phase='thread_pending',lease=?2,claimed_at=?3 WHERE id=?1",
                params![id,lease,now.to_rfc3339()])?;
            json!({"status":"thread_pending","id":id,"lease":lease,"source_url":job.url,
                "account":crate::relationship::ACCOUNT})
        }
        Input::Check { id, lease } => {
            let job = get(&tx, day, id)?;
            if matches!(job.phase.as_str(), "captured" | "stopped" | "access_stop") {
                return Ok(json!({"status":job.phase,"dispatch":"terminal"}));
            }
            ensure!(
                job.lease.as_deref() == Some(&lease)
                    && matches!(job.phase.as_str(), "thread_pending" | "profiles_pending"),
                "此采样没有可续读的同一领取凭证"
            );
            if day != now.date_naive().to_string()
                || round(&tx, day)?.map(|row| row.0) != Some(job.run) {
                return Ok(json!({"status":job.phase,"dispatch":"round_closed"}));
            }
            if let Some(stop) = guard(&tx)? {
                return Ok(json!({"status":job.phase,"dispatch":stop["status"],"stop":stop["stop"]}));
            }
            let thread = job
                .thread
                .as_deref()
                .map(serde_json::from_str::<Value>)
                .transpose()?.unwrap_or(Value::Null);
            let sample_limit = crate::growth_policy::at_version(&tx, job.version)?.sample_limit;
            json!({"status":job.phase,"authors":thread["authors"],"sample_limit":sample_limit,
                "recorded_profiles":recorded_profiles(&thread)})
        }
        Input::ResumeThread { id, existing_source_url } => {
            let job = get(&tx, day, id)?;
            ensure!(matches!(job.phase.as_str(), "thread_pending" | "profiles_pending") && job.lease.is_some(),
                "仅能续读已领取且未结束的采样单");
            active(&tx, day, job.run)?;
            let authors = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?
                .map(|thread| thread["authors"].clone());
            let mut result = json!({"status":job.phase,"id":id,"source_url":job.url,
                "authors":authors,"account":crate::relationship::ACCOUNT});
            if let Some(url) = existing_source_url {
                ensure!(url == job.url, "现有标签不是本单登记的原帖");
                let lease: String =
                    tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))?;
                tx.execute("UPDATE growth_chrome_samples SET lease=?2 WHERE id=?1", params![id, lease])?;
                result["lease"] = json!(lease);
            }
            result
        }
        Input::OriginalBindingMissing { id } => {
            let job = get(&tx, day, id)?;
            if !matches!(job.phase.as_str(), "thread_pending" | "profiles_pending") {
                return Ok(json!({"status":job.phase}));
            }
            let claimed: String = tx.query_row(
                "SELECT claimed_at FROM growth_chrome_samples WHERE id=?1", [id], |r| r.get(0),
            )?;
            if now - DateTime::parse_from_rfc3339(&claimed)? < Duration::minutes(2) {
                return Ok(json!({"status":job.phase,"reason":"original_tab_unconfirmed"}));
            }
            let thread = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?.unwrap_or(Value::Null);
            let partial = recorded_profiles(&thread);
            let report = profile_report(&thread, &partial,
                crate::growth_policy::at_version(&tx, job.version)?.min_samples);
            let receipt = json!({"status":"stopped","reason":"original_tab_unconfirmed","parent_run":job.run,
                "thread":job.url,"profile_report":report,"partial_profiles":partial,
                "finished_at":now.to_rfc3339(),"platform_actions":0});
            tx.execute("UPDATE growth_chrome_samples SET phase='stopped',receipt=?2,lease=NULL WHERE id=?1",
                params![id,receipt.to_string()])?;
            receipt
        }
        Input::ThreadPreview { id, lease, thread } => {
            let job=get(&tx,day,id)?;
            ensure!(job.lease.as_deref()==Some(&lease)&&job.phase=="thread_pending","原帖采样阶段已变化");
            active(&tx,day,job.run)?;
            let (topic,replies)=thread_observation(&job,&thread)?;
            let policy=crate::growth_policy::at_version(&tx,job.version)?;
            ensure!(policy.matches_topic(topic),"原帖正文未通过本班 AI 话题规则");
            let (authors,_)=as_authors(&tx,app,topic,&replies,job.version,now)?;
            json!({"status":"thread_pending","authors_ready":authors.len()==3})
        }
        Input::Thread { id, lease, thread } => {
            let job = get(&tx, day, id)?;
            ensure!(
                job.lease.as_deref() == Some(&lease) && job.phase == "thread_pending",
                "原帖采样阶段已变化"
            );
            active(&tx, day, job.run)?;
            let (topic,replies)=thread_observation(&job,&thread)?;
            let policy = crate::growth_policy::at_version(&tx, job.version)?;
            ensure!(policy.matches_topic(topic), "原帖正文未通过本班 AI 话题规则");
            let scan=reply_scan(&thread,replies.len())?;
            let diagnostic=reply_diagnostic(&thread["reply_diagnostic"]);
            if replies.is_empty()&&!explicit_zero_replies(&diagnostic,scan.as_ref()){
                let receipt=json!({"status":"stopped","reason":"replies_unconfirmed","thread":job.url,
                    "parent_run":job.run,"reply_scan":scan,"reply_diagnostic":diagnostic,
                    "reply_coverage":"unconfirmed","finished_at":now.to_rfc3339(),"platform_actions":0});
                tx.execute("UPDATE growth_chrome_samples SET phase='stopped',receipt=?2,lease=NULL WHERE id=?1",
                    params![id,receipt.to_string()])?;
                tx.commit()?;
                return Ok(receipt);
            }
            let (authors, skip) = as_authors(&tx, app, topic, &replies, job.version, now)?;
            let mut saved = json!({"url":job.url,"text":topic,"sort":"latest_confirmed","replies":replies,
                "unverified_reply_context":thread["context_unconfirmed"].as_u64().unwrap_or(0),
                "reply_diagnostic":diagnostic,"reply_coverage":if replies.is_empty(){"explicit_zero"}else{"sampled"},
                "authors":authors,"exclusions":skip,"observed_at":now.to_rfc3339()});
            if let Some(scan)=scan {saved["reply_scan"]=scan;}
            tx.execute(
                "UPDATE growth_chrome_samples SET phase='profiles_pending',thread=?2 WHERE id=?1",
                params![id, saved.to_string()],
            )?;
            json!({"status":"profiles_pending","authors":authors,"sample_limit":policy.sample_limit})
        }
        Input::ProfileProgress { id, lease, profiles } => {
            let job = get(&tx, day, id)?;
            ensure!(job.lease.as_deref() == Some(&lease) && job.phase == "profiles_pending",
                "原采样已结束或不是采样资料阶段");
            let mut thread: Value =
                serde_json::from_str(job.thread.as_deref().context("缺本单已核原帖")?)?;
            let mut recorded = recorded_profiles(&thread);
            let incoming=checked_profiles(&tx,&thread,job.version,profiles,now)?;
            profile_checks.push((id,incoming.keys().cloned().collect()));
            merge_profiles(&mut recorded,incoming);
            thread["recorded_profiles"] = json!(recorded);
            tx.execute("UPDATE growth_chrome_samples SET thread=?2 WHERE id=?1",params![id,thread.to_string()])?;
            json!({"status":"profiles_pending","recorded_profiles":recorded})
        }
        Input::Complete {
            id,
            lease,
            profiles,
            pacing, request_issues,
        } => {
            let job = get(&tx, day, id)?;
            ensure!(
                job.lease.as_deref() == Some(&lease) && job.phase == "profiles_pending",
                "原采样已结束或不是采样资料阶段"
            );
            active(&tx, day, job.run)?;
            require_previous_consumed(&tx, app, day, now,Some(id))?;
            let thread: Value =
                serde_json::from_str(job.thread.as_deref().context("缺本单已核原帖")?)?;
            let mut checked = recorded_profiles(&thread);
            let incoming=checked_profiles(&tx,&thread,job.version,profiles,now)?;
            profile_checks.push((id,incoming.keys().cloned().collect()));
            merge_profiles(&mut checked,incoming);
            let report = profile_report(&thread, &checked,
                crate::growth_policy::at_version(&tx, job.version)?.min_samples);
            let captured = json!({"schema":"yangmao.growth.visible.v1","account":crate::relationship::ACCOUNT,
                "observed_at":now.to_rfc3339(),"thread":{"url":job.url,"text":thread["text"],"sort":"latest_confirmed"},
                "replies":thread["replies"],"profiles":checked,"batch_skip":{"queue_items":thread["exclusions"]},
                "coverage":"bounded_visible_batch","follow_mode":"automatic_uid_policy"});
            let sha = persist(&tx, &app.reader, &captured)?;
            let mut receipt = json!({"status":"captured","source":"workbench_chrome","parent_run":job.run,
                "policy_version":job.version,"thread":job.url,"sha256":sha,"finished_at":now.to_rfc3339(),
                "reply_count":thread["replies"].as_array().map_or(0,Vec::len),
                "unverified_reply_context":thread["unverified_reply_context"],
                "request_pacing":pacing, "profile_count":report["read"],"profile_report":report,"business_day":day,"platform_actions":0,
                "follow_mode":"automatic_uid_policy","reply_scan":thread["reply_scan"],
                "reply_diagnostic":thread["reply_diagnostic"],"reply_coverage":thread["reply_coverage"]});
            let source_parameter:Option<i64>=tx.query_row("SELECT json_extract(receipt,'$.parameter_version')
                FROM growth_chrome_samples WHERE id=?1",[id],|r|r.get(0))?;
            if let Some(version)=source_parameter {
                receipt["parameter_version"]=json!(version);
            }
            if let Some((_,_,_,_,home))=home_row(&tx,day,job.run)? {
                // The same home record remains current until its original sources finish.
                if home["source_ids"].as_array().is_some_and(|ids| ids.iter().any(|x|x.as_i64()==Some(id))) {
                    receipt["parameter_version"]=home["parameter_version"].clone();
                    receipt["home_batch"]=home["batch"].clone();
                    receipt["source_sample"]=json!(id);
                }
            }
            let issues=scoped_request_issues(&request_issues,&Value::Null,"profile",now);
            if !issues.is_empty(){receipt["request_issues"]=json!(issues);}
            tx.execute("UPDATE growth_chrome_samples SET phase='captured',receipt=?2,lease=NULL WHERE id=?1",params![id,receipt.to_string()])?;
            tx.execute(
                "INSERT INTO growth_browser_batches VALUES(?1,?2,?3,?4,?4,?5)",
                params![
                    day,
                    format!("chrome-{id}"),
                    job.run,
                    now.to_rfc3339(),
                    receipt.to_string()
                ],
            )?;
            receipt
        }
        Input::Stop { id, lease, reason, profiles, pacing, stop_evidence, reply_diagnostic: raw_diagnostic,request_issues } => {
            let job = get(&tx, day, id)?;
            ensure!(
                job.lease.as_deref() == Some(&lease)
                    && matches!(job.phase.as_str(), "thread_pending" | "profiles_pending"),
                "没有可结束的同一采样"
            );
            let reason=stop_scope(&reason,&stop_evidence,now);
            let remote = matches!(
                reason,
                "login" | "challenge" | "forbidden" | "rate_limit"
            );
            ensure!(
                remote
                    || matches!(
                        reason,
                        "wrong_page" | "wrong_account" | "topic_unconfirmed" | "operator_cancelled"
                            | "latest_sort_unconfirmed" | "thread_not_ready" | "browser_tab_error"
                            | "account_unconfirmed" | "page_unconfirmed" | "thread_unconfirmed"
                            | "loading" | "replies_unconfirmed" | "subrequest_limited" | "rate_limit_unconfirmed"
                            | "original_tab_unconfirmed" | "round_closed" | "existing_access_stop"
                    ),
                "不识别的结束原因"
            );
            let network=growth_stop_network(&stop_evidence,reason,now);
            if remote && account_guard(&tx, "x-follow")?.is_none() {
                let category=match stop_evidence["surface"].as_str(){
                    Some("profile")=>"x_growth_profile",Some("thread")=>"x_growth_thread",
                    _ if job.phase=="profiles_pending"=>"x_growth_profile",
                    _=>"x_growth_thread",
                };
                crate::browser_work::record_observed_stop(
                    &tx,
                    crate::relationship::ACCOUNT,
                    0,
                    reason,
                    "x-follow",
                    category,
                    "Chrome 增长采样",
                    &network,
                )?;
            }
            let phase = if remote || reason == "existing_access_stop" { "access_stop" } else { "stopped" };
            let thread = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?;
            let (partial, report) = if let Some(thread) = thread {
                let mut checked = recorded_profiles(&thread);
                let incoming=checked_profiles(&tx,&thread,job.version,profiles,now)?;
                profile_checks.push((id,incoming.keys().cloned().collect()));
                merge_profiles(&mut checked,incoming);
                let report = profile_report(&thread, &checked,
                    crate::growth_policy::at_version(&tx, job.version)?.min_samples);
                (json!(checked), report)
            } else {
                ensure!(profiles.is_empty(), "原帖未核，不能交回资料样本");
                (Value::Null, Value::Null)
            };
            let mut receipt = json!({"status":phase,"reason":reason,"parent_run":job.run,"thread":job.url,
                "request_pacing":pacing, "profile_report":report,"partial_profiles":partial,
                "reply_diagnostic":reply_diagnostic(&raw_diagnostic),"stop_evidence":network,
                "reply_coverage":if reason=="replies_unconfirmed"{Some("unconfirmed")}else{None},
                "finished_at":now.to_rfc3339(),"platform_actions":0});
            let surface=if job.phase=="profiles_pending" {"profile"}else{"thread"};
            let issues=scoped_request_issues(&request_issues,&stop_evidence,surface,now);
            if !issues.is_empty(){receipt["request_issues"]=json!(issues);}
            if let Some(notice)=visible_stop_notice(&stop_evidence){receipt["visible_stop_notice"]=json!(notice);}
            tx.execute(
                "UPDATE growth_chrome_samples SET phase=?2,receipt=?3,lease=NULL WHERE id=?1",
                params![id, phase, receipt.to_string()],
            )?;
            receipt
        }
    };
    if profile_checks.is_empty(){
        tx.commit()?;
    }else{
        // A new claim waits for these committed checks before choosing authors.
        let mut cache=profile_check_cache();
        tx.commit()?;
        let at=std::time::Instant::now();
        for (sample, authors) in profile_checks {
            for author in authors {
                if cache.get(&author).is_none_or(|(previous,_)|*previous!=sample) {
                    cache.insert(author,(sample,at));
                }
            }
        }
    }
    Ok(value)
}

pub(super) fn apply(app: &App, day: &str, actor: &str, input: Input) -> ApiResult<Value> {
    apply_inner(app, day, actor, input).map_err(|e| invalid(StatusCode::CONFLICT, &e.to_string()))
}
