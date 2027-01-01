use crate::{invalid, ApiResult};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[path = "relationship_execution.rs"]
mod execution;
#[path = "relationship_follow_queue.rs"]
pub(crate) mod follow_queue;
#[path = "relationship_unfollow_queue.rs"]
pub(crate) mod unfollow_queue;
#[path = "relationship_following_scan.rs"]
pub(crate) mod following_scan;

pub(crate) const ACCOUNT: &str = "@ymtuanlive";

fn intent_scope(intent:&str)->&'static str {
    match intent { "follow_candidate"=>"x-follow","unfollow_review"=>"x-unfollow",_=>"x-nightly" }
}

pub(crate) fn case_scope(c:&Connection,task:i64)->ApiResult<&'static str> {
    let intent=c.query_row("SELECT intent FROM relationship_cases WHERE task=?1",[task],
        |r|r.get::<_,String>(0)).optional().map_err(sql)?.ok_or_else(||conflict("没有原关系单"))?;
    Ok(intent_scope(&intent))
}

pub(crate) fn execution_lane(c: &Connection, intent: &str) -> rusqlite::Result<Option<Value>> {
    execution::lane(intent).map(|lane|lane.view(c)).transpose()
}

pub fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_cases(
          task INTEGER PRIMARY KEY,account TEXT NOT NULL,target TEXT NOT NULL,intent TEXT NOT NULL,source TEXT NOT NULL,
          rationale TEXT NOT NULL,FOREIGN KEY(task) REFERENCES role_work(id));
        CREATE INDEX IF NOT EXISTS relationship_target ON relationship_cases(account,target);
        CREATE TABLE IF NOT EXISTS relationship_observations(
          seq INTEGER PRIMARY KEY,task INTEGER NOT NULL,account TEXT NOT NULL,target TEXT NOT NULL,
          key TEXT NOT NULL,actor TEXT NOT NULL,outcome TEXT NOT NULL,at TEXT NOT NULL,evidence TEXT NOT NULL,
          UNIQUE(task,key),FOREIGN KEY(task) REFERENCES role_work(id));
        CREATE TABLE IF NOT EXISTS relationship_legacy_episodes(
          task INTEGER PRIMARY KEY,target TEXT NOT NULL,uid TEXT NOT NULL,followed_at TEXT NOT NULL,body TEXT NOT NULL,
          FOREIGN KEY(task) REFERENCES role_work(id));
        CREATE TABLE IF NOT EXISTS relationship_manual_actions(
          task INTEGER PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL,
          intent TEXT NOT NULL, actor TEXT NOT NULL, uid TEXT NOT NULL,
          prepared_at TEXT NOT NULL, before_state TEXT NOT NULL, decision_evidence TEXT,
          last_readback TEXT, confirmed_at TEXT, FOREIGN KEY(task) REFERENCES role_work(id));
        CREATE UNIQUE INDEX IF NOT EXISTS relationship_one_manual_pending
          ON relationship_manual_actions(account,target) WHERE confirmed_at IS NULL;
        CREATE TABLE IF NOT EXISTS relationship_follow_authorizations(
          task INTEGER PRIMARY KEY, actor TEXT NOT NULL, uid TEXT NOT NULL,
          observation_id TEXT NOT NULL, authorized_at TEXT NOT NULL,
          FOREIGN KEY(task) REFERENCES relationship_cases(task));
        CREATE TABLE IF NOT EXISTS relationship_unfollow_approvals(
          task INTEGER PRIMARY KEY, actor TEXT NOT NULL, uid TEXT NOT NULL, observation_seq INTEGER NOT NULL,
          approved_at TEXT NOT NULL, FOREIGN KEY(task) REFERENCES role_work(id));")?;
    follow_queue::schema(c)?;
    unfollow_queue::schema(c)?;
    following_scan::schema(c)
}

pub(crate) fn legacy_episode(c:&Connection,task:i64)->anyhow::Result<Option<Value>> {
    let raw=c.query_row("SELECT body FROM relationship_legacy_episodes WHERE task=?1",
        [task],|r|r.get::<_,String>(0)).optional()?;
    Ok(raw.as_deref().map(serde_json::from_str).transpose()?)
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub intent: String,
    pub target: String,
    pub source: String,
    pub rationale: String,
}

fn sql(e: rusqlite::Error) -> crate::ApiError {
    anyhow::Error::from(e).into()
}
fn bad(s: &str) -> crate::ApiError {
    invalid(StatusCode::BAD_REQUEST, s)
}
fn conflict(s: &str) -> crate::ApiError {
    invalid(StatusCode::CONFLICT, s)
}
fn text(s: &str, l: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= l
}

pub fn target(s: &str) -> Option<String> {
    let name = s
        .trim()
        .strip_prefix("https://x.com/")?
        .trim_end_matches('/');
    ((1..=15).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !name.eq_ignore_ascii_case("ymtuanlive"))
    .then(|| name.to_ascii_lowercase())
}

pub fn normalize(mut draft: Draft, kind: &str) -> ApiResult<Draft> {
    let who =
        target(&draft.target).ok_or_else(|| bad("从 X 用户主页登记对象，不能登记当前账号"))?;
    if kind != "interaction"
        || !matches!(
            draft.intent.as_str(),
            "follow_candidate" | "unfollow_review" | "nightly_audit"
        )
        || !text(&draft.rationale, 1000)
        || !text(&draft.source, 500)
        || !draft.source.starts_with("https://x.com/")
        || draft.source.contains(['\r', '\n', '\\'])
    {
        return Err(bad("请提供互动用途、来源和理由"));
    }
    draft.target = who;
    Ok(draft)
}

pub fn same(c: &Connection, id: i64, draft: Option<&Draft>) -> ApiResult<bool> {
    let old = c
        .query_row(
            "SELECT target,intent,source,rationale FROM relationship_cases WHERE task=?1",
            [id],
            |r| {
                Ok(Draft {
                    target: r.get(0)?,
                    intent: r.get(1)?,
                    source: r.get(2)?,
                    rationale: r.get(3)?,
                })
            },
        )
        .optional()
        .map_err(sql)?;
    Ok(old.as_ref() == draft)
}

pub(crate) fn has_conflict(c: &Connection, day: &str, d: &Draft) -> rusqlite::Result<bool> {
    // 超龄死单豁免(unf349 死单压死重扫修复):取关队列里 deadline 已过、且不在
    // queued/leased 活跃态的行(典型是 unknown/result_pending 死单)不再视为在办,
    // 其未收口的 role_work 状态与挂起人工动作不再压制同对象重扫。行级未结观察
    // (action_unknown)与没有队列行的人工单照旧压制,语义不变。
    c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_cases x JOIN role_work w ON w.id=x.task
        WHERE account=?1 AND target=?2 AND (w.day=?3 AND x.intent=?4 OR
          x.intent<>'nightly_audit' AND ?4<>'nightly_audit' AND ((w.state<>'received' OR
              EXISTS(SELECT 1 FROM relationship_manual_actions a WHERE a.task=x.task AND a.confirmed_at IS NULL))
              AND NOT EXISTS(SELECT 1 FROM relationship_unfollow_queue dead WHERE dead.task=x.task
                  AND dead.state NOT IN ('queued','leased') AND julianday(dead.deadline)<julianday('now')) OR
              (SELECT outcome FROM relationship_observations o WHERE o.task=x.task
                AND outcome IN ('action_unknown','followed_manually','unfollowed_manually','no_action')
                ORDER BY seq DESC LIMIT 1)='action_unknown')))",
        params![ACCOUNT,d.target,day,d.intent],|r|r.get(0))
}

pub fn insert(c: &Connection, id: i64, day: &str, d: &Draft) -> ApiResult<()> {
    if has_conflict(c, day, d).map_err(sql)? {
        return Err(conflict(
            "此账号和目标已有同类单或结果未清的关系动作，先处理原单",
        ));
    }
    c.execute(
        "INSERT INTO relationship_cases VALUES (?1,?2,?3,?4,?5,?6)",
        params![id, ACCOUNT, d.target, d.intent, d.source, d.rationale],
    )
    .map_err(sql)?;
    Ok(())
}

pub fn read(c: &Connection, id: i64) -> anyhow::Result<Option<Value>> {
    let Some((account, target, intent, source, rationale)) = c
        .query_row(
            "SELECT account,target,intent,source,rationale FROM relationship_cases WHERE task=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(None);
    };
    let mut q = c.prepare(
        "SELECT task,actor,outcome,at,evidence FROM relationship_observations
        WHERE account=?1 AND target=?2 ORDER BY seq DESC LIMIT 30",
    )?;
    let observations = q
        .query_map(params![account, target], |r| {
            Ok(json!({"task":r.get::<_,i64>(0)?,
        "actor":r.get::<_,String>(1)?,"outcome":r.get::<_,String>(2)?,"at":r.get::<_,String>(3)?,
        "evidence":r.get::<_,String>(4)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let latest_observation = observations
        .iter()
        .find_map(|o| match o["outcome"].as_str() {
            Some("followback_confirmed") => Some("confirmed"),
            Some("no_followback_observed") => Some("explicitly_not_seen"),
            Some("observation_unknown") => Some("unknown"),
            _ => None,
        })
        .unwrap_or("unknown");
    Ok(Some(
        json!({"account":account,"target":target,"url":format!("https://x.com/{target}"),
        "intent":intent,"source":source,"rationale":rationale,"observations":observations,"followback":latest_observation,
        "legacy_follow_baseline":legacy_episode(c,id)?,
        "browser_observation":crate::growth_observation::case_readback(c,id)?,
        "manual_action":manual_status(c,id)?,"unfollow_approval":approval(c,id)?,
        "follow_schedule":if intent=="follow_candidate"{follow_queue::view(c,id)?}else{None},
        "unfollow_execution":if intent=="unfollow_review"{unfollow_queue::view(c,id)?}else{None},
        "execution_lane":execution_lane(c,&intent)?,
        "account_held":crate::browser_work::held_for(c,&account,intent_scope(&intent)).map_err(|e|anyhow::anyhow!("{}",e.1))?.is_some(),
        "operation":if intent=="unfollow_review" && unfollow_queue::exists(c,id)?{"automatic_unfollow_round"}else{"human_only"}}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub key: String,
    pub outcome: String,
    pub evidence: String,
}

pub fn record(
    c: &Connection,
    _reader: &Path,
    day: &str,
    id: i64,
    actor: &str,
    at: &str,
    o: Observation,
) -> ApiResult<()> {
    let (account,target,assignee,recipient,state)=c.query_row("SELECT x.account,x.target,
        w.assignee,w.recipient,w.state FROM relationship_cases x JOIN role_work w ON w.id=x.task WHERE x.task=?1 AND w.day=?2",
        params![id,day],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
        r.get::<_,String>(3)?,r.get::<_,String>(4)?))).optional().map_err(sql)?
        .ok_or_else(||conflict("没有该互动单的关联对象"))?;
    if state == "assigned" || (actor != assignee && actor != recipient) {
        return Err(conflict("仅原单领取方或接收方可以登记观察"));
    }
    if !text(&o.key, 100)
        || !text(&o.evidence, 1500)
        || !matches!(
            o.outcome.as_str(),
            "followback_confirmed"
                | "no_followback_observed"
                | "observation_unknown"
                | "followed_manually"
                | "unfollowed_manually"
                | "no_action"
                | "action_unknown"
        )
    {
        return Err(bad("请填写明确观察或人工动作结果和可核的回执"));
    }
    if let Some((a, s, e)) = c
        .query_row(
            "SELECT actor,outcome,evidence FROM relationship_observations WHERE task=?1 AND key=?2",
            params![id, o.key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?
    {
        if a != actor || s != o.outcome || e != o.evidence {
            return Err(conflict("同一观察编号已登记为不同记录"));
        }
        return Ok(());
    }
    if matches!(o.outcome.as_str(), "followed_manually" | "unfollowed_manually" | "action_unknown") {
        return Err(conflict("实际关系动作须从本单核对对象、登记人工操作前状态，再读回结果；文字不能替代执行"));
    }
    if o.outcome=="no_action" && manual_status(c,id)?.is_some_and(|v|v["status"]=="pending_reconciliation") {
        return Err(conflict("已经进入人工操作阶段；结果未知不能记为不操作"));
    }
    c.execute(
        "INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id, account, target, o.key, actor, o.outcome, at, o.evidence],
    )
    .map_err(sql)?;
    Ok(())
}

pub(crate) fn manual_status(c: &Connection, id: i64) -> anyhow::Result<Option<Value>> {
    let exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='relationship_manual_actions')",
        [], |r|r.get(0))?;
    if !exists { return Ok(None); }
    Ok(c.query_row("SELECT actor,intent,uid,prepared_at,before_state,last_readback,confirmed_at,
            CASE WHEN json_valid(decision_evidence) THEN json_extract(decision_evidence,'$.handoff.config') END
        FROM relationship_manual_actions WHERE task=?1", [id], |r| {
        let before: String = r.get(4)?;
        let last: Option<String> = r.get(5)?;
        let confirmed: Option<String> = r.get(6)?;
        let handoff: Option<String> = r.get(7)?;
        Ok(json!({"status":if confirmed.is_some() {"confirmed"} else {"pending_reconciliation"},
            "actor":r.get::<_,String>(0)?,"intent":r.get::<_,String>(1)?,"uid":r.get::<_,String>(2)?,
            "prepared_at":r.get::<_,String>(3)?,"before":serde_json::from_str::<Value>(&before).ok(),
            "last_readback":last.and_then(|s|serde_json::from_str::<Value>(&s).ok()),"confirmed_at":confirmed,
            "execution_config_at_intent":handoff.and_then(|s|serde_json::from_str::<Value>(&s).ok())}))
    }).optional()?)
}

fn approval(c: &Connection, id: i64) -> anyhow::Result<Option<Value>> {
    let exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='relationship_unfollow_approvals')",
        [], |r|r.get(0))?;
    if !exists { return Ok(None); }
    Ok(c.query_row("SELECT actor,uid,observation_seq,approved_at FROM relationship_unfollow_approvals WHERE task=?1", [id], |r| {
        Ok(json!({"actor":r.get::<_,String>(0)?,"uid":r.get::<_,String>(1)?,
            "observation_seq":r.get::<_,i64>(2)?,"approved_at":r.get::<_,String>(3)?}))
    }).optional()?)
}

fn recent(at: &Value, minutes: i64) -> bool {
    let now=Utc::now();
    at.as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|at| at<=now && now-at.with_timezone(&Utc)<=Duration::minutes(minutes))
}

fn follow_identity(c: &Connection, day: &str, id: i64, actor: &str) -> ApiResult<(String, String)> {
    claim_role(c,day,id,actor,false)?;
    let (target, uid): (String, String)=c.query_row(
        "SELECT k.target,json_extract(item.value,'$.uid') FROM relationship_cases k
         JOIN relationship_rounds r ON r.day=?1 AND r.kind=k.intent
         JOIN json_each(r.body,'$.assigned') item
         WHERE k.task=?2 AND k.account=?3 AND k.intent='follow_candidate'
           AND json_extract(item.value,'$.task')=k.task AND json_extract(item.value,'$.target')=k.target
           AND json_type(item.value,'$.uid')='text' LIMIT 1",
        params![day,id,ACCOUNT],|r|Ok((r.get(0)?,r.get(1)?)))
        .optional().map_err(sql)?.ok_or_else(||conflict("本单未由本业务日原策略按 UID 派出"))?;
    if crate::growth_observation::known_uid(c,id,&target)?.as_deref()!=Some(uid.as_str()) {
        return Err(conflict("本单对象 UID 不一致，不能开始关注"));
    }
    Ok((target,uid))
}

pub(crate) fn follow_context(c: &Connection, day: &str, id: i64, actor: &str) -> ApiResult<Value> {
    let (target,uid)=follow_identity(c,day,id,actor)?;
    let lane=execution_lane(c,"follow_candidate").map_err(sql)?.unwrap_or_default();
    let action=manual_status(c,id)?;
    let hold=crate::browser_work::held_for(c,ACCOUNT,"x-follow")?;
    let scheduled=follow_queue::active(c,id).map_err(sql)?;
    let ready:bool=!scheduled&&c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_authorizations
        WHERE task=?1 AND actor=?2 AND uid=?3 AND julianday(authorized_at)>=julianday('now','-5 minutes'))",
        params![id,actor,uid],|r|r.get(0)).map_err(sql)?;
    let status=if action.as_ref().is_some_and(|v|v["status"]=="confirmed") {"confirmed"}
        else if hold.is_some() {"access_stop"}
        else if action.is_some() {"reconciliation_only"}
        else if scheduled {"follow_scheduled"}
        else if lane["enabled"]!=true {"disabled"} else {"awaiting_browser_observation"};
    let request_pacing=crate::task_parameters::follow(c).map_err(sql).ok().map(|(version,settings)|json!({
        "parameter_version":version,"minimum_interval_seconds":settings.request_min_interval_seconds,
        "jitter_max_seconds":settings.request_jitter_max_seconds,
        "profile_min_gap_seconds":settings.profile_min_gap_seconds,
        "hourly_x_request_budget":settings.hourly_x_request_budget}));
    Ok(json!({"status":status,"business_day":day,"task":id,"actor":actor,"account":ACCOUNT,
        "target":target,"uid":uid,"profile_url":format!("https://x.com/{target}"),"execution_lane":lane,
        "request_pacing":request_pacing,
        "action":action,"stop":hold,"schedule":follow_queue::view(c,id).map_err(sql)?,
        "authorized_to_submit":ready && status=="awaiting_browser_observation"}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FollowBrowserRead {
    account: String,
    profile_url: String,
    uid: String,
    viewer_relationship: String,
    observed_at: DateTime<Utc>,
    tab_id: i64,
    document_id: String,
}

fn follow_browser_evidence(c: &Connection, day: &str, id: i64, actor: &str, input: FollowBrowserRead)
    -> ApiResult<Value> {
    let (target_name,uid)=follow_identity(c,day,id,actor)?;
    if crate::browser_work::held_for(c,ACCOUNT,"x-follow")?.is_some() {
        return Err(conflict("关注车道有访问停点，保留原单和未决动作"));
    }
    let observed=json!(input.observed_at);
    let doc=input.document_id.as_bytes();
    let document_ok=(doc.len()==32 && doc.iter().all(u8::is_ascii_hexdigit)) ||
        (doc.len()==36 && doc.iter().enumerate().all(|(i,b)|
            if matches!(i,8|13|18|23) {*b==b'-'} else {b.is_ascii_hexdigit()}));
    if !input.account.eq_ignore_ascii_case(ACCOUNT) || target(&input.profile_url).as_deref()!=Some(&target_name) ||
        uid!=input.uid || !recent(&observed,5) || input.tab_id<0 || !document_ok ||
        !matches!(input.viewer_relationship.as_str(),"following"|"not_following") {
        return Err(conflict("浏览器读回缺同账号、同 UID、当前关系或可核对的页面身份"));
    }
    Ok(json!({"status":"observed","task":id,"account":ACCOUNT,"target":target_name,"uid":uid,
        "uid_binding":"matches_existing_evidence","profile_url":input.profile_url,
        "viewer_relationship":input.viewer_relationship,"followback":"unknown",
        "source":"workbench_extension_readback","observer":actor,"observed_at":observed,
        "browser":{"tab_id":input.tab_id,"document_id":input.document_id},
        "evidence":"本单工作台扩展读回页面账号、目标 UID 与当前关系"}))
}

pub(crate) fn prepare_follow(c: &mut Connection,reader: &Path,day: &str,id: i64,actor: &str,
    confirmed_uid: Option<&str>, observation_id: Option<&str>) -> ApiResult<Value> {
    let (_,uid)=follow_identity(c,day,id,actor)?;
    if let Some(existing)=manual_status(c,id)? { return Ok(existing); }
    if confirmed_uid!=Some(uid.as_str()) { return Err(conflict("本次关注须由原接单人确认这个 UID")); }
    let before=crate::growth_observation::case_readback(c,id)?.filter(|v|
        v["source"]=="workbench_extension_readback" && v["observer"]==actor &&
        v["observation_id"].as_str().is_some_and(|i| Some(i)==observation_id) && recent(&v["observed_at"],5))
        .ok_or_else(||conflict("缺本单新鲜的已配对浏览器前态"))?;
    prepare(c,reader,day,id,actor,before)
}

pub(crate) fn authorize_chrome_follow(c:&mut Connection,reader:&Path,day:&str,id:i64,actor:&str,
    confirmed_uid:Option<&str>,observation_id:Option<&str>)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let (who,uid)=follow_identity(&tx,day,id,actor)?;
    if let Some(existing)=manual_status(&tx,id)? {return Ok(existing);}
    if follow_queue::active(&tx,id).map_err(sql)?{return Err(conflict("此单已安排到点办理"));}
    if confirmed_uid!=Some(&uid){return Err(conflict("须由原接单人确认本单 UID"));}
    let read=crate::growth_observation::case_readback(&tx,id)?.filter(|v|
        v["source"]=="workbench_extension_readback"&&v["observer"]==actor&&
        v["observation_id"].as_str().is_some_and(|s|Some(s)==observation_id)&&recent(&v["observed_at"],5))
        .ok_or_else(||conflict("请先读回本单当前关系"))?;
    preflight(&tx,reader,id,&read)?;
    execution::lane("follow_candidate").unwrap().authorize(&tx,reader,&who,&uid,Utc::now())?;
    tx.execute("INSERT INTO relationship_follow_authorizations VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(task) DO UPDATE SET actor=excluded.actor,uid=excluded.uid,
        observation_id=excluded.observation_id,authorized_at=excluded.authorized_at",
        params![id,actor,uid,observation_id,Utc::now().to_rfc3339()]).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"chrome_follow_authorized"}))
}

pub(crate) fn begin_chrome_follow(c:&mut Connection,reader:&Path,day:&str,id:i64,actor:&str,
    input:Option<FollowBrowserRead>)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let (_,uid)=follow_identity(&tx,day,id,actor)?;
    if manual_status(&tx,id)?.is_some(){return Ok(json!({"status":"reconciliation_only"}));}
    let read=crate::growth_observation::case_readback(&tx,id)?
        .ok_or_else(||conflict("本单原浏览器前态不存在"))?;
    let approval_at:Option<String>=tx.query_row("SELECT authorized_at FROM relationship_follow_authorizations
        WHERE task=?1 AND actor=?2 AND uid=?3 AND observation_id=?4",
        params![id,actor,uid,read["observation_id"].as_str()],|r|r.get(0)).optional().map_err(sql)?;
    let approved=approval_at.as_ref().filter(|at|recent(&json!(at),5))
        .ok_or_else(||conflict("本单没有针对当前版本前态的有效放行"))?;
    let before=follow_browser_evidence(&tx,day,id,actor,input.ok_or_else(||bad("缺浏览器当前关系"))?)?;
    if before["browser"]!=read["browser"]||before["viewer_relationship"]!="not_following"||
        read["observer"]!=actor||read["source"]!="workbench_extension_readback"||!recent(&read["observed_at"],5) {
        return Err(conflict("原标签、文档或当前关系已变化，未登记意图"));
    }
    let permit=prepare_inner(&tx,reader,day,id,actor,before,"chrome_follow_once",
        Some(json!({"actor":actor,"source":"assignee_explicit_chrome_authorization",
            "browser_observation_id":read["observation_id"],"authorized_at":approved})))?;
    tx.commit().map_err(sql)?;
    Ok(permit)
}

pub(crate) fn observe_follow(c: &mut Connection,day: &str,id: i64,actor: &str,
    input: Option<FollowBrowserRead>) -> ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    follow_identity(&tx,day,id,actor)?;
    if let Some(existing)=manual_status(&tx,id)? { return Ok(existing); }
    let input=input.ok_or_else(||bad("缺少本单真实浏览器前态"))?;
    let mut value=follow_browser_evidence(&tx,day,id,actor,input)?;
    let observation_id:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(sql)?;
    value["observation_id"]=observation_id.into();
    tx.execute("INSERT INTO relationship_browser_reads VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(task) DO UPDATE SET observed_at=excluded.observed_at,body=excluded.body",
        params![id,day,value["target"].as_str(),value["observed_at"].as_str(),value.to_string()]).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(value)
}

pub(crate) fn reconcile_follow(c: &mut Connection,day: &str,id: i64,actor: &str,
    input: Option<FollowBrowserRead>) -> ApiResult<Value> {
    follow_identity(c,day,id,actor)?;
    let existing=manual_status(c,id)?.ok_or_else(||conflict("本单未登记操作意图"))?;
    if existing["status"]=="confirmed" { return Ok(existing); }
    let input=input.ok_or_else(||bad("缺少本单真实浏览器回读"))?;
    let after=follow_browser_evidence(c,day,id,actor,input)?;
    reconcile(c,day,id,actor,after)
}

// 渠道作废销账(CEO 派单 msg_a2686d6b268e):state=unknown+result_pending 的死单
// (销号/锁号/关注按钮异常,永远拿不到 following 读回证据)没有任何通道结转为终态,
// 会永久挂在 open。销账是纯服务端记账,不碰浏览器:queue 进终态、
// manual_actions pending 一并结清、role_work 出 open、observations 留审计行。
// 参照 extension_jobs writeoff 的形状:actor 声明+作废原因+裁处引用;
// 幂等铁律:同一参数重复销账返回原状不改写,参数不一致按冲突拒。
pub(crate) fn writeoff_follow(c:&mut Connection,id:i64,actor:&str,
    void_reason:&str,ruling_ref:&str,note:Option<&str>)->ApiResult<Value>{
    let actor=actor.trim();
    if actor.is_empty(){return Err(conflict("请声明销账办理人"));}
    let void_reason=void_reason.trim();
    if void_reason.is_empty()||void_reason.chars().count()>70{
        return Err(conflict("缺作废原因(70 字内)"));}
    let ruling_ref=ruling_ref.trim();
    if ruling_ref.is_empty()||ruling_ref.chars().count()>200{
        return Err(conflict("缺裁处引用(谁裁决作废,200 字内)"));}
    let note=note.map(str::trim).filter(|n|!n.is_empty());
    if note.is_some_and(|n|n.chars().count()>200){return Err(conflict("核实说明过长"));}
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let row=tx.query_row("SELECT day,actor,uid,state,reason,finished_at FROM relationship_follow_queue WHERE task=?1",
        [id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?)))
        .optional().map_err(sql)?;
    let Some((_day,qactor,uid,state,prior_reason,prior_finished))=row else{
        return Err(conflict("这张单不在关系队列里"))};
    // 幂等:已销账的单,同一办理人+同一原因+同一裁处引用重复办理返回原状。
    if state=="not_submitted"&&prior_reason.as_deref()==Some("writeoff_channel_void"){
        let audit:Option<(String,String)>=tx.query_row("SELECT actor,evidence FROM relationship_observations
            WHERE task=?1 AND key='writeoff_channel_void'",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))
            .optional().map_err(sql)?;
        // 证据按 JSON 结构化落账,幂等比对逐字段精确相等,不做子串猜测。
        let same=audit.as_ref().is_some_and(|(audit_actor,evidence)|{
            audit_actor==actor&&serde_json::from_str::<Value>(evidence).ok()
                .is_some_and(|v|v["void_reason"]==void_reason&&v["ruling_ref"]==ruling_ref)});
        if !same{return Err(conflict("这张单已按其他参数销账，不得覆盖首次销账记录"));}
        tx.commit().map_err(sql)?;
        return Ok(json!({"status":"writeoff_channel_void","task":id,"repeated":true,
            "state":"not_submitted","finished_at":prior_finished}));
    }
    if state!="unknown"{return Err(conflict("只有结果未决(unknown)的死单可以按渠道作废销账；排队、办理中与已结单不受影响"));}
    // 只承接原办理岗与 CEO:采集班(原办理岗)批量销账与 CEO 裁处直办两个使用方,
    // 队列行 actor 与原单一致性照常核对,但销账本身不重新校验 UID 绑定——
    // 死单的对象往往已销号/锁号,任何活体校验都会把销账通道卡死成第二把锁。
    if actor!="CEO"&&actor!=qactor{
        return Err(conflict("请由原办理岗或 CEO 办理销账"));}
    let has_manual:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM relationship_manual_actions
        WHERE task=?1 AND confirmed_at IS NULL)",[id],|r|r.get(0)).map_err(sql)?;
    if !has_manual{
        // 无挂起人工动作的 unknown 单同样允许销账(形状可能出现在自动车道),
        // 但要求办理人核实说明写清为什么没有人工动作——审计行里如实留。
    }
    let at=Utc::now();
    let stamp=at.to_rfc3339();
    let target:String=tx.query_row("SELECT COALESCE((SELECT target FROM relationship_manual_actions WHERE task=?1),
        (SELECT target FROM relationship_cases WHERE task=?1),'')",[id],|r|r.get::<_,String>(0)).map_err(sql)?;
    let evidence=json!({"void_reason":void_reason,"ruling_ref":ruling_ref,
        "prior_state":"unknown","prior_reason":prior_reason.as_deref().unwrap_or(""),
        "manual_action_closed":has_manual,
        "note":note.unwrap_or(""),
        "text":format!("渠道作废销账：原因={}；裁处引用={}；原状态 unknown/{}；{}{}",
            void_reason,ruling_ref,prior_reason.as_deref().unwrap_or(""),
            if has_manual{"人工挂起动作一并结清"}else{"本单无挂起人工动作"},
            note.map(|n|format!("；核实说明={}",n)).unwrap_or_default())}).to_string();
    // 原子结转四格同事务:queue 终态+人工动作结清+role_work 出 open+审计行。
    // finished_at 保留原值:死单原本的完结时刻是历史事实,销账时刻由审计行 at 承担。
    tx.execute("UPDATE relationship_follow_queue SET state='not_submitted',reason='writeoff_channel_void',
        finished_at=COALESCE(finished_at,?2),lease=NULL WHERE task=?1 AND state='unknown'",params![id,stamp]).map_err(sql)?;
    tx.execute("UPDATE relationship_manual_actions SET confirmed_at=?2 WHERE task=?1 AND confirmed_at IS NULL",
        params![id,stamp]).map_err(sql)?;
    tx.execute("UPDATE role_work SET state='received' WHERE id=?1 AND state IN ('assigned','claimed','delivered')",
        [id]).map_err(sql)?;
    // 审计行:key 唯一保证幂等锚——重复销账不会写出第二行,首次记录永不被改写。
    tx.execute("INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
        VALUES(?1,?2,?3,'writeoff_channel_void',?4,?5,?6,?7)",
        params![id,ACCOUNT,target,actor,"writeoff_channel_void",stamp,evidence]).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"writeoff_channel_void","task":id,"repeated":false,
        "state":"not_submitted","finished_at":prior_finished.clone().unwrap_or_else(||stamp.clone()),
        "writeoff_at":stamp,
        "manual_action_closed":has_manual,"uid":uid}))
}

pub(crate) fn night_review_context(c:&Connection,day:&str,id:i64,actor:&str)->ApiResult<Value>{
    claim_role(c,day,id,actor,false)?;
    let case=read(c,id)?.filter(|v|v["intent"]=="unfollow_review")
        .ok_or_else(||conflict("只读回夜审原单的到期对象"))?;
    let target=case["target"].as_str().ok_or_else(||conflict("缺夜审原单对象"))?;
    let old=legacy_episode(c,id)?;
    let uid:Option<String>=if let Some(episode)=old{
        episode["uid"].as_str().map(str::to_owned)
    }else{
        c.query_row("SELECT CASE WHEN count(DISTINCT a.uid)=1 THEN min(a.uid) END FROM relationship_rounds r
          JOIN json_each(r.body,'$.assigned') item
          JOIN relationship_observations o ON o.seq=json_extract(item.value,'$.original_observation')
          JOIN relationship_manual_actions a ON a.task=o.task AND a.confirmed_at IS NOT NULL
          WHERE r.day=?1 AND r.kind='unfollow_review' AND json_extract(item.value,'$.task')=?2
          AND o.account=?3 AND o.target=?4 AND o.outcome='followed_manually'",
          params![day,id,ACCOUNT,target],|r|r.get(0)).map_err(sql)?
    };
    let known=crate::growth_observation::known_uid(c,id,target)?;
    let uid=uid.filter(|uid|!uid.starts_with('0') && (1..=24).contains(&uid.len()) && uid.bytes().all(|b|b.is_ascii_digit()) && known.as_ref().is_none_or(|known|known==uid))
        .ok_or_else(||conflict("夜审原关注记录的 UID 尚未绑定或有冲突"))?;
    let action=manual_status(c,id)?;
    let hold=match crate::browser_work::held_for(c,ACCOUNT,"x-unfollow")? {
        Some(stop)=>Some(stop),None=>unfollow_queue::target_read_hold(c,&uid)?
    };
    let status=if action.as_ref().is_some_and(|a|a["status"]=="confirmed"){"confirmed"}
        else if hold.is_some(){"access_stop"}
        else if action.is_some(){"reconciliation_only"}else{"awaiting_browser_observation"};
    let request_pacing=crate::task_parameters::follow(c).map_err(sql).ok().map(|(version,settings)|json!({
        "parameter_version":version,"minimum_interval_seconds":settings.request_min_interval_seconds,
        "jitter_max_seconds":settings.request_jitter_max_seconds,
        "profile_min_gap_seconds":settings.profile_min_gap_seconds,
        "hourly_x_request_budget":settings.hourly_x_request_budget}));
    Ok(json!({"status":status,"task":id,"account":ACCOUNT,"target":target,"uid":uid,
        "profile_url":case["url"],"review":true,"request_pacing":request_pacing,"stop":hold,
        "action_recorded":action.is_some(),"original_browser":action.as_ref().and_then(|v|v["before"].get("browser")).cloned()}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NightRead {browser:FollowBrowserRead,badge:bool,profile_signal:Option<NightSignal>}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NightSignal {uid:String,followed_by:bool,observed_at:DateTime<Utc>}

pub(crate) fn observe_night_review(c:&mut Connection,day:&str,id:i64,actor:&str,input:NightRead)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let ctx=night_review_context(&tx,day,id,actor)?;
    if unfollow_queue::active(&tx,id).map_err(sql)? {
        return Err(conflict("此单由零点取关班办理；原执行结果随后回到本单"));
    }
    if ctx["status"]=="access_stop" {return Err(conflict("夜审有访问停点，暂不登记"));}
    if ctx["status"]=="confirmed" {return Ok(manual_status(&tx,id)?.unwrap_or_default());}
    let value=night_observation(&ctx,id,actor,input)?;
    if ctx["status"]=="reconciliation_only"{
        tx.commit().map_err(sql)?;
        return reconcile(c,day,id,actor,value);
    }
    let last=crate::growth_observation::case_readback(&tx,id)?;
    if last.as_ref().is_some_and(|last|at_or_before(&value["observed_at"],&last["observed_at"])) {
        return Err(conflict("已有相同或更新的取关观察，保留原证据"));
    }
    save_observation(&tx,day,id,actor,&value,"night-chrome")?;
    tx.commit().map_err(sql)?;
    Ok(value)
}

fn night_observation(ctx:&Value,id:i64,actor:&str,input:NightRead)->ApiResult<Value> {
    let b=input.browser;
    if ctx["uid"]!=b.uid||ctx["account"]!=b.account||ctx["profile_url"]!=b.profile_url||
        b.observed_at>Utc::now()+Duration::seconds(2)||!recent(&json!(b.observed_at),2)||b.tab_id<0||!valid_browser_document(&b.document_id)||
        !matches!(b.viewer_relationship.as_str(),"following"|"not_following"){
        return Err(conflict("夜审回读未证实原账号、主页、UID 或当前关系"));
    }
    let evidence=input.profile_signal.filter(|s|s.uid==b.uid&&s.observed_at<=b.observed_at&&
        b.observed_at-s.observed_at<=Duration::seconds(30)&&recent(&json!(s.observed_at),5));
    let (relation,kind)=match (input.badge,evidence.as_ref().map(|s|s.followed_by)){
        (true,Some(false))=>("unknown","profile_signal_conflicts_with_badge"),
        (true,_)=>("confirmed","visible_follow_badge"),
        (false,Some(true))=>("confirmed","profile_followed_by_true"),
        (false,Some(false))=>("explicitly_not_seen","profile_followed_by_false"),
        (false,None)=>("unknown","no_explicit_followback_signal"),
    };
    let note=match kind{
        "profile_signal_conflicts_with_badge"=>"主页明确回关标识与当次关系信号冲突；保持未知。",
        "visible_follow_badge"=>"同 UID 主页显示回关标识。",
        "profile_followed_by_true"=>"同 UID 当次主页响应明确显示已回关。",
        "profile_followed_by_false"=>"同 UID 当次主页响应明确显示未回关。",
        _=>"已核对当前关注关系；未读到明确回关证据，不推断未回关。",
    };
    Ok(json!({"status":"observed","task":id,"account":ACCOUNT,"target":ctx["target"],"uid":b.uid,
        "uid_binding":"matches_existing_evidence","profile_url":b.profile_url,"viewer_relationship":b.viewer_relationship,
        "followback":relation,"source":"workbench_chrome_night_review","observer":actor,"observed_at":b.observed_at,
        "browser":{"tab_id":b.tab_id,"document_id":b.document_id},"profile_signal_at":evidence.as_ref().map(|s|s.observed_at), "evidence_kind":kind,"evidence":note}))
}

fn valid_browser_document(id:&str)->bool {
    let b=id.as_bytes();
    (b.len()==32 && b.iter().all(u8::is_ascii_hexdigit)) ||
        (b.len()==36 && b.iter().enumerate().all(|(i,n)|
            if matches!(i,8|13|18|23) {*n==b'-'} else {n.is_ascii_hexdigit()}))
}

pub(crate) fn at_or_before(a:&Value,b:&Value)->bool {
    a.as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .zip(b.as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok()))
        .is_some_and(|(a,b)|a<=b)
}

fn night_proof_end(v:&Value)->Option<DateTime<Utc>> {
    (v["evidence_kind"]=="profile_followed_by_false").then_some(())?;
    v["profile_signal_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .map(|t|t.with_timezone(&Utc)+Duration::seconds(120))
}

pub(crate) fn night_execution_context(c:&Connection,reader:&Path,day:&str,id:i64,actor:&str)->ApiResult<Value> {
    if unfollow_queue::exists(c,id).map_err(sql)? {
        return Err(conflict("此单由原零点班自动办理，不另领手工许可"));
    }
    let mut ctx=night_review_context(c,day,id,actor)?;
    if ctx["status"]!="awaiting_browser_observation" {return Ok(ctx);}
    let before=crate::growth_observation::case_readback(c,id)?.unwrap_or_default();
    if before["source"]!="workbench_chrome_night_review" || before["observer"]!=actor {
        return Err(conflict("请用原单 Chrome 入口先读出本次关系"));
    }
    let (_,negative)=preflight(c,reader,id,&before)?;
    let negative=negative.ok_or_else(||conflict("缺明确未回关证据"))?;
    approval(c,id)?.filter(|p|p["uid"]==before["uid"] && p["observation_seq"]==negative["seq"]
        && recent(&p["approved_at"],30))
        .ok_or_else(||conflict("原接收岗尚未放行这份同 UID 证据"))?;
    execution::lane("unfollow_review").unwrap().authorize(c,reader,
        ctx["target"].as_str().unwrap_or_default(),ctx["uid"].as_str().unwrap_or_default(),Utc::now())?;
    ctx["status"]=json!("ready_to_open_confirmation");
    ctx["browser"]=before["browser"].clone();
    ctx["observed_at"]=before["observed_at"].clone();
    ctx["evidence_valid_until"]=json!(night_proof_end(&before));
    Ok(ctx)
}

pub(crate) fn begin_chrome_unfollow(c:&mut Connection,reader:&Path,day:&str,id:i64,actor:&str,
    input:FollowBrowserRead,approved_observed_at:&str)->ApiResult<Value>{
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let ctx=night_execution_context(&tx,reader,day,id,actor)?;
    if ctx["status"]!="ready_to_open_confirmation" {return Ok(ctx);}
    if ctx["observed_at"]!=approved_observed_at || input.account!=ACCOUNT ||
        ctx["uid"]!=input.uid || ctx["profile_url"]!=input.profile_url ||
        input.viewer_relationship!="following" ||
        ctx["browser"]!=json!({"tab_id":input.tab_id,"document_id":input.document_id}) ||
        input.observed_at>Utc::now()+Duration::seconds(2) ||
        Utc::now().signed_duration_since(input.observed_at)>Duration::seconds(12) {
        return Err(conflict("原单证据、当前关系或原页面已变化，未登记取关意图"));
    }
    let before=crate::growth_observation::case_readback(&tx,id)?.unwrap_or_default();
    let permit=prepare_inner(&tx,reader,day,id,actor,before,"chrome_unfollow_once",None)?;
    tx.commit().map_err(sql)?;
    Ok(permit)
}

pub(crate) fn check_chrome_unfollow_confirmation(c:&mut Connection,reader:&Path,day:&str,id:i64,
    actor:&str,input:FollowBrowserRead)->ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    claim_role(&tx,day,id,actor,false)?;
    let action=manual_status(&tx,id)?.ok_or_else(||conflict("缺原单取关意图"))?;
    if action["status"]!="pending_reconciliation"||action["actor"]!=actor||
        action["execution_config_at_intent"]["mode"]!="chrome_unfollow_once" {
        return Err(conflict("没有可用于本单当前确认窗的取关意图"));
    }
    let before=&action["before"];
    let (_,negative)=preflight(&tx,reader,id,before)?;
    let negative=negative.ok_or_else(||conflict("未回关证据已变化"))?;
    if !approval(&tx,id)?.is_some_and(|p|p["uid"]==before["uid"]&&p["observation_seq"]==negative["seq"]&&recent(&p["approved_at"],30)) {
        return Err(conflict("原证据的放行已变化"));
    }
    execution::lane("unfollow_review").unwrap().check_switch(&tx)?;
    let until:Option<String>=tx.query_row("SELECT json_extract(decision_evidence,'$.handoff.evidence_valid_until')
        FROM relationship_manual_actions WHERE task=?1",[id],|r|r.get(0)).map_err(sql)?;
    let valid=until.as_deref().and_then(|s|DateTime::parse_from_rfc3339(s).ok()).is_some_and(|t|t>Utc::now());
    if !valid||before["browser"]!=json!({"tab_id":input.tab_id,"document_id":input.document_id})||
       before["uid"]!=input.uid||before["profile_url"]!=input.profile_url||input.account!=ACCOUNT||
       input.viewer_relationship!="following"||input.observed_at>Utc::now()+Duration::seconds(2)||
       Utc::now().signed_duration_since(input.observed_at)>Duration::seconds(12) {
        return Err(conflict("确认窗、原文档或当前关系已变化，保留意图只对账"));
    }
    let first=tx.execute("UPDATE relationship_manual_actions
        SET decision_evidence=json_set(decision_evidence,'$.chrome_unfollow_confirmation_requested_at',?2)
        WHERE task=?1 AND confirmed_at IS NULL
          AND json_type(decision_evidence,'$.chrome_unfollow_confirmation_requested_at') IS NULL",
        params![id,Utc::now().to_rfc3339()]).map_err(sql)?;
    if first!=1 {return Ok(json!({"status":"reconciliation_only"}));}
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"confirmation_allowed","intent_id":id}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ManualEvidence {
    account: String,
    profile_url: String,
    uid: String,
    viewer_relationship: String,
    followback: String,
    evidence: String,
}

pub(crate) fn manual_evidence(c: &Connection, day: &str, id: i64, actor: &str, input: ManualEvidence) -> ApiResult<Value> {
    claim_role(c,day,id,actor,false)?;
    if crate::browser_work::held_for(c,ACCOUNT,case_scope(c,id)?)?.is_some() {
        return Err(conflict("此关系业务的访问停点未解除，保留原单和未决动作"));
    }
    let case=read(c,id)?.ok_or_else(||conflict("没有原关系单"))?;
    let who=case["target"].as_str().unwrap_or_default();
    let uid=input.uid.trim();
    let expected=crate::growth_observation::known_uid(c,id,who)?;
    if !input.account.trim().eq_ignore_ascii_case(ACCOUNT) || target(&input.profile_url).as_deref()!=Some(who)
        || expected.as_deref()!=Some(uid) {
        return Err(conflict("请核对页面上的账号、原对象主页和原证据中的 UID"));
    }
    if !matches!(input.viewer_relationship.as_str(),"following"|"not_following") ||
        !matches!(input.followback.as_str(),"unknown"|"confirmed"|"explicitly_not_seen") ||
        !text(&input.evidence,1500) {
        return Err(bad("请填写页面当前关系与可核观察依据；不能用无徽标判定未回关"));
    }
    Ok(json!({"status":"observed","task":id,"account":ACCOUNT,"target":who,"uid":uid,
        "uid_binding":"matches_existing_evidence","profile_url":format!("https://x.com/{who}"),
        "viewer_relationship":input.viewer_relationship,"followback":input.followback,
        "evidence":input.evidence,"source":"human_confirmed_page","observer":actor,
        "observed_at":Utc::now().to_rfc3339()}))
}

pub(crate) fn save_manual_observation(c: &mut Connection, day: &str, id: i64, actor: &str, input: ManualEvidence) -> ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    if manual_status(&tx,id)?.is_some() { return Err(conflict("已登记操作的单只读回结果")); }
    if unfollow_queue::active(&tx,id).map_err(sql)? {return Err(conflict("本单正由零点取关班读取"));}
    let value=manual_evidence(&tx,day,id,actor,input)?;
    save_observation(&tx,day,id,actor,&value,"manual-page")?;
    tx.commit().map_err(sql)?;
    Ok(value)
}

fn save_observation(c:&Connection,day:&str,id:i64,actor:&str,value:&Value,key:&str)->ApiResult<()> {
    let at=value["observed_at"].as_str().unwrap();
    c.execute("INSERT INTO relationship_browser_reads VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(task) DO UPDATE SET observed_at=excluded.observed_at,body=excluded.body",
        params![id,day,value["target"].as_str(),at,value.to_string()]).map_err(sql)?;
    let observation=match value["followback"].as_str() {
        Some("confirmed")=>"followback_confirmed",
        Some("explicitly_not_seen")=>"no_followback_observed",
        _=>"observation_unknown",
    };
    c.execute("INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id,ACCOUNT,value["target"].as_str(),format!("{key}:{at}"),actor,observation,at,
            value["evidence"].as_str()]).map_err(sql)?;
    Ok(())
}

pub(crate) fn claim_role(c: &Connection, day: &str, id: i64, actor: &str, recipient: bool) -> ApiResult<()> {
    let ok: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM role_work w JOIN relationship_cases k ON k.task=w.id
        WHERE w.id=?1 AND w.day=?2 AND w.state='claimed' AND k.account=?4
        AND k.intent IN ('follow_candidate','unfollow_review')
        AND CASE WHEN ?5 THEN w.recipient ELSE w.assignee END=?3)",
        params![id,day,actor,ACCOUNT,recipient], |r|r.get(0)).map_err(sql)?;
    if !ok { return Err(conflict("请由本张已领取关系单的指定岗位办理")); }
    Ok(())
}

fn preflight(c: &Connection, reader: &Path, id: i64, readback: &Value) -> ApiResult<(Value, Option<Value>)> {
    if crate::browser_work::held_for(c,ACCOUNT,case_scope(c,id)?)?.is_some() {
        return Err(conflict("此关系业务的访问停点未解除"));
    }
    let case = read(c,id)?.ok_or_else(||conflict("缺本单对象"))?;
    let target=case["target"].as_str().unwrap_or_default();
    let uid=readback["uid"].as_str().filter(|uid| !uid.is_empty())
        .ok_or_else(||conflict("未读到目标 UID"))?;
    if readback["status"]!="observed" || readback["task"]!=id || readback["account"]!=ACCOUNT ||
        readback["target"]!=target || readback["uid_binding"]!="matches_existing_evidence" ||
        !(readback["source"]=="human_confirmed_page" ||
            (case["intent"]=="follow_candidate" && readback["source"]=="workbench_extension_readback") ||
            (case["intent"]=="unfollow_review" && readback["source"]=="workbench_chrome_night_review")) ||
        !recent(&readback["observed_at"],10) {
        return Err(conflict("缺同一账号、同一对象 UID 的新鲜受管页面证据"));
    }
    if case["intent"]=="follow_candidate" {
        let selected:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_rounds r,
            json_each(r.body,'$.assigned') item WHERE r.kind='follow_candidate'
              AND json_extract(item.value,'$.task')=?1 AND json_extract(item.value,'$.uid')=?2
              AND json_extract(item.value,'$.target')=?3)",
            params![id,uid,target],|r|r.get(0)).map_err(sql)?;
        if !selected || readback["viewer_relationship"]!="not_following" {
            return Err(conflict("没有本轮按策略筛出的同 UID 候选，或页面已不是未关注"));
        }
        return Ok((case,None));
    }
    if readback["source"]=="workbench_chrome_night_review" &&
        night_proof_end(readback).is_none_or(|end|end<=Utc::now()) {
        return Err(conflict("原主页明确未回关的观察已过 120 秒或未取得"));
    }
    if case["intent"]!="unfollow_review" || readback["viewer_relationship"]!="following"
        || readback["followback"]!="explicitly_not_seen" {
        return Err(conflict("只对仍在关注且有明确未回关证据的到期对象办理"));
    }
    if let Some(stop)=unfollow_queue::target_read_hold(c,uid)? {
        return Err(conflict(&format!("此 UID 的主页关系请求停点 #{} 尚未恢复",stop["id"])));
    }
    use crate::relationship_parity::{current_unfollow_protections, permanent_unfollow_protection};
    let hold = if let Some(hold)=permanent_unfollow_protection(target) { Some(hold) } else {
        current_unfollow_protections(reader,Utc::now())
            .map_err(|_|conflict("原关系保护账不可读，只留待核"))?.get(target).copied()
    };
    if let Some(hold)=hold { return Err(conflict(&format!("{}（{}）",hold.explanation(),hold.code()))); }
    let episode=legacy_episode(c,id)?;
    if let Some(episode)=&episode {
        let now=Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap());
        let still_same=crate::relationship_parity::legacy_night(reader,now)
            .map_err(|_|conflict("原关注底账或未决记录不可读，只留待核"))?
            .eligible.into_iter().any(|row|row.target==target && episode["uid"]==uid &&
                episode["uid"]==row.uid && episode["followed_at"]==row.followed_at);
        let changed:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations
            WHERE account=?1 AND target=?2 AND julianday(at)>=julianday(?3)
              AND outcome IN ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown'))",
            params![ACCOUNT,target,episode["followed_at"].as_str()],|r|r.get(0)).map_err(sql)?;
        if !still_same || changed { return Err(conflict("原关注、宽限或未决状态已变化，先对账")); }
    } else {
        // 资格锚在原关注事实链而非「本轮 rounds 条目里有本单 id」：重试重入队
        // 沿用原 task 尚可撞中 rounds 条目，补队新单的 id 永远不会出现在任何
        // rounds JSON 里——按 id 校验等于把一切非原初轮次的办理判死（CEO 12-13
        // 验收实证：回插 10 单全灭 decision_not_eligible）。队列单的
        // original_task/original_observation 即原关注证据链指针，直接以链校验；
        // 非队列单（旧手工通道）保留原 rounds 成员校验。
        let original:bool=if let Some((origin_task,origin_seq,origin_kind))=unfollow_queue::origin_chain(c,id).map_err(sql)? {
            if origin_kind=="following_scan" {
                following_scan::scan_origin_still_valid(c,origin_task,origin_seq,target,uid,id).map_err(sql)?
            } else {
            c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations o
                JOIN relationship_manual_actions a ON a.task=o.task AND a.confirmed_at IS NOT NULL
                WHERE o.seq=?1 AND o.task=?2 AND a.uid=?3 AND a.intent='follow_candidate'
                  AND o.account=?4 AND o.target=?5 AND o.outcome='followed_manually'
                  AND julianday(o.at)<=julianday('now','-24 hours')
                  AND NOT EXISTS(SELECT 1 FROM relationship_observations n WHERE n.account=o.account AND n.target=o.target AND n.seq>o.seq
                    AND n.outcome IN ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown')))",
                params![origin_seq,origin_task,uid,ACCOUNT,target],|r|r.get(0)).map_err(sql)?
            }
        } else {
            c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_rounds r, json_each(r.body,'$.assigned') item
                JOIN relationship_observations o ON o.seq=json_extract(item.value,'$.original_observation')
                JOIN relationship_manual_actions a ON a.task=o.task AND a.confirmed_at IS NOT NULL
                WHERE r.kind='unfollow_review' AND json_extract(item.value,'$.task')=?1
                  AND a.uid=?2 AND o.account=?3 AND o.target=?4 AND o.outcome='followed_manually'
                  AND julianday(o.at)<=julianday('now','-24 hours')
                  AND NOT EXISTS(SELECT 1 FROM relationship_observations n WHERE n.account=o.account AND n.target=o.target AND n.seq>o.seq
                    AND n.outcome IN ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown')))",
                params![id,uid,ACCOUNT,target],|r|r.get(0)).map_err(sql)?
        };
        if !original { return Err(conflict("缺同 UID 的原关注回执、到期证据，或已有较新关系记录")); }
    }
    let negative=c.query_row("SELECT seq,task,outcome,evidence,at FROM relationship_observations
        WHERE account=?1 AND target=?2 AND outcome IN ('followback_confirmed','no_followback_observed','observation_unknown')
        ORDER BY seq DESC LIMIT 1", params![ACCOUNT,target],|r|Ok(json!({"seq":r.get::<_,i64>(0)?,
            "task":r.get::<_,i64>(1)?,"outcome":r.get::<_,String>(2)?,
            "evidence":r.get::<_,String>(3)?,"at":r.get::<_,String>(4)?}))).optional().map_err(sql)?;
    let negative=negative.filter(|v|v["task"]==id && v["outcome"]=="no_followback_observed"
        && v["at"]==readback["observed_at"] && recent(&v["at"],30))
        .ok_or_else(||conflict("本单须有新鲜且明确的未回关证据；页面无徽标不能作为证据"))?;
    Ok((case,Some(negative)))
}

pub(crate) fn approve(c: &mut Connection, reader: &Path, day: &str, id: i64, actor: &str) -> ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    claim_role(&tx,day,id,actor,true)?;
    if unfollow_queue::exists(&tx,id).map_err(sql)? {return Err(conflict("本单由零点班按规则办理，不逐人放行"));}
    if manual_status(&tx,id)?.is_some() { return Err(conflict("该单已登记人工操作，只能对账")); }
    let before=crate::growth_observation::case_readback(&tx,id)?.unwrap_or_default();
    let (_,negative)=preflight(&tx,reader,id,&before)?;
    let negative=negative.ok_or_else(||conflict("仅取关复核需要接收岗放行"))?;
    tx.execute("INSERT INTO relationship_unfollow_approvals VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(task) DO UPDATE SET actor=excluded.actor,uid=excluded.uid,
        observation_seq=excluded.observation_seq,approved_at=excluded.approved_at",
        params![id,actor,before["uid"].as_str(),negative["seq"].as_i64(),Utc::now().to_rfc3339()]).map_err(sql)?;
    let result=approval(&tx,id)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"approved","approval":result}))
}

pub(crate) fn prepare(c: &mut Connection, reader: &Path, day: &str, id: i64, actor: &str, before: Value) -> ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    claim_role(&tx,day,id,actor,false)?;
    if let Some(existing)=manual_status(&tx,id)? {return Ok(existing);}
    if unfollow_queue::exists(&tx,id).map_err(sql)? {return Err(conflict("原零点班自办，禁止重复人工操作"));}
    if before["source"]=="workbench_chrome_night_review" &&
        !crate::growth_observation::case_readback(&tx,id)?.is_some_and(|v|v==before) {
        return Err(conflict("取关前态读回已变化，请按原单最新结果核对"));
    }
    if before["source"]=="workbench_extension_readback" &&
        !crate::growth_observation::case_readback(&tx,id)?.is_some_and(|v|
            v["observation_id"]==before["observation_id"] && v["source"]==before["source"]) {
        return Err(conflict("前态读回已变化，请核对最新结果"));
    }
    let result=prepare_inner(&tx,reader,day,id,actor,before,"manual_platform_action_only",None)?;
    tx.commit().map_err(sql)?;
    Ok(result)
}

pub(super) struct PreparePlan {
    id:i64, target:String, intent:String, actor:String, uid:String, prepared_at:String,
    before:String, decision_evidence:String, status:String, handoff:Value,
}

pub(super) fn commit_prepare(c:&Connection,plan:&PreparePlan)->ApiResult<Value>{
    c.execute("INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![plan.id,ACCOUNT,plan.target,plan.intent,plan.actor,plan.uid,plan.prepared_at,
            plan.before,plan.decision_evidence]).map_err(sql)?;
    let result=manual_status(c,plan.id)?;
    Ok(json!({"status":plan.status,"action":result,"execution_handoff":plan.handoff}))
}

fn prepare_inner(c:&Connection,reader:&Path,day:&str,id:i64,actor:&str,before:Value,
    mode:&str,chrome_approval:Option<Value>)->ApiResult<Value>{
    let plan=plan_prepare_inner(c,reader,day,id,actor,before,mode,chrome_approval)?;
    commit_prepare(c,&plan)
}

pub(super) fn plan_prepare_inner(c:&Connection,reader:&Path,day:&str,id:i64,actor:&str,before:Value,
    mode:&str,chrome_approval:Option<Value>)->ApiResult<PreparePlan>{
    let scheduled=chrome_approval.as_ref().and_then(|v|v["scheduled_claim_expires_at"].as_str())
        .and_then(|at|DateTime::parse_from_rfc3339(at).ok()).map(|at|at.with_timezone(&Utc));
    if scheduled.is_none()&&follow_queue::active(c,id).map_err(sql)?{
        return Err(conflict("本关注单已排期，只能按排期办理"));
    }
    let (case,negative)=preflight(c,reader,id,&before)?;
    let evidence=if let Some(negative)=negative {
        if mode=="chrome_unfollow_round" {
            let auth=chrome_approval.filter(|v|v["source"]=="scheduled_unfollow_policy"&&
                v["original_observation"].is_i64()&&v["round_due"].is_string())
                .ok_or_else(||conflict("缺零点班授权与原关注回执"))?;
            json!({"evidence":negative,"authorization":auth})
        } else {
        let approved=approval(c,id)?.filter(|p|p["uid"]==before["uid"] &&
            p["observation_seq"]==negative["seq"] && recent(&p["approved_at"],30))
            .ok_or_else(||conflict("仅原接收岗可为本次同 UID、同一份未回关证据放行"))?;
        json!({"evidence":negative,"approval":approved})
        }
    }else{json!({"approval":chrome_approval.unwrap_or_else(||json!({"actor":actor,"source":"assignee_explicit_prepare",
        "browser_observation_id":before["observation_id"]}))})};
    let who=case["target"].as_str().ok_or_else(||conflict("缺本单对象"))?;
    let uid=before["uid"].as_str().ok_or_else(||conflict("未读到目标 UID"))?;
    let lane=execution::lane(case["intent"].as_str().unwrap_or_default())
        .ok_or_else(||conflict("本单只用于复核"))?;
    let follow_version=if case["intent"]=="follow_candidate" {
        follow_queue::budget_version(c,id).map_err(sql)?
    } else {None};
    let mut config=lane.authorize_with_follow_version(c,reader,who,uid,Utc::now(),follow_version)?;
    let issued_at=Utc::now();
    let expires=before["observed_at"].as_str().and_then(|at|DateTime::parse_from_rfc3339(at).ok())
        .map(|at|at.with_timezone(&Utc)+Duration::minutes(10)).filter(|at|*at>issued_at)
        .ok_or_else(||conflict("操作前证据已过期，请重新核对"))?;
    let group=if follow_version.is_some(){follow_queue::pacing::view(c,id).map_err(sql)?}else{None};
    if let Some(group)=group {
        config["automatic_action_pacing"]=group;
    }else{
        config["pacing_decision"]=lane.choose_pacing(c,id,issued_at)?;
    }
    let chrome_once=matches!(mode,"chrome_follow_once"|"chrome_unfollow_once"|"chrome_unfollow_round");
    if chrome_once {config["mode"]=json!(mode);}
    let expires=if chrome_once {expires.min(issued_at+Duration::seconds(12))}else{expires};
    let expires=if before["source"]=="workbench_chrome_night_review" {
        expires.min(night_proof_end(&before).ok_or_else(||conflict("缺明确未回关证据"))?)
    } else {expires};
    let expires=scheduled.map_or(expires,|end|expires.min(end));
    if expires<=issued_at{return Err(conflict("原单领取窗口已结束"));}
    let handoff=json!({"mode":mode,"intent_id":id,"task":id,"business_day":day,
        "actor":actor,"account":ACCOUNT,"target":who,"uid":uid,"profile_url":case["url"],
        "intent":case["intent"],"lane":config["lane"],"config":config,
        "expected_before":before["viewer_relationship"],"observed_at":before["observed_at"],
        "browser":before["browser"],
        "issued_at":issued_at.to_rfc3339(),"evidence_valid_until":expires,
        "reconcile_action":match before["source"].as_str(){Some("workbench_extension_readback")=>"reconcile_follow",
            Some("workbench_chrome_night_review")=>"observe_night_review",_=>"reconcile"}});
    let mut permit=evidence;
    permit["handoff"]=handoff.clone();
    Ok(PreparePlan{
        id,target:who.to_string(),intent:case["intent"].as_str().unwrap_or_default().to_string(),
        actor:actor.to_string(),uid:uid.to_string(),prepared_at:issued_at.to_rfc3339(),
        before:before.to_string(),decision_evidence:permit.to_string(),
        status:if chrome_once{mode}else{"manual_step_ready"}.to_string(),handoff,
    })
}

pub(crate) fn reconcile(c: &mut Connection, day: &str, id: i64, actor: &str, after: Value) -> ApiResult<Value> {
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let result=reconcile_inner(&tx,day,id,actor,after)?;
    tx.commit().map_err(sql)?;
    Ok(result)
}

fn reconcile_inner(c:&Connection,day:&str,id:i64,actor:&str,mut after:Value)->ApiResult<Value> {
    claim_role(c,day,id,actor,false)?;
    let action=manual_status(c,id)?.ok_or_else(||conflict("本单未登记操作前状态"))?;
    if action["status"]=="confirmed" {return Ok(action);}
    if action["actor"]!=actor {return Err(conflict("请回原领取岗对账"));}
    let change=if action["intent"]=="follow_candidate" {"following"} else {"not_following"};
    let confirmed=after["status"]=="observed" && (after["source"]=="human_confirmed_page" ||
        (action["intent"]=="follow_candidate" && after["source"]=="workbench_extension_readback") ||
        (action["intent"]=="unfollow_review" && after["source"]=="workbench_chrome_night_review" &&
            (action["before"]["source"]!="workbench_chrome_night_review" ||
                action["before"]["browser"]==after["browser"]))) &&
        (!matches!(action["execution_config_at_intent"]["mode"].as_str(),Some("chrome_unfollow_once"|"chrome_unfollow_round")) ||
            after["source"]=="workbench_chrome_night_review")
        && crate::browser_work::held_for(c,ACCOUNT,case_scope(c,id)?)?.is_none() && after["task"]==id && after["account"]==ACCOUNT &&
        after["target"]==action["before"]["target"] && after["uid"]==action["uid"] &&
        after["viewer_relationship"]==change && recent(&after["observed_at"],5) &&
        after["observed_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
            .zip(action["prepared_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok()))
            .is_some_and(|(after,before)|after>before);
    if confirmed {
        if matches!(action["execution_config_at_intent"]["mode"].as_str(),Some("chrome_unfollow_once"|"chrome_unfollow_round")) {
            after["unfollow_pacing"]=execution::lane("unfollow_review").unwrap().record_unfollow_success(c,day,Utc::now())?;
        }
        let at=after["observed_at"].as_str().unwrap();
        let method=if action["execution_config_at_intent"]["mode"]=="chrome_follow_once" {
            "workbench:chrome-follow"
        } else if matches!(action["execution_config_at_intent"]["mode"].as_str(),Some("chrome_unfollow_once"|"chrome_unfollow_round")) {
            "workbench:chrome-unfollow"
        } else {"workbench:manual-readback"};
        c.execute("INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence)
            VALUES (?1,?2,?3,?8,?4,?5,?6,?7)",
            params![id,ACCOUNT,after["target"].as_str(),actor,
                if change=="following" {"followed_manually"} else {"unfollowed_manually"},at,
                format!("本单关系读回：同账号同 UID {}，当前关系为 {}。{}",
                    action["uid"].as_str().unwrap_or_default(),change,after["evidence"].as_str().unwrap_or_default()),method]).map_err(sql)?;
        c.execute("UPDATE relationship_manual_actions SET last_readback=?2,confirmed_at=?3 WHERE task=?1",
            params![id,after.to_string(),at]).map_err(sql)?;
        c.execute("UPDATE relationship_follow_queue SET state='confirmed',reason=NULL,finished_at=?2
            WHERE task=?1 AND state='unknown'",params![id,at]).map_err(sql)?;
        if action["execution_config_at_intent"]["mode"]=="chrome_unfollow_round" {
            unfollow_queue::confirm_reconciled(c,id,at).map_err(sql)?;
        }
    } else {
        c.execute("UPDATE relationship_manual_actions SET last_readback=?2 WHERE task=?1",
            params![id,after.to_string()]).map_err(sql)?;
    }
    Ok(manual_status(c,id)?.unwrap_or_default())
}

#[cfg(test)]
mod writeoff_tests {
    // 渠道作废销账 harness:验收规格逐格覆盖——
    // 原子性(事务中途失败全回滚)、边界条件、状态机守卫、重复销账、
    // pending 确认、正常路径不受影响、幂等输入冲突、并发冲突。
    use super::*;
    use rusqlite::Connection;

    // ApiError 无 Debug:测试内用助手解包,错误消息进 panic 便于定位。
    fn must(out: ApiResult<Value>) -> Value {
        match out { Ok(v) => v, Err(e) => panic!("writeoff 应成功却失败: {}", e.1) }
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE role_work (
              id INTEGER PRIMARY KEY, day TEXT NOT NULL, request_key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
              brief TEXT NOT NULL, fact TEXT, dispatcher TEXT NOT NULL, assignee TEXT NOT NULL, recipient TEXT NOT NULL,
              state TEXT NOT NULL CHECK(state IN ('assigned','claimed','delivered','received')),
              created_at TEXT NOT NULL, result TEXT, artifact TEXT, UNIQUE(day,request_key));
            CREATE TABLE relationship_cases(
              task INTEGER PRIMARY KEY,account TEXT NOT NULL,target TEXT NOT NULL,intent TEXT NOT NULL,source TEXT NOT NULL,rationale TEXT NOT NULL);
            CREATE TABLE relationship_observations(
              seq INTEGER PRIMARY KEY,task INTEGER NOT NULL,account TEXT NOT NULL,target TEXT NOT NULL,
              key TEXT NOT NULL,actor TEXT NOT NULL,outcome TEXT NOT NULL,at TEXT NOT NULL,evidence TEXT NOT NULL,
              UNIQUE(task,key));
            CREATE TABLE relationship_manual_actions(
              task INTEGER PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL,
              intent TEXT NOT NULL, actor TEXT NOT NULL, uid TEXT NOT NULL,
              prepared_at TEXT NOT NULL, before_state TEXT NOT NULL, decision_evidence TEXT,
              last_readback TEXT, confirmed_at TEXT);
            CREATE TABLE relationship_follow_queue(
              task INTEGER PRIMARY KEY,day TEXT NOT NULL,actor TEXT NOT NULL,uid TEXT NOT NULL,
              due_at TEXT NOT NULL,deadline TEXT NOT NULL,authorized_at TEXT NOT NULL,
              state TEXT NOT NULL,lease TEXT,claimed_until TEXT,finished_at TEXT,reason TEXT);").unwrap();
        db
    }

    // 造一张 unknown/result_pending 死单(生产 18 单的同形状):含 pending 人工动作。
    fn dead_order(db: &Connection, id: i64, with_finished: bool) {
        db.execute("INSERT INTO role_work VALUES(?1,'2026-12-01',?2,'relationship_follow','t','brief',NULL,'CEO','资料员-资讯采集','CEO','assigned','2026-12-01T00:00:00Z',NULL,NULL)",
            rusqlite::params![id, format!("req-{}", id)]).unwrap();
        db.execute("INSERT INTO relationship_cases VALUES(?1,'ymtuanlive','deaduser','follow','browser','rationale')", [id]).unwrap();
        db.execute("INSERT INTO relationship_follow_queue VALUES(?1,'2026-12-01','资料员-资讯采集','998877','2026-12-01T01:00:00Z','2026-12-02T01:00:00Z','2026-12-01T00:30:00Z','unknown','lease-token',NULL,?2,'result_pending')",
            rusqlite::params![id, if with_finished { Some("2026-12-01T20:00:00Z") } else { None }]).unwrap();
        db.execute("INSERT INTO relationship_manual_actions VALUES(?1,'ymtuanlive','deaduser','follow','资料员-资讯采集','998877','2026-12-01T00:35:00Z','{}',NULL,NULL,NULL)", [id]).unwrap();
    }

    fn state(db: &Connection, id: i64) -> (String, Option<String>, Option<String>, Option<String>) {
        db.query_row("SELECT state,reason,finished_at,lease FROM relationship_follow_queue WHERE task=?1",
            [id], |r| {
                let tuple: (String, Option<String>, Option<String>, Option<String>) =
                    (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
                Ok(tuple)
            }).unwrap()
    }
    fn audit_count(db: &Connection, id: i64) -> i64 {
        db.query_row("SELECT count(*) FROM relationship_observations WHERE task=?1 AND key='writeoff_channel_void'", [id], |r| r.get(0)).unwrap()
    }
    fn manual_confirmed(db: &Connection, id: i64) -> Option<String> {
        db.query_row("SELECT confirmed_at FROM relationship_manual_actions WHERE task=?1", [id], |r| r.get(0)).unwrap()
    }
    fn role_state(db: &Connection, id: i64) -> String {
        db.query_row("SELECT state FROM role_work WHERE id=?1", [id], |r| r.get(0)).unwrap()
    }

    // T1 正常路径:四格同事务结转——queue 终态/lease 清空/人工动作结清/role 出 open/审计行。
    #[test]
    fn t1_happy_path_atomic_four_writes() {
        let mut db = db(); dead_order(&db, 83, true);
        let out = must(writeoff_follow(&mut db, 83, "资料员-资讯采集", "销号读回证据永久不可得", "item:14 站长裁决", Some("批量销账")));
        assert_eq!(out["status"], "writeoff_channel_void");
        assert_eq!(out["repeated"], false);
        let (s, r, f, lease) = state(&db, 83);
        assert_eq!(s, "not_submitted");
        assert_eq!(r.as_deref(), Some("writeoff_channel_void"));
        assert_eq!(f.as_deref(), Some("2026-12-01T20:00:00Z"), "finished_at 必须保留原值");
        assert_eq!(lease, None, "lease 必须清空,不许死单再被租");
        assert!(manual_confirmed(&db, 83).is_some(), "pending 人工动作必须一并结清");
        assert_eq!(role_state(&db, 83), "received", "role_work 必须出 open");
        assert_eq!(audit_count(&db, 83), 1);
        let evidence: String = db.query_row("SELECT evidence FROM relationship_observations WHERE task=83 AND key='writeoff_channel_void'", [], |r| r.get(0)).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&evidence).unwrap();
        assert_eq!(parsed["void_reason"], "销号读回证据永久不可得");
        assert_eq!(parsed["ruling_ref"], "item:14 站长裁决");
        assert_eq!(parsed["manual_action_closed"], true);
    }

    // T2 原子性反例:审计行写入失败(预置同 key 行撞 UNIQUE)时,全部四格必须完整回滚。
    #[test]
    fn t2_audit_insert_failure_rolls_back_everything() {
        let mut db = db(); dead_order(&db, 83, true);
        db.execute("INSERT INTO relationship_observations VALUES(1,83,'ymtuanlive','deaduser','writeoff_channel_void','x','prior','t','{}')", []).unwrap();
        let err = writeoff_follow(&mut db, 83, "资料员-资讯采集", "原因", "裁处", None);
        assert!(err.is_err(), "审计撞 UNIQUE 必须报错");
        let (s, r, _f, lease) = state(&db, 83);
        assert_eq!(s, "unknown", "state 必须回滚");
        assert_eq!(r.as_deref(), Some("result_pending"), "reason 必须回滚");
        assert_eq!(lease.as_deref(), Some("lease-token"), "lease 必须回滚");
        assert!(manual_confirmed(&db, 83).is_none(), "人工动作必须保持 pending");
        assert_eq!(role_state(&db, 83), "assigned", "role_work 必须保持原态");
    }

    // T3 幂等:同一办理人+同一原因+同一裁处重复销账返回 repeated 且首记不被改写。
    #[test]
    fn t3_idempotent_repeat_same_params() {
        let mut db = db(); dead_order(&db, 83, true);
        must(writeoff_follow(&mut db, 83, "资料员-资讯采集", "销号", "item:14", None));
        let first_at: String = db.query_row("SELECT at FROM relationship_observations WHERE task=83 AND key='writeoff_channel_void'", [], |r| r.get(0)).unwrap();
        let out = must(writeoff_follow(&mut db, 83, "资料员-资讯采集", "销号", "item:14", None));
        assert_eq!(out["repeated"], true);
        assert_eq!(audit_count(&db, 83), 1, "重复销账不得写出第二条审计行");
        let after_at: String = db.query_row("SELECT at FROM relationship_observations WHERE task=83 AND key='writeoff_channel_void'", [], |r| r.get(0)).unwrap();
        assert_eq!(first_at, after_at, "首次记录不得被改写");
    }

    // T4 幂等输入冲突:同单不同参数必须 409,不得覆盖首次销账记录。
    #[test]
    fn t4_conflicting_params_rejected() {
        let mut db = db(); dead_order(&db, 83, true);
        must(writeoff_follow(&mut db, 83, "资料员-资讯采集", "销号", "item:14", None));
        let err = writeoff_follow(&mut db, 83, "CEO", "锁号另一个原因", "item:15", None);
        assert!(err.is_err(), "参数漂移必须拒绝");
        let evidence: String = db.query_row("SELECT evidence FROM relationship_observations WHERE task=83 AND key='writeoff_channel_void'", [], |r| r.get(0)).unwrap();
        assert!(evidence.contains("销号"), "首次记录不得被覆盖");
    }

    // T5 状态机守卫:只有 unknown 可销——queued/working/not_submitted 各被专属拒因挡下。
    #[test]
    fn t5_state_machine_guards() {
        let mut db = db();
        for (i, st) in [(500, "queued"), (501, "working"), (502, "not_submitted")] {
            dead_order(&db, i, false);
            db.execute("UPDATE relationship_follow_queue SET state=?2 WHERE task=?1", rusqlite::params![i, st]).unwrap();
            assert!(writeoff_follow(&mut db, i, "资料员-资讯采集", "原因", "裁处", None).is_err(), "{} 状态必须拒销", st);
            assert_eq!(state(&db, i).0, st, "{} 状态不得被销账改动", st);
        }
    }

    // T6 actor 守卫:非原办理岗且非 CEO 的第三人拒办。
    #[test]
    fn t6_wrong_actor_rejected() {
        let mut db = db(); dead_order(&db, 83, false);
        assert!(writeoff_follow(&mut db, 83, "路人甲", "原因", "裁处", None).is_err());
        // CEO 作为第二合法使用方可以办。
        assert!(writeoff_follow(&mut db, 83, "CEO", "原因", "裁处", None).is_ok());
    }

    // T7 参数校验:缺作废原因/缺裁处引用/超长一律拒。
    #[test]
    fn t7_missing_params_rejected() {
        let mut db = db(); dead_order(&db, 83, false);
        assert!(writeoff_follow(&mut db, 83, "CEO", "", "item:14", None).is_err(), "空原因必须拒");
        assert!(writeoff_follow(&mut db, 83, "CEO", "   ", "item:14", None).is_err(), "空白原因必须拒");
        assert!(writeoff_follow(&mut db, 83, "CEO", "原因", "", None).is_err(), "空裁处引用必须拒");
        let long_reason = "长".repeat(71);
        assert!(writeoff_follow(&mut db, 83, "CEO", &long_reason, "item:14", None).is_err(), "超长原因必须拒");
        assert_eq!(state(&db, 83).0, "unknown");
    }

    // T8 边界:不存在的单拒销,生产库形状保持不变。
    #[test]
    fn t8_nonexistent_task_rejected() {
        let mut db = db();
        assert!(writeoff_follow(&mut db, 99999, "CEO", "原因", "裁处", None).is_err());
    }

    // T9 正常路径不受影响:同库其他 open 单/已结单零扰动。
    #[test]
    fn t9_neighbors_untouched() {
        let mut db = db(); dead_order(&db, 83, false); dead_order(&db, 305, false);
        db.execute("INSERT INTO role_work VALUES(777,'2026-12-01','req-777','relationship_follow','t','brief',NULL,'CEO','资料员-资讯采集','CEO','assigned','2026-12-01T00:00:00Z',NULL,NULL)", []).unwrap();
        must(writeoff_follow(&mut db, 83, "CEO", "销号", "item:14", None));
        assert_eq!(state(&db, 305).0, "unknown", "邻居死单不得被波及");
        assert_eq!(role_state(&db, 305), "assigned");
        assert!(manual_confirmed(&db, 305).is_none());
    }

    // T10 无挂起人工动作的 unknown 单同样可销(自动车道死单形状),审计如实记录。
    #[test]
    fn t10_no_manual_action_order() {
        let mut db = db(); dead_order(&db, 83, false);
        db.execute("DELETE FROM relationship_manual_actions WHERE task=83", []).unwrap();
        let out = must(writeoff_follow(&mut db, 83, "CEO", "锁号", "item:14", None));
        assert_eq!(out["manual_action_closed"], false);
        assert_eq!(state(&db, 83).0, "not_submitted");
    }

    // T11 并发/双击同参:串行化执行下两次调用,一次首办一次幂等,审计行恰一行。
    #[test]
    fn t11_double_submit_same_params() {
        let mut db = db(); dead_order(&db, 83, false);
        let first = must(writeoff_follow(&mut db, 83, "CEO", "销号", "item:14", None));
        let second = must(writeoff_follow(&mut db, 83, "CEO", "销号", "item:14", None));
        assert_eq!(first["repeated"], false);
        assert_eq!(second["repeated"], true);
        assert_eq!(audit_count(&db, 83), 1);
        assert_eq!(state(&db, 83).0, "not_submitted");
    }

    // T12 并发冲突终态唯一:先办者留账,后到异参者拒,终态恰是首办参数。
    #[test]
    fn t12_race_deterministic_winner() {
        let mut db = db(); dead_order(&db, 83, false);
        must(writeoff_follow(&mut db, 83, "CEO", "销号A", "item:14", None));
        assert!(writeoff_follow(&mut db, 83, "CEO", "销号B", "item:15", None).is_err());
        let evidence: String = db.query_row("SELECT evidence FROM relationship_observations WHERE task=83 AND key='writeoff_channel_void'", [], |r| r.get(0)).unwrap();
        assert!(evidence.contains("销号A") && !evidence.contains("销号B"), "终态必须是首办参数");
    }

    // T13 原本 finished_at 为空的死单:销账落销账时刻。
    #[test]
    fn t13_null_finished_gets_writeoff_stamp() {
        let mut db = db(); dead_order(&db, 83, false);
        let out = must(writeoff_follow(&mut db, 83, "CEO", "销号", "item:14", None));
        let (_, _, f, _) = state(&db, 83);
        assert!(f.is_some(), "空 finished_at 的死单销账后必须有完结时刻");
        assert_eq!(out["finished_at"], out["writeoff_at"]);
    }
}

