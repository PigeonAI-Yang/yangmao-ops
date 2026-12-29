use super::{commit_prepare,conflict,execution,follow_browser_evidence,follow_identity,manual_status,
    plan_prepare_inner,sql,FollowBrowserRead,ACCOUNT};
use crate::{invalid,App,ApiResult};
use axum::{extract::State,http::{HeaderMap,StatusCode},Json};
use chrono::{DateTime,Duration,FixedOffset,Utc};
use rusqlite::{params,Connection,OptionalExtension,TransactionBehavior};
use serde::Deserialize;
use serde_json::{json,Value};
use std::{path::Path,sync::Arc};

#[path = "relationship_follow_readback.rs"]
mod readback;
#[path = "relationship_follow_trace.rs"]
mod trace;
#[path="relationship_follow_pacing.rs"]
pub(super) mod pacing;

// The column is NOT NULL for existing stores; only a manual schedule uses a
// time there. The automatic-policy row, not this marker, determines dispatch.
const NO_QUEUE_DEADLINE: &str = "no_queue_deadline";

pub(crate) fn continuous_policy(c:&Connection)->rusqlite::Result<Value> {
    let (version, settings)=crate::task_parameters::follow(c)?;
    Ok(json!({"mode":"continuous","timezone":"Asia/Shanghai","parameter_version":version,
        "daily_limit":settings.daily_limit,"rolling_hour_limit":settings.rolling_hour_limit,
        "budget_counts":"confirmed_and_reserved_or_unknown_intents",
        "automatic_queue_deadline":null,"quality_order":["recent_replies","recent_days","reply_ratio"],
        "empty_discovery_wait_seconds":{"min":settings.empty_discovery_min_seconds,"max":settings.empty_discovery_max_seconds},
        "request_pacing":{"minimum_interval_seconds":settings.request_min_interval_seconds,
            "jitter_max_seconds":settings.request_jitter_max_seconds,
            "profile_min_gap_seconds":settings.profile_min_gap_seconds,
            "hourly_x_request_budget":settings.hourly_x_request_budget},
        "profile_check_cache_seconds":45*60,"action_pacing":settings.action_pacing,
        "manual_action_pacing":execution::lane("follow_candidate").map(|lane|lane.pacing_policy(c)).transpose()?,
        "next_group_action_at":pacing::next_at(c)?}))
}

// Preserve the candidate's original strategy, including v0. Only this exact
// collected batch plus its original switch version can release an automatic job.
fn bound_policy(c:&Connection,task:i64)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(
        SELECT 1 FROM relationship_follow_auto a
        JOIN relationship_follow_queue q ON q.task=a.task
        JOIN task_configs cfg ON cfg.task='relationship_follow' AND cfg.enabled=1 AND cfg.version=a.config_version
        JOIN growth_browser_batches b ON b.day=q.day AND b.finished_at IS NOT NULL
        WHERE a.task=?1 AND json_extract(b.body,'$.sha256')=a.growth_sha
          AND json_extract(b.body,'$.policy_version')=a.policy_version
          AND json_extract(b.body,'$.status')='captured'
          AND json_extract(b.body,'$.source')='workbench_chrome'
          AND json_extract(b.body,'$.follow_mode')='automatic_uid_policy')",[task],|r|r.get(0))
}

// Auto orders use only the immutable, committed capture bound to this task.
pub(super) fn budget_version(c:&Connection,task:i64)->rusqlite::Result<Option<i64>>{
    c.query_row("SELECT coalesce((SELECT json_extract(b.body,'$.parameter_version')
        FROM growth_browser_batches b WHERE b.day=q.day AND b.finished_at IS NOT NULL
          AND json_extract(b.body,'$.sha256')=a.growth_sha
          AND json_extract(b.body,'$.policy_version')=a.policy_version
          AND json_extract(b.body,'$.status')='captured'
          AND json_extract(b.body,'$.source')='workbench_chrome'
          AND json_extract(b.body,'$.follow_mode')='automatic_uid_policy'
        ORDER BY b.finished_at DESC LIMIT 1),0)
        FROM relationship_follow_auto a JOIN relationship_follow_queue q ON q.task=a.task WHERE a.task=?1",
        [task],|r|r.get(0)).optional()
}

#[allow(dead_code)]
pub(crate) fn next_action_time(c:&Connection)->rusqlite::Result<Option<DateTime<Utc>>>{
    pacing::next_at(c)
}

#[cfg(test)]
pub(crate) fn discovery_budget_available(c:&Connection,reader:&Path,now:DateTime<Utc>)->ApiResult<bool>{
    match execution::discovery_budget(c,reader,now){
        Ok(_)=>Ok(true),
        Err(crate::ApiError(StatusCode::CONFLICT,_))=>Ok(false),
        Err(error)=>Err(error),
    }
}

pub(super) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_follow_queue(
       task INTEGER PRIMARY KEY,day TEXT NOT NULL,actor TEXT NOT NULL,uid TEXT NOT NULL,
       due_at TEXT NOT NULL,deadline TEXT NOT NULL,authorized_at TEXT NOT NULL,
       state TEXT NOT NULL,lease TEXT,claimed_until TEXT,finished_at TEXT,reason TEXT,
       FOREIGN KEY(task) REFERENCES relationship_cases(task));
       CREATE TABLE IF NOT EXISTS relationship_follow_auto(
       task INTEGER PRIMARY KEY,growth_sha TEXT NOT NULL,policy_version INTEGER NOT NULL,
       config_version INTEGER NOT NULL,click_released_at TEXT,FOREIGN KEY(task) REFERENCES relationship_follow_queue(task));
       CREATE TABLE IF NOT EXISTS relationship_follow_rank(
       task INTEGER PRIMARY KEY,home_run INTEGER,home_batch INTEGER,recent INTEGER NOT NULL,recent_days INTEGER NOT NULL,
       replies INTEGER NOT NULL,sampled INTEGER NOT NULL,FOREIGN KEY(task) REFERENCES relationship_follow_queue(task));
       CREATE INDEX IF NOT EXISTS relationship_follow_rank_home ON relationship_follow_rank(home_run,home_batch,task);
       CREATE TABLE IF NOT EXISTS relationship_follow_network(
       task INTEGER PRIMARY KEY,body TEXT NOT NULL,FOREIGN KEY(task) REFERENCES relationship_follow_queue(task));")?;
    // 增长派单热查询按 day+state 判断关注队列是否空闲；迁移与统计刷新同一事务，
    // 已有索引的后续启动不重复写 sqlite_stat1。
    let missing: bool = c.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index'
             AND name='relationship_follow_day_state')",
        [], |r| r.get(0),
    )?;
    if missing {
        let tx = c.unchecked_transaction()?;
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS relationship_follow_day_state
                 ON relationship_follow_queue(day,state,task);
             ANALYZE relationship_follow_queue;",
        )?;
        tx.commit()?;
    }
    pacing::schema(c)?;
    readback::schema(c)?;
    trace::schema(c)
}

pub(super) fn view(c:&Connection,id:i64)->rusqlite::Result<Option<Value>>{
    let mut row=c.query_row("SELECT actor,uid,due_at,deadline,state,reason,finished_at,
        (SELECT growth_sha FROM relationship_follow_auto a WHERE a.task=q.task),
        (SELECT body FROM relationship_follow_network n WHERE n.task=q.task)
        FROM relationship_follow_queue q WHERE task=?1",[id],|r|{
        let automatic=r.get::<_,Option<String>>(7)?.is_some();
        let due_at=r.get::<_,String>(2)?;
        let stored_deadline=r.get::<_,String>(3)?;
        let active_deadline=(!automatic).then_some(stored_deadline.as_str());
        Ok(json!({
            "actor":r.get::<_,String>(0)?,"uid":r.get::<_,String>(1)?,
            "due_at":due_at,"due_at_beijing":crate::content_gates::beijing_rfc3339(Some(&due_at)),
            "deadline":active_deadline,"deadline_beijing":crate::content_gates::beijing_rfc3339(active_deadline),
            "state":r.get::<_,String>(4)?,
            "reason":r.get::<_,Option<String>>(5)?,"finished_at":r.get::<_,Option<String>>(6)?,
            "automatic":automatic,
            "legacy_queue_deadline":(automatic&&stored_deadline!=NO_QUEUE_DEADLINE).then_some(&stored_deadline),
            "request_issues":r.get::<_,Option<String>>(8)?.and_then(|s|serde_json::from_str::<Value>(&s).ok())
        }))
    }).optional()?;
    if let Some(v)=row.as_mut() {
        v["automatic_readback"]=json!(readback::view(c,id)?);
        v["execution_trace"]=json!(trace::view(c,id)?);
        v["budget_parameter_version"]=json!(budget_version(c,id)?);
        v["automatic_action_pacing"]=json!(pacing::view(c,id)?);
        v["selection_quality"]=c.query_row("SELECT home_batch,recent,recent_days,replies,sampled
            FROM relationship_follow_rank WHERE task=?1",[id],|r|Ok(json!({"home_batch":r.get::<_,Option<i64>>(0)?,
            "recent_replies":r.get::<_,i64>(1)?,"recent_days":r.get::<_,i64>(2)?,
            "replies":r.get::<_,i64>(3)?,"sampled":r.get::<_,i64>(4)?}))).optional()?.unwrap_or(Value::Null);
    }
    Ok(row)
}

pub(crate) fn enqueue_policy_follow(c:&Connection,day:&str,id:i64,target:&str,uid:&str,sha:&str,
    policy:i64,now:DateTime<Utc>)->anyhow::Result<Value>{
    let config:Option<(bool,i64)>=c.query_row(
        "SELECT enabled,version FROM task_configs WHERE task='relationship_follow'",[],|r| Ok((r.get(0)?,r.get(1)?)))
        .optional()?;
    let (enabled,version)=config.unwrap_or((false,0));
    let local=FixedOffset::east_opt(28_800).unwrap();
    let pending:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_manual_actions
        WHERE account=?1 AND confirmed_at IS NULL AND (uid=?2 OR target=?3))",
        params![ACCOUNT,uid,target],|r|r.get(0))?;
    let known=crate::growth_observation::known_uid(c,id,target);
    let reason=if !enabled { "disabled" }
        else if now.with_timezone(&local).date_naive().to_string()!=day { "window_elapsed" }
        else if pending { "relationship_result_unknown" }
        else if !matches!(known,Ok(ref v) if v.as_deref()==Some(uid)){ "uid_unconfirmed" }
        else { "" };
    if !reason.is_empty(){return Ok(json!({"task":id,"state":"not_submitted","reason":reason}));}
    let changed=c.execute("UPDATE role_work SET state='claimed'
        WHERE id=?1 AND day=?2 AND assignee='采集' AND state='assigned'",params![id,day])?;
    anyhow::ensure!(changed==1,"本轮关注单已变更");
    let stamp=now.to_rfc3339();
    c.execute("INSERT INTO role_work_events VALUES(?1,'claim','工作台关注班',?2)",params![id,stamp])?;
    c.execute("INSERT INTO relationship_follow_queue(task,day,actor,uid,due_at,deadline,authorized_at,state)
        VALUES(?1,?2,'采集',?3,?4,?5,?4,'queued')",params![id,day,uid,stamp,NO_QUEUE_DEADLINE])?;
    c.execute("INSERT INTO relationship_follow_auto(task,growth_sha,policy_version,config_version) VALUES(?1,?2,?3,?4)",
        params![id,sha,policy,version])?;
    Ok(json!({"task":id,"uid":uid,"state":"queued","source":"automatic_uid_policy",
        "due_at":stamp,"deadline":null,"config_version":version,"policy_version":policy}))
}

pub(super) fn active(c:&Connection,id:i64)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE task=?1
        AND state IN ('queued','leased'))",[id],|r|r.get(0))
}

pub(crate) fn schedule(c:&mut Connection,day:&str,id:i64,actor:&str,confirmed_uid:Option<&str>,
    at:Option<DateTime<Utc>>)->ApiResult<Value>{
    let now=Utc::now();
    let at=at.ok_or_else(||conflict("请填写本单的关注时刻"))?;
    let local=FixedOffset::east_opt(8*3600).unwrap();
    let deadline=at+Duration::minutes(15);
    if at<=now||at.with_timezone(&local).date_naive().to_string()!=day||
        deadline.with_timezone(&local).date_naive().to_string()!=day{
        return Err(conflict("关注时刻须在本业务日内，且留出十五分钟办理窗口"));
    }
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let (_,uid)=follow_identity(&tx,day,id,actor)?;
    if Some(uid.as_str())!=confirmed_uid{return Err(conflict("须确认原班派出的 UID"));}
    if manual_status(&tx,id)?.is_some(){return Err(conflict("本单已有操作意图，只能对账"));}
    if crate::browser_work::held_for(&tx,ACCOUNT,"x-follow")?.is_some()||
        execution::lane("follow_candidate").unwrap().view(&tx).map_err(sql)?["enabled"]!=true{
        return Err(conflict("关注车道已关闭或有访问停点，未排期"));
    }
    let row=view(&tx,id).map_err(sql)?;
    if row.as_ref().is_some_and(|v|v["state"]=="queued"&&v["actor"]==actor&&v["uid"]==uid&&v["due_at"]==at.to_rfc3339()){
        return Ok(json!({"status":"follow_scheduled","schedule":row}));
    }
    if row.as_ref().is_some_and(|v|v["state"]!="cancelled"){
        return Err(conflict("此单已有排期或回执，不得覆盖"));
    }
    tx.execute("INSERT INTO relationship_follow_queue(task,day,actor,uid,due_at,deadline,authorized_at,state)
        VALUES(?1,?2,?3,?4,?5,?6,?7,'queued') ON CONFLICT(task) DO UPDATE SET
        due_at=excluded.due_at,deadline=excluded.deadline,authorized_at=excluded.authorized_at,
        state='queued',reason=NULL,finished_at=NULL WHERE relationship_follow_queue.actor=excluded.actor
        AND relationship_follow_queue.uid=excluded.uid AND relationship_follow_queue.state='cancelled'",
        params![id,day,actor,uid,at.to_rfc3339(),deadline.to_rfc3339(),now.to_rfc3339()]).map_err(sql)
        .and_then(|n|if n==1{Ok(n)}else{Err(conflict("原排期已变化"))})?;
    let row=view(&tx,id).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"follow_scheduled","schedule":row}))
}

pub(crate) fn cancel(c:&mut Connection,day:&str,id:i64,actor:&str)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    follow_identity(&tx,day,id,actor)?;
    let changed=tx.execute("UPDATE relationship_follow_queue SET state='cancelled',finished_at=?4,reason='cancelled_by_assignee'
        WHERE task=?1 AND day=?2 AND actor=?3 AND state='queued'",
        params![id,day,actor,Utc::now().to_rfc3339()]).map_err(sql)?;
    if changed!=1{return Err(conflict("只能撤销尚未领取的排期"));}
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"follow_schedule_cancelled"}))
}

fn settle_expired(c:&Connection)->rusqlite::Result<usize>{
    let now=Utc::now();
    let stamp=now.to_rfc3339();
    let expired_group={
        let mut q=c.prepare("SELECT q.task FROM relationship_follow_queue q
            JOIN relationship_follow_group p ON p.task=q.task
            WHERE q.state='leased' AND p.finished_at IS NULL AND julianday(q.claimed_until)<=julianday(?1)")?;
        let rows=q.query_map([&stamp],|r|r.get::<_,i64>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let changed=c.execute("UPDATE relationship_follow_queue AS q SET
        state=CASE WHEN EXISTS(SELECT 1 FROM relationship_manual_actions a WHERE a.task=q.task AND a.confirmed_at IS NOT NULL)
              THEN 'confirmed' WHEN EXISTS(SELECT 1 FROM relationship_manual_actions a WHERE a.task=q.task)
              AND NOT EXISTS(SELECT 1 FROM relationship_follow_auto a WHERE a.task=q.task AND a.click_released_at IS NULL)
              THEN 'unknown' ELSE 'not_submitted' END,
        finished_at=?1,lease=NULL,reason=CASE WHEN state='queued' THEN 'window_elapsed' ELSE 'browser_receipt_missing' END
        WHERE (state='queued' AND julianday(deadline)<=julianday(?1)
            AND NOT EXISTS(SELECT 1 FROM relationship_follow_auto a WHERE a.task=q.task))
        OR (state='leased' AND julianday(claimed_until)<=julianday(?1))",[stamp])?;
    for task in expired_group {pacing::settle(c,task,now)?;}
    if changed>0 {
        c.execute("UPDATE role_work AS w SET state='received' WHERE w.state='claimed'
            AND EXISTS(SELECT 1 FROM relationship_follow_auto a JOIN relationship_follow_queue q ON q.task=a.task
                WHERE a.task=w.id AND q.state IN ('not_submitted','confirmed','access_stop'))",[])?;
    }
    Ok(changed)
}

pub(crate) fn tick(app:&App)->anyhow::Result<()> {
    if app.daily {
        let now=Utc::now();
        let needed={
            let reader=crate::connection_read(&app.db)?;
            cleanup_needed(&reader,now)?
        };
        if !needed{return Ok(());}
        let mut c=crate::connection(&app.db)?;
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        settle_expired(&tx)?;
        readback::settle(&tx,now)?;
        tx.commit()?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag="action",rename_all="snake_case",deny_unknown_fields)]
pub(crate) enum Command {
    Next{#[serde(default)] policy_auto:bool},
    NextReadback,
    NextRecordedReadbackCleanup,
    FinishReadback{task:i64,lease:String,reason:String,browser_evidence:Option<FollowBrowserRead>},
    ReadbackCleanup{task:i64,lease:String,status:String},
    Begin{task:i64,lease:String,browser_evidence:FollowBrowserRead},
    Permit{task:i64,lease:String},
    ClickObserved{task:i64,lease:String,click:trace::ClickObservation},
    Finish{task:i64,lease:String,reason:String,#[serde(default)] request_issues:Vec<Value>,
        execution_trace:Option<Value>,click:Option<trace::ClickObservation>},
}

pub(crate) async fn serve(State(app):State<Arc<App>>,headers:HeaderMap,Json(input):Json<Command>)->ApiResult<Json<Value>>{
    crate::extension_jobs::require_paired(&app,&headers)?;
    if !app.daily{return Err(invalid(StatusCode::FORBIDDEN,"关注派发仅在原日常工作台办理"));}
    let result=crate::pool::spawn_blocking(move || {
        let action=match &input {
            Command::Next{..}=>"next",Command::NextReadback=>"next_readback",
            Command::NextRecordedReadbackCleanup=>"next_recorded_readback_cleanup",
            Command::FinishReadback{..}=>"finish_readback",Command::ReadbackCleanup{..}=>"readback_cleanup",
            Command::Begin{..}=>"begin",Command::Permit{..}=>"permit",
            Command::ClickObserved{..}=>"click_observed",Command::Finish{..}=>"finish",
        };
        let _write_role=crate::pool::enter_http_write_role(
            format!("POST /api/relationship-follow-dispatch/{action}"));
        match input {
            Command::Next{policy_auto}=>serve_next(&app,policy_auto),
            Command::NextReadback=>serve_readback_next(&app),
            Command::Begin{task,lease,browser_evidence}=>
                serve_begin(&app,task,&lease,browser_evidence),
            other=>{
                settle_follow_if_due(&app,Utc::now())?;
                let mut c=crate::connection(&app.db)?;
                dispatch(&mut c,other)
            }
        }
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(result))
}

fn serve_begin(app:&App,task:i64,lease:&str,browser_evidence:FollowBrowserRead)->ApiResult<Value>{
    let now=Utc::now();
    settle_follow_if_due(app,now)?;
    let plan={
        let reader=crate::connection_read(&app.db)?;
        let (day,actor,uid,_at,_until)=leased(&reader,task,lease)?;
        if manual_status(&reader,task)?.is_some(){return Err(conflict("原单已有意图，只能对账"));}
        let before=follow_browser_evidence(&reader,&day,task,&actor,browser_evidence)?;
        if before["uid"]!=uid{return Err(conflict("浏览器对象不是本单放行对象"));}
        let automatic=view(&reader,task).map_err(sql)?.is_some_and(|v|v["automatic"]==true);
        if automatic&&!bound_policy(&reader,task).map_err(sql)?{
            return Err(conflict("本单的原策略证据或开关版本已变，未登记关注意图"));
        }
        plan_prepare_inner(&reader,&app.reader,&day,task,&actor,before,"chrome_follow_once",Some(json!({
            "actor":if automatic{"工作台关注班"}else{&actor},
            "source":if automatic{"automatic_uid_policy"}else{"assignee_scheduled_chrome_follow"},
            "authorized_at":_at,"scheduled_claim_expires_at":_until
        })))?
    };
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.begin_commit");
    leased(&tx,task,lease)?;
    if manual_status(&tx,task)?.is_some(){return Err(conflict("原单已有意图，只能对账"));}
    let result=commit_prepare(&tx,&plan)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(result)
}

fn cleanup_needed(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<bool>{
    let queue:bool=c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_follow_queue
          WHERE (state='queued' AND julianday(deadline)<=julianday(?1))
             OR (state='leased' AND julianday(claimed_until)<=julianday(?1)))",
        [now.to_rfc3339()],|r|r.get(0))?;
    Ok(queue||readback::needs_settle(c,now)?)
}

fn settle_follow_if_due(app:&App,now:DateTime<Utc>)->ApiResult<()>{
    let needed={
        let reader=crate::connection_read(&app.db)?;
        cleanup_needed(&reader,now).map_err(sql)?
    };
    if !needed{return Ok(());}
    let _cleanup_role=crate::pool::enter_http_write_role(
        "POST /api/relationship-follow-dispatch/settle");
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.settle");
    settle_expired(&tx).map_err(sql)?;
    readback::settle(&tx,now).map_err(sql)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(())
}

// Next 先做独立的到期清理短事务，再把全部候选/配额决策放到读池。legacy reader
// 文件读取与数据库计算不在写池 checkout 内进行；最终领取只做短 Immediate CAS。
fn serve_next(app:&App,policy_auto:bool)->ApiResult<Value>{
    let now=Utc::now();
    settle_follow_if_due(app,now)?;
    let reader=crate::connection_read(&app.db)?;
    let plan=plan_next(&reader,&app.reader,policy_auto,now)?;
    drop(reader);
    match plan {
        NextPlan::Return(value)=>Ok(value),
        NextPlan::DailyBudgetExhausted(attempts)=>finish_next_daily_budget_exhausted(&app.db,&attempts,now),
        NextPlan::SourceChanged(task)=>finish_next_source_changed(&app.db,task,now),
        NextPlan::PolicyChanged(task)=>finish_next_policy_changed(&app.db,task,now),
        NextPlan::Unknown(task,reason)=>finish_next_unknown(&app.db,task,&reason,now),
        NextPlan::Commit(plan)=>commit_next(&app.db,plan,now),
    }
}

fn serve_readback_next(app:&App)->ApiResult<Value>{
    let now=Utc::now();
    settle_follow_if_due(app,now)?;
    let plan={
        let reader=crate::connection_read(&app.db)?;
        readback::plan_next(&reader)?
    };
    let Some(plan)=plan else{return Ok(json!({"job":null}));};
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_readback_commit");
    let result=readback::commit_next(&tx,&plan,now)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(result)
}

struct NextJobPlan {
    task:i64,day:String,actor:String,uid:String,target:String,deadline:String,
    budget_version:Option<i64>,automatic:bool,
    policy_auto:bool,legacy:execution::LegacyState,
}

enum NextPlan {
    Return(Value),
    DailyBudgetExhausted(Vec<(String,f64)>),
    SourceChanged(i64),
    PolicyChanged(i64),
    Unknown(i64,String),
    Commit(NextJobPlan),
}

fn plan_next(c:&Connection,reader:&Path,policy_auto:bool,now:DateTime<Utc>)->ApiResult<NextPlan>{
    let lane=execution::lane("follow_candidate").unwrap();
    let settings=lane.view(c).map_err(sql)?;
    let running:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE state='leased')",
        [],|r|r.get(0)).map_err(sql)?;
    if running||settings["enabled"]!=true||settings["local_spacing_until"].is_string()||
        crate::browser_work::held_for(c,ACCOUNT,"x-follow")?.is_some(){
        return Ok(NextPlan::Return(json!({"job":null})));
    }
    let today=now.with_timezone(&FixedOffset::east_opt(28_800).unwrap()).date_naive().to_string();
    let job=c.query_row("SELECT q.task,q.day,q.actor,q.uid,q.deadline FROM relationship_follow_queue q
        LEFT JOIN relationship_follow_rank p ON p.task=q.task
        WHERE q.state='queued' AND julianday(q.due_at)<=julianday(?1)
        AND (?2 OR NOT EXISTS(SELECT 1 FROM relationship_follow_auto a WHERE a.task=q.task))
        AND NOT EXISTS(SELECT 1 FROM growth_chrome_home h
            JOIN json_each(h.receipt,'$.source_ids') member
            JOIN growth_chrome_samples s ON s.id=member.value AND s.day=h.day AND s.task_run=h.task_run
            WHERE h.day=q.day AND q.day=?3 AND h.task_run=p.home_run AND json_extract(h.receipt,'$.batch')=p.home_batch
            AND (s.phase IN ('authorized','thread_pending','profiles_pending')
                OR (s.phase='captured' AND NOT EXISTS(SELECT 1 FROM json_each(h.receipt,'$.consumed_source_ids') done WHERE done.value=s.id))))
        ORDER BY coalesce((SELECT min(julianday(anchor.due_at)) FROM relationship_follow_rank pr
            JOIN relationship_follow_queue anchor ON anchor.task=pr.task
            WHERE pr.home_run=p.home_run AND pr.home_batch=p.home_batch),julianday(q.due_at)),
            coalesce((SELECT min(pr.task) FROM relationship_follow_rank pr
            WHERE pr.home_run=p.home_run AND pr.home_batch=p.home_batch),q.task),
            p.recent DESC,p.recent_days DESC,CAST(p.replies AS REAL)/nullif(p.sampled,0) DESC,q.task LIMIT 1",
        params![now.to_rfc3339(),policy_auto,today],|r|Ok((r.get::<_,i64>(0)?,
            r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?)))
        .optional().map_err(sql)?;
    let Some((task,day,actor,uid,deadline))=job else {
        return Ok(NextPlan::Return(json!({"job":null})));
    };
    let (target,read_uid)=match follow_identity(c,&day,task,&actor){
        Ok(value)=>value,
        Err(crate::ApiError(StatusCode::CONFLICT,_))=>return Ok(NextPlan::SourceChanged(task)),
        Err(e)=>return Err(e),
    };
    if read_uid!=uid||manual_status(c,task)?.is_some(){
        return Ok(NextPlan::SourceChanged(task));
    }
    let budget_version=budget_version(c,task).map_err(sql)?;
    let automatic=budget_version.is_some();
    if automatic&&!bound_policy(c,task).map_err(sql)?{
        return Ok(NextPlan::PolicyChanged(task));
    }
    let legacy=execution::legacy_state(reader,&target,&uid,lane,now)
        .map_err(|_| conflict("原关系底账不可核，保留本单待查"))?;
    match lane.authorize_with_legacy(
        c,&legacy,&target,&uid,now,budget_version
    ){
        Ok(_)=>{},
        Err(crate::ApiError(StatusCode::CONFLICT,reason))=>{
            if automatic&&execution::is_daily_budget_conflict(&reason){
                return Ok(NextPlan::DailyBudgetExhausted(legacy.follow_attempts.clone()));
            }
            if automatic&&(reason.starts_with("同一对象已有未决动作")||reason.starts_with("原关系流水")){
                return Ok(NextPlan::Unknown(task,reason));
            }
            return Ok(NextPlan::Return(json!({"job":null,"waiting_reason":reason})));
        }
        Err(e)=>return Err(e),
    };
    Ok(NextPlan::Commit(NextJobPlan{task,day,actor,uid,target,deadline,
        budget_version,automatic,policy_auto,legacy}))
}

fn close_daily_budget_exhausted(c:&Connection,legacy:&[(String,f64)],now:DateTime<Utc>)->ApiResult<usize>{
    let tasks={
        let mut q=c.prepare("SELECT q.task FROM relationship_follow_queue q
            JOIN relationship_follow_auto a ON a.task=q.task WHERE q.state='queued'").map_err(sql)?;
        let rows=q.query_map([],|r|r.get::<_,i64>(0)).map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
        rows
    };
    let mut closed=0;
    for task in tasks {
        let version=budget_version(c,task).map_err(sql)?;
        let blocked=match execution::check_follow_budget(c,now,legacy,version){
            Ok(_)=>false,
            Err(crate::ApiError(StatusCode::CONFLICT,reason))=>execution::is_daily_budget_conflict(&reason),
            Err(error)=>return Err(error),
        };
        if !blocked{continue;}
        let changed=c.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
            reason='daily_budget_exhausted' WHERE task=?1 AND state='queued'",
            params![task,now.to_rfc3339()]).map_err(sql)?;
        if changed==1{
            c.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[task]).map_err(sql)?;
            closed+=1;
        }
    }
    Ok(closed)
}

fn finish_next_daily_budget_exhausted(db:&Path,legacy:&[(String,f64)],now:DateTime<Utc>)->ApiResult<Value>{
    let mut c=crate::connection(db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_commit");
    let closed=close_daily_budget_exhausted(&tx,legacy,now)?;
    tx.commit().map_err(sql)?;meter.committed();
    Ok(json!({"job":null,"waiting_reason":"daily_budget_exhausted","closed":closed}))
}

fn finish_next_source_changed(db:&Path,task:i64,now:DateTime<Utc>)->ApiResult<Value>{
    let mut c=crate::connection(db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_commit");
    tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
        reason='source_order_changed' WHERE task=?1 AND state='queued'",
        params![task,now.to_rfc3339()]).map_err(sql)?;
    tx.commit().map_err(sql)?;meter.committed();
    Ok(json!({"job":null}))
}

fn finish_next_policy_changed(db:&Path,task:i64,now:DateTime<Utc>)->ApiResult<Value>{
    let mut c=crate::connection(db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_commit");
    let changed=tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
        reason='policy_or_switch_authorization_changed' WHERE task=?1 AND state='queued'",
        params![task,now.to_rfc3339()]).map_err(sql)?;
    if changed==1{
        tx.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[task]).map_err(sql)?;
    }
    tx.commit().map_err(sql)?;meter.committed();
    Ok(json!({"job":null,"waiting_reason":"policy_or_switch_authorization_changed"}))
}

fn finish_next_unknown(db:&Path,task:i64,reason:&str,now:DateTime<Utc>)->ApiResult<Value>{
    let mut c=crate::connection(db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_commit");
    tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
        reason='relationship_result_unknown' WHERE task=?1 AND state='queued'",
        params![task,now.to_rfc3339()]).map_err(sql)?;
    tx.commit().map_err(sql)?;meter.committed();
    Ok(json!({"job":null,"waiting_reason":reason}))
}

fn commit_next(db:&Path,plan:NextJobPlan,now:DateTime<Utc>)->ApiResult<Value>{
    let mut c=crate::connection(db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_follow_queue.next_commit");
    let lane=execution::lane("follow_candidate").unwrap();
    let settings=lane.view(&tx).map_err(sql)?;
    let running:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE state='leased')",
        [],|r|r.get(0)).map_err(sql)?;
    if running||settings["enabled"]!=true||settings["local_spacing_until"].is_string()||
        crate::browser_work::held_for(&tx,ACCOUNT,"x-follow")?.is_some(){
        tx.commit().map_err(sql)?;
        meter.committed();
        return Ok(json!({"job":null}));
    }
    let current:Option<(String,String,String,String)>=tx.query_row(
        "SELECT day,actor,uid,deadline FROM relationship_follow_queue q
         WHERE task=?1 AND state='queued' AND julianday(due_at)<=julianday(?2)
           AND (?3 OR NOT EXISTS(SELECT 1 FROM relationship_follow_auto a WHERE a.task=q.task))",
        params![plan.task,now.to_rfc3339(),plan.policy_auto],|r|Ok((
            r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))
    ).optional().map_err(sql)?;
    let Some((day,actor,uid,deadline))=current else {
        tx.commit().map_err(sql)?;meter.committed();
        return Ok(json!({"job":null}));
    };
    if (day.as_str(),actor.as_str(),uid.as_str(),deadline.as_str())
        !=(plan.day.as_str(),plan.actor.as_str(),plan.uid.as_str(),plan.deadline.as_str()){
        tx.commit().map_err(sql)?;meter.committed();
        return Ok(json!({"job":null}));
    }
    let (target,read_uid)=match follow_identity(&tx,&day,plan.task,&actor){
        Ok(v)=>v,
        Err(crate::ApiError(StatusCode::CONFLICT,_))=>{
            tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
                reason='source_order_changed' WHERE task=?1 AND state='queued'",
                params![plan.task,now.to_rfc3339()]).map_err(sql)?;
            tx.commit().map_err(sql)?;meter.committed();
            return Ok(json!({"job":null}));
        }
        Err(e)=>return Err(e),
    };
    if read_uid!=uid||target!=plan.target||manual_status(&tx,plan.task)?.is_some(){
        tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
            reason='source_order_changed' WHERE task=?1 AND state='queued'",
            params![plan.task,now.to_rfc3339()]).map_err(sql)?;
        tx.commit().map_err(sql)?;meter.committed();
        return Ok(json!({"job":null}));
    }
    if plan.automatic&&!bound_policy(&tx,plan.task).map_err(sql)?{
        let changed=tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
            reason='policy_or_switch_authorization_changed' WHERE task=?1 AND state='queued'",
            params![plan.task,now.to_rfc3339()]).map_err(sql)?;
        if changed==1{
            tx.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[plan.task]).map_err(sql)?;
        }
        tx.commit().map_err(sql)?;meter.committed();
        return Ok(json!({"job":null,"waiting_reason":"policy_or_switch_authorization_changed"}));
    }
    let authorized=match lane.authorize_with_legacy(&tx,&plan.legacy,&target,&uid,now,plan.budget_version){
        Ok(config)=>config,
        Err(crate::ApiError(StatusCode::CONFLICT,reason))=>{
            if plan.automatic&&execution::is_daily_budget_conflict(&reason){
                let closed=close_daily_budget_exhausted(&tx,&plan.legacy.follow_attempts,now)?;
                tx.commit().map_err(sql)?;meter.committed();
                return Ok(json!({"job":null,"waiting_reason":"daily_budget_exhausted","closed":closed}));
            }
            if plan.automatic&&(reason.starts_with("同一对象已有未决动作")||reason.starts_with("原关系流水")){
                tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',finished_at=?2,
                    reason='relationship_result_unknown' WHERE task=?1 AND state='queued'",
                    params![plan.task,now.to_rfc3339()]).map_err(sql)?;
            }
            tx.commit().map_err(sql)?;meter.committed();
            return Ok(json!({"job":null,"waiting_reason":reason}));
        }
        Err(e)=>return Err(e),
    };
    let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(sql)?;
    let lease_end=now+Duration::seconds(60);
    let until=if plan.automatic {lease_end} else {
        lease_end.min(DateTime::parse_from_rfc3339(&deadline)
            .map_err(anyhow::Error::from)?.with_timezone(&Utc))
    }.to_rfc3339();
    let changed=tx.execute("UPDATE relationship_follow_queue SET state='leased',lease=?2,claimed_until=?3
        WHERE task=?1 AND state='queued' AND uid=?4 AND day=?5",
        params![plan.task,lease,until,uid,day]).map_err(sql)?;
    if changed!=1{
        tx.rollback().map_err(sql)?;
        return Ok(json!({"job":null}));
    }
    if let Some(version)=plan.budget_version {
        pacing::claim(&tx,plan.task,version,&authorized["budget_before_intent"]).map_err(sql)?;
    }
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(json!({"job":{"task":plan.task,"day":day,"actor":actor,"uid":uid,"target":target,
        "profile_url":format!("https://x.com/{target}"),"account":ACCOUNT,"lease":lease,
        "automatic":plan.automatic,"budget_parameter_version":plan.budget_version,
        "request_pacing":authorized["request_pacing"],"execution_trace_supported":true}}))
}

fn dispatch(c:&mut Connection,input:Command)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let now=Utc::now();
    let result=match input {
        Command::NextReadback=>unreachable!("NextReadback must use serve_readback_next"),
        Command::NextRecordedReadbackCleanup=>readback::next_recorded_cleanup(&tx,now)?,
        Command::FinishReadback{task,lease,reason,browser_evidence}=>
            readback::finish(&tx,now,task,&lease,&reason,browser_evidence)?,
        Command::ReadbackCleanup{task,lease,status}=>readback::record_cleanup(&tx,now,task,&lease,&status)?,
        // Next 在 serve_next 中先用读池完成决策，再以短事务 CAS 领取。
        Command::Next{..}=>unreachable!("Next must use serve_next"),
        Command::Begin{..}=>unreachable!("Begin must use serve_begin"),
        Command::Permit{task,lease}=>{
            let (day,actor,uid,_,_)=leased(&tx,task,&lease)?;
            let (_,current_uid)=follow_identity(&tx,&day,task,&actor)?;
            let action=manual_status(&tx,task)?.ok_or_else(||conflict("缺本次关注意图"))?;
            let settings=execution::lane("follow_candidate").unwrap().view(&tx).map_err(sql)?;
            let permitted=if settings["enabled"]!=true||uid!=current_uid||action["uid"]!=uid
                ||action["status"]=="confirmed"||crate::browser_work::held_for(&tx,ACCOUNT,"x-follow")?.is_some()
                ||!bound_policy(&tx,task).map_err(sql)?{
                false
            }else{
                tx.execute("UPDATE relationship_follow_auto SET click_released_at=?2
                    WHERE task=?1 AND click_released_at IS NULL",params![task,now.to_rfc3339()]).map_err(sql)?==1
            };
            json!({"allowed":permitted})
        }
        Command::ClickObserved{task,lease,click}=>{
            leased(&tx,task,&lease)?;
            json!({"recorded":trace::record_click(&tx,task,now,&click)?})
        }
        Command::Finish{task,lease,reason,request_issues,execution_trace,click}=>{
            leased(&tx,task,&lease)?;
            if let Some(click)=click.as_ref(){trace::record_click(&tx,task,now,click)?;}
            if let Some(read)=execution_trace.as_ref(){trace::finish(&tx,task,now,read).map_err(sql)?;}
            if reason.is_empty()||reason.len()>70||!reason.bytes().all(|b|b.is_ascii_lowercase()||b==b'_'){
                return Err(conflict("缺本次办理的结果原因"));
            }
            let action=manual_status(&tx,task)?;
            let auto_release:Option<Option<String>>=tx.query_row(
                "SELECT click_released_at FROM relationship_follow_auto WHERE task=?1",[task],|r|r.get(0))
                .optional().map_err(sql)?;
            let state=if action.as_ref().is_some_and(|v|v["status"]=="confirmed"){"confirmed"}
                else if action.is_some()&&auto_release!=Some(None){"unknown"}
                else if reason=="access_stop"{"access_stop"}else{"not_submitted"};
            tx.execute("UPDATE relationship_follow_queue SET state=?2,reason=?3,finished_at=?4,lease=NULL
                WHERE task=?1",params![task,state,reason,now.to_rfc3339()]).map_err(sql)?;
            pacing::settle(&tx,task,now).map_err(sql)?;
            let issues:Vec<_>=request_issues.iter().take(12)
                .map(crate::growth_observation::safe_follow_request).filter(|entry|!entry.is_null()).collect();
            if !issues.is_empty(){
                tx.execute("INSERT OR IGNORE INTO relationship_follow_network VALUES(?1,?2)",
                    params![task,json!(issues).to_string()]).map_err(sql)?;
            }
            if auto_release.is_some()&&state!="unknown" {
                tx.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[task]).map_err(sql)?;
                tx.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_follow_finish','工作台关注班',?2)",
                    params![task,now.to_rfc3339()]).map_err(sql)?;
            }
            json!({"status":state})
        }
    };
    tx.commit().map_err(sql)?;
    Ok(result)
}

fn leased(c:&Connection,task:i64,lease:&str)->ApiResult<(String,String,String,String,String)>{
    c.query_row("SELECT day,actor,uid,authorized_at,claimed_until FROM relationship_follow_queue
        WHERE task=?1 AND lease=?2 AND state='leased' AND julianday(claimed_until)>julianday('now')",
        params![task,lease],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))
        .optional().map_err(sql)?.ok_or_else(||conflict("没有有效的原单领取；不重复办理"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime,UNIX_EPOCH};

    #[test]
    fn overlapping_next_and_readback_clients_issue_one_lease_and_retry_is_empty() {
        let nonce=SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("yma-follow-next-{}-{nonce}",std::process::id()));
        std::fs::create_dir_all(root.join(".scratch")).unwrap();
        let db=root.join("ops.sqlite3");
        let reader=root.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        // Initialize the isolated database through the same production schema.
        drop(crate::connection(&db).unwrap());
        {
            let legacy=Connection::open(reader.join(".scratch/x_executor.sqlite3")).unwrap();
            legacy.execute_batch(
                "CREATE TABLE follow_action(id INTEGER PRIMARY KEY,verdict TEXT,button_id TEXT,
                    handle TEXT,pressed_at REAL);").unwrap();
        }
        {
            let review=Connection::open(reader.join(".scratch/firefox_nightly_review.sqlite3")).unwrap();
            review.execute_batch(
                "CREATE TABLE target(id INTEGER PRIMARY KEY,handle TEXT);
                 CREATE TABLE review_submit(id INTEGER PRIMARY KEY,target_id INTEGER,account TEXT,
                    uid TEXT,confirmed_at TEXT,cancelled_at TEXT,dispatched_at TEXT,intended_at TEXT);").unwrap();
        }
        let now=Utc::now();
        let at=now.to_rfc3339();
        let due=(now-Duration::seconds(1)).to_rfc3339();
        let deadline=(now+Duration::minutes(10)).to_rfc3339();
        {
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at)
                 VALUES('relationship_follow',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')",[]).unwrap();
            c.execute(
                "INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                 VALUES(9520,'2026-12-23','r9520','relationship','关注候选','测试','工作台日历','采集','采集','claimed',?1)",
                [&at]).unwrap();
            c.execute(
                "INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                 VALUES(9520,?1,'alice','follow_candidate','test','test')",[ACCOUNT]).unwrap();
            c.execute(
                "INSERT INTO relationship_rounds(day,kind,due,snapshot_rev,state,body)
                 VALUES('2026-12-23','follow_candidate','08:00',1,'closed',?1)",
                [json!({"assigned":[{"task":9520,"target":"alice","uid":"123456789"}]}).to_string()]).unwrap();
            c.execute(
                "INSERT INTO relationship_follow_queue(task,day,actor,uid,due_at,deadline,authorized_at,state)
                 VALUES(9520,'2026-12-23','采集','123456789',?1,?2,?3,'queued')",
                params![due,deadline,at]).unwrap();
        }
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db.clone();
        fixture.reader=reader;
        let app=Arc::new(fixture);
        let barrier=Arc::new(std::sync::Barrier::new(12));
        let mut threads=Vec::new();
        for _ in 0..12 {
            let app=app.clone();
            let barrier=barrier.clone();
            threads.push(std::thread::spawn(move||{
                let _role=crate::pool::enter_http_write_role("test follow Next");
                barrier.wait();
                serve_next(&app,false)
            }));
        }
        let replies:Vec<Value>=threads.into_iter().map(|thread|{
            thread.join().unwrap().unwrap_or_else(|e|panic!("Next failed: {e:?}"))
        }).collect();
        let leased=replies.iter().filter(|v|v["job"].is_object()).count();
        assert_eq!(leased,1,"overlapping clients must share one CAS winner: {replies:?}");
        let c=crate::connection(&db).unwrap();
        let (state,count):(String,i64)=c.query_row(
            "SELECT state,(SELECT COUNT(*) FROM relationship_follow_queue WHERE state='leased')
             FROM relationship_follow_queue WHERE task=9520",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!((state.as_str(),count),("leased",1));
        drop(c);
        let _role=crate::pool::enter_http_write_role("test follow retry");
        let retry=serve_next(&app,false).unwrap();
        assert!(retry["job"].is_null(),"client timeout retry must not issue a second lease: {retry}");

        // 下一条已产生未知关注意图，进入只读回扫候选；同样只允许一个租约。
        {
            let c=crate::connection(&db).unwrap();
            c.execute("UPDATE relationship_follow_queue SET state='not_submitted',lease=NULL,claimed_until=NULL WHERE task=9520",[]).unwrap();
            c.execute(
                "INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                 VALUES(9521,'2026-12-23','r9521','relationship','关注回扫','测试','工作台日历','采集','采集','claimed',?1)",
                [&at]).unwrap();
            c.execute("INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                VALUES(9521,?1,'bob','follow_candidate','test','test')",[ACCOUNT]).unwrap();
            c.execute(
                "INSERT INTO relationship_follow_queue(task,day,actor,uid,due_at,deadline,authorized_at,state)
                 VALUES(9521,'2026-12-23','采集','987654321',?1,?2,?3,'unknown')",
                params![due,deadline,at]).unwrap();
            c.execute("INSERT INTO relationship_follow_auto(task,growth_sha,policy_version,config_version,click_released_at)
                VALUES(9521,'sha',1,1,?1)",[&at]).unwrap();
            c.execute(
                "INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence)
                 VALUES(9521,?1,'bob','follow_candidate','采集','987654321',?2,?3,'{}')",
                params![ACCOUNT,at,json!({"browser":{"tab_id":1,"document_id":"readback-tab"}}).to_string()]).unwrap();
        }
        let barrier=Arc::new(std::sync::Barrier::new(12));
        let mut threads=Vec::new();
        for _ in 0..12 {
            let app=app.clone();
            let barrier=barrier.clone();
            threads.push(std::thread::spawn(move||{
                let _role=crate::pool::enter_http_write_role("test follow NextReadback");
                barrier.wait();
                serve_readback_next(&app)
            }));
        }
        let replies:Vec<Value>=threads.into_iter().map(|thread|{
            thread.join().unwrap().unwrap_or_else(|e|panic!("NextReadback failed: {e:?}"))
        }).collect();
        assert_eq!(replies.iter().filter(|v|v["job"].is_object()).count(),1,
            "overlapping readback clients must share one CAS winner: {replies:?}");
        let c=crate::connection(&db).unwrap();
        let readbacks:i64=c.query_row("SELECT COUNT(*) FROM relationship_follow_readback",[],|r|r.get(0)).unwrap();
        assert_eq!(readbacks,1);
        drop(c);
        let _role=crate::pool::enter_http_write_role("test follow readback retry");
        let retry=serve_readback_next(&app).unwrap();
        assert!(retry["job"].is_null(),"readback retry must not issue a second lease: {retry}");
    }

    #[test]
    fn daily_budget_exhausted_automatic_queue_closes_terminal_and_leaves_downstream_idle() {
        let nonce=SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("yma-follow-budget-{}-{nonce}",std::process::id()));
        std::fs::create_dir_all(root.join(".scratch")).unwrap();
        let db=root.join("ops.sqlite3");
        let reader=root.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        drop(crate::connection(&db).unwrap());
        {
            let legacy=Connection::open(reader.join(".scratch/x_executor.sqlite3")).unwrap();
            legacy.execute_batch(
                "CREATE TABLE follow_action(id INTEGER PRIMARY KEY,verdict TEXT,button_id TEXT,
                    handle TEXT,pressed_at REAL);").unwrap();
        }
        {
            let review=Connection::open(reader.join(".scratch/firefox_nightly_review.sqlite3")).unwrap();
            review.execute_batch(
                "CREATE TABLE target(id INTEGER PRIMARY KEY,handle TEXT);
                 CREATE TABLE review_submit(id INTEGER PRIMARY KEY,target_id INTEGER,account TEXT,
                    uid TEXT,confirmed_at TEXT,cancelled_at TEXT,dispatched_at TEXT,intended_at TEXT);").unwrap();
        }
        let now=Utc::now();
        let day=now.with_timezone(&FixedOffset::east_opt(28_800).unwrap()).date_naive().to_string();
        let at=now.to_rfc3339();
        let due=(now-Duration::seconds(1)).to_rfc3339();
        let spent_at=(now-Duration::seconds(30)).to_rfc3339();
        {
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at)
                 VALUES('relationship_follow',1,'00:00:00',NULL,3,'2026-01-01T00:00:00Z')",[]).unwrap();
            c.execute(
                "INSERT INTO task_parameter_versions(task,version,saved_at,actor,reason,body)
                 VALUES('relationship_follow',7,'2026-01-01T00:00:00Z','CEO','test',?1)",
                [json!({"daily_limit":1,"rolling_hour_limit":1,
                    "empty_discovery_min_seconds":55,"empty_discovery_max_seconds":90,
                    "manual_gap_min_seconds":1,"manual_gap_max_seconds":1}).to_string()]).unwrap();
            c.execute(
                "INSERT INTO growth_browser_batches(day,batch_key,run,started_at,finished_at,body)
                 VALUES(?1,'budget-capture',151,?2,?2,?3)",
                params![day,at,json!({"sha256":"sha-budget","policy_version":11,
                    "parameter_version":7,"status":"captured","source":"workbench_chrome",
                    "follow_mode":"automatic_uid_policy"}).to_string()]).unwrap();
            for (task,target,uid) in [(9710_i64,"carol","123456789"),(9711,"dana","223456789"),(9712,"erin","323456789")] {
                c.execute(
                    "INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                     VALUES(?1,?2,'r'||?1,'relationship','关注候选','测试','工作台日历','采集','采集','claimed',?3)",
                    params![task,day,at]).unwrap();
                c.execute(
                    "INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                     VALUES(?1,?2,?3,'follow_candidate','test','test')",params![task,ACCOUNT,target]).unwrap();
                c.execute(
                    "INSERT INTO relationship_follow_queue(task,day,actor,uid,due_at,deadline,authorized_at,state)
                     VALUES(?1,?2,'采集',?3,?4,?5,?4,'queued')",
                    params![task,day,uid,due,NO_QUEUE_DEADLINE]).unwrap();
                c.execute("INSERT INTO relationship_follow_auto(task,growth_sha,policy_version,config_version)
                    VALUES(?1,'sha-budget',11,3)",[task]).unwrap();
            }
            c.execute(
                "INSERT INTO relationship_rounds(day,kind,due,snapshot_rev,state,body)
                 VALUES(?1,'follow_candidate','08:00',1,'closed',?2)",
                params![day,json!({"assigned":[
                    {"task":9710,"target":"carol","uid":"123456789"},
                    {"task":9711,"target":"dana","uid":"223456789"},
                    {"task":9712,"target":"erin","uid":"323456789"}]}).to_string()]).unwrap();
            c.execute(
                "INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                 VALUES(9709,?1,'r9709','relationship','已用额度','测试','工作台日历','采集','采集','received',?2)",
                params![day,at]).unwrap();
            c.execute(
                "INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence,confirmed_at)
                 VALUES(9709,?1,'spenttarget','follow_candidate','采集','555555',?2,'{}','{}',?2)",
                params![ACCOUNT,spent_at]).unwrap();
        }
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db.clone();
        fixture.reader=reader;
        let app=Arc::new(fixture);
        let _role=crate::pool::enter_http_write_role("test follow daily budget Next");
        let reply=serve_next(&app,true).unwrap();
        assert!(reply["job"].is_null(),"daily-budget refusal must not lease the job: {reply}");
        assert_eq!(reply["waiting_reason"],"daily_budget_exhausted");
        assert_eq!(reply["closed"],3);
        let c=crate::connection(&db).unwrap();
        let row:(String,String,Option<String>,String)=c.query_row(
            "SELECT q.state,q.reason,q.finished_at,w.state FROM relationship_follow_queue q
             JOIN role_work w ON w.id=q.task WHERE q.task=9710",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!((row.0.as_str(),row.1.as_str(),row.2.is_some(),row.3.as_str()),
            ("not_submitted","daily_budget_exhausted",true,"received"));
        let downstream_busy:bool=c.query_row(
            "SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE day=?1 AND state IN ('queued','leased'))",
            [&day],|r|r.get(0)).unwrap();
        assert!(!downstream_busy,"closed over-budget rows must not count as growth downstream busy");
    }

}
