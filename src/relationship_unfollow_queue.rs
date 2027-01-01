use super::{at_or_before, claim_role, commit_prepare, conflict, execution, manual_status, night_observation,
    plan_prepare_inner, preflight, reconcile_inner, save_observation, sql, FollowBrowserRead, NightRead, ACCOUNT};
use crate::{ApiResult, App};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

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
    CREATE INDEX IF NOT EXISTS relationship_unfollow_episode ON relationship_unfollow_queue(original_observation);
    CREATE INDEX IF NOT EXISTS relationship_unfollow_uid ON relationship_unfollow_queue(uid,task);")?;
    // retry_count marks how many times a transiently failed job was requeued.
    // SQLite predates ALTER TABLE ADD COLUMN IF NOT EXISTS, so check pragma first.
    let columns=c.prepare("PRAGMA table_info(relationship_unfollow_queue)")?
        .query_map([],|r|r.get::<_,String>(1))?.collect::<Result<Vec<_>,_>>()?;
    if !columns.iter().any(|n|n=="retry_count"){
        c.execute("ALTER TABLE relationship_unfollow_queue ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0",[])?;
    }
    if !columns.iter().any(|n|n=="origin_kind"){
        c.execute("ALTER TABLE relationship_unfollow_queue ADD COLUMN origin_kind TEXT NOT NULL DEFAULT 'manual_follow'",[])?;
    }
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

// The (original_task, original_observation) follow-fact chain pointer carried by
// a queued unfollow case, or None for cases that never entered the queue. The
// preflight eligibility gate anchors on this chain rather than on the case id
// appearing in any round body, so re-injected and requeued jobs stay eligible.
pub(crate) fn origin_chain(c:&Connection,id:i64)->rusqlite::Result<Option<(i64,i64,String)>>{
    c.query_row("SELECT original_task,original_observation,coalesce(origin_kind,'manual_follow') FROM relationship_unfollow_queue WHERE task=?1",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get::<_,String>(2)?))).optional()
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
        CASE WHEN a.confirmed_at IS NOT NULL AND COALESCE(q.reason,'')<>'confirm_not_dispatched' THEN 'confirmed' ELSE q.state END,
        CASE WHEN a.confirmed_at IS NOT NULL AND q.state='unknown' THEN 'relationship_readback_confirmed' ELSE q.reason END,
        q.detail,q.request_evidence,q.navigation_at
        FROM relationship_unfollow_queue q LEFT JOIN relationship_manual_actions a ON a.task=q.task WHERE q.task=?1",
        [id],|r|{
            let requests:Option<String>=r.get(10)?;
            let due_at=r.get::<_,String>(3)?;
            let deadline=r.get::<_,String>(4)?;
            Ok(json!({"mode":"scheduled_unfollow_policy","original_task":r.get::<_,i64>(0)?,
                "original_observation":r.get::<_,i64>(1)?,"uid":r.get::<_,String>(2)?,
                "due_at":due_at,"due_at_beijing":crate::content_gates::beijing_rfc3339(Some(&due_at)),
                "deadline":deadline,"deadline_beijing":crate::content_gates::beijing_rfc3339(Some(&deadline)),
                "claimed_at":r.get::<_,Option<String>>(5)?,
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
    pub(crate) task:i64,
    pub(crate) uid:String,
    target:String,
    scan:bool,
}

pub(crate) fn scan_origin(scan_run:i64,scan_entry:i64,uid:&str,target:&str)->Origin {
    Origin{observation:scan_entry,task:scan_run,uid:uid.into(),target:target.into(),scan:true}
}

pub(crate) fn origin(c:&Connection,target:&str,task:Option<i64>,seq:Option<i64>)->rusqlite::Result<Option<Origin>> {
    let (Some(task),Some(observation))=(task,seq) else {return Ok(None)};
    let uid:Option<String>=c.query_row("SELECT a.uid
        FROM relationship_observations o JOIN relationship_manual_actions a ON a.task=o.task
        WHERE o.seq=?1 AND o.task=?2 AND o.account=?3 AND o.target=?4 AND o.outcome='followed_manually'
            AND a.intent='follow_candidate' AND a.account=o.account AND a.target=o.target AND a.confirmed_at IS NOT NULL",
        params![observation,task,ACCOUNT,target],|r|r.get(0)).optional()?;
    Ok(uid.filter(|v|!v.starts_with('0')&&(1..=24).contains(&v.len())&&v.bytes().all(|b|b.is_ascii_digit()))
        .map(|uid|Origin{observation,task,uid,target:target.into(),scan:false}))
}

pub(crate) fn enqueue(c:&Connection,id:i64,original:&Origin,due:DateTime<Utc>,now:DateTime<Utc>)->anyhow::Result<&'static str>{
    // Called only by creation of a managed normal round, never by a queue backfill.
    if c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue q WHERE q.uid=?1
        AND NOT (q.state='not_submitted' AND q.reason='confirm_not_dispatched'))",
        [&original.uid],|r|r.get::<_,bool>(0))? {
        return Ok("existing_uid");
    }
    let deadline=due+Duration::days(1);
    c.execute("INSERT INTO relationship_unfollow_queue
        (task,original_task,original_observation,uid,target,due_at,deadline,created_at,state,origin_kind)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'queued','manual_follow')",
        params![id,original.task,original.observation,original.uid,original.target,due.to_rfc3339(),
            deadline.to_rfc3339(),now.to_rfc3339()])?;
    Ok("queued_for_paired_chrome")
}

pub(crate) fn enqueue_scan(c:&Connection,id:i64,original:&Origin,due:DateTime<Utc>,now:DateTime<Utc>)->anyhow::Result<()> {
    if !original.scan {return Err(anyhow::anyhow!("扫描来源取关必须使用扫描台账证据"));}
    let deadline=due+Duration::days(1);
    c.execute("INSERT INTO relationship_unfollow_queue
        (task,original_task,original_observation,uid,target,due_at,deadline,created_at,state,origin_kind)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'queued','following_scan')",
        params![id,original.task,original.observation,original.uid,original.target,due.to_rfc3339(),
            deadline.to_rfc3339(),now.to_rfc3339()])?;
    Ok(())
}

// 入队按 UID 幂等：已有行时不再创建新 task。活跃或已产生事实的行保持原状；
// 未提交行原地回到 queued 并累计 retry_count，保留原 task 与 request_evidence。
// 返回 (task, execution, requeued_existing)。
pub(crate) fn reuse_by_uid(c:&Connection,original:&Origin,due:DateTime<Utc>,now:DateTime<Utc>)
    ->anyhow::Result<Option<(i64,&'static str,bool)>>{
    let existing:Option<(i64,String)>=c.query_row(
        "SELECT task,state FROM relationship_unfollow_queue q WHERE q.uid=?1
         AND NOT (q.state='not_submitted' AND q.reason='confirm_not_dispatched')
         ORDER BY CASE WHEN state IN ('queued','leased') THEN 0 WHEN state='confirmed' THEN 1
             WHEN state='unknown' THEN 2 ELSE 3 END,task DESC LIMIT 1",
        [&original.uid],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let Some((task,state))=existing else{return Ok(None);};
    if matches!(state.as_str(),"queued"|"leased"){
        return Ok(Some((task,"already_queued",false)));
    }
    if state=="confirmed"{return Ok(Some((task,"already_confirmed",false)));}
    if state=="unknown"{return Ok(Some((task,"already_unknown",false)));}
    if state!="not_submitted"{return Ok(Some((task,"existing_terminal",false)));}
    let deadline=due+Duration::days(1);
    let stamp=now.to_rfc3339();
    let changed=c.execute(
        "UPDATE relationship_unfollow_queue SET original_task=?2,original_observation=?3,
            uid=?4,target=?5,due_at=?6,deadline=?7,state='queued',lease=NULL,claimed_at=NULL,
            claimed_until=NULL,navigation_at=NULL,finished_at=NULL,reason=NULL,detail=NULL,
            retry_count=retry_count+1,origin_kind=?8
         WHERE task=?1 AND state='not_submitted'",
        params![task,original.task,original.observation,&original.uid,&original.target,
            due.to_rfc3339(),deadline.to_rfc3339(),if original.scan{"following_scan"}else{"manual_follow"}])?;
    if changed==0{
        return Ok(Some((task,"requeue_raced",false)));
    }
    c.execute("UPDATE role_work SET state='assigned'
        WHERE id=?1 AND state IN ('received','delivered')",[task])?;
    c.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_requeue_uid',?2,?3)",
        params![task,ACTOR,stamp])?;
    Ok(Some((task,"requeued_same_uid",true)))
}

fn settle(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<()>{
    let at=now.to_rfc3339();
    // 逐行判定：租约超时且无平台事实的死单在三修单口径下走有限重试（重入队），
    // 而非一锤 not_submitted。过 deadline 未领取的单维持原终态。
    struct Due{task:i64,claimed:bool,confirmed:bool,acted:bool}
    let due_rows={
        let mut rows=c.prepare("SELECT due.task,due.claimed_at IS NOT NULL,
            a.confirmed_at IS NOT NULL,a.task IS NOT NULL
            FROM relationship_unfollow_queue due LEFT JOIN relationship_manual_actions a ON due.task=a.task
            WHERE (due.state='queued' AND julianday(due.deadline)<=julianday(?1)) OR
              (due.state='leased' AND julianday(due.claimed_until)<=julianday(?1))")?;
        let collected=rows.query_map([&at],|r|Ok(Due{task:r.get(0)?,claimed:r.get(1)?,confirmed:r.get(2)?,acted:r.get(3)?}))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        collected
    };
    for row in &due_rows{
        if !row.confirmed&&!row.acted&&row.claimed
            &&requeue_instead(c,row.task,"lease_expired_without_intent",None,None,now)? {
            continue;
        }
        let (state,reason)=if row.confirmed{("confirmed","relationship_readback_confirmed")}
            else if row.acted{("unknown","result_pending")}
            else if !row.claimed{("not_submitted","expired_before_claim")}
            else{("not_submitted","lease_expired_without_intent")};
        c.execute("UPDATE relationship_unfollow_queue SET state=?2,reason=?3,finished_at=?4,lease=NULL WHERE task=?1",
            params![row.task,state,reason,at])?;
    }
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
    let now=Utc::now();
    let needed={
        let reader=crate::connection_read(&app.db)?;
        cleanup_needed(&reader,now)?
    };
    if !needed{return Ok(());}
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    settle(&tx,now)?;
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
        #[serde(default)] target_request_stop:Option<Value>,
        #[serde(default)] execution_trace:Option<Value>},
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stop {reason:String,stop_evidence:Value}

pub(crate) async fn serve(
    State(app):State<Arc<App>>,headers:HeaderMap,Json(command):Json<Command>
)->ApiResult<Json<Value>>{
    crate::extension_jobs::require_paired(&app,&headers)?;
    if !app.daily{return Err(crate::invalid(StatusCode::FORBIDDEN,"取关派发仅在原日常工作台办理"));}
    let v=crate::pool::spawn_blocking(move||{
        let action=match &command {
            Command::Next=>"next",Command::Navigate{..}=>"navigate",Command::Observe{..}=>"observe",
            Command::TargetRequestStop{..}=>"target_request_stop",Command::Begin{..}=>"begin",
            Command::Confirm{..}=>"confirm",Command::Readback{..}=>"readback",Command::Finish{..}=>"finish",
        };
        let _write_role=crate::pool::enter_http_write_role(
            format!("POST /api/relationship-unfollow-dispatch/{action}"));
        match command {
            Command::Next=>serve_next(&app),
            Command::Begin{task,lease,browser_evidence}=>
                serve_begin(&app,task,&lease,browser_evidence),
            Command::Confirm{task,lease,browser_evidence}=>
                serve_confirm(&app,task,&lease,browser_evidence),
            other=>{
                settle_unfollow_if_due(&app,Utc::now())?;
                let mut c=crate::connection(&app.db)?;
                dispatch(&mut c,other)
            }
        }
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(v))
}

fn serve_begin(app:&App,task:i64,lease:&str,browser_evidence:FollowBrowserRead)->ApiResult<Value>{
    settle_unfollow_if_due(app,Utc::now())?;
    let plan={
        let reader=crate::connection_read(&app.db)?;
        let job=leased(&reader,task,lease)?;
        guard(&reader,&job)?;
        let before=crate::growth_observation::case_readback(&reader,task)?.unwrap_or_default();
        if manual_status(&reader,task)?.is_some()||before["source"]!="workbench_chrome_night_review"||
            before["observer"]!=ACTOR||!same_read(&job,&before,&browser_evidence,Utc::now()){
            return Err(conflict("原单已登记意图，或当前文档、对象及关系不一致"));
        }
        plan_prepare_inner(&reader,&app.reader,&job.day,task,ROLE,before,"chrome_unfollow_round",Some(json!({
            "actor":ACTOR,"source":"scheduled_unfollow_policy","original_observation":job.origin.observation,
            "round_due":job.due,"scheduled_claim_expires_at":job.until,
            "origin_kind":if job.origin.scan{"following_scan"}else{"manual_follow"},
            "scan_run_id":job.origin.scan.then_some(job.origin.task),
            "scan_entry_id":job.origin.scan.then_some(job.origin.observation)
        })))?
    };
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_unfollow_queue.begin_commit");
    let job=leased(&tx,task,lease)?;
    guard(&tx,&job)?;
    if manual_status(&tx,task)?.is_some(){return Err(conflict("原单已有意图，只能对账"));}
    let result=commit_prepare(&tx,&plan)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(result)
}

fn serve_confirm(app:&App,task:i64,lease:&str,browser_evidence:FollowBrowserRead)->ApiResult<Value>{
    let now=Utc::now();
    settle_unfollow_if_due(app,now)?;
    {
        let reader=crate::connection_read(&app.db)?;
        let job=leased(&reader,task,lease)?;
        guard(&reader,&job)?;
        let action=manual_status(&reader,task)?.ok_or_else(||conflict("缺本单取关意图"))?;
        if action["status"]!="pending_reconciliation"||action["execution_config_at_intent"]["mode"]!="chrome_unfollow_round"||
            action["actor"]!=ROLE||!same_read(&job,&action["before"],&browser_evidence,now) {
            return Err(conflict("原意图、同一 UID 或确认窗前态不再匹配"));
        }
        // 外部保护表/legacy 核验只在读池执行；写事务只复核原单与意图仍是同一版。
        preflight(&reader,&app.reader,task,&action["before"])?;
    }
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_unfollow_queue.confirm_commit");
    let job=leased(&tx,task,lease)?;
    guard(&tx,&job)?;
    let action=manual_status(&tx,task)?.ok_or_else(||conflict("缺本单取关意图"))?;
    if action["status"]!="pending_reconciliation"||action["execution_config_at_intent"]["mode"]!="chrome_unfollow_round"||
        action["actor"]!=ROLE||!same_read(&job,&action["before"],&browser_evidence,now) {
        return Err(conflict("原意图、同一 UID 或确认窗前态不再匹配"));
    }
    let changed=tx.execute("UPDATE relationship_manual_actions
        SET decision_evidence=json_set(decision_evidence,'$.chrome_unfollow_confirmation_requested_at',?2)
        WHERE task=?1 AND confirmed_at IS NULL
          AND julianday(json_extract(decision_evidence,'$.handoff.evidence_valid_until'))>julianday(?2)
          AND json_type(decision_evidence,'$.chrome_unfollow_confirmation_requested_at') IS NULL",
        params![task,now.to_rfc3339()]).map_err(sql)?;
    let result=json!({"status":if changed==1{"confirmation_allowed"}else{"reconciliation_only"},"intent_id":task});
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(result)
}

fn cleanup_needed(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<bool>{
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue
          WHERE (state='queued' AND julianday(deadline)<=julianday(?1))
             OR (state='leased' AND julianday(claimed_until)<=julianday(?1)))",
        [now.to_rfc3339()],|r|r.get(0),
    )
}

fn settle_unfollow_if_due(app:&App,now:DateTime<Utc>)->ApiResult<()>{
    let needed={
        let reader=crate::connection_read(&app.db)?;
        cleanup_needed(&reader,now).map_err(sql)?
    };
    if !needed{return Ok(());}
    let _cleanup_role=crate::pool::enter_http_write_role(
        "POST /api/relationship-unfollow-dispatch/settle");
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_unfollow_queue.settle");
    settle(&tx,now).map_err(sql)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(())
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
        if self.origin.scan {
            if !super::following_scan::scan_origin_still_valid(c,self.origin.task,self.origin.observation,
                &self.origin.target,&self.origin.uid,self.task).map_err(sql)? {
                return Err(conflict("扫描台账或较新扫描证据已不再支持取关"));
            }
            if let Some(block)=super::following_scan::cleanup::scan_execution_block(c,&self.origin.uid).map_err(sql)? {
                return Err(conflict(block));
            }
        } else if origin(c,&self.origin.target,Some(self.origin.task),Some(self.origin.observation)).map_err(sql)?.as_ref()!=Some(&self.origin) {
            return Err(conflict("原关注流水或 UID 已变化"));
        }
        // 超龄死单的挂起人工动作不再拦截新单(unf349 修复):与扫描播种闸 has_conflict
        // 同一豁免形状——原属取关队列行已过 deadline 且非活跃态的动作视为死单遗物,
        // 否则旧 unknown 单的存在本身就会让每一张重扫新单在领单即死,修复形同虚设。
        let observation_changed:bool=if self.origin.scan {
            c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations o
                JOIN relationship_following_scan_entries e ON e.id=?3
                WHERE o.account=?1 AND o.target=?2 AND julianday(o.at)>julianday(e.scanned_at)
                  AND o.outcome IN ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown'))",
                params![ACCOUNT,self.origin.target,self.origin.observation],|r|r.get(0)).map_err(sql)?
        } else {
            c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations
                WHERE account=?1 AND target=?2 AND seq>?3 AND outcome IN
                  ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown'))",
                params![ACCOUNT,self.origin.target,self.origin.observation],|r|r.get(0)).map_err(sql)?
        };
        let manual_pending:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_manual_actions a
            WHERE a.task<>?2 AND a.account=?1 AND a.confirmed_at IS NULL
              AND (a.uid=?3 OR a.target=?4)
              AND NOT EXISTS(SELECT 1 FROM relationship_unfollow_queue dead WHERE dead.task=a.task
                  AND dead.state NOT IN ('queued','leased') AND julianday(dead.deadline)<julianday('now')))",
            params![ACCOUNT,self.task,self.origin.uid,self.origin.target],|r|r.get(0)).map_err(sql)?;
        if observation_changed||manual_pending{return Err(conflict("本对象的原关系周期或未决已变化"));}
        Ok(())
    }
}

fn leased(c:&Connection,id:i64,lease:&str)->ApiResult<Job>{
    let job=c.query_row("SELECT w.day,q.target,q.uid,q.original_task,q.original_observation,q.due_at,q.claimed_until,
        coalesce(q.origin_kind,'manual_follow')='following_scan'
        FROM relationship_unfollow_queue q JOIN role_work w ON w.id=q.task
        WHERE q.task=?1 AND q.lease=?2 AND q.state='leased' AND julianday(q.claimed_until)>julianday('now') AND w.state='claimed'",
        params![id,lease],|r|Ok(Job{task:id,day:r.get(0)?,origin:Origin{target:r.get(1)?,uid:r.get(2)?,task:r.get(3)?,
            observation:r.get(4)?,scan:r.get(7)?},due:r.get(5)?,until:r.get(6)?}))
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

fn issue_confirm_dispatch<'a>(issues: &'a [Value]) -> Option<&'a str> {
    issues
        .iter()
        .rev()
        .filter_map(|issue| issue.get("execution_trace"))
        .next()
        .and_then(|trace| trace.get("confirm_dispatch"))
        .and_then(Value::as_str)
}

fn stored_confirm_dispatch(raw: Option<&str>) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw?).ok()?;
    if let Some(entries) = parsed.as_array() {
        entries
            .iter()
            .rev()
            .filter_map(|entry| entry.get("execution_trace"))
            .next()
            .and_then(|trace| trace.get("confirm_dispatch"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        let trace = parsed.get("execution_trace").unwrap_or(&parsed);
        trace
            .get("confirm_dispatch")
            .and_then(Value::as_str)
            .map(str::to_owned)
    }
}

fn close(
    c: &Connection,
    id: i64,
    state: &str,
    reason: &str,
    detail: Option<&str>,
    issues: &[Value],
    now: DateTime<Utc>,
) -> rusqlite::Result<String> {
    let at = now.to_rfc3339();
    // confirm_dispatch=not_dispatched 是扩展侧对「确认按钮从未点出去」的正证据：
    // 未执行不是未知，不能再按 unknown/result_pending 永久压住下一班。
    let not_dispatched = state == "unknown"
        && reason == "result_pending"
        && issue_confirm_dispatch(issues) == Some("not_dispatched");
    let state = if not_dispatched {
        "not_submitted"
    } else {
        state
    };
    let reason = if not_dispatched {
        "confirm_not_dispatched"
    } else {
        reason
    };
    // 重试链的证据必须保留：终态落账时把本attempt的issues缀在既有证据之后,
    // 单次attempt无新证据时不清空重试阶段已落库的现场。
    let evidence = accumulate_evidence(c, id, issues)?;
    c.execute(
        "UPDATE relationship_unfollow_queue SET state=?2,reason=?3,detail=?4,request_evidence=?5,
        finished_at=?6,lease=NULL WHERE task=?1 AND state IN ('queued','leased')",
        params![id, state, reason, detail, evidence, at],
    )?;
    if state != "unknown" {
        c.execute(
            "UPDATE role_work SET state='received' WHERE id=?1 AND state IN ('assigned','claimed')",
            [id],
        )?;
    }
    if not_dispatched {
        let target: String = c.query_row(
            "SELECT target FROM relationship_unfollow_queue WHERE task=?1",
            [id],
            |r| r.get(0),
        )?;
        c.execute("UPDATE relationship_manual_actions SET confirmed_at=?2 WHERE task=?1 AND confirmed_at IS NULL",
            params![id,at])?;
        let audit=json!({"confirm_dispatch":"not_dispatched","prior_state":"unknown","prior_reason":"result_pending",
            "text":"执行迹证明取关确认按钮未派发，本单按未执行结案；对象可进入下一班重新派单"}).to_string();
        c.execute("INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
            VALUES(?1,?2,?3,'unfollow_confirm_not_dispatched',?4,'no_action',?5,?6)",
            params![id,ACCOUNT,target,ACTOR,at,audit])?;
    }
    c.execute(
        "INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_finish',?2,?3)",
        params![id, ACTOR, at],
    )?;
    Ok(state.to_string())
}

// 存量 unknown/result_pending 死单的正式平账入口。只接受执行迹末条明确写出
// confirm_dispatch=not_dispatched 的行；缺字段、acknowledged、unknown 或其他证据不足
// 形状一律 409 保持 unknown，绝不重放。结案本身是纯服务端记账：queue 进终态、
// 挂起意图结清、role_work 出 open，并写唯一审计行；重复调用幂等返回 repeated。
pub(crate) fn reconcile_confirm_not_dispatched(
    c: &mut Connection,
    id: i64,
    actor: &str,
) -> ApiResult<Value> {
    let actor = actor.trim();
    if actor.is_empty() {
        return Err(conflict("请声明平账办理人"));
    }
    if actor != "CEO" && actor != ROLE {
        return Err(conflict("请由原办理岗或 CEO 办理平账"));
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let row = tx
        .query_row(
            "SELECT q.state,q.reason,q.uid,q.target,q.request_evidence,a.confirmed_at
        FROM relationship_unfollow_queue q LEFT JOIN relationship_manual_actions a ON a.task=q.task
        WHERE q.task=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?;
    let Some((state, prior_reason, uid, target, stored_evidence, manual_confirmed)) = row else {
        return Err(conflict("这张单不在取关队列里"));
    };
    if state == "not_submitted" && prior_reason.as_deref() == Some("confirm_not_dispatched") {
        tx.commit().map_err(sql)?;
        return Ok(
            json!({"status":"confirm_not_dispatched_reconciled","task":id,"repeated":true,
            "state":"not_submitted","reason":"confirm_not_dispatched","uid":uid,"target":target}),
        );
    }
    if state != "unknown" || prior_reason.as_deref() != Some("result_pending") {
        return Err(conflict(
            "只有 unknown/result_pending 的取关死单可按未派发结案",
        ));
    }
    if manual_confirmed.is_some() {
        return Err(conflict(
            "本单人工/自动意图已结清，证据互相矛盾，保持 unknown 不得重放",
        ));
    }
    if stored_confirm_dispatch(stored_evidence.as_deref()) != Some("not_dispatched".to_string()) {
        return Err(conflict(
            "执行迹缺少 confirm_dispatch=not_dispatched，证据不足，保持 unknown 不得重放",
        ));
    }
    let stamp = Utc::now().to_rfc3339();
    let changed = tx
        .execute(
            "UPDATE relationship_unfollow_queue SET state='not_submitted',
        reason='confirm_not_dispatched',finished_at=COALESCE(finished_at,?2),lease=NULL
        WHERE task=?1 AND state='unknown'",
            params![id, stamp],
        )
        .map_err(sql)?;
    if changed != 1 {
        return Err(conflict("取关原单已被并发改变"));
    }
    let manual_closed = tx
        .execute(
            "UPDATE relationship_manual_actions SET confirmed_at=?2
        WHERE task=?1 AND confirmed_at IS NULL",
            params![id, stamp],
        )
        .map_err(sql)?
        > 0;
    tx.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state IN ('assigned','claimed','delivered')",
        [id]).map_err(sql)?;
    let audit=json!({"confirm_dispatch":"not_dispatched","prior_state":"unknown","prior_reason":"result_pending",
        "manual_action_closed":manual_closed,
        "text":"存量执行迹证明取关确认按钮未派发，经正式入口按未执行结案；对象可进入下一班重新派单"}).to_string();
    tx.execute("INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
        VALUES(?1,?2,?3,'unfollow_confirm_not_dispatched',?4,'no_action',?5,?6)",
        params![id,ACCOUNT,target,actor,stamp,audit]).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(
        json!({"status":"confirm_not_dispatched_reconciled","task":id,"repeated":false,
        "state":"not_submitted","reason":"confirm_not_dispatched","uid":uid,"target":target,
        "manual_action_closed":manual_closed,"reconciled_at":stamp}),
    )
}

// Concatenate previously stored evidence entries with this attempt's issues.
// Both sides are JSON arrays of the same shape; the trace object travels as one entry.
fn accumulate_evidence(c:&Connection,id:i64,issues:&[Value])->rusqlite::Result<Option<String>>{
    let prior:Option<String>=c.query_row("SELECT request_evidence FROM relationship_unfollow_queue WHERE task=?1",
        [id],|r|r.get(0)).optional()?.flatten();
    let mut all:Vec<Value>=prior.as_deref()
        .and_then(|v|serde_json::from_str::<Vec<Value>>(v).ok()).unwrap_or_default();
    if all.is_empty()&&issues.is_empty(){
        return Ok(prior);
    }
    all.extend(issues.iter().cloned());
    Ok(Some(json!(all).to_string()))
}

// 站主 12-13 亲批三修单改动二：冻结/水合类失败不再一单定终身。以下 reason
// 全是「页面或账号没读出来」型失败，不是平台给出的业务事实,重试安全。
fn retryable_unconfirmed(reason:&str)->bool{
    matches!(reason,"account_unconfirmed"|"profile_unconfirmed"|"document_unconfirmed"|
        "uid_unconfirmed"|"lease_expired_without_intent"|"unfollow_control_unconfirmed"|
        // 服务端应答不可读/非 JSON（网络断、extractor 纯文本拒答）：请求未进
        // 业务层，服务端状态未变，重试安全。区别于 workbench_rejected——那是服务端
        // 给出了结构化业务拒绝，照旧终态。
        "server_reply_unknown")
}

// retry_count 0 -> one retry after 5 minutes. A second look at the same
// unconfirmed page had no confirmed outcomes in production and only reopened
// the same dead end; the first retry remains because it still recovers real
// transient failures.
const MAX_UNFOLLOW_RETRIES:i64=1;

// Requeue a transiently failed job instead of writing a terminal state, when it
// has retry budget left and its deadline can still cover the backoff plus a
// fresh lease. Returns true when the row was requeued.
fn requeue_instead(c:&Connection,id:i64,reason:&str,last_detail:Option<&str>,evidence:Option<&str>,
    now:DateTime<Utc>)->rusqlite::Result<bool>{
    let row=c.query_row("SELECT retry_count,deadline,request_evidence FROM relationship_unfollow_queue WHERE task=?1",
        [id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
    let Some((retries,deadline,prior_evidence))=row else{return Ok(false);};
    if retries>=MAX_UNFOLLOW_RETRIES{return Ok(false);}
    let backoff_minutes=(retries+1)*5;
    let deadline=match DateTime::parse_from_rfc3339(&deadline){
        Ok(d)=>d.with_timezone(&Utc),
        Err(_)=>return Ok(false),
    };
    // The deadline must cover the backoff, a fresh lease (75s) and a margin.
    if deadline-now<=Duration::minutes(backoff_minutes+3){return Ok(false);}
    let due=(now+Duration::minutes(backoff_minutes)).to_rfc3339();
    let detail=format!("retry_after:{reason}{}",last_detail.map(|d|format!("; prior:{d}")).unwrap_or_default());
    // 本attempt证据缀在既有证据之后而非覆盖；未携带新证据时保留现场。
    let merged=match evidence {
        Some(new)=>{
            let mut all:Vec<Value>=prior_evidence.as_deref()
                .and_then(|v|serde_json::from_str::<Vec<Value>>(v).ok()).unwrap_or_default();
            if let Ok(new_entries)=serde_json::from_str::<Vec<Value>>(new){
                all.extend(new_entries);
            }
            Some(json!(all).to_string())
        }
        None=>prior_evidence,
    };
    let changed=c.execute("UPDATE relationship_unfollow_queue SET state='queued',lease=NULL,claimed_at=NULL,
        claimed_until=NULL,navigation_at=NULL,finished_at=NULL,retry_count=retry_count+1,
        due_at=?2,reason=NULL,detail=?3,request_evidence=COALESCE(?4,request_evidence)
        WHERE task=?1 AND state IN ('queued','leased')",
        params![id,due,detail.chars().take(240).collect::<String>(),merged])?;
    if changed>0 {
        c.execute("UPDATE role_work SET state='assigned' WHERE id=?1 AND state='claimed'",[id])?;
    }
    Ok(changed>0)
}

struct ClosePlan{job:Job,state:&'static str,reason:&'static str,detail:Option<String>}

struct NextPlan{closes:Vec<ClosePlan>,job:Option<Job>}

fn plan_next(c:&Connection,now:DateTime<Utc>)->ApiResult<NextPlan>{
    let lane=execution::lane("unfollow_review").unwrap().view(c).map_err(sql)?;
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE state='leased')",[],|r|r.get(0)).map_err(sql)?;
    if busy||lane["enabled"]!=true||lane["local_spacing_until"].is_string()||
        crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() {
        return Ok(NextPlan{closes:Vec::new(),job:None});
    }
    let jobs=c.prepare("SELECT q.task,w.day,q.target,q.uid,q.original_task,q.original_observation,q.due_at,q.deadline,w.state,
        coalesce(q.origin_kind,'manual_follow')='following_scan'
        FROM relationship_unfollow_queue q JOIN role_work w ON w.id=q.task
        WHERE q.state='queued' AND julianday(q.due_at)<=julianday(?1) AND julianday(q.deadline)>julianday(?1)
        ORDER BY julianday(q.due_at),q.task LIMIT 16").map_err(sql)?
        .query_map([now.to_rfc3339()],|r|Ok((Job{task:r.get(0)?,day:r.get(1)?,
            origin:Origin{target:r.get(2)?,uid:r.get(3)?,task:r.get(4)?,observation:r.get(5)?,scan:r.get(9)?},
            due:r.get(6)?,until:r.get(7)?},r.get::<_,String>(8)?))).map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
    let mut closes=Vec::new();
    for (job,role_state) in jobs{
        if role_state!="assigned" {
            // An existing claimed case is not the browser's to finish or re-adopt.
            closes.push(ClosePlan{job,state:"not_submitted",reason:"role_state_changed",detail:None});
            continue;
        }
        if let Some(stop)=target_read_hold(c,&job.origin.uid)? {
            let detail=format!("此 UID 的主页关系请求停点 #{} 尚未恢复",stop["id"]);
            closes.push(ClosePlan{job,state:"not_submitted",reason:"target_profile_request_held",detail:Some(detail)});
            continue;
        }
        match job.verify_origin(c) {
            Ok(())=>{}
            Err(crate::ApiError(StatusCode::CONFLICT,detail))=>{
                closes.push(ClosePlan{job,state:"not_submitted",reason:"original_relationship_changed",detail:Some(detail)});
                continue;
            }
            Err(e)=>return Err(e),
        }
        if manual_status(c,job.task)?.is_some() {
            closes.push(ClosePlan{job,state:"unknown",reason:"result_pending",detail:None});
            continue;
        }
        return Ok(NextPlan{closes,job:Some(job)});
    }
    Ok(NextPlan{closes,job:None})
}

fn commit_next(tx:&Connection,plan:NextPlan,now:DateTime<Utc>)->ApiResult<Value>{
    for pending in plan.closes {
        let still_invalid=match pending.reason {
            "role_state_changed"=>tx.query_row("SELECT NOT EXISTS(SELECT 1 FROM role_work WHERE id=?1 AND state='assigned')",
                [pending.job.task],|r|r.get::<_,bool>(0)).map_err(sql)?,
            "target_profile_request_held"=>target_read_hold(tx,&pending.job.origin.uid)?.is_some(),
            "original_relationship_changed"=>matches!(pending.job.verify_origin(tx),
                Err(crate::ApiError(StatusCode::CONFLICT,_))),
            "result_pending"=>manual_status(tx,pending.job.task)?.is_some(),
            _=>false,
        };
        let queued:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE task=?1 AND state='queued')",
            [pending.job.task],|r|r.get(0)).map_err(sql)?;
        if still_invalid&&queued {
            close(tx,pending.job.task,pending.state,pending.reason,pending.detail.as_deref(),&[],now).map_err(sql)?;
        }
    }
    let Some(mut job)=plan.job else{return Ok(json!({"job":null}));};
    let available:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue q JOIN role_work w ON w.id=q.task
         WHERE q.task=?1 AND q.state='queued' AND w.state='assigned'
           AND julianday(q.due_at)<=julianday(?2) AND julianday(q.deadline)>julianday(?2))",
        params![job.task,now.to_rfc3339()],|r|r.get(0)).map_err(sql)?;
    if !available||target_read_hold(tx,&job.origin.uid)?.is_some()||manual_status(tx,job.task)?.is_some()||
        job.verify_origin(tx).is_err() {
        return Ok(json!({"job":null}));
    }
    let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(sql)?;
        let deadline=DateTime::parse_from_rfc3339(&job.until).map_err(anyhow::Error::from)?.with_timezone(&Utc);
        job.until=(now+Duration::seconds(75)).min(deadline).to_rfc3339();
        let stamp=now.to_rfc3339();
        let claimed=tx.execute("UPDATE role_work SET state='claimed' WHERE id=?1 AND state='assigned'",[job.task]).map_err(sql)?;
        if claimed!=1{return Ok(json!({"job":null}));}
        tx.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_unfollow_claim',?2,?3)",params![job.task,ACTOR,stamp]).map_err(sql)?;
        let leased=tx.execute("UPDATE relationship_unfollow_queue SET state='leased',lease=?2,claimed_at=?3,claimed_until=?4
            WHERE task=?1 AND state='queued'",params![job.task,lease,stamp,job.until]).map_err(sql)?;
        if leased!=1{return Err(conflict("取关候选已被并发改变"));}
        let mut context=job.context();
        context["lease"]=json!(lease);
        Ok(json!({"job":context}))
}

fn serve_next(app:&App)->ApiResult<Value>{
    let now=Utc::now();
    settle_unfollow_if_due(app,now)?;
    let plan={
        let reader=crate::connection_read(&app.db)?;
        plan_next(&reader,now)?
    };
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let meter=crate::tx_meter::TxMeter::enter("relationship_unfollow_queue.next_commit");
    let result=commit_next(&tx,plan,now)?;
    tx.commit().map_err(sql)?;
    meter.committed();
    Ok(result)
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

fn dispatch(c:&mut Connection,command:Command)->ApiResult<Value>{
    let now=Utc::now();
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let result=match command {
        Command::Next=>unreachable!("Next must use serve_next"),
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
            if !navigated || manual_status(&tx,task)?.is_some(){
                return Err(conflict("原单已有观察或意图，不重复写入"));
            }
            let v=night_observation(&j.context(),task,ACTOR,night_read)?;
            // 重试续办（continuation）：首轮观察落库后退避重试，第二轮必然带着
            // 原观察回来。幂等闸的本意是防同一轮重复登记，而不是拒绝重试轮的
            // 新鲜观察——否则全部重试单在第二轮 Observe 必死（4194 实证
            // workbench_rejected 终态）。续办判定：无意图（上方已拦）且已有
            // 观察时，新观察必须严格晚于原观察才允许覆盖；相等或更旧一律拒，
            // 防旧证据冒充。evidence_valid_until 派生自 before.observed_at，
            // 覆盖为新鲜观察后时间窗随之更新，这是续办语义的要求而非放宽。
            if let Some(prior)=crate::growth_observation::case_readback(&tx,task)? {
                if prior["observed_at"].is_string() && !prior["observed_at"].is_null() &&
                    at_or_before(&v["observed_at"],&prior["observed_at"]){
                    return Err(conflict("已有相同或更新的取关观察，保留原证据"));
                }
            }
            save_observation(&tx,&j.day,task,ACTOR,&v,"night-chrome")?;
            v
        }
        Command::TargetRequestStop{task,lease,evidence}=>{
            let j=leased(&tx,task,&lease)?;
            json!({"status":"target_request_stop_recorded","stop":record_target_request_stop(&tx,&j,&evidence)?})
        }
        Command::Begin{..}=>unreachable!("Begin must use serve_begin"),
        Command::Confirm{..}=>unreachable!("Confirm must use serve_confirm"),
        Command::Readback{task,lease,night_read}=>{
            let j=leased(&tx,task,&lease)?;
            let read=night_observation(&j.context(),task,ACTOR,night_read)?;
            reconcile_inner(&tx,&j.day,task,ROLE,read)?
        }
        Command::Finish{task,lease,reason,detail,request_issues,stop,target_request_stop,execution_trace}=>{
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
            // execution_trace（与关注 lane 同构，三修单）：阶段/耗时/末次探针与
            // DOM 控件现场随证据落库，失败单不许 NULL 证据。trace 作为证据数组
            // 的末元素入列,与 issues 同穴。
            if let Some(read)=execution_trace.as_ref(){
                issues.push(json!({"execution_trace":read}));
            }
            let evidence=(!issues.is_empty()).then(||json!(issues).to_string());
            let detail=detail.map(|v|v.chars().take(240).collect::<String>());
            // 冻结/水合类失败不再一锤终态：重试配额内且 deadline 覆盖退避窗时
            // 重入队,超限或窗口不够才落 not_submitted。已产生平台事实的 action
            // 单绝不重入队,走原终态对账。
            if state=="not_submitted"&&action.is_none()&&retryable_unconfirmed(&reason){
                if requeue_instead(&tx,task,&reason,detail.as_deref(),evidence.as_deref(),now).map_err(sql)?{
                    // fall through to the commit below; returning early here would roll back.
                    json!({"status":"requeued","retry":true})
                }else{
                    let closed_state=close(&tx,task,state,&reason,detail.as_deref(),&issues,now).map_err(sql)?;
                    json!({"status":closed_state})
                }
            }else{
                let closed_state=close(&tx,task,state,&reason,detail.as_deref(),&issues,now).map_err(sql)?;
                json!({"status":closed_state})
            }
        }
    };
    tx.commit().map_err(sql)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::{enqueue, origin_chain, requeue_instead, retryable_unconfirmed, reuse_by_uid, schema,
        Job, Origin, ACCOUNT};
    use chrono::{Duration, Utc};
    use rusqlite::{params, Connection};
    use serde_json::json;

    fn test_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT NOT NULL,state TEXT NOT NULL);
            CREATE TABLE role_work_events(task_id INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,
                PRIMARY KEY(task_id,action));
            CREATE TABLE relationship_cases(task INTEGER PRIMARY KEY,account TEXT,target TEXT,intent TEXT,source TEXT,rationale TEXT);
            CREATE TABLE relationship_observations(seq INTEGER PRIMARY KEY,task INTEGER,account TEXT,target TEXT,
                key TEXT,actor TEXT,outcome TEXT,at TEXT,evidence TEXT);").unwrap();
        schema(&db).unwrap();
        db.execute_batch("CREATE TABLE relationship_manual_actions(task INTEGER PRIMARY KEY,account TEXT,target TEXT,
            intent TEXT,uid TEXT,confirmed_at TEXT);").unwrap();
        db
    }

    // One leased job whose deadline is a full hour out.
    fn seed(db:&Connection, task:i64, state:&str) {
        let now=Utc::now();
        let deadline=(now+Duration::hours(1)).to_rfc3339();
        db.execute_batch(&format!("INSERT INTO role_work(id,day,state) VALUES({task},'2026-12-13','claimed');
            INSERT INTO relationship_cases(task) VALUES({task});
            INSERT INTO relationship_unfollow_queue(task,original_task,original_observation,uid,target,due_at,deadline,
                created_at,state,lease,claimed_at,claimed_until) VALUES({task},1,1,'11','someone',
                '{t0}','{deadline}','{t0}','{state}','lease48hex','{t0}','{t0}');",
            t0=now.to_rfc3339(), deadline=deadline, task=task, state=state)).unwrap();
    }

    fn queue_row(db:&Connection, task:i64) -> (String,Option<String>,i64,String) {
        db.query_row("SELECT state,detail,retry_count,due_at FROM relationship_unfollow_queue WHERE task=?1",
            [task],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap()
    }

    #[test]
    fn transient_failure_requeues_with_backoff() {
        let db=test_db();
        seed(&db,7,"leased");
        assert!(requeue_instead(&db,7,"account_unconfirmed",None,None,Utc::now()).unwrap());
        let (state,detail,retries,due)=queue_row(&db,7);
        assert_eq!(state,"queued");
        assert_eq!(retries,1);
        assert!(detail.unwrap().contains("retry_after:account_unconfirmed"));
        // backoff is at least 4 minutes out, lease cleared for the next claim.
        assert!(due>=(Utc::now()+Duration::minutes(4)).to_rfc3339());
        let lease:Option<String>=db.query_row("SELECT lease FROM relationship_unfollow_queue WHERE task=7",[],|r|r.get(0)).unwrap();
        assert!(lease.is_none());
        let role:String=db.query_row("SELECT state FROM role_work WHERE id=7",[],|r|r.get(0)).unwrap();
        assert_eq!(role,"assigned");
    }

    #[test]
    fn retry_cap_terminal() {
        let db=test_db();
        seed(&db,8,"leased");
        db.execute("UPDATE relationship_unfollow_queue SET retry_count=1 WHERE task=8",[]).unwrap();
        assert!(!requeue_instead(&db,8,"account_unconfirmed",None,None,Utc::now()).unwrap());
        let (state,_,retries,_)=queue_row(&db,8);
        assert_eq!(state,"leased");
        assert_eq!(retries,1);
    }

    #[test]
    fn deadline_window_refuses_requeue() {
        let db=test_db();
        seed(&db,9,"leased");
        // deadline barely covers the backoff: requeue would die inside its new lease.
        db.execute("UPDATE relationship_unfollow_queue SET deadline=?1 WHERE task=9",
            [(Utc::now()+Duration::minutes(6)).to_rfc3339()]).unwrap();
        assert!(!requeue_instead(&db,9,"account_unconfirmed",None,None,Utc::now()).unwrap());
    }

    #[test]
    fn evidence_preserved_across_requeue() {
        let db=test_db();
        seed(&db,10,"leased");
        let evidence="[{\"execution_trace\":{\"stage\":\"observe\"}}]";
        assert!(requeue_instead(&db,10,"profile_unconfirmed",Some("hydration stall"),Some(evidence),Utc::now()).unwrap());
        let stored:String=db.query_row("SELECT request_evidence FROM relationship_unfollow_queue WHERE task=10",[],|r|r.get(0)).unwrap();
        assert_eq!(stored,evidence);
    }

    #[test]
    fn retryable_reasons_are_exactly_the_unconfirmed_family() {
        for r in ["account_unconfirmed","profile_unconfirmed","document_unconfirmed","uid_unconfirmed",
            "lease_expired_without_intent","unfollow_control_unconfirmed","server_reply_unknown"]{
            assert!(retryable_unconfirmed(r),"{r} should retry");
        }
        for r in ["access_stop","wrong_account","wrong_uid","relation_changed_before_action","already_not_following","expired_before_claim","workbench_rejected","handler_interrupted"]{
            assert!(!retryable_unconfirmed(r),"{r} must stay terminal");
        }
    }

    #[test]
    fn enqueue_is_idempotent_by_uid() {
        let db=test_db();
        seed(&db,20,"queued");
        let original=Origin{observation:1,task:1,uid:"11".into(),target:"someone".into(),scan:false};
        let due=Utc::now()+Duration::minutes(5);
        assert_eq!(enqueue(&db,21,&original,due,Utc::now()).unwrap(),"existing_uid");
        let rows:i64=db.query_row(
            "SELECT count(*) FROM relationship_unfollow_queue WHERE uid='11'",[],|r|r.get(0)).unwrap();
        assert_eq!(rows,1);
    }

    #[test]
    fn reuse_by_uid_accumulates_retry_on_original_row() {
        let db=test_db();
        seed(&db,22,"not_submitted");
        db.execute("UPDATE role_work SET state='received' WHERE id=22",[]).unwrap();
        db.execute("UPDATE relationship_unfollow_queue SET reason='profile_unconfirmed',retry_count=0 WHERE task=22",[]).unwrap();
        let original=Origin{observation:1,task:1,uid:"11".into(),target:"someone".into(),scan:false};
        let due=Utc::now()+Duration::minutes(10);
        assert_eq!(reuse_by_uid(&db,&original,due,Utc::now()).unwrap(),
            Some((22,"requeued_same_uid",true)));
        assert_eq!(queue_row(&db,22).0,"queued");
        assert_eq!(queue_row(&db,22).2,1);
        let role:String=db.query_row("SELECT state FROM role_work WHERE id=22",[],|r|r.get(0)).unwrap();
        assert_eq!(role,"assigned");
        assert_eq!(reuse_by_uid(&db,&original,due,Utc::now()).unwrap(),
            Some((22,"already_queued",false)));
        db.execute("UPDATE relationship_unfollow_queue SET state='not_submitted',reason='uid_unconfirmed' WHERE task=22",[]).unwrap();
        db.execute("UPDATE role_work SET state='received' WHERE id=22",[]).unwrap();
        assert_eq!(reuse_by_uid(&db,&original,due,Utc::now()).unwrap(),
            Some((22,"requeued_same_uid",true)));
        let rows:i64=db.query_row("SELECT count(*) FROM relationship_unfollow_queue WHERE uid='11'",[],|r|r.get(0)).unwrap();
        assert_eq!(rows,1);
        assert_eq!(queue_row(&db,22).2,2);
    }

    #[test]
    fn reuse_by_uid_does_not_requeue_confirmed_or_unknown() {
        for (state,expected) in [("confirmed","already_confirmed"),("unknown","already_unknown")]{
            let db=test_db();
            seed(&db,23,state);
            let original=Origin{observation:1,task:1,uid:"11".into(),target:"someone".into(),scan:false};
            assert_eq!(reuse_by_uid(&db,&original,Utc::now()+Duration::minutes(5),Utc::now()).unwrap(),
                Some((23,expected,false)));
            assert_eq!(queue_row(&db,23).0,state);
        }
    }

    #[test]
    fn confirm_not_dispatched_rows_are_history_not_reused() {
        let db = test_db();
        seed(&db, 24, "not_submitted");
        db.execute("UPDATE role_work SET state='received' WHERE id=24", [])
            .unwrap();
        db.execute("UPDATE relationship_unfollow_queue SET reason='confirm_not_dispatched' WHERE task=24", [])
            .unwrap();
        db.execute(
            "INSERT INTO relationship_manual_actions(task,account,target,intent,uid,confirmed_at)
            VALUES(24,'@ymtuanlive','someone','unfollow_review','11','2026-12-27T19:00:00Z')",
            [],
        )
        .unwrap();
        let original = Origin {
            observation: 1,
            task: 1,
            uid: "11".into(),
            target: "someone".into(),
            scan:false,
        };
        let due = Utc::now() + Duration::minutes(10);
        assert_eq!(
            reuse_by_uid(&db, &original, due, Utc::now()).unwrap(),
            None,
            "已结过人工/自动意图的 not_submitted 行是历史账，不能原 task 重放"
        );
        db.execute_batch("INSERT INTO role_work(id,day,state) VALUES(25,'2026-12-13','assigned');
            INSERT INTO relationship_cases(task) VALUES(25);").unwrap();
        assert_eq!(
            enqueue(&db, 25, &original, due, Utc::now()).unwrap(),
            "queued_for_paired_chrome",
            "历史账不得再以 existing_uid 阻塞同 UID 新取关 episode"
        );
        let rows: i64 = db
            .query_row(
                "SELECT count(*) FROM relationship_unfollow_queue WHERE uid='11'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(rows, 2);
        assert_eq!(queue_row(&db, 24).0, "not_submitted");
        assert_eq!(queue_row(&db, 25).0, "queued");
    }

    fn seed_leased_dispatch_finish(c: &Connection, task: i64, trace_evidence: Option<&str>) {
        let now = Utc::now();
        let at = now.to_rfc3339();
        let due = (now - Duration::seconds(1)).to_rfc3339();
        let deadline = (now + Duration::hours(1)).to_rfc3339();
        c.execute(
            "INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at)
            VALUES('relationship_review',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
            VALUES(?1,'2026-12-27',?2,'relationship','原关注','测试','工作台日历','采集','采集','received',?3)",
            params![task+100,format!("r{}",task+100),at]).unwrap();
        c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
            VALUES(?1,'2026-12-27',?2,'relationship','取关候选','测试','工作台日历','采集','采集','claimed',?3)",
            params![task,format!("r{task}"),at]).unwrap();
        c.execute(
            "INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
            VALUES(?1,?2,'bob','unfollow_review','test','test')",
            params![task, ACCOUNT],
        )
        .unwrap();
        c.execute("INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence,confirmed_at)
            VALUES(?1,?2,'bob','follow_candidate','采集','123456789',?3,'{}','{}',?3)",
            params![task+100,ACCOUNT,at]).unwrap();
        c.execute("INSERT INTO relationship_observations(seq,task,account,target,key,actor,outcome,at,evidence)
            VALUES(1,?1,?2,'bob','followed','采集','followed_manually',?3,'test')",
            params![task+100,ACCOUNT,at]).unwrap();
        c.execute("INSERT INTO relationship_unfollow_queue
            (task,original_task,original_observation,uid,target,due_at,deadline,created_at,state,lease,claimed_at,claimed_until,request_evidence)
            VALUES(?1,?2,1,'123456789','bob',?3,?4,?5,'leased',?6,?5,?4,?7)",
            params![task,task+100,due,deadline,at,"f".repeat(48),trace_evidence]).unwrap();
        c.execute("INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence)
            VALUES(?1,?2,'bob','unfollow_review','采集','123456789',?3,'{}',?4)",
            params![task,ACCOUNT,at,json!({"handoff":{"config":{"mode":"chrome_unfollow_round"}}}).to_string()]).unwrap();
    }

    fn dispatch_finish(
        c: &mut Connection,
        task: i64,
        trace: serde_json::Value,
    ) -> serde_json::Value {
        super::dispatch(
            c,
            super::Command::Finish {
                task,
                lease: "f".repeat(48),
                reason: "result_pending".into(),
                detail: None,
                request_issues: Vec::new(),
                stop: None,
                target_request_stop: None,
                execution_trace: Some(trace),
            },
        )
        .unwrap()
    }

    fn dispatch_test_db(name: &str) -> (std::path::PathBuf, crate::pool::Conn) {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "yma-unfollow-{name}-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("ops.sqlite3");
        let c = crate::connection(&path).unwrap();
        (root, c)
    }

    fn make_stock_unknown(c: &Connection, task: i64) {
        let stamp = Utc::now().to_rfc3339();
        c.execute(
            "UPDATE relationship_unfollow_queue SET state='unknown',reason='result_pending',
            finished_at=?2,lease=NULL WHERE task=?1",
            params![task, stamp],
        )
        .unwrap();
    }

    #[test]
    fn reconcile_stock_not_dispatched_closes_once() {
        let (_root, mut c) = dispatch_test_db("reconcile-not-dispatched");
        let evidence = json!([{"execution_trace":{
            "stage":"observe_after","code":"readback_unconfirmed",
            "confirmation_observed":true,"confirm_dispatch":"not_dispatched"
        }}])
        .to_string();
        seed_leased_dispatch_finish(&c, 9532, Some(&evidence));
        make_stock_unknown(&c, 9532);
        let first = super::reconcile_confirm_not_dispatched(&mut c, 9532, "CEO").unwrap();
        assert_eq!(first["status"], "confirm_not_dispatched_reconciled");
        assert_eq!(first["repeated"], false);
        assert_eq!(first["manual_action_closed"], true);
        let row = c
            .query_row(
                "SELECT state,reason FROM relationship_unfollow_queue WHERE task=9532",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "not_submitted".to_string(),
                "confirm_not_dispatched".to_string()
            )
        );
        let role: String = c
            .query_row("SELECT state FROM role_work WHERE id=9532", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(role, "received");
        let closed: bool = c
            .query_row(
                "SELECT confirmed_at IS NOT NULL FROM relationship_manual_actions WHERE task=9532",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(closed);
        let audits: i64 = c
            .query_row(
                "SELECT count(*) FROM relationship_observations
            WHERE task=9532 AND key='unfollow_confirm_not_dispatched'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(audits, 1);
        let second = super::reconcile_confirm_not_dispatched(&mut c, 9532, "CEO").unwrap();
        assert_eq!(second["repeated"], true);
        let audits_after: i64 = c
            .query_row(
                "SELECT count(*) FROM relationship_observations
            WHERE task=9532 AND key='unfollow_confirm_not_dispatched'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(audits_after, 1);
    }

    #[test]
    fn reconcile_without_not_dispatched_proof_stays_unknown() {
        for (name, task, dispatch) in [
            ("missing", 9533, None),
            ("acknowledged", 9534, Some("acknowledged")),
            ("unknown", 9535, Some("unknown")),
        ] {
            let (_root, mut c) = dispatch_test_db(&format!("reconcile-{name}"));
            let mut trace = json!({"stage":"observe_after","code":"readback_unconfirmed","confirmation_observed":true});
            if let Some(dispatch) = dispatch {
                trace["confirm_dispatch"] = json!(dispatch);
            }
            let evidence = json!([{"execution_trace":trace}]).to_string();
            seed_leased_dispatch_finish(&c, task, Some(&evidence));
            make_stock_unknown(&c, task);
            let err = super::reconcile_confirm_not_dispatched(&mut c, task, "CEO").unwrap_err();
            assert_eq!(err.0, axum::http::StatusCode::CONFLICT, "{name} 必须拒绝");
            let row = c
                .query_row(
                    "SELECT state,reason FROM relationship_unfollow_queue WHERE task=?1",
                    [task],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .unwrap();
            assert_eq!(
                row,
                ("unknown".to_string(), "result_pending".to_string()),
                "{name} 不得结案"
            );
            let pending: bool = c
                .query_row(
                    "SELECT confirmed_at IS NULL FROM relationship_manual_actions WHERE task=?1",
                    [task],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(pending, "{name} 的意图必须保持未决");
        }
    }

    #[test]
    fn finish_confirm_not_dispatched_closes_as_not_executed() {
        let (_root, mut c) = dispatch_test_db("finish-not-dispatched");
        seed_leased_dispatch_finish(&c, 9530, None);
        let result = dispatch_finish(
            &mut c,
            9530,
            serde_json::json!({
                "stage":"observe_after","code":"readback_unconfirmed",
                "confirmation_observed":true,"confirm_dispatch":"not_dispatched"
            }),
        );
        assert_eq!(result["status"], "not_submitted");
        let row = c
            .query_row(
                "SELECT state,reason FROM relationship_unfollow_queue WHERE task=9530",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "not_submitted".to_string(),
                "confirm_not_dispatched".to_string()
            )
        );
        let role: String = c
            .query_row("SELECT state FROM role_work WHERE id=9530", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(role, "received");
        let closed: bool = c
            .query_row(
                "SELECT confirmed_at IS NOT NULL FROM relationship_manual_actions WHERE task=9530",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            closed,
            "未发出的确认点击必须把挂起意图按未执行结清，否则下一班仍被 result_pending 压死"
        );
        let audit: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM relationship_observations
            WHERE task=9530 AND key='unfollow_confirm_not_dispatched' AND outcome='no_action')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(audit);
        let view=super::view(&c,9530).unwrap().unwrap();
        assert_eq!(view["state"],"not_submitted");
        assert_eq!(view["reason"],"confirm_not_dispatched");
    }

    #[test]
    fn finish_without_confirm_dispatch_stays_unknown() {
        let (_root, mut c) = dispatch_test_db("finish-missing-dispatch");
        seed_leased_dispatch_finish(&c, 9531, None);
        let result = dispatch_finish(
            &mut c,
            9531,
            serde_json::json!({
                "stage":"observe_after","code":"readback_unconfirmed","confirmation_observed":true
            }),
        );
        assert_eq!(result["status"], "unknown");
        let row = c
            .query_row(
                "SELECT state,reason FROM relationship_unfollow_queue WHERE task=9531",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(row, ("unknown".to_string(), "result_pending".to_string()));
        let pending: bool = c
            .query_row(
                "SELECT confirmed_at IS NULL FROM relationship_manual_actions WHERE task=9531",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            pending,
            "缺 confirm_dispatch 的执行记录不足以判断，意图必须保持未决"
        );
    }

    #[test]
    fn finish_execution_trace_preserves_ssr_diag() {
        let (_root, mut c) = dispatch_test_db("finish-ssr-diag");
        seed_leased_dispatch_finish(&c, 9532, None);
        let result = dispatch_finish(
            &mut c,
            9532,
            serde_json::json!({
                "stage":"open_profile","code":"no_match","checks":47,
                "ssr_diag":{
                    "failure_reason":"length_out_of_range","http_status":200,"html_len":4300000,
                    "rp_positions":[4100000],"nearest_rp":null
                }
            }),
        );
        assert_eq!(result["status"], "unknown");
        let stored: String = c
            .query_row(
                "SELECT request_evidence FROM relationship_unfollow_queue WHERE task=9532",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let evidence: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let diag = evidence.as_array().unwrap().iter().rev()
            .find_map(|item| item.pointer("/execution_trace/ssr_diag"))
            .expect("execution_trace.ssr_diag must survive Finish evidence persistence");
        assert_eq!(diag["failure_reason"], "length_out_of_range");
        assert_eq!(diag["http_status"], 200);
        assert_eq!(diag["html_len"], 4300000);
        assert!(diag.get("html").is_none(), "诊断只能保留结构化计数/位置，不能保留 HTML 正文");
    }

    #[test]
    fn origin_chain_follows_queue_rows_only() {
        let db=test_db();
        seed(&db,11,"leased");
        // seed() writes original_task=1, original_observation=1.
        assert_eq!(origin_chain(&db,11).unwrap(),Some((1,1,"manual_follow".into())));
        assert_eq!(origin_chain(&db,99).unwrap(),None);
    }

    // unf349 死单压死重扫回归:unknown/result_pending 死单(deadline 已过、非活跃态)
    // 不得再压制同对象重扫,也不得让重扫新单领单即死;活跃行与无队列行的挂起
    // 动作照旧拦截,语义不动。
    fn dead_case(db:&Connection, task:i64, target:&str, deadline:&str) {
        db.execute_batch(&format!(
            "INSERT INTO role_work(id,day,state) VALUES({task},'2026-12-13','claimed');
            INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                VALUES({task},'@ymtuanlive','{target}','unfollow_review','https://x.com/{target}','r');
            INSERT INTO relationship_manual_actions(task,account,target,intent,uid,confirmed_at)
                VALUES({task},'@ymtuanlive','{target}','unfollow_review','998877',NULL);
            INSERT INTO relationship_unfollow_queue(task,original_task,original_observation,uid,target,
                due_at,deadline,created_at,state) VALUES({task},1,1,'998877','{target}',
                '2026-12-13T16:00:00+00:00','{deadline}','2026-12-13T16:00:00+00:00','unknown');",
            task=task, target=target, deadline=deadline)).unwrap();
    }

    fn review_draft(target:&str) -> crate::relationship::Draft {
        crate::relationship::Draft{intent:"unfollow_review".into(),target:target.into(),
            source:format!("https://x.com/{target}"),rationale:"r".into()}
    }

    // 原关注流水链(origin 判定的第一格),verify_origin 测试共用。
    fn seed_follow_origin(db:&Connection) {
        db.execute_batch("INSERT INTO relationship_observations(seq,task,account,target,key,actor,outcome,at,evidence)
                VALUES(1,1,'@ymtuanlive','shitunote','workbench:chrome-follow','采集','followed_manually','2026-12-09T12:31:58Z','e');
            INSERT INTO relationship_manual_actions(task,account,target,intent,uid,confirmed_at)
                VALUES(1,'@ymtuanlive','shitunote','follow_candidate','11','2026-12-09T12:32:00Z');").unwrap();
    }

    fn probe_job(task:i64) -> Job {
        Job{task,day:"2026-12-14".into(),origin:Origin{observation:1,task:1,uid:"11".into(),target:"shitunote".into(),scan:false},
            due:"2026-12-14T16:00:00+00:00".into(),until:"2026-12-15T16:00:00+00:00".into()}
    }

    #[test]
    fn aged_dead_row_no_longer_blocks_rescan() {
        let db=test_db();
        dead_case(&db,4373,"shitunote","2026-12-14T16:00:00+00:00");
        assert!(!crate::relationship::has_conflict(&db,"2026-12-14",&review_draft("shitunote")).unwrap(),
            "deadline 已过的 unknown 死单不得压制重扫");
    }

    #[test]
    fn live_unknown_row_still_blocks_rescan() {
        let db=test_db();
        let future=(Utc::now()+Duration::hours(20)).to_rfc3339();
        dead_case(&db,4373,"shitunote",&future);
        assert!(crate::relationship::has_conflict(&db,"2026-12-14",&review_draft("shitunote")).unwrap(),
            "deadline 未过的 unknown 单仍在办,必须压制重扫");
    }

    #[test]
    fn pending_action_without_queue_row_still_blocks() {
        let db=test_db();
        db.execute_batch("INSERT INTO role_work(id,day,state) VALUES(4373,'2026-12-13','claimed');
            INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                VALUES(4373,'@ymtuanlive','shitunote','unfollow_review','https://x.com/shitunote','r');
            INSERT INTO relationship_manual_actions(task,account,target,intent,uid,confirmed_at)
                VALUES(4373,'@ymtuanlive','shitunote','unfollow_review','998877',NULL);").unwrap();
        assert!(crate::relationship::has_conflict(&db,"2026-12-14",&review_draft("shitunote")).unwrap(),
            "无队列行的挂起人工动作不在豁免范围,必须压制");
    }

    #[test]
    fn verify_origin_ignores_dead_row_pending_action() {
        let db=test_db();
        seed_follow_origin(&db);
        dead_case(&db,4373,"shitunote","2026-12-14T16:00:00+00:00");
        probe_job(5300).verify_origin(&db).unwrap_or_else(|e|panic!("死单遗物不得拦新单: {}",e.1));
    }

    #[test]
    fn verify_origin_still_rejects_live_pending_action() {
        let db=test_db();
        seed_follow_origin(&db);
        let future=(Utc::now()+Duration::hours(20)).to_rfc3339();
        dead_case(&db,4373,"shitunote",&future);
        assert!(probe_job(5300).verify_origin(&db).is_err(),
            "deadline 未过的挂起动作必须拦截新单");
    }

    #[test]
    fn scan_origin_requires_cleanup_approval_to_stay_executable() {
        let db=test_db();
        super::super::following_scan::schema(&db).unwrap();
        let now=Utc::now().to_rfc3339();
        db.execute("INSERT INTO relationship_following_scan_runs(id,account,handle,state,created_at,updated_at,
            expected_count,unique_count,scanned_count,malformed_count,finished_at)
            VALUES(9,?1,'ymtuanlive','complete',?2,?2,1,1,1,0,?2)",params![ACCOUNT,now]).unwrap();
        db.execute("INSERT INTO relationship_following_scan_entries(id,run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
            VALUES(91,9,1,'11','someone','no',?1,1,'{}')",[now.clone()]).unwrap();
        let job=Job{task:5301,day:"2026-12-14".into(),origin:Origin{observation:91,task:9,uid:"11".into(),target:"someone".into(),scan:true},
            due:now.clone(),until:now.clone()};
        assert!(job.verify_origin(&db).is_err(),"缺人工复核台账时必须 fail-closed");
        db.execute("INSERT INTO relationship_cleanup_marks(account,uid,target,entry_id,run_id,review_state,human_group,
            cleanup_decision,whitelist,note,updated_at,updated_by)
            VALUES(?1,'11','someone',91,9,'confirmed','normal','approved',0,'test approval',?2,'CEO')",
            params![ACCOUNT,now]).unwrap();
        job.verify_origin(&db).unwrap_or_else(|e|panic!("已批准账号应通过扫描来源复核: {}",e.1));
        db.execute("UPDATE relationship_cleanup_marks SET whitelist=1 WHERE uid='11'",[]).unwrap();
        let err=job.verify_origin(&db).expect_err("白名单复核变化必须拦停执行").1;
        assert!(err.contains("白名单"),"unexpected error: {err}");
        db.execute("UPDATE relationship_cleanup_marks SET whitelist=0,cleanup_decision='excluded' WHERE uid='11'",[]).unwrap();
        assert!(job.verify_origin(&db).is_err(),"排除清理后必须拦停执行");
    }

    #[test]
    fn overlapping_unfollow_next_issues_one_lease_and_retry_is_empty(){
        use super::{serve_next,ACCOUNT};
        use rusqlite::params;
        use serde_json::Value;
        let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("yma-unfollow-next-{}-{nonce}",std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let db=root.join("ops.sqlite3");
        drop(crate::connection(&db).unwrap());
        let now=Utc::now();
        let at=now.to_rfc3339();
        let due=(now-Duration::seconds(1)).to_rfc3339();
        let deadline=(now+Duration::hours(1)).to_rfc3339();
        {
            let c=crate::connection(&db).unwrap();
            c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at)
                VALUES('relationship_review',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')",[]).unwrap();
            c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                VALUES(9549,'2026-12-22','r9549','relationship','原关注','测试','工作台日历','采集','采集','received',?1)",[&at]).unwrap();
            c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                VALUES(9530,'2026-12-23','r9530','relationship','取关候选','测试','工作台日历','采集','采集','assigned',?1)",[&at]).unwrap();
            c.execute("INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
                VALUES(9530,?1,'bob','unfollow_review','test','test')",[ACCOUNT]).unwrap();
            c.execute("INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence,confirmed_at)
                VALUES(9549,?1,'bob','follow_candidate','采集','123456789',?2,'{}','{}',?2)",params![ACCOUNT,at]).unwrap();
            c.execute("INSERT INTO relationship_observations(seq,task,account,target,key,actor,outcome,at,evidence)
                VALUES(1,9549,?1,'bob','followed','采集','followed_manually',?2,'test')",params![ACCOUNT,at]).unwrap();
            c.execute("INSERT INTO relationship_unfollow_queue
                (task,original_task,original_observation,uid,target,due_at,deadline,created_at,state)
                VALUES(9530,9549,1,'123456789','bob',?1,?2,?3,'queued')",params![due,deadline,at]).unwrap();
        }
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db.clone();
        let app=std::sync::Arc::new(fixture);
        let barrier=std::sync::Arc::new(std::sync::Barrier::new(12));
        let mut threads=Vec::new();
        for _ in 0..12 {
            let app=app.clone();
            let barrier=barrier.clone();
            threads.push(std::thread::spawn(move||{
                let _role=crate::pool::enter_http_write_role("test unfollow Next");
                barrier.wait();
                serve_next(&app)
            }));
        }
        let replies:Vec<Value>=threads.into_iter().map(|thread|{
            thread.join().unwrap().unwrap_or_else(|e|panic!("unfollow Next failed: {e:?}"))
        }).collect();
        assert_eq!(replies.iter().filter(|v|v["job"].is_object()).count(),1,
            "overlapping unfollow clients must share one CAS winner: {replies:?}");
        let c=crate::connection(&db).unwrap();
        let (state,count):(String,i64)=c.query_row(
            "SELECT state,(SELECT COUNT(*) FROM relationship_unfollow_queue WHERE state='leased')
             FROM relationship_unfollow_queue WHERE task=9530",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!((state.as_str(),count),("leased",1));
        drop(c);
        let _role=crate::pool::enter_http_write_role("test unfollow retry");
        let retry=serve_next(&app).unwrap();
        assert!(retry["job"].is_null(),"unfollow retry must not issue a second lease: {retry}");
    }
}
