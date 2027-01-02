use crate::{
    browser_routing, browser_work, connection, extension_jobs, invalid, same_host, valid_day,
    ApiResult, App,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Path as RoutePath, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    process::{Command as ProcessCommand, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration as StdDuration, Instant},
};

const LANE: &str = "wechat-mp";
const LEASE_SECONDS: i64 = 15 * 60;
const PREPARE_STALE_SECONDS: i64 = 20 * 60;
static PREPARE_INFLIGHT: AtomicUsize = AtomicUsize::new(0);

fn now() -> String {
    Utc::now().to_rfc3339()
}

fn conflict(msg: &str) -> crate::ApiError {
    invalid(StatusCode::CONFLICT, msg)
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS wechat_mp_config(
            id INTEGER PRIMARY KEY CHECK(id=1),
            mode TEXT NOT NULL DEFAULT 'chrome_session',
            auto_enqueue INTEGER NOT NULL DEFAULT 1,
            author TEXT NOT NULL DEFAULT '羊毛团',
            app_id TEXT NOT NULL DEFAULT '',
            app_secret TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS wechat_mp_login_state(
            id INTEGER PRIMARY KEY CHECK(id=1),
            logged_in INTEGER NOT NULL DEFAULT 0,
            account_name TEXT NOT NULL DEFAULT '',
            user_name TEXT NOT NULL DEFAULT '',
            observed_at TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS wechat_mp_dispatches(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            day TEXT NOT NULL,
            fact TEXT NOT NULL,
            rev INTEGER NOT NULL,
            x_task INTEGER NOT NULL DEFAULT 0,
            source_url TEXT NOT NULL DEFAULT '',
            fingerprint TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            digest TEXT NOT NULL DEFAULT '',
            output_dir TEXT,
            payload_path TEXT,
            image_count INTEGER NOT NULL DEFAULT 0,
            state TEXT NOT NULL,
            channel TEXT NOT NULL DEFAULT 'chrome_session',
            appmsgid TEXT,
            draft_url TEXT,
            error TEXT,
            login_required INTEGER NOT NULL DEFAULT 0,
            lease TEXT,
            lease_expires TEXT,
            prepare_started TEXT,
            last_progress TEXT,
            result_json TEXT,
            receipt_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(day,fact,rev)
        );
        CREATE INDEX IF NOT EXISTS idx_wechat_mp_dispatches_state ON wechat_mp_dispatches(state,id);
        CREATE INDEX IF NOT EXISTS idx_wechat_mp_dispatches_x_task ON wechat_mp_dispatches(x_task);",
    )?;
    let at = now();
    c.execute(
        "INSERT INTO wechat_mp_config(id,mode,auto_enqueue,author,app_id,app_secret,updated_at)
         VALUES(1,'chrome_session',1,'羊毛团','','',?1)
         ON CONFLICT(id) DO NOTHING",
        [at],
    )?;
    c.execute(
        "INSERT INTO wechat_mp_login_state(id,logged_in,observed_at) VALUES(1,0,'') ON CONFLICT(id) DO NOTHING",
        [],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
struct DispatchRow {
    id: i64,
    day: String,
    fact: String,
    rev: i64,
    x_task: i64,
    source_url: String,
    fingerprint: String,
    title: String,
    digest: String,
    output_dir: Option<String>,
    payload_path: Option<String>,
    image_count: i64,
    state: String,
    channel: String,
    appmsgid: Option<String>,
    draft_url: Option<String>,
    error: Option<String>,
    login_required: bool,
    lease: Option<String>,
    lease_expires: Option<String>,
    prepare_started: Option<String>,
    last_progress: Option<String>,
    result_json: Option<String>,
    receipt_json: Option<String>,
    created_at: String,
    updated_at: String,
    finished_at: Option<String>,
}

fn map_dispatch(r: &rusqlite::Row<'_>) -> rusqlite::Result<DispatchRow> {
    Ok(DispatchRow {
        id: r.get(0)?,
        day: r.get(1)?,
        fact: r.get(2)?,
        rev: r.get(3)?,
        x_task: r.get(4)?,
        source_url: r.get(5)?,
        fingerprint: r.get(6)?,
        title: r.get(7)?,
        digest: r.get(8)?,
        output_dir: r.get(9)?,
        payload_path: r.get(10)?,
        image_count: r.get(11)?,
        state: r.get(12)?,
        channel: r.get(13)?,
        appmsgid: r.get(14)?,
        draft_url: r.get(15)?,
        error: r.get(16)?,
        login_required: r.get::<_, i64>(17)? != 0,
        lease: r.get(18)?,
        lease_expires: r.get(19)?,
        prepare_started: r.get(20)?,
        last_progress: r.get(21)?,
        result_json: r.get(22)?,
        receipt_json: r.get(23)?,
        created_at: r.get(24)?,
        updated_at: r.get(25)?,
        finished_at: r.get(26)?,
    })
}

const DISPATCH_COLS: &str = "id,day,fact,rev,x_task,source_url,fingerprint,title,digest,output_dir,payload_path,image_count,state,channel,appmsgid,draft_url,error,login_required,lease,lease_expires,prepare_started,last_progress,result_json,receipt_json,created_at,updated_at,finished_at";

fn load_dispatch(c: &Connection, id: i64) -> Result<Option<DispatchRow>> {
    Ok(c.query_row(
        &format!("SELECT {DISPATCH_COLS} FROM wechat_mp_dispatches WHERE id=?1"),
        [id],
        map_dispatch,
    )
    .optional()?)
}

fn load_dispatch_key(c: &Connection, day: &str, fact: &str, rev: i64) -> Result<Option<DispatchRow>> {
    Ok(c.query_row(
        &format!("SELECT {DISPATCH_COLS} FROM wechat_mp_dispatches WHERE day=?1 AND fact=?2 AND rev=?3"),
        params![day, fact, rev],
        map_dispatch,
    )
    .optional()?)
}

fn parse_json_field(raw: Option<&str>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or(Value::Null)
}

fn dispatch_view(row: &DispatchRow) -> Value {
    json!({
        "id":row.id,"day":row.day,"fact":row.fact,"rev":row.rev,"x_task":row.x_task,
        "source_url":row.source_url,"fingerprint":row.fingerprint,"title":row.title,
        "digest":row.digest,"state":row.state,"channel":row.channel,"appmsgid":row.appmsgid,
        "draft_url":row.draft_url,"error":row.error,"login_required":row.login_required,
        "image_count":row.image_count,"output_dir":row.output_dir,"payload_path":row.payload_path,
        "lease_active":row.lease.is_some(),"lease_expires":row.lease_expires,
        "prepare_started":row.prepare_started,"last_progress":row.last_progress,
        "result":parse_json_field(row.result_json.as_deref()),
        "receipt":parse_json_field(row.receipt_json.as_deref()),
        "created_at":row.created_at,"updated_at":row.updated_at,"finished_at":row.finished_at
    })
}

fn config_row(c: &Connection) -> Result<(String, bool, String, String, String, String)> {
    Ok(c.query_row(
        "SELECT mode,auto_enqueue,author,app_id,app_secret,updated_at FROM wechat_mp_config WHERE id=1",
        [],
        |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?)
}

fn config_view(c: &Connection) -> Result<Value> {
    let (mode, auto, author, app_id, app_secret, updated) = config_row(c)?;
    Ok(json!({
        "mode":mode,
        "auto_enqueue":auto,
        "author":author,
        "app_id":app_id,
        "app_secret_configured":!app_secret.is_empty(),
        "official_api_ready":!app_id.is_empty()&&!app_secret.is_empty(),
        "updated_at":updated
    }))
}

fn login_view(c: &Connection) -> Result<Value> {
    let (logged, account, user, at, detail): (i64, String, String, String, String) = c.query_row(
        "SELECT logged_in,account_name,user_name,observed_at,detail FROM wechat_mp_login_state WHERE id=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    Ok(json!({
        "logged_in":logged!=0,"account_name":account,"user_name":user,"observed_at":at,
        "detail":serde_json::from_str::<Value>(&detail).unwrap_or_else(|_|json!({}))
    }))
}

fn record_login(c: &Connection, logged_in: bool, account_name: &str, user_name: &str, detail: &Value) -> Result<()> {
    c.execute(
        "INSERT INTO wechat_mp_login_state(id,logged_in,account_name,user_name,observed_at,detail)
         VALUES(1,?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET logged_in=excluded.logged_in,account_name=excluded.account_name,
           user_name=excluded.user_name,observed_at=excluded.observed_at,detail=excluded.detail",
        params![i64::from(logged_in), account_name, user_name, now(), detail.to_string()],
    )?;
    Ok(())
}

fn route_status(c: &Connection) -> Value {
    (|| -> Result<Value> {
        let snap = browser_routing::browser_snapshot(c, LANE)?;
        if snap["engine"] != "chrome" {
            return Ok(json!({"ready":false,"reason":"公众号车道未选择受管 Chrome","snapshot":snap}));
        }
        let Some(engine) = snap["engine"].as_str() else {
            return Ok(json!({"ready":false,"reason":"公众号车道浏览器引擎缺失","snapshot":snap}));
        };
        let Some(live) = browser_routing::live_instance(c, engine)? else {
            return Ok(json!({"ready":false,"reason":"受管 Chrome 扩展不在线或未配对","snapshot":snap}));
        };
        let ready = live["instance_uuid"] == snap["instance_id"] && live["profile_tag"] == snap["profile_id"];
        Ok(json!({
            "ready":ready,
            "reason":if ready {""} else {"在线受管 Chrome 实例/Profile 与公众号车道身份不一致"},
            "snapshot":snap,"live":live
        }))
    })()
    .unwrap_or_else(|error| json!({"ready":false,"reason":error.to_string()}))
}

fn candidates(c: &Connection) -> Result<Vec<Value>> {
    let mut st = c.prepare(
        "SELECT x.task,x.day,x.fact,x.rev,x.digest,COALESCE(x.post,''),COALESCE(x.outcome,''),COALESCE(v.title,''),x.updated,
                w.id,w.state,w.appmsgid
         FROM x_local_dispatch x
         LEFT JOIN draft_versions v ON v.day=x.day AND v.fact=x.fact AND v.channel='x_article' AND v.rev=x.rev
         LEFT JOIN wechat_mp_dispatches w ON w.day=x.day AND w.fact=x.fact AND w.rev=x.rev
         WHERE x.channel='x_article' AND x.state='published'
         ORDER BY x.updated DESC LIMIT 40",
    )?;
    let rows = st.query_map([], |r| {
        let task: i64 = r.get(0)?;
        let post: String = r.get(5)?;
        let outcome: String = r.get(6)?;
        let outcome_url = serde_json::from_str::<Value>(&outcome)
            .ok()
            .and_then(|doc| doc.get("url").and_then(Value::as_str).map(str::to_owned));
        let wid: Option<i64> = r.get(9)?;
        Ok(json!({
            "x_task":task,"day":r.get::<_,String>(1)?,"fact":r.get::<_,String>(2)?,
            "rev":r.get::<_,i64>(3)?,"fingerprint":r.get::<_,String>(4)?,
            "x_post_id":post,"title":r.get::<_,String>(7)?,"x_updated_at":r.get::<_,String>(8)?,
            "source_url":crate::website_blog::canonical_x_status_url(Some(&post), outcome_url.as_deref()).unwrap_or_default(),
            "dispatch_id":wid,"dispatch_state":r.get::<_,Option<String>>(10)?,"appmsgid":r.get::<_,Option<String>>(11)?,
            "enqueueable":wid.is_none()
        }))
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

fn recent_dispatches(c: &Connection, limit: i64) -> Result<Vec<Value>> {
    let mut st = c.prepare(&format!(
        "SELECT {DISPATCH_COLS} FROM wechat_mp_dispatches ORDER BY id DESC LIMIT ?1"
    ))?;
    let rows = st.query_map([limit], map_dispatch)?;
    Ok(rows
        .collect::<std::result::Result<Vec<_>, _>>()?
        .iter()
        .map(dispatch_view)
        .collect())
}

fn overview_value(c: &Connection) -> Result<Value> {
    Ok(json!({
        "config":config_view(c)?,
        "login":login_view(c)?,
        "browser_route":route_status(c),
        "dispatches":recent_dispatches(c,50)?,
        "candidates":candidates(c)?
    }))
}

pub(crate) async fn overview(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    Ok(Json(overview_value(&c)?))
}

pub(crate) async fn get_config(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    Ok(Json(json!({"config":config_view(&c)?})))
}

pub(crate) async fn save_config(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let input = req.get("config").cloned().unwrap_or(req);
    let mode = input["mode"].as_str().unwrap_or("chrome_session");
    if !matches!(mode, "chrome_session" | "official_api") {
        return Err(invalid(StatusCode::BAD_REQUEST, "公众号通道模式无效"));
    }
    let author = input["author"].as_str().unwrap_or("羊毛团").trim();
    if author.is_empty() || author.chars().count() > 64 {
        return Err(invalid(StatusCode::BAD_REQUEST, "作者名不能为空且不得超过 64 字"));
    }
    let auto = input["auto_enqueue"].as_bool().unwrap_or(true);
    let app_id = input["app_id"].as_str().unwrap_or("").trim();
    if app_id.chars().count() > 128 || app_id.chars().any(char::is_control) {
        return Err(invalid(StatusCode::BAD_REQUEST, "WECHAT_MP_APP_ID 形状无效"));
    }
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (_, _, _, _, old_secret, _) = config_row(&tx)?;
    let secret = if input["clear_app_secret"].as_bool().unwrap_or(false) {
        String::new()
    } else if let Some(raw) = input.get("app_secret").and_then(Value::as_str) {
        let secret = raw.trim();
        if secret.chars().count() > 256 || secret.chars().any(char::is_control) {
            return Err(invalid(StatusCode::BAD_REQUEST, "WECHAT_MP_APP_SECRET 形状无效"));
        }
        if secret.is_empty() { old_secret } else { secret.to_owned() }
    } else {
        old_secret
    };
    tx.execute(
        "UPDATE wechat_mp_config SET mode=?1,auto_enqueue=?2,author=?3,app_id=?4,app_secret=?5,updated_at=?6 WHERE id=1",
        params![mode, i64::from(auto), author, app_id, secret, now()],
    )?;
    tx.commit()?;
    Ok(Json(json!({"config":config_view(&c)?})))
}

fn insert_dispatch(
    tx: &Connection,
    day: &str,
    fact: &str,
    rev: i64,
    x_task: i64,
    source_url: &str,
    fingerprint: &str,
    title: &str,
    mode: &str,
) -> Result<bool> {
    let at = now();
    let changed = tx.execute(
        "INSERT INTO wechat_mp_dispatches(day,fact,rev,x_task,source_url,fingerprint,title,state,channel,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,'pending_prepare',?8,?9,?9)
         ON CONFLICT(day,fact,rev) DO NOTHING",
        params![day, fact, rev, x_task, source_url, fingerprint, title, mode, at],
    )?;
    Ok(changed > 0)
}

/// X 长文正式发布闭环后的自动派生钩子。只入本地待准备行，绝不在 x_dispatch
/// 事务里跑 Python/Node；真正的 materialize/render 由 transport/next 的维护入口在线程外补。
pub(crate) fn auto_enqueue_after_x_publish(
    c: &Connection,
    day: &str,
    fact: &str,
    x_task: i64,
    rev: i64,
    fingerprint: &str,
    source_url: &str,
) -> Result<bool> {
    let (mode, auto, _, _, _, _) = config_row(c)?;
    if !auto {
        return Ok(false);
    }
    let title: String = c
        .query_row(
            "SELECT title FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x_article' AND rev=?3",
            params![day, fact, rev],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default();
    insert_dispatch(c, day, fact, rev, x_task, source_url, fingerprint, &title, &mode)
}

fn x_candidate(c: &Connection, day: &str, fact: &str, rev: i64) -> Result<Option<(i64, String, String)>> {
    let row = c
        .query_row(
            "SELECT x.task,COALESCE(v.title,''),COALESCE(x.post,''),COALESCE(x.outcome,'') FROM x_local_dispatch x
             LEFT JOIN draft_versions v ON v.day=x.day AND v.fact=x.fact AND v.channel='x_article' AND v.rev=x.rev
             WHERE x.day=?1 AND x.fact=?2 AND x.rev=?3 AND x.channel='x_article' AND x.state='published'",
            params![day, fact, rev],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
        )
        .optional()?;
    Ok(row.map(|(task, title, post, outcome)| {
        let outcome_url = serde_json::from_str::<Value>(&outcome)
            .ok()
            .and_then(|doc| doc.get("url").and_then(Value::as_str).map(str::to_owned));
        let source_url = crate::website_blog::canonical_x_status_url(Some(&post), outcome_url.as_deref()).unwrap_or_default();
        (task, title, source_url)
    }))
}

pub(crate) async fn dispatch_article(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let day = req["day"].as_str().unwrap_or_default();
    let fact = req["fact"].as_str().unwrap_or_default();
    let rev = req["rev"].as_i64().unwrap_or(0);
    valid_day(day)?;
    if fact.trim().is_empty() || rev <= 0 {
        return Err(invalid(StatusCode::BAD_REQUEST, "day/fact/rev 必填"));
    }
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some((x_task, title, source_url)) = x_candidate(&tx, day, fact, rev)? else {
        return Err(conflict("该 X 长文尚未正式发布闭环，不能派生微信公众号草稿"));
    };
    let fingerprint: String = tx.query_row(
        "SELECT digest FROM x_local_dispatch WHERE task=?1",
        [x_task],
        |r| r.get(0),
    )?;
    let (mode, _, _, _, _, _) = config_row(&tx)?;
    let inserted = insert_dispatch(&tx, day, fact, rev, x_task, &source_url, &fingerprint, &title, &mode)?;
    let row = load_dispatch_key(&tx, day, fact, rev)?.context("公众号分发行写入后读取失败")?;
    tx.commit()?;
    ensure_prepare_worker(&app);
    Ok(Json(json!({"inserted":inserted,"dispatch":dispatch_view(&row),"overview":overview_value(&c)?})))
}

pub(crate) async fn batch_enqueue(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let rows = candidates(&tx)?;
    let (mode, _, _, _, _, _) = config_row(&tx)?;
    let mut inserted = 0;
    for row in rows.iter().filter(|row| row["enqueueable"] == true) {
        let fingerprint = row["fingerprint"].as_str().unwrap_or_default();
        if insert_dispatch(
            &tx,
            row["day"].as_str().unwrap_or_default(),
            row["fact"].as_str().unwrap_or_default(),
            row["rev"].as_i64().unwrap_or_default(),
            row["x_task"].as_i64().unwrap_or_default(),
            row["source_url"].as_str().unwrap_or_default(),
            fingerprint,
            row["title"].as_str().unwrap_or_default(),
            &mode,
        )? {
            inserted += 1;
        }
    }
    tx.commit()?;
    ensure_prepare_worker(&app);
    Ok(Json(json!({"inserted":inserted,"overview":overview_value(&c)?})))
}


pub(crate) async fn job_detail(
    State(app): State<Arc<App>>,
    RoutePath(id): RoutePath<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let Some(row) = load_dispatch(&c, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "公众号分发行不存在"));
    };
    Ok(Json(json!({"dispatch":dispatch_view(&row),"login":login_view(&c)?,"browser_route":route_status(&c)})))
}

pub(crate) async fn retry_dispatch(
    State(app): State<Arc<App>>,
    RoutePath(id): RoutePath<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let mut c = connection(&app.db)?;
    let Some(probe) = load_dispatch(&c, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "公众号分发行不存在"));
    };
    if matches!(probe.state.as_str(), "pending_prepare" | "preparing" | "queued" | "claimed" | "running") {
        return Err(conflict("该行已在执行链路中，不能重复触发"));
    }
    // 磁盘投递包复核必须在 Immediate 写事务外执行。失败行只要排版包仍可验证，
    // 就直接回 queued 重走浏览器/草稿幂等更新；包缺失或损坏才重新 materialize/render。
    let next = if probe.payload_path.is_some() && read_payload(&probe).is_ok() {
        "queued"
    } else {
        "pending_prepare"
    };
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(current) = load_dispatch(&tx, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "公众号分发行不存在"));
    };
    if matches!(current.state.as_str(), "pending_prepare" | "preparing" | "queued" | "claimed" | "running") {
        return Err(conflict("该行已在执行链路中，不能重复触发"));
    }
    tx.execute(
        "UPDATE wechat_mp_dispatches SET state=?1,error=NULL,login_required=0,lease=NULL,lease_expires=NULL,
         prepare_started=NULL,last_progress=NULL,finished_at=NULL,updated_at=?2 WHERE id=?3",
        params![next, now(), id],
    )?;
    let row = load_dispatch(&tx, id)?.context("重试后读取失败")?;
    tx.commit()?;
    ensure_prepare_worker(&app);
    Ok(Json(json!({"dispatch":dispatch_view(&row),"overview":overview_value(&c)?})))
}

fn payload_file_path(row: &DispatchRow) -> Result<PathBuf> {
    let path = row.payload_path.as_deref().context("该行尚未生成投递包")?;
    Ok(PathBuf::from(path))
}

fn read_payload(row: &DispatchRow) -> Result<Value> {
    let path = payload_file_path(row)?;
    let raw = fs::read_to_string(&path).with_context(|| format!("读取投递包失败 {}", path.display()))?;
    let payload: Value = serde_json::from_str(&raw)?;
    let package_dir = path.parent().context("投递包路径缺少目录")?;
    validate_payload_files(&payload, package_dir)?;
    Ok(payload)
}

fn chars_len(s: &str) -> usize {
    s.chars().count()
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn validate_asset_file(base: &Path, asset: &Value) -> Result<()> {
    let rel = asset["package_file"].as_str().context("投递包资源缺少 package_file")?;
    ensure!(
        !rel.is_empty()
            && !rel.starts_with('/')
            && !rel.contains('\\')
            && !rel.contains(':')
            && !rel.split('/').any(|p| p.is_empty() || p == ".."),
        "投递包资源路径越界：{rel}"
    );
    let path = base.join(rel);
    let bytes = fs::read(&path).with_context(|| format!("投递包资源不存在 {}", path.display()))?;
    ensure!(sha256_bytes(&bytes) == asset["sha256"].as_str().unwrap_or_default(), "投递包资源 SHA-256 不符：{rel}");
    Ok(())
}

fn validate_payload(payload: &Value) -> Result<()> {
    ensure!(payload["schema"] == "yangmao.wechat_mp_article.v1", "投递包 schema 不符");
    let title = payload["title"].as_str().context("投递包缺少标题")?;
    ensure!(!title.is_empty() && chars_len(title) <= 64, "公众号标题为空或超过 64 字");
    let html = payload["html"].as_str().context("投递包缺少 html")?;
    ensure!(!html.to_ascii_lowercase().contains("<style"), "投递包仍含 <style> 标签");
    ensure!(!html.contains("![[") , "投递包仍含 Obsidian 图片残留");
    ensure!(html.contains("style=\"") || html.contains("style='"), "投递包没有内联 CSS");
    // 站主硬验收（issue #387，2027-01-02 19:05）：提交草稿/发布前封面必须是 21:9
    // （贴合微信首图 2.35:1）彩色光影图。渲染管线已硬拦，这里在投递/重试/回读前
    // fail-closed 复核；旧版投递包缺少证据字段一律视为不合规，强制重排版。
    let cover = &payload["cover"];
    ensure!(cover.is_object(), "投递包缺少封面");
    let width = cover["width"].as_f64().unwrap_or(0.0);
    let height = cover["height"].as_f64().unwrap_or(0.0);
    ensure!(height > 0.0 && width > 0.0, "投递包封面缺少尺寸证据");
    let ratio = width / height;
    ensure!((2.3..=2.4).contains(&ratio), "封面比例 {width}×{height} 不符 21:9 / 2.35:1 公众号首图硬约束");
    ensure!(
        cover["color"]["colorful"].as_bool() == Some(true),
        "封面色彩硬校验未通过：必须为彩色光影图，禁止黑白线稿"
    );
    if let Some(images) = payload["images"].as_array() {
        if !images.is_empty() {
            let any_colorful = images.iter().any(|img| img["color"]["colorful"].as_bool() == Some(true));
            ensure!(any_colorful, "整批正文配图均为无色彩黑白线稿，不符公众号配图色彩硬约束");
        }
    }
    Ok(())
}

fn validate_payload_files(payload: &Value, package_dir: &Path) -> Result<()> {
    validate_payload(payload)?;
    validate_asset_file(package_dir, &payload["cover"])?;
    let images = payload["images"].as_array().context("投递包 images 非数组")?;
    for image in images {
        validate_asset_file(package_dir, image)?;
    }
    Ok(())
}

pub(crate) async fn asset(
    State(app): State<Arc<App>>,
    RoutePath((id, key)): RoutePath<(i64, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    extension_jobs::host_or_paired(&app, &h)?;
    if !(key == "cover" || key.starts_with("img")) {
        return Err(invalid(StatusCode::BAD_REQUEST, "资源键无效"));
    }
    let c = connection(&app.db)?;
    let Some(row) = load_dispatch(&c, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "公众号分发行不存在"));
    };
    let payload = read_payload(&row)?;
    let package_dir = payload_file_path(&row)?.parent().context("投递包路径缺少目录")?.to_path_buf();
    let asset = if key == "cover" {
        payload["cover"].clone()
    } else {
        payload["images"]
            .as_array()
            .and_then(|rows| rows.iter().find(|item| item["key"] == key))
            .cloned()
            .unwrap_or(Value::Null)
    };
    if !asset.is_object() {
        return Err(invalid(StatusCode::NOT_FOUND, "投递包内没有该资源"));
    }
    validate_asset_file(&package_dir, &asset)?;
    let rel = asset["package_file"].as_str().unwrap_or_default();
    let bytes = fs::read(package_dir.join(rel))?;
    let mime = asset["mime"].as_str().unwrap_or("application/octet-stream").to_owned();
    Ok(([(header::CONTENT_TYPE, mime.as_str())], bytes).into_response())
}

fn shell_compatible_db_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn workbench_root(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .filter(|p| p.file_name().and_then(|v| v.to_str()) == Some("state"))
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

fn tail_log(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_default();
    text.chars().rev().take(1800).collect::<Vec<_>>().into_iter().rev().collect()
}

struct Step {
    stage: &'static str,
    code: Option<i32>,
    timed_out: bool,
    log_tail: String,
    error: Option<String>,
    stdout: String,
}

fn run_process(
    program: &str,
    args: &[&OsStr],
    cwd: &Path,
    log_path: &Path,
    timeout: StdDuration,
    envs: &[(String, String)],
) -> Result<(Option<i32>, bool, String)> {
    let stdout = fs::File::create(log_path)?;
    let stderr = stdout.try_clone()?;
    let mut command = ProcessCommand::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    for (key, value) in envs {
        command.env(key, value);
    }
    let mut child = command.spawn().with_context(|| format!("无法启动 {program}"))?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok((status.code(), false, fs::read_to_string(log_path).unwrap_or_default()));
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok((None, true, fs::read_to_string(log_path).unwrap_or_default()));
        }
        thread::sleep(StdDuration::from_millis(500));
    }
}

fn shell_step(
    stage: &'static str,
    program: &str,
    args: &[&OsStr],
    cwd: &Path,
    log_path: &Path,
    timeout: StdDuration,
    envs: &[(String, String)],
) -> Step {
    match run_process(program, args, cwd, log_path, timeout, envs) {
        Ok((code, timed_out, stdout)) => Step {
            stage,
            code,
            timed_out,
            log_tail: tail_log(log_path),
            error: None,
            stdout,
        },
        Err(error) => Step {
            stage,
            code: None,
            timed_out: false,
            log_tail: tail_log(log_path),
            error: Some(format!("{error:#}")),
            stdout: String::new(),
        },
    }
}

fn step_failed(step: &Step) -> bool {
    step.error.is_some() || step.timed_out || step.code != Some(0)
}

fn step_error(step: &Step) -> String {
    format!(
        "{} 阶段失败：{}{}{}{}",
        step.stage,
        step.error.clone().unwrap_or_default(),
        step.code.map(|c| format!("exit={c} ")).unwrap_or_default(),
        if step.timed_out { "timed_out " } else { "" },
        step.log_tail.chars().rev().take(700).collect::<Vec<_>>().into_iter().rev().collect::<String>()
    )
}

fn update_prepare_failure(db: &Path, id: i64, error: &str) {
    if let Ok(c) = connection(db) {
        let _ = c.execute(
            "UPDATE wechat_mp_dispatches SET state='failed',error=?1,prepare_started=NULL,updated_at=?2 WHERE id=?3 AND state='preparing'",
            params![error, now(), id],
        );
    }
}

fn official_success_from_stdout(stdout: &str) -> Result<Value> {
    let start = stdout.rfind("\n{").map(|i| i + 1).unwrap_or_else(|| stdout.find('{').unwrap_or(stdout.len()));
    let text = stdout.get(start..).unwrap_or_default().trim();
    let value: Value = serde_json::from_str(text).with_context(|| format!("官方 API 输出不是 JSON：{}", tail_text(stdout, 500)))?;
    ensure!(value["ok"] == true, "官方 API 未成功：{}", tail_text(stdout, 700));
    Ok(value)
}

fn tail_text(text: &str, limit: usize) -> String {
    text.chars().rev().take(limit).collect::<Vec<_>>().into_iter().rev().collect()
}

fn prepare_dispatch(app: Arc<App>, id: i64) {
    let result = prepare_dispatch_inner(&app, id);
    if let Err(error) = result {
        update_prepare_failure(&app.db, id, &format!("{error:#}"));
    }
    PREPARE_INFLIGHT.fetch_sub(1, Ordering::SeqCst);
}

fn prepare_dispatch_inner(app: &Arc<App>, id: i64) -> Result<()> {
    let (row, mode, author, app_id, app_secret) = {
        let c = connection(&app.db)?;
        let Some(row) = load_dispatch(&c, id)? else { return Ok(()) };
        if row.state != "preparing" {
            return Ok(());
        }
        let (mode, _, author, app_id, app_secret, _) = config_row(&c)?;
        (row, mode, author, app_id, app_secret)
    };
    let db = shell_compatible_db_path(&app.db);
    let x_tools = workbench_root(&db).join("tools").join("x-article-publish");
    let wx_tools = workbench_root(&db).join("tools").join("wechat-mp-publish");
    let outdir = db
        .with_file_name("wechat-mp-dispatch")
        .join(format!("dispatch{id}-r{}", row.rev));
    fs::create_dir_all(&outdir)?;

    let material_json = outdir.join("material.json");
    let material_log = outdir.join("materialize-db.log");
    let rev = row.rev.to_string();
    let step = shell_step(
        "materialize",
        "python",
        &[
            x_tools.join("materialize-from-db.py").as_os_str(),
            db.as_os_str(),
            OsStr::new(&row.day),
            OsStr::new(&row.fact),
            OsStr::new(&rev),
            material_json.as_os_str(),
        ],
        &x_tools,
        &material_log,
        StdDuration::from_secs(90),
        &[],
    );
    ensure!(!step_failed(&step), "{}", step_error(&step));

    let package_log = outdir.join("materialize-package.log");
    let api_base = format!("http://127.0.0.1:{}", app.port);
    let step = shell_step(
        "package",
        "node",
        &[
            x_tools.join("materialize.mjs").as_os_str(),
            material_json.as_os_str(),
            outdir.as_os_str(),
            OsStr::new("--api-base"),
            OsStr::new(&api_base),
        ],
        &x_tools,
        &package_log,
        StdDuration::from_secs(120),
        &[],
    );
    ensure!(!step_failed(&step), "{}", step_error(&step));

    let render_dir = outdir.join("wechat");
    let render_log = outdir.join("wechat-render.log");
    let footer = if row.source_url.is_empty() {
        "来源：X @ymtuanlive 长文同步".to_owned()
    } else {
        format!("来源：X @ymtuanlive 长文同步 {}", row.source_url)
    };
    let step = shell_step(
        "wechat_render",
        "node",
        &[
            wx_tools.join("render.mjs").as_os_str(),
            outdir.join("note.md").as_os_str(),
            OsStr::new("--out"),
            render_dir.as_os_str(),
            OsStr::new("--dry-run"),
            OsStr::new("--author"),
            OsStr::new(&author),
            OsStr::new("--source-url"),
            OsStr::new(&row.source_url),
            OsStr::new("--footer"),
            OsStr::new(&footer),
        ],
        &wx_tools,
        &render_log,
        StdDuration::from_secs(120),
        &[],
    );
    ensure!(!step_failed(&step), "{}", step_error(&step));

    let payload_path = render_dir.join("wechat-payload.json");
    let raw = fs::read_to_string(&payload_path)?;
    let payload: Value = serde_json::from_str(&raw)?;
    validate_payload_files(&payload, &render_dir)?;
    let title = payload["title"].as_str().unwrap_or_default().to_owned();
    let digest = payload["digest"].as_str().unwrap_or_default().to_owned();
    let image_count = payload["images"].as_array().map_or(0, Vec::len) as i64;

    if mode == "official_api" {
        ensure!(!app_id.is_empty() && !app_secret.is_empty(), "official_api 通道缺少 WECHAT_MP_APP_ID / WECHAT_MP_APP_SECRET");
        let official_log = outdir.join("wechat-official-api.log");
        let official_script = wx_tools.join("official-api.mjs");
        let mut args: Vec<&OsStr> = vec![
            official_script.as_os_str(),
            OsStr::new("--payload"),
            payload_path.as_os_str(),
        ];
        let existing = row.appmsgid.clone().unwrap_or_default();
        if !existing.is_empty() {
            args.push(OsStr::new("--media-id"));
            args.push(OsStr::new(&existing));
        }
        let envs = vec![
            ("WECHAT_MP_APP_ID".to_owned(), app_id),
            ("WECHAT_MP_APP_SECRET".to_owned(), app_secret),
        ];
        let step = shell_step(
            "official_api",
            "node",
            &args,
            &wx_tools,
            &official_log,
            StdDuration::from_secs(180),
            &envs,
        );
        ensure!(!step_failed(&step), "{}", step_error(&step));
        let result = official_success_from_stdout(&step.stdout)?;
        let media_id = result["draft_media_id"].as_str().context("官方 API 返回缺少 draft_media_id")?;
        let readback = &result["readback"];
        ensure!(
            readback["found"] == true
                && readback["title_matches"] == true
                && readback["cover_present"] == true
                && readback["inline_images_expected"].as_i64() == Some(image_count)
                && readback["missing_images"].as_array().is_some_and(|rows| rows.is_empty())
                && readback["local_image_residue"].as_array().is_some_and(|rows| rows.is_empty()),
            "官方 API 回读校验失败：{result}"
        );
        let c = connection(&app.db)?;
        c.execute(
            "UPDATE wechat_mp_dispatches SET state='draft_ready',title=?1,digest=?2,output_dir=?3,payload_path=?4,
             image_count=?5,appmsgid=?6,draft_url=NULL,error=NULL,login_required=0,prepare_started=NULL,result_json=?7,
             updated_at=?8,finished_at=?8 WHERE id=?9 AND state='preparing'",
            params![
                title,
                digest,
                outdir.to_string_lossy(),
                payload_path.to_string_lossy(),
                image_count,
                media_id,
                result.to_string(),
                now(),
                id
            ],
        )?;
        return Ok(());
    }

    let c = connection(&app.db)?;
    c.execute(
        "UPDATE wechat_mp_dispatches SET state='queued',title=?1,digest=?2,output_dir=?3,payload_path=?4,
         image_count=?5,error=NULL,prepare_started=NULL,updated_at=?6 WHERE id=?7 AND state='preparing'",
        params![
            title,
            digest,
            outdir.to_string_lossy(),
            payload_path.to_string_lossy(),
            image_count,
            now(),
            id
        ],
    )?;
    Ok(())
}

fn recover_stale_prepares(c: &Connection) -> Result<()> {
    let rows: Vec<i64> = {
        let mut st = c.prepare("SELECT id,prepare_started FROM wechat_mp_dispatches WHERE state='preparing'")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter_map(|(id, at)| {
                let stale = DateTime::parse_from_rfc3339(&at)
                    .ok()
                    .is_some_and(|time| (Utc::now() - time.with_timezone(&Utc)).num_seconds() > PREPARE_STALE_SECONDS);
                stale.then_some(id)
            })
            .collect()
    };
    for id in rows {
        c.execute(
            "UPDATE wechat_mp_dispatches SET state='pending_prepare',prepare_started=NULL,error='准备执行中断，已自动退回待准备',updated_at=?1 WHERE id=?2 AND state='preparing'",
            params![now(), id],
        )?;
    }
    Ok(())
}

fn expire_leases(c: &Connection) -> Result<()> {
    c.execute(
        "UPDATE wechat_mp_dispatches SET state='queued',lease=NULL,lease_expires=NULL,last_progress=NULL,updated_at=?1
         WHERE state IN ('claimed','running') AND lease_expires IS NOT NULL AND lease_expires<?1",
        [now()],
    )?;
    Ok(())
}

fn start_one_prepare(c: &Connection) -> Result<Option<i64>> {
    if PREPARE_INFLIGHT.load(Ordering::SeqCst) > 0 {
        return Ok(None);
    }
    let id: Option<i64> = c
        .query_row(
            "SELECT id FROM wechat_mp_dispatches WHERE state='pending_prepare' ORDER BY id LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(id) = id else { return Ok(None) };
    let changed = c.execute(
        "UPDATE wechat_mp_dispatches SET state='preparing',prepare_started=?1,updated_at=?1 WHERE id=?2 AND state='pending_prepare'",
        params![now(), id],
    )?;
    Ok((changed > 0).then_some(id))
}

fn ensure_prepare_worker(app: &Arc<App>) {
    if cfg!(test) {
        return;
    }
    if let Ok(c) = connection(&app.db) {
        let _ = recover_stale_prepares(&c);
        match start_one_prepare(&c) {
            Ok(Some(id)) => {
                PREPARE_INFLIGHT.fetch_add(1, Ordering::SeqCst);
                let worker = app.clone();
                if let Err(error) = thread::Builder::new()
                    .name(format!("wechat-mp-prepare-{id}"))
                    .spawn(move || prepare_dispatch(worker, id))
                {
                    PREPARE_INFLIGHT.fetch_sub(1, Ordering::SeqCst);
                    update_prepare_failure(&app.db, id, &format!("准备线程启动失败：{error}"));
                }
            }
            Ok(None) => {}
            Err(error) => eprintln!("公众号草稿准备扫描失败：{error:#}"),
        }
    }
}

fn maintain(app: &Arc<App>) {
    if let Ok(c) = connection(&app.db) {
        if let Err(error) = expire_leases(&c).and_then(|_| recover_stale_prepares(&c)) {
            eprintln!("公众号分发租约维护失败：{error:#}");
        }
    }
    ensure_prepare_worker(app);
}

fn claim_job(c: &mut Connection) -> ApiResult<Value> {
    let route = route_status(c);
    if route["ready"] != true {
        return Ok(json!({"job":null,"waiting_reason":"browser_route_not_ready","browser_route":route}));
    }
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(crate::ApiError::from)?;
    let id: Option<i64> = tx
        .query_row(
            "SELECT id FROM wechat_mp_dispatches WHERE state='queued' AND channel='chrome_session' ORDER BY id LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(crate::ApiError::from)?;
    let Some(id) = id else {
        tx.commit().map_err(crate::ApiError::from)?;
        return Ok(json!({"job":null,"login_probe":true,"browser_route":route}));
    };
    let lease = format!("wxmp-{}-{}", Utc::now().timestamp_nanos_opt().unwrap_or_default(), std::process::id());
    let expires = (Utc::now() + chrono::Duration::seconds(LEASE_SECONDS)).to_rfc3339();
    tx.execute(
        "UPDATE wechat_mp_dispatches SET state='claimed',lease=?1,lease_expires=?2,last_progress=NULL,updated_at=?3 WHERE id=?4 AND state='queued'",
        params![lease, expires, now(), id],
    )
    .map_err(crate::ApiError::from)?;
    let row = load_dispatch(&tx, id).map_err(crate::ApiError::from)?.context("领取后读取失败")?;
    tx.commit().map_err(crate::ApiError::from)?;
    let payload = match read_payload(&row) {
        Ok(payload) => payload,
        Err(error) => {
            let message = format!("投递包读取或复核失败：{error:#}");
            let _ = c.execute(
                "UPDATE wechat_mp_dispatches SET state='failed',error=?1,lease=NULL,lease_expires=NULL,updated_at=?2,finished_at=?2 WHERE id=?3",
                params![message, now(), id],
            );
            return Err(conflict(&message));
        }
    };
    let images = payload["images"].as_array().cloned().unwrap_or_default();
    let asset_url = |key: &str| format!("/api/wechat-mp/assets/{id}/{key}");
    Ok(json!({
        "job":{
            "id":id,
            "lease":lease,
            "kind":"wechat_mp_article_draft",
            "day":row.day,"fact":row.fact,"rev":row.rev,
            "title":payload["title"],"author":payload["author"],"digest":payload["digest"],
            "source_url":payload["source_url"],"html":payload["html"],
            "existing_appmsgid":row.appmsgid,
            "cover":{
                "key":"cover","src":payload["cover"]["src"],"mime":payload["cover"]["mime"],
                "sha256":payload["cover"]["sha256"],"bytes":payload["cover"]["bytes"],
                "url":asset_url("cover")
            },
            "images":images.iter().map(|img|json!({
                "key":img["key"],"src":img["src"],"mime":img["mime"],"sha256":img["sha256"],"bytes":img["bytes"],
                "url":asset_url(img["key"].as_str().unwrap_or_default())
            })).collect::<Vec<_>>(),
            "image_count":images.len()
        },
        "browser_route":route
    }))
}

fn record_transport_finish(c: &mut Connection, req: &Value) -> ApiResult<Value> {
    let id = req["id"].as_i64().unwrap_or_default();
    let lease = req["lease"].as_str().unwrap_or_default();
    let state = req["state"].as_str().unwrap_or_default();
    if id <= 0 || lease.is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "finish 缺少 id/lease"));
    }
    // 成功落账前重新校验磁盘投递包。文件 IO 必须发生在 Immediate 写事务外；
    // 租约归属仍在事务内复核，防止过期/并发执行伪造 finish。
    if state == "draft_ready" {
        let row = load_dispatch(c, id).map_err(crate::ApiError::from)?.context("公众号分发行不存在")?;
        read_payload(&row).map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("finish 前投递包复核失败：{e:#}")))?;
    }
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(crate::ApiError::from)?;
    let Some(row) = load_dispatch(&tx, id).map_err(crate::ApiError::from)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "公众号分发行不存在"));
    };
    if row.lease.as_deref() != Some(lease) || !matches!(row.state.as_str(), "claimed" | "running") {
        return Err(conflict("租约不存在、过期或不属于本次执行"));
    }
    match state {
        "login_required" => {
            let error = req["error"].as_str().unwrap_or("公众号登录态失效，需要在受管 Chrome 扫码登录");
            let detail = req["login"].clone();
            record_login(&tx, false, "", "", &json!({"reason":"login_required","detail":detail}))?;
            tx.execute(
                "UPDATE wechat_mp_dispatches SET state='login_required',login_required=1,error=?1,receipt_json=?2,
                 lease=NULL,lease_expires=NULL,updated_at=?3,finished_at=?3 WHERE id=?4",
                params![error, req["receipt"].to_string(), now(), id],
            )
            .map_err(crate::ApiError::from)?;
            let _ = browser_work::record_observed_stop(
                &tx,
                "wechat-mp",
                id,
                "login",
                LANE,
                "wechat_mp",
                "微信公众号登录墙",
                &json!({"observed":"mp.weixin.qq.com","error":error,"detail":detail}),
            );
        }
        "failed" => {
            let error = req["error"].as_str().unwrap_or("公众号草稿投递失败");
            if error.trim().is_empty() || error.chars().count() > 1200 {
                return Err(invalid(StatusCode::BAD_REQUEST, "failed error 形状无效"));
            }
            tx.execute(
                "UPDATE wechat_mp_dispatches SET state='failed',error=?1,receipt_json=?2,
                 lease=NULL,lease_expires=NULL,updated_at=?3,finished_at=?3 WHERE id=?4",
                params![error, req["receipt"].to_string(), now(), id],
            )
            .map_err(crate::ApiError::from)?;
        }
        "draft_ready" => {
            let appmsgid = req["appmsgid"].as_str().unwrap_or_default().trim();
            if appmsgid.is_empty() || appmsgid.len() > 128 || !appmsgid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
                return Err(invalid(StatusCode::BAD_REQUEST, "appmsgid 形状无效"));
            }
            if let Some(existing) = row.appmsgid.as_deref() {
                if existing != appmsgid {
                    return Err(conflict("幂等冲突：同一 (day,fact,rev) 回读了不同的 appmsgid，已拒绝覆盖"));
                }
            }
            let draft_url = req["draft_url"].as_str().unwrap_or_default();
            if !draft_url.starts_with("https://mp.weixin.qq.com/") || !draft_url.contains("appmsgid=") {
                return Err(invalid(StatusCode::BAD_REQUEST, "draft_url 必须是公众号草稿编辑链接"));
            }
            let receipt = &req["receipt"];
            let readback = &receipt["readback"];
            let valid = receipt["cover_uploaded"] == true
                && receipt["inline_images_uploaded"].as_i64().unwrap_or(-1) == row.image_count
                && readback["found"] == true
                && readback["title_matches"] == true
                && readback["cover_present"] == true
                && readback["missing_images"].as_array().is_some_and(|rows| rows.is_empty())
                && readback["local_image_residue"].as_array().is_some_and(|rows| rows.is_empty());
            if !valid {
                return Err(invalid(
                    StatusCode::BAD_REQUEST,
                    "草稿回读校验不足：封面/正文图上传计数、标题与草稿详情必须全部命中",
                ));
            }
            tx.execute(
                "UPDATE wechat_mp_dispatches SET state='draft_ready',appmsgid=?1,draft_url=?2,error=NULL,login_required=0,
                 receipt_json=?3,lease=NULL,lease_expires=NULL,updated_at=?4,finished_at=?4 WHERE id=?5",
                params![appmsgid, draft_url, receipt.to_string(), now(), id],
            )
            .map_err(crate::ApiError::from)?;
        }
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "finish state 无效")),
    }
    let row = load_dispatch(&tx, id).map_err(crate::ApiError::from)?.context("finish 后读取失败")?;
    let view = dispatch_view(&row);
    let _ = browser_work::event(
        &tx,
        id,
        "wechat-mp-dispatch-finish",
        &json!({"state":row.state,"appmsgid":row.appmsgid,"error":row.error}).to_string(),
    );
    tx.commit().map_err(crate::ApiError::from)?;
    Ok(json!({"ok":true,"dispatch":view}))
}

fn transport_progress(c: &mut Connection, req: &Value) -> ApiResult<Value> {
    let id = req["id"].as_i64().unwrap_or_default();
    let lease = req["lease"].as_str().unwrap_or_default();
    let message = req["message"].as_str().unwrap_or_default().trim();
    if id <= 0 || lease.is_empty() || message.is_empty() || message.chars().count() > 300 {
        return Err(invalid(StatusCode::BAD_REQUEST, "progress 形状无效"));
    }
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(crate::ApiError::from)?;
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM wechat_mp_dispatches WHERE id=?1 AND lease=?2 AND state IN ('claimed','running'))",
            params![id, lease],
            |r| r.get(0),
        )
        .map_err(crate::ApiError::from)?;
    if !exists {
        return Err(conflict("租约不存在、过期或不属于本次执行"));
    }
    tx.execute(
        "UPDATE wechat_mp_dispatches SET state='running',last_progress=?1,updated_at=?2 WHERE id=?3",
        params![message, now(), id],
    )
    .map_err(crate::ApiError::from)?;
    tx.commit().map_err(crate::ApiError::from)?;
    Ok(json!({"ok":true}))
}

pub(crate) async fn transport(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    extension_jobs::host_or_paired(&app, &h)?;
    maintain(&app);
    let action = req["action"].as_str().unwrap_or_default();
    let mut c = connection(&app.db)?;
    match action {
        "next" => Ok(Json(claim_job(&mut c)?)),
        "progress" => Ok(Json(transport_progress(&mut c, &req)?)),
        "finish" => Ok(Json(record_transport_finish(&mut c, &req)?)),
        "login_probe" => {
            let probe = &req["probe"];
            let logged = probe["logged_in"].as_bool().unwrap_or(false);
            let account = probe["account_name"].as_str().unwrap_or_default();
            let user = probe["user_name"].as_str().unwrap_or_default();
            record_login(&c, logged, account, user, probe)?;
            Ok(Json(json!({"ok":true,"login":login_view(&c)?})))
        }
        _ => Err(invalid(StatusCode::BAD_REQUEST, "未知公众号 transport action")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("ym-wxmp-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root.join("ops.sqlite3")
    }

    fn seeded(tag: &str) -> (crate::pool::Conn, PathBuf) {
        let db = test_db(&format!("seeded-{tag}"));
        let c = connection(&db).unwrap();
        schema(&c).unwrap();
        crate::x_dispatch::schema(&c).unwrap();
        c.execute(
            "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES('2026-12-28','F-1','x_article','X 长文编辑','{}')",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES('2026-12-28','F-1','x_article',3,'测试长文标题','正文',?1)",
            [now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,payload,post,updated)
             VALUES(91,'2026-12-28','F-1','x_article',3,'fp','actor','@ymtuanlive','direct:article-workbench','profile','https://x.com',?1,?1,'published','{}','200001',?1)",
            [now()],
        )
        .unwrap();
        (c, db)
    }

    #[test]
    fn config_never_exposes_secret_and_candidates_are_idempotent() {
        let (mut c, _) = seeded("case");
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        tx.execute(
            "UPDATE wechat_mp_config SET app_id='appid',app_secret='super-secret',author='羊毛团' WHERE id=1",
            [],
        )
        .unwrap();
        let view = config_view(&tx).unwrap();
        assert_eq!(view["app_secret_configured"], true);
        assert!(view.get("app_secret").is_none());
        let inserted = insert_dispatch(&tx, "2026-12-28", "F-1", 3, 91, "https://x.com/ymtuanlive/status/200001", "fp", "测试长文标题", "chrome_session").unwrap();
        assert!(inserted);
        let again = insert_dispatch(&tx, "2026-12-28", "F-1", 3, 91, "https://x.com/ymtuanlive/status/200001", "fp", "测试长文标题", "chrome_session").unwrap();
        assert!(!again);
        tx.commit().unwrap();
        let rows = candidates(&c).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["enqueueable"], false);
        assert_eq!(rows[0]["dispatch_state"], "pending_prepare");
    }

    #[test]
    fn auto_enqueue_respects_switch_and_unique_key() {
        let (c, _) = seeded("auto");
        assert!(auto_enqueue_after_x_publish(&c, "2026-12-28", "F-1", 91, 3, "fp", "https://x.com/ymtuanlive/status/200001").unwrap());
        assert!(!auto_enqueue_after_x_publish(&c, "2026-12-28", "F-1", 91, 3, "fp", "https://x.com/ymtuanlive/status/200001").unwrap());
        c.execute("UPDATE wechat_mp_config SET auto_enqueue=0 WHERE id=1", []).unwrap();
        assert!(!auto_enqueue_after_x_publish(&c, "2026-12-28", "F-1", 91, 3, "fp", "https://x.com/ymtuanlive/status/200001").unwrap());
    }

    #[test]
    fn payload_validation_rejects_style_embeds_and_bad_title() {
        let base = json!({
            "schema":"yangmao.wechat_mp_article.v1","title":"有效标题","html":"<section style=\"x\">正文</section>",
            "cover":{"width":900,"height":383,"color":{"colorful":true}},
            "images":[{"color":{"colorful":true}}]
        });
        validate_payload(&base).unwrap();
        let mut long = base.clone();
        long["title"] = json!("长".repeat(65));
        assert!(validate_payload(&long).unwrap_err().to_string().contains("64"));
        let mut styled = base.clone();
        styled["html"] = json!("<style>x</style><section style=\"x\">正文</section>");
        assert!(validate_payload(&styled).is_err());
        let mut embed = base.clone();
        embed["html"] = json!("<section style=\"x\">![[images/a.png]]</section>");
        assert!(validate_payload(&embed).is_err());
        let mut no_cover = base.clone();
        no_cover["cover"] = Value::Null;
        assert!(validate_payload(&no_cover).unwrap_err().to_string().contains("封面"));
        let mut bad_ratio = base.clone();
        bad_ratio["cover"]["width"] = json!(900);
        bad_ratio["cover"]["height"] = json!(900);
        assert!(validate_payload(&bad_ratio).unwrap_err().to_string().contains("21:9"));
        let mut gray_cover = base.clone();
        gray_cover["cover"]["color"] = json!({"colorful":false});
        assert!(validate_payload(&gray_cover).unwrap_err().to_string().contains("黑白线稿"));
        let mut legacy_cover = base.clone();
        legacy_cover["cover"] = json!({"width":900,"height":383});
        assert!(validate_payload(&legacy_cover).is_err());
        let mut gray_batch = base.clone();
        gray_batch["images"] = json!([{"color":{"colorful":false}},{"color":{"colorful":false}}]);
        assert!(validate_payload(&gray_batch).unwrap_err().to_string().contains("整批正文配图"));
        let mut mixed_batch = base.clone();
        mixed_batch["images"] = json!([{"color":{"colorful":false}},{"color":{"colorful":true}}]);
        validate_payload(&mixed_batch).unwrap();
    }



    fn seed_package_output(db: &Path) {
        let dir = db.parent().unwrap().join("wechat-mp-out").join("2026-12-28").join("F-1").join("3");
        fs::create_dir_all(&dir).unwrap();
        let cover = b"cover";
        let image = b"image";
        fs::write(dir.join("cover.png"), cover).unwrap();
        fs::write(dir.join("image.png"), image).unwrap();
        fs::write(dir.join("wechat-article.html"), "<section style=\"x\">正文</section>").unwrap();
        fs::write(
            dir.join("wechat-payload.json"),
            serde_json::to_string_pretty(&json!({
                "schema":"yangmao.wechat_mp_article.v1",
                "title":"测试长文标题",
                "author":"羊毛团",
                "digest":"摘要",
                "source_url":"https://x.com/ymtuanlive/status/200001",
                "html":"<section style=\"x\"><img src=\"images/a.png\"></section>",
                "cover":{"key":"cover","src":"images/cover.png","package_file":"cover.png","sha256":sha256_bytes(cover),"bytes":cover.len(),"mime":"image/png","width":900,"height":383,"color":{"colorful":true,"colorful_fraction":0.9,"mean_saturation":0.6}},
                "images":[{"key":"img1","src":"images/a.png","package_file":"image.png","sha256":sha256_bytes(image),"bytes":image.len(),"mime":"image/png","color":{"colorful":true,"colorful_fraction":0.8,"mean_saturation":0.5}}]
            })).unwrap(),
        ).unwrap();
    }

    fn seed_claimed_row(c: &crate::pool::Conn, db: &Path) {
        let payload = db.parent().unwrap().join("wechat-mp-out").join("2026-12-28").join("F-1").join("3").join("wechat-payload.json");
        c.execute(
            "INSERT INTO wechat_mp_dispatches(day,fact,rev,x_task,fingerprint,title,image_count,state,channel,payload_path,lease,lease_expires,created_at,updated_at)
             VALUES('2026-12-28','F-1',3,91,'fp','测试长文标题',1,'claimed','chrome_session',?2,'lease','2999-01-01T00:00:00+00:00',?1,?1)",
            params![now(), payload.to_string_lossy().to_string()],
        )
        .unwrap();
    }

    fn finish_request(receipt: Value) -> Value {
        json!({
            "id":1,
            "lease":"lease",
            "state":"draft_ready",
            "appmsgid":"100001",
            "draft_url":"https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=100001",
            "receipt":receipt
        })
    }

    #[test]
    fn finish_rejects_success_without_valid_readback() {
        let (mut c, db) = seeded("finish-invalid");
        seed_package_output(&db);
        seed_claimed_row(&c, &db);
        let err = record_transport_finish(
            &mut c,
            &finish_request(json!({
                "cover_uploaded":true,
                "inline_images_uploaded":1,
                "readback":{"found":true,"title_matches":false,"cover_present":true,"missing_images":[],"local_image_residue":[]}
            })),
        )
        .unwrap_err();
        assert!(format!("{err:?}").contains("草稿回读校验不足"));
    }

    #[test]
    fn finish_rejects_success_with_local_image_residue() {
        let (mut c, db) = seeded("finish-local-residue");
        seed_package_output(&db);
        seed_claimed_row(&c, &db);
        let err = record_transport_finish(
            &mut c,
            &finish_request(json!({
                "cover_uploaded":true,
                "inline_images_uploaded":1,
                "readback":{"found":true,"title_matches":true,"cover_present":true,"missing_images":[],"local_image_residue":["images/a.png"]}
            })),
        )
        .unwrap_err();
        assert!(format!("{err:?}").contains("草稿回读校验不足"));
    }

    #[test]
    fn finish_success_requires_receipt_and_updates_draft_identity() {
        let (mut c, db) = seeded("finish-valid");
        seed_package_output(&db);
        seed_claimed_row(&c, &db);
        let receipt = json!({
            "cover_uploaded":true,
            "inline_images_uploaded":1,
            "readback":{"found":true,"title_matches":true,"cover_present":true,"missing_images":[],"local_image_residue":[]}
        });
        record_transport_finish(&mut c, &finish_request(receipt)).unwrap();
        let row = load_dispatch(&c, 1).unwrap().unwrap();
        assert_eq!(row.state, "draft_ready");
        assert_eq!(row.appmsgid.as_deref(), Some("100001"));
        assert!(row.lease.is_none());
    }

    #[test]
    fn lease_expiry_returns_claimed_row_to_queue() {
        let (c, _) = seeded("lease");
        c.execute(
            "INSERT INTO wechat_mp_dispatches(day,fact,rev,x_task,fingerprint,title,state,lease,lease_expires,created_at,updated_at)
             VALUES('2026-12-28','F-1',3,91,'fp','测试','claimed','lease','2000-01-01T00:00:00+00:00',?1,?1)",
            [now()],
        )
        .unwrap();
        expire_leases(&c).unwrap();
        let row = load_dispatch(&c, 1).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.lease.is_none());
    }
}
