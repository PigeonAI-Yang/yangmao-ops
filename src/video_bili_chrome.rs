use super::{
    local, published_bili_receipt, scheduled_slot, stamp, write_bili_capture,
    AutoTarget, BiliProbe, BILI_ACCOUNT,
};
use crate::{ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Duration, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

pub(crate) const MANUAL_TASK:&str="video_bili_manual";
const LANE: &str = "bilibili-metrics";
const SITE: &str = "bilibili-creator";
const PURPOSE: &str = "bilibili_creator_capture";
const LIST: &str = "https://member.bilibili.com/platform/upload-manager/article";
const CREATOR_ORIGIN: &str = "https://member.bilibili.com/platform/";

#[derive(Serialize, Deserialize)]
pub(crate) enum SavedCapture {
    Result(Option<Value>),
    Error(String),
}
impl SavedCapture {
    pub(crate) fn freeze(outcome: Result<Option<Value>>) -> Self {
        match outcome {
            Ok(value) => Self::Result(value),
            Err(e) => Self::Error(e.to_string()),
        }
    }
    pub(crate) fn into_result(self) -> Result<Option<Value>> {
        match self {
            Self::Result(value) => Ok(value),
            Self::Error(message) => Err(anyhow::anyhow!(message)),
        }
    }
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Siblings {
    pub x: SavedCapture,
    pub youtube: SavedCapture,
    pub wechat: SavedCapture,
}

pub(crate) enum Start {
    ParkRequired,
    Waiting,
    Immediate(Option<Value>),
}
pub(crate) enum Parent {
    NotChrome,
    Waiting,
    Ready {
        bili: Value,
        siblings: Option<Siblings>,
    },
}

pub(super) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS video_bili_chrome_transport(
        task_run INTEGER PRIMARY KEY, day TEXT NOT NULL, slot TEXT NOT NULL, state TEXT NOT NULL,
        planned_at TEXT NOT NULL, closes_at TEXT NOT NULL, delivery TEXT NOT NULL, work_id TEXT NOT NULL,
        lease TEXT, claimed_at TEXT, work_list TEXT, siblings TEXT, disposition TEXT,
        UNIQUE(day,slot), FOREIGN KEY(day,slot) REFERENCES video_collection_jobs(day,slot));")?;
    Ok(())
}

// Global desktop defaults apply to opening links, not to scheduled collection.
// The shared clock must also explicitly enable this transport before calling prepare.
pub(crate) fn selected(c: &Connection) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM desktop_browser_preferences
        WHERE scope=?1 AND engine='chrome')",
        [LANE],
        |r| r.get(0),
    )?)
}

fn logical_slot(slot: &str) -> Result<&'static str> {
    match slot {
        "scheduled-bili-evening" => Ok("video_evening"),
        "scheduled-bili-late" => Ok("video_late"),
        _ => anyhow::bail!("未知 B 站定时班次"),
    }
}

fn parent_enabled(c: &Connection, job: &Job) -> Result<bool> {
    if job.slot.starts_with("manual-bili-") {
        return Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM task_runs r
            JOIN video_collection_jobs j ON j.day=r.business_day AND j.slot=?5
            WHERE r.id=?1 AND r.task=?2 AND r.business_day=?3 AND r.due=?4
              AND r.status='running' AND r.enabled=1 AND j.state='running')",
            params![job.task_run,MANUAL_TASK,job.day,job.planned_at,job.slot],|r|r.get(0))?);
    }
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM task_runs r JOIN task_configs cfg ON cfg.task=r.task
        WHERE r.id=?1 AND r.task=?2 AND r.business_day=?3 AND r.due=?4 AND r.status='running'
        AND r.enabled=1 AND cfg.enabled=1 AND r.started IS NOT NULL
        AND EXISTS(SELECT 1 FROM video_collection_jobs j WHERE j.day=?3 AND j.slot=?5 AND j.state='running'))",
        params![job.task_run,logical_slot(&job.slot)?,job.day,job.planned_at,job.slot],|r|r.get(0))?)
}

enum Prepared {
    Search(String, Vec<String>),
    Published(super::BiliTarget, Value),
    Immediate(Option<Value>),
}

fn select_delivery(
    root: &Path,
    day: &str,
    due: DateTime<chrono::FixedOffset>,
    bound: Option<&super::BiliTarget>,
    archive: Option<&crate::video_delivery_lookup::Archive>,
) -> Result<Prepared> {
    let target = if let Some(target)=bound {
        target.clone()
    } else {
        let candidates=crate::video_delivery_lookup::scan(root,day,false,"bilibili",Some(BILI_ACCOUNT),archive,true)?;
        let title=crate::video_delivery_lookup::first_title(&candidates)?;
        let selected=super::select_bili_receipt(candidates,due)?;
        if let Some((episode,titles))=title {
            if matches!(&selected, AutoTarget::Missing)
                || matches!(&selected, AutoTarget::Found(t) if t.episode<episode) {
                return Ok(Prepared::Search(episode,titles));
            }
        }
        match selected {
            AutoTarget::Found(target)=>target,
            AutoTarget::Missing=>return Ok(Prepared::Immediate(None)),
            AutoTarget::Unconfirmed{episode,reason}=>return Ok(Prepared::Immediate(Some(
                json!({"target_resolution":{"status":"target_unconfirmed","episode":episode,"reason":reason}})))),
        }
    };
    ensure!(target.account==BILI_ACCOUNT&&super::bid(&target.url)==Some(&target.work_id),
        "原班账号或作品绑定失效");
    let mut delivery=published_bili_receipt(&target.episode,Path::new(&target.file),&target.work_id)?;
    ensure!(delivery["receipt_sha256"]==target.sha256&&delivery["url"]==target.url,
        "发布助手原件已变更，同班不采样");
    ensure!(stamp(delivery["published_at"].as_str().unwrap_or("")).is_some_and(|when|when<=due),
        "作品不属于计划时刻前的已发原件");
    delivery["target_selection"]=json!(target.selection);
    Ok(Prepared::Published(target,delivery))
}

pub(crate) fn prepare(
    app: &App,
    task_run: i64,
    day: &str,
    slot: &str,
    planned_at: &str,
    window_minutes: i64,
) -> Result<Start> {
    ensure!(app.daily && app.video_clock, "此实例未接管后台视频统计");
    let child = scheduled_slot(slot).context("未知 B 站定时班次")?;
    let now = Utc::now();
    let due = stamp(planned_at).context("缺原班时刻")?;
    let date = due.with_timezone(&local()).date_naive();
    ensure!(date.to_string() == day && due <= now, "只接到点的本业务日");
    let midnight = local()
        .from_local_datetime(
            &date
                .succ_opt()
                .context("业务日无次日")?
                .and_hms_opt(0, 0, 0)
                .unwrap(),
        )
        .single()
        .context("业务日时区不明确")?;
    ensure!((1..=60).contains(&window_minutes), "缺原班领取窗");
    let closes = (due + Duration::minutes(window_minutes)).min(midnight);
    // Neither traversal nor file reads may occupy the sole write connection.
    let (bound,archive) = {
        let c=crate::connection_read(&app.db)?;
        let bound=super::bili_target(&c,day,slot)?;
        let archive=if bound.is_none() {crate::video_delivery_lookup::registered(&c,day,"B站")?} else {None};
        (bound,archive)
    };
    let prepared=select_delivery(Path::new(super::DELIVERY_ROOT),day,due.fixed_offset(),bound.as_ref(),archive.as_ref());
    let mut c = crate::connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(selected(&tx)?, "B 站统计未明确选择 Chrome");
    let valid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM task_runs WHERE id=?1 AND task=?2
        AND business_day=?3 AND due=?4 AND status='running' AND enabled=1 AND started IS NOT NULL)",
        params![task_run, logical_slot(child)?, day, planned_at],
        |r| r.get(0),
    )?;
    ensure!(valid, "没有相同的原班领取");
    if let Some(other) = load(&tx, task_run)? {
        ensure!(
            other.day == day && other.slot == child && other.planned_at == planned_at,
            "班次绑定发生变化"
        );
        return Ok(if other.state == "terminal" {
            Start::Immediate(read_child(&tx, &other)?)
        } else {
            Start::Waiting
        });
    }
    if let Some(previous) = child_for(&tx, day, child)? {
        return Ok(Start::Immediate(Some(previous)));
    }
    ensure!(super::bili_target(&tx,day,slot)?==bound,"原班作品已换版");
    if bound.is_none() {
        ensure!(crate::video_delivery_lookup::registered(&tx,day,"B站")?==archive,
            "视频归档已变化，请核对原班");
    }
    let (episode,work_id,delivery)=match prepared? {
        Prepared::Immediate(receipt)=>return Ok(Start::Immediate(receipt)),
        Prepared::Published(target,receipt)=>{
            if bound.is_none() {super::bind_automatic(&tx,day,slot,&target)?;}
            (target.episode,target.work_id,receipt)
        }
        Prepared::Search(ep,titles)=>{
            // A previous terminal row may carry a BV found by the managed creator-list
            // path. Reuse it only when it is still the same episode, account and
            // delivery title; absence must still allow a first discovery below.
            let mut prior_rows=Vec::new();
            {
                let mut rows=tx.prepare("SELECT work_id,delivery FROM video_bili_chrome_transport
                    WHERE state='terminal' AND json_extract(delivery,'$.target_selection')='creator_list'
                    AND json_extract(delivery,'$.episode')=?1 AND work_id!='' ORDER BY task_run DESC")?;
                let mapped=rows.query_map([&ep],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?;
                for row in mapped {
                    let (id,raw)=row?;
                    let prior:Value=serde_json::from_str(&raw)?;
                    if prior["account"]!=BILI_ACCOUNT {continue}
                    if prior["url"]!=format!("https://www.bilibili.com/video/{id}") {continue}
                    if !titles.iter().any(|s|prior["discovered_title"]==*s) {continue}
                    if !prior_rows.iter().any(|(known,_):&(String,Value)|known==&id) {
                        prior_rows.push((id,prior));
                    }
                }
            }
            if prior_rows.len()==1 {
                let (id,prior)=prior_rows.remove(0);
                (ep,id,prior)
            }else if prior_rows.len()>1 {
                tx.commit()?;
                return Ok(Start::Immediate(Some(json!({"target_resolution":{
                    "status":"target_unconfirmed","episode":ep,"titles":titles,
                    "reason":"creator_list_ambiguous"}}))));
            }else{
                let packet=json!({"episode":ep,"titles":titles,"target_selection":"creator_list","account":BILI_ACCOUNT});
                (ep,String::new(),packet)
            }
        }
    };
    let frozen=json!({"episode":episode,"work_id":work_id,"titles":delivery["titles"],
        "delivery_sha":delivery["receipt_sha256"],"account":BILI_ACCOUNT,"engine":"chrome"});
    tx.execute("INSERT INTO video_collection_jobs(day,slot,due,scheduled_for,source_day,site,state,started_at)
        VALUES(?1,?2,?3,?3,?4,?5,'running',?6)",
        params![day,child,planned_at,episode,SITE,now.to_rfc3339()])?;
    tx.execute(
        "INSERT INTO video_bili_probes VALUES(?1,?2,?3)",
        params![day, child, frozen.to_string()],
    )?;
    tx.execute("INSERT INTO video_bili_chrome_transport(task_run,day,slot,state,planned_at,closes_at,delivery,work_id)
        VALUES(?1,?2,?3,'staging',?4,?5,?6,?7)",
        params![task_run,day,child,planned_at,closes.to_rfc3339(),delivery.to_string(),work_id])?;
    tx.commit()?;
    Ok(Start::ParkRequired)
}

pub(super) fn prepare_manual(app:&App,day:&str,source:i64,key:&str,episode:&str,url:&str,path:&Path,continuation:Option<i64>)->Result<Value>{
    let now=Utc::now();
    ensure!(app.daily&&app.video_clock&&app.video_bili_chrome,"正式视频班还未启用 Chrome");
    ensure!(now.with_timezone(&local()).date_naive().to_string()==day,"补采归实际北京时间业务日");
    ensure!((1..=48).contains(&key.len())&&key.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-'),"手动班次仅接受英数及短横线");
    let id=super::bid(url).context("缺 B 站作品编号")?;
    let mut delivery=published_bili_receipt(episode,path,id)?;
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let original=load(&tx,source)?.context("没有对应的原 Chrome 视频班")?;
    let task_type=logical_slot(&original.slot)?;
    let old:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM task_runs WHERE id=?1 AND task=?2
        AND business_day=?3 AND due=?4 AND status='partial' AND finished IS NOT NULL)",
        params![source,task_type,original.day,original.planned_at],|r|r.get(0))?;
    ensure!(old&&original.state=="terminal"&&!original.work_id.is_empty()&&
        original.delivery["episode"]==episode&&original.delivery["url"]==url,"只接原班已核实身份且没得到完整后台样本的原作品");
    ensure!(original.work_id==id,"原班作品编号已变");
    ensure!(delivery["receipt_sha256"]==original.delivery["receipt_sha256"]&&delivery["url"]==url,
        "发布回执与原班冻结的作品或指纹不一致");
    delivery["target_selection"]="manual_original_run".into();
    delivery["source_task_run"]=source.into();
    let slot=if let Some(prior)=continuation {
        ensure!(key.len()<=45,"续办手动键过长");
        let predecessor=load(&tx,prior)?.context("原手动补采不存在")?;
        let before=read_child(&tx,&predecessor)?.context("原手动补采缺结算回执")?;
        let original_receipt=&before["receipt"];
        let result=&original_receipt["result"];
        let first=predecessor.slot==format!("manual-bili-{key}")&&predecessor.delivery==delivery&&result["status"]=="backend_route_unconfirmed";
        let mut prior_delivery=predecessor.delivery.clone();
        let parent=prior_delivery.as_object_mut().and_then(|m|m.remove("continuation_of"));
        let prior_protocol=prior_delivery.as_object_mut().and_then(|m|m.remove("identity_protocol"));
        let second=predecessor.slot==format!("manual-bili-{key}-r1")&&prior_delivery==delivery&&
            parent.as_ref().and_then(Value::as_i64).is_some()&&parent.as_ref()==Some(&result["continuation_of"])&&
            result["status"]=="account_unconfirmed"&&result["menu_attempt"]=="native_hover_dispatched"&&
            result["diagnostic"]["creator_avatar_controls"]==1;
        let third=predecessor.slot==format!("manual-bili-{key}-r2")&&prior_delivery==delivery&&
            prior_protocol.as_ref().and_then(Value::as_str)==Some("bili-account-v2")&&
            parent.as_ref().and_then(Value::as_i64).is_some()&&parent.as_ref()==Some(&result["continuation_of"])&&
            result["status"]=="account_unconfirmed"&&result["runtime_identity"]=="absent"&&
            result["tab_lifecycle"]["disposition"]=="closed"&&result["tab_lifecycle"]["window_closed"]==true;
        let fourth=predecessor.slot==format!("manual-bili-{key}-r3")&&prior_delivery==delivery&&
            prior_protocol.as_ref().and_then(Value::as_str)==Some("bili-self-space-v1")&&
            parent.as_ref().and_then(Value::as_i64).is_some()&&parent.as_ref()==Some(&result["continuation_of"])&&
            result["status"]=="work_unconfirmed"&&result["self_space"]["status"]=="matched"&&
            result["self_space"]["disposition"]=="closed"&&result["tab_lifecycle"]["disposition"]=="closed"&&
            result["tab_lifecycle"]["window_closed"]==true;
        let fifth=predecessor.slot==format!("manual-bili-{key}-r4")&&prior_delivery==delivery&&
            prior_protocol.as_ref().and_then(Value::as_str)==Some("bili-creator-row-v1")&&
            parent.as_ref().and_then(Value::as_i64).is_some()&&parent.as_ref()==Some(&result["continuation_of"])&&
            result["status"]=="account_unconfirmed"&&result["diagnostic"]["header_regions"]==0&&
            result["diagnostic"]["creator_avatar_controls"]==0&&result["self_space"]["status"]=="control_unconfirmed"&&
            result["self_space"]["tab_id"].is_null()&&result["tab_lifecycle"]["disposition"]=="closed"&&
            result["tab_lifecycle"]["window_closed"]==true;
        ensure!((first&&result["menu_attempt"]=="not_dispatched"||second||third||fourth||fifth)&&
            predecessor.state=="terminal"&&before["state"]=="partial"&&
            result["chrome_transport"]["disposition"]=="callback_received"&&result["http_status"].is_null()&&
            result["analysis"]["status"]=="analysis_not_attempted"&&
            result["public_surface"]["status"]=="not_read"&&
            original_receipt["platforms"][0]["samples"].as_array().is_some_and(Vec::is_empty),
            "只续办原单已结算、没有网关停点且没有样本的已核技术缺口");
        delivery["continuation_of"]=prior.into();
        if second{delivery["identity_protocol"]="bili-account-v2".into();}
        if third{delivery["identity_protocol"]="bili-self-space-v1".into();}
        if fourth{delivery["identity_protocol"]="bili-creator-row-v1".into();}
        if fifth{delivery["identity_protocol"]="bili-ready-row-v1".into();}
        format!("manual-bili-{key}-{}",if fifth{"r5"}else if fourth{"r4"}else if third{"r3"}else if second{"r2"}else{"r1"})
    }else{format!("manual-bili-{key}")};
    if let Some(id)=tx.query_row("SELECT task_run FROM video_bili_chrome_transport WHERE day=?1 AND slot=?2",
        params![day,slot],|r|r.get::<_,i64>(0)).optional()?{
        let prior=load(&tx,id)?.context("补采回执丢失")?;
        ensure!(prior.delivery==delivery,"同一手动键已绑定另一份交付，请保留原回执");
        return Ok(json!({"task_run":id,"state":prior.state,"slot":slot,"deduplicated":true,"receipt":read_child(&tx,&prior)?}));
    }
    if let Some(id)=tx.query_row("SELECT task_run FROM video_bili_chrome_transport
        WHERE slot LIKE 'manual-bili-%' AND work_id=?1 AND json_extract(delivery,'$.source_task_run')=?2
          AND json_extract(delivery,'$.continuation_of') IS ?3
        ORDER BY task_run LIMIT 1",params![original.work_id,source,continuation],|r|r.get::<_,i64>(0)).optional()?{
        let prior=load(&tx,id)?.context("原班补采回执丢失")?;
        ensure!(prior.delivery==delivery,"原班已有另一份补采回执");
        return Ok(json!({"task_run":id,"source_task_run":source,"state":prior.state,"slot":prior.slot,
            "deduplicated":true,"receipt":read_child(&tx,&prior)?}));
    }
    if continuation.is_some() {
        let sampled:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM video_samples WHERE platform='bilibili'
            AND work_id=?1 AND precision='creator_exact')",[&original.work_id],|r|r.get(0))?;
        ensure!(!sampled,"作品已有已核后台样本");
    }
    ensure!(selected(&tx)?,"原 B 站统计未选择现用 Chrome");
    ensure!(current_hold(&tx)?.is_none(),"B 站账号存在访问停点，不派补采");
    let when=now.with_timezone(&local()).to_rfc3339();
    let closes=std::cmp::min(now+Duration::minutes(10),
        local().from_local_datetime(&now.with_timezone(&local()).date_naive().succ_opt().context("无下一业务日")?
            .and_hms_opt(0,0,0).context("无日切时刻")?).single().context("无日切时刻")?.with_timezone(&Utc));
    ensure!(closes-now>Duration::seconds(60),"临近北京业务日结束，请在下一实际业务日登记");
    let id=crate::task_admin::begin_bili_manual(&tx,day,&slot,&when,source)?;
    tx.execute("INSERT INTO video_collection_jobs(day,slot,due,scheduled_for,source_day,site,state,started_at)
        VALUES(?1,?2,?3,?3,?4,?5,'running',?3)",params![day,slot,when,episode,SITE])?;
    let frozen=json!({"episode":episode,"work_id":original.work_id,"delivery_sha":delivery["receipt_sha256"],
        "source_task_run":source,"continuation_of":continuation,"account":BILI_ACCOUNT,"engine":"chrome"});
    tx.execute("INSERT INTO video_bili_probes VALUES(?1,?2,?3)",params![day,slot,frozen.to_string()])?;
    tx.execute("INSERT INTO video_bili_chrome_transport(task_run,day,slot,state,planned_at,closes_at,delivery,work_id,siblings)
        VALUES(?1,?2,?3,'queued',?4,?5,?6,?7,?8)",
        params![id,day,slot,when,closes.to_rfc3339(),delivery.to_string(),original.work_id,
            serde_json::to_string(&Siblings{x:SavedCapture::Result(None),youtube:SavedCapture::Result(None),wechat:SavedCapture::Result(None)})?])?;
    tx.commit()?;
    Ok(json!({"task_run":id,"source_task_run":source,"continuation_of":continuation,
        "state":"queued","deduplicated":false,"slot":slot}))
}

// Publish only after the original clock has saved the other three outcomes.
pub(crate) fn park(c: &Connection, task_run: i64, siblings: &Siblings) -> Result<()> {
    let saved = c.execute(
        "UPDATE video_bili_chrome_transport SET siblings=?2,state='queued'
        WHERE task_run=?1 AND state='staging' AND siblings IS NULL",
        params![task_run, serde_json::to_string(siblings)?],
    )?;
    ensure!(saved == 1, "原班未在准备状态，不能再次交给 Chrome");
    Ok(())
}
pub(crate) fn running_ids(c: &Connection) -> Result<Vec<i64>> {
    let mut query = c.prepare(
        "SELECT t.task_run FROM video_bili_chrome_transport t
        JOIN task_runs r ON r.id=t.task_run WHERE r.status='running' ORDER BY t.task_run",
    )?;
    let ids = query
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ids)
}

struct Job {
    task_run: i64,
    day: String,
    slot: String,
    state: String,
    planned_at: String,
    closes_at: String,
    delivery: Value,
    work_id: String,
    lease: Option<String>,
    claimed_at: Option<String>,
    work_list: Option<String>,
    siblings: Option<String>,
}
fn load(c: &Connection, task_run: i64) -> Result<Option<Job>> {
    let row=c.query_row("SELECT day,slot,state,planned_at,closes_at,delivery,work_id,lease,claimed_at,work_list,siblings
        FROM video_bili_chrome_transport WHERE task_run=?1",[task_run],|r|Ok((
        r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,
        r.get::<_,String>(5)?,r.get::<_,String>(6)?,r.get::<_,Option<String>>(7)?,r.get::<_,Option<String>>(8)?,
        r.get::<_,Option<String>>(9)?,r.get::<_,Option<String>>(10)?))).optional()?;
    row.map(
        |(
            day,
            slot,
            state,
            planned_at,
            closes_at,
            raw,
            work_id,
            lease,
            claimed_at,
            work_list,
            siblings,
        )| {
            Ok(Job {
                task_run,
                day,
                slot,
                state,
                planned_at,
                closes_at,
                delivery: serde_json::from_str(&raw)?,
                work_id,
                lease,
                claimed_at,
                work_list,
                siblings,
            })
        },
    )
    .transpose()
}

fn child_for(c: &Connection, day: &str, slot: &str) -> Result<Option<Value>> {
    let row = c
        .query_row(
            "SELECT state,detail FROM video_collection_jobs WHERE day=?1 AND slot=?2",
            params![day, slot],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    row.map(|(state, raw)| {
        let detail: Option<Value> = raw.as_deref().map(serde_json::from_str).transpose()?;
        Ok(json!({"state":state,"deduplicated":true,"receipt":detail}))
    })
    .transpose()
}
fn read_child(c: &Connection, job: &Job) -> Result<Option<Value>> {
    child_for(c, &job.day, &job.slot)
}
fn in_window(job: &Job, now: DateTime<Utc>) -> bool {
    stamp(&job.planned_at)
        .zip(stamp(&job.closes_at))
        .is_some_and(|(due, close)| due <= now && now < close)
}
fn current_hold(c: &Connection) -> Result<Option<Value>> {
    crate::browser_work::held_for(c, BILI_ACCOUNT, LANE).map_err(|e| anyhow::anyhow!("{}", e.1))
}

fn packet(job: &Job, lease: &str) -> Value {
    json!({"purpose":PURPOSE,"task_run":job.task_run,"business_day":job.day,"slot":job.slot,
        "planned_at":job.planned_at,"deadline":job.closes_at,"lease":lease,"identity_protocol":job.delivery["identity_protocol"],
        "manual_supplement":job.slot.starts_with("manual-bili-"),"source_task_run":job.delivery["source_task_run"],"target":{
            "account":BILI_ACCOUNT,"work_id":job.work_id,"url":job.delivery["url"],"episode":job.delivery["episode"],
            "verified_list_title":job.delivery["discovered_title"],"titles":job.delivery["titles"],"receipt_sha256":job.delivery["receipt_sha256"],"published_at":job.delivery["published_at"]}})
}

const STATES: &[&str] = &[
    "observed",
    "account_unconfirmed",
    "account_mismatch",
    "backend_route_unconfirmed",
    "page_unconfirmed",
    "work_unconfirmed",
    "metric_unconfirmed",
    "analysis_not_attempted",
    "analysis_entry_not_visible",
    "analysis_entry_unconfirmed",
    "analysis_metrics_unconfirmed",
    "analysis_work_unconfirmed",
    "observer_error",
    "work_list_evidence_unconfirmed",
    "analysis_evidence_unconfirmed",
    "capture_not_authorized",
    "chrome_tab_unavailable",
    "scheduled_target_unconfirmed",
    "login",
    "login_required",
    "forbidden",
    "rate_limit",
    "verification_required",
    "challenge",
    "access_stop",
];
const LABELS: &[&str] = &[
    "平均播放时长",
    "人均观看时长",
    "累计观看时长",
    "平均观看时长",
    "5秒完播率",
    "点赞率",
    "完播率",
    "点击率",
    "播放量",
    "观看次数",
    "展示量",
    "曝光量",
    "点赞数",
    "点赞量",
    "弹幕数",
    "弹幕量",
    "评论数",
    "评论量",
    "收藏数",
    "收藏量",
    "投币数",
    "投币量",
    "分享数",
    "分享量",
    "新增粉丝",
];
const UNITS: &[&str] = &["%", "秒", "分钟", "小时", "次", "个", "人"];

fn decimal(raw: &str) -> bool {
    let mut parts = raw.split('.');
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    raw.len() <= 32
        && parts.next().is_some_and(digits)
        && parts.next().is_none_or(digits)
        && parts.next().is_none()
}
fn normalized_stop(status: &str) -> Option<&'static str> {
    match status {
        "login" | "login_required" => Some("login"),
        "forbidden" => Some("forbidden"),
        "rate_limit" => Some("rate_limit"),
        "verification_required" | "challenge" => Some("challenge"),
        _ => None,
    }
}
fn self_space_receipt(job:&Job, raw:&Value, now:DateTime<Utc>)->Result<Option<Value>> {
    let Some(status)=raw["status"].as_str().filter(|s|matches!(*s,
        "matched"|"control_unconfirmed"|"popup_unconfirmed"|"access_stop"|"wrong_destination"|
        "mismatch"|"response_unconfirmed"|"popup_cleanup_unconfirmed")) else {return Ok(None)};
    ensure!(raw["creator_url"]==LIST,"本人空间证据不是来自原创作中心");
    let disposition=raw["disposition"].as_str().filter(|s|matches!(*s,
        "not_created"|"ownership_unconfirmed"|"access_stop_retained"|"closed"));
    let number=|v:&Value|v.as_u64().filter(|n|*n>0&&*n<=9_007_199_254_740_991);
    let tab=number(&raw["tab_id"]);
    let opener=number(&raw["opener_tab_id"]);
    let window=number(&raw["window_id"]);
    let mut safe=json!({"status":status,"creator_url":LIST,"disposition":disposition,
        "tab_id":tab,"opener_tab_id":opener,"window_id":window});
    if raw["avatar_href"]=="https://space.bilibili.com/" {safe["avatar_href"]=raw["avatar_href"].clone();}
    if status=="matched" {
        let expected=format!("https://space.bilibili.com/{BILI_ACCOUNT}");
        let at=raw["observed_at"].as_str().and_then(stamp).context("本人空间读数缺观测时间")?;
        let claimed=job.claimed_at.as_deref().and_then(stamp).context("本人空间读数缺领取时间")?;
        ensure!(safe["avatar_href"]=="https://space.bilibili.com/"&&raw["final_url"]==expected&&
            matches!(raw["http_status"].as_u64(),Some(200|304))&&tab.is_some()&&opener.is_some()&&tab!=opener&&
            window.is_some()&&disposition==Some("closed")&&at>=claimed&&at<=now&&in_window(job,at.with_timezone(&Utc)),
            "本人空间未核准或临时页未回收");
        safe["final_url"]=expected.into();
        safe["http_status"]=raw["http_status"].clone();
        safe["observed_at"]=at.to_rfc3339().into();
    }
    Ok(Some(safe))
}

fn parse_surface(job: &Job, input: &Value, analysis: bool, now: DateTime<Utc>) -> Result<Value> {
    let status = input["status"]
        .as_str()
        .filter(|s| STATES.contains(s))
        .context("未知 B 站观察状态")?;
    let mut result = json!({"status":status,"engine":"chrome"});
    let proof=self_space_receipt(job,&input["self_space"],now)?;
    if let Some(proof)=proof{result["self_space"]=proof;}
    if input["work_diagnostic"].is_object(){
        result["work_diagnostic"]=json!({
            "target_links":input["work_diagnostic"]["target_links"].as_u64(),
            "target_data_links":input["work_diagnostic"]["target_data_links"].as_u64(),
            "matching_rows":input["work_diagnostic"]["matching_rows"].as_u64(),
        });
    }
    if let Some(code) = input["http_status"]
        .as_u64()
        .filter(|n| matches!(n, 401 | 403 | 429))
    {
        result["http_status"] = code.into();
    }
    if status != "observed" {
        if status=="backend_route_unconfirmed" {
            if let Some(stage)=input["route_stage"].as_str().filter(|s|matches!(*s,
                "reader_tab_unowned"|"reader_anchor_unconfirmed"|"reader_target_tab_unconfirmed"|
                "reader_target_ledger_unconfirmed"|"target_route_changed"|"target_navigation_pending"|
                "target_document_loading"|"target_document_unreachable"|"target_document_unconfirmed"|
                "reader_document_unreachable"|"reader_document_unconfirmed"|"reader_document_changed"|
                "reader_injection_unavailable"|"navigation_unconfirmed")) {
                result["route_stage"]=stage.into();
            }
        }
        if let Some(reason) = input["reason"]
            .as_str()
            .filter(|s| STATES.contains(s) || *s == "navigation_identity_not_bound")
        {
            result["reason"] = reason.into();
        }
        let mut counts = serde_json::Map::new();
        for key in [
            "header_regions",
            "header_uid_candidates",
            "named_menu_controls",
            "self_space_links",
            "menu_uid_candidates",
            "visible_modal_count",
            "creator_avatar_controls",
            "avatar_space_candidates",
            "avatar_bound_popovers",
            "avatar_popover_self_links",
            "avatar_popover_space_value_candidates",
            "avatar_attribute_uid_candidates",
            "avatar_panel_uid_candidates",
            "runtime_uid_candidates",
        ] {
            if let Some(n) = input["diagnostic"][key].as_u64() {
                counts.insert(key.into(), n.into());
            }
        }
        if !counts.is_empty() {
            result["diagnostic"] = Value::Object(counts);
        }
        if let Some(lookup) = input["archive_lookup"]["status"].as_str().filter(|s| {
            matches!(
                *s,
                "archives_unconfirmed" | "work_verified_metric_missing" | "work_unconfirmed"
            )
        }) {
            result["archive_lookup"] = json!({"status":lookup,"verified_work_matches":
                input["archive_lookup"]["verified_work_matches"].as_u64()});
        }
        return Ok(result);
    }
    ensure!(
        input["uid"] == BILI_ACCOUNT && input["bvid"] == job.work_id,
        "统计账号或作品未核齐"
    );
    ensure!(
        input["identity_source"].as_str().is_some_and(|s| matches!(
            s,
            "creator_own_work_list_bv_match"
                | "creator_avatar_space_link"
                | "creator_self_space_redirect"
                | "creator_avatar_popover_space_link"
                | "creator_avatar_popover_space_value"
                | "creator_avatar_uid_attribute"
                | "creator_avatar_panel_uid_attribute"
                | "creator_runtime_uid"
                | "current_account_menu_space_link"
        )),
        "缺当前账号身份来源"
    );
    if input["identity_source"]=="creator_self_space_redirect"||
        matches!(job.delivery["identity_protocol"].as_str(),Some("bili-self-space-v1"|"bili-creator-row-v1"|"bili-ready-row-v1")) {
        ensure!(input["identity_source"]=="creator_self_space_redirect"&&result["self_space"]["status"]=="matched",
            "缺同一会话点击并回收的本人空间证据");
    }
    let url = input["backend_url"].as_str().unwrap_or("");
    ensure!(
        if analysis {
            valid_analysis_url(url, &job.work_id)
        } else {
            url == LIST
        },
        "创作中心观察地址未绑定本作品"
    );
    let source = if analysis {
        "bilibili_creator_analysis"
    } else {
        "bilibili_creator_visible_work_row"
    };
    ensure!(input["source"] == source, "统计表面与原读取器不一致");
    let observed = input["observed_at"]
        .as_str()
        .and_then(stamp)
        .context("观察时间未核实")?;
    let claimed = job
        .claimed_at
        .as_deref()
        .and_then(stamp)
        .context("原租约没有领取时间")?;
    ensure!(
        observed >= claimed && observed <= now && in_window(job, observed.with_timezone(&Utc)),
        "观察不在原领取窗口内"
    );
    let fields = input["metrics"]
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= LABELS.len())
        .context("缺后台指标")?;
    let mut seen = std::collections::BTreeSet::new();
    let mut readings = Vec::new();
    for field in fields {
        let label = field["label"]
            .as_str()
            .filter(|s| LABELS.contains(s))
            .context("未知指标原名")?;
        let value = field["value"]
            .as_str()
            .filter(|s| decimal(s))
            .context("指标不是确数")?;
        let unit = field["unit"].as_str().filter(|s| UNITS.contains(s));
        let raw = field["raw"]
            .as_str()
            .filter(|s| s.chars().count() <= 64)
            .context("缺指标原显示")?;
        ensure!(
            (field["unit"].is_null() || unit.is_some()) && seen.insert(label),
            "单位不明或指标重复"
        );
        let (number, suffix) = if let Some(unit) = unit {
            (
                raw.strip_suffix(unit).context("原显示缺单位")?.trim_end(),
                unit,
            )
        } else {
            (raw, "")
        };
        let clean = number.replace(',', "");
        ensure!(
            clean == value && (!suffix.is_empty() || !value.contains('.')),
            "原显示与数值不一致"
        );
        readings.push(json!({"label":label,"value":value,"unit":unit,"raw":raw}));
    }
    result["uid"] = BILI_ACCOUNT.into();
    result["bvid"] = job.work_id.as_str().into();
    result["identity_source"] = input["identity_source"].clone();
    result["source"] = source.into();
    result["backend_url"] = url.into();
    result["observed_at"] = observed.to_rfc3339().into();
    result["metrics"] = json!(readings);
    if analysis && input["display_label"]=="总播放" {
        let title=input["title"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=200)
            .context("总播放缺稿件标题")?;
        ensure!(url==format!("{LIST}/data/{}",job.work_id)
            && job.delivery["discovered_title"].as_str().is_none_or(|expected| expected==title)
            && readings.iter().any(|v|v["label"]=="播放量"
                && (v["unit"].is_null()||v["unit"]=="次")
                && v["value"].as_str().is_some_and(|s|s.bytes().all(|b|b.is_ascii_digit()))),
            "数据中心总播放与作品或标题不符");
        result["display_label"]="总播放".into();
        result["title"]=title.into();
    }
    if !analysis {
        if let Some(title) = input["title"].as_str().filter(|s| s.chars().count() <= 200) {
            result["title"] = title.into();
        }
        if let Some(field) = readings.iter().find(|v| {
            v["label"] == "播放量"
                && (v["unit"].is_null() || v["unit"] == "次")
                && v["value"]
                    .as_str()
                    .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
        }) {
            result["label"] = "播放量".into();
            result["value"] = field["value"].clone();
        }
    }
    for key in ["ambiguous_labels", "unconfirmed_labels"] {
        result[key] = json!(input[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| LABELS.contains(s))
            .collect::<std::collections::BTreeSet<_>>());
    }
    Ok(result)
}

fn valid_analysis_url(url: &str, bvid: &str) -> bool {
    let Some(rest) = url.strip_prefix(CREATOR_ORIGIN) else {
        return false;
    };
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    if path.is_empty()
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'/' || b == b'_' || b == b'-')
    {
        return false;
    }
    if !["analysis", "analytics", "data"]
        .iter()
        .any(|part| path.to_ascii_lowercase().contains(part))
    {
        return false;
    }
    let ids = path
        .split('/')
        .filter(|s| {
            s.len() == 12 && s.starts_with("BV") && s.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .chain(query.split('&').filter_map(|s| s.strip_prefix("bvid=")))
        .collect::<Vec<_>>();
    !ids.is_empty()
        && ids.into_iter().all(|id| id == bvid)
        && (query.is_empty() || query == format!("bvid={bvid}"))
}

fn apply_discovery(tx:&Connection,job:&mut Job,raw:&Value)->Result<()> {
    if !job.work_id.is_empty() || !matches!(raw["status"].as_str(),Some("observed"|"metric_unconfirmed")) {return Ok(())}
    if raw["status"]=="metric_unconfirmed" && raw["discovered_title"].is_null(){return Ok(())}
    let title=raw["discovered_title"].as_str().context("缺原行作品标题")?;
    let url=raw["discovered_url"].as_str().context("缺原行作品链接")?;
    let id=super::bid(url).context("作品列表缺 BV 链接")?;
    ensure!(raw["backend_url"]==LIST && raw["source"]=="bilibili_creator_visible_work_row" &&
        raw["identity_source"].as_str().is_some_and(|s|matches!(s,"creator_own_work_list_bv_match"|"creator_avatar_space_link"|"creator_avatar_popover_space_link"|"creator_avatar_popover_space_value"|"creator_avatar_uid_attribute"|"creator_avatar_panel_uid_attribute"|"creator_runtime_uid"|"current_account_menu_space_link"|"creator_self_space_redirect")), "缺经核实的本人投稿列表记录");
    ensure!(format!("https://www.bilibili.com/video/{id}")==url && raw["bvid"]==id && raw["uid"]==BILI_ACCOUNT
        && raw["published_row"]==true && job.delivery["titles"].as_array().is_some_and(|xs|xs.iter().any(|x|x==title)),
        "本行与账号、交付标题或作品不符");
    job.work_id=id.to_owned(); job.delivery["url"]=url.into(); job.delivery["discovered_title"]=title.into();
    tx.execute("UPDATE video_bili_chrome_transport SET work_id=?2,delivery=?3 WHERE task_run=?1 AND work_id=''",
        params![job.task_run,id,job.delivery.to_string()])?;
    Ok(())
}

fn saved_list(job: &Job) -> Result<Option<Value>> {
    job.work_list
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(Into::into)
}
fn close(
    tx: &mut Transaction<'_>,
    job: &Job,
    mut result: Value,
    why: &str,
    unknown: bool,
) -> Result<Value> {
    let changed = tx.execute(
        "UPDATE video_bili_chrome_transport SET state='terminal',disposition=?2,lease=NULL
        WHERE task_run=?1 AND state=?3",
        params![job.task_run, why, job.state],
    )?;
    ensure!(changed == 1, "原单已结束，同班不重新办理");
    result["engine"] = "chrome".into();
    if job.slot.starts_with("manual-bili-"){
        result["source_task_run"]=job.delivery["source_task_run"].clone();
        if job.delivery["continuation_of"].is_number(){result["continuation_of"]=job.delivery["continuation_of"].clone();}
    }
    result["chrome_transport"] = json!({"task_run":job.task_run,"deadline":job.closes_at,
        "claimed_at":job.claimed_at,"disposition":why,"replayed":false});
    let probe = BiliProbe {
        executable: String::new(),
        origin: None,
        work_id: job.work_id.clone(),
        inspect_account: false,
    };
    let receipt = write_bili_capture(tx, &probe, &job.day, &job.slot, &job.delivery, result)?;
    if unknown {
        tx.execute(
            "UPDATE video_collection_jobs SET state='interrupted' WHERE day=?1 AND slot=?2",
            params![job.day, job.slot],
        )?;
    }
    let state = if unknown {
        "interrupted"
    } else {
        receipt["platforms"][0]["status"]
            .as_str()
            .unwrap_or("partial")
    };
    Ok(json!({"state":state,"receipt":receipt}))
}

fn lost(tx: &mut Transaction<'_>, job: &Job, why: &str, stop: Option<Value>) -> Result<Value> {
    let unknown = job.state == "claimed";
    let phase = if unknown {
        "result_unknown"
    } else if why == "expired_before_claim" {
        "missed_window"
    } else if stop.is_some() {
        "access_stop"
    } else {
        "chrome_not_started"
    };
    let mut result = saved_list(job)?.unwrap_or_else(|| json!({"status":phase}));
    result["reason"] = why.into();
    result["analysis"] = json!({"status":if unknown{"analysis_outcome_unknown"}else{"analysis_not_attempted"},"reason":why});
    if let Some(stop) = stop {
        result["stop"] = stop;
    }
    close(tx, job, result, why, unknown)
}

// Call in the original task-admin transaction, prior to its legacy restart reconciliation.
// Tick uses the same entry with recovering=false, so no second clock is required.
pub(crate) fn parent(
    tx: &mut Transaction<'_>,
    task_run: i64,
    now: DateTime<Utc>,
    recovering: bool,
) -> Result<Parent> {
    let Some(job) = load(tx, task_run)? else {
        return Ok(Parent::NotChrome);
    };
    let stop = if job.state == "terminal" {
        None
    } else {
        current_hold(tx)?
    };
    let terminal = if job.state == "terminal" {
        read_child(tx, &job)?.context("Chrome 子单缺持久回执")?
    } else if job.state == "staging" && recovering {
        lost(tx, &job, "clock_restarted_before_park", None)?
    } else if !in_window(&job, now) {
        let why = if job.state == "claimed" {
            "lease_expired_result_unknown"
        } else {
            "expired_before_claim"
        };
        lost(tx, &job, why, None)?
    } else if let Some(stop) = stop {
        // A claimed Chrome can still report samples taken before the stop; no new action is allowed.
        if job.state == "claimed" {
            return Ok(Parent::Waiting);
        }
        lost(tx, &job, "access_stop_before_claim", Some(stop))?
    } else if !selected(tx)? || !parent_enabled(tx, &job)? {
        if job.state == "claimed" {
            return Ok(Parent::Waiting);
        }
        lost(tx, &job, "disabled_before_claim", None)?
    } else {
        return Ok(Parent::Waiting);
    };
    Ok(Parent::Ready {
        bili: terminal,
        siblings: job
            .siblings
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
    })
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Claim { #[serde(default)] manual_supplement: bool, identity_protocol: Option<String>, browser: Value },
    Guard {
        task_run: i64,
        lease: String,
    },
    Checkpoint {
        task_run: i64,
        lease: String,
        result: Value,
    },
    Finish {
        task_run: i64,
        lease: String,
        result: Value,
    },
}

fn leased(c: &Connection, task_run: i64, lease: &str, now: DateTime<Utc>) -> Result<Job> {
    let job = load(c, task_run)?.context("没有该 B 站原班")?;
    ensure!(
        job.state == "claimed" && job.lease.as_deref() == Some(lease) && in_window(&job, now),
        "租约不匹配或原班已关闭，不得重开"
    );
    Ok(job)
}

fn transport(app: &App, action: Action) -> Result<Value> {
    ensure!(app.daily && app.video_clock, "此实例没有接管原视频班");
    let read_only=matches!(action,Action::Guard{..});
    let mut c=if read_only {crate::connection_read(&app.db)?} else {crate::connection(&app.db)?};
    let mut tx=c.transaction_with_behavior(if read_only {TransactionBehavior::Deferred} else {TransactionBehavior::Immediate})?;
    let now = Utc::now();
    let answer = match action {
        Action::Claim { manual_supplement, identity_protocol, browser } => {
            crate::browser_routing::require_selected(&tx,"bilibili-metrics",&browser)?;
            if !selected(&tx)? || current_hold(&tx)?.is_some() {
                return Ok(json!({"job":null}));
            }
            let id:Option<i64>=tx.query_row("SELECT t.task_run FROM video_bili_chrome_transport t JOIN task_runs r ON r.id=t.task_run
                LEFT JOIN task_configs cfg ON cfg.task=r.task
                WHERE t.state='queued' AND t.siblings IS NOT NULL AND r.status='running' AND ((r.task<>?2 AND cfg.enabled=1) OR (r.task=?2 AND ?3))
                  AND julianday(t.planned_at)<=julianday(?1) AND julianday(?1)<julianday(t.closes_at)
                AND (json_extract(t.delivery,'$.identity_protocol') IS NULL OR json_extract(t.delivery,'$.identity_protocol')=?4
                  OR (json_extract(t.delivery,'$.identity_protocol')='bili-account-v2' AND ?4='bili-self-space-v1')
                  OR (json_extract(t.delivery,'$.identity_protocol') IN ('bili-account-v2','bili-self-space-v1') AND ?4='bili-creator-row-v1')
                  OR (json_extract(t.delivery,'$.identity_protocol') IN ('bili-account-v2','bili-self-space-v1','bili-creator-row-v1') AND ?4='bili-ready-row-v1'))
                AND NOT EXISTS(SELECT 1 FROM video_bili_chrome_transport WHERE state='claimed')
                ORDER BY julianday(t.planned_at),t.task_run LIMIT 1",params![now.to_rfc3339(),MANUAL_TASK,manual_supplement,identity_protocol],|r|r.get(0)).optional()?;
            let Some(id) = id else {
                return Ok(json!({"job":null}));
            };
            let job = load(&tx, id)?.context("原班未准备")?;
            ensure!(parent_enabled(&tx, &job)?, "原班已关闭");
            let lease: String =
                tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))?;
            let n = tx.execute(
                "UPDATE video_bili_chrome_transport SET state='claimed',lease=?2,claimed_at=?3
                WHERE task_run=?1 AND state='queued'",
                params![id, lease, now.to_rfc3339()],
            )?;
            ensure!(n == 1, "原班已领取");
            json!({"job":packet(&job,&lease)})
        }
        Action::Guard { task_run, lease } => {
            let job = leased(&tx, task_run, &lease, now)?;
            let stop = current_hold(&tx)?;
            json!({"allowed":stop.is_none()&&selected(&tx)?&&parent_enabled(&tx,&job)?,
                "stop":stop.map(|s|json!({"status":"access_stop","hold":s}))})
        }
        Action::Checkpoint {
            task_run,
            lease,
            result,
        } => {
            let mut job = leased(&tx, task_run, &lease, now)?;
            apply_discovery(&tx,&mut job,&result)?;
            let checked = parse_surface(&job, &result, false, now)?;
            ensure!(checked["status"] == "observed", "列表尚无确证样本");
            if let Some(prior) = saved_list(&job)? {
                ensure!(prior == checked, "本班已冻结另一份列表读回");
            } else {
                tx.execute(
                    "UPDATE video_bili_chrome_transport SET work_list=?2 WHERE task_run=?1",
                    params![task_run, checked.to_string()],
                )?;
            }
            json!({"recorded":true,"stage":"work_list"})
        }
        Action::Finish {
            task_run,
            lease,
            result,
        } => {
            let mut job = leased(&tx, task_run, &lease, now)?;
            apply_discovery(&tx,&mut job,&result)?;
            let reported = parse_surface(&job, &result, false, now)?;
            let list = saved_list(&job)?;
            if let Some(prior) = &list {
                ensure!(
                    reported["status"] != "observed" || &reported == prior,
                    "列表与前序截获记录不一致"
                );
            }
            let analysis = if result["analysis"].is_null() {
                json!({"status":"analysis_not_attempted"})
            } else {
                parse_surface(&job, &result["analysis"], true, now)?
            };
            let public=&result["public_surface"];
            let public_status=public["status"].as_str().unwrap_or("not_read");
            if public_status=="observed" {
                ensure!(!job.slot.starts_with("manual-bili-"),"此手动补采只接受创作后台样本");
                let observed=public["observed_at"].as_str().and_then(stamp).context("公开栏缺观察时间")?;
                ensure!(public["uid"]==BILI_ACCOUNT && public["bvid"]==job.work_id && !job.work_id.is_empty() &&
                    public["url"]==format!("https://www.bilibili.com/video/{}/",job.work_id) && public["source"]=="public_video_page" &&
                    public["plays"].as_u64().is_some_and(|n|n<=i64::MAX as u64) &&
                    job.claimed_at.as_deref().and_then(stamp).is_some_and(|t|t<=observed) && observed<=now,
                    "公开播放量与原单作品、账号或领取时间不符");
            }
            let stop = normalized_stop(public_status).map(|s|(s,public)).or_else(||normalized_stop(analysis["status"].as_str().unwrap_or(""))
                .map(|status| (status, &analysis))
                .or_else(|| {
                    normalized_stop(reported["status"].as_str().unwrap_or(""))
                        .map(|status| (status, &reported))
                }));
            if let Some((reason, observed)) = stop {
                if current_hold(&tx)?.is_none() {
                    crate::browser_work::record_observed_stop(
                        &tx,
                        BILI_ACCOUNT,
                        0,
                        reason,
                        LANE,
                        "bilibili_creator_capture",
                        "Chrome 创作中心",
                        observed,
                    )?;
                }
            }
            let stop_reason = stop.map(|(r, _)| r);
            let mut row = list.unwrap_or(reported);
            row["analysis"] = analysis;
            row["public_surface"]=if public_status=="observed"{public.clone()}else{json!({"status":public_status})};
            if let Some(menu) = result["menu_attempt"].as_str().filter(|s| {
                matches!(
                    *s,
                    "not_dispatched"
                        | "native_hover_dispatched"
                        | "control_changed_no_dispatch"
                        | "outcome_unknown"
                )
            }) {
                row["menu_attempt"] = menu.into();
            }
            if let Some(reason) = stop_reason {
                row["reason"] = reason.into();
            }
            if let Some(identity)=result["runtime_identity"].as_str().filter(|s|matches!(*s,
                "not_needed"|"absent"|"conflict"|"match"|"mismatch"|"unavailable")){
                row["runtime_identity"]=identity.into();
            }
            if let Some(detail)=result["tab_lifecycle"].as_object() {
                let disposition=detail.get("disposition").and_then(Value::as_str).filter(|s|matches!(*s,
                    "not_opened"|"ownership_unconfirmed"|"already_absent"|"closed"|
                    "unbound_anchor_closed"|"access_stop_retained"|"close_unconfirmed"));
                let binding=detail.get("binding").and_then(Value::as_str).filter(|s|matches!(*s,
                    "entry_document"|"backend_document"|"entry_address"));
                if let (Some(disposition),Some(binding))=(disposition,binding){
                    row["tab_lifecycle"]=json!({"disposition":disposition,"binding":binding,
                        "tab_id":detail.get("tab_id").and_then(Value::as_u64),
                        "window_id":detail.get("window_id").and_then(Value::as_u64),
                        "window_closed":detail.get("window_closed").and_then(Value::as_bool),
                        "reason":detail.get("reason").and_then(Value::as_str).and_then(normalized_stop)});
                }
            }
            ensure!(job.delivery["identity_protocol"].is_null()||row["tab_lifecycle"].is_object()||
                stop_reason.is_some(),"身份续办没有当前 B 站执行器的窗口回执");
            if row["self_space"]["status"]=="matched" {
                ensure!(row["self_space"]["opener_tab_id"]==row["tab_lifecycle"]["tab_id"]&&
                    row["self_space"]["window_id"]==row["tab_lifecycle"]["window_id"],
                    "本人空间未绑定本单创作中心标签");
                if row["analysis"]["status"]=="observed" {
                    ensure!(row["analysis"]["self_space"]==row["self_space"],"分析页的账号证据与原列表不符");
                }
            }
            close(
                &mut tx,
                &job,
                row,
                if stop_reason.is_some() {
                    "access_stop"
                } else {
                    "callback_received"
                },
                false,
            )?
        }
    };
    tx.commit()?;
    Ok(answer)
}

pub(crate) async fn api(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    crate::extension_jobs::require_paired(&app, &headers)?;
    if !app.video_bili_chrome {
        return Err(crate::invalid(StatusCode::CONFLICT, "B 站原视频班未启用 Chrome 执行"));
    }
    crate::pool::spawn_blocking(move || {
        let _write_role = crate::pool::enter_http_write_role("POST /api/video-metrics/bilibili/chrome");
        transport(&app, action)
            .map(Json)
            .map_err(|e| crate::invalid(StatusCode::CONFLICT, &e.to_string()))
    })
    .await
    .map_err(anyhow::Error::from)?
}

#[cfg(test)]
mod metrics_profile_lookup_checks {
    use super::*;
    #[test]
    fn delayed_list_and_creator_total_reach_business_view_once() -> Result<()> {
        let mut owned = crate::finish_entry_tests::test_app();
        let app = Arc::get_mut(&mut owned).unwrap();
        let now = Utc::now();
        app.db = std::env::temp_dir().join(format!("video-discovery-{}-{}.sqlite3",
            std::process::id(), now.timestamp_nanos_opt().unwrap()));
        app.video_clock = true;
        app.video_bili_chrome = true;
        let _role = crate::pool::enter_http_write_role("B站数据中心");
        let day = now.with_timezone(&local()).date_naive().to_string();
        let slot = "scheduled-bili-evening";
        let due = (now-Duration::minutes(2)).to_rfc3339();
        let close = (now+Duration::minutes(5)).to_rfc3339();
        let delivery = json!({"episode":day,"titles":["已签发标题"],"target_selection":"creator_list","account":BILI_ACCOUNT});
        let c = crate::connection(&app.db)?;
        c.execute("INSERT INTO video_collection_jobs(day,slot,due,scheduled_for,source_day,site,state) VALUES(?1,?2,?3,?3,?1,'bilibili','running')",
            params![day,slot,due])?;
        c.execute("INSERT INTO video_bili_chrome_transport(task_run,day,slot,state,planned_at,closes_at,delivery,work_id,lease,claimed_at)
            VALUES(123,?1,?2,'claimed',?3,?4,?5,'','example',?3)",params![day,slot,due,close,delivery.to_string()])?;
        drop(c);
        let id = "BV1841tztEE3";
        let result = json!({"status":"metric_unconfirmed","uid":BILI_ACCOUNT,"bvid":id,
            "identity_source":"creator_own_work_list_bv_match","source":"bilibili_creator_visible_work_row",
            "backend_url":LIST,"published_row":true,"discovered_title":"已签发标题",
            "discovered_url":format!("https://www.bilibili.com/video/{id}"),
            "analysis":{"status":"observed","backend_url":format!("{LIST}/data/{id}"),"uid":BILI_ACCOUNT,"bvid":id,
                "title":"已签发标题","display_label":"总播放","identity_source":"creator_own_work_list_bv_match",
                "observed_at":now.to_rfc3339(),"source":"bilibili_creator_analysis",
                "metrics":[{"label":"播放量","value":"126","unit":null,"raw":"126"}]}});
        let submit = || transport(app,Action::Finish{task_run:123,lease:"example".into(),result:result.clone()});
        let completed=submit()?;
        assert_eq!(completed["state"], "creator_observed", "{completed}");
        assert!(submit().is_err());
        let c=crate::connection_read(&app.db)?;
        let view=super::super::view(&c,&day)?;
        let samples=view["samples"].as_array().unwrap();
        assert_eq!(samples.len(),1,"{completed}");
        assert_eq!(samples[0]["metric"],"bilibili_creator_plays");
        assert_eq!(samples[0]["value"],126);
        assert_eq!(samples[0]["work_id"],id);
        assert_eq!(samples[0]["title"],"已签发标题");
        assert_eq!(samples[0]["precision"],"creator_exact");
        Ok(())
    }
    #[test]
    fn bv_discovery_and_public_zero_are_separate_from_creator_failure(){
        let mut c=Connection::open_in_memory().unwrap();super::super::schema(&c).unwrap();
        let day="2026-12-01";let slot="scheduled-bili-evening";
        c.execute("INSERT INTO video_collection_jobs(day,slot,due,scheduled_for,source_day,site,state) VALUES(?1,?2,?1,?1,?1,'bilibili','running')",params![day,slot]).unwrap();
        let tx=c.transaction().unwrap();
        let mut j=Job{task_run:1,day:day.into(),slot:slot.into(),state:"claimed".into(),planned_at:day.into(),closes_at:day.into(),delivery:json!({"episode":day,"titles":["原稿"],"target_selection":"creator_list"}),work_id:String::new(),lease:None,claimed_at:None,work_list:None,siblings:None};
        let id="BV1841tztEE3";let url=format!("https://www.bilibili.com/video/{id}");
        let mut proof=json!({"status":"metric_unconfirmed","identity_source":"creator_runtime_uid","source":"bilibili_creator_visible_work_row","backend_url":LIST,"uid":BILI_ACCOUNT,"bvid":id,"discovered_title":"错稿","discovered_url":url,"published_row":true});
        assert!(apply_discovery(&tx,&mut j,&proof).is_err(), "不同标题的最新作品不得替代旧期次目标");
        assert!(j.work_id.is_empty(), "未映射前不得写入 BV");
        proof["discovered_title"]="原稿".into();
        apply_discovery(&tx,&mut j,&proof).unwrap();assert_eq!(j.work_id,id);assert_eq!(j.delivery["url"],url);
        let probe=BiliProbe{executable:String::new(),origin:None,work_id:id.into(),inspect_account:false};
        let mut tx=tx;
        let result=write_bili_capture(&mut tx,&probe,day,slot,&j.delivery,json!({"status":"rate_limit","analysis":{"status":"analysis_not_attempted"},"public_surface":{"status":"observed","source":"public_video_page","plays":0,"observed_at":"2026-12-01T12:00:00Z"}})).unwrap();
        assert_eq!(result["platforms"][0]["samples"][0]["metric"],"bilibili_public_plays");assert_eq!(result["platforms"][0]["samples"][0]["count"],0);
        let n:i64=tx.query_row("SELECT COUNT(*) FROM video_samples",[],|r|r.get(0)).unwrap();assert_eq!(n,1);
    }

    #[test]
    fn creator_list_first_discovery_is_allowed_and_conflict_is_rejected(){
        let mut c=Connection::open_in_memory().unwrap();super::super::schema(&c).unwrap();
        let day="2026-12-01";let slot="scheduled-bili-evening";
        c.execute("INSERT INTO video_collection_jobs(day,slot,due,scheduled_for,source_day,site,state) VALUES(?1,?2,?1,?1,?1,'bilibili','running')",params![day,slot]).unwrap();
        let mut j=Job{task_run:1,day:day.into(),slot:slot.into(),state:"claimed".into(),planned_at:day.into(),closes_at:day.into(),
            delivery:json!({"episode":day,"titles":["交付标题"],"target_selection":"creator_list","account":BILI_ACCOUNT}),
            work_id:String::new(),lease:Some("lease".into()),claimed_at:Some(day.into()),work_list:None,siblings:None};
        let id="BV1841tztEE3";let url=format!("https://www.bilibili.com/video/{id}");
        let proof=json!({"status":"metric_unconfirmed","identity_source":"creator_runtime_uid","source":"bilibili_creator_visible_work_row",
            "backend_url":LIST,"uid":BILI_ACCOUNT,"bvid":id,"discovered_title":"交付标题","discovered_url":url,"published_row":true});
        apply_discovery(&c,&mut j,&proof).unwrap();
        assert_eq!(j.work_id,id,"无 prior 时仍允许首次受管发现");
        let conflicting=json!({"status":"metric_unconfirmed","identity_source":"creator_runtime_uid","source":"bilibili_creator_visible_work_row",
            "backend_url":LIST,"uid":BILI_ACCOUNT,"bvid":"BV1841tztEE4","discovered_title":"最新作品","discovered_url":"https://www.bilibili.com/video/BV1841tztEE4","published_row":true});
        let mut later=Job{task_run:2,day:day.into(),slot:slot.into(),state:"claimed".into(),planned_at:day.into(),closes_at:day.into(),
            delivery:json!({"episode":day,"titles":["交付标题"],"target_selection":"creator_list","account":BILI_ACCOUNT}),
            work_id:String::new(),lease:Some("lease".into()),claimed_at:Some(day.into()),work_list:None,siblings:None};
        assert!(apply_discovery(&c,&mut later,&conflicting).is_err(),"最新作品不得覆盖已映射期次");
    }
}
