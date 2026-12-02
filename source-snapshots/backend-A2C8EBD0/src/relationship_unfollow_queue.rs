use super::{claim_role, conflict, execution, manual_status, night_observation, preflight,
    prepare_inner, reconcile_inner, save_observation, sql, FollowBrowserRead, NightRead, ACCOUNT};
use crate::{ApiResult, App};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

const ACTOR: &str = "工作台取关班";
const ROLE: &str = "采集";
const LANE: &str = "x-unfollow";

fn request_scope(uid:&str)->String {format!("{LANE}:uid:{uid}:UserByScreenName")}

pub(crate) fn target_read_hold(c:&Connection,uid:&str)->ApiResult<Option<Value>> {
    crate::browser_work::held_exactly(c,ACCOUNT,&request_scope(uid))
}

pub(super) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_unfollow_queue(
        task INTEGER PRIMARY KEY REFERENCES relationship_cases(task), original_task INTEGER NOT NULL,
        original_observation INTEGER NOT NULL, uid TEXT NOT NULL, target TEXT NOT NULL,
        due_at TEXT NOT NULL, deadline TEXT NOT NULL, created_at TEXT NOT NULL,
        state TEXT NOT NULL, lease TEXT, claimed_at TEXT, claimed_until TEXT, navigation_at TEXT,
        finished_at TEXT, reason TEXT, detail TEXT, request_evidence TEXT
    );
    CREATE INDEX IF NOT EXISTS relationship_unfollow_due ON relationship_unfollow_queue(state,due_at,task);
    CREATE INDEX IF NOT EXISTS relationship_unfollow_episode ON relationship_unfollow_queue(original_observation);")?;
    Ok(())
}

pub(crate) fn enabled(c:&Connection)->rusqlite::Result<bool> {
    Ok(c.query_row("SELECT enabled FROM task_configs WHERE task='relationship_review'",[],|r|r.get(0))
        .optional()?.unwrap_or(false))
}

pub(super) fn exists(c:&Connection,id:i64)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE task=?1)",[id],|r|r.get(0))
}

pub(crate) fn active(c:&Connection,id:i64)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE task=?1 AND state IN ('queued','leased'))",
        [id],|r|r.get(0))
}

pub(crate) fn terminal_episode(c:&Connection,seq:i64)->rusqlite::Result<bool> {
    c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE original_observation=?1
        AND reason='already_not_following' AND state='not_submitted')",
        [seq],|r|r.get(0))
}

pub(super) fn confirm_reconciled(c:&Connection,id:i64,at:&str)->rusqlite::Result<()> {
    let changed=c.execute("UPDATE relationship_unfollow_queue SET state='confirmed',
        reason='relationship_readback_confirmed',finished_at=?2 WHERE task=?1 AND state='unknown'",params![id,at])?;
    if changed==1 {
        c.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[id])?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_reconciled',?2,?3)",
            params![id,ACTOR,at])?;
    }
    Ok(())
}

pub(super) fn view(c:&Connection,id:i64)->anyhow::Result<Option<Value>>{
    let mut row=c.query_row("SELECT q.original_task,q.original_observation,q.uid,q.due_at,q.deadline,
        q.claimed_at,q.finished_at,
        CASE WHEN a.confirmed_at IS NOT NULL THEN 'confirmed' ELSE q.state END,
        CASE WHEN a.confirmed_at IS NOT NULL AND q.state='unknown' THEN 'relationship_readback_confirmed' ELSE q.reason END,
        q.detail,q.request_evidence,q.navigation_at
        FROM relationship_unfollow_queue q LEFT JOIN relationship_manual_actions a ON a.task=q.task WHERE q.task=?1",
        [id],|r|{
            let requests:Option<String>=r.get(10)?;
            Ok(json!({"mode":"scheduled_unfollow_policy","original_task":r.get::<_,i64>(0)?,
                "original_observation":r.get::<_,i64>(1)?,"uid":r.get::<_,String>(2)?,"due_at":r.get::<_,String>(3)?,
                "deadline":r.get::<_,String>(4)?,"claimed_at":r.get::<_,Option<String>>(5)?,
                "finished_at":r.get::<_,Option<String>>(6)?,"state":r.get::<_,String>(7)?,
                "reason":r.get::<_,Option<String>>(8)?,"detail":r.get::<_,Option<String>>(9)?,
                "request_evidence":requests.and_then(|v|serde_json::from_str::<Value>(&v).ok()),
                "navigation_at":r.get::<_,Option<String>>(11)?}))
        }).optional()?;
    if let Some(v)=row.as_mut() {
        v["request_hold"]=json!(target_read_hold(c,v["uid"].as_str().unwrap_or_default())
            .map_err(|e|anyhow::anyhow!("{}",e.1))?);
    }
    Ok(row)
}

#[derive(PartialEq)]
pub(crate) struct Origin {
    pub(crate) observation:i64,
    task:i64,
    pub(crate) uid:String,
    target:String,
}

pub(crate) fn origin(c:&Connection,target:&str,task:Option<i64>,seq:Option<i64>)->rusqlite::Result<Option<Origin>> {
    let (Some(task),Some(observation))=(task,seq) else {return Ok(None)};
    let uid:Option<String>=c.query_row("SELECT a.uid
        FROM relationship_observations o JOIN relationship_manual_actions a ON a.task=o.task
        WHERE o.seq=?1 AND o.task=?2 AND o.account=?3 AND o.target=?4 AND o.outcome='followed_manually'
            AND a.intent='follow_candidate' AND a.account=o.account AND a.target=o.target AND a.confirmed_at IS NOT NULL",
        params![observation,task,ACCOUNT,target],|r|r.get(0)).optional()?;
    Ok(uid.filter(|v|!v.starts_with('0')&&(1..=24).contains(&v.len())&&v.bytes().all(|b|b.is_ascii_digit()))
        .map(|uid|Origin{observation,task,uid,target:target.into()}))
}

pub(crate) fn enqueue(c:&Connection,id:i64,original:&Origin,due:DateTime<Utc>,now:DateTime<Utc>)->anyhow::Result<&'static str>{
    // Called only by creation of a managed normal round, never by a queue backfill.
    let deadline=due+Duration::days(1);
    c.execute("INSERT INTO relationship_unfollow_queue
        (task,original_task,original_observation,uid,target,due_at,deadline,created_at,state)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'queued')",
        params![id,original.task,original.observation,original.uid,original.target,due.to_rfc3339(),
            deadline.to_rfc3339(),now.to_rfc3339()])?;
    Ok("queued_for_paired_chrome")
}

fn settle(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<()>{
    let at=now.to_rfc3339();
    c.execute("UPDATE relationship_unfollow_queue AS q SET
        state=CASE WHEN a.confirmed_at IS NOT NULL THEN 'confirmed' WHEN a.task IS NOT NULL THEN 'unknown' ELSE 'not_submitted' END,
        reason=CASE WHEN a.confirmed_at IS NOT NULL THEN 'relationship_readback_confirmed'
            WHEN a.task IS NOT NULL THEN 'result_pending'
            WHEN q.claimed_at IS NULL THEN 'expired_before_claim' ELSE 'lease_expired_without_intent' END,
        finished_at=?1,lease=NULL
        FROM relationship_unfollow_queue due LEFT JOIN relationship_manual_actions a ON due.task=a.task
        WHERE q.task=due.task AND ((q.state='queued' AND julianday(q.deadline)<=julianday(?1)) OR
          (q.state='leased' AND julianday(q.claimed_until)<=julianday(?1)))",[&at])?;
    c.execute("UPDATE role_work AS w SET state='received' WHERE w.state IN ('assigned','claimed')
        AND EXISTS(SELECT 1 FROM relationship_unfollow_queue q WHERE q.task=w.id AND q.finished_at=?1
            AND q.state IN ('confirmed','not_submitted','access_stop'))",[&at])?;
    c.execute("INSERT OR IGNORE INTO role_work_events
        SELECT task,'auto_unfollow_finish',?2,finished_at FROM relationship_unfollow_queue WHERE finished_at=?1",
        params![at,ACTOR])?;
    Ok(())
}

pub(crate) fn tick(app:&App)->anyhow::Result<()>{
    if !app.daily{return Ok(());}
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    settle(&tx,Utc::now())?;
    tx.commit()?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag="action",rename_all="snake_case",deny_unknown_fields)]
pub(crate) enum Command {
    Next,
    Navigate{task:i64,lease:String},
    Observe{task:i64,lease:String,night_read:NightRead},
    TargetRequestStop{task:i64,lease:String,evidence:Value},
    Begin{task:i64,lease:String,browser_evidence:FollowBrowserRead},
    Confirm{task:i64,lease:String,browser_evidence:FollowBrowserRead},
    Readback{task:i64,lease:String,night_read:NightRead},
    Finish{task:i64,lease:String,reason:String,#[serde(default)] detail:Option<String>,
        #[serde(default)] request_issues:Vec<Value>,#[serde(default)] stop:Option<Stop>,
        #[serde(default)] target_request_stop:Option<Value>},
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stop {reason:String,stop_evidence:Value}

pub(crate) async fn serve(
    State(app):State<Arc<App>>,headers:HeaderMap,Json(command):Json<Command>
)->ApiResult<Json<Value>>{
    crate::extension_jobs::require_paired(&app,&headers)?;
    if !app.daily{return Err(crate::invalid(StatusCode::FORBIDDEN,"取关派发仅在原日常工作台办理"));}
    let v=tokio::task::spawn_blocking(move||{
        let mut c=crate::connection(&app.db)?;
        dispatch(&mut c,&app.reader,command)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(v))
}

struct Job {
    task:i64, day:String, origin:Origin, due:String, until:String,
}

impl Job {
    fn context(&self)->Value{
        json!({"status":"awaiting_browser_observation","review":true,"task":self.task,"day":self.day,
            "account":ACCOUNT,"uid":self.origin.uid,"target":self.origin.target,
            "profile_url":format!("https://x.com/{}",self.origin.target)})
    }
    fn verify_origin(&self,c:&Connection)->ApiResult<()>{
        if origin(c,&self.origin.target,Some(self.origin.task),Some(self.origin.observation)).map_err(sql)?.as_ref()!=Some(&self.origin) {
            return Err(conflict("原关注流水或 UID 已变化"));
        }
        let changed:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations
            WHERE account=?1 AND target=?2 AND seq>?3 AND outcome IN
              ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown'))
            OR EXISTS(SELECT 1 FROM relationship_manual_actions a WHERE a.task<>?4 AND a.account=?1
              AND a.confirmed_at IS NULL AND (a.uid=?5 OR a.target=?2))",
            params![ACCOUNT,self.origin.target,self.origin.observation,self.task,self.origin.uid],|r|r.get(0)).map_err(sql)?;
        if changed{return Err(conflict("本对象的原关注周期或未决已变化"));}
        Ok(())
    }
}

fn leased(c:&Connection,id:i64,lease:&str)->ApiResult<Job>{
    let job=c.query_row("SELECT w.day,q.target,q.uid,q.original_task,q.original_observation,q.due_at,q.claimed_until
        FROM relationship_unfollow_queue q JOIN role_work w ON w.id=q.task
        WHERE q.task=?1 AND q.lease=?2 AND q.state='leased' AND julianday(q.claimed_until)>julianday('now') AND w.state='claimed'",
        params![id,lease],|r|Ok(Job{task:id,day:r.get(0)?,origin:Origin{target:r.get(1)?,uid:r.get(2)?,task:r.get(3)?,
            observation:r.get(4)?},due:r.get(5)?,until:r.get(6)?}))
        .optional().map_err(sql)?.ok_or_else(||conflict("取关原单无有效领取，已出手结果只对账"))?;
    claim_role(c,&job.day,id,ROLE,false)?;
    Ok(job)
}

fn guard(c:&Connection,job:&Job)->ApiResult<()>{
    execution::lane("unfollow_review").unwrap().check_switch(c)?;
    if crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some(){return Err(conflict("取关当前有访问停点"));}
    if let Some(stop)=target_read_hold(c,&job.origin.uid)?{
        return Err(conflict(&format!("此 UID 的主页关系请求停点 #{} 尚未恢复",stop["id"])));
    }
    job.verify_origin(c)
}

fn same_read(job:&Job,before:&Value,input:&FollowBrowserRead,now:DateTime<Utc>)->bool{
    input.account==ACCOUNT&&input.uid==job.origin.uid&&
        before["profile_url"]==input.profile_url&&input.viewer_relationship=="following"&&
        before["browser"]==json!({"tab_id":input.tab_id,"document_id":input.document_id})&&
        input.observed_at<=now+Duration::seconds(2)&&now-input.observed_at<=Duration::seconds(12)
}

fn close(c:&Connection,id:i64,state:&str,reason:&str,detail:Option<&str>,issues:&[Value],now:DateTime<Utc>)->rusqlite::Result<()>{
    let at=now.to_rfc3339();
    c.execute("UPDATE relationship_unfollow_queue SET state=?2,reason=?3,detail=?4,request_evidence=?5,
        finished_at=?6,lease=NULL WHERE task=?1 AND state IN ('queued','leased')",
        params![id,state,reason,detail,(!issues.is_empty()).then(||json!(issues).to_string()),at])?;
    if state!="unknown" {
        c.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state IN ('assigned','claimed')",[id])?;
    }
    c.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_finish',?2,?3)",params![id,ACTOR,at])?;
    Ok(())
}

fn next(c:&Connection,now:DateTime<Utc>)->ApiResult<Value>{
    let lane=execution::lane("unfollow_review").unwrap().view(c).map_err(sql)?;
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE state='leased')",[],|r|r.get(0)).map_err(sql)?;
    if busy||lane["enabled"]!=true||lane["local_spacing_until"].is_string()||
        crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() {
        return Ok(json!({"job":null}));
    }
    let jobs=c.prepare("SELECT q.task,w.day,q.target,q.uid,q.original_task,q.original_observation,q.due_at,q.deadline,w.state
        FROM relationship_unfollow_queue q JOIN role_work w ON w.id=q.task
        WHERE q.state='queued' AND julianday(q.due_at)<=julianday(?1) AND julianday(q.deadline)>julianday(?1)
        ORDER BY julianday(q.due_at),q.task LIMIT 16").map_err(sql)?
        .query_map([now.to_rfc3339()],|r|Ok((Job{task:r.get(0)?,day:r.get(1)?,
            origin:Origin{target:r.get(2)?,uid:r.get(3)?,task:r.get(4)?,observation:r.get(5)?},
            due:r.get(6)?,until:r.get(7)?},r.get::<_,String>(8)?))).map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
    for (mut job,role_state) in jobs{
        if role_state!="assigned" {
            // An existing claimed case is not the browser's to finish or re-adopt.
            c.execute("UPDATE relationship_unfollow_queue SET state='not_submitted',reason='role_state_changed',finished_at=?2
                WHERE task=?1",params![job.task,now.to_rfc3339()]).map_err(sql)?;
            continue;
        }
        if let Some(stop)=target_read_hold(c,&job.origin.uid)? {
            let detail=format!("此 UID 的主页关系请求停点 #{} 尚未恢复",stop["id"]);
            close(c,job.task,"not_submitted","target_profile_request_held",Some(&detail),&[],now).map_err(sql)?;
            continue;
        }
        match job.verify_origin(c) {
            Ok(())=>{}
            Err(crate::ApiError(StatusCode::CONFLICT,detail))=>{
                close(c,job.task,"not_submitted","original_relationship_changed",Some(&detail),&[],now).map_err(sql)?;
                continue;
            }
            Err(e)=>return Err(e),
        }
        if manual_status(c,job.task)?.is_some() {
            close(c,job.task,"unknown","result_pending",None,&[],now).map_err(sql)?;
            continue;
        }
        let lease:String=c.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(sql)?;
        let deadline=DateTime::parse_from_rfc3339(&job.until).map_err(anyhow::Error::from)?.with_timezone(&Utc);
        job.until=(now+Duration::seconds(75)).min(deadline).to_rfc3339();
        let stamp=now.to_rfc3339();
        c.execute("UPDATE role_work SET state='claimed' WHERE id=?1 AND state='assigned'",[job.task]).map_err(sql)?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_claim',?2,?3)",params![job.task,ACTOR,stamp]).map_err(sql)?;
        c.execute("UPDATE relationship_unfollow_queue SET state='leased',lease=?2,claimed_at=?3,claimed_until=?4
            WHERE task=?1 AND state='queued'",params![job.task,lease,stamp,job.until]).map_err(sql)?;
        let mut context=job.context();
        context["lease"]=json!(lease);
        return Ok(json!({"job":context}));
    }
    Ok(json!({"job":null}))
}

fn record_target_request_stop(c:&Connection,job:&Job,raw:&Value)->ApiResult<Option<Value>> {
    let issue=crate::growth_observation::safe_follow_request(raw);
    let reason=match issue["http_status"].as_u64() {
        Some(401)=>"login",Some(403)=>"forbidden",Some(429)=>"rate_limit",
        _=>return Err(conflict("没有可核对的目标主页关系请求限制")),
    };
    if issue["operation"]!="UserByScreenName"||issue["network"]["request_type"]!="page_api" {
        return Err(conflict("只有对应该 UID 的主页关系请求才能记录这个停点"));
    }
    if let Some(existing)=target_read_hold(c,&job.origin.uid)?{return Ok(Some(existing));}
    let scope=request_scope(&job.origin.uid);
    let (started,reported):(bool,bool)=c.query_row("SELECT navigation_at IS NOT NULL,
        EXISTS(SELECT 1 FROM firefox_effective_stops s WHERE s.task=q.task AND s.account=?2 AND s.scope=?3)
        FROM relationship_unfollow_queue q WHERE task=?1",params![job.task,ACCOUNT,scope],|r|Ok((r.get(0)?,r.get(1)?)))
        .map_err(sql)?;
    if !started {return Err(conflict("原单未向目标页导航，不能报告目标请求停点"));}
    if reported {return Ok(None);}
    crate::browser_work::record_observed_stop(c,ACCOUNT,job.task,reason,&scope,
        "x_unfollow_target_profile_request","Chrome 本对象主页关系请求受限",&issue)?;
    target_read_hold(c,&job.origin.uid)
}

fn dispatch(c:&mut Connection,reader:&Path,command:Command)->ApiResult<Value>{
    let now=Utc::now();
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    settle(&tx,now).map_err(sql)?;
    let result=match command {
        Command::Next=>next(&tx,now)?,
        Command::Navigate{task,lease}=>{
            let j=leased(&tx,task,&lease)?;
            guard(&tx,&j)?;
            let changed=tx.execute("UPDATE relationship_unfollow_queue SET navigation_at=?2
                WHERE task=?1 AND navigation_at IS NULL",params![task,now.to_rfc3339()]).map_err(sql)?;
            json!({"allowed":changed==1})
        }
        Command::Observe{task,lease,night_read}=>{
            let j=leased(&tx,task,&lease)?;
            let navigated:bool=tx.query_row("SELECT navigation_at IS NOT NULL FROM relationship_unfollow_queue WHERE task=?1",
                [task],|r|r.get(0)).map_err(sql)?;
            if !navigated || manual_status(&tx,task)?.is_some() || crate::growth_observation::case_readback(&tx,task)?.is_some(){
                return Err(conflict("原单已有观察或意图，不重复写入"));
            }
            let v=night_observation(&j.context(),task,ACTOR,night_read)?;
            save_observation(&tx,&j.day,task,ACTOR,&v,"night-chrome")?;
            v
        }
        Command::TargetRequestStop{task,lease,evidence}=>{
            let j=leased(&tx,task,&lease)?;
            json!({"status":"target_request_stop_recorded","stop":record_target_request_stop(&tx,&j,&evidence)?})
        }
        Command::Begin{task,lease,browser_evidence}=>{
            let j=leased(&tx,task,&lease)?;
            guard(&tx,&j)?;
            let before=crate::growth_observation::case_readback(&tx,task)?.unwrap_or_default();
            if manual_status(&tx,task)?.is_some()||before["source"]!="workbench_chrome_night_review"||
                before["observer"]!=ACTOR||!same_read(&j,&before,&browser_evidence,now){
                return Err(conflict("原单已登记意图，或当前文档、对象及关系不一致"));
            }
            prepare_inner(&tx,reader,&j.day,task,ROLE,before,"chrome_unfollow_round",Some(json!({
                "actor":ACTOR,"source":"scheduled_unfollow_policy","original_observation":j.origin.observation,
                "round_due":j.due,"scheduled_claim_expires_at":j.until
            })))?
        }
        Command::Confirm{task,lease,browser_evidence}=>{
            let j=leased(&tx,task,&lease)?;
            guard(&tx,&j)?;
            let action=manual_status(&tx,task)?.ok_or_else(||conflict("缺本单取关意图"))?;
            if action["status"]!="pending_reconciliation"||action["execution_config_at_intent"]["mode"]!="chrome_unfollow_round"||
                action["actor"]!=ROLE||!same_read(&j,&action["before"],&browser_evidence,now) {
                return Err(conflict("原意图、同一 UID 或确认窗前态不再匹配"));
            }
            preflight(&tx,reader,task,&action["before"])?;
            let changed=tx.execute("UPDATE relationship_manual_actions
                SET decision_evidence=json_set(decision_evidence,'$.chrome_unfollow_confirmation_requested_at',?2)
                WHERE task=?1 AND confirmed_at IS NULL
                  AND julianday(json_extract(decision_evidence,'$.handoff.evidence_valid_until'))>julianday(?2)
                  AND json_type(decision_evidence,'$.chrome_unfollow_confirmation_requested_at') IS NULL",
                params![task,now.to_rfc3339()]).map_err(sql)?;
            json!({"status":if changed==1{"confirmation_allowed"}else{"reconciliation_only"},"intent_id":task})
        }
        Command::Readback{task,lease,night_read}=>{
            let j=leased(&tx,task,&lease)?;
            let read=night_observation(&j.context(),task,ACTOR,night_read)?;
            reconcile_inner(&tx,&j.day,task,ROLE,read)?
        }
        Command::Finish{task,lease,reason,detail,request_issues,stop,target_request_stop}=>{
            let j=leased(&tx,task,&lease)?;
            if let Some(evidence)=target_request_stop {
                record_target_request_stop(&tx,&j,&evidence)?;
            }
            if reason.is_empty()||reason.len()>70||!reason.bytes().all(|b|b.is_ascii_lowercase()||b==b'_'){
                return Err(conflict("缺本次办理的实际结束原因"));
            }
            let mut issues=request_issues.iter().take(12).map(crate::growth_observation::safe_follow_request)
                .filter(|v|!v.is_null()).collect::<Vec<_>>();
            if let Some(s)=stop {
                if !matches!(s.reason.as_str(),"login"|"challenge"|"forbidden"|"rate_limit") {
                    return Err(conflict("未知页面停点"));
                }
                let evidence=crate::growth_observation::safe_follow_request(&s.stop_evidence);
                let code=match s.reason.as_str(){"login"=>401,"forbidden"=>403,"rate_limit"=>429,_=>0};
                let document=evidence["network"]["request_type"]=="document"&&evidence["http_status"]==code;
                let page=evidence["visible_notice"].is_string()||s.reason=="login"||s.reason=="challenge";
                if (document||page)&&crate::browser_work::held_for(&tx,ACCOUNT,LANE)?.is_none(){
                    crate::browser_work::record_observed_stop(&tx,ACCOUNT,task,&s.reason,LANE,
                        "x_unfollow_profile_chrome","Chrome 取关单观察到页面停点",&evidence)?;
                }
                if !evidence.is_null(){issues.push(evidence);}
            }
            let action=manual_status(&tx,task)?;
            let state=if action.as_ref().is_some_and(|v|v["status"]=="confirmed"){"confirmed"}
                else if action.is_some(){"unknown"}else if reason=="access_stop"{"access_stop"}else{"not_submitted"};
            let detail=detail.map(|v|v.chars().take(240).collect::<String>());
            close(&tx,task,state,&reason,detail.as_deref(),&issues,now).map_err(sql)?;
            json!({"status":state})
        }
    };
    tx.commit().map_err(sql)?;
    Ok(result)
}
