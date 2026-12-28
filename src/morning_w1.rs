use crate::{connection, invalid, public_read, same_host, valid_day, ApiError, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Path as Route, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, FixedOffset, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    thread,
};

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Execution {
    Disabled,
    Fixture,
    Native,
}

pub(crate) fn configuration(
    args: &[String],
    db: &Path,
    site: &Path,
    task_clock: bool,
) -> Result<Execution> {
    let fixture = args.iter().any(|s| s == "--w1-fixture");
    let native = args.iter().any(|s| s == "--w1-native");
    if !fixture && !native {
        return Ok(Execution::Disabled);
    }
    ensure!(
        task_clock && fixture != native,
        "W1 要使用现有单实例时钟；回环与正式不能同启"
    );
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    if fixture {
        let state = root.join("state").canonicalize()?;
        let folder = db
            .canonicalize()?
            .parent()
            .context("缺隔离库目录")?
            .to_owned();
        ensure!(
            !crate::daily_database(db)
                && folder.starts_with(&state)
                && folder != state
                && site.canonicalize()?.starts_with(&folder),
            "W1 回环须用同一独立目录下的库与假站源档"
        );
        Ok(Execution::Fixture)
    } else {
        ensure!(
            crate::daily_database(db) && crate::is_registered_workspace(&root, site)?,
            "W1 正式模式仅接受原状态库和采集目录"
        );
        Ok(Execution::Native)
    }
}

pub(crate) fn schema(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS w1_rounds(
      day TEXT PRIMARY KEY,queue_sha TEXT NOT NULL,index_sha TEXT,meta TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS w1_opening_documents(day TEXT PRIMARY KEY,body BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS w1_groups(
        day TEXT NOT NULL, id TEXT NOT NULL, url TEXT NOT NULL, origin TEXT,
        queued_ids TEXT NOT NULL, archive_ids TEXT NOT NULL, eligible INTEGER NOT NULL,
        state TEXT NOT NULL, release TEXT, claimed_at TEXT, started_at TEXT, result TEXT,
        PRIMARY KEY(day,id),UNIQUE(day,url));
      CREATE INDEX IF NOT EXISTS w1_pending ON w1_groups(state,day,claimed_at,id);
      CREATE INDEX IF NOT EXISTS w1_started ON w1_groups(started_at) WHERE started_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS w1_sources(
        day TEXT NOT NULL,source TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(day,source));
      CREATE TABLE IF NOT EXISTS w1_materials(
        day TEXT NOT NULL,id TEXT NOT NULL,group_id TEXT NOT NULL,url TEXT NOT NULL,source TEXT NOT NULL,
        at TEXT NOT NULL,body BLOB NOT NULL,sha TEXT NOT NULL,mode TEXT NOT NULL,disposition TEXT NOT NULL,
        PRIMARY KEY(day,id));
      CREATE TABLE IF NOT EXISTS w1_origin_holds(
        day TEXT NOT NULL,origin TEXT NOT NULL,at TEXT NOT NULL,evidence TEXT NOT NULL, PRIMARY KEY(day,origin));
      CREATE TABLE IF NOT EXISTS w1_archive_gates(
        day TEXT NOT NULL,url TEXT NOT NULL,body TEXT NOT NULL, PRIMARY KEY(day,url));
      CREATE TABLE IF NOT EXISTS w1_release_documents(
        day TEXT NOT NULL,sha TEXT NOT NULL,body BLOB NOT NULL,accepted_at TEXT NOT NULL,
        PRIMARY KEY(day,sha));
      CREATE TABLE IF NOT EXISTS w1_automatic_runs(
        day TEXT PRIMARY KEY,reservation_sha TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS w1_opening_attempts(
        day TEXT NOT NULL,attempt INTEGER NOT NULL,kind TEXT NOT NULL,started_at TEXT NOT NULL,
        finished_at TEXT,outcome TEXT NOT NULL,reason TEXT,PRIMARY KEY(day,attempt));
      CREATE INDEX IF NOT EXISTS w1_opening_attempts_day ON w1_opening_attempts(day,started_at,attempt);
      CREATE TABLE IF NOT EXISTS w1_release_head(day TEXT PRIMARY KEY,sha TEXT NOT NULL);")?;
    Ok(())
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn now() -> String {
    Utc::now().to_rfc3339()
}
fn conflict(s: &str) -> ApiError {
    invalid(StatusCode::CONFLICT, s)
}
fn sql(e: rusqlite::Error) -> ApiError {
    anyhow::Error::from(e).into()
}
fn parsed(raw: &[u8]) -> Result<Value> {
    Ok(serde_json::from_str(
        std::str::from_utf8(raw)?.trim_start_matches('\u{feff}'),
    )?)
}
fn file_under(root: &Path, path: &Path, cap: u64) -> Result<Vec<u8>> {
    let file = path.canonicalize()?;
    ensure!(
        file.starts_with(root) && file.extension().is_some_and(|x| x == "json"),
        "W1 原件超出登记目录"
    );
    ensure!(
        file.metadata()?.is_file() && file.metadata()?.len() <= cap,
        "W1 原件过大或不是文件"
    );
    Ok(fs::read(file)?)
}
fn beijing_day(raw: &str) -> Option<String> {
    Some(
        DateTime::parse_from_rfc3339(raw)
            .ok()?
            .with_timezone(&FixedOffset::east_opt(28800)?)
            .format("%Y-%m-%d")
            .to_string(),
    )
}
fn same_day(value: &Value, day: &str) -> bool {
    value.as_str().and_then(beijing_day).as_deref() == Some(day)
}
fn observed_in_past(value: &Value) -> bool {
    value.as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|at|at<=Utc::now())
}
fn round_path(root: &Path, day: &str, name: &str) -> PathBuf {
    root.join("runs")
        .join(day)
        .join("first-pass/morning")
        .join(name)
}
fn queue_file(root: &Path, day: &str, fixture: bool) -> Result<(Vec<u8>, Value, &'static str)> {
    let frozen = round_path(root, day, "w1-opening-queue.json");
    let named = frozen.try_exists()?;
    let path = if named { frozen } else { round_path(root, day, "w1-queue.json") };
    let raw = file_under(root, &path, 3 * 1024 * 1024)?;
    let doc = parsed(&raw)?;
    ensure!(same_day(&doc["as_of_beijing"], day), "旧队列不属于此晨班");
    let tick = DateTime::parse_from_rfc3339(doc["as_of_beijing"].as_str().context("缺选源时间")?)?
        .with_timezone(&FixedOffset::east_opt(28800).unwrap()).time();
    let opening = tick >= chrono::NaiveTime::from_hms_opt(7,30,0).unwrap()
        && tick < chrono::NaiveTime::from_hms_opt(7,31,0).unwrap();
    ensure!(!named || opening || fixture, "冻结开班文件与 07:30 选源时刻不符");
    let kind = if fixture {"fixture"} else if named {"opening_frozen"} else if opening {"opening_legacy"} else {"refresh_only"};
    Ok((raw, doc, kind))
}

fn frozen_queue(db:&Connection,root:&Path,day:&str,fixture:bool)->Result<(Vec<u8>,Value,&'static str)> {
    let data=db.query_row("SELECT body FROM w1_opening_documents WHERE day=?1",[day],
        |row|row.get::<_,Vec<u8>>(0)).optional()?;
    if let Some(raw)=data{
        let doc=parsed(&raw)?;
        ensure!(doc["kind"]=="native_opening"&&same_day(&doc["as_of_beijing"],day),"Rust 开班记录与业务日不符");
        Ok((raw,doc,"native_frozen"))
    }else{queue_file(root,day,fixture)}
}

fn opening_window(at: DateTime<FixedOffset>) -> bool {
    at.time()>=chrono::NaiveTime::from_hms_opt(7,30,0).unwrap()
        && at.time()<chrono::NaiveTime::from_hms_opt(7,45,0).unwrap()
}

fn scheduled(day:&str)->Result<DateTime<FixedOffset>> {
    Ok(DateTime::parse_from_rfc3339(&format!("{day}T07:30:00+08:00"))?)
}

fn authority_path(root:&Path,day:&str)->PathBuf {
    round_path(root,day,"w1-native-release.json")
}

pub(crate) fn automatic_authority(db:&Connection,root:&Path,day:&str)->Result<Option<(String,Value)>> {
    let path=authority_path(root,day);
    ensure!(!path.is_symlink(),"W1 交接原件不得为符号链接");
    if !path.try_exists()?{
        let plan=crate::w1_control::decision(db,day)?.filter(|v|v["owner"]=="workbench" && v["enabled"]==true);
        return Ok(plan.map(|v|(v["sha256"].as_str().unwrap_or_default().to_owned(),
            json!({"released_by":v["actor"],"released_at":v["saved_at"],
                "authority_kind":"continuous","config_version":v["version"],"effective_day":v["effective_day"]}))));
    }
    let raw=file_under(root,&path,512*1024)?;
    let v=parsed(&raw)?;
    if v["dispatch"]!="automatic"{return Ok(None);}
    let signed=v["released_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok());
    let due=scheduled(day)?;
    ensure!(v["scope"]=="whole_round"&&v["phase"]=="reserved"&&v["date"]==day&&
        v["workflow"]=="information-morning"&&v["lane"]=="W1"&&v["role"]=="采集"&&
        v["previous_owner"]=="legacy-w1"&&v["next_owner"]=="yangmao-ops"&&
        v["legacy_stopped_for_groups"]==true&&v["legacy_remaining_urls"]==json!([])&&
        v["released_by"].as_str().is_some_and(|s|!s.trim().is_empty())&&
        signed.is_some_and(|s|s<due&&s<=Utc::now())&&
        ["queue_sha256","groups","parked_groups"].iter().all(|k|v.get(k).is_none()),
        "缺指定业务日、班前签署的独占整班 W1 授权");
    let mut v=v;
    v["authority_kind"]="single_day".into();
    Ok(Some((sha(&raw),v)))
}

fn auto_row(db:&Connection,day:&str)->Result<Option<Value>> {
    db.query_row("SELECT body FROM w1_automatic_runs WHERE day=?1",[day],|r|r.get::<_,String>(0))
        .optional()?.map(|s|parsed(s.as_bytes())).transpose()
}

const MAX_OPENING_ATTEMPTS: i64 = 5;
const OPENING_RETRY_SECONDS: i64 = 60;

fn opening_attempts(db:&Connection,day:&str)->Result<Vec<Value>> {
    let mut stmt=db.prepare("SELECT attempt,kind,started_at,finished_at,outcome,reason
        FROM w1_opening_attempts WHERE day=?1 ORDER BY attempt")?;
    let rows=stmt.query_map([day],|r|Ok(json!({
        "attempt":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"started_at":r.get::<_,String>(2)?,
        "finished_at":r.get::<_,Option<String>>(3)?,"outcome":r.get::<_,String>(4)?,
        "reason":r.get::<_,Option<String>>(5)?})))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn begin_opening_attempt(db:&mut Connection,day:&str,kind:&str)->Result<i64> {
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let interrupted=json!({"outcome":"interrupted","reason":"原进程在开班尝试完成前退出","request_sent":false,
        "observed_at":now(),"recipient":"采集"});
    tx.execute("UPDATE w1_opening_attempts SET finished_at=?2,outcome='interrupted',reason=?3
        WHERE day=?1 AND outcome='running'",
        params![day,now(),interrupted["reason"].as_str().unwrap_or_default()])?;
    let attempt=tx.query_row("SELECT coalesce(max(attempt),0)+1 FROM w1_opening_attempts WHERE day=?1",
        [day],|r|r.get::<_,i64>(0))?;
    tx.execute("INSERT INTO w1_opening_attempts(day,attempt,kind,started_at,outcome) VALUES(?1,?2,?3,?4,'running')",
        params![day,attempt,kind,now()])?;
    tx.commit()?;
    Ok(attempt)
}

fn finish_opening_attempt(db:&Connection,day:&str,attempt:i64,outcome:&str,reason:Option<&str>)->Result<()> {
    let finished=now();
    db.execute("UPDATE w1_opening_attempts SET finished_at=?3,outcome=?4,reason=?5
        WHERE day=?1 AND attempt=?2 AND outcome='running'",
        params![day,attempt,finished,outcome,reason])?;
    Ok(())
}

fn retry_policy(attempts:&[Value])->Value {
    let latest=attempts.last();
    let last_error=latest.and_then(|v|v["reason"].as_str()).filter(|_| {
        latest.is_some_and(|v|matches!(v["outcome"].as_str(),Some("failed"|"interrupted")))
    });
    json!({"max_attempts":MAX_OPENING_ATTEMPTS,"retry_interval_seconds":OPENING_RETRY_SECONDS,
        "attempt_count":attempts.len(),"last_error":last_error})
}

fn catchup_available_at(_db:&Connection,day:&str,recorded:Option<&Value>,at:DateTime<Utc>)->Result<bool> {
    let today=at.with_timezone(&FixedOffset::east_opt(28800).unwrap()).date_naive().to_string();
    if day!=today || at<scheduled(day)?.with_timezone(&Utc)+chrono::Duration::minutes(15) {return Ok(false);}
    Ok(match recorded {
        Some(row)=>row["state"]=="missed_opening",
        None=>false,
    })
}

fn catchup_available(db:&Connection,day:&str,recorded:Option<&Value>)->Result<bool> {
    catchup_available_at(db,day,recorded,Utc::now())
}

pub(crate) fn automatic_status(db:&Connection,docs:&Path,day:&str)->Result<Value> {
    let root=docs.canonicalize()?;
    let recorded=auto_row(db,day)?;
    let attempts=opening_attempts(db,day)?;
    let retry=retry_policy(&attempts);
    let source=match automatic_authority(db,&root,day) {
        Ok(v)=>v,
        Err(e)=>return Ok(json!({"state":"authority_error","day":day,"recorded":recorded,"reason":format!("{e:#}"),
            "opening_attempts":attempts,"retry":retry})),
    };
    if let Some(mut row)=recorded {
        let still_matches=if row["state"]=="disabled" && !authority_path(&root,day).try_exists()?{
            crate::w1_control::decision(db,day)?.is_some_and(|v|v["sha256"]==row["reservation_sha256"])
        }else{source.as_ref().is_some_and(|(sha,_)|row["reservation_sha256"]==sha.as_str())};
        if !still_matches{
            return Ok(json!({"state":"authority_changed","day":day,"recorded":row,
                "opening_attempts":attempts,"retry":retry,"catchup_available":false}));
        }
        row["opening_attempts"]=json!(attempts);
        row["retry"]=retry;
        row["catchup_available"]=json!(catchup_available(db,day,Some(&row))?);
        return Ok(row);
    }
    let mut out=match source {
        Some((sha,v))=>json!({"state":if Utc::now() >= scheduled(day)?+chrono::Duration::minutes(15){"missed_opening"}else{"scheduled"},
            "day":day,"planned_at":scheduled(day)?.to_rfc3339(),
            "reservation_sha256":sha,"signed_at":v["released_at"],"owner":v["released_by"],
            "authority_kind":v["authority_kind"],"config_version":v["config_version"],
            "receipt":format!("/api/days/{day}/morning-w1")}),
        None=>{
            let plan=crate::w1_control::decision(db,day)?;
            if !authority_path(&root,day).try_exists()? && plan.as_ref().is_some_and(|v|v["owner"]=="workbench"){
                json!({"state":"disabled","day":day,"planned_at":scheduled(day)?.to_rfc3339(),
                    "control":plan,"request_sent":false,"legacy_may_dispatch":false})
            }else{json!({"state":"not_authorized","day":day})}
        },
    };
    out["opening_attempts"]=json!(attempts);
    out["retry"]=retry;
    out["catchup_available"]=json!(catchup_available(db,day,None)?);
    Ok(out)
}

pub(crate) fn record_missed(app:&App,startup:bool)->Result<()> {
    let root=app.docs.canonicalize()?;
    let mut db=connection(&app.db)?;
    let clock=Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
    let today=clock.date_naive();
    if !app.w1_busy.load(Ordering::Acquire) {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let pending={
            let mut stmt=tx.prepare("SELECT day,id,origin,state FROM w1_groups
                WHERE (state='claimed' AND day<?1) OR (state='in_flight' AND (?2 OR day<?1))")?;
            let rows=stmt.query_map(params![today.to_string(),startup],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
                r.get::<_,Option<String>>(2)?,r.get::<_,String>(3)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (day,id,origin,state) in pending {
            let receipt=if state=="in_flight"{
                let receipt=json!({"outcome":"interrupted","reason":"原请求结果未知；跨班或重启后只对账",
                    "request_sent":null,"observed_at":now(),"recipient":"采集"});
                if let Some(origin)=origin{
                    tx.execute("INSERT OR IGNORE INTO w1_origin_holds VALUES (?1,?2,?3,?4)",
                        params![day,origin,now(),receipt.to_string()])?;
                }
                receipt
            }else{json!({"outcome":"not_read","reason":"已跨过原业务日；未发送的组也不补跑",
                "request_sent":false,"observed_at":now(),"recipient":"采集"})};
            finish(&tx,&day,&id,&receipt)?;
        }
        tx.commit()?;
    }
    let first:Option<String>=db.query_row("SELECT min(json_extract(body,'$.w1.effective_day'))
        FROM task_config_events WHERE task=?1",[crate::w1_control::TASK],|r|r.get(0))?;
    let first=first.as_deref().and_then(|d|chrono::NaiveDate::parse_from_str(d,"%Y-%m-%d").ok())
        .unwrap_or(today).min(today-chrono::Duration::days(30));
    let mut cursor=first;
    while cursor<today {
        let day=cursor.to_string();
        if let Err(e)=record_missed_day(&db,&root,&day,app.w1==Execution::Native){
            eprintln!("W1 {day} 离线班次未对账：{e:#}");
        }
        cursor=cursor.succ_opt().context("W1 业务日期上限")?;
    }
    if clock>=scheduled(&today.to_string())?+chrono::Duration::minutes(15){
        record_missed_day(&db,&root,&today.to_string(),app.w1==Execution::Native)?;
    }
    Ok(())
}

fn missed_opening_reason(db:&Connection,day:&str,engine_enabled:bool)->Result<String> {
    if !engine_enabled {
        return Ok("W1 执行器未随正式宿主启用（缺 --w1-native），开班窗口内没有自动接收".into());
    }
    let attempts=opening_attempts(db,day)?;
    let Some(last)=attempts.last() else {
        return Ok("工作台未在开班窗口接收队列；窗口内没有留下开班尝试".into());
    };
    let detail=last["reason"].as_str().unwrap_or("原因未记录");
    Ok(if attempts.len() as i64>=MAX_OPENING_ATTEMPTS {
        format!("开班自动重试已达上限 {} 次；最后一次失败：{detail}",MAX_OPENING_ATTEMPTS)
    } else {
        format!("开班窗口结束；最后一次开班失败：{detail}")
    })
}

fn record_missed_day(db:&Connection,root:&Path,day:&str,engine_enabled:bool)->Result<()> {
    if let Some(receipt)=auto_row(db,day)?{
        let synced:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM task_runs WHERE task=?1 AND slot_day=?2)",
            params![crate::w1_control::TASK,day],|r|r.get(0))?;
        if !synced {crate::task_admin::sync_w1_run(db,day,&receipt)?;}
        return Ok(());
    }
    let (state,digest,v)=if let Some((digest,v))=automatic_authority(db,root,day)?{
        ("missed_opening",digest,v)
    }else if !authority_path(root,day).try_exists()? {
        let Some(plan)=crate::w1_control::decision(db,day)?.filter(|v|v["owner"]=="workbench") else{return Ok(());};
        ("disabled",plan["sha256"].as_str().unwrap_or_default().to_owned(),
            json!({"released_at":plan["saved_at"],"authority_kind":"continuous","config_version":plan["version"]}))
    }else{return Ok(());};
    let missed_reason=if state=="missed_opening"{Some(missed_opening_reason(db,day,engine_enabled)?)}else{None};
    let body=json!({"state":state,"day":day,"reservation_sha256":digest,
        "planned_at":scheduled(day)?.to_rfc3339(),"signed_at":v["released_at"],"recorded_at":now(),
        "authority_kind":v["authority_kind"],"config_version":v["config_version"],"request_sent":false,
        "reason":if state=="disabled"{"班次已关闭；执行权仍在工作台".to_owned()}else{missed_reason.unwrap_or_default()},
        "receipt":format!("/api/days/{day}/morning-w1")});
    db.execute("INSERT OR IGNORE INTO w1_automatic_runs VALUES(?1,?2,?3,?4)",
        params![day,digest,state,body.to_string()])?;
    crate::task_admin::sync_w1_run(db,day,&body)?;
    Ok(())
}

fn recent_selection(root: &Path, day: &str) -> Result<Value> {
    let p = round_path(root, day, "w1-queue.json");
    if !p.try_exists()? {
        return Ok(Value::Null);
    }
    let doc = parsed(&file_under(root, &p, 3 * 1024 * 1024)?)?;
    ensure!(same_day(&doc["as_of_beijing"], day),"刷新选源不属于此晨班");
    Ok(doc)
}

fn raw_index(root: &Path, day: &str) -> Result<Option<Vec<u8>>> {
    let p = root.join("sources/official/raw").join(format!("{day}-morning")).join("index.json");
    p.try_exists()?.then(|| file_under(root, &p, 5 * 1024 * 1024)).transpose()
}
fn hold_observation(row: &Value) -> bool {
    matches!(row["http_status"].as_u64(), Some(401 | 403 | 407 | 429))
        || row["acquisition"] == "access_stop_reused"
        || row["acquisition"] == "owner_blocked"
        || matches!(
            row["outcome"].as_str(),
            Some("access_denied" | "denied" | "challenge" | "protected_stop" | "rate_limit")
        )
}
fn disposition(row: &Value, queued: bool) -> &'static str {
    let observation = &row["observation"];
    if hold_observation(observation) {
        if matches!(
            observation["acquisition"].as_str(),
            Some("access_stop_reused" | "owner_blocked")
        ) {
            "protected_stop"
        } else {
            "denied"
        }
    } else {
        match observation["outcome"].as_str() {
            Some("read") => "read",
            Some("partial") => "partial",
            Some("request_failed" | "transport_failed") => "transport_failed",
            Some("not_run" | "not_read") => "not_read",
            _ if queued || row["public_read"] == true => "not_read",
            _ => "not_selected",
        }
    }
}

fn original(root: &Path, day: &str, url: &str, observation: &Value) -> Result<Option<Vec<u8>>> {
    let Some(locator) = observation["file"].as_str() else {
        return Ok(None);
    };
    let site = root
        .parent()
        .and_then(Path::parent)
        .context("W1 原项目目录不可确认")?;
    let path = site.join(locator);
    let Ok(raw) = file_under(root, &path, 2 * 1024 * 1024) else {
        return Ok(None);
    };
    let Ok(value) = parsed(&raw) else {
        return Ok(None);
    };
    if (value["url"] == url || value["requested_url"] == url)
        && same_day(&value["observed_at"], day)
        && observed_in_past(&value["observed_at"])
    {
        Ok(Some(raw))
    } else {
        Ok(None)
    }
}

fn reported_attempt(row: &Value) -> bool {
    hold_observation(row) || row["http_status"].is_number()
        || row["acquisition"]=="fresh_request"
        || matches!(row["outcome"].as_str(), Some("read"|"partial"|"request_failed"|"transport_failed"|"http_error"))
}

struct Archive<'a> {
    root: &'a Path, day: &'a str, prior: Vec<String>,
    index: BTreeMap<String,Value>, reused: BTreeMap<String,Value>,
    aliases:BTreeMap<String,Vec<String>>,
    directory:BTreeMap<String,Value>,
    prior_stops:BTreeMap<String,Vec<(String,Value)>>,
}

impl<'a> Archive<'a> {
    fn load(root: &'a Path, day: &'a str, index: &Value, recent: &Value) -> Result<Self> {
        let mut prior = Vec::new();
        let base = root.join("sources/official/raw");
        if base.try_exists()? {
            for entry in fs::read_dir(base)? {
                let name = entry?.file_name();
                if let Some(date) = name.to_str().and_then(|s|s.strip_suffix("-morning")) {
                    if date < day && date.len()==10 && chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d").is_ok() {
                        prior.push(date.to_owned());
                    }
                }
            }
        }
        prior.sort_unstable_by(|a,b|b.cmp(a));
        let index=index["by_source"].as_array().into_iter().flatten().filter_map(|r| {
            let obs=&r["observation"];
            Some((obs["url"].as_str()?.to_owned(),obs.clone()))
        }).collect();
        let reused=recent["results"].as_array().into_iter().flatten().filter(|row|
            matches!(row["selection"].as_str(),Some("reuse_snapshot"|"source_blocked")))
            .filter_map(|row|Some((row["snapshot"]["url"].as_str()?.to_owned(),row["snapshot"].clone()))).collect();
        Ok(Self {root,day,prior,index,reused,aliases:BTreeMap::new(),directory:BTreeMap::new(),prior_stops:BTreeMap::new()})
    }

    fn with_queue(mut self,queue:&Value)->Result<Self> {
        if let Some(aliases)=queue.get("url_aliases") {self.aliases=serde_json::from_value(aliases.clone())?;}
        if queue["kind"]=="native_opening" {
            for day in &self.prior {
                let Some(bytes)=raw_index(self.root,day)? else{continue;};
                let index=parsed(&bytes)?;
                if !same_day(&index["as_of_beijing"],day){continue;}
                for row in index["by_source"].as_array().into_iter().flatten() {
                    let v=&row["observation"];
                    let (Some(url),Some(_))=(v["url"].as_str(),v["file"].as_str()) else{continue;};
                    if hold_observation(v) {
                        let stops=self.prior_stops.entry(url.into()).or_default();
                        if !stops.iter().any(|(_,prior)|prior["file"]==v["file"]){stops.push((day.clone(),v.clone()));}
                    }
                }
            }
            for snapshot in crate::w1_opening::observed_snapshots(self.root,self.day)?{
                let url=snapshot["url"].as_str().context("目录快照缺网址")?;
                let key=crate::w1_opening::key(url)?;
                if self.directory.get(&key).is_none_or(|p|p["status"]!="owner_blocked" &&
                    (snapshot["status"]=="owner_blocked" || snapshot["observed_at"].as_str()>p["observed_at"].as_str())) {
                    self.directory.insert(key,snapshot);
                }
            }
        }
        Ok(self)
    }

    fn current(db:&Connection,root: &'a Path,day: &'a str) -> Result<Self> {
        let raw=raw_index(root,day)?;
        let index=raw.as_deref().map(parsed).transpose()?.unwrap_or_default();
        ensure!(index.is_null() || same_day(&index["as_of_beijing"],day),"本班回执日期不符");
        let live=Self::load(root,day,&index,&recent_selection(root,day)?)?;
        let native=db.query_row("SELECT body FROM w1_opening_documents WHERE day=?1",[day],
            |row|row.get::<_,Vec<u8>>(0)).optional()?;
        if let Some(raw)=native{live.with_queue(&parsed(&raw)?)}else{Ok(live)}
    }

    fn direct(&self, day: &str, url: &str) -> Result<Option<(Vec<u8>, String)>> {
        let locator=format!("docs/operations/sources/official/raw/{day}-morning/morning-{}.json",&sha(url.as_bytes())[..16]);
        Ok(original(self.root,day,url,&json!({"file":locator}))?.map(|raw|(raw,locator)))
    }

    fn original_today(&self, url: &str, obs: &Value) -> Result<Option<(Vec<u8>,String)>> {
        for observation in [Some(obs),self.index.get(url)].into_iter().flatten() {
            if let Some(raw)=original(self.root,self.day,url,observation)? {
                return Ok(Some((raw,observation["file"].as_str().unwrap().into())));
            }
        }
        if let Some(path)=self.reused.get(url).and_then(|v|v["path"].as_str()) {
            if let Some(raw)=original(self.root,self.day,url,&json!({"file":path}))? {
                return Ok(Some((raw,path.into())));
            }
        }
        self.direct(self.day,url)
    }

    fn gate(&self, url: &str, today: Option<&(Vec<u8>,String)>) -> Result<Option<Value>> {
        let held = |data:&[u8], path:&str| -> Result<Option<Value>> {
            let proof=parsed(data)?;
            let timestamp=proof["observed_at"].as_str().and_then(beijing_day);
            if timestamp.as_deref().is_none_or(|d| d>self.day) ||
                !observed_in_past(&proof["observed_at"]) ||
                (proof["url"]!=url && proof["requested_url"]!=url) ||
                !matches!(proof["http_status"].as_u64(),Some(401|403|407|429)) &&
                !matches!(proof["outcome"].as_str(),Some("access_denied"|"denied"|"challenge"|"rate_limit")) {
                return Ok(None);
            }
            Ok(Some(json!({"reason":"protected_stop","receipt":path,"sha256":sha(data),
                "observed_at":proof["observed_at"],"http_status":proof["http_status"],"source_day":timestamp})))
        };
        if let Some((bytes,path))=today {
            if let Some(stop)=held(bytes,path)? {
                return Ok(Some(stop));
            }
            let proof=parsed(bytes)?;
            if let Some(path)=proof["previous_evidence"].as_str()
                .filter(|p|p.starts_with("docs/operations/sources/official/raw/") && proof["acquisition"]=="access_stop_reused") {
                let site=self.root.parent().and_then(Path::parent).context("缺原项目目录")?;
                if let Ok(prior)=file_under(&self.root.join("sources/official/raw"),&site.join(path),2*1024*1024) {
                    if let Some(stop)=held(&prior,path)? {
                        return Ok(Some(stop));
                    }
                }
            }
        }
        for day in &self.prior {
            if let Some((raw,path))=self.direct(day,url)? {
                if let Some(stop)=held(&raw,&path)? {
                    return Ok(Some(stop));
                }
            }
        }
        for (day,proof) in self.prior_stops.get(url).into_iter().flatten(){
            if let Some(bytes)=original(self.root,day,url,proof)?{
                if let Some(stop)=held(&bytes,proof["file"].as_str().unwrap())?{return Ok(Some(stop));}
            }
        }
        if let Some((raw,path))=today {
            let proof=parsed(raw)?;
            if reported_attempt(&proof) {
                let reason=if hold_observation(&proof) {"unverified_archive"} else {"already_observed"};
                return Ok(Some(json!({"reason":reason,"receipt":path,"sha256":sha(raw),"observed_at":proof["observed_at"],
                    "original_outcome":proof["outcome"],
                    "usable_body":proof["body"].as_str().is_some_and(|s|!s.trim().is_empty())
                        || proof["snippets"].as_array().is_some_and(|v|!v.is_empty())})));
            }
        }
        if self.index.get(url).is_some_and(reported_attempt) || self.reused.contains_key(url) {
            return Ok(Some(json!({"reason":"unverified_archive","detail":"索引或复用指向的原件未能核对"})));
        }
        Ok(None)
    }

    fn group_gate(&self,url:&str,raw:Option<&(Vec<u8>,String)>)->Result<Option<Value>> {
        if let Some(snapshot)=self.directory_proof(url).filter(|s|s["status"]=="owner_blocked"){
            return Ok(Some(json!({"reason":"protected_stop","receipt":snapshot["path"],
                "sha256":snapshot["sha256"],"observed_at":snapshot["observed_at"],"http_status":snapshot["http_status"],
                "source_day":self.day,"directory_snapshot":snapshot})));
        }
        let mut gate=self.gate(url,raw)?;
        if gate.as_ref().is_some_and(|v|v["reason"]=="protected_stop"){return Ok(gate);}
        for alias in self.aliases.get(url).into_iter().flatten().filter(|u|u.as_str()!=url){
            if let Some(proof)=self.gate(alias,self.original_today(alias,&Value::Null)?.as_ref())?{
                if proof["reason"]=="protected_stop" {return Ok(Some(proof));}
                if gate.is_none() {gate=Some(proof);}
            }
        }
        if gate.as_ref().is_none_or(|v|v["reason"]=="unverified_archive"){
            if let Some(s)=self.directory_proof(url){
                return Ok(Some(json!({"reason":"already_observed","receipt":s["path"],"sha256":s["sha256"],
                    "observed_at":s["observed_at"],"directory_snapshot":s})));
            }
        }
        Ok(gate)
    }

    fn directory_proof(&self,url:&str)->Option<&Value> {
        let get=|u:&str|crate::w1_opening::key(u).ok().and_then(|k|self.directory.get(&k));
        let mut found=get(url);
        for snapshot in self.aliases.get(url).into_iter().flatten().filter_map(|u|get(u)){
            if found.is_none_or(|p|p["status"]!="owner_blocked" && snapshot["status"]=="owner_blocked"){
                found=Some(snapshot);
            }
        }
        found
    }
}

fn recorded_gate(db: &Connection, day: &str, url: &str, origin: Option<&str>) -> Result<Option<Value>> {
    let held:Option<String>=db.query_row("SELECT evidence FROM w1_origin_holds WHERE origin=?2 AND (day=?1 OR
        (day<?1 AND (json_extract(evidence,'$.reason')='protected_stop'
          OR json_extract(evidence,'$.http_status') IN (401,403,407,429)))) ORDER BY day DESC LIMIT 1",
        params![day,origin],|r|r.get(0)).optional()?;
    if let Some(held)=held {
        let evidence=parsed(held.as_bytes())?;
        // An old importer could create this row from an index label alone.
        if evidence["archive_group"].is_null() {
            let reason=if evidence["outcome"]=="interrupted" {"request_outcome_unknown"} else {"protected_stop"};
            return Ok(Some(json!({"reason":reason,"observed_hold":evidence})));
        }
    }
    let saved:Option<String>=db.query_row("SELECT body FROM w1_archive_gates WHERE day=?1 AND url=?2",
        params![day,url],|r|r.get(0)).optional()?;
    saved.map(|body| parsed(body.as_bytes())).transpose()
}

fn transfer_gate(db: &Connection, archive: &Archive<'_>, url: &str, origin: Option<&str>) -> Result<Option<Value>> {
    let saved = recorded_gate(db, archive.day, url, origin)?;
    if saved.as_ref().is_some_and(|p| matches!(p["reason"].as_str(), Some("protected_stop" | "request_outcome_unknown"))) {
        return Ok(saved);
    }
    Ok(archive.group_gate(url,archive.original_today(url,&Value::Null)?.as_ref())?.or(saved))
}

#[derive(Default)]
struct Group {
    queued: BTreeSet<String>,
    archived: BTreeSet<String>,
}
pub(crate) fn save(
    db: &Connection,
    day: &str,
    group: &str,
    url: &str,
    source: &str,
    at: &str,
    mode: &str,
    state: &str,
    bytes: &[u8],
) -> Result<String> {
    let fingerprint = sha(bytes);
    let id = sha(format!("w1\0{day}\0{group}\0{mode}\0{fingerprint}").as_bytes());
    db.execute(
        "INSERT OR IGNORE INTO w1_materials VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            day,
            id,
            group,
            url,
            source,
            at,
            bytes,
            fingerprint,
            mode,
            state
        ],
    )?;
    Ok(id)
}

struct FreezeRepair {
    pause: PathBuf,
    authority: String,
}

impl FreezeRepair {
    fn verify(&self,db:&Connection,root:&Path,day:&str)->Result<()> {
        let at=Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
        ensure!(at.date_naive().to_string()==day && opening_window(at),
            "只允许当天北京时间 07:30–07:45 冻结 W1；超窗不补跑");
        ensure!(self.pause.symlink_metadata()?.file_type().is_file(),"正式宿主未处于 Pause");
        ensure!(automatic_authority(db,root,day)?.is_some_and(|(sha,_)|sha==self.authority),
            "本班 W1 独占归属不成立或授权原件已变化");
        Ok(())
    }
}

pub(crate) fn maintenance_freeze(args:&[String],db:&Path,site:&Path,day:&str)->Result<Value> {
    ensure!(crate::opt(args,"--db").is_some()&&crate::opt(args,"--site").is_some()&&
        db.is_absolute()&&site.is_absolute()&&db.is_file()&&
        configuration(args,db,site,true)?==Execution::Native,
        "仅接受明确指定的既有正式库、原站点和 --w1-native");
    let at=Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
    ensure!(at.date_naive().to_string()==day&&opening_window(at),"不在当天 07:30–07:45 开班窗；不补跑");
    let host=crate::workbench_host::control(crate::opt(args,"--host-control"),db)?
        .context("需要正式宿主控制目录 --host-control")?;
    let pause=host.join("paused");
    ensure!(pause.symlink_metadata()?.file_type().is_file(),"正式宿主未处于 Pause");
    let _lease=crate::workbench_host::hold_daily(db).context("原服务仍持有正式库单实例锁，未修改任何数据")?;
    let root=site.join("docs/operations").canonicalize()?;
    let mut c=Connection::open_with_flags(db,rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    c.busy_timeout(std::time::Duration::from_secs(3))?;
    c.execute_batch("PRAGMA foreign_keys=ON;")?;
    let (authority,_)=automatic_authority(&c,&root,day)?.context("缺本班原独占 W1 班前授权")?;
    let guard=FreezeRepair{pause,authority};
    guard.verify(&c,&root,day)?;
    ensure!(!round_path(&root,day,"w1-opening-queue.json").try_exists()? &&
        !round_path(&root,day,"w1-queue.json").try_exists()?,"已存在 W1 队列原件，请沿原记录办理");
    let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM w1_rounds WHERE day=?1
        UNION ALL SELECT 1 FROM w1_opening_documents WHERE day=?1
        UNION ALL SELECT 1 FROM w1_release_head WHERE day=?1
        UNION ALL SELECT 1 FROM w1_release_documents WHERE day=?1
        UNION ALL SELECT 1 FROM w1_automatic_runs WHERE day=?1
        UNION ALL SELECT 1 FROM w1_groups WHERE day=?1)",[day],|r|r.get(0))?;
    ensure!(!exists,"本班已有冻结、领取或执行记录，维修入口拒绝覆盖");
    import(&mut c,&root,day,Execution::Native,true,Some(&guard),false)?;
    let (raw,q,kind)=frozen_queue(&c,&root,day,false)?;
    Ok(json!({"state":"native_frozen","day":day,"kind":kind,"selected_at":q["as_of_beijing"],
        "authority_sha256":guard.authority,"queue_sha256":sha(&raw),
        "input_sha256":q["input_sha256"],"url_groups":q["public_reads"].as_array().map(Vec::len),
        "claimed":false,"external_requests":0}))
}

fn import(db: &mut Connection, docs: &Path, day: &str, execution: Execution, open:bool, repair:Option<&FreezeRepair>, catchup:bool) -> Result<()> {
    let root = docs.canonicalize()?;
    let fixture = execution == Execution::Fixture;
    let mut create_native=false;
    let current=frozen_queue(db,&root,day,fixture);
    let (qraw,q,kind)=if open && current.as_ref().is_err_and(|e|e.downcast_ref::<std::io::Error>()
        .is_some_and(|e|e.kind()==std::io::ErrorKind::NotFound)) {
        let at=Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
        ensure!(execution==Execution::Native&&at.date_naive().to_string()==day&&(opening_window(at)||catchup),
            if catchup{"补跑只在获准的当天生成 Rust 队列"}else{"只在获准的当天 07:30 开班窗口生成 Rust 队列，不能事后重构"});
        ensure!(!available(db,day)?,"本班已有登记，不能以新队列覆盖");
        let q=crate::w1_opening::select(&root,at)?;
        create_native=true;
        (serde_json::to_vec(&q)?,q,"native_frozen")
    }else{current?};
    ensure!(!open || kind!="refresh_only","本班已有旧端刷新清单；不得事后冒充 Rust 开班");
    ensure!(repair.is_none()||create_native,"维修只冻结原生选择器当时读到的队列");
    let recent=recent_selection(&root,day)?;
    let iraw = raw_index(&root,day)?;
    let index = iraw.as_deref().map(parsed).transpose()?.unwrap_or_default();
    if !index.is_null() {
        ensure!(
            same_day(&index["as_of_beijing"], day)
                && index["phase"]
                    .as_str()
                    .is_some_and(|s| s.contains("morning")),
            "官网回执不属于此晨班"
        );
    }
    let archive=Archive::load(&root,day,&index,&recent)?.with_queue(&q)?;
    let queue_sha = sha(&qraw);
    let index_sha = iraw.as_deref().map(sha);
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let prior_round = tx
        .query_row(
            "SELECT queue_sha,index_sha FROM w1_rounds WHERE day=?1",
            [day],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    if let Some((digest, i))=&prior_round {
        ensure!(digest==&queue_sha,"本班已冻结另一份开班选源");
        if kind!="native_frozen" {
            ensure!(i==&index_sha,"本日归档已登记，不覆盖历史原件");
            return Ok(());
        }
    }
    if create_native {
        ensure!(prior_round.is_none(),"原开班已被登记，保留先写入的队列");
        tx.execute("INSERT INTO w1_opening_documents VALUES(?1,?2)",params![day,&qraw])?;
    }
    let mut groups = BTreeMap::<String, Group>::new();
    let mut queued_by_source = BTreeMap::<String, String>::new();
    let mut rows = BTreeMap::<String, (Value, Value)>::new();
    for row in q["results"].as_array().context("队列缺逐来源选取")? {
        let id = row["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 160)
            .context("无效来源编号")?;
        ensure!(
            rows.insert(id.into(), (row.clone(), Value::Null)).is_none(),
            "队列来源编号重复"
        );
    }
    for entry in q["public_reads"].as_array().context("队列缺实际网址分组")? {
        let url = entry["url"].as_str().context("队列缺实际网址")?;
        ensure!(!groups.contains_key(url), "队列网址重复");
        let mut group = Group::default();
        for id in entry["source_ids"].as_array().context("网址未关联来源")? {
            let id = id.as_str().context("无效来源编号")?;
            ensure!(
                rows.get(id).is_some_and(|(q, _)| q["public_read"] == true)
                    && queued_by_source.insert(id.into(), url.into()).is_none(),
                "来源未选取或跨组重复"
            );
            group.queued.insert(id.into());
        }
        ensure!(!group.queued.is_empty(), "缺实际来源成员");
        groups.insert(url.into(), group);
    }
    let queue_groups = groups.len();
    let mut archive_groups = BTreeSet::new();
    let mut archive_ids = BTreeSet::new();
    let mut outcome_counts = BTreeMap::<String, usize>::new();
    if !index.is_null() {
        for row in index["by_source"]
            .as_array()
            .context("索引缺逐条来源回执")?
        {
            let id = row["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 160)
                .context("缺索引来源编号")?;
            ensure!(archive_ids.insert(id.to_owned()), "索引来源重复");
            rows.entry(id.into()).or_default().1 = row.clone();
            if row["public_read"] == true {
                let obs = &row["observation"];
                let url = obs["url"]
                    .as_str()
                    .or_else(|| row["url"].as_str())
                    .context("索引来源无网址")?;
                archive_groups.insert(url.to_owned());
                let g = groups.entry(url.into()).or_default();
                g.archived.insert(id.into());
            }
        }
    }
    let legacy_urls: BTreeSet<_> = groups
        .iter()
        .filter(|(_, g)| !g.queued.is_empty())
        .map(|(u, _)| u)
        .collect();
    let mut archive_raw = 0;
    let mut refresh_reuse = BTreeMap::<String,usize>::new();
    let refresh_members = recent["results"].as_array().into_iter().flatten()
        .filter(|r|r["selection"]=="reuse_snapshot")
        .filter_map(|r|r["id"].as_str()).collect::<BTreeSet<_>>();
    for (id, (qrow, arow)) in &rows {
        let obs = &arow["observation"];
        let archive_url = obs["url"].as_str().or_else(|| arow["url"].as_str());
        let active = queued_by_source.get(id);
        let url = archive_url.or_else(||active.map(String::as_str));
        let raw = url.map(|url|archive.original_today(url,obs)).transpose()?.flatten();
        let gate = url.map(|url| {
            let origin=public_read::official_origin(url,fixture).ok();
            // Use the row's actual file when it differs from the current index locator.
            let stop=transfer_gate(&tx,&archive,url,origin.as_deref())?;
            if stop.as_ref().is_some_and(|p|p["reason"]=="protected_stop"){return Ok::<_,anyhow::Error>(stop);}
            Ok(archive.group_gate(url,raw.as_ref())?.or(stop))
        }).transpose()?.flatten();
        let original = raw.as_ref().map(|(bytes,_)|parsed(bytes)).transpose()?;
        let proof = original.as_ref().filter(|r|r["source_ids"].as_array().is_none_or(|ids| ids.iter().any(|v|v==id)));
        let observed = proof.map_or(Value::Null, |r|json!({"observation":r}));
        let state = if let Some(proof)=proof {
            let empty_read = proof["outcome"]=="read"
                && proof["body"].as_str().is_none_or(str::is_empty)
                && proof["snippets"].as_array().is_none_or(Vec::is_empty);
            let held_unstopped = hold_observation(proof)
                && gate.as_ref().is_none_or(|v| v["reason"]!="protected_stop");
            if empty_read || held_unstopped {
                "unverified_archive"
            } else {
                disposition(&observed,active.is_some())
            }
        } else if gate.as_ref().is_some_and(|v|v["reason"]=="protected_stop") {
            "protected_stop"
        } else if let Some(snapshot)=gate.as_ref().and_then(|v|v.get("directory_snapshot")) {
            if snapshot["status"]=="partial" {"partial"}else{"reused_snapshot"}
        } else if gate.is_some() || reported_attempt(obs) {
            "unverified_archive"
        } else if kind=="native_frozen" && qrow["selection"]=="source_blocked" {
            "protected_stop"
        } else if kind=="native_frozen" && qrow["selection"]=="reuse_snapshot" {
            if qrow["snapshot"]["status"]=="partial" {"partial"}else{"reused_snapshot"}
        } else {
            disposition(&Value::Null,active.is_some())
        };
        if arow["public_read"]==true {
            *outcome_counts.entry(state.into()).or_default() += 1;
        }
        if active.is_some() && refresh_members.contains(id.as_str()) {
            *refresh_reuse.entry(state.into()).or_default() += 1;
        }
        let mut evidence = Value::Null;
        if let Some((url, proof)) = url.zip(proof) {
            if let Some((raw,_))=raw.as_ref() {
                let group = sha(url.as_bytes());
                let stored = save(
                    &tx,
                    day,
                    &group,
                    url,
                    id,
                    proof["observed_at"].as_str().unwrap_or(""),
                    "archive",
                    state,
                    raw,
                )?;
                archive_raw += 1;
                evidence = stored.into();
            }
        }
        let mut item = json!({"id":id,"queue":qrow,"archive":arow,"archive_url":archive_url,"queue_url":active,
            "disposition":state,"original_outcome":proof.map(|r|&r["outcome"]),"reported_outcome":obs["outcome"],"evidence":evidence,
            "archive_gate":gate,
            "mode":if arow.is_null(){"queue_only"}else{"original_archive"}});
        if prior_round.is_some() && item["evidence"].is_null() {
            let previous=tx.query_row("SELECT body FROM w1_sources WHERE day=?1 AND source=?2",params![day,id],
                |r|r.get::<_,String>(0)).optional()?.map(|s|parsed(s.as_bytes())).transpose()?;
            if let Some(mut previous)=previous.filter(|p|!p["evidence"].is_null()){
                if !item["archive_gate"].is_null(){previous["archive_gate"]=item["archive_gate"].clone();}
                item=previous;
            }
        }
        tx.execute(
            "INSERT INTO w1_sources VALUES (?1,?2,?3) ON CONFLICT(day,source) DO UPDATE SET body=excluded.body",
            params![day, id, item.to_string()],
        )?;
    }
    for (url, group) in &groups {
        let id = sha(url.as_bytes());
        let origin = public_read::official_origin(url, fixture).ok();
        let gate=transfer_gate(&tx,&archive,url,origin.as_deref())?;
        let conflicting = group.queued.iter().any(|i| {
            let ar = &rows[i].1;
            ar["public_read"] == true
                && ar["observation"]["url"]
                    .as_str()
                    .is_some_and(|old| old != url)
        });
        // Archived attempts and protection are not grants to repeat access.
        let eligible = kind!="refresh_only"
            && origin.is_some()
            && !group.queued.is_empty()
            && gate.is_none()
            && !conflicting
            && group.archived.iter().all(|i| group.queued.contains(i));
        let archived = if prior_round.is_some() {
            let old:Option<String>=tx.query_row("SELECT archive_ids FROM w1_groups WHERE day=?1 AND id=?2",
                params![day,id],|r|r.get(0)).optional()?;
            let mut ids:BTreeSet<String>=old.as_deref().map(serde_json::from_str).transpose()?.unwrap_or_default();
            ids.extend(group.archived.iter().cloned());
            ids
        }else{group.archived.clone()};
        tx.execute(
            "INSERT INTO w1_groups(day,id,url,origin,queued_ids,archive_ids,eligible,state)
            VALUES(?1,?2,?3,?4,?5,?6,?7,'legacy_owned') ON CONFLICT(day,id) DO UPDATE SET
                archive_ids=excluded.archive_ids,eligible=w1_groups.eligible AND excluded.eligible",
            params![
                day,
                id,
                url,
                origin,
                json!(group.queued).to_string(),
                json!(archived).to_string(),
                eligible
            ],
        )?;
        if let Some(gate)=gate {
            tx.execute(
                "INSERT INTO w1_archive_gates VALUES (?1,?2,?3) ON CONFLICT(day,url) DO UPDATE SET body=excluded.body
                 WHERE json_extract(w1_archive_gates.body,'$.reason')<>'protected_stop'",
                params![day,url,gate.to_string()],
            )?;
            if let Some(origin)=origin.filter(|_|gate["reason"]=="protected_stop" && gate["source_day"]==day) {
                tx.execute("INSERT OR IGNORE INTO w1_origin_holds VALUES (?1,?2,?3,?4)",
                    params![day,origin,gate["observed_at"].as_str().unwrap_or(""),gate.to_string()])?;
            }
        }
    }
    let refresh_groups=recent["public_reads"].as_array();
    let meta = json!({"queue_as_of":q["as_of_beijing"],"queue_kind":kind,"opening_confirmed":kind!="refresh_only","catchup":catchup,
        "opening_input_sha256":q["input_sha256"],"directory_owner_discovery":q["directory_owner_discovery"],
        "refresh_as_of":recent["as_of_beijing"],"refresh_url_groups":refresh_groups.map(Vec::len),
        "refresh_source_ids":refresh_groups.map(|g|g.iter().map(|x|x["source_ids"].as_array().map_or(0,Vec::len)).sum::<usize>()),
        "opening_members_reclassified_reuse":refresh_reuse,"archive_as_of":index["as_of_beijing"],
        "queue_source_ids":queued_by_source.len(),"queue_url_groups":queue_groups,
        "archive_registered_rows":archive_ids.len(),"archive_dispositions":outcome_counts,
        "archive_url_groups":archive_groups.len(),"archive_reported_urls":index["public_urls"],
        "archive_rows_with_confirmed_original":archive_raw,"union_url_groups":groups.len(),
        "queue_groups_not_in_archive":legacy_urls.iter().filter(|u|!archive_groups.contains(**u)).count()});
    tx.execute(
        "INSERT INTO w1_rounds VALUES (?1,?2,?3,?4) ON CONFLICT(day) DO UPDATE SET
           index_sha=excluded.index_sha,meta=excluded.meta",
        params![day, queue_sha, index_sha, meta.to_string()],
    )?;
    if let Some(guard)=repair {
        guard.verify(&tx,&root,day)?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn available(db: &Connection, day: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM w1_rounds WHERE day=?1)",
        [day],
        |r| r.get(0),
    )?)
}

fn view(db: &Connection, docs: &Path, day: &str) -> Result<Value> {
    let automatic=automatic_status(db,docs,day)?;
    let head = db
        .query_row(
            "SELECT queue_sha,index_sha,meta FROM w1_rounds WHERE day=?1",
            [day],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((q, i, m)) = head else {
        return Ok(json!({"date":day,"state":"not_imported",
            "execution_owner":if automatic["state"]=="not_authorized"{"legacy"}else{"pending_handoff"},
            "automatic":automatic}));
    };
    let root=docs.canonicalize()?;
    let mut live = None;
    let meta=parsed(m.as_bytes())?;
    let opening_current=meta["opening_confirmed"]==true
        && frozen_queue(db,&root,day,meta["queue_kind"]=="fixture").ok()
            .is_some_and(|(raw,_,kind)|kind!="refresh_only" && sha(&raw)==q);
    let mut groups = {
        let mut st=db.prepare("SELECT id,url,queued_ids,archive_ids,eligible,state,release,claimed_at,started_at,result,origin
              FROM w1_groups WHERE day=?1 ORDER BY url")?;
        let raw = st.query_map([day], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, bool>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, Option<String>>(10)?,
            ))
        })?;
        raw.map(|r|->Result<Value>{
            let (id,url,queued,archive,ok,state,release,claim,start,body,origin)=r?;
            let result=body.as_deref().map(|v|parsed(v.as_bytes())).transpose()?;
            // Settled groups cannot be claimed again. Display their recorded evidence;
            // only actionable groups need a fresh scan of the source archive.
            let gate = if state == "settled" {
                recorded_gate(db, day, &url, origin.as_deref())?.or_else(|| {
                    let prior = result.as_ref()?.get("prior_hold")?;
                    matches!(prior["reason"].as_str(), Some("protected_stop" | "already_observed" |
                        "unverified_archive" | "request_outcome_unknown")).then(|| prior.clone())
                })
            } else {
                if live.is_none() {
                    live = Some(Archive::current(db, &root, day)?);
                }
                transfer_gate(db, live.as_ref().unwrap(), &url, origin.as_deref())?
            };
            Ok(json!({"id":id,"url":url,"source_ids":parsed(queued.as_bytes())?,"archived_source_ids":parsed(archive.as_bytes())?,
                "eligible_for_release":ok && state=="legacy_owned" && opening_current && gate.is_none(),
                "archive_gate":gate,"state":state,"owner":if state=="legacy_owned"{"legacy"}else{"yangmao-ops"},
                "release":release.as_deref().map(|v|parsed(v.as_bytes())).transpose()?,"claimed_at":claim,
                "started_at":start,"result":result}))
        }).collect::<Result<Vec<_>>>()?
    };
    crate::w1_render::decorate_groups(db,day,&mut groups)?;
    let mut st = db.prepare("SELECT body FROM w1_sources WHERE day=?1 ORDER BY source")?;
    let rows = st.query_map([day], |r| r.get::<_, String>(0))?;
    let sources = rows
        .map(|r| -> Result<Value> { Ok(parsed(r?.as_bytes())?) })
        .collect::<Result<Vec<_>>>()?;
    let legacy_remaining = groups
        .iter()
        .filter_map(|g| {
            (g["state"] == "legacy_owned"
                && g["source_ids"].as_array().is_some_and(|v| !v.is_empty()))
            .then(|| g["url"].as_str())
            .flatten()
        })
        .collect::<Vec<_>>();
    let release_head: Option<String> = db
        .query_row("SELECT sha FROM w1_release_head WHERE day=?1", [day], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(
        json!({"date":day,"scope":"morning_official","queue_sha256":q,"archive_sha256":i,
        "summary":meta,"opening_reference_current":opening_current,"groups":groups,"sources":sources,"handoff_owner":"采集",
        "legacy_remaining_urls":legacy_remaining,"accepted_release_sha256":release_head,
        "automatic":automatic,"publication_ready":false}),
    )
}

fn release(db: &mut Connection, docs: &Path, day: &str, fixture: bool) -> Result<()> {
    let root = docs.canonicalize()?;
    let raw = file_under(
        &root,
        &round_path(&root, day, "w1-native-release.json"),
        512 * 1024,
    )?;
    let doc = parsed(&raw)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let checkpoint = sha(&raw);
    let accepted:Option<String>=tx.query_row("SELECT sha FROM w1_release_head WHERE day=?1",
        [day],|r|r.get(0)).optional()?;
    if accepted.as_deref()==Some(&checkpoint) { return Ok(()); }
    let whole=doc["scope"]=="whole_round";
    ensure!(!whole || doc["phase"]=="release","整班预留仅停旧端，不能代替冻结队列交接");
    ensure!(whole || doc["phase"].is_null(),"归属凭证阶段不明");
    let (queue,meta):(String,String) =
        tx.query_row("SELECT queue_sha,meta FROM w1_rounds WHERE day=?1", [day], |r| {
            Ok((r.get(0)?,r.get(1)?))
        })?;
    let (current,_,kind)=frozen_queue(&tx,&root,day,fixture)?;
    ensure!(parsed(meta.as_bytes())?["opening_confirmed"]==true && kind!="refresh_only",
        "缺可核的开班选源，刷新续作清单不能作为让出凭证");
    let current=sha(&current);
    let live=Archive::current(&tx,&root,day)?;
    let recorded = doc["released_at"]
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok());
    ensure!(
        doc["date"] == day
            && doc["workflow"] == "information-morning"
            && doc["lane"] == "W1"
            && doc["previous_owner"] == "legacy-w1"
            && doc["next_owner"] == "yangmao-ops"
            && doc["queue_sha256"] == queue
            && queue == current
            && doc["legacy_stopped_for_groups"] == true
            && doc["released_by"]
                .as_str()
                .is_some_and(|x| !x.trim().is_empty())
            && doc["role"] == "采集"
            && same_day(&doc["released_at"], day)
            && recorded.is_some_and(|at| at <= Utc::now()),
        "缺原采集本日让出、原队列或单一执行方凭证"
    );
    let wanted = doc["groups"].as_array().context("缺固定来源组")?;
    let parked=if whole {
        doc["parked_groups"].as_array().context("整班交接缺已有回执或受保护的留置组")?.as_slice()
    }else{
        ensure!(doc["parked_groups"].is_null(),"部分让出不能按整班处置来源");
        &[]
    };
    ensure!(!wanted.is_empty() || !parked.is_empty(),"缺本班来源组");
    let mut moved = BTreeSet::new();
    let remain = doc["legacy_remaining_urls"]
        .as_array()
        .context("缺原采集继续持有的网址集")?;
    let remaining = remain
        .iter()
        .map(|v| v.as_str().context("旧端网址无效"))
        .collect::<Result<BTreeSet<_>>>()?;
    ensure!(remaining.len() == remain.len(), "旧端网址重复");
    ensure!(!whole || remaining.is_empty(),"整班交接不能留旧端执行组");
    let stored = {
        let mut st = tx.prepare("SELECT url FROM w1_groups WHERE day=?1 AND queued_ids<>'[]'")?;
        let rows = st
            .query_map([day], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<BTreeSet<_>>>()?;
        rows
    };
    let already_released = {
        let mut st =
            tx.prepare("SELECT url FROM w1_groups WHERE day=?1 AND state<>'legacy_owned'")?;
        let rows = st
            .query_map([day], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<BTreeSet<_>>>()?;
        rows
    };
    ensure!(
        !already_released
            .iter()
            .any(|url| remaining.contains(url.as_str())),
        "原班保留清单不能拿回已让出的同日来源"
    );
    for group in wanted {
        let url = group["url"].as_str().context("缺组网址")?;
        ensure!(
            moved.insert(url) && !remaining.contains(url),
            "同网址不能由原班和新台同时持有"
        );
        let (state,allowed,members,orig,previous):(String,bool,String,Option<String>,Option<String>)=tx.query_row(
            "SELECT state,eligible,queued_ids,origin,release FROM w1_groups WHERE day=?1 AND url=?2",
            params![day,url],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let ids = group["source_ids"]
            .as_array()
            .context("缺整组来源 ID")?
            .iter()
            .map(|v| v.as_str().context("来源编号无效"))
            .collect::<Result<BTreeSet<_>>>()?;
        if let Some(gate)=transfer_gate(&tx,&live,url,orig.as_deref())? {
            anyhow::bail!("此来源不能让出：{}",gate["reason"].as_str().unwrap_or("原件待核"));
        }
        ensure!(
            allowed
                && json!(ids) == parsed(members.as_bytes())?
                && Some(ids.len()) == group["source_ids"].as_array().map(Vec::len),
            "交接必须是未请求、可让出的整组原登记来源"
        );
        let markers = group["markers"].as_array().context("缺官方页面辨认标记")?;
        ensure!(
            !markers.is_empty()
                && markers.len() <= 10
                && markers.iter().all(|v| v
                    .as_str()
                    .is_some_and(|m| !m.trim().is_empty() && m.len() <= 500)),
            "来源标记无效"
        );
        let proof = json!({"release_sha256":checkpoint,"previous_owner":doc["previous_owner"],"owner":doc["next_owner"],
            "released_by":doc["released_by"],"released_at":doc["released_at"],"legacy_excluded":true,"markers":markers});
        if state != "legacy_owned" {
            let prior = parsed(previous.as_deref().context("原来源缺冻结交接")?.as_bytes())?;
            ensure!(
                prior["markers"] == json!(markers),
                "原接手标记不同，不能换计划"
            );
            continue;
        }
        tx.execute("UPDATE w1_groups SET state='released',release=?3 WHERE day=?1 AND url=?2 AND state='legacy_owned'",
            params![day,url,proof.to_string()])?;
    }
    for group in parked {
        let url=group["url"].as_str().context("留置组缺网址")?;
        ensure!(moved.insert(url),"网址组重复登记或同时被释放和留置");
        let (id,members,origin,state,result):(String,String,Option<String>,String,Option<String>)=tx.query_row(
            "SELECT id,queued_ids,origin,state,result FROM w1_groups WHERE day=?1 AND url=?2",
            params![day,url],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let ids=group["source_ids"].as_array().context("留置组缺完整来源成员")?;
        let supplied=ids.iter().map(|v|v.as_str().context("来源编号无效")).collect::<Result<BTreeSet<_>>>()?;
        ensure!(supplied.len()==ids.len() && !ids.is_empty() && json!(supplied)==parsed(members.as_bytes())?,
            "留置必须对应冻结队列的整组来源");
        if state=="settled" && result.is_some() {continue;}
        ensure!(state=="legacy_owned","已领取或在途的来源不能作为未请求组留置");
        let reason=transfer_gate(&tx,&live,url,origin.as_deref())?
            .or_else(||origin.is_none().then(||json!({"reason":"unsupported_reader"})))
            .context("留置组没有可核停点、已有回执或读取器限制")?;
        finish_without_request(&tx,day,&id,&reason)?;
    }
    ensure!(
        stored.iter().map(String::as_str).collect::<BTreeSet<_>>()
            == if whole {moved.clone()}else{remaining
                .union(&moved)
                .copied()
                .chain(already_released.iter().map(String::as_str))
                .collect()},
        "旧班持有与让出必须完整分割本日原队列"
    );
    tx.execute(
        "INSERT OR IGNORE INTO w1_release_documents VALUES(?1,?2,?3,?4)",
        params![day, checkpoint, raw, now()],
    )?;
    tx.execute(
        "INSERT INTO w1_release_head VALUES(?1,?2) ON CONFLICT(day) DO UPDATE SET sha=excluded.sha",
        params![day, checkpoint],
    )?;
    tx.commit()?;
    Ok(())
}


fn repair_round(db:&mut Connection,docs:&Path,day:&str,fixture:bool,groups:&[String],actor:&str,reason:&str,allow_access_stop_retry:bool)->Result<Value> {
    ensure!(actor=="采集","只有原采集岗可以办理 W1 修复重读");
    ensure!((8..=240).contains(&reason.chars().count()),"W1 修复重读必须写明原因");
    ensure!(!groups.is_empty() && groups.len()<=200,"W1 修复重读组数无效");
    ensure!(groups.iter().collect::<BTreeSet<_>>().len()==groups.len(),"W1 修复重读组重复");
    let root=docs.canonicalize()?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (queue,opening):(String,bool)=tx.query_row(
        "SELECT queue_sha,json_extract(meta,'$.opening_confirmed') IS 1 FROM w1_rounds WHERE day=?1",
        [day],|r|Ok((r.get(0)?,r.get(1)?)))?;
    ensure!(opening && frozen_queue(&tx,&root,day,fixture).ok()
        .is_some_and(|(raw,_,kind)|kind!="refresh_only"&&sha(&raw)==queue),
        "W1 修复重读必须绑定仍冻结的开班队列");
    let (head,raw):(String,Vec<u8>)=tx.query_row(
        "SELECT h.sha,d.body FROM w1_release_head h JOIN w1_release_documents d
         ON d.day=h.day AND d.sha=h.sha WHERE h.day=?1",
        [day],|r|Ok((r.get(0)?,r.get(1)?)))?;
    ensure!(sha(&raw)==head && authority_matches(&tx,&root,day,&raw).unwrap_or(false),
        "W1 当前交接原件不可核，不能修复重读");
    let mut document=parsed(&raw)?;
    ensure!(document["phase"]=="automatic_receipt"&&document["date"]==day&&document["queue_sha256"]==queue,
        "W1 修复重读目前只支持自动整班交接");

    let mut selected_urls=BTreeSet::new();
    let mut repaired_groups=Vec::new();
    let mut repaired_rows=Vec::new();
    for group in groups {
        let row=tx.query_row(
            "SELECT url,state,release,result FROM w1_groups WHERE day=?1 AND id=?2",
            params![day,group],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
                r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?))).optional()?
            .context("W1 修复重读组不存在")?;
        let (url,state,release,result)=row;
        selected_urls.insert(url.clone());
        ensure!(state=="settled","W1 修复重读只接受已结账组");
        let result=result.as_deref().map(|v|parsed(v.as_bytes())).transpose()?.context("W1 已结账组缺回执")?;
        let outcome=result["outcome"].as_str().unwrap_or_default();
        let protected=outcome=="protected_stop"||result["prior_hold"]["reason"]=="protected_stop";
        if protected {
            ensure!(allow_access_stop_retry,"受保护停点必须显式确认后才可人工复核重试");
        } else {
            ensure!(matches!(outcome,"partial"|"not_read"),"W1 修复重读只接受 partial、not_read 或经确认的 protected_stop");
        }
        if !protected {
            ensure!(!matches!(result["reader_state"].as_str(),Some("denied"|"challenge")),
                "登录/拒绝/验证证据不能用修复重读绕过");
            ensure!(!matches!(result["http_status"].as_u64(),Some(401|403|407|429)),
                "拒绝或限流状态不能用修复重读绕过");
        }
        let proof=release.as_deref().map(|v|parsed(v.as_bytes())).transpose()?;
        let markers=proof.as_ref().map(|v|v["markers"].clone()).unwrap_or_else(||json!([]));
        let marker_evidence=proof.as_ref().map(|v|v["marker_evidence"].clone()).unwrap_or(Value::Null);
        let bootstrap=markers.as_array().is_none_or(|v|v.is_empty());
        let members=tx.query_row("SELECT queued_ids FROM w1_groups WHERE day=?1 AND id=?2",
            params![day,group],|r|r.get::<_,String>(0))?;
        let row=json!({"url":url,"source_ids":parsed(members.as_bytes())?,"markers":markers,
            "marker_evidence":marker_evidence,"marker_bootstrap":bootstrap,"protected_retry_confirmed":protected,
            "repair_reason":reason,"repair_of_result":result});
        repaired_groups.push((group.clone(),url.clone(),row["markers"].clone(),row["marker_evidence"].clone(),bootstrap,protected));
        repaired_rows.push(row);
    }

    let mut document_groups=document["groups"].as_array().cloned().unwrap_or_default()
        .into_iter().filter(|row|!selected_urls.contains(row["url"].as_str().unwrap_or_default())).collect::<Vec<_>>();
    document_groups.extend(repaired_rows);
    document["groups"]=json!(document_groups);
    let parked=document["parked_groups"].as_array().cloned().unwrap_or_default()
        .into_iter().filter(|row|!selected_urls.contains(row["url"].as_str().unwrap_or_default())).collect::<Vec<_>>();
    document["parked_groups"]=json!(parked);
    document["repair_of"]=json!(head);
    document["repair_actor"]=json!(actor);
    document["repair_reason"]=json!(reason);
    document["repaired_at"]=json!(now());
    let raw=serde_json::to_vec(&document)?;
    let digest=sha(&raw);
    let at=now();
    tx.execute("INSERT INTO w1_release_documents VALUES (?1,?2,?3,?4)",params![day,digest,raw,at])?;
    tx.execute("INSERT OR REPLACE INTO w1_release_head VALUES (?1,?2)",params![day,digest])?;
    for (group,_url,markers,marker_evidence,bootstrap,protected) in repaired_groups {
        let proof=json!({"release_sha256":digest,"previous_owner":"legacy-w1","owner":"yangmao-ops",
            "released_by":actor,"released_at":document["accepted_at"],"legacy_excluded":true,
            "markers":markers,"marker_evidence":marker_evidence,"marker_bootstrap":bootstrap,
            "repair_actor":actor,"repair_reason":reason,"protected_retry_confirmed":protected});
        let changed=tx.execute("UPDATE w1_groups SET state='claimed',release=?3,claimed_at=?4,started_at=NULL,result=NULL
            WHERE day=?1 AND id=?2 AND state='settled'",params![day,group,proof.to_string(),at])?;
        ensure!(changed==1,"W1 修复重读组在落账期间变化");
    }
    tx.commit()?;
    Ok(json!({"state":"repair_queued","groups":groups.len(),"release_sha256":digest}))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    ImportArchive,
    OpenRound,
    CatchUp,
    AcceptRelease,
    Claim { group: String, actor: String },
    Repair { groups: Vec<String>, actor: String, reason: String, allow_access_stop_retry: Option<bool> },
    Render { groups: Vec<String>, actor: String, reason: String },
}
pub async fn read(
    State(app): State<Arc<App>>,
    Route(day): Route<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let mut body=view(&*(connection(&app.db)?), &app.docs, &day)?;
    body["automatic"]["engine_enabled"]=json!(app.w1==Execution::Native);
    Ok(Json(body))
}
pub async fn apply(
    State(app): State<Arc<App>>,
    Route(day): Route<String>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let mut db = connection(&app.db)?;
    if matches!(action, Action::ImportArchive|Action::OpenRound) {
        if crate::daily_database(&app.db) && app.w1 != Execution::Native {
            return Err(conflict("先在独立库归档验证；正式库未交接 W1"));
        }
        let open=matches!(action,Action::OpenRound);
        if open && (app.w1!=Execution::Native || beijing_day(&now()).as_deref()!=Some(&day)) {
            return Err(conflict("开班只由获准的当天 W1 正式入口办理"));
        }
        import(&mut db, &app.docs, &day, app.w1,open,None,false).map_err(|e| conflict(&format!("{e:#}")))?;
    } else {
        if app.w1 == Execution::Disabled
            || app.w1 == Execution::Native && beijing_day(&now()).as_deref() != Some(&day)
                && !matches!(action,Action::Render{..})
        {
            return Err(conflict("W1 来源执行未获本日接班许可"));
        }
        match action {
            Action::CatchUp => {
                manual_catchup(&app,&day).map_err(|e| conflict(&format!("{e:#}")))?
            }
            Action::AcceptRelease => {
                release(&mut db, &app.docs, &day, app.w1 == Execution::Fixture).map_err(|e| conflict(&format!("{e:#}")))?
            }
            Action::Repair { groups, actor, reason, allow_access_stop_retry } => {
                repair_round(&mut db,&app.docs,&day,app.w1==Execution::Fixture,&groups,&actor,&reason,allow_access_stop_retry==Some(true))
                    .map_err(|e| conflict(&format!("{e:#}")))?;
            }
            Action::Render { groups, actor, reason } => {
                crate::w1_render::enqueue_groups(&mut db,&day,&groups,&actor,&reason)
                    .map_err(|e| conflict(&format!("{e:#}")))?;
            }
            Action::Claim { group, actor } => {
                if actor != "采集" {
                    return Err(conflict("由原采集岗领取 W1 来源组"));
                }
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(sql)?;
                let group_row = tx
                    .query_row(
                        "SELECT state,url,origin,eligible FROM w1_groups WHERE day=?1 AND id=?2",
                        params![day, group],
                        |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,bool>(3)?)),
                    )
                    .optional()
                    .map_err(sql)?;
                if let Some((state,url,origin,eligible))=&group_row {
                    if matches!(state.as_str(),"legacy_owned"|"released"|"claimed") {
                        let root=app.docs.canonicalize().map_err(anyhow::Error::from)?;
                        let live=Archive::current(&tx,&root,&day)?;
                        if let Some(gate)=transfer_gate(&tx,&live,url,origin.as_deref())? {
                            return Err(conflict(&format!("此来源不能领取：{}",gate["reason"].as_str().unwrap_or("原件待核"))));
                        }
                        let (opening,digest):(bool,String)=tx.query_row(
                            "SELECT json_extract(meta,'$.opening_confirmed') IS 1,queue_sha FROM w1_rounds WHERE day=?1",
                            [&day],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
                        if !eligible || !opening || !frozen_queue(&tx,&root,&day,app.w1==Execution::Fixture).ok()
                            .is_some_and(|(raw,_,kind)|kind!="refresh_only" && sha(&raw)==digest) {
                            return Err(conflict("来源没有可让出的已核开班选源"));
                        }
                    }
                }
                match group_row.as_ref().map(|r|r.0.as_str()) {
                    Some("released") => {
                        tx.execute("UPDATE w1_groups SET state='claimed',claimed_at=?3 WHERE day=?1 AND id=?2 AND state='released'",
                            params![day,group,now()]).map_err(sql)?;
                    }
                    Some("claimed" | "in_flight" | "settled") => {}
                    _ => return Err(conflict("原班尚未让出这个来源组")),
                }
                tx.commit().map_err(sql)?;
            }
            Action::ImportArchive|Action::OpenRound => unreachable!(),
        }
    }
    drop(db);
    let reader = crate::connection_read(&app.db)?;
    let mut body=view(&reader, &app.docs, &day)?;
    body["automatic"]["engine_enabled"]=json!(app.w1==Execution::Native);
    Ok(Json(body))
}

pub(crate) fn finish(db: &Connection, day: &str, id: &str, result: &Value) -> Result<()> {
    db.execute(
        "UPDATE w1_groups SET state='settled',result=?3 WHERE day=?1 AND id=?2",
        params![day, id, result.to_string()],
    )?;
    if let Some(receipt)=auto_row(db,day)? {crate::task_admin::sync_w1_run(db,day,&receipt)?;}
    Ok(())
}

fn confirmed_protected_retry_hold(proof:&Value,hold:Option<Value>)->Option<Value> {
    if proof["protected_retry_confirmed"]==true && hold.as_ref().is_some_and(|v|v["reason"]=="protected_stop") {
        None
    } else { hold }
}

fn finish_without_request(db: &Connection, day: &str, id: &str, hold: &Value) -> Result<()> {
    let outcome=if hold["reason"]=="protected_stop" {"protected_stop"}
        else if hold["directory_snapshot"]["status"]=="partial"||hold["original_outcome"]=="partial" {"partial"}
        else if hold["directory_snapshot"]["status"]=="body_available" {"reused_snapshot"}
        else if hold["original_outcome"]=="read" && hold["usable_body"]==true {"already_read"}
        else {"not_read"};
    finish(db,day,id,&json!({"outcome":outcome,"request_sent":false,
        "prior_hold":hold,"recipient":"采集","observed_at":now()}))
}

fn prior_read_index(archive:&Archive<'_>)->Result<BTreeMap<String,Vec<(String,Value)>>> {
    let mut result=BTreeMap::<String,Vec<(String,Value)>>::new();
    for day in &archive.prior {
        let Some(raw)=raw_index(archive.root,day)? else{continue;};
        let index=parsed(&raw)?;
        if !same_day(&index["as_of_beijing"],day){continue;}
        for row in index["by_source"].as_array().into_iter().flatten() {
            let obs=&row["observation"];
            let Some(url)=obs["url"].as_str() else{continue;};
            if obs["outcome"]=="read" && obs["file"].is_string() {
                let items=result.entry(url.into()).or_default();
                if !items.iter().any(|(_,prior)|prior["file"]==obs["file"]){
                    items.push((day.clone(),obs.clone()));
                }
            }
        }
    }
    Ok(result)
}

fn archived_marker(archive:&Archive<'_>,prior:&BTreeMap<String,Vec<(String,Value)>>,url:&str)->Result<Option<Value>> {
    fn marker(raw:&[u8],receipt:&str)->Result<Option<Value>> {
        let v=parsed(raw)?;
        let title=v["title"].as_str().unwrap_or_default().trim();
        let body=v["body"].as_str().unwrap_or_default();
        let title_chars=title.chars().count();
        Ok((v["outcome"]=="read" && v["http_status"]==200 && v["truncated"]!=true &&
            (12..=180).contains(&title_chars) && body.len()>=80 && body.contains(title))
            .then(||json!({"markers":[title],"receipt":receipt,"sha256":sha(raw),"observed_at":v["observed_at"]})))
    }
    for (day,obs) in prior.get(url).into_iter().flatten() {
        if let Some(raw)=original(archive.root,day,url,obs)?{
            if let Some(v)=marker(&raw,obs["file"].as_str().unwrap_or_default())?{return Ok(Some(v));}
        }
    }
    for day in &archive.prior {
        if let Some((raw,receipt))=archive.direct(day,url)? {
            if let Some(v)=marker(&raw,&receipt)?{return Ok(Some(v));}
        }
    }
    Ok(None)
}

fn accept_automatic(path:&Path,docs:&Path,day:&str,catchup:bool)->Result<()> {
    let root=docs.canonicalize()?;
    let reader=crate::connection_read(path)?;
    let prior_auto=auto_row(&reader,day)?;
    if catchup {
        ensure!(beijing_day(&now()).as_deref()==Some(day)
            && Utc::now()>=scheduled(day)?+chrono::Duration::minutes(15),
            "W1 补跑只允许办理当天已错过的班次");
        ensure!(prior_auto.as_ref().is_some_and(|row|row["state"]=="missed_opening"),
            "只有已记录错过的 W1 班次可以补跑");
    } else if prior_auto.is_some(){return Ok(());}
    let Some((grant_sha,grant))=automatic_authority(&reader,&root,day)? else{
        return Err(anyhow::anyhow!("缺本班原独占 W1 班前授权"));
    };
    let accepted:bool=reader.query_row("SELECT EXISTS(SELECT 1 FROM w1_release_head WHERE day=?1)",[day],|r|r.get(0))?;
    ensure!(!accepted,"本日已有另一份 W1 交接，不能自动替换");
    let (raw,_,kind)=frozen_queue(&reader,&root,day,false)?;
    let queue=sha(&raw);
    let (saved,opening):(String,bool)=reader.query_row(
        "SELECT queue_sha,json_extract(meta,'$.opening_confirmed') IS 1 FROM w1_rounds WHERE day=?1",
        [day],|r|Ok((r.get(0)?,r.get(1)?)))?;
    ensure!(opening&&kind!="refresh_only"&&saved==queue,"W1 自动接收必须绑定本班实际冻结队列");
    let live=Archive::current(&reader,&root,day)?;
    let prior=prior_read_index(&live)?;
    let groups={
        let mut q=reader.prepare("SELECT id,url,queued_ids,origin,eligible,state FROM w1_groups
            WHERE day=?1 AND queued_ids<>'[]' ORDER BY url")?;
        let rows=q.query_map([day],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,Option<String>>(3)?,r.get::<_,bool>(4)?,r.get::<_,String>(5)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    ensure!(!groups.is_empty(),"冻结队列没有可核来源组");
    let mut ready=vec![];
    let mut parked=vec![];
    for (id,url,members,origin,eligible,state) in groups {
        ensure!(state=="legacy_owned","已有来源组运行记录，不能再自动领取");
        let ids=parsed(members.as_bytes())?;
        let displaced=transfer_gate(&reader,&live,&url,origin.as_deref())?.or_else(||
            (!eligible||origin.is_none()).then(||json!({"reason":"not_eligible_for_this_reader"})));
        let proof=if displaced.is_none(){archived_marker(&live,&prior,&url)?}else{None};
        if let Some(evidence)=proof {
            ready.push((id,json!({"url":url,"source_ids":ids,"markers":evidence["markers"],"marker_evidence":evidence})));
        } else if displaced.is_none() {
            // First-party URLs in the frozen queue are themselves the collection
            // authority. When no earlier title marker exists yet (a newly added or
            // newly restored catalog page), make one transparent bootstrap read.
            // The reader still requires a substantive non-error HTML page and
            // records reader_state=captured_bootstrap rather than pretending that
            // historical identity evidence existed.
            ready.push((id,json!({"url":url,"source_ids":ids,"markers":[],"marker_bootstrap":true})));
        } else {
            let why=displaced.unwrap_or_else(||json!({"reason":"missing_verified_page_markers"}));
            parked.push((id,json!({"url":url,"source_ids":ids,"disposition":why})));
        }
    }
    // Historical indexes and page bodies can take seconds to inspect. Recheck
    // ownership and the frozen queue on the writer after that work has finished.
    drop(reader);
    let mut db=connection(path)?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let tx_prior=auto_row(&tx,day)?;
    if catchup {
        ensure!(tx_prior.as_ref().is_some_and(|row|row["state"]=="missed_opening"),
            "W1 补跑资格在接收期间变化，未领取");
    } else if tx_prior.is_some(){return Ok(());}
    let unchanged:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM w1_rounds WHERE day=?1 AND queue_sha=?2
            AND json_extract(meta,'$.opening_confirmed') IS 1)
         AND NOT EXISTS(SELECT 1 FROM w1_release_head WHERE day=?1)
         AND NOT EXISTS(SELECT 1 FROM w1_groups WHERE day=?1 AND queued_ids<>'[]' AND state<>'legacy_owned')",
        params![day,queue],|r|r.get(0))?;
    ensure!(unchanged && sha(&frozen_queue(&tx,&root,day,false)?.0)==queue,
        "W1 队列或交接在接收期间变化，未领取");
    ensure!(automatic_authority(&tx,&root,day)?.is_some_and(|(sha,_)|sha==grant_sha),
        "W1 班前授权在接收期间变化，未领取");
    let at=now();
    let doc=json!({"date":day,"scope":"whole_round","phase":"automatic_receipt","dispatch":"automatic",
        "reservation_sha256":grant_sha,"queue_sha256":queue,"legacy_remaining_urls":[],
        "authority_kind":grant["authority_kind"],"config_version":grant["config_version"],
        "accepted_at":at,"groups":ready.iter().map(|(_,v)|v).collect::<Vec<_>>(),
        "parked_groups":parked.iter().map(|(_,v)|v).collect::<Vec<_>>()});
    let raw=serde_json::to_vec(&doc)?;
    let digest=sha(&raw);
    tx.execute("INSERT INTO w1_release_documents VALUES (?1,?2,?3,?4)",params![day,digest,raw,at])?;
    tx.execute("INSERT INTO w1_release_head VALUES (?1,?2)",params![day,digest])?;
    for (id,row) in &ready {
        let proof=json!({"release_sha256":digest,"previous_owner":"legacy-w1","owner":"yangmao-ops",
            "released_by":grant["released_by"],"released_at":grant["released_at"],"legacy_excluded":true,
            "markers":row["markers"],"marker_evidence":row["marker_evidence"],"marker_bootstrap":row["marker_bootstrap"]});
        let changed=tx.execute("UPDATE w1_groups SET state='claimed',release=?3,claimed_at=?4
            WHERE day=?1 AND id=?2 AND state='legacy_owned' AND eligible=1",
            params![day,id,proof.to_string(),at])?;
        ensure!(changed==1,"W1 领取资格已变，未领取");
    }
    for (id,row) in &parked {finish_without_request(&tx,day,id,&row["disposition"])?;}
    let initially_missed=tx_prior.as_ref().is_some_and(|row|row["state"]=="missed_opening");
    let missed_recorded_at=tx_prior.as_ref().and_then(|row|row["recorded_at"].as_str());
    let receipt=json!({"state":"accepted","day":day,"planned_at":scheduled(day)?.to_rfc3339(),
        "signed_at":grant["released_at"],"owner":grant["released_by"],"accepted_at":at,
        "reservation_sha256":grant_sha,"release_sha256":digest,"queue_sha256":queue,"claimed_groups":ready.len(),
        "authority_kind":grant["authority_kind"],"config_version":grant["config_version"],
        "parked_groups":parked.len(),"coverage_confirmed":false,"catchup":catchup,
        "initially_missed_opening":initially_missed,"missed_recorded_at":missed_recorded_at,
        "receipt":format!("/api/days/{day}/morning-w1")});
    if initially_missed {
        let changed=tx.execute("UPDATE w1_automatic_runs SET reservation_sha=?2,state='accepted',body=?3 WHERE day=?1 AND state='missed_opening'",
            params![day,grant_sha,receipt.to_string()])?;
        ensure!(changed==1,"W1 补跑落账时原错过记录已变化");
    } else {
        tx.execute("INSERT INTO w1_automatic_runs VALUES (?1,?2,'accepted',?3)",params![day,grant_sha,receipt.to_string()])?;
    }
    crate::task_admin::sync_w1_run(&tx,day,&receipt)?;
    tx.commit()?;
    Ok(())
}

fn authority_matches(db:&Connection,root:&Path,day:&str,raw:&[u8])->Result<bool> {
    let doc=parsed(raw)?;
    if doc["phase"]=="automatic_receipt"{
        Ok(automatic_authority(db,root,day)?.is_some_and(|(sha,_)|doc["reservation_sha256"]==sha))
    }else{
        Ok(file_under(root,&round_path(root,day,"w1-native-release.json"),512*1024)
            .is_ok_and(|current|current==raw))
    }
}

#[cfg(test)]
mod clock_tests {
    use super::*;

    #[test]
    fn idle_w1_never_queues_behind_a_writer_and_recovers_interrupted_work() {
        let mut app = crate::finish_entry_tests::test_app();
        let config = Arc::get_mut(&mut app).unwrap();
        config.w1 = Execution::Fixture;
        config.db.set_file_name("w1-clock.sqlite3");
        let db = connection(&app.db).unwrap();
        db.execute_batch("WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<4155
        ) INSERT INTO w1_groups(day,id,url,queued_ids,archive_ids,eligible,state,started_at)
          SELECT '2026-12-24',n,'local:'||n,'[]','[]',0,'settled','2026-01-01T00:00:00Z' FROM history;").unwrap();
        drop(db);

        let (release, wait) = std::sync::mpsc::channel();
        let (ready, started) = std::sync::mpsc::channel();
        let path = app.db.clone();
        let writer = thread::spawn(move || {
            let _role = crate::pool::enter_http_write_role("business-write");
            let _conn = connection(&path).unwrap();
            ready.send(()).unwrap();
            wait.recv_timeout(std::time::Duration::from_secs(2)).is_ok()
        });
        started.recv().unwrap();
        let start = std::time::Instant::now();
        crate::morning_schedule::with_clock_role("morning-w1", || tick(&app)).unwrap();
        eprintln!("idle clock with write connection occupied: {:?}", start.elapsed());
        let _ = release.send(());
        assert!(writer.join().unwrap(), "empty polls must not wait for the writer");

        let db = connection(&app.db).unwrap();
        db.execute("UPDATE w1_groups SET state='in_flight',origin='local' WHERE id='1'", []).unwrap();
        crate::morning_schedule::with_clock_role("morning-w1", || tick(&app)).unwrap();
        let state: (String, String) = db.query_row(
            "SELECT state,json_extract(result,'$.outcome') FROM w1_groups WHERE id='1'",
            [], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(state, ("settled".into(), "interrupted".into()));
    }

    fn opening_app(name:&str)->Arc<App> {
        let mut app=crate::finish_entry_tests::test_app();
        let config=Arc::get_mut(&mut app).unwrap();
        config.w1=Execution::Native;
        config.db.set_file_name(format!("{name}-{}.sqlite3",std::process::id()));
        crate::morning_schedule::with_clock_role("morning-w1-test",||{
            connection(&app.db).unwrap();
        });
        app
    }

    fn mark_accepted(app:&Arc<App>,day:&str) {
        let _role=crate::pool::enter_http_write_role("w1-opening-test");
        let db=connection(&app.db).unwrap();
        let body=json!({"state":"accepted","day":day,"accepted_at":now()});
        db.execute("INSERT OR REPLACE INTO w1_automatic_runs VALUES(?1,'test-authority','accepted',?2)",
            params![day,body.to_string()]).unwrap();
    }

    fn opening_at(time:&str)->DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(&format!("2026-12-27T{time}:00+08:00")).unwrap()
    }

    #[test]
    fn normal_opening_and_late_service_start_are_recorded_once() {
        assert!(opening_window(opening_at("07:30")));
        assert!(opening_window(opening_at("07:38")));
        assert!(!opening_window(opening_at("07:45")));
        let app=opening_app("w1-opening-normal");
        let day="2026-12-27";
        crate::morning_schedule::with_clock_role("morning-w1-test",||{
            execute_opening_attempt_with(&app,day,"automatic",false,|app,day,_|{
                mark_accepted(app,day);
                Ok(())
            }).unwrap();
        });
        let db=connection(&app.db).unwrap();
        let rows=opening_attempts(&db,day).unwrap();
        assert_eq!(rows.len(),1);
        assert_eq!(rows[0]["outcome"],"success");
        assert_eq!(rows[0]["kind"],"automatic");
        let stored:(String,String)=db.query_row("SELECT state,json_extract(body,'$.day') FROM w1_automatic_runs WHERE day=?1",
            [day],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(stored,("accepted".into(),day.into()));
    }

    #[test]
    fn automatic_retry_is_persistent_bounded_and_intervalled() {
        let app=opening_app("w1-opening-retry");
        let day="2026-12-27";
        crate::morning_schedule::with_clock_role("morning-w1-test",||{
            execute_opening_attempt_with(&app,day,"automatic",false,|_,_,_|Err(anyhow::anyhow!("样例 transient failure"))).unwrap_err();
        });
        let cn=Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
        {
            let db=connection(&app.db).unwrap();
            assert!(!opening_retry_due(&db,day,cn+chrono::Duration::seconds(30)).unwrap());
            assert!(opening_retry_due(&db,day,cn+chrono::Duration::seconds(OPENING_RETRY_SECONDS+1)).unwrap());
        }
        // “重启”后从同一个 SQLite 文件重新读：失败次数和最近错误仍然可见。
        let raw=rusqlite::Connection::open(&app.db).unwrap();
        let rows=opening_attempts(&raw,day).unwrap();
        assert_eq!(rows.len(),1);
        assert_eq!(rows[0]["outcome"],"failed");
        assert!(rows[0]["reason"].as_str().unwrap().contains("transient failure"));
        drop(raw);
        for _ in 1..MAX_OPENING_ATTEMPTS {
            crate::morning_schedule::with_clock_role("morning-w1-test",||{
                execute_opening_attempt_with(&app,day,"automatic",false,|_,_,_|Err(anyhow::anyhow!("still failing"))).unwrap_err();
            });
        }
        let db=connection(&app.db).unwrap();
        assert_eq!(opening_attempts(&db,day).unwrap().len(),MAX_OPENING_ATTEMPTS as usize);
        assert!(!opening_retry_due(&db,day,cn+chrono::Duration::hours(1)).unwrap());
    }

    #[test]
    fn restart_marks_unfinished_opening_attempt_without_duplicating_it() {
        let app=opening_app("w1-opening-restart");
        let day="2026-12-27";
        crate::morning_schedule::with_clock_role("morning-w1-test",||{
            let mut db=connection(&app.db).unwrap();
            assert_eq!(begin_opening_attempt(&mut db,day,"automatic").unwrap(),1);
        });
        // 不 finish 第一条，模拟进程在窗口内退出；下一次开班先把它结账为 interrupted。
        crate::morning_schedule::with_clock_role("morning-w1-test",||{
            let mut db=connection(&app.db).unwrap();
            assert_eq!(begin_opening_attempt(&mut db,day,"automatic").unwrap(),2);
        });
        let db=connection(&app.db).unwrap();
        let rows=opening_attempts(&db,day).unwrap();
        assert_eq!(rows.len(),2);
        assert_eq!(rows[0]["outcome"],"interrupted");
        assert_eq!(rows[1]["outcome"],"running");
    }

    #[test]
    fn manual_catchup_is_idempotent_and_concurrent_duplicates_do_not_queue_twice() {
        let app=opening_app("w1-opening-catchup");
        let day="2026-12-27";
        let at=DateTime::parse_from_rfc3339("2026-12-27T08:00:00+08:00").unwrap().with_timezone(&Utc);
        {
            let _role=crate::pool::enter_http_write_role("w1-opening-test");
            let db=connection(&app.db).unwrap();
            let missed=json!({"state":"missed_opening","day":day,"recorded_at":now(),"reason":"测试错过"});
            db.execute("INSERT INTO w1_automatic_runs VALUES(?1,'test-authority','missed_opening',?2)",
                params![day,missed.to_string()]).unwrap();
        }
        manual_catchup_with(&app,day,at,|app,day,_|{
            mark_accepted(app,day);
            Ok(())
        }).unwrap();
        // 顺序重复请求看到已接收回执后直接返回，不再产生第二次补跑尝试。
        manual_catchup_with(&app,day,at,|_,_,_|panic!("accepted day must not be executed again")).unwrap();
        {
            let db=connection(&app.db).unwrap();
            assert_eq!(opening_attempts(&db,day).unwrap().len(),1);
        }

        let app2=opening_app("w1-opening-catchup-race");
        {
            let _role=crate::pool::enter_http_write_role("w1-opening-test");
            let db=connection(&app2.db).unwrap();
            let missed=json!({"state":"missed_opening","day":day,"recorded_at":now(),"reason":"测试错过"});
            db.execute("INSERT INTO w1_automatic_runs VALUES(?1,'test-authority','missed_opening',?2)",
                params![day,missed.to_string()]).unwrap();
        }
        let (started,wait)=std::sync::mpsc::channel();
        let first_app=app2.clone();
        let first=thread::spawn(move||{
            manual_catchup_with(&first_app,day,at,move|app,day,_|{
                started.send(()).unwrap();
                thread::sleep(std::time::Duration::from_millis(150));
                mark_accepted(app,day);
                Ok(())
            })
        });
        wait.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let duplicate=manual_catchup_with(&app2,day,at,|_,_,_|panic!("concurrent duplicate must not execute"));
        assert!(duplicate.unwrap_err().to_string().contains("重复补跑请求未入队"));
        first.join().unwrap().unwrap();
        let db=connection(&app2.db).unwrap();
        let rows=opening_attempts(&db,day).unwrap();
        assert_eq!(rows.len(),1);
        assert_eq!(rows[0]["kind"],"manual_catchup");
        assert_eq!(rows[0]["outcome"],"success");
    }

    #[test]
    fn confirmed_protected_retry_clears_only_that_hold() {
        let hold=json!({"reason":"protected_stop"});
        let confirmed=json!({"protected_retry_confirmed":true});
        assert!(confirmed_protected_retry_hold(&confirmed,Some(hold.clone())).is_none());
        let unconfirmed=json!({"protected_retry_confirmed":false});
        assert_eq!(confirmed_protected_retry_hold(&unconfirmed,Some(hold.clone())),Some(hold.clone()));
        let other=json!({"reason":"authority_changed"});
        assert_eq!(confirmed_protected_retry_hold(&confirmed,Some(other.clone())),Some(other));
    }
}

fn opening_retry_due(db:&Connection,day:&str,at:DateTime<FixedOffset>)->Result<bool> {
    let attempts=opening_attempts(db,day)?;
    if attempts.len() as i64>=MAX_OPENING_ATTEMPTS {return Ok(false);}
    let Some(last)=attempts.last() else {return Ok(true);};
    match last["outcome"].as_str() {
        Some("running") => Ok(true),
        Some("success") => Ok(false),
        Some("failed" | "interrupted") => {
            let finished=last["finished_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok());
            Ok(finished.is_none_or(|done|at.signed_duration_since(done).num_seconds()>=OPENING_RETRY_SECONDS))
        }
        _ => Ok(false),
    }
}

fn execute_opening_attempt_with<F>(app:&Arc<App>,day:&str,kind:&str,catchup:bool,perform:F)->Result<()>
where F: FnOnce(&Arc<App>,&str,bool)->Result<()> {
    let attempt={
        let mut db=connection(&app.db)?;
        begin_opening_attempt(&mut db,day,kind)?
    };
    let result=perform(app,day,catchup);
    let outcome=if result.is_ok(){"success"}else{"failed"};
    let reason=result.as_ref().err().map(|e|format!("{e:#}"));
    let finish_result=(||{
        let db=connection(&app.db)?;
        finish_opening_attempt(&db,day,attempt,outcome,reason.as_deref())
    })();
    if let Err(error)=finish_result {
        eprintln!("W1 开班尝试结果未落账：{error:#}");
    }
    result
}

fn perform_opening(app:&Arc<App>,day:&str,catchup:bool)->Result<()> {
    let reader=crate::connection_read(&app.db)?;
    let needs_import=!available(&reader,day)?;
    drop(reader);
    if needs_import {
        let mut db=connection(&app.db)?;
        import(&mut db,&app.docs,day,app.w1,true,None,catchup)?;
    }
    accept_automatic(&app.db,&app.docs,day,catchup)?;
    let reader=crate::connection_read(&app.db)?;
    ensure!(auto_row(&reader,day)?.is_some_and(|row|row["state"]=="accepted"),"W1 开班接收未落账");
    Ok(())
}

fn execute_opening_attempt(app:&Arc<App>,day:&str,kind:&str,catchup:bool)->Result<()> {
    execute_opening_attempt_with(app,day,kind,catchup,perform_opening)
}

fn manual_catchup_with<F>(app:&Arc<App>,day:&str,at:DateTime<Utc>,perform:F)->Result<()>
where F: FnOnce(&Arc<App>,&str,bool)->Result<()> {
    ensure!(app.w1==Execution::Native,"W1 正式执行器未启用，不能补跑");
    let reader=crate::connection_read(&app.db)?;
    let recorded=auto_row(&reader,day)?;
    if recorded.as_ref().is_some_and(|row|row["state"]=="accepted") {return Ok(());}
    ensure!(recorded.as_ref().is_some_and(|row|row["state"]=="missed_opening")
        && catchup_available_at(&reader,day,recorded.as_ref(),at)?,
        "只有当天已错过开班窗口的 W1 班次可以补跑");
    drop(reader);
    if !app.w1_busy.compare_exchange(false,true,Ordering::AcqRel,Ordering::Acquire).is_ok() {
        return Err(anyhow::anyhow!("W1 正在执行，重复补跑请求未入队"));
    }
    let result=execute_opening_attempt_with(app,day,"manual_catchup",true,perform);
    app.w1_busy.store(false,Ordering::Release);
    result
}

fn manual_catchup(app:&Arc<App>,day:&str)->Result<()> {
    manual_catchup_with(app,day,Utc::now(),perform_opening)
}

pub(crate) fn tick(app: &Arc<App>) -> Result<()> {
    if app.w1 == Execution::Disabled || app.w1_busy.load(Ordering::Acquire) {
        return Ok(());
    }
    let cn = Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
    let day = cn.format("%Y-%m-%d").to_string();
    let due = cn.time() >= chrono::NaiveTime::from_hms_opt(7, 30, 0).unwrap();
    // An empty poll must never reserve the single writer. This is only a hint:
    // the transaction below still checks the current state and dispatch interval.
    let reader = crate::connection_read(&app.db)?;
    let plan = app.w1 == Execution::Native && opening_window(cn) && auto_row(&reader, &day)?.is_none()
        && opening_retry_due(&reader,&day,cn)?
        && (authority_path(&app.docs, &day).try_exists()? || automatic_authority(&reader, &app.docs.canonicalize()?, &day)?.is_some());
    let (recover, pending): (bool, bool) = reader.query_row(
        "SELECT EXISTS(SELECT 1 FROM w1_groups WHERE state='in_flight'),
            EXISTS(SELECT 1 FROM w1_groups WHERE state='claimed' AND (?1 OR day=?2))",
        params![app.w1 == Execution::Fixture, day], |r| Ok((r.get(0)?, r.get(1)?)))?;
    if !recover && !pending && !plan {
        return Ok(());
    }
    drop(reader);
    if plan {
        if let Err(e)=execute_opening_attempt(app,&day,"automatic",false) {
            eprintln!("W1 开班失败，将按持久化次数有界重试：{e:#}");
        }
    }
    if recover {
        let mut db = connection(&app.db)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let interrupted = {
            let mut stmt = tx.prepare("SELECT day,id,origin FROM w1_groups WHERE state='in_flight'")?;
            let pending = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            pending
        };
        for (stopped_day, id, origin) in interrupted {
            let result = json!({"outcome":"interrupted","reason":"原进程未确认结果，只留待核，不重发",
                "request_sent":null,"observed_at":now(),"recipient":"采集"});
            tx.execute(
                "INSERT OR IGNORE INTO w1_origin_holds VALUES (?1,?2,?3,?4)",
                params![stopped_day, origin, now(), result.to_string()],
            )?;
            finish(&tx, &stopped_day, &id, &result)?;
        }
        tx.commit()?;
    }
    if app.w1 == Execution::Native && !due {
        return Ok(());
    }
    let delay = if app.w1 == Execution::Fixture {
        200
    } else {
        8000
    };
    let reader = crate::connection_read(&app.db)?;
    let last: Option<String> = reader.query_row(
        "SELECT max(started_at) FROM w1_groups WHERE started_at IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    if last
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|s| Utc::now().signed_duration_since(s).num_milliseconds() < delay)
    {
        return Ok(());
    }
    let selected = reader
        .query_row(
            "SELECT day,id,url,origin,queued_ids,release FROM w1_groups
        WHERE state='claimed' AND (?1=1 OR day=?2) ORDER BY claimed_at,id LIMIT 1",
            params![app.w1 == Execution::Fixture, day],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((day, id, url, origin, members, release)) = selected else {
        return Ok(());
    };
    let docs = app.docs.canonicalize()?;
    let live=Archive::current(&reader,&docs,&day)?;
    let hold=transfer_gate(&reader,&live,&url,Some(&origin))?;
    let proof = parsed(release.as_bytes())?;
    let hold=confirmed_protected_retry_hold(&proof,hold);
    drop(reader);
    let mut db=connection(&app.db)?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let still_claimed:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM w1_groups WHERE day=?1 AND id=?2 AND state='claimed' AND release=?3)
           AND (SELECT max(started_at) FROM w1_groups WHERE started_at IS NOT NULL) IS ?4",
        params![day,id,release,last], |r|r.get(0))?;
    if !still_claimed { return Ok(()); }
    if let Some(hold) = hold {
        finish_without_request(&tx,&day,&id,&hold)?;
        tx.commit()?;
        return Ok(());
    }
    let source_queue = frozen_queue(&tx,&docs,&day,app.w1==Execution::Fixture).ok()
        .filter(|(_,_,kind)|*kind!="refresh_only").map(|(raw,_,_)|sha(&raw));
    let (frozen_queue,opening):(String,bool) = tx.query_row(
        "SELECT queue_sha,json_extract(meta,'$.opening_confirmed') IS 1 FROM w1_rounds WHERE day=?1",
        [&day],
        |r| Ok((r.get(0)?,r.get(1)?)),
    )?;
    // An incremental handoff moves the head but does not replace an earlier
    // group's signed markers. Verify both the original grant and the live head.
    let accepted: Option<(String,Vec<u8>)> = tx.query_row(
        "SELECT h.sha,d.body FROM w1_release_head h JOIN w1_release_documents d
         ON d.day=h.day AND d.sha=h.sha WHERE h.day=?1",
        [&day], |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    let dispatch_document = accepted.filter(|(digest,raw)| {
        sha(raw) == *digest && authority_matches(&tx,&docs,&day,raw).unwrap_or(false)
    });
    let original = proof["release_sha256"].as_str();
    let authorized = match (&dispatch_document, original) {
        (Some((head,_)), Some(digest)) if head == digest => true,
        (Some((_,raw)), Some(digest)) => {
            let head = parsed(raw)?;
            let prior: Option<Vec<u8>> = tx.query_row(
                "SELECT body FROM w1_release_documents WHERE day=?1 AND sha=?2",
                params![day, digest], |r| r.get(0)).optional()?;
            let prior = prior.filter(|bytes| sha(bytes) == digest)
                .map(|bytes| parsed(&bytes)).transpose()?;
            head["phase"].is_null() && head["date"] == day && head["queue_sha256"] == frozen_queue
                && head["legacy_remaining_urls"].as_array().is_some_and(|urls| !urls.iter().any(|u| u == &url))
                && prior.is_some_and(|doc| doc["phase"].is_null() && doc["date"] == day
                    && doc["queue_sha256"] == frozen_queue && doc["groups"].as_array().is_some_and(|groups|
                        groups.iter().any(|g| g["url"] == url && g["markers"] == proof["markers"])))
        }
        _ => false,
    };
    if !authorized || !opening || source_queue.as_deref() != Some(&frozen_queue) {
        let reason = "原队列或交接凭证变化，等待原采集核对";
        tx.execute(
            "UPDATE w1_groups SET result=?3 WHERE day=?1 AND id=?2
            AND coalesce(json_extract(result,'$.reason'),'')<>?4",
            params![
                day,
                id,
                json!({"outcome":"not_read","reason":reason,"request_sent":false,
                "recipient":"采集","observed_at":now()})
                .to_string(),
                reason
            ],
        )?;
        tx.commit()?;
        return Ok(());
    }
    let markers: Vec<String> = serde_json::from_value(proof["markers"].clone())?;
    let (_,dispatch_document)=dispatch_document.context("缺本次领取的授权原件")?;
    tx.execute("UPDATE w1_groups SET state='in_flight',started_at=?3 WHERE day=?1 AND id=?2 AND state='claimed'",
        params![day,id,now()])?;
    tx.commit()?;
    drop(db);
    let owned = app.clone();
    app.w1_busy.store(true, Ordering::Release);
    thread::Builder::new()
        .name("w1-official-source".into())
        .spawn(move || {
            let worked = (|| -> Result<()> {
                let is_fixture = owned.w1 == Execution::Fixture;
                let hold = {
                    let reader = crate::connection_read(&owned.db)?;
                    let live = Archive::current(&reader, &docs, &day)?;
                    let gate = transfer_gate(&reader, &live, &url, Some(&origin))?;
                    if !authority_matches(&reader, &docs, &day, &dispatch_document).unwrap_or(false) {
                        Some(json!({"reason":"authority_changed"}))
                    } else { confirmed_protected_retry_hold(&proof,gate) }
                };
                // Network I/O holds neither a connection nor a transaction. All
                // receipt writes, including a pre-request stop, use the same writer.
                let _role = crate::pool::enter_http_write_role("clock:morning-w1:receipt");
                if let Some(hold) = hold {
                    let mut db = connection(&owned.db)?;
                    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    finish_without_request(&tx,&day,&id,&hold)?;
                    tx.commit()?;
                    return Ok(());
                }
                let (policy_version, policy) = {
                    let reader = crate::connection_read(&owned.db)?;
                    crate::task_parameters::w1_loss(&reader)?
                };
                let (mut outcome, raw, stopped) = public_read::official_w1_one_with_retry(
                    &url,
                    &markers,
                    is_fixture,
                    policy.transport_max_attempts,
                    std::time::Duration::from_millis(policy.transport_retry_interval_ms),
                    policy_version,
                )?;
                let static_js_shell=raw.as_ref().is_some_and(|bytes|
                    outcome["outcome"]=="partial"&&outcome["http_status"]==200&&
                    outcome["request_sent"]==true&&
                    outcome["reason"].as_str().is_some_and(|reason|reason.contains("静态正文不足"))&&
                    public_read::w1_static_shell(bytes,outcome["content_encoding"].as_str()));
                if proof["marker_bootstrap"]==true {outcome["marker_bootstrap"]=true.into();}
                let mode = if is_fixture { "fixture" } else { "native" };
                let sources: Vec<String> = serde_json::from_str(&members)?;
                let at = outcome["observed_at"].as_str().unwrap_or("").to_owned();
                let status = outcome["outcome"].as_str().unwrap_or("").to_owned();
                let mut db = connection(&owned.db)?;
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if let Some(bytes) = raw {
                    outcome["original"] = save(
                        &tx,
                        &day,
                        &id,
                        &url,
                        &sources.join("、"),
                        &at,
                        mode,
                        &status,
                        &bytes,
                    )?
                    .into();
                }
                outcome["source_ids"] = json!(sources);
                outcome["recipient"] = "采集".into();
                outcome["mode"] = mode.into();
                if stopped {
                    tx.execute(
                        "INSERT OR IGNORE INTO w1_origin_holds VALUES (?1,?2,?3,?4)",
                        params![day, origin, at, outcome.to_string()],
                    )?;
                }
                finish(&tx, &day, &id, &outcome)?;
                if static_js_shell {
                    crate::w1_render::enqueue_static_shell(&tx,&day,&id,&url,&markers,&sources,
                        proof["release_sha256"].as_str().unwrap_or("w1-render-static-shell"),&outcome)?;
                }
                tx.commit()?;
                Ok(())
            })();
            if let Err(error) = worked {
                eprintln!("W1 回执未完成，保留 in_flight：{error:#}");
            }
            owned.w1_busy.store(false, Ordering::Release);
        })
        .inspect_err(|_| app.w1_busy.store(false, Ordering::Release))?;
    Ok(())
}

pub(crate) fn raw(db: &Connection, day: &str, id: &str) -> Result<Option<(Vec<u8>,String,Option<String>)>> {
    Ok(db
        .query_row(
            "SELECT m.body,m.sha,CASE WHEN json_extract(g.result,'$.original')=m.id
                THEN json_extract(g.result,'$.content_encoding') END
            FROM w1_materials m LEFT JOIN w1_groups g ON g.day=m.day AND g.id=m.group_id
            WHERE m.day=?1 AND m.id=?2",
            params![day, id],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
        )
        .optional()?)
}
pub(crate) fn materials(db: &Connection, day: &str) -> Result<Vec<Value>> {
    let mut q = db.prepare(
        "SELECT id,url,source,at,sha,length(body),mode,disposition FROM w1_materials
        WHERE day=?1 AND mode<>'archive' AND disposition IN ('read','partial') ORDER BY at,id",
    )?;
    let rows=q.query_map([day],|r|{
        let mode:String=r.get(6)?;
        Ok(json!({"id":r.get::<_,String>(0)?,"url":r.get::<_,String>(1)?,"source":r.get::<_,String>(2)?,
            "received_at":r.get::<_,String>(3)?,"sha256":r.get::<_,String>(4)?,"bytes":r.get::<_,u64>(5)?,"mode":mode,
            "fixture":mode=="fixture","kind":"W1","recipient":"采集","status":if r.get::<_,String>(7)?=="read"{"官网原件待核"}else{"官网部分原件待核"}}))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
pub(crate) fn inbox(db: &Connection, day: &str, doc: &mut Value) -> Result<()> {
    let n: i64 = db.query_row(
        "SELECT count(*) FROM w1_groups WHERE day=?1 AND state='settled'",
        [day],
        |r| r.get(0),
    )?;
    if n > 0 {
        let count = materials(db, day)?.len();
        if let Some(items) = doc["inbox"].as_array_mut() {
            items.push(json!({"id":"w1-official-native","role":"采集","title":"W1 官网回执",
                "summary":format!("已处置 {n} 个网址组；{count} 份网页原件待核。拒绝、未读和传输失败另有逐组回执。"),
                "status":"待采集核对","evidence_url":format!("/api/days/{day}/morning-w1"),"fact_ids":[]}));
        }
    }
    Ok(())
}

// —— W1 外部站点静态停点损耗判定（#275） ——
// 只认带可核证据的外部站点停点；任何执行体/车道异常、归档缺证或未知形态
// 都返回 None，让损耗判定 fail-closed，不改写任何原始 outcome 或停点组。

fn blocked_hold_evidence(v: &Value) -> bool {
    matches!(v["http_status"].as_u64(), Some(401 | 403 | 407 | 429))
        || matches!(
            v["outcome"].as_str(),
            Some(
                "access_denied"
                    | "denied"
                    | "challenge"
                    | "protected_stop"
                    | "rate_limit"
                    | "rate_limited"
                    | "auth_required"
            )
        )
        || matches!(
            v["acquisition"].as_str(),
            Some("access_stop_reused" | "owner_blocked")
        )
}

pub(crate) fn external_stop_kind(result: &Value) -> Option<&'static str> {
    let outcome = result["outcome"].as_str().unwrap_or_default();
    match outcome {
        "protected_stop" => {
            let hold = &result["prior_hold"];
            if hold["reason"] != "protected_stop" {
                return None;
            }
            let proven = blocked_hold_evidence(hold)
                || blocked_hold_evidence(&hold["observed_hold"])
                || hold["directory_snapshot"]["status"] == "owner_blocked"
                || blocked_hold_evidence(&hold["directory_snapshot"]);
            proven.then_some("protected_stop")
        }
        "denied" | "access_denied" | "rate_limit" => {
            let reader = result["reader_state"].as_str().unwrap_or_default();
            (reader == outcome
                && matches!(result["http_status"].as_u64(), Some(401 | 403 | 407 | 429)))
            .then_some("protected_stop")
        }
        "challenge" => {
            let reader = result["reader_state"].as_str().unwrap_or_default();
            let reason = result["reason"].as_str().unwrap_or_default();
            (reader == "challenge"
                && result["http_status"].as_u64() == Some(200)
                && (reason.contains("登录") || reason.contains("验证")))
            .then_some("challenge")
        }
        "not_read" => {
            let reader = result["reader_state"].as_str().unwrap_or_default();
            (reader == "http_not_read"
                && matches!(result["http_status"].as_u64(), Some(404 | 410)))
            .then_some("dead_link_http_gone")
        }
        "transport_failed" => {
            let retry = &result["transport_retry"];
            let exhausted = retry["exhausted"] == true
                && retry["attempts"].as_u64().is_some_and(|n| n >= 1)
                && retry["attempts"].as_u64() == retry["max_attempts"].as_u64();
            let external = result["failure_class"] == "external_site_unreachable"
                && result["failure_scope"] == "external_site";
            (exhausted && external).then_some("transport_unreachable")
        }
        _ => None,
    }
}

pub(crate) fn attrition_report(
    db: &Connection,
    day: &str,
    lane: &Value,
    policy: &crate::task_parameters::W1Loss,
    policy_version: i64,
) -> Result<Value> {
    let mut stmt = db.prepare("SELECT id,url,state,result FROM w1_groups WHERE day=?1 ORDER BY url,id")?;
    let rows = stmt.query_map([day], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut total = 0u64;
    let mut settled = 0u64;
    let mut read = 0u64;
    let mut partial = 0u64;
    let mut outcomes: BTreeMap<String, u64> = BTreeMap::new();
    let mut stop_groups: Vec<Value> = Vec::new();
    let mut unclassified: Vec<Value> = Vec::new();
    for row in rows {
        let (id, url, state, result) = row?;
        total += 1;
        if state != "settled" {
            unclassified.push(json!({"id": id, "url": url, "state": state, "why": "group_not_settled"}));
            continue;
        }
        settled += 1;
        let Some(result) = result
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        else {
            unclassified.push(json!({"id": id, "url": url, "state": state, "why": "missing_result"}));
            continue;
        };
        let outcome = result["outcome"]
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        *outcomes.entry(outcome.clone()).or_default() += 1;
        match outcome.as_str() {
            "read" => read += 1,
            "partial" => {
                partial += 1;
                unclassified.push(json!({"id": id, "url": url, "outcome": outcome, "why": "partial_group"}));
            }
            _ => match external_stop_kind(&result) {
                Some(kind) => {
                    let mut row = json!({
                        "id": id,
                        "url": url,
                        "outcome": outcome,
                        "kind": kind,
                        "http_status": result["http_status"],
                        "reason": result["reason"],
                    });
                    match outcome.as_str() {
                        "transport_failed" => {
                            row["failure_class"] = result["failure_class"].clone();
                            row["failure_scope"] = result["failure_scope"].clone();
                            row["transport_retry"] = result["transport_retry"].clone();
                        }
                        "protected_stop" => {
                            row["prior_hold"] = result["prior_hold"].clone();
                        }
                        _ => {
                            if let Some(final_url) = result["final_url"].as_str() {
                                row["final_url"] = json!(final_url);
                            }
                        }
                    }
                    stop_groups.push(row);
                }
                None => unclassified.push(json!({
                    "id": id,
                    "url": url,
                    "outcome": outcome,
                    "why": "no_verified_external_stop_evidence",
                    "reader_state": result["reader_state"],
                    "http_status": result["http_status"],
                    "reason": result["reason"],
                })),
            },
        }
    }
    let stops = stop_groups.len() as u64;
    let mut kinds: BTreeMap<String, u64> = BTreeMap::new();
    for row in &stop_groups {
        if let Some(kind) = row["kind"].as_str() {
            *kinds.entry(kind.to_owned()).or_default() += 1;
        }
    }
    let read_permille = if total == 0 { 0 } else { read * 1000 / total };
    let stop_permille = if total == 0 { 0 } else { stops * 1000 / total };
    let lane_status = lane["status"].as_str().unwrap_or("unknown").to_owned();
    let automatic_state = lane["source"]["automatic_state"]
        .as_str()
        .unwrap_or("unknown")
        .to_owned();
    let mut blocked: Vec<&'static str> = Vec::new();
    if !policy.enabled {
        blocked.push("loss_adjudication_disabled");
    }
    if automatic_state != "accepted" {
        blocked.push("w1_automatic_state_not_accepted");
    }
    if !matches!(lane_status.as_str(), "access_stop" | "partial") {
        blocked.push("w1_lane_not_external_stop_state");
    }
    if total == 0 {
        blocked.push("no_w1_groups");
    }
    if settled != total && total > 0 {
        blocked.push("w1_groups_not_all_settled");
    }
    if partial > 0 {
        blocked.push("partial_groups_present");
    }
    if !unclassified.is_empty() {
        blocked.push("unclassified_non_read_groups");
    }
    if total > 0 && read * 1000 < total * policy.min_read_permille as u64 {
        blocked.push("read_coverage_below_threshold");
    }
    if total > 0 && stops * 1000 > total * policy.max_external_stop_permille as u64 {
        blocked.push("external_stop_ratio_above_threshold");
    }
    if stops == 0 && total > 0 {
        blocked.push("no_external_stops_to_adjudicate");
    }
    let eligible = blocked.is_empty();
    Ok(json!({
        "task": crate::task_parameters::W1_LOSS,
        "policy": {
            "version": policy_version,
            "enabled": policy.enabled,
            "min_read_permille": policy.min_read_permille,
            "max_external_stop_permille": policy.max_external_stop_permille,
            "transport_max_attempts": policy.transport_max_attempts,
            "transport_retry_interval_ms": policy.transport_retry_interval_ms,
        },
        "eligible": eligible,
        "applied": false,
        "blocked_conditions": blocked,
        "lane_status": lane_status,
        "automatic_state": automatic_state,
        "groups_total": total,
        "groups_settled": settled,
        "read_groups": read,
        "read_permille": read_permille,
        "outcomes": outcomes,
        "external_stop_count": stops,
        "external_stop_permille": stop_permille,
        "external_stop_kinds": kinds,
        "external_stop_groups": stop_groups,
        "unclassified_non_read": unclassified,
        "rule": "W1 全部组已结账、无 partial、非 read 组均有可核外部站点停点证据且读覆盖与停点占比在策略阈值内；只裁定整班可用素材，不改写原始 outcome 或停点组清单",
    }))
}

#[cfg(test)]
mod attrition_tests {
    use super::*;
    use crate::task_parameters::W1Loss;

    fn temp_db(name: &str) -> (Connection, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "ym-w1-attrition-{}-{}-{}",
            std::process::id(),
            name,
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let db = Connection::open(root.join("ops.sqlite3")).unwrap();
        schema(&db).unwrap();
        (db, root)
    }

    fn insert_group(db: &Connection, day: &str, id: &str, url: &str, state: &str, result: Option<Value>) {
        db.execute(
            "INSERT INTO w1_groups(day,id,url,origin,queued_ids,archive_ids,eligible,state,result)
             VALUES (?1,?2,?3,?3,'[]','[]',1,?4,?5)",
            params![day, id, url, state, result.map(|value| value.to_string())],
        )
        .unwrap();
    }

    fn protected_stop_result() -> Value {
        json!({
            "observed_at":"2026-12-29T03:12:00+08:00",
            "outcome":"protected_stop","recipient":"采集","request_sent":false,
            "prior_hold":{
                "reason":"protected_stop",
                "observed_hold":{"http_status":403,"mode":"native","outcome":"denied","reader_state":"denied",
                    "observed_at":"2026-11-29T03:10:00+08:00","reason":"HTTP 403，已停止同域后续读取"},
            },
        })
    }
    fn challenge_result() -> Value {
        json!({
            "observed_at":"2026-12-29T03:13:00+08:00",
            "outcome":"challenge","reader_state":"challenge","http_status":200,
            "reason":"正文像登录或验证页面，已停止同域后续读取","request_sent":true,
            "final_url":"https://accounts.google.com/v3/signin/identifier",
        })
    }
    fn dead_link_result() -> Value {
        json!({
            "observed_at":"2026-12-29T03:14:00+08:00",
            "outcome":"not_read","reader_state":"http_not_read","http_status":404,
            "reason":"未重试或跟随跳转","request_sent":true,
            "final_url":"https://developer.qiniu.com/activity/15017",
        })
    }
    fn transport_failed_result(attempts: u64, max_attempts: u64, exhausted: bool) -> Value {
        json!({
            "observed_at":"2026-12-29T03:15:00+08:00",
            "outcome":"transport_failed","reader_state":"transport_failed","http_status":null,
            "reason":"OS Error 12029 (FormatMessageW() returned error 317) (os error 12029)",
            "request_sent":null,
            "failure_class":"external_site_unreachable","failure_scope":"external_site",
            "transport_retry":{"policy_version":0,"attempts":attempts,"max_attempts":max_attempts,
                "interval_ms":1500,"exhausted":exhausted,"recovered":false,
                "errors":[{"attempt":1,"observed_at":"2026-12-29T03:15:00+08:00","reason":"OS Error 12029"}]},
        })
    }

    const DAY: &str = "2026-12-29";

    fn seed_171(db: &Connection) -> Vec<(String, String)> {
        let mut originals = Vec::new();
        let stops: Vec<(&str, Value)> = vec![
            ("adobe", protected_stop_result()),
            ("gemini", challenge_result()),
            ("qiniu", dead_link_result()),
            ("docs.xiaohuanxiong.com", transport_failed_result(3, 3, true)),
            ("loomy.xfyun.cn", transport_failed_result(3, 3, true)),
            ("platform.longcat.cn", transport_failed_result(3, 3, true)),
        ];
        for i in 0..165 {
            let id = format!("read-group-{i:03}");
            let url = format!("https://read.example.com/{i}");
            insert_group(db, DAY, &id, &url, "settled",
                Some(json!({"outcome":"read","reader_state":"captured","http_status":200,"request_sent":true})));
        }
        for (i, (name, result)) in stops.into_iter().enumerate() {
            let id = format!("stop-{i}-{name}");
            let url = format!("https://{name}.example.com/");
            let raw = result.to_string();
            insert_group(db, DAY, &id, &url, "settled", Some(result));
            originals.push((id, raw));
        }
        originals
    }

    fn accept_lane(status: &str) -> Value {
        json!({"id":"W1","status":status,"reason":"部分 0 组，未读 4 组；保护性停点 1 组；访问或验证停点 1 组",
            "source":{"automatic_state":"accepted","groups_total":171,"groups_settled":171,"read_groups":165}})
    }

    #[test]
    fn six_of_171_external_stops_are_eligible_and_all_details_preserved() {
        let (db, root) = temp_db("eligible");
        seed_171(&db);
        let before: Vec<(String, String)> = db
            .prepare("SELECT id,result FROM w1_groups WHERE day=?1 ORDER BY id").unwrap()
            .query_map([DAY], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
            .collect::<rusqlite::Result<_>>().unwrap();
        let policy = W1Loss::default();
        let report = attrition_report(&db, DAY, &accept_lane("access_stop"), &policy, 0).unwrap();
        assert_eq!(report["eligible"], true, "blocked: {}", report["blocked_conditions"]);
        assert_eq!(report["applied"], false);
        assert_eq!(report["blocked_conditions"], json!([]));
        assert_eq!(report["groups_total"], 171);
        assert_eq!(report["groups_settled"], 171);
        assert_eq!(report["read_groups"], 165);
        assert_eq!(report["read_permille"], 964);
        assert_eq!(report["external_stop_count"], 6);
        assert_eq!(report["external_stop_permille"], 35);
        assert_eq!(report["outcomes"]["read"], 165);
        assert_eq!(report["outcomes"]["protected_stop"], 1);
        assert_eq!(report["outcomes"]["challenge"], 1);
        assert_eq!(report["outcomes"]["not_read"], 1);
        assert_eq!(report["outcomes"]["transport_failed"], 3);
        assert_eq!(report["external_stop_kinds"]["protected_stop"], 1);
        assert_eq!(report["external_stop_kinds"]["challenge"], 1);
        assert_eq!(report["external_stop_kinds"]["dead_link_http_gone"], 1);
        assert_eq!(report["external_stop_kinds"]["transport_unreachable"], 3);
        let groups = report["external_stop_groups"].as_array().unwrap();
        assert_eq!(groups.len(), 6);
        let adobe = groups.iter().find(|g| g["url"].as_str().unwrap().contains("adobe")).unwrap();
        assert_eq!(adobe["kind"], "protected_stop");
        assert_eq!(adobe["prior_hold"]["observed_hold"]["http_status"], 403);
        let gemini = groups.iter().find(|g| g["url"].as_str().unwrap().contains("gemini")).unwrap();
        assert_eq!(gemini["final_url"], "https://accounts.google.com/v3/signin/identifier");
        let qiniu = groups.iter().find(|g| g["url"].as_str().unwrap().contains("qiniu")).unwrap();
        assert_eq!(qiniu["http_status"], 404);
        assert_eq!(qiniu["kind"], "dead_link_http_gone");
        let transport: Vec<_> = groups.iter().filter(|g| g["kind"] == "transport_unreachable").collect();
        assert_eq!(transport.len(), 3);
        for row in transport {
            assert_eq!(row["failure_class"], "external_site_unreachable");
            assert_eq!(row["transport_retry"]["attempts"], 3);
            assert_eq!(row["transport_retry"]["max_attempts"], 3);
            assert_eq!(row["transport_retry"]["exhausted"], true);
        }
        // 原始 outcomes 与停点组记录一字未改
        let after: Vec<(String, String)> = db
            .prepare("SELECT id,result FROM w1_groups WHERE day=?1 ORDER BY id").unwrap()
            .query_map([DAY], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
            .collect::<rusqlite::Result<_>>().unwrap();
        assert_eq!(before, after);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn thresholds_boundaries_fail_closed_just_outside_defaults() {
        let (db, root) = temp_db("thresholds");
        seed_171(&db);
        let lane = accept_lane("access_stop");
        // 读覆盖：165/171 = 964‰，964 放行、965 拦截（默认 950 放行）
        let mut policy = W1Loss::default();
        policy.min_read_permille = 964;
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], true, "blocked: {}", report["blocked_conditions"]);
        policy.min_read_permille = 965;
        let report = attrition_report(&db, DAY, &lane, &policy, 1).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["read_coverage_below_threshold"]));
        assert_eq!(report["policy"]["version"], 1);
        assert_eq!(report["policy"]["min_read_permille"], 965);
        // 停点占比：6/171 = 35‰，36 放行、35 拦截（默认 50 放行）
        let mut policy = W1Loss::default();
        policy.max_external_stop_permille = 36;
        assert_eq!(attrition_report(&db, DAY, &lane, &policy, 0).unwrap()["eligible"], true);
        policy.max_external_stop_permille = 35;
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["external_stop_ratio_above_threshold"]));
        // 关闭开关时即使阈值满足也 fail-closed
        let mut policy = W1Loss::default();
        policy.enabled = false;
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["loss_adjudication_disabled"]));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn partial_unclassified_unsettled_or_non_accepted_never_adjudicate() {
        let (db, root) = temp_db("fail-closed");
        seed_171(&db);
        let lane = accept_lane("access_stop");
        let policy = W1Loss::default();
        // 1) partial 组：拦截
        db.execute("UPDATE w1_groups SET result=?2 WHERE day=?1 AND id='read-group-000'",
            params![DAY, json!({"outcome":"partial","reader_state":"partial","http_status":200,"reason":"标记缺失"}).to_string()]).unwrap();
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        let blocked = report["blocked_conditions"].as_array().unwrap();
        assert!(blocked.contains(&json!("partial_groups_present")));
        assert!(blocked.contains(&json!("unclassified_non_read_groups")));
        assert_eq!(report["unclassified_non_read"].as_array().unwrap().len(), 1);
        assert_eq!(report["unclassified_non_read"][0]["why"], "partial_group");
        assert_eq!(report["outcomes"]["partial"], 1);
        db.execute("UPDATE w1_groups SET result=?2 WHERE day=?1 AND id='read-group-000'",
            params![DAY, json!({"outcome":"read","reader_state":"captured","http_status":200}).to_string()]).unwrap();
        // 2) 旧 transport_failed（无重试证据）不认作外部停点
        db.execute("UPDATE w1_groups SET result=?2 WHERE day=?1 AND id='stop-3-docs.xiaohuanxiong.com'",
            params![DAY, json!({"outcome":"transport_failed","reader_state":"transport_failed","http_status":null,"reason":"OS Error 12029"}).to_string()]).unwrap();
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["external_stop_count"], 5);
        assert!(report["blocked_conditions"].as_array().unwrap().contains(&json!("unclassified_non_read_groups")));
        assert_eq!(report["unclassified_non_read"][0]["why"], "no_verified_external_stop_evidence");
        db.execute("UPDATE w1_groups SET result=?2 WHERE day=?1 AND id='stop-3-docs.xiaohuanxiong.com'",
            params![DAY, transport_failed_result(3, 3, true).to_string()]).unwrap();
        // 3) 未结账组（执行体/车道异常）不裁定
        db.execute("UPDATE w1_groups SET state='in_flight' WHERE day=?1 AND id='read-group-001'", [DAY]).unwrap();
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        let blocked = report["blocked_conditions"].as_array().unwrap();
        assert!(blocked.contains(&json!("w1_groups_not_all_settled")));
        assert!(blocked.contains(&json!("unclassified_non_read_groups")));
        db.execute("UPDATE w1_groups SET state='settled' WHERE day=?1 AND id='read-group-001'", [DAY]).unwrap();
        // 4) 自动执行状态不是 accepted：拦截
        let mut lane_bad = lane.clone();
        lane_bad["source"]["automatic_state"] = json!("missed_opening");
        let report = attrition_report(&db, DAY, &lane_bad, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["w1_automatic_state_not_accepted"]));
        // 5) 车道状态不是 access_stop/partial：拦截
        let report = attrition_report(&db, DAY, &accept_lane("failed"), &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["w1_lane_not_external_stop_state"]));
        // 6) protected_stop 缺证据或 prior_hold 原因不对：拦截
        db.execute("UPDATE w1_groups SET result=?2 WHERE day=?1 AND id='stop-0-adobe'",
            params![DAY, json!({"outcome":"protected_stop","prior_hold":{"reason":"unverified_archive"}}).to_string()]).unwrap();
        let report = attrition_report(&db, DAY, &lane, &policy, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["external_stop_count"], 5);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn empty_day_is_not_adjudicated() {
        let (db, root) = temp_db("empty");
        let report = attrition_report(&db, DAY, &accept_lane("access_stop"), &W1Loss::default(), 0).unwrap();
        assert_eq!(report["eligible"], false);
        let blocked = report["blocked_conditions"].as_array().unwrap();
        assert!(blocked.contains(&json!("no_w1_groups")));
        assert_eq!(report["groups_total"], 0);
        assert_eq!(report["external_stop_count"], 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recovery_annotation_does_not_turn_read_into_stop() {
        let mut read = json!({"outcome":"read","reader_state":"captured","http_status":200});
        assert_eq!(external_stop_kind(&read), None);
        read["transport_retry"] = json!({"recovered":true,"attempts":2,"max_attempts":3,"exhausted":false});
        assert_eq!(external_stop_kind(&read), None);
        assert_eq!(external_stop_kind(&json!({"outcome":"not_read","reader_state":"http_not_read","http_status":500})), None);
        assert_eq!(external_stop_kind(&json!({"outcome":"transport_failed","failure_class":"external_site_unreachable","failure_scope":"external_site",
            "transport_retry":{"attempts":2,"max_attempts":3,"exhausted":true}})), None);
    }
}
