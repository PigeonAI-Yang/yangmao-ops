use super::super::{conflict, follow_browser_evidence, manual_status, reconcile_inner, sql, FollowBrowserRead, ACCOUNT};
use crate::ApiResult;
use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_follow_readback(
        task INTEGER PRIMARY KEY REFERENCES relationship_follow_queue(task),
        lease TEXT NOT NULL, claimed_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        finished_at TEXT, status TEXT, reason TEXT, cleanup TEXT, cleanup_at TEXT
    );")?;
    Ok(())
}

pub(super) fn view(c:&Connection,task:i64)->rusqlite::Result<Option<Value>> {
    c.query_row("SELECT claimed_at,finished_at,status,reason,cleanup,cleanup_at
        FROM relationship_follow_readback WHERE task=?1",[task],|r|Ok(json!({
            "claimed_at":r.get::<_,String>(0)?,"finished_at":r.get::<_,Option<String>>(1)?,
            "status":r.get::<_,Option<String>>(2)?,"reason":r.get::<_,Option<String>>(3)?,
            "cleanup":r.get::<_,Option<String>>(4)?,"cleanup_at":r.get::<_,Option<String>>(5)?
        }))).optional()
}

pub(super) fn settle(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<()>{
    c.execute("UPDATE relationship_follow_readback SET status='unknown',reason='browser_readback_receipt_missing',
        finished_at=?1 WHERE finished_at IS NULL AND julianday(expires_at)<=julianday(?1)",
        [now.to_rfc3339()])?;
    c.execute("UPDATE relationship_follow_readback SET cleanup='cleanup_receipt_missing'
        WHERE cleanup='closing' AND julianday(cleanup_at)<=julianday(?1)",
        [(now-Duration::seconds(45)).to_rfc3339()])?;
    Ok(())
}

pub(super) fn needs_settle(c:&Connection,now:DateTime<Utc>)->rusqlite::Result<bool>{
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_follow_readback
          WHERE (finished_at IS NULL AND julianday(expires_at)<=julianday(?1))
             OR (cleanup='closing' AND julianday(cleanup_at)<=julianday(?2)))",
        params![now.to_rfc3339(),(now-Duration::seconds(45)).to_rfc3339()],
        |r|r.get(0),
    )
}

pub(super) struct NextPlan{
    pub(super) task:i64,pub(super) day:String,pub(super) actor:String,pub(super) uid:String,
    pub(super) target:String,pub(super) browser:Value,
}

pub(super) fn plan_next(c:&Connection)->ApiResult<Option<NextPlan>>{
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE state='leased')
        OR EXISTS(SELECT 1 FROM relationship_follow_readback WHERE finished_at IS NULL)",[],|r|r.get(0)).map_err(sql)?;
    if busy||crate::browser_work::held_for(c,ACCOUNT,"x-follow")?.is_some(){
        return Ok(None);
    }
    let picked=c.query_row("SELECT q.task,q.day,q.actor,q.uid,k.target,m.before_state
        FROM relationship_follow_queue q JOIN relationship_follow_auto a ON a.task=q.task
        JOIN relationship_manual_actions m ON m.task=q.task JOIN relationship_cases k ON k.task=q.task
        JOIN role_work w ON w.id=q.task AND w.day=q.day AND w.assignee=q.actor AND w.state='claimed'
        LEFT JOIN relationship_follow_readback b ON b.task=q.task
        WHERE q.state='unknown' AND b.task IS NULL AND a.click_released_at IS NOT NULL AND m.confirmed_at IS NULL
          AND k.account=?1 AND k.intent='follow_candidate' AND m.intent=k.intent AND m.account=k.account
          AND m.target=k.target AND m.uid=q.uid AND m.actor=q.actor
        ORDER BY julianday(q.finished_at),q.task LIMIT 1",[ACCOUNT],|r|Ok((
            r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,
            r.get::<_,String>(4)?,r.get::<_,String>(5)?
        ))).optional().map_err(sql)?;
    let Some((task,day,actor,uid,target,raw))=picked else{return Ok(None);};
    let before:Value=serde_json::from_str(&raw).unwrap_or_default();
    Ok(Some(NextPlan{task,day,actor,uid,target,browser:before["browser"].clone()}))
}

pub(super) fn commit_next(c:&Connection,plan:&NextPlan,now:DateTime<Utc>)->ApiResult<Value>{
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue WHERE state='leased')
        OR EXISTS(SELECT 1 FROM relationship_follow_readback WHERE finished_at IS NULL)",[],|r|r.get(0)).map_err(sql)?;
    let still_queued:bool=c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_follow_queue q JOIN relationship_follow_auto a ON a.task=q.task
         JOIN relationship_manual_actions m ON m.task=q.task JOIN relationship_cases k ON k.task=q.task
         JOIN role_work w ON w.id=q.task AND w.day=q.day AND w.assignee=q.actor AND w.state='claimed'
         LEFT JOIN relationship_follow_readback b ON b.task=q.task
         WHERE q.task=?1 AND q.state='unknown' AND b.task IS NULL AND a.click_released_at IS NOT NULL
           AND m.confirmed_at IS NULL AND k.account=?2 AND k.intent='follow_candidate'
           AND m.intent=k.intent AND m.account=k.account AND m.target=k.target AND m.uid=q.uid
           AND m.actor=q.actor)",params![plan.task,ACCOUNT],|r|r.get(0)).map_err(sql)?;
    if busy||!still_queued{return Ok(json!({"job":null}));}
    let lease:String=c.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(sql)?;
    c.execute("INSERT INTO relationship_follow_readback(task,lease,claimed_at,expires_at) VALUES(?1,?2,?3,?4)",
        params![plan.task,lease,now.to_rfc3339(),(now+Duration::seconds(45)).to_rfc3339()]).map_err(sql)?;
    Ok(json!({"job":{"task":plan.task,"day":plan.day,"actor":plan.actor,"uid":plan.uid,"target":plan.target,
        "account":ACCOUNT,"profile_url":format!("https://x.com/{}",plan.target),"lease":lease,
        "browser":plan.browser}}))
}

fn safe_label(s:&str)->bool {
    !s.is_empty()&&s.len()<=70&&s.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'_')
}

pub(super) fn finish(c:&Connection,now:DateTime<Utc>,task:i64,lease:&str,reason:&str,
    browser:Option<FollowBrowserRead>)->ApiResult<Value>{
    let ticket=c.query_row("SELECT q.day,q.actor,q.state,b.status,b.reason,b.finished_at
        FROM relationship_follow_readback b JOIN relationship_follow_queue q ON q.task=b.task
        WHERE b.task=?1 AND b.lease=?2",params![task,lease],|r|Ok((
            r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,
            r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?
        ))).optional().map_err(sql)?.ok_or_else(||conflict("缺原关注单的只读领取"))?;
    let (day,actor,queue_state,status,last_reason,finished)=ticket;
    if finished.is_some() {
        let proven=status.as_deref()==Some("confirmed")||recorded_original_not_following(c,task)?.is_some();
        let can_close=proven&&reserve_current_cleanup(c,now,task,lease)?;
        return Ok(json!({"status":status,"reason":last_reason,"close_allowed":can_close}));
    }
    if !safe_label(reason){return Err(conflict("缺本次只读对账的结果原因"));}
    let intent=manual_status(c,task)?.ok_or_else(||conflict("没有可对账的原关注意图"))?;
    let mut final_reason=reason;
    let mut confirmed=intent["status"]=="confirmed";
    if !confirmed&&queue_state=="unknown" {
        if let Some(input)=browser {
            let original=&intent["before"]["browser"];
            if original["tab_id"]!=input.tab_id||original["document_id"]!=input.document_id {
                final_reason="original_document_changed";
            }else{
                let result=(||->ApiResult<Value>{
                    let after=follow_browser_evidence(c,&day,task,&actor,input)?;
                    reconcile_inner(c,&day,task,&actor,after)
                })();
                match result {
                    Ok(v) if v["status"]=="confirmed"=>confirmed=true,
                    Ok(v) if v["last_readback"]["viewer_relationship"]=="not_following"=>{
                        final_reason="not_following_observed";
                    }
                    Ok(_)=>final_reason="result_unconfirmed",
                    Err(crate::ApiError(StatusCode::CONFLICT,_))=>final_reason="readback_rejected",
                    Err(e)=>return Err(e),
                }
            }
        }
    }
    let state=if confirmed{"confirmed"}else{"unknown"};
    if confirmed {
        final_reason="relationship_readback_confirmed";
        c.execute("UPDATE relationship_follow_queue SET state='confirmed',reason=?2,finished_at=?3
            WHERE task=?1 AND state IN ('unknown','confirmed')",
            params![task,final_reason,now.to_rfc3339()]).map_err(sql)?;
        c.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state='claimed'",[task]).map_err(sql)?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES(?1,'auto_follow_reconcile','工作台关注班',?2)",
            params![task,now.to_rfc3339()]).map_err(sql)?;
    }
    c.execute("UPDATE relationship_follow_readback SET status=?3,reason=?4,finished_at=?5 WHERE task=?1 AND lease=?2
        AND finished_at IS NULL",params![task,lease,state,final_reason,now.to_rfc3339()]).map_err(sql)?;
    let proven=confirmed||recorded_original_not_following(c,task)?.is_some();
    let can_close=proven&&reserve_current_cleanup(c,now,task,lease)?;
    Ok(json!({"status":state,"reason":final_reason,"close_allowed":can_close}))
}

fn reserve_current_cleanup(c:&Connection,now:DateTime<Utc>,task:i64,lease:&str)->ApiResult<bool>{
    c.execute("UPDATE relationship_follow_readback SET cleanup='closing',cleanup_at=?3
        WHERE task=?1 AND lease=?2 AND cleanup_at IS NULL",params![task,lease,now.to_rfc3339()]).map_err(sql)?;
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_readback
        WHERE task=?1 AND lease=?2 AND cleanup='closing')",params![task,lease],|r|r.get(0)).map_err(sql)?)
}

fn recorded_original_not_following(c:&Connection,task:i64)->ApiResult<Option<Value>>{
    let found=c.query_row("SELECT q.uid,k.target,m.before_state,m.last_readback,b.claimed_at,b.finished_at
        FROM relationship_follow_readback b JOIN relationship_follow_queue q ON q.task=b.task
        JOIN relationship_cases k ON k.task=q.task AND k.intent='follow_candidate'
        JOIN relationship_manual_actions m ON m.task=b.task
        JOIN relationship_follow_auto a ON a.task=b.task AND a.click_released_at IS NOT NULL
        WHERE b.task=?1 AND b.status='unknown' AND b.reason='not_following_observed'
          AND q.state='unknown' AND m.confirmed_at IS NULL AND m.last_readback IS NOT NULL
          AND m.uid=q.uid AND m.account=?2 AND k.account=m.account AND m.target=k.target",
        params![task,ACCOUNT],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?)))
        .optional().map_err(sql)?;
    let Some((uid,target,before,after,claimed,finished))=found else{return Ok(None)};
    let before:Value=serde_json::from_str(&before).unwrap_or_default();
    let actual:Value=serde_json::from_str(&after).unwrap_or_default();
    let observed=actual["observed_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok());
    let time_matches=observed.zip(DateTime::parse_from_rfc3339(&claimed).ok())
        .zip(DateTime::parse_from_rfc3339(&finished).ok())
        .is_some_and(|((at,start),end)|at>=start-Duration::seconds(2)&&at<=end+Duration::seconds(2));
    if actual["status"]=="observed"&&actual["source"]=="workbench_extension_readback"&&actual["account"]==ACCOUNT
        && actual["task"]==task&&actual["target"]==target&&actual["uid"]==uid
        && actual["viewer_relationship"]=="not_following"&&actual["browser"]==before["browser"]
        && actual["browser"]["tab_id"].is_i64()&&actual["browser"]["document_id"].is_string()&&time_matches {
        return Ok(Some(json!({"uid":uid,"target":target,"account":ACCOUNT,"browser":actual["browser"],
            "observed_at":actual["observed_at"],"profile_url":format!("https://x.com/{target}")})));
    }
    Ok(None)
}

pub(super) fn next_recorded_cleanup(c:&Connection,now:DateTime<Utc>)->ApiResult<Value>{
    let job=c.query_row("SELECT b.task,b.lease,q.day
        FROM relationship_follow_readback b JOIN relationship_follow_queue q ON q.task=b.task
        WHERE b.status='unknown' AND b.reason='not_following_observed' AND b.cleanup_at IS NULL
          AND q.state='unknown' ORDER BY julianday(b.finished_at),b.task LIMIT 1",[],|r|Ok((
            r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?
        ))).optional().map_err(sql)?;
    let Some((task,lease,day))=job else{return Ok(json!({"job":null}));};
    let evidence=recorded_original_not_following(c,task)?;
    let at=now.to_rfc3339();
    c.execute("UPDATE relationship_follow_readback SET cleanup=?2,cleanup_at=?3
        WHERE task=?1 AND cleanup_at IS NULL",
        params![task,if evidence.is_some(){"closing"}else{"recorded_evidence_unconfirmed"},at]).map_err(sql)?;
    let Some(mut context)=evidence else{return Ok(json!({"job":null}));};
    context["task"]=json!(task);
    context["lease"]=json!(lease);
    context["day"]=json!(day);
    Ok(json!({"job":context}))
}

pub(super) fn record_cleanup(c:&Connection,now:DateTime<Utc>,task:i64,lease:&str,status:&str)->ApiResult<Value>{
    if !safe_label(status){return Err(conflict("缺原标签收尾结果"));}
    let positive=recorded_original_not_following(c,task)?.is_some();
    let changed=c.execute("UPDATE relationship_follow_readback SET cleanup=?3,cleanup_at=?4
        WHERE task=?1 AND lease=?2 AND (status='confirmed' OR ?5)
        AND (cleanup_at IS NULL OR cleanup='closing')",
        params![task,lease,status,now.to_rfc3339(),positive]).map_err(sql)?;
    Ok(json!({"recorded":changed==1}))
}
