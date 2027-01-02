mod article_delivery;
mod article_markdown;
mod article_repair;
mod article_shell;
mod article_transport;
mod md5hex;
mod serve_singleton;
mod x_post_metrics;
mod daily_script;
mod daily_production;
mod daily_video_publish;
mod writing_source;
mod writer_assets;
mod tx_meter;
mod tx_watchdog;
mod x_dispatch;
mod browser_work;
mod browser_routing;
mod extension_jobs;
mod calendar;
mod creative_plan;
mod writer_intake_gate;
mod intake_closeout;
mod checks;
mod content_gates;
mod external_task_results;
mod x_thread;
mod x_thread_transport;
mod firefox_identity;
mod firefox_observer;
mod growth_policy;
mod task_parameters;
mod growth_observation;
mod handoff;
mod handoff_notifications;
mod workbench_webhooks;
mod website_blog;
mod wechat_mp;
mod import;
mod insights;
mod jobs;
mod layout;
mod pool;
mod manual_x;
mod morning_public;
mod morning_round;
mod morning_overview;
mod morning_schedule;
mod morning_x;
mod morning_w1;
mod w1_render;
mod w1_opening;
mod w1_control;
mod workbench_host;
mod installed;
mod installed_version;
mod plugin_host;
mod rollback;
mod update;
mod video_x;
mod video_creator;
mod video_delivery_lookup;
mod prefill;
mod process;
mod process_priority;
mod public_read;
mod publish_closeout;
mod publish_work;
mod relationship;
mod relationship_parity;
mod relationship_schedule;
mod review;
mod shop_price_sentinel;
mod social_cards;
mod social_overview;
mod task_admin;
mod timeline;
mod topics;
mod video_metrics;
mod window;
mod work_handoffs;
mod writing_handoff;
mod effect_metrics;
mod x_edge;
mod x_read_scan;
mod x_source;

use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::Bytes,
    extract::{Path as Route, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get,post,put},
    Json, Router,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    net::{SocketAddrV4, TcpStream},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

#[derive(Clone)]
pub(crate) struct App {
    db: PathBuf,
    assets: PathBuf,
    docs: PathBuf,
    reader: PathBuf,
    port: u16,
    daily: bool,
    host_control: Option<PathBuf>,
    task_clock: bool,
    video_clock: bool,
    video_bili_chrome: bool,
    video_x_live: bool,
    video_creator_live: bool,
    growth_observer: bool,
    relationship_legacy_baseline: bool,
    x_dispatch_fixture: bool,
    x_short_live: bool,
    w1: morning_w1::Execution,
    w1_busy: Arc<std::sync::atomic::AtomicBool>,
    forum_w2_native: bool,
    round_source_busy: Arc<std::sync::atomic::AtomicBool>,
    firefox_observer: Option<firefox_observer::Config>,
    observed_firefox: Arc<std::sync::Mutex<std::collections::HashMap<i64, firefox_observer::Observer>>>,
    shared_metrics: Arc<std::sync::Mutex<std::collections::HashMap<String, firefox_observer::SharedMetricsObserver>>>,
    observation_clock: Option<chrono::DateTime<chrono::Utc>>,
    plugin_root: PathBuf,
    plugin_runtime: plugin_host::Runtime,
    isolated_api: bool,
    installed: Option<installed::Bundle>,
    reader_bundle: Option<installed::Bundle>,
    updater: Option<Arc<update::Updater>>,
}

impl App {
    fn observation(&self) -> publish_work::Observation {
        match self.observation_clock {
            Some(at) => publish_work::Observation::fixed(at),
            None => publish_work::Observation::live(),
        }
    }
}

// 写泳道判定（2026-12-19 长文发布链修复）：POST /api/article-shell 是唯一
// 「POST 但零 DB 写」的端点——SLOT/packet 在进程内、proof/intent 是文件、
// snapshot/intent/pairing 全是 SELECT。让它走写泳道只会排在 max=1 写连接
// 后面，20s 请求死亡线先到就 500，而 spawn_blocking 孤儿仍会把 run 放进
// SLOT：CLI 报 transport 失败、扩展照常 next 领取发布（task 3541/3542
// 实证）。按读请求对待：读池连接 + 无请求级死亡线，与 GET 同等待遇。
fn write_lane(method: axum::http::Method, path: &str) -> bool {
    if matches!(method, axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS) {
        return false;
    }
    !(matches!(method, axum::http::Method::POST) && path == "/api/article-shell")
}

// 8774 周期性全局冻结的根因修复（站长 2026-12-06 定性必修）：
// rusqlite 是同步 API，过去直接在 axum handler（tokio worker 线程）里执行。
// 写事务全部是 BEGIN IMMEDIATE，拿不到写锁的写者在 worker 上同步停等最长
// busy_timeout 5 秒；时钟每秒七件套、扩展 30 秒轮询和人工写入叠加时，
// worker 线程被停等占满，连零数据库的静态资产也冻结 4-6 秒。
// 这道中间件把全部请求移到 spawn_blocking 中驱动——脱离 runtime worker，
// 写者停等只发生在可扩容的 blocking 池里，worker 始终有空闲线程调度读与静态资产。
//
// 2026-12-18 高性能写泳道：HTTP 写请求在 spawn_blocking 内标记写角色，
// 与时钟线程共同使用 max=1 写池。请求等待发生在连接池，不占 Tokio worker、
// 不占读池连接，也不需要额外的全局信号量；读请求始终使用独立读池。
async fn blocking_write_gate(State(_app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let is_write = write_lane(method.clone(), &path);
    // 不再在整个 HTTP 请求外层持有全局闸门。写请求在 blocking 线程内
    // 标记 HTTP_WRITE_ROLE，数据库连接因此直接取单写池（max=1），由
    // SQLite/写池完成真正的短事务串行化；读池不会被等待中的写请求抽干。
    let handle = tokio::runtime::Handle::current();
    // 读请求路径：不进死亡线（读不写锁、不存在写事务卡死形状），行为同原。
    if !is_write {
        let driven = tokio::task::spawn_blocking(move || handle.block_on(next.run(request))).await;
        return match driven {
            Ok(response) => response,
            Err(join) => {
                eprintln!("请求驱动线程异常退出：{join}");
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        };
    }
    // Queueing, handler execution and existing busy retries share one budget.
    // Only the watchdog can interrupt a writer, and only its current borrower.
    let deadline = tx_watchdog::deadline();
    let drive_start = std::time::Instant::now();
    let drive_method = method.clone();
    let drive_path = path.clone();
    let write_drive = async move {
        let (parts, body) = request.into_parts();
        let body_bytes = match axum::body::to_bytes(body, 24 * 1024 * 1024).await {
            Ok(b) => Some(b),
            Err(_) => None,
        };
        let Some(body_bytes) = body_bytes else {
            return Ok((StatusCode::PAYLOAD_TOO_LARGE, axum::body::Body::empty()).into_response());
        };
        const MAX_BUSY_RETRIES: u32 = 3;
        let mut attempt: u32 = 0;
        loop {
            let req = Request::from_parts(parts.clone(), axum::body::Body::from(body_bytes.clone()));
            let next_clone = next.clone();
            let h = handle.clone();
            let operation = format!("{} {}", drive_method, drive_path);
            let result = tokio::task::spawn_blocking(move || {
                pool::with_deadline(Some(drive_start + deadline), || {
                    let _http_write_role = pool::enter_http_write_role(operation);
                    h.block_on(next_clone.run(req))
                })
            }).await;
            // busy 判定需要读响应体：500 + 错误体含 rusqlite busy 哨兵
            // （哨兵在 From<anyhow::Error> for ApiError 转换处写入）。
            match result {
                Ok(resp) => {
                    if resp.status() == StatusCode::INTERNAL_SERVER_ERROR {
                        let (rparts, rbody) = resp.into_parts();
                        let rbytes = axum::body::to_bytes(rbody, 64 * 1024).await.unwrap_or_default();
                        let text = String::from_utf8_lossy(&rbytes);
                        let busy = text.contains("sqlite-busy");
                        if busy && attempt < MAX_BUSY_RETRIES {
                            attempt += 1;
                            // held_ms 实耗=从首次进闸到此刻（含失败尝试的 busy_timeout
                            // 旋转），合成值不可比。record_slow 无阈值必落。
                            crate::tx_meter::record_slow(format!("http_write.busy_retry {} {}", drive_method, drive_path), drive_start.elapsed().as_millis());
                            tokio::time::sleep(std::time::Duration::from_millis(600 * attempt as u64)).await;
                            continue;
                        }
                        // 非 busy 或重试耗尽：原样重建响应返回
                        break Ok(Response::from_parts(rparts, axum::body::Body::from(rbytes)));
                    }
                    break Ok(resp);
                }
                Err(join) => break Err(join),
            }
        }
    };
    let driven = match tokio::time::timeout(deadline, write_drive).await {
        Ok(d) => d,
        Err(_) => {
            crate::tx_meter::record_slow(
                format!("http_write.timeout {} {}", method, path),
                drive_start.elapsed().as_millis(),
            );
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({
                "error": "本地写入超时，结果待核。请先查原单，勿重复提交。",
            }))).into_response();
        }
    };
    match driven {
        Ok(response) => response,
        Err(join) => {
            eprintln!("请求驱动线程异常退出：{join}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn daily_root() -> &'static Path {
    Path::new(option_env!("YANGMAO_DAILY_BUILD_ROOT").unwrap_or(env!("CARGO_MANIFEST_DIR")))
}

fn daily_database(db: &Path) -> bool {
    // 测试豁免(站长 12-14 裁定):cfg(test) 下不校验路径同一性——测试夹具库
    // 在临时独立路径,不再依赖「库必须在 manifest state 目录」这个巧合,
    // 也保证主仓跑 cargo test 绝不触碰在产 state/ops.sqlite3。
    #[cfg(test)]
    { let _ = db; return true; }
    #[cfg(not(test))]
    {
    fn identity(path: &Path) -> Option<PathBuf> {
        path.canonicalize().ok().or_else(|| Some(path.parent()?.canonicalize().ok()?.join(path.file_name()?)))
    }
    let daily = daily_root().join("state/ops.sqlite3");
    identity(db).zip(identity(&daily)).is_some_and(|(active, expected)| active == expected)
    }
}

// 连接开闭频率计数：SQL 级探针的定罪钥匙（发作期连接风暴假设）。
// 纯遥测，不改任何行为；api_day 按请求记增量，分钟级速率由外部对时戳归并。
static CONN_OPENS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn connection(db: &Path) -> Result<pool::Conn> {
    if let Some(dir) = db.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    // All callers share the same per-database pools.
    let c = pool::connect(db)?;
    CONN_OPENS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    // 2026-12-12 写锁风暴修复：schema DDL（CREATE/ALTER/PRAGMA）只在进程内首次
    // 连接时执行一次。此前每次连接——包括纯读端点——都重放全部 DDL 批次，
    // DDL 需要写锁，读端点因此挤进写者队伍，与 r29 影子 tick 的慢盘 IO 事务
    // 叠加后 API 批量 500（busy_timeout 打满）。schema 变更必随部署重启生效，
    // 进程内一次执行与原语义等价。失败时重试下一次连接（不放行半成品）。
    use std::sync::{Mutex, OnceLock};
    static SCHEMA_DONE: OnceLock<Mutex<std::collections::BTreeSet<std::path::PathBuf>>> = OnceLock::new();
    let schema_done = SCHEMA_DONE.get_or_init(|| Mutex::new(std::collections::BTreeSet::new()));
    let key = db.canonicalize().unwrap_or_else(|_| db.to_path_buf());
    // Hold the per-database initialization guard through the DDL itself.  The
    // previous check-then-mark released the mutex before running migrations,
    // so the first burst of concurrent requests all replayed CREATE/ALTER DDL
    // and contended for SQLite's write lock at startup.
    let mut schema_guard = schema_done.lock().unwrap();
    // 每个 `:memory:` 连接都是独立数据库，不能复用文件库的一次性 schema
    // 标记；否则并行单测拿到新连接时会缺少 snapshots 等表。
    if db != Path::new(":memory:") && schema_guard.contains(&key) {
        return Ok(c);
    }
    c.execute_batch("PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS snapshots(day TEXT PRIMARY KEY, body TEXT NOT NULL, rev INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS drafts(day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL,
          owner TEXT NOT NULL, fact_snapshot TEXT NOT NULL, PRIMARY KEY(day,fact,channel));
        CREATE TABLE IF NOT EXISTS draft_versions(day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL,
          rev INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, saved_at TEXT NOT NULL,
          PRIMARY KEY(day,fact,channel,rev), FOREIGN KEY(day,fact,channel) REFERENCES drafts(day,fact,channel));")?;
    // 独立稿号：同一来源可铸多张稿，键不透明，来源关联是独立的两列。
    // SQLite 没有 ADD COLUMN IF NOT EXISTS，先查 pragma 再迁；存量旧稿
    // 这两列为 NULL，语义等价于 source_day=day、source_key=fact，不需要回填。
    {
        let mut existing = std::collections::BTreeSet::new();
        let mut pragma = c.prepare("PRAGMA table_info(drafts)")?;
        let columns = pragma.query_map([], |r| r.get::<_, String>(1))?;
        for name in columns {
            existing.insert(name?);
        }
        drop(pragma);
        for (column, ddl) in [
            ("source_day", "ALTER TABLE drafts ADD COLUMN source_day TEXT"),
            ("source_key", "ALTER TABLE drafts ADD COLUMN source_key TEXT"),
        ] {
            if !existing.contains(column) {
                c.execute_batch(ddl)?;
            }
        }
    }
    jobs::schema(&c)?;
    browser_work::schema(&c)?;
    x_dispatch::schema(&c)?;
    extension_jobs::schema(&c)?;
    morning_round::x_lists::intake_schema(&c)?;
    morning_round::x_shadow::shadow_schema(&c)?;
    morning_round::forum_reddit::schema(&c)?;
    x_read_scan::schema(&c)?;
    x_thread::schema(&c)?;
    article_repair::schema(&c)?;
    article_transport::schema(&c)?;
    x_post_metrics::schema(&c)?;
    browser_routing::schema(&c)?;
    review::schema(&c)?;
    layout::schema(&c)?;
    article_markdown::schema(&c)?;
    manual_x::schema(&c)?;
    calendar::schema(&c)?;
    creative_plan::schema(&c)?;
    intake_closeout::schema(&c)?;
    topics::schema(&c)?;
    handoff::schema(&c)?;
    morning_public::schema(&c)?;
    morning_round::schema(&c)?;
    task_parameters::schema(&c)?;
    morning_w1::schema(&c)?;
    w1_render::schema(&c)?;
    morning_schedule::schema(&c)?;
    morning_x::schema(&c)?;
    work_handoffs::schema(&c)?;
    writing_handoff::schema(&c)?;
    workbench_webhooks::schema(&c)?;
    shop_price_sentinel::schema(&c)?;
    social_cards::schema(&c)?;
    website_blog::schema(&c)?;
    relationship::schema(&c)?;
    relationship_schedule::schema(&c)?;
    growth_policy::schema(&c)?;
    growth_observation::schema(&c)?;
    video_metrics::schema(&c)?;
    video_x::schema(&c)?;
    daily_video_publish::schema(&c)?;
    wechat_mp::schema(&c)?;
    task_admin::schema(&c)?;
    schema_guard.insert(key);
    Ok(c)
}

pub(crate) fn connection_read(db: &Path) -> Result<pool::Conn> {
    if let Some(dir) = db.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    let c = pool::connect_read(db)?;
    CONN_OPENS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    Ok(c)
}

/// 快照落库前把 P-/C- 卡号归一成去掉首尾空白的规范编号：池文件用
/// `### P-<日>-01 ｜ 标题` 写事实卡时，｜ 前的空格会被当成卡号尾随空白入台，
/// 之后按清单的无空格编号就找不到卡。归一幂等（不再是“每次都变”的 body，
/// `excluded.body<>snapshots.body` 的幂等判重语义不变）；去空白后同一编号
/// 出现多次说明两张卡撞号，整份快照拒写，绝不静默择一。
fn normalize_snapshot_ids(source: &mut Value) -> Result<()> {
    for key in ["facts", "candidates"] {
        let Some(rows) = source.get_mut(key).and_then(Value::as_array_mut) else {
            continue;
        };
        let mut seen = std::collections::BTreeSet::new();
        for row in rows.iter_mut() {
            let Some(id) = row.get("id").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let trimmed = id.trim();
            ensure!(!trimmed.is_empty(), "快照 {key} 含空卡号");
            ensure!(
                seen.insert(trimmed.to_owned()),
                "快照 {key} 去空白后卡号重复：{trimmed}；同一编号两张卡不能择一"
            );
            if trimmed != id {
                row["id"] = json!(trimmed);
            }
        }
    }
    Ok(())
}

fn put_snapshot(c: &Connection, date: &str, source: Value) -> Result<Value> {
    let mut source = source;
    normalize_snapshot_ids(&mut source)?;
    let tx = c.unchecked_transaction()?;
    let counts = source["counts"].clone();
    let n = tx.execute(
        "INSERT INTO snapshots VALUES (?1,?2,1)
      ON CONFLICT(day) DO UPDATE SET body=excluded.body,rev=snapshots.rev+1
      WHERE excluded.body<>snapshots.body",
        params![date, serde_json::to_string(&source)?],
    )?;
    let rev: i64 = tx.query_row("SELECT rev FROM snapshots WHERE day=?1", [date], |r| {
        r.get(0)
    })?;
    handoff::observe(&tx, date, rev, &source)?;
    tx.commit()?;
    Ok(json!({"date":date, "changed":n==1,"revision":rev,"counts":counts}))
}

fn day(c: &Connection, date: &str) -> Result<Option<Value>> {
    let dp = std::time::Instant::now();
    macro_rules! dseg { ($name:literal) => { eprintln!("[dayprobe] {} seg {} {}ms", date, $name, dp.elapsed().as_millis()) } }
    let result = c
        .query_row("SELECT body,rev FROM snapshots WHERE day=?1", [date], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?;
    dseg!("snapshots");
    let job = jobs::view(c, date)?;
    dseg!("jobs_view");
    let (mut v, rev) = match result {
        Some((raw, rev)) => (serde_json::from_str::<Value>(&raw)?, rev),
        None if morning_x::is_x(&job["mode"]) => (
            json!({"date":date,"planned":job["planned"],"started":job["started"],
            "complete":false,"selection_allowed":false,"collection_owner":if job["mode"]=="x_fixture"{"Rust X 名单回环演练"}else{"Rust X 名单独立实读"},
            "counts":{"x_unique_observed":job["x_receipt"]["window_unique"].as_u64().unwrap_or(0),
                "x_complete_lists":if job["x_receipt"]["list_complete"]==true{1}else{0},"x_expected_lists":6,
                "x_count_complete":false,"candidates":0,"facts":0,"pools_complete":false},
            "pools":[{"id":"主池","status":"missing"},{"id":"社区工具池","status":"missing"}],
            "stages":[{"id":"2082851520417255750","name":"X · AI 前沿","status":if job["x_receipt"]["list_complete"]==true{"complete"}else{"partial"},
                "window_unique":job["x_receipt"]["window_unique"],"reason":job["x_receipt"]["status"]["reason"]}],
            "candidates":[],"facts":[],"inbox":[],"work":[],"schedule":{"status":"missing","source":"","items":[]},
            "interaction":{"status":"missing","source":"","items":[]}}),0
        ),
        None if morning_public::is_public(&job["mode"]) => (
            json!({"date":date,"planned":job["planned"],"started":job["started"],
            "complete":false,"selection_allowed":false,"collection_owner":if job["mode"]=="public_fixture"{"Rust 静态来源回环演练"}
                else if job["mode"]=="public_observation" {"Rust 静态来源独立实读"}else{"Rust 静态来源切片"},
            "counts":{"x_unique_observed":0,"x_complete_lists":0,"x_expected_lists":6,"x_count_complete":false,
                "candidates":0,"facts":0,"pools_complete":false},
            "pools":[{"id":"主池","status":"missing"},{"id":"社区工具池","status":"missing"}],
            "stages":[{"id":"w1-static","name":"W1 静态来源","status":"partial","reason":"只收已登记范围；X、论坛、其余 W1 与 W2 未迁移"}],
            "candidates":[],"facts":[],"inbox":[],"work":[],"schedule":{"status":"missing","source":"","items":[]},
            "interaction":{"status":"missing","source":"","items":[]}}),
            0,
        ),
        None if morning_round::is_round(&job["mode"]) => (
            json!({"date":date,"planned":job["planned"],"started":job["started"],
                "collection_owner":"整班本机验收（非线上采集）","complete":false,"selection_allowed":false,
                "counts":{"x_unique_observed":0,"x_complete_lists":0,"x_expected_lists":6,"x_count_complete":false,
                    "candidates":0,"facts":0,"pools_complete":false},
                "pools":[{"id":"主池","status":"missing"},{"id":"社区工具池","status":"missing"}],
                "stages":[],"candidates":[],"facts":[],"inbox":[],"work":[],
                "schedule":{"status":"missing","source":"","items":[]},"interaction":{"status":"missing","source":"","items":[]}}),0),
        None if relationship_schedule::has_review_day(c,date)? || video_metrics::available(c,date)? || morning_w1::available(c,date)?
            || morning_round::native::available(c,date)? => (
            json!({"date":date,"planned":format!("{date}T07:30:00+08:00"),
                "collection_owner":"当日采集材料未入台",
                "complete":false,"selection_allowed":false,
                "counts":{"x_unique_observed":0,"x_complete_lists":0,"x_expected_lists":6,"x_count_complete":false,
                    "candidates":0,"facts":0,"pools_complete":false},
                "pools":[{"id":"主池","status":"missing"},{"id":"社区工具池","status":"missing"}],
                "stages":[],"candidates":[],"facts":[],"inbox":[],"work":[],
                "schedule":{"status":"missing","source":"","items":[]},"interaction":{"status":"missing","source":"","items":[]}}),0),
        None => return Ok(None),
    };
    v["revision"] = json!(rev);
    dseg!("pre_match_end");
    v["drafts"] = json!(drafts(c, date)?);
    dseg!("drafts");
    writing_source::inbox(&mut v,date);
    v["material_handoff"] = json!(handoff::read(c, date)?);
    v["relationship_inbox"] = json!(relationship_schedule::inbox(c, date)?);
    v["video_metrics"] = video_metrics::view(c,date)?;
    dseg!("mid_enrich");
    for j in v["video_metrics"]["jobs"].as_array().cloned().unwrap_or_default() {
        let gaps:Vec<_>=j["result"]["gaps"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        if !gaps.is_empty() {
            if let Some(items)=v["inbox"].as_array_mut() {
                items.push(json!({"id":format!("video-{}",j["slot"].as_str().unwrap_or("")),
                    "role":"采集","title":"视频归集待核","summary":gaps.join("；"),
                    "status":"仅归档试跑，现场未确认","fact_ids":[],"evidence":null}));
            }
        }
    }
    v["followups"] = json!(topics::followups(c, date)?);
    v["morning_job"] = job;
    let mut material = morning_public::materials(c, date)?;
    material.extend(morning_x::materials(c,date)?);
    material.extend(morning_round::materials(c,date)?);
    material.extend(morning_w1::materials(c,date)?);
    v["native_material"] = json!(material);
    dseg!("materials");
    morning_w1::inbox(c,date,&mut v)?;
    morning_round::native::inbox(c,date,&mut v)?;
    dseg!("inboxes_done");
    Ok(Some(v))
}

fn fact_source(c: &Connection, date: &str, fact: &str) -> Result<Option<Value>> {
    let raw = c
        .query_row("SELECT body FROM snapshots WHERE day=?1", [date], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let doc: Value = serde_json::from_str(&raw)?;
    Ok(doc["facts"]
        .as_array()
        .and_then(|rows| crate::writing_source::match_snapshot_card(rows, fact)))
}

fn drafts(c: &Connection, date: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        // 左连接：铸造出来还没写入首版的空槽（零版本）也必须出现在列表里，
        // 写手才能打开它写第一篇。空槽 revision=0、标题正文为空串。
        "SELECT d.fact,d.channel,d.owner,d.fact_snapshot,d.source_day,d.source_key,
        v.rev,v.title,v.body,v.saved_at
        FROM drafts d LEFT JOIN draft_versions v
          ON v.day=d.day AND v.fact=d.fact AND v.channel=d.channel
          AND v.rev=(SELECT max(q.rev) FROM draft_versions q
            WHERE q.day=d.day AND q.fact=d.fact AND q.channel=d.channel)
        WHERE d.day=?1 ORDER BY d.rowid",
    )?;
    let rows = q.query_map([date], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, Option<i64>>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, Option<String>>(8)?,
            r.get::<_, Option<String>>(9)?,
        ))
    })?;
    // slot_index：同一来源（source_day+source_key+channel）下按铸造顺序的第几篇。
    // 存量旧稿两列为 NULL，等价于 source_day=day、source_key=fact，与铸造的
    // 后续篇落在同一分组里——旧第一稿是 1 号槽，新铸的依 rowid 顺序排 2、3……
    let collected = rows.collect::<std::result::Result<Vec<_>, _>>().map_err(anyhow::Error::from)?;
    let mut slots: std::collections::HashMap<(String, String, String), i64> =
        std::collections::HashMap::new();
    collected.into_iter().map(|row| {
        let (fact,channel,owner,source,source_day,source_key,rev,title,body,at)=row;
        let rev=rev.unwrap_or(0);
        let title=title.unwrap_or_default();
        let body=body.unwrap_or_default();
        let at=at.unwrap_or_default();
        let effective_day=source_day.clone().unwrap_or_else(||date.to_string());
        let effective_key=source_key.clone().unwrap_or_else(||fact.clone());
        let group=(channel.clone(),effective_day.clone(),effective_key.clone());
        let index={
            let next=slots.get(&group).copied().unwrap_or(0)+1;
            slots.insert(group,next);
            next
        };
        let layout=layout::Layout::read(c,date,&fact,&channel,rev)?;
        let x_approve_gate=if channel=="x" {
            Some(review::x_short_approve_gate(c,&(date.to_string(),fact.clone(),channel.clone()),rev)?.json())
        } else {
            None
        };
        let source_value: Value = serde_json::from_str(&source)?;
        let slot_source = slot_source_json(&effective_day,&effective_key,&source_value);
        let mut row=json!({"fact":fact,"channel":channel,"owner":owner,"source":source_value,
            "revision":rev,"title":title,"body":body,"layout":layout,"saved_at":at,"status":"本地草稿",
            "slot_index":index,"slot_source":slot_source});
        if channel==x_thread::CHANNEL {
            row["segments"]=if rev==0 {json!([])} else {x_thread::draft_segments(&body)?};
        }
        if channel=="x"{
            row["attachment_ids"]=json!(layout.media_ids().collect::<Vec<_>>());
            row["x_approve_gate"]=x_approve_gate.unwrap_or(Value::Null);
        }
        Ok(row)
    }).collect()
}

type ApiResult<T> = std::result::Result<T, ApiError>;
#[derive(Debug)]
struct ApiError(StatusCode, String);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        eprintln!("{e:#}");
        if crate::pool::is_write_overload(&e) {
            return Self(StatusCode::SERVICE_UNAVAILABLE, e.to_string());
        }
        // sqlite-busy 哨兵（2026-12-13）：写闸门中间件按此标记决定是否重放
        // 请求。只对 rusqlite 锁竞争错误附加，其余错误文案保持原样——客户端
        // 看到的中文消息不变，哨兵以方括号附尾不影响人读。
        let busy = e.chain().any(|cause| {
            matches!(
                cause.downcast_ref::<rusqlite::Error>(),
                Some(rusqlite::Error::SqliteFailure(f, _)) if matches!(
                    f.code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                )
            )
        });
        if busy {
            Self(
                StatusCode::INTERNAL_SERVER_ERROR,
                "本地记录读取或写入失败[sqlite-busy]".to_owned(),
            )
        } else {
            Self(
                StatusCode::INTERNAL_SERVER_ERROR,
                "本地记录读取或写入失败".to_owned(),
            )
        }
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        anyhow::Error::from(e).into()
    }
}
impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        anyhow::Error::from(e).into()
    }
}
impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        anyhow::Error::from(e).into()
    }
}
impl From<ApiError> for anyhow::Error {
    fn from(e: ApiError) -> Self {
        anyhow::anyhow!("api: {}", e.1)
    }
}
fn invalid(status: StatusCode, msg: &str) -> ApiError {
    ApiError(status, msg.to_owned())
}

fn same_host(app: &App, h: &HeaderMap) -> ApiResult<()> {
    let authority = format!("127.0.0.1:{}", app.port);
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(authority.as_str()) {
        return Err(invalid(StatusCode::FORBIDDEN, "仅允许从本机地址访问"));
    }
    if let Some(origin) = h.get(header::ORIGIN) {
        if origin.to_str().ok().and_then(|s| s.strip_prefix("http://")) != Some(authority.as_str())
        {
            return Err(invalid(StatusCode::FORBIDDEN, "仅允许本机工作台提交"));
        }
    }
    Ok(())
}
fn valid_day(date: &str) -> ApiResult<()> {
    if date.len() != 10 || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "请输入 YYYY-MM-DD 形式的业务日",
        ));
    }
    Ok(())
}
fn get_day(app: &App, date: &str) -> ApiResult<Value> {
    valid_day(date)?;
    let t1=std::time::Instant::now();
    let conn=connection(&app.db)?;
    eprintln!("[dayprobe] {} conn_open {}ms", date, t1.elapsed().as_millis());
    let mut view=day(&conn, date)?
        .ok_or_else(||invalid(StatusCode::NOT_FOUND,"该业务日尚未导入"))?;
    eprintln!("[dayprobe] {} day_read {}ms", date, t1.elapsed().as_millis());
    drop(conn);
    daily_script::inbox(&app.docs,date,&mut view);
    eprintln!("[dayprobe] {} inbox {}ms", date, t1.elapsed().as_millis());
    Ok(view)
}

async fn api_day(
    State(app): State<Arc<App>>,
    Route(date): Route<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    let t0=std::time::Instant::now();
    eprintln!("[dayprobe] {} enter", date);
    same_host(&app, &h)?;
    eprintln!("[dayprobe] {} auth {}ms", date, t0.elapsed().as_millis());
    let mut result = get_day(&app, &date)?;
    eprintln!("[dayprobe] {} get_day {}ms conn_opens {}", date, t0.elapsed().as_millis(), CONN_OPENS.load(std::sync::atomic::Ordering::Relaxed));
    if result["insights"].is_object() {
        let db=connection(&app.db)?;
        eprintln!("[dayprobe] {} before_week {}ms", date, t0.elapsed().as_millis());
        match insights::week(&app.docs,&db,&date) {
            Ok(week)=>result["insights"]["current_week"]=week,
            Err(e)=>{
                eprintln!("本周复盘读入失败：{e:#}");
                result["insights"]["current_week_unavailable"]=json!(true);
            }
        }
        if let Ok(week)=insights::last_completed_week(&app.docs,&db,&date) {
            result["insights"]["last_completed_week"]=week;
        }
        eprintln!("[dayprobe] {} after_weeks {}ms", date, t0.elapsed().as_millis());
    }
    // 写手取料硬闸：清单未落定的今天/未来业务日，候选一律清空并带原因码。
    // 只动 candidates 数组本体；counts 保持真实计数，day 文档其他部分不受影响，
    // 采集入台、清单填单与排期/复盘查询均不经过此闸。
    {
        let db = connection(&app.db)?;
        let today = writer_intake_gate::beijing_today(chrono::Utc::now());
        // 闸判读本身失败时不能把整个业务日接口打挂——按关闸处理（fail-closed），
        // 只拦取料，day 文档其余部分照常可读。
        let verdict = match writer_intake_gate::evaluate(&db, &date, &today) {
            Ok(v) => v,
            Err(error) => {
                eprintln!("写手取料闸判读失败，按关闸处理：{error:#}");
                writer_intake_gate::Verdict {
                    blocked: true,
                    detail: json!({
                        "gate": "writer_intake_gate",
                        "blocked": true,
                        "scope": "blocked",
                        "reason_code": "gate_read_failed",
                        "reason": format!("取料闸判读失败，按关闸处理：{error:#}"),
                    }),
                }
            }
        };
        if verdict.blocked {
            if let Some(candidates) = result["candidates"].as_array_mut() {
                candidates.clear();
            }
        }
        result["material_intake"] = verdict.detail;
        eprintln!("[dayprobe] {} after_gate {}ms", date, t0.elapsed().as_millis());
    }
    result["daily"] = json!(app.daily);
    result["prefill_preview"] = json!(true);
    if app.daily {
        result["execution"] = json!({"sources":"只读原采集档案，工作台未接管完整晨采",
            "publishing":"自动发帖未接管","interactions":"互动只读","schedule":"旧排期只读"});
        eprintln!("[dayprobe] {} before_legacy {}ms", date, t0.elapsed().as_millis());
        match import::legacy_schedule(&app.reader) {
            Ok(mut schedule) if schedule["status"] == "loaded" => {
                schedule["read_at"] = json!(chrono::Utc::now().to_rfc3339());
                result["schedule"] = schedule;
            }
            _ => {
                result["schedule"]["status"] = json!("archived");
            }
        }
    }
    Ok(Json(result))
}
async fn dates(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let read = || -> Result<Vec<String>> {
        let mut q = c.prepare("SELECT day FROM snapshots UNION SELECT day FROM morning_jobs WHERE mode IN ('public','public_fixture','public_observation','x_observation','x_fixture','first_pass_round') UNION SELECT day FROM relationship_rounds WHERE kind='unfollow_review' UNION SELECT day FROM video_collection_jobs UNION SELECT day FROM w1_rounds UNION SELECT day FROM native_round_source_grants UNION SELECT business_day FROM plan_items ORDER BY day DESC")?;
        let days = q
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(days)
    };
    Ok(Json(json!(read()?)))
}
async fn evidence(
    State(app): State<Arc<App>>,
    Route((date, id)): Route<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    valid_day(&date)?;
    let missing = || invalid(StatusCode::NOT_FOUND, "原件未保存或已移走");
    let path = day(&*(connection(&app.db)?),&date)?
        .and_then(|value|value["evidence"][&id].as_str().map(PathBuf::from))
        .or_else(||import::archived_pool_evidence(&app.docs,&date,&id))
        .ok_or_else(missing)?;
    let canon = path.canonicalize().map_err(|_| missing())?;
    let root = app.docs.canonicalize().map_err(|_| missing())?;
    if !canon.starts_with(root)
        || canon != path
        || !matches!(
            canon.extension().and_then(|x| x.to_str()),
            Some("md" | "json" | "txt" | "log")
        )
    {
        return Err(missing());
    }
    let len = canon.metadata().map_err(|_| missing())?.len();
    if len > 32 * 1024 * 1024 {
        return Err(invalid(
            StatusCode::PAYLOAD_TOO_LARGE,
            "原件较大，请在本机文件中查看",
        ));
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        fs::read_to_string(canon).map_err(|_| missing())?,
    )
        .into_response())
}
async fn save_draft(
    State(app): State<Arc<App>>,
    Route((date, fact, channel)): Route<(String, String, String)>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&date)?;
    if h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) != Some("application/json") {
        return Err(invalid(StatusCode::UNSUPPORTED_MEDIA_TYPE, "只接受 JSON"));
    }
    let owner = match channel.as_str() {
        "web" => "网站编辑",
        "x" => "X 写手",
        "x_article" => "X 长文编辑",
        x_thread::CHANNEL => "X 写手",
        social_cards::CHANNEL => "图文写手",
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "未知渠道")),
    };
    let req: Value = serde_json::from_slice(&body)
        .map_err(|_| invalid(StatusCode::BAD_REQUEST, "稿件格式错误"))?;
    let plan_item_id = req.get("plan_item_id").and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty()).ok_or_else(|| invalid(StatusCode::CONFLICT, "plan_item_required：稿件必须绑定每日清单行"))?.to_owned();
    let plan_item_version = req.get("plan_item_version").and_then(Value::as_i64)
        .filter(|v| *v > 0).ok_or_else(|| invalid(StatusCode::CONFLICT, "plan_item_required：清单行版本无效"))?;
    let thread_body=(channel==x_thread::CHANNEL).then(||x_thread::draft_body(&req)).transpose()?;
    let short_layout=if let Some(ids)=req.get("attachment_ids") {
        if channel!="x"||req.get("layout").is_some(){
            return Err(invalid(StatusCode::BAD_REQUEST,"只有 X 短帖可用附件序列，且不可同时交装版布局"));
        }
        Some(layout::Layout::from_short_attachments(ids)?)
    }else{None};
    let fields = || -> Option<(&str, &str, i64)> {
        Some((
            req.get("title")?.as_str()?,
            thread_body.as_deref().or_else(||req.get("body")?.as_str())?,
            req.get("expected_revision")?.as_i64()?,
        ))
    };
    let (title, body, expected) = fields()
        .filter(|(t, b, v)| {
            !t.trim().is_empty() && t.chars().count() <= 300 && b.len() <= 128 * 1024 && *v >= 0
        })
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "请填写标题、正文和当前版本"))?;
    if channel == "x_article" {
        content_gates::validate_x_article_title(title)
            .map_err(|msg| invalid(StatusCode::BAD_REQUEST, &msg))?;
    }
    let mut c = connection(&app.db)?;
    let write = || -> ApiResult<()> {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(anyhow::Error::from)?;
        // 直接查行而不是扫列表：铸造出来的空槽是零版本行，左连接的列表
        // 查询能拿到，但保存路径不该依赖列表的形状。has_row 区分「没有这张稿」
        // 与「铸造了还没写首版」——后者跳过新建时的来源校验与 INSERT。
        let existing_row: Option<(i64, String, Option<String>, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT v.rev,v.title,v.body,d.fact_snapshot,d.source_key FROM drafts d
                LEFT JOIN draft_versions v ON v.day=d.day AND v.fact=d.fact AND v.channel=d.channel
                  AND v.rev=(SELECT max(q.rev) FROM draft_versions q
                    WHERE q.day=d.day AND q.fact=d.fact AND q.channel=d.channel)
                WHERE d.day=?1 AND d.fact=?2 AND d.channel=?3",
                params![date, fact, channel],
                |r| Ok((r.get::<_,Option<i64>>(0)?.unwrap_or(0),r.get::<_,Option<String>>(1)?.unwrap_or_default(),
                    r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)),
            )
            .optional()
            .map_err(anyhow::Error::from)?;
        let (rev, old_title, old_body, fact_snapshot) = existing_row
            .map(|(rev, title, body, snap, _key)| (rev, title, body.unwrap_or_default(), snap.unwrap_or_default()))
            .unwrap_or_default();
        let has_row = !fact_snapshot.is_empty();
        if !has_row && fact.starts_with("D-") {
            return Err(invalid(StatusCode::NOT_FOUND,"该渠道没有这个独立稿号，请先从原素材新建稿件"));
        }
        let previous_layout = layout::Layout::read(&tx, &date, &fact, &channel, rev)?;
        if channel==x_thread::CHANNEL {x_thread::check_draft_media(&tx,&date,&fact,body)?;}
        let next_layout = layout::Layout::resolve(
            &tx,
            &date,
            &fact,
            &channel,
            short_layout.as_ref().or_else(||req.get("layout")),
            previous_layout.clone(),
            body,
        )?;
        if channel=="x"{next_layout.short_ids()?;}
        let social_meta_changed = channel == social_cards::CHANNEL
            && social_cards::draft_copy_metadata_changed(&tx, &date, &fact, req.get("tags"), req.get("cards_meta"))?;
        if has_row && rev>0 && old_title == title && old_body == body && previous_layout == next_layout && !social_meta_changed {
            // Even an unchanged draft must validate the selected plan version.
            // This also binds an older, previously unlinked draft without
            // inventing a new content revision or invalidating its approval.
            creative_plan::bind_draft(&tx, &date, &fact, &channel, rev, &plan_item_id, plan_item_version)?;
            if channel == social_cards::CHANNEL {
                social_cards::sync_draft_copy(&tx, &date, &fact, title, body, req.get("tags"), req.get("cards_meta"))?;
            }
            tx.commit().map_err(anyhow::Error::from)?;
            return Ok(());
        }
        if rev != expected {
            return Err(invalid(
                StatusCode::CONFLICT,
                "草稿已更新，请重新载入后再保存",
            ));
        }
        creative_plan::bind_draft(&tx, &date, &fact, &channel, rev + 1, &plan_item_id, plan_item_version)?;
        if rev == 0 && !has_row {
            let source = writing_source::resolve(&tx,&app.docs,&date,&fact)?
                .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "该业务日没有这张事实卡或候选"))?;
            if source["writable"] == false {
                return Err(invalid(StatusCode::CONFLICT,"该候选当前未就绪，不能新建稿件"));
            }
            tx.execute(
                // 列名必须显式写出：drafts 表在独立稿号迁移后有 source_day/
                // source_key 两列，位置参数 INSERT 会因列数不符失败。存量路径
                // 这两列留 NULL，语义等价于 source_day=day、source_key=fact。
                "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES (?1,?2,?3,?4,?5)",
                params![date, fact, channel, owner, source.to_string()],
            )
            .map_err(anyhow::Error::from)?;
        }
        tx.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                date,
                fact,
                channel,
                rev + 1,
                title,
                body,
                chrono::Utc::now().to_rfc3339()
            ],
        )
        .map_err(anyhow::Error::from)?;
        next_layout.save(&tx, &date, &fact, &channel, rev + 1)?;
        if channel == social_cards::CHANNEL {
            social_cards::sync_draft_copy(&tx, &date, &fact, title, body, req.get("tags"), req.get("cards_meta"))?;
        }
        tx.commit().map_err(anyhow::Error::from)?;
        Ok(())
    };
    let mut write = write;
    write()?;
    let draft = drafts(&c, &date)?
        .into_iter()
        .find(|d| d["fact"] == fact && d["channel"] == channel)
        .expect("saved draft");
    Ok(Json(draft))
}
fn channel_owner(channel: &str) -> Option<&'static str> {
    match channel {
        "web" => Some("网站编辑"),
        "x" => Some("X 写手"),
        "x_article" => Some("X 长文编辑"),
        x_thread::CHANNEL => Some("X 写手"),
        social_cards::CHANNEL => Some("图文写手"),
        _ => None,
    }
}
fn external_source_kind(raw: &str) -> Option<String> {
    let kind = raw.trim().to_ascii_lowercase();
    (kind.len() >= 2
        && kind.len() <= 40
        && kind.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        && kind
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
    .then_some(kind)
}

fn external_source_ref(raw: &str) -> Option<String> {
    let reference = raw.trim();
    (!reference.is_empty()
        && reference.chars().count() <= 1500
        && !reference.chars().any(char::is_control))
    .then(|| reference.to_owned())
}

// 外部/直出来源的合成键：只标识「同一业务日 + 来源类型 + 原始引用」，
// 不含 plan_item_id。清单绑定关系由 plan_item_links 单独裁决；同一外部
// 来源下同渠道仍可写多篇独立稿，幂等空槽复用与 P/C 卡路径一致。
fn external_slot_key(date: &str, source_kind: &str, source_ref: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"yangmao-external-slot-v1\0");
    digest.update(date.as_bytes());
    digest.update(b"\0");
    digest.update(source_kind.as_bytes());
    digest.update(b"\0");
    digest.update(source_ref.as_bytes());
    let hex = format!("{:x}", digest.finalize());
    format!("E-{}-{}", date.replace('-', ""), &hex[..16])
}

fn slot_source_json(source_day: &str, source_key: &str, source: &Value) -> Value {
    let mut slot = json!({"source_day":source_day,"source_key":source_key});
    if let Some(kind) = source["source_kind"].as_str() {
        slot["source_kind"] = kind.into();
    }
    if let Some(reference) = source["source_ref"].as_str() {
        slot["source_ref"] = reference.into();
    }
    slot
}

fn external_slot_source(
    date: &str,
    key: &str,
    plan: &Value,
    source_kind: &str,
    source_ref: &str,
) -> Value {
    let direction = plan["direction"].as_str().unwrap_or_default().trim();
    let mut body = direction.to_owned();
    if !body.is_empty() {
        body.push_str("\n\n");
    }
    body.push_str("原始来源：");
    body.push_str(source_ref);
    let links = if source_ref.starts_with("https://") || source_ref.starts_with("http://") {
        json!([{ "label":"原始来源", "url":source_ref }])
    } else {
        json!([])
    };
    json!({
        "id":key,
        "day":date,
        "title":plan["title"].as_str().unwrap_or("无卡选题"),
        "body":body,
        "source_kind":source_kind,
        "source_ref":source_ref,
        "external":true,
        "writable":true,
        "evidence":Value::Null,
        "evidence_url":Value::Null,
        "links":links,
        "asset_links":[],
    })
}

// 独立稿号的铸造入口：同一来源（同一素材/候选、同一渠道）可以有多张
// 各自独立修订、审核、放行的稿。铸造只建空槽——drafts 行、冻结的来源
// 快照和 source_day/source_key 关联——不写任何正文；写手随后在编辑器里
// 用原保存接口写首版。幂等规则：同一来源下同渠道已有一个零版本空槽时，
// 重复请求返回同一个槽而不是再铸一个；空槽一旦写入首版，下一次请求才
// 铸新槽。来源必须真实存在且可领：当日走快照，跨日走归档只读查询；
// 重复来源行绝不择一，直接拒绝。不允许伪造素材卡，也不回填历史。
async fn mint_draft_slot(
    State(app): State<Arc<App>>,
    Route(date): Route<String>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&date)?;
    if h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) != Some("application/json") {
        return Err(invalid(StatusCode::UNSUPPORTED_MEDIA_TYPE, "只接受 JSON"));
    }
    let req: Value = serde_json::from_slice(&body)
        .map_err(|_| invalid(StatusCode::BAD_REQUEST, "请求格式错误"))?;
    let plan_item_id = req.get("plan_item_id").and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty()).ok_or_else(|| invalid(StatusCode::CONFLICT, "plan_item_required：稿件必须绑定每日清单行"))?.to_owned();
    let plan_item_version = req.get("plan_item_version").and_then(Value::as_i64)
        .filter(|v| *v > 0).ok_or_else(|| invalid(StatusCode::CONFLICT, "plan_item_required：清单行版本无效"))?;
    let channel = req["channel"].as_str().unwrap_or("");
    let owner = channel_owner(channel)
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "未知渠道"))?;
    let mode = req["mode"].as_str().unwrap_or("card");
    if !matches!(mode, "card" | "external") {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "铸槽模式无效：缺省为素材卡模式；无卡选题须显式使用 mode:\"external\"",
        ));
    }
    let external = mode == "external";
    let (source_day, source_key, external_source) = if external {
        if req.get("source_day").is_some() || req.get("source_key").is_some() {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "external_slot_borrowed_key_forbidden：无卡直出铸槽不得携带 source_day/source_key，不能借卡占位",
            ));
        }
        let source_kind = external_source_kind(req["source_kind"].as_str().unwrap_or_default());
        let source_ref = external_source_ref(req["source_ref"].as_str().unwrap_or_default());
        let (Some(source_kind), Some(source_ref)) = (source_kind, source_ref) else {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "external_slot_source_required：无卡直出铸槽必须填写 source_kind 与原始来源引用/URL",
            ));
        };
        let key = external_slot_key(&date, &source_kind, &source_ref);
        (date.clone(), key, Some((source_kind, source_ref)))
    } else {
        // 卡号只认去掉首尾空白后的规范形态：清单与脚本引用的一直是无空格编号，
        // 存量快照里 `P-<日>-01 ` 这类带尾随空白的脏卡号也按同一口径收下，
        // 铸槽后写进 drafts.source_key/slot_source 的一律是规范编号。
        let source_day = req["source_day"].as_str().map(str::trim).unwrap_or("");
        let source_key = req["source_key"].as_str().map(str::trim).unwrap_or("");
        if source_key.is_empty() || source_key.len() > 64 || !source_key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(invalid(StatusCode::BAD_REQUEST, "来源编号无效"));
        }
        if source_key.starts_with("D-") {
            return Err(invalid(StatusCode::BAD_REQUEST, "独立稿号不能作为素材，请选择它关联的原素材"));
        }
        if source_key.starts_with("E-") {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "外部/直出来源不是素材卡，必须显式使用 mode:\"external\" 铸槽",
            ));
        }
        valid_day(source_day).map_err(|_| invalid(StatusCode::BAD_REQUEST, "来源业务日无效"))?;
        (source_day.to_owned(), source_key.to_owned(), None)
    };
    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(anyhow::Error::from)?;
    // 无卡直出只允许 materials=[] 的有效清单行。版本、撤题与载体匹配仍由
    // checked_plan_snapshot/bind_draft 使用同一套规则裁决；有卡选题必须回到
    // 原 P-/C- 卡铸槽，不能用外部模式绕开素材来源。
    let external_plan = if external {
        let snapshot = creative_plan::checked_plan_snapshot(
            &tx,
            &date,
            &plan_item_id,
            plan_item_version,
            channel,
        )?;
        let cardless = snapshot["materials"].as_array().is_some_and(|rows| rows.is_empty());
        if !cardless {
            return Err(invalid(
                StatusCode::CONFLICT,
                "external_slot_materials_present：该选题已列素材卡，必须从原素材卡铸槽",
            ));
        }
        Some(snapshot)
    } else {
        None
    };
    // 幂等：同来源同渠道已有零版本空槽时复用它。用 COALESCE 让存量旧稿
    // （两列 NULL）也按 day/fact 参与同一分组，语义一致；不过旧稿必有版本，
    // 所以实际上只命中铸造的槽。
    // 复用候选按 rowid 枚举全部零版本空槽逐个试绑（2026-12-14 合集 mint 死锁
    // 修复）：原实现只取第一个空槽，单帖链若为同一张卡铸过多个已绑他行的
    // 空槽，复用路径必撞「已绑定另一条清单选题」且任何参数组合都过不去。
    // 改为择优：绑得上即复用；撞他行绑定（409 专属文案）跳过试下一个；
    // 其余绑定错误（清单行版本失效、撤题、渠道不匹配）与槽无关，照样整单
    // 拒绝。全部空槽都绑不上则落到下方新槽路径——与零版本槽不存在时一致。
    let reuse_candidates: Vec<String> = {
        let mut st = tx
            .prepare(
                "SELECT d.fact FROM drafts d WHERE d.day=?1 AND d.channel=?2
                AND COALESCE(d.source_day,?1)=?3 AND COALESCE(d.source_key,d.fact)=?4
                AND NOT EXISTS(SELECT 1 FROM draft_versions v WHERE v.day=d.day AND v.fact=d.fact AND v.channel=d.channel)
                ORDER BY d.rowid",
            )
            .map_err(anyhow::Error::from)?;
        let rows = st
            .query_map(params![date, channel, source_day, source_key], |r| r.get(0))
            .map_err(anyhow::Error::from)?
            .collect::<Result<Vec<String>, _>>()
            .map_err(anyhow::Error::from)?;
        rows
    };
    let mut reuse: Option<String> = None;
    let mut skipped_conflicting: u32 = 0;
    for candidate in reuse_candidates {
        match creative_plan::bind_draft(&tx, &date, &candidate, channel, 0, &plan_item_id, plan_item_version) {
            Ok(()) => {
                reuse = Some(candidate);
                break;
            }
            Err(e) if e.0 == StatusCode::CONFLICT && e.1.contains("已绑定另一条清单选题") => {
                skipped_conflicting += 1;
            }
            Err(e) => return Err(e),
        }
    }
    let slot_index_of = |tx: &rusqlite::Transaction, key: &str| -> ApiResult<i64> {
        Ok(tx.query_row(
            "SELECT COUNT(*) FROM drafts d WHERE d.day=?1 AND d.channel=?2
            AND COALESCE(d.source_day,?1)=?3 AND COALESCE(d.source_key,d.fact)=?4
            AND d.rowid<=(SELECT rowid FROM drafts WHERE day=?1 AND fact=?5 AND channel=?2)",
            params![date, channel, source_day, source_key, key],
            |r| r.get(0),
        ).map_err(anyhow::Error::from)?)
    };
    if let Some(key) = reuse {
        // 复用空槽前先核清单绑定：槽是别人为别的选题铸的不能认领；
        // 未绑定的存量空槽归本次认领它的清单行。绑定已在上面的择优循环里
        // 完成（试绑成功即留下绑定行），此处不再重复绑。
        let snap: String = tx.query_row(
            "SELECT fact_snapshot FROM drafts WHERE day=?1 AND fact=?2 AND channel=?3",
            params![date, key, channel], |r| r.get(0)).map_err(anyhow::Error::from)?;
        let frozen: Value = serde_json::from_str(&snap).map_err(anyhow::Error::from)?;
        if let Some((source_kind, source_ref)) = &external_source {
            if frozen["source_kind"].as_str() != Some(source_kind.as_str())
                || frozen["source_ref"].as_str() != Some(source_ref.as_str())
            {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    "external_slot_source_conflict：外部来源键与已冻结的原始引用不一致，请改用准确引用重新铸槽",
                ));
            }
        }
        let index = slot_index_of(&tx, &key)?;
        tx.commit().map_err(anyhow::Error::from)?;
        return Ok(Json(json!({"key":key,"revision":0,"slot_index":index,"reused":true,
            "skipped_conflicting_slots":skipped_conflicting,
            "slot_source":slot_source_json(&source_day,&source_key,&frozen),
            "source":frozen})));
    }
    // 解析来源：正式快照优先、归档兜底。来源日已整体导入时（含当日）走
    // 实时解析——已登记的原素材不能因为只查归档被判不存在；只有来源日
    // 没有快照时才走归档只读查询。两者都必须可领；归档状态不是 found
    // 时原样映射成 409，重复绝不择一。
    let mut source = if let Some((source_kind, source_ref)) = &external_source {
        let plan = external_plan.as_ref().expect("external mint validates its plan first");
        external_slot_source(&date, &source_key, plan, source_kind, source_ref)
    } else if source_day == date {
        writing_source::resolve(&tx, &app.docs, &date, &source_key)?
            .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "该业务日没有这张事实卡或候选"))?
    } else if tx
        .query_row("SELECT EXISTS(SELECT 1 FROM snapshots WHERE day=?1)", [&source_day], |r| {
            r.get::<_, bool>(0)
        })
        .map_err(anyhow::Error::from)?
    {
        writing_source::resolve(&tx, &app.docs, &source_day, &source_key)?
            .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "来源日的快照里没有这张卡或候选"))?
    } else {
        let record = crate::import::archived_writing_source(&app.docs, &source_day, &source_key)
            .map_err(anyhow::Error::from)?;
        if record["status"] != "found" {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("来源不可领：{}（{}）",
                    record["reason"].as_str().unwrap_or("未知原因"),
                    record["status"].as_str().unwrap_or("unknown")),
            ));
        }
        record["source"].clone()
    };
    // 快照解析明说不可写时（无论当日还是跨日快照，比如昨日已入台的 watch
    // 候选）一律拒绝——跨日不是绕开可写性判断的通道。归档路径本身已有
    // not_ready 分支，不受影响。
    if source["writable"] == false {
        return Err(invalid(StatusCode::CONFLICT, "该候选当前未就绪，不能新建稿件"));
    }
    // 铸造时的可写性在铸造时刻判定，之后不掀桌：冻结快照统一标可写，
    // 写手的稿子不因来源后来移出池或状态变化而作废。asset_links 按来源日/键取。
    source["writable"] = true.into();
    let key = {
        // 键形状 D-<yyyymmdd>-<seq>，四位序号在日内递增；事务内取最大序号
        // 加一，IMMEDIATE 事务保证并发铸造不撞号。序号只要求唯一，不要求连续。
        let digits = date.replace('-', "");
        let like = format!("D-{digits}-%");
        let max_seq: Option<i64> = tx.query_row(
            "SELECT MAX(CAST(SUBSTR(fact,LENGTH(?1)+1) AS INTEGER)) FROM drafts
            WHERE day=?2 AND fact LIKE ?3",
            params![format!("D-{digits}-"), date, like],
            |r| r.get(0),
        ).optional().map_err(anyhow::Error::from)?.flatten();
        let next = max_seq.unwrap_or(0) + 1;
        format!("D-{digits}-{next:04}")
    };
    tx.execute(
        "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot,source_day,source_key)
        VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![date, key, channel, owner, source.to_string(), source_day, source_key],
    )
    .map_err(anyhow::Error::from)?;
    creative_plan::bind_draft(&tx, &date, &key, channel, 0, &plan_item_id, plan_item_version)?;
    let index = slot_index_of(&tx, &key)?;
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(json!({"key":key,"revision":0,"slot_index":index,"reused":false,
        "skipped_conflicting_slots":skipped_conflicting,
        "slot_source":slot_source_json(&source_day,&source_key,&source),"source":source})))
}
async fn index(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let html = fs::read(app.assets.join("index.html")).map_err(|_| {
        invalid(
            StatusCode::SERVICE_UNAVAILABLE,
            "先在工程目录运行 npm run build",
        )
    })?;
    // Only the new desktop document is embedded, by the local Tauri shell.
    let next_ui = html.windows(b"content=\"Yangmao Workbench Next\"".len())
        .any(|s| s == b"content=\"Yangmao Workbench Next\"");
    // AG Grid（每日创作清单）的行虚拟化靠逐行 inline style 定位，CSP 不放行
    // style-src 'unsafe-inline' 时表格在大数据量下塌行。样式来源受 default-src 'self'
    // 约束，脚本仍无 inline 豁免，放宽面仅限 style。
    let csp = if next_ui {
        "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors http://tauri.localhost https://tauri.localhost http://devtauri.localhost https://devtauri.localhost; base-uri 'none'"
    } else {
        "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    };
    Ok((
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (
                header::CONTENT_SECURITY_POLICY,
                csp,
            ),
        ],
        html,
    )
        .into_response())
}
async fn asset(
    State(app): State<Arc<App>>,
    Route(file): Route<String>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    if !file
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(invalid(StatusCode::NOT_FOUND, "文件不存在"));
    }
    let ty = if file.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if file.ends_with(".svg") {
        "image/svg+xml"
    } else if file.ends_with(".css") {
        "text/css; charset=utf-8"
    } else {
        return Err(invalid(StatusCode::NOT_FOUND, "文件不存在"));
    };
    let data = fs::read(app.assets.join("assets").join(file))
        .map_err(|_| invalid(StatusCode::NOT_FOUND, "文件不存在"))?;
    Ok((
        [
            (header::CONTENT_TYPE, ty),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        data,
    )
        .into_response())
}

pub(crate) fn opt<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].as_str())
}
pub(crate) fn is_registered_workspace(root: &Path, site: &Path) -> Result<bool> {
    let Ok(site_can) = site.canonicalize() else {
        return Ok(false);
    };
    for rel in ["../yangmao-workspace", "../yangmao-web"] {
        if let Ok(expected) = root.join(rel).canonicalize() {
            if site_can == expected {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) fn settings(args: &[String]) -> (PathBuf, PathBuf, PathBuf) {
    let default_site = if Path::new("../yangmao-workspace").is_dir() {
        "../yangmao-workspace"
    } else {
        "../yangmao-web"
    };
    (
        opt(args, "--db").unwrap_or("state/ops.sqlite3").into(),
        opt(args, "--site").unwrap_or(default_site).into(),
        opt(args, "--reader").unwrap_or("../pyaireader").into(),
    )
}

fn serve_paths(args:&[String])->Result<(PathBuf,PathBuf,PathBuf,PathBuf)> {
    let (db,site,reader)=settings(args);
    let defaults=daily_root();
    let root=opt(args,"--app-root").map(Path::new);
    if root.is_none() && args.iter().any(|arg|arg=="--app-root") {
        bail!("--app-root 需要已存在的绝对目录");
    }
    let daily=args.iter().any(|arg|arg=="--daily") || daily_database(&db);
    if root.is_some() && !daily {
        bail!("--app-root 仅用于日常服务恢复，请同时提供 --daily");
    }
    if !daily {
        return Ok((db,site,reader,opt(args,"--assets").unwrap_or("dist").into()));
    }
    let root=root.unwrap_or(defaults);
    if !root.is_absolute() || !root.is_dir() {
        bail!("工作台应用根必须为已存在的绝对目录：{}",root.display());
    }
    let bind=|path:&Path| if path.is_absolute() {path.to_owned()} else {root.join(path)};
    let db=bind(&db);
    let site=bind(&site);
    let reader=bind(&reader);
    let strict=opt(args,"--app-root").is_some() || opt(args,"--db").is_none() || daily_database(&db);
    let assets=bind(Path::new(opt(args,"--assets").unwrap_or(if strict {"state/runtime/workbench/assets"} else {"dist"})));
    if strict {
        let existing_db=rusqlite::Connection::open_with_flags(&db,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(||format!("日常库不存在或无法读取，已停止且不会创建空库：{}",db.display()))?;
        let initialized:bool=existing_db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='snapshots')",[],|r|r.get(0))?;
        if !initialized {
            bail!("日常库缺少工作台数据表，已停止：{}",db.display());
        }
        if !site.join("docs/operations").is_dir() || !reader.is_dir() || !assets.join("index.html").is_file() {
            bail!("日常服务找不到站点档案、reader 或前端入口；请核对 --site、--reader、--assets");
        }
        return Ok((db.canonicalize()?,site.canonicalize()?,reader.canonicalize()?,assets.canonicalize()?));
    }
    Ok((db,site,reader,assets))
}
fn cli_api(port: u16, verb: &str, path: &str, body: &str) -> Result<Value> {
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))?;
    let timeout = if path.ends_with("/browser/draft") { 36 } else { 15 };
    socket.set_read_timeout(Some(std::time::Duration::from_secs(timeout)))?;
    write!(socket,"{verb} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len())?;
    let mut response = String::new();
    socket.read_to_string(&mut response)?;
    let (head, raw) = response.split_once("\r\n\r\n").context("API 响应不完整")?;
    let v: Value = serde_json::from_str(raw)?;
    if !head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .is_some_and(|n| n.starts_with('2'))
    {
        bail!("{v}");
    }
    Ok(v)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "activate-installed-migration") {
        return update::activate_migration(&args);
    }
    if args.first().is_some_and(|arg| arg == "apply-installed-update") {
        return update::apply(&args);
    }
    let (db, site, reader) = settings(&args);
    let port = opt(&args, "--port").unwrap_or("8774").parse::<u16>()?;
    let date = opt(&args, "--date").unwrap_or("");
    let result=match args.first().map(String::as_str) {
        Some("w1-maintenance-freeze") => morning_w1::maintenance_freeze(&args,&db,&site,date)?,
        Some("import") => { let c=connection(&db)?; put_snapshot(&c,date,import::snapshot(&site,&reader,date,&c)?)? },
        Some("today"|"inbox"|"drafts"|"candidate") => {
            chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;
            let v=cli_api(port,"GET",&format!("/api/days/{date}"),"")?;
            match args[0].as_str() {
                "today"=>json!({"date":v["date"],"revision":v["revision"],"planned":v["planned"],"started":v["started"],
                    "counts":v["counts"],"pools":v["pools"],"complete":v["complete"],"stages":v["stages"],"morning_job":v["morning_job"]}),
                "inbox"=>v["inbox"].clone(),"drafts"=>v["drafts"].clone(),
                _=>{
                    let key=opt(&args,"--id").context("需要 --id")?;
                    writing_source::match_snapshot_card(v["candidates"].as_array().unwrap(),key).context("候选不存在")?
                }
            }
        }
        Some("handoff") => {
            chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;
            let path=format!("/api/days/{date}/role-work");
            if let Some(input)=opt(&args,"--input") {
                let raw=fs::read_to_string(input)?;
                cli_api(port,"POST",&path,raw.trim_start_matches('\u{feff}'))?
            } else {cli_api(port,"GET",&path,"")?}
        }
        Some("relationships") if args.get(1).is_some_and(|x|x=="local-inputs") => {
            let day=chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;
            let c=Connection::open_with_flags(&db,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            relationship_parity::local_inputs(&reader,day,&c)?
        }
        Some("browser-work") => {
            match args.get(1).map(String::as_str) {
                Some("discover")=>browser_routing::discover(),
                Some("routing")=>browser_routing::read(&*(connection(&db)?))?,
                Some("set-route")=>browser_routing::set(&mut *(connection(&db)?),&args)?,
                Some("verify-tabs")=>browser_routing::plan_fixture(&*(connection(&db)?),&db,&args)?,
                Some("configure")=>browser_work::configure(&*(connection(&db)?),
                    opt(&args,"--lane").context("需要业务名称")?,
                    Path::new(opt(&args,"--profile").context("需要持久 Firefox 配置路径")?),
                    opt(&args,"--account").context("需要预期账号")?)?,
                Some("acknowledge-stop")=>browser_work::acknowledge(&*(connection(&db)?),
                    opt(&args,"--stop").context("需要原停点编号")?.parse()?,
                    opt(&args,"--receipt").context("需要人工恢复回执")?)?,
                _=>{
                    chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;
                    let id=opt(&args,"--task").context("需要原业务单 --task")?.parse::<i64>()?;
                    let suffix=if args.iter().any(|a|a=="--draft") {"/draft"} else {""};
                    let path=format!("/api/days/{date}/role-work/{id}/browser{suffix}");
                    if let Some(input)=opt(&args,"--input") {
                        let raw=fs::read_to_string(input)?;
                        cli_api(port,"POST",&path,raw.trim_start_matches('\u{feff}'))?
                    } else {
                        if !suffix.is_empty() { bail!("读取本单草稿需要 --input，内容为 action=observe 与原任务角色"); }
                        cli_api(port,"GET",&path,"")?
                    }
                }
            }
        },
        Some("morning"|"worker") => {
            if daily_database(&db) && !(args[0]=="morning" && args.get(1).is_none_or(|arg|arg=="status" || arg.starts_with("--"))) {
                bail!("日常库未接管晨班执行，只允许读取状态");
            }
            jobs::run(&args,&db,&site,&reader,date)?
        },
        Some("fixture") => jobs::fixture(&args,date)?,
        Some("check") if args.get(1).is_some_and(|x|x=="restart") => checks::restart()?,
        Some("tick-sim") => {
            if daily_database(&db) {bail!("日常库禁止运行模拟排期");}
            calendar::tick(&db)?
        },
        Some("public-read") => public_read::run(&args)?,
        Some("public-worker") => {
            if daily_database(&db) {bail!("日常库未接管晨班执行");}
            morning_public::execute(&db,&args,date)?
        },
        Some("round-worker") => morning_round::execute(&db,&args,date)?,
        Some("x-access-preflight") => morning_x::workbench_access_status(),
        Some("video-collection") => match args.get(1).map(String::as_str) {
            Some("probe-bili")=>video_metrics::bili_probe(&db,&args)?,
            Some("capture-bili")=>video_metrics::capture_bili(&db,&args,date)?,
            Some("schedule")=>video_metrics::register(&db,&site,&args,date)?,
            Some("status")=>{chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;video_metrics::view(&*(connection(&db)?),date)?},
            _=>bail!("需要 video-collection schedule、status、probe-bili 或 capture-bili"),
        },
        Some("x-worker") => {
            if daily_database(&db) {bail!("日常库未接管晨班执行");}
            morning_x::execute(&db,&args,date)?
        },
        Some("serve") => {
            process_priority::restore_normal();
            let installed = args
                .iter()
                .any(|arg| arg == "--installed")
                .then(|| installed::Bundle::from_args(&args))
                .transpose()?;
            let (db, site, reader, assets, installed_lease) = if let Some(bundle) = &installed {
                let (db, lease) = bundle.prepare_database()?;
                (
                    db,
                    bundle.root.join("site"),
                    bundle
                        .root
                        .join("plugins")
                        .join(plugin_host::READER)
                        .join(&bundle.release.reader_version),
                    bundle.root.join("assets"),
                    Some(lease),
                )
            } else {
                let (db, site, reader, assets) = serve_paths(&args)?;
                (db, site, reader, assets, None)
            };
            // 机器级单例锁（站长 12-12 亲令）：拿到 mutex 之前不做任何初始化——
            // hold_daily 文件锁曾被 zombie 3612 实例绕过（双实例同握生产库半天），
            // 命名互斥体是内核对象句柄，进程死亡即释放，无文件锁的语义缺口。
            let _singleton = if installed.is_none() {
                Some(serve_singleton::acquire(&db)?)
            } else {
                None
            };
            let daily=args.iter().any(|arg|arg=="--daily") || daily_database(&db);
            let observation_clock=opt(&args,"--observation-clock")
                .map(|raw|chrono::DateTime::parse_from_rfc3339(raw)
                    .map(|v|v.with_timezone(&chrono::Utc))
                    .with_context(||format!("无效的观测时刻：{raw}")))
                .transpose()?;
            let fixed_observation=observation_clock.is_some();
            let isolated = args.iter().any(|arg| arg == "--isolated-api");
            if fixed_observation {
                if daily || daily_database(&db) {
                    bail!("固定观测时钟仅用于独立隔离副本，不能用于日常实例");
                }
                const FORBIDDEN:&[&str]=&["--host-control","--morning-clock","--simulation-clock",
                    "--video-live-clock","--video-bili-chrome","--video-x-live","--video-creator-live",
                    "--video-replay-clock","--growth-live-observer","--forum-w2-native",
                    "--x-dispatch-fixture","--x-short-live","--w1-fixture","--w1-native",
                    "--firefox-observer","--firefox-fixture-origin"];
                if let Some(flag)=args.iter().find(|arg|FORBIDDEN.iter().any(|f|arg.as_str()==*f
                    ||arg.starts_with(&format!("{f}=")))) {
                    bail!("固定观测时钟模式不能同时启用 {flag}");
                }
            }
            let host_control=workbench_host::control(opt(&args,"--host-control"),&db)?;
            let _daily_lease=daily_database(&db).then(||workbench_host::hold_daily(&db)).transpose()
                .context("同一正式库已有工作台，拒绝启动第二份")?;
            if daily && args.iter().any(|arg|arg=="--morning-clock" || arg=="--simulation-clock") {
                bail!("日常实例只读排期，不能启动晨班时钟或模拟时钟");
            }
            if !fixed_observation && installed.is_none() { connection(&db)?; }
            if !fixed_observation && args.iter().any(|arg|arg=="--simulation-clock") {
                let clock_db=db.clone();
                std::thread::Builder::new().name("simulation-clock".into()).spawn(move || {crate::pool::enter_write_role();loop {
                    if let Err(e)=calendar::tick(&clock_db) {eprintln!("本地模拟排期扫描失败：{e:#}");}
                    std::thread::sleep(std::time::Duration::from_secs(3));
                }})?;
            }
            let firefox_observer=opt(&args,"--firefox-observer")
                .map(|exe|firefox_observer::Config::new(exe,opt(&args,"--firefox-fixture-origin"),daily_database(&db)))
                .transpose()?;
            let relation_clock=if fixed_observation {None} else {relationship_schedule::Clock::from_args(&args,daily_database(&db))?};
            let inherit=relation_clock.as_ref().and_then(relationship_schedule::Clock::managed_from);
            let legacy_test=relation_clock.filter(|_|inherit.is_none());
            let task_clock=!fixed_observation && legacy_test.is_none();
            let video_clock=args.iter().any(|arg|arg=="--video-live-clock");
            let video_bili_chrome=args.iter().any(|arg|arg=="--video-bili-chrome");
            if video_bili_chrome && (!daily_database(&db) || !video_clock || !task_clock) {
                bail!("B 站 Chrome 后台读取仅可接入正式视频班时钟");
            }
            let video_x_live=args.iter().any(|arg|arg=="--video-x-live");
            if video_x_live && firefox_observer.is_none(){ bail!("X 后台读数需要受管 Firefox"); }
            let video_creator_live=args.iter().any(|arg|arg=="--video-creator-live");
            if video_creator_live && firefox_observer.is_none(){ bail!("YouTube/视频号后台读数需要受管 Firefox"); }
            let growth_observer=args.iter().any(|arg|arg=="--growth-live-observer");
            let relationship_legacy_baseline=args.iter().any(|arg|arg=="--relationship-legacy-baseline");
            let w1=if fixed_observation {morning_w1::Execution::Disabled} else {morning_w1::configuration(&args,&db,&site,task_clock)?};
            let forum_w2_native=args.iter().any(|arg|arg=="--forum-w2-native");
            if forum_w2_native && (!daily_database(&db)||!task_clock||
                !firefox_observer.as_ref().is_some_and(|cfg|cfg.fixture_origin().is_none())) {
                bail!("论坛/W2 接班需要正式库、原任务时钟和正式受管 Firefox");
            }
            let x_dispatch_fixture=args.iter().any(|arg|arg=="--x-dispatch-fixture");
            let x_short_live=args.iter().any(|arg|arg=="--x-short-live");
            if x_short_live && (!daily_database(&db)||!task_clock||x_dispatch_fixture||
                !firefox_observer.as_ref().is_some_and(|cfg|cfg.fixture_origin().is_none())) {
                bail!("真实短帖需要正式库、受管 Firefox 和原任务时钟");
            }
            if x_dispatch_fixture && (daily_database(&db) || !task_clock ||
                firefox_observer.as_ref().and_then(|cfg|cfg.fixture_origin()).is_none()) {
                bail!("到点自动提交只能使用独立库、原任务时钟和指定的本机 Firefox 样站");
            }
            if growth_observer && (!task_clock || firefox_observer.as_ref().and_then(|c|c.fixture_origin()).is_none()) {
                bail!("正式增长班只消费获准的本地材料；已退役的网页脚本仅限原有环回环境");
            }
            if video_clock && (!task_clock || firefox_observer.is_none() || args.iter().any(|arg|arg=="--video-replay-clock")) {
                bail!("后台归集需要同一工作台任务时钟和受管 Firefox，不能与归档试跑同时启用");
            }
            let plugin_root = if installed.is_some() {
                plugin_host::contained(db.parent().context("工作台数据库缺少数据目录")?, &db.parent().unwrap().join("plugin-programs"), true)?
            } else if let Some(path) = env::var_os("YANGMAO_PLUGIN_ROOT") {
                let path = PathBuf::from(path);
                ensure!(path.is_absolute(), "YANGMAO_PLUGIN_ROOT 必须是绝对发行目录");
                path.canonicalize().context("YANGMAO_PLUGIN_ROOT 不是现有目录")?
            } else if let Some(root) = opt(&args, "--app-root") {
                Path::new(root).canonicalize()?.join("plugins")
            } else {
                db.parent().context("工作台数据库缺少数据目录")?.join("plugin-programs")
            };
            let plugin_root = plugin_root.canonicalize().unwrap_or(plugin_root);
            let plugin_data = db.parent().context("工作台数据库缺少数据目录")?.join("plugins");
            let actual_data = plugin_data.canonicalize().unwrap_or_else(|_| plugin_data.clone());
            if plugin_root.starts_with(&actual_data) || actual_data.starts_with(&plugin_root)
                || plugin_root.starts_with(&plugin_data) || plugin_data.starts_with(&plugin_root) {
                bail!("插件发行目录与插件数据目录必须分开");
            }
            let connection_for_schema = connection(&db)?;
            plugin_host::schema(&connection_for_schema)?;
            if w1 != morning_w1::Execution::Native && daily_database(&db) {
                let day=chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
                    .date_naive().to_string();
                let root=site.join("docs").join("operations").canonicalize()?;
                let authorized=morning_w1::automatic_authority(&connection_for_schema,&root,&day)
                    .ok().flatten().is_some();
                ensure!(!authorized,
                    "W1 本班归属工作台自动执行，但启动参数缺 --w1-native；拒绝无声漏班");
            }
            if !forum_w2_native && daily_database(&db) {
                let day=chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
                    .date_naive().to_string();
                let release=site.join("docs").join("operations").join("runs").join(&day)
                    .join("first-pass/morning/native-forum-w2-release.json");
                let continuous=morning_round::forum_reddit::ownership_decision(&connection_for_schema,&day)?
                    .is_some_and(|v|v["owner"]=="workbench"&&v["enabled"]==true);
                ensure!(!release.is_file()&&!continuous,
                    "论坛/W2 本班已让出工作台执行，但启动参数缺 --forum-w2-native；拒绝无声漏班");
            }
            drop(connection_for_schema);
            let reader_bundle = installed
                .as_ref()
                .map(rollback::reader_bundle)
                .transpose()?
                .flatten();
            let updater = installed.as_ref().map(|bundle| {
                Arc::new(update::Updater::new(
                    bundle.clone(),
                    env::var_os("YANGMAO_INSTALLED_SHELL").is_some_and(|v| v == "1"),
                ))
            });
            let installed_listener = if installed.is_some() {
                Some(tokio::net::TcpListener::bind(SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, port)).await?)
            } else {
                None
            };
            let port = installed_listener
                .as_ref()
                .map(|listener| listener.local_addr().map(|a| a.port()))
                .transpose()?
                .unwrap_or(port);
            let app=Arc::new(App { db, assets,docs:site.join("docs/operations"),reader,port,daily,host_control:host_control.clone(),
                task_clock, video_clock, video_bili_chrome, video_x_live, video_creator_live, growth_observer, relationship_legacy_baseline,
                x_dispatch_fixture,x_short_live, w1,w1_busy:Arc::default(),forum_w2_native,round_source_busy:Arc::default(),
                firefox_observer, observed_firefox:Arc::default(),shared_metrics:Arc::default(),observation_clock,
                plugin_root, plugin_runtime: Default::default(), isolated_api: isolated,
                installed, reader_bundle, updater });
            let handoff_webhook_stop=Arc::new(std::sync::atomic::AtomicBool::new(false));
            if !fixed_observation {
                handoff_notifications::spawn(app.db.clone(), handoff_webhook_stop.clone());
                workbench_webhooks::spawn(app.db.clone(), handoff_webhook_stop.clone());
            }
            plugin_host::register_bundled(&app)?;
            let router=Router::new().route("/",get(index)).route("/assets/:file",get(asset))
                .route("/api/workbench-host",get(workbench_host::read))
                .route("/api/workbench-host/chrome-watchdog",get(workbench_host::browser_watchdog).put(workbench_host::set_browser_watchdog))
                .route("/api/plugins",get(plugin_host::list).post(plugin_host::install))
                .route("/api/plugins/health",get(plugin_host::health))
                .route("/api/plugins/audit",get(plugin_host::audit_log))
                .route("/api/plugins/yangmao.report.snapshot-coverage/report",get(plugin_host::snapshot_report::read).post(plugin_host::snapshot_report::save))
                .route("/api/install/config",get(plugin_host::config).put(plugin_host::set_config))
                .route("/api/install/local-plugin",axum::routing::post(plugin_host::install_local)
                    .layer(axum::extract::DefaultBodyLimit::max(16*1024)))
                .route("/api/install/preflight",get(plugin_host::preflight))
                .merge(update::routes())
                .route("/api/plugins/:id/:action",axum::routing::post(plugin_host::action))
                .route("/api/days",get(dates)).route("/api/days/:date",get(api_day))
                .route("/api/days/:date/creative-plan",get(creative_plan::read).put(creative_plan::save))
                .route("/api/days/:date/creative-plan/history/:revision",get(creative_plan::history))
                .route("/api/days/:date/intake-closeout",get(intake_closeout::status).post(intake_closeout::confirm))
                .route("/api/timeline",get(timeline::read))
                .route("/api/social-overview",get(social_overview::read))
                .route("/api/social-cards",get(social_cards::list).post(social_cards::create))
                .route("/api/social-cards/import-dir",post(social_cards::import_dir))
                .route("/api/social-cards/:id",get(social_cards::read_one).put(social_cards::update))
                .route("/api/social-cards/:id/attach-images",post(social_cards::attach_images)
                    .layer(axum::extract::DefaultBodyLimit::max(24*1024*1024)))
                .route("/api/social-cards/:id/images/:index",get(social_cards::image))
                .route("/api/social-cards/:id/download.zip",get(social_cards::download_zip))
                .route("/api/social-cards/:id/manual-status",post(social_cards::manual_status))
                .route("/api/task-admin",get(task_admin::read))
                .route("/api/browser-routing",get(browser_routing::view).post(browser_routing::update))
                .route("/api/browser-routing/open",axum::routing::post(browser_routing::open_business))
                .route("/api/browser-routing/desktop",get(browser_routing::desktop).put(browser_routing::set_desktop))
                .route("/api/browser-routing/desktop-jobs",axum::routing::post(browser_routing::desktop_jobs))
                .route("/api/browser-routing/shot-jobs",axum::routing::post(browser_routing::shot_jobs)
                    .layer(axum::extract::DefaultBodyLimit::max(24*1024*1024)))
                .route("/api/browser-routing/shots",get(browser_routing::shots).post(browser_routing::shot_create))
                .route("/api/browser-routing/shots/:id",get(browser_routing::shot_detail))
                .route("/api/browser-routing/shots/:id/file",get(browser_routing::shot_file))
                .route("/api/task-admin/relationship-growth-policy",get(growth_policy::read).post(growth_policy::edit))
                .route("/api/task-admin/:task",axum::routing::post(task_admin::apply))
                .route("/api/task-admin/:task/runs",get(task_admin::runs))
                .route("/api/task-admin/:task/config-history",get(task_admin::config_history))
                .route("/api/task-admin/:task/parameters",get(task_parameters::get).put(task_parameters::put))
                .route("/api/task-admin/:task/external-result",get(task_admin::external_result))
                .route("/api/task-admin/daily-review/:date",get(task_admin::daily_review))
                .route("/api/task-admin/weekly-review/:date/:kind",get(task_admin::weekly_review))
                .route("/api/task-admin/patrol-original/:date/:task",get(task_admin::patrol_original))
                .route("/api/task-admin/morning-original/:date/:kind",get(task_admin::morning_original))
                .route("/api/task-admin/runs/:run_id",get(task_admin::detail))
                .route("/api/video-originals/:id",get(video_metrics::original))
                .route("/api/video-metrics/bilibili/release",axum::routing::post(video_metrics::release_bili_api))
                .route("/api/video-metrics/bilibili/chrome",axum::routing::post(video_metrics::bili_chrome::api))
                .route("/api/days/:date/video-metrics/bilibili",axum::routing::post(video_metrics::capture_bili_api))
                .route("/api/days/:date/video-metrics/x",axum::routing::post(video_x::capture_api))
                .route("/api/days/:date/video-metrics/:platform",axum::routing::post(video_creator::capture_api))
                .route("/api/days/:date/video-metrics/:platform/target",get(video_creator::get_target).put(video_creator::bind))
                .route("/api/days/:date/video-metrics/bilibili/targets/:slot",get(video_metrics::read_bili_target).put(video_metrics::bind_bili_target))
                .route("/api/days/:date/evidence/:id",get(evidence))
                .route("/api/days/:date/daily-script/:edition/:key/:sha",get(daily_script::original))
                .route("/api/days/:date/writer-assets/:item/:id",get(writer_assets::read))
                .route("/api/days/:date/native-material/:id",get(morning_public::raw))
                .route("/api/days/:date/media/:fact",axum::routing::post(layout::upload).layer(axum::extract::DefaultBodyLimit::max(layout::MAX_BYTES)))
                .route("/api/days/:date/media/:fact/:id",get(layout::read_media))
                .route("/api/days/:date/calendar",get(calendar::read).post(calendar::apply))
                .route("/api/role-work/open",get(work_handoffs::read_open))
                .route("/api/shop-price-sentinel",get(shop_price_sentinel::read))
                .route("/api/shop-price-sentinel/check",post(shop_price_sentinel::check))
                .route("/api/shop-price-sentinel/daily-brief",get(shop_price_sentinel::daily_brief))
                .route("/api/website-blog",get(website_blog::read))
                .route("/api/website-blog/freshness",get(website_blog::freshness))
                .route("/api/website-blog/backfill-x-articles",axum::routing::post(website_blog::backfill))
                .route("/api/website-blog/:id/record",axum::routing::post(website_blog::record))
                .route("/api/days/:date/role-work/:id/website-publish",axum::routing::post(website_blog::record_for_task))
                .route("/api/days/:date/growth-observation",axum::routing::post(growth_observation::run))
                .route("/api/days/:date/growth-observation/next",axum::routing::post(growth_observation::run_next))
                .route("/api/relationship-unfollow-dispatch",axum::routing::post(relationship::unfollow_queue::serve))
                .route("/api/relationship-follow-dispatch",axum::routing::post(relationship::follow_queue::serve))
                .route("/api/relationship-following-scan",get(relationship::following_scan::read))
                .route("/api/relationship-following-scan/control",axum::routing::post(relationship::following_scan::control))
                .route("/api/relationship-following-scan-dispatch",axum::routing::post(relationship::following_scan::serve))
                .route("/api/relationship-cleanup",get(relationship::following_scan::cleanup::read))
                .route("/api/relationship-cleanup/review",axum::routing::post(relationship::following_scan::cleanup::review))
                .route("/api/relationship-cleanup/batches",axum::routing::post(relationship::following_scan::cleanup::create_batch))
                .route("/api/relationship-cleanup/evidence",get(relationship::following_scan::cleanup::evidence))
                .route("/api/days/:date/daily-production",get(daily_production::read).post(daily_production::apply))
                .route("/api/days/:date/daily-video-publish",get(daily_video_publish::read_day))
                .route("/api/days/:date/daily-video-publish/dispatch",post(daily_video_publish::dispatch_day))
                .route("/api/days/:date/daily-video-publish/jobs/:id/cancel",post(daily_video_publish::cancel_job))
                .route("/api/daily-video/deliver",post(daily_video_publish::deliver_daily_video))
                .route("/api/daily-video-publish/config",get(daily_video_publish::get_config).post(daily_video_publish::save_config))
                .route("/api/daily-video-publish/transport",post(daily_video_publish::transport))
                .route("/api/publisher/overview",get(daily_video_publish::publisher_overview))
                .route("/api/publisher/scan",post(daily_video_publish::publisher_scan))
                .route("/api/publisher/asset",get(daily_video_publish::publisher_asset))
                .route("/api/publisher/pick-dir",post(daily_video_publish::publisher_pick_dir))
                .route("/api/publisher/dispatch",post(daily_video_publish::publisher_dispatch))
                .route("/api/publisher/x-reply-chain",post(daily_video_publish::publisher_x_reply_chain))
                .route("/api/publisher/x-delete-posts",post(daily_video_publish::publisher_x_delete_posts))
                .route("/api/publisher/jobs/:id",get(daily_video_publish::publisher_get_job))
                .route("/api/publisher/jobs/:id/cancel",post(daily_video_publish::publisher_cancel_job))
                .route("/api/publisher/jobs/:id/retry",post(daily_video_publish::publisher_retry_job))
                .route("/api/publisher/jobs/:id/reconcile",post(daily_video_publish::publisher_reconcile_job))
                .route("/api/wechat-mp/overview",get(wechat_mp::overview))
                .route("/api/wechat-mp/config",get(wechat_mp::get_config).post(wechat_mp::save_config))
                .route("/api/wechat-mp/dispatch",post(wechat_mp::dispatch_article))
                .route("/api/wechat-mp/batch-enqueue",post(wechat_mp::batch_enqueue))
                .route("/api/wechat-mp/jobs/:id",get(wechat_mp::job_detail))
                .route("/api/wechat-mp/jobs/:id/retry",post(wechat_mp::retry_dispatch))
                .route("/api/wechat-mp/transport",post(wechat_mp::transport))
                .route("/api/wechat-mp/assets/:id/:key",get(wechat_mp::asset))
                .route("/api/daily-package/preview",post(daily_production::preview))
                .route("/api/days/:date/role-work",get(work_handoffs::read).post(work_handoffs::apply))
                .route("/api/days/:date/role-work/:id/advance-writing",axum::routing::post(work_handoffs::advance_writing))
                .route("/api/days/:date/morning-w1",get(morning_w1::read).post(morning_w1::apply))
                .route("/api/days/:date/morning-x-lists",get(morning_round::x_lists::read).post(morning_round::x_lists::receive))
    .route("/api/x-list-intake",axum::routing::post(morning_round::x_lists::intake_apply)
        .layer(axum::extract::DefaultBodyLimit::max(18*1024*1024)))
                .route("/api/x-list-intake-shadow",axum::routing::post(morning_round::x_shadow::shadow_apply)
        .layer(axum::extract::DefaultBodyLimit::max(18*1024*1024)))
                .route("/api/forum-reddit-intake",axum::routing::post(morning_round::forum_reddit::apply)
        .layer(axum::extract::DefaultBodyLimit::max(24*1024*1024)))
                .route("/api/w1-render-intake",axum::routing::post(w1_render::apply)
        .layer(axum::extract::DefaultBodyLimit::max(8*1024*1024)))
                .route("/api/x-read-scan",axum::routing::post(x_read_scan::apply)
        .layer(axum::extract::DefaultBodyLimit::max(8*1024*1024)))
                .route("/api/days/:date/x-list-intake",get(morning_round::x_lists::intake_read))
                .route("/api/x-post-metrics",axum::routing::post(x_post_metrics::apply))
                .route("/api/days/:date/x-post-metrics",get(x_post_metrics::read))
                .route("/api/days/:date/morning-round",get(morning_round::native::route))
                .route("/api/days/:date/morning-overview",get(morning_overview::read))
                .route("/api/days/:date/morning-overview-artifact/:kind",get(morning_overview::artifact))
                .route("/api/days/:date/role-work/:id",get(work_handoffs::read_one))
                .route("/api/days/:date/writing-handoff",get(writing_handoff::read_day))
                .route("/api/days/:date/writing-handoff/:id",get(writing_handoff::read_one))
                .route("/api/effect-metrics",get(effect_metrics::read))
                .route("/api/writing-handoff/replay",get(writing_handoff::replay).post(writing_handoff::replay))
                .route("/api/days/:date/relationship-parity",get(relationship_parity::read))
                .route("/api/days/:date/role-work/:id/browser",get(browser_work::read).post(browser_work::apply))
                .route("/api/days/:date/role-work/:id/browser/draft",axum::routing::post(browser_work::draft))
                .route("/api/days/:date/role-work/:id/browser/normal",axum::routing::post(browser_work::open_normal))
                .route("/api/days/:date/role-work/:id/browser/normal-relationship",axum::routing::post(browser_work::open_normal_relationship))
                .route("/api/days/:date/role-work/:id/browser/desktop-observations",get(browser_work::read_desktop_observations).post(browser_work::record_desktop_observation))
                .route("/api/days/:date/role-work/:id/browser/relationship",axum::routing::post(growth_observation::run_case))
                .route("/api/days/:date/role-work/:id/x-dispatch",get(x_dispatch::read).post(x_dispatch::apply))
                .route("/api/days/:date/role-work/:id/x-thread",get(x_thread::read).post(x_thread::apply))
                .route("/api/x-thread/transport",axum::routing::post(x_thread_transport::apply))
                .route("/api/browser-extension/jobs",get(extension_jobs::list).post(extension_jobs::apply))
    .route("/api/browser-extension/health",get(extension_jobs::health))
        .route("/api/browser-extension/runtime-activation",get(extension_jobs::runtime_activation_status).post(extension_jobs::request_runtime_activation))
        .route("/api/browser-extension/runtime-activation/preflight",axum::routing::post(extension_jobs::runtime_activation_preflight))
        .route("/api/browser-extension/window-health",get(extension_jobs::window_health))
    .route("/api/browser-extension/tx-active",get(|| async { axum::Json(crate::tx_meter::active_snapshot()) }))
    .route("/api/browser-extension/pool-health",get(|| async { axum::Json(crate::pool::health()) }))
    .route("/api/browser-extension/postverify-policy",get(extension_jobs::postverify_policy_get).post(extension_jobs::postverify_policy_set))
                .route("/browser-extension",get(extension_jobs::page))
                .route("/browser-extension/reader-blank",get(|| async {
                    ([
                        (axum::http::header::CACHE_CONTROL, "no-store"),
                        (axum::http::header::CONTENT_SECURITY_POLICY, "default-src 'none'; frame-ancestors 'none'"),
                    ], axum::response::Html("<!doctype html><meta charset=utf-8><title></title>"))
                }))
                .route("/browser-extension/workbench.js",get(extension_jobs::page_script))
                .route("/api/days/:date/role-work/:id/article-repair",get(article_repair::read).post(article_repair::apply))
                .route("/api/article-shell",post(article_shell::apply)
                    .layer(axum::extract::DefaultBodyLimit::max(24*1024*1024)))
                .route("/api/article-transport",axum::routing::post(article_transport::apply)
                    .layer(axum::extract::DefaultBodyLimit::max(18*1024*1024)))
                .route("/api/article-transport/media/:date/:fact/:id",get(article_transport::media))
                .route("/api/days/:date/topics/:fact",get(topics::read).put(topics::save))
                .route("/api/days/:date/topics/:fact/feedback",axum::routing::post(topics::feedback))
                .route("/api/days/:date/drafts/:fact/:channel",axum::routing::put(save_draft))
                .route("/api/days/:date/drafts/:fact/:channel/writing-handoff",get(writing_handoff::read).post(writing_handoff::apply))
                .route("/api/writing-handoff/notification-config",get(handoff_notifications::read_config).put(handoff_notifications::save_config))
                .route("/api/webhooks/subscriptions",get(workbench_webhooks::list_subscriptions).post(workbench_webhooks::create_subscription))
                .route("/api/webhooks/subscriptions/:id",put(workbench_webhooks::update_subscription).delete(workbench_webhooks::delete_subscription))
                .route("/api/webhooks/subscriptions/:id/ping",post(workbench_webhooks::ping_subscription))
                .route("/api/webhooks/deliveries",get(workbench_webhooks::list_deliveries))
                .route("/api/days/:date/drafts/:fact/x_article/markdown",axum::routing::post(article_markdown::import)
                    .layer(axum::extract::DefaultBodyLimit::max(article_markdown::MAX_REQUEST)))
                .route("/api/days/:date/draft-slots",get(creative_plan::draft_choices).put(mint_draft_slot))
                .route("/api/days/:date/drafts/:fact/:channel/workflow",get(review::read).post(review::apply))
                .route("/api/days/:date/drafts/:fact/:channel/prefill/:rev",get(prefill::read))
                .route("/api/days/:date/drafts/:fact/:channel/x-handoff/:rev",get(manual_x::read).post(manual_x::apply))
                .route("/api/days/:date/drafts/:fact/:channel/receipts/:rev",get(review::receipt))
                .layer(middleware::from_fn_with_state(app.clone(), blocking_write_gate))
                .with_state(app.clone());
            if let Some(listener) = installed_listener {
                let router = router.layer(axum::middleware::from_fn_with_state(app.clone(), update::guard));
                let updater = app.updater.as_ref().context("缺少安装版更新上下文")?;
                println!("YANGMAO_HOST_READY {port}");
                std::io::stdout().flush()?;
                axum::serve(listener, router)
                    .with_graceful_shutdown({
                        let updater = updater.clone();
                        async move { updater.exit_requested().await }
                    })
                    .await?;
                handoff_webhook_stop.store(true,std::sync::atomic::Ordering::Release);
                if let Some(version) = updater.confirmed_rollback() {
                    plugin_host::stop_for_update(&app);
                    if let Err(e) = rollback::apply(app.installed.as_ref().unwrap(), &version) {
                        eprintln!("本机回退未生效：{e:#}");
                    }
                    drop(installed_lease);
                    println!("YANGMAO_REOPEN");
                    std::io::stdout().flush()?;
                } else if let Some(version) = updater.confirmed() {
                    plugin_host::stop_for_update(&app);
                    drop(installed_lease);
                    println!("YANGMAO_UPDATE_READY {version}");
                    std::io::stdout().flush()?;
                }
                return Ok(());
            }
            let listener=tokio::net::TcpListener::bind(SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST,port)).await?;
            let morning=!fixed_observation && args.iter().any(|arg|arg=="--morning-clock");
            let clock_db=app.db.clone();
            let closing=!fixed_observation && args.iter().any(|arg|arg=="--video-replay-clock");
            if closing && daily_database(&clock_db) {bail!("视频归档试跑不能启动在正式工作台");}
            let lock=task_clock.then(||task_admin::start(&clock_db,inherit)).transpose()?;
            let stop=Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (clock_lifetime,clock_done)=tokio::sync::oneshot::channel();
            if !fixed_observation {
    let custodian_db = app.db.clone();
    let custodian_stop = stop.clone();
    if let Err(err) = std::thread::Builder::new().name("checkpoint-custodian".into())
        .spawn(move || pool::checkpoint_custodian(custodian_db, custodian_stop)) {
        eprintln!("checkpoint custodian 启动失败（不阻断服务，WAL 纪律退化）：{err:#}");
    }
    // Interrupt only the overdue writer. Concurrent readers keep their results.
    tx_watchdog::spawn(app.db.clone(), stop.clone());
}
            let clock=morning_schedule::spawn(app,clock_db,morning,if fixed_observation {None} else {legacy_test},closing,lock,stop.clone(),clock_lifetime)?;
            println!("http://127.0.0.1:{port}");
            let shutdown=stop.clone();
            let result=axum::serve(listener,router).with_graceful_shutdown(async move {
                workbench_host::stopping(host_control,clock_done).await;
                shutdown.store(true,std::sync::atomic::Ordering::Release);
            }).await;
            stop.store(true,std::sync::atomic::Ordering::Release);
            handoff_webhook_stop.store(true,std::sync::atomic::Ordering::Release);
            tokio::task::spawn_blocking(move||clock.join().map_err(|_|anyhow::anyhow!("工作台任务时钟异常退出"))).await??;
            result?;
            return Ok(());
        }
        Some("plan-precheck") => {
            // 写手班 precheck 探针：当日创作清单没有非撤题选题行时以退出码 2 拒绝，
            // Orca 班表据此记 skipped_precheck。退出码语义：0=放行，2=确认关闸
            // （与 HTTP 闸同一判定，含闸自身读取失败的 fail-closed），3=探针机械故障
            // （数据库打不开等）——机械故障不能伪装成「已确认没有清单」，由 HTTP 闸兜底。
            // --require-row-kind <kind>：改为「清单行存在」判据（不吃候选池的班次用，
            // 如日报班）——当日清单里存在该类的非撤题行才放行。kind=daily 映射文体
            // 「日报」（避免批处理文件携带非 ASCII 参数的编码坑），其他取值按文体原样匹配。
            let precheck_day = if date.is_empty() {
                writer_intake_gate::beijing_today(chrono::Utc::now())
            } else {
                chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")?;
                date.to_owned()
            };
            let today = writer_intake_gate::beijing_today(chrono::Utc::now());
            let row_kind = args
                .iter()
                .position(|arg| arg == "--require-row-kind")
                .and_then(|at| args.get(at + 1))
                .map(|kind| if kind == "daily" { "日报".to_owned() } else { kind.clone() });
            let verdict = (|| -> Result<writer_intake_gate::Verdict> {
                // 只读打开：探针绝不创建文件/建表。路径写错或库不可读时必须走
                // 机械故障（exit 3），否则会在空库上得出「没有清单」的假判读。
                let c = Connection::open_with_flags(
                    &db,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )?;
                c.busy_timeout(std::time::Duration::from_secs(5))?;
                if let Some(format) = row_kind.as_deref() {
                    let count = writer_intake_gate::active_items_in_format(&c, &precheck_day, format)?;
                    let count = count.unwrap_or(0);
                    let blocked = count < 1;
                    return Ok(writer_intake_gate::Verdict {
                        blocked,
                        detail: serde_json::json!({
                            "gate": "plan_row_presence",
                            "format": format,
                            "day": precheck_day,
                            "active_items": count,
                            "blocked": blocked,
                            "reason_code": if blocked { "plan_row_missing" } else { "" },
                            "reason": if blocked {
                                format!("当日创作清单没有非撤题的「{format}」行")
                            } else {
                                String::new()
                            },
                        }),
                    });
                }
                writer_intake_gate::evaluate(&c, &precheck_day, &today)
            })();
            match verdict {
                Ok(v) if !v.blocked => {
                    println!("{}", serde_json::to_string(&v.detail)?);
                    std::process::exit(0);
                }
                Ok(v) => {
                    eprintln!("{}", serde_json::to_string(&v.detail)?);
                    std::process::exit(2);
                }
                Err(error) => {
                    eprintln!("取料闸自检机械故障：{error:#}");
                    std::process::exit(3);
                }
            }
        }
        _ => bail!("用法：yangmao-ops import|serve|today|candidate|inbox|drafts|morning|plan-precheck [--date YYYY-MM-DD]"),
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

// ===== 真实 finish 入口定向测试(item 297,站长退回意见 12-14 二轮)=====
// 原测试直调 settle_short_check 绕过实际拒绝点,原发布回执不变是必然。
// 本组测试走与生产完全相同的 apply(State,HeaderMap,Json) 入口:领用、
// 租约、意图、每日单核验、预确认证据、终态拒绝全部沿真实代码路径。
// 夹具库在临时独立路径(tempdir/ym-ops-test-<pid>/ops.sqlite3),
// daily_database 在 cfg(test) 下豁免路径校验——任何人在主仓跑 cargo test
// 都绝不触碰在产 state/ops.sqlite3,这是数据完整性底线。
#[cfg(test)]
mod finish_entry_tests {
    use super::*;
    use axum::http::header::HeaderValue;
    use std::sync::Mutex;

    static DB_LOCK: Mutex<()> = Mutex::new(());

    fn test_db() -> PathBuf {
        std::env::temp_dir().join(format!("ym-ops-test-{}", std::process::id())).join("ops.sqlite3")
    }

    pub(crate) fn test_app() -> Arc<App> {
        Arc::new(App {
            db: test_db(), assets: PathBuf::from("assets"), docs: PathBuf::from("docs"),
            reader: PathBuf::from("reader"), port: 8774, daily: true,
            host_control: None, task_clock: false, video_clock: false,
            video_bili_chrome: false, video_x_live: false, video_creator_live: false,
            growth_observer: false, relationship_legacy_baseline: false,
            x_dispatch_fixture: false, x_short_live: false,
            w1: morning_w1::Execution::Disabled,
            w1_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            forum_w2_native: false,
            round_source_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            firefox_observer: None,
            observed_firefox: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shared_metrics: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            observation_clock: None,
            plugin_root: PathBuf::from("plugins"),
            plugin_runtime: Default::default(),
            isolated_api: false,
            installed: None,
            reader_bundle: None,
            updater: None,
        })
    }

    pub(crate) fn host_headers() -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8774"));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://127.0.0.1:8774"));
        h.insert("x-ym-extension-pairing", HeaderValue::from_static("test-pairing-token"));
        h
    }

    // 种子:一条 confirm 终态(或指定状态)的发布单 + 一条 reading 中的每日回采对账单。
    // 生产语义:finish 要求 metrics_reconcile 租约与浏览器单租约是同一枚(捆绑发放),
    // 种子照实统一;task 按 base 错开避开 (day,task,rev,purpose) 唯一索引。
    fn seed_pair(db: &Path, base: i64, job_state: &str, scan_evidence: bool, intent: &str) {
        let c = connection(db).unwrap();
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'test-pairing-token',?1) ON CONFLICT(id) DO UPDATE SET token=excluded.token,paired_at=excluded.paired_at", [chrono::Utc::now().to_rfc3339()]).unwrap();
        c.execute("DELETE FROM browser_extension_jobs WHERE id=?1", [base]).unwrap();
        c.execute("DELETE FROM x_post_metrics_jobs WHERE id=?1 OR post_job=?2", rusqlite::params![base + 100000, base]).unwrap();
        let permalink = format!("https://x.com/ymtuanlive/status/213000000000000{}", base % 900 + 100);
        let stored = if scan_evidence {
            serde_json::json!({"settled_by":"read_scan_verify","permalink":permalink,
                "published_at":intent,"scan":"automatic_thread"}).to_string()
        } else {
            serde_json::json!({"settled_by":"manual_confirm","permalink":permalink,"published_at":intent}).to_string()
        };
        let deadline = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
        let lease = format!("lease-{}", base);
        c.execute(
            "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,lease,receipt)
             VALUES(?1,'2026-12-14',?2,'writer',1,'publish','chrome',?3,?4,?5,?6,?7,?8,?9,?10)",
            rusqlite::params![base, base,
                serde_json::json!({"body":"定向测试稿 body","fact":"t1","revision":1,"fingerprint":"fp","source_task":base}).to_string(),
                job_state, deadline, deadline.clone(), deadline.clone(), intent, lease, stored]
        ).unwrap();
        let target = (chrono::Utc::now() + chrono::Duration::milliseconds(base % 997)).to_rfc3339();
        c.execute(
            "INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at,claimed_at,lease)
             VALUES(?1,?2,'','','每日回采',?3,'reading',?4,?5,?4,?4,?6)",
            rusqlite::params![base + 100000, base,
                serde_json::json!({"post_job":base,"daily_reconcile":{"intent":intent}}).to_string(),
                target, (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339(), lease]
        ).unwrap();
    }

    fn finish_payload(base: i64, result: &str, receipt: Value) -> Value {
        let lease = format!("lease-{}", base);
        serde_json::json!({
            "action": "finish", "id": base, "lease": lease,
            "metrics_reconcile": {"id": base + 100000, "lease": lease},
            "state": result, "receipt": receipt
        })
    }

    fn scan_readback(intent: &str, base: i64) -> Value {
        serde_json::json!({
            "permalink": format!("https://x.com/ymtuanlive/status/213000000000000{}", base % 900 + 100),
            "published_at": intent, "body": "定向测试稿 body", "account": "@ymtuanlive",
            "image_count": 0
        })
    }

    async fn apply_once(app: &Arc<App>, payload: Value) -> ApiResult<Json<Value>> {
        extension_jobs::apply(axum::extract::State(app.clone()), host_headers(), axum::Json(payload)).await
    }

    pub(crate) fn err_text(out: &ApiResult<Json<Value>>) -> String {
        match out { Err(e) => e.1.clone(), Ok(_) => String::new() }
    }

    // 主用例:扫描预确认的 finish 走真实入口 recorded=true,原发布回执
    // 逐字节不变、状态不动、授权闭合不受影响;每日单落 received/reconciled。
    // 修复前同一调用在「已有终态」处拒收(prefix-run-evidence.txt 留档)。
    #[tokio::test]
    async fn finish_entry_scan_preconfirmed_settles_without_touching_original() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let base = 9101i64;
        let intent = chrono::Utc::now().to_rfc3339();
        seed_pair(&app.db, base, "confirmed", true, &intent);
        let out = apply_once(&app, finish_payload(base, "confirmed", scan_readback(&intent, base))).await;
        assert!(out.is_ok(), "扫描预确认的 finish 必须走通实际入口,错={}", err_text(&out));
        let v = out.map_err(|e| e.1).unwrap().0;
        assert_eq!(v["recorded"], serde_json::json!(true));
        let c = connection(&app.db).unwrap();
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM browser_extension_jobs WHERE id=?1", [base], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(state, "confirmed", "原发布单状态一个字不动");
        assert!(receipt.contains("\"settled_by\":\"read_scan_verify\""), "原回执必须仍是扫描确认那份");
        assert!(!receipt.contains("定向测试稿 body"), "回读内容绝不覆写进原回执");
        let (mstate, mreceipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM x_post_metrics_jobs WHERE id=?1", [base + 100000], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(mstate, "received");
        assert!(mreceipt.contains("\"outcome\":\"reconciled\""));
        let armed: i64 = c.query_row(
            "SELECT count(*) FROM x_post_metrics_jobs WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile') IS NULL", [base], |r| r.get(0)).unwrap();
        assert_eq!(armed, 1, "同一对账武装指标单只派一条");
        let reconcile_of: i64 = c.query_row(
            "SELECT json_extract(packet,'$.reconcile_of') FROM x_post_metrics_jobs WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile') IS NULL",
            [base], |r| r.get(0)).unwrap();
        assert_eq!(reconcile_of, base + 100000);
    }

    // 修复前行为的保留证据:confirmed 但确认来源不是 read_scan_verify
    // (手工/重放)时,豁免四条件缺一,照样走原「已有终态」拒绝路径。
    #[tokio::test]
    async fn finish_entry_manual_source_confirmed_still_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let base = 9201i64;
        let intent = chrono::Utc::now().to_rfc3339();
        seed_pair(&app.db, base, "confirmed", false, &intent);
        let out = apply_once(&app, finish_payload(base, "confirmed", scan_readback(&intent, base))).await;
        assert!(err_text(&out).contains("已有终态"), "非扫描来源的 confirmed 必须照旧拒绝,得到={}", err_text(&out));
    }

    // 异链接:回读与扫描确认不逐字一致必须拒绝,绝不豁免放行。
    #[tokio::test]
    async fn finish_entry_mismatched_link_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let base = 9301i64;
        let intent = chrono::Utc::now().to_rfc3339();
        seed_pair(&app.db, base, "confirmed", true, &intent);
        let mut rb = scan_readback(&intent, base);
        rb["permalink"] = serde_json::json!("https://x.com/ymtuanlive/status/213999999999999999");
        let out = apply_once(&app, finish_payload(base, "confirmed", rb)).await;
        let err = err_text(&out);
        assert!(err.contains("不符"), "异链接必须拒绝,得到={err}");
    }

    // 异时刻:回读发布时刻与扫描确认时刻不同,拒绝。
    #[tokio::test]
    async fn finish_entry_mismatched_moment_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let base = 9401i64;
        let intent = chrono::Utc::now().to_rfc3339();
        seed_pair(&app.db, base, "confirmed", true, &intent);
        let mut rb = scan_readback(&intent, base);
        rb["published_at"] = serde_json::json!("2020-01-01T00:00:00Z");
        let out = apply_once(&app, finish_payload(base, "confirmed", rb)).await;
        assert!(out.is_err(), "异时刻必须拒绝");
    }

    // 受限结局如实落账(266-268 实证教训):结局保留 access_stop/failed,
    // 同一意图已被 read_scan_verify 独立核实的事实单独记录来源,绝不虚构回读成功。
    #[tokio::test]
    async fn finish_entry_access_stop_records_independent_confirmation_honestly() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let base = 9501i64;
        let intent = chrono::Utc::now().to_rfc3339();
        seed_pair(&app.db, base, "confirmed", true, &intent);
        let rb = serde_json::json!({"reason":"rate_limit"});
        let out = apply_once(&app, finish_payload(base, "access_stop", rb)).await;
        assert!(out.is_ok(), "受限结局必须如实落账,错={}", err_text(&out));
        let c = connection(&app.db).unwrap();
        let (mstate, mreceipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM x_post_metrics_jobs WHERE id=?1", [base + 100000], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(mstate, "failed", "受限结局如实 failed,绝不虚构 reconciled");
        let parsed: Value = serde_json::from_str(&mreceipt).unwrap();
        assert_eq!(parsed["outcome"], serde_json::json!("access_stop"), "结局原样保留");
        let indep = &parsed["independent_confirmation"];
        assert_eq!(indep["source"], serde_json::json!("read_scan_verify"),
            "同一意图的独立核实必须单独记录来源");
        assert!(indep["permalink"].as_str().unwrap().contains("213000000000000"), "链接引自扫描确认存执");
    }

    // 终身去重撤销的实证(直测结算层,幂等语义的最小单元):
    // 同一 reconcile key 幂等不重复派单;历史失败或其他 key 不压制新对账。
    #[test]
    fn settle_dedupe_scoped_to_same_reconcile() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let mut conn = connection(&app.db).unwrap();
        let tx = conn.transaction().unwrap();
        let base = 9701i64;
        let at = chrono::Utc::now().to_rfc3339();
        let url = format!("https://x.com/ymtuanlive/status/213000000000000{}", base % 900 + 100);
        tx.execute("DELETE FROM x_post_metrics_jobs WHERE post_job=?1", [base]).unwrap();
        // target_at 逐次错开一秒:(post_job,target_at) 唯一索引是生产结构,
        // 两条每日对账单同一秒本来就不可能并存,错开即真实形态。
        for (i, extra) in [100000i64, 100001].iter().enumerate() {
            let tat = (chrono::Utc::now() + chrono::Duration::seconds(i as i64)).to_rfc3339();
            tx.execute(
                "INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
                 VALUES(?1,?2,'','','每日回采',?3,'reading',?4,?4,?4)",
                rusqlite::params![base + extra, base,
                    serde_json::json!({"post_job":base,"daily_reconcile":{"intent":at}}).to_string(), tat]
            ).unwrap();
        }
        let rb = serde_json::json!({"permalink": url, "published_at": at});
        let count_armed = |tx: &Connection| -> i64 {
            tx.query_row("SELECT count(*) FROM x_post_metrics_jobs WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile') IS NULL",
                [base], |r| r.get(0)).unwrap()
        };
        settle_one(&tx, base + 100000, base, &rb, &at);
        assert_eq!(count_armed(&tx), 1, "首次确认武装一条指标单");
        settle_one(&tx, base + 100000, base, &rb, &at);
        assert_eq!(count_armed(&tx), 1, "同 reconcile 幂等不重复派单");
        tx.execute("UPDATE x_post_metrics_jobs SET state='failed' WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile') IS NULL", [base]).unwrap();
        // 另一次对账有自己的结算时刻(生产里 target_at=结算时刻,两次对账
        // 时刻字符串必然不同);历史失败行不占幂等名额,新对账必须照常武装。
        let at2 = (chrono::Utc::now() + chrono::Duration::seconds(5)).to_rfc3339();
        settle_one(&tx, base + 100001, base, &rb, &at2);
        assert_eq!(count_armed(&tx), 2, "历史失败单不得压制新对账的回采武装");
        tx.rollback().unwrap();
    }

    fn settle_one(tx: &Connection, key: i64, short: i64, rb: &Value, at: &str) {
        crate::x_post_metrics::settle_short_check(tx, key, short, "confirmed", rb, at).map_err(|e| e.1).unwrap();
    }

    // 正式授单/领取/交回/汇总读取路径的隔离夹具。只写临时 SQLite，不碰生产。
    #[tokio::test]
    async fn evening_x_metrics_official_gate_accepts_unique_and_rejects_conflicts() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 专属临时库：共享 test_app 库会残留其他 finish 用例自动武装的待领取
        // 指标单，next 按 target_at,id 合法先返回那条，无法定向验证本用例的
        // 唯一 ID 与未知 ID 冻结语义。
        let mut fixture = (*test_app()).clone();
        fixture.db = test_app().db.with_file_name("evening-x-metrics.sqlite3");
        let app = Arc::new(fixture);
        {
            let c = connection(&app.db).unwrap();
            extension_jobs::schema(&c).unwrap();
            c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'test-pairing-token','2026-12-17T00:00:00Z') ON CONFLICT(id) DO UPDATE SET token=excluded.token,paired_at=excluded.paired_at", []).unwrap();
            task_admin::schema(&c).unwrap();
            c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_post_metrics',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')", []).unwrap();
        }
        // 授单接口只接受未来时刻；给足未来余量，授单后再显式拨到已到期，
        // 不让多次授单的执行耗时反过来决定测试成败。
        let target = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let mut grant_ids = Vec::new();
        for index in 0..3 {
            let job = 9600 + index as i64;
            let c = connection(&app.db).unwrap();
            c.execute(
                "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,lease,receipt)
                 VALUES(?1,'2026-12-17',?2,'writer',1,'publish','chrome',?3,'unknown',?4,?5,?4,?4,'fixture-lease','{}')",
                rusqlite::params![job, job, json!({"body":"fixture body","media":{"sha256":"fixture"}}).to_string(), target, target]
            ).unwrap();
            let out = x_post_metrics::apply(
                State(app.clone()), host_headers(),
                Json(json!({"action":"grant","post_job":job,"target_at":target,"actor":"站长"})),
            ).await;
            assert!(out.is_ok(), "grant 失败: {}", err_text(&out));
            grant_ids.push(out.unwrap().0["job_id"].as_i64().unwrap());
        }
        // 无唯一 ID 的单维持 lookup，不因零 mutation 触发 remove(0)。
        let grant = x_post_metrics::apply(
            State(app.clone()), host_headers(),
            Json(json!({"action":"grant","post_job":9600,"target_at":target,"actor":"站长"})),
        ).await.unwrap().0;
        assert_eq!(grant["idempotent"], json!(true), "同一业务日同一发布意图应幂等返回已有单");
        // 授单成功后把夹具直接拨到已到期，不用 wall-clock 余量赌调度延迟。
        let mature = (chrono::Utc::now() - chrono::Duration::seconds(1)).to_rfc3339();
        connection(&app.db).unwrap()
            .execute("UPDATE x_post_metrics_jobs SET target_at=?1", rusqlite::params![mature])
            .unwrap();
        let unknown_id = grant_ids[0];
        let next = x_post_metrics::apply(
            State(app.clone()), host_headers(),
            Json(json!({"action":"next","profile_lookup":true})),
        ).await.unwrap().0;
        assert_eq!(next["job"]["id"], json!(unknown_id));
        let c = connection(&app.db).unwrap();
        let packet: String = c.query_row("SELECT packet FROM x_post_metrics_jobs WHERE id=?1", [unknown_id], |r| r.get(0)).unwrap();
        let packet: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(packet["media_expectation"], json!(1));
        assert!(packet["lookup"].is_object());

        // 唯一 ID 冻结后，三字段必须同值，能够通过生产 transport 的 packet 校验。
        let paired = {
            let mut app_mut = (*app).clone();
            app_mut.db = app.db.with_extension("paired.sqlite3");
            Arc::new(app_mut)
        };
        {
            let c = connection(&paired.db).unwrap();
            extension_jobs::schema(&c).unwrap();
            crate::browser_routing::schema(&c).unwrap();
            task_admin::schema(&c).unwrap();
            let at = chrono::Utc::now().to_rfc3339();
            c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'test-pairing-token',?1) ON CONFLICT(id) DO UPDATE SET token=excluded.token,paired_at=excluded.paired_at", [&at]).unwrap();
            c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_post_metrics',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')", []).unwrap();
            let executable = crate::browser_routing::find_engine("chrome").unwrap().to_string_lossy().into_owned();
            c.execute("INSERT INTO desktop_browser_preferences(scope,engine,updated_at) VALUES('global','chrome',?1) ON CONFLICT(scope) DO UPDATE SET engine=excluded.engine,updated_at=excluded.updated_at", [&at]).unwrap();
            c.execute("INSERT INTO desktop_browser_identities(scope,instance_id,profile_id,executable,managed_by,updated_at) VALUES('global','inst-evening-fixture','prof-evening-fixture',?1,'yangmao-ops',?2) ON CONFLICT(scope) DO UPDATE SET instance_id=excluded.instance_id,profile_id=excluded.profile_id,executable=excluded.executable,managed_by=excluded.managed_by,updated_at=excluded.updated_at", rusqlite::params![executable, &at]).unwrap();
            c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','inst-evening-fixture','prof-evening-fixture',?1)", [&at]).unwrap();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count) VALUES('evening-fixture-build',?1,'0.3.150','chrome-extension://evening-fixture','inst-evening-fixture','chrome','prof-evening-fixture',?1,?1,1) ON CONFLICT(build_id,booted_at) DO UPDATE SET instance_uuid=excluded.instance_uuid,engine=excluded.engine,profile_tag=excluded.profile_tag,last_seen_at=excluded.last_seen_at", [&at]).unwrap();
            c.execute(
                "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,lease,receipt)
                 VALUES(380,'2026-12-17',380,'writer',1,'publish','chrome',?,'unknown','2026-12-17T00:00:00Z','2026-12-17T02:00:00Z','2026-12-17T00:00:00Z','2026-12-17T00:00:00Z','lease',?)",
                rusqlite::params![
                    json!({"body":"fixture body","media":{"sha256":"fixture"}}).to_string(),
                    json!({"mutation_evidence":{"mutations":[{"derived":{"tweet_rest_id":"2133118811200979417"}}]}}).to_string()
                ],
            ).unwrap();
        }
        let paired_target = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let grant = x_post_metrics::apply(
            State(paired.clone()), host_headers(),
            Json(json!({"action":"grant","post_job":380,"target_at":paired_target,"actor":"站长"})),
        ).await;
        assert!(grant.is_ok(), "grant 380: {}", err_text(&grant));
        let paired_id = grant.unwrap().0["job_id"].as_i64().unwrap();
        let mature = (chrono::Utc::now() - chrono::Duration::seconds(1)).to_rfc3339();
        connection(&paired.db).unwrap()
            .execute("UPDATE x_post_metrics_jobs SET target_at=?1 WHERE id=?2", rusqlite::params![mature, paired_id])
            .unwrap();
        let captured = json!({
            "action":"finish","id":paired_id,"lease":"missing","outcome":"capture",
            "capture":{
                "permalink":"https://x.com/ymtuanlive/status/2133118811200979417",
                "status_id":"2133118811200979417","author":"@ymtuanlive",
                "published_at":"2026-12-16T00:00:00Z",
                "metrics":{"impressions":null,"impressions_source":null,"impressions_unavailable":"analytics_entry_absent"},
                "readback":{"image_count":1,"image_loaded":true,"photo_count":1},
                "evidence":{"account":"@ymtuanlive","media":{"image_count":1,"image_loaded":true,"photo_count":1}}
            }
        });
        // 缺租约先被生产入口拒绝；领取后释放 lease，正式 finish 按冻结 ID 入库。
        let missing_lease = x_post_metrics::apply(State(paired.clone()), host_headers(), Json(captured.clone())).await;
        assert!(missing_lease.is_err());
        let claim = x_post_metrics::apply(
            State(paired.clone()), host_headers(),
            Json(json!({"action":"claim","id":paired_id,"profile_lookup":true,
                "browser":{"engine":"chrome","instance_id":"inst-evening-fixture","profile_id":"prof-evening-fixture"}})),
        ).await.unwrap().0;
        let lease = claim["job"]["lease"].as_str().unwrap().to_owned();
        let mut accepted = captured;
        accepted["lease"] = json!(lease);
        let mut conflict = accepted.clone();
        conflict["capture"]["status_id"] = json!("2139999999999999999");
        conflict["capture"]["permalink"] = json!("https://x.com/ymtuanlive/status/2139999999999999999");
        let rejected = x_post_metrics::apply(State(paired.clone()), host_headers(), Json(conflict)).await;
        assert!(rejected.is_err(), "有效租约上的冲突 ID 必须拒收");
        assert!(err_text(&rejected).contains("身份核验"), "冲突必须命中身份闸门: {}", err_text(&rejected));
        let done = x_post_metrics::apply(State(paired.clone()), host_headers(), Json(accepted.clone())).await;
        assert!(done.is_ok(), "正式 finish 必须接受唯一冻结 ID 和正确媒体，错={}", err_text(&done));
        let c = connection(&paired.db).unwrap();
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM x_post_metrics_jobs WHERE id=?1",[paired_id],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(state, "received");
        let receipt: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["media_check"], json!("verified"));
        assert_eq!(receipt["readback"]["image_count"], json!(1));
        // 缺图和重复回执均不得造第二份样本。
        let count: i64 = c.query_row("SELECT COUNT(*) FROM x_post_metrics_jobs",[],|r|r.get(0)).unwrap();
        assert_eq!(count, 1);
        let repeated = x_post_metrics::apply(State(paired.clone()), host_headers(), Json(accepted.clone())).await;
        assert!(repeated.is_err(), "同一租约已被交回，不得再次领用");
        let after: i64 = c.query_row("SELECT COUNT(*) FROM x_post_metrics_jobs",[],|r|r.get(0)).unwrap();
        assert_eq!(after, 1, "重复回执不得新增任何单据或样本");
    }
}

#[cfg(test)]
mod external_slot_tests {
    use super::*;
    use axum::http::header::HeaderValue;

    fn isolated_app(name: &str) -> Arc<App> {
        let mut fixture = (*finish_entry_tests::test_app()).clone();
        let nonce = chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default();
        fixture.db = std::env::temp_dir().join(format!(
            "ym-ops-external-slot-{}-{name}-{nonce}.sqlite3",
            std::process::id()
        ));
        Arc::new(fixture)
    }

    fn json_headers() -> HeaderMap {
        let mut headers = finish_entry_tests::host_headers();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers
    }

    async fn mint(app: &Arc<App>, day: &str, payload: Value) -> ApiResult<Json<Value>> {
        mint_draft_slot(
            State(app.clone()),
            Route(day.to_owned()),
            json_headers(),
            Bytes::from(serde_json::to_vec(&payload).unwrap()),
        )
        .await
    }

    async fn save_first_revision(
        app: &Arc<App>,
        day: &str,
        fact: &str,
        plan_id: &str,
    ) -> ApiResult<Json<Value>> {
        save_draft(
            State(app.clone()),
            Route((day.to_owned(), fact.to_owned(), "x".to_owned())),
            json_headers(),
            Bytes::from(serde_json::to_vec(&json!({
                "plan_item_id":plan_id,
                "plan_item_version":1,
                "title":"无卡直出隔离稿",
                "body":"本机隔离验证：直出槽位可以正常写首版。",
                "expected_revision":0,
            }))
            .unwrap()),
        )
        .await
    }

    fn seed_plan(app: &Arc<App>, day: &str, plan_id: &str, materials: Value) {
        let c = connection(&app.db).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        let snapshot = json!({
            "request_key":plan_id,
            "priority":"P1",
            "format":"短帖",
            "section":"X",
            "title":"无卡直出隔离选题",
            "direction":"按原始来源写一条短帖",
            "materials":materials,
            "carrier":"X",
            "gate":null,
            "withdrawn":false,
            "superseded_by":null,
        });
        c.execute(
            "INSERT INTO plan_items VALUES (?1,?2,?3,?4,?5,1)",
            params![plan_id, day, plan_id, &at, "隔离测试"],
        )
        .unwrap();
        c.execute(
            "INSERT INTO plan_item_versions VALUES (?1,1,'create',?2,'隔离测试','隔离试验',?3)",
            params![plan_id, snapshot.to_string(), &at],
        )
        .unwrap();
    }

    fn seed_watch_candidate(app: &Arc<App>, day: &str, key: &str) {
        let c = connection(&app.db).unwrap();
        let snapshot = json!({
            "date":day,
            "facts":[],
            "candidates":[{
                "id":key,
                "title":"待核候选",
                "summary":"watch 状态不允许起稿",
                "status":"watch",
                "evidence":null,
                "links":[],
                "pool":"隔离池"
            }],
            "inbox":[]
        });
        c.execute(
            "INSERT INTO snapshots VALUES (?1,?2,1)",
            params![day, snapshot.to_string()],
        )
        .unwrap();
    }

    #[tokio::test]
    async fn external_mint_freezes_source_resolves_and_writes_first_revision() {
        let app = isolated_app("success");
        let day = "2026-12-27";
        let plan_id = "PLAN-EXT-SUCCESS";
        let source_ref = "https://x.com/example/status/1234567890123456789";
        seed_plan(&app, day, plan_id, json!([]));
        let payload = json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x",
            "mode":"external",
            "source_kind":"x_raw",
            "source_ref":source_ref,
        });

        let first_out = mint(&app, day, payload.clone()).await;
        assert!(first_out.is_ok(), "无卡直出铸槽必须成功：{}", finish_entry_tests::err_text(&first_out));
        let first = first_out.unwrap().0;
        let key = first["key"].as_str().unwrap().to_owned();
        let source_key = first["slot_source"]["source_key"].as_str().unwrap().to_owned();
        assert!(key.starts_with("D-20261227-"));
        assert!(source_key.starts_with("E-20261227-"));
        assert_eq!(first["source"]["source_kind"], json!("x_raw"));
        assert_eq!(first["source"]["source_ref"], json!(source_ref));
        assert_eq!(first["slot_source"]["source_kind"], json!("x_raw"));
        assert_eq!(first["slot_source"]["source_ref"], json!(source_ref));

        let repeated = mint(&app, day, payload.clone()).await.unwrap().0;
        assert_eq!(repeated["key"], json!(key));
        assert_eq!(repeated["reused"], json!(true), "零版本空槽必须幂等复用");

        let db = connection(&app.db).unwrap();
        let resolved = writing_source::resolve(&db, &app.docs, day, &key).unwrap().unwrap();
        assert_eq!(resolved["source_kind"], json!("x_raw"));
        assert_eq!(resolved["source_ref"], json!(source_ref));
        assert_eq!(resolved["writable"], json!(true));
        assert!(resolved.get("source_unavailable").is_none(), "直出来源以冻结快照为权威，不是缺失卡");
        let direct = writing_source::resolve(&db, &app.docs, day, &source_key).unwrap().unwrap();
        assert_eq!(direct["source_ref"], json!(source_ref));
        let listed = drafts(&db, day).unwrap();
        assert_eq!(listed[0]["slot_source"]["source_kind"], json!("x_raw"));
        assert_eq!(listed[0]["slot_source"]["source_ref"], json!(source_ref));
        drop(db);

        let saved_out = save_first_revision(&app, day, &key, plan_id).await;
        assert!(saved_out.is_ok(), "直出空槽必须能写首版：{}", finish_entry_tests::err_text(&saved_out));
        let saved = saved_out.unwrap().0;
        assert_eq!(saved["revision"], json!(1));
        assert_eq!(saved["slot_source"]["source_kind"], json!("x_raw"));

        let next = mint(&app, day, payload).await.unwrap().0;
        assert_eq!(next["reused"], json!(false));
        assert_ne!(next["key"], json!(key));
        assert_eq!(next["slot_index"], json!(2), "写完首版后同一外部来源仍可铸下一篇独立稿");
    }

    #[tokio::test]
    async fn repeated_identical_x_put_does_not_bump_revision_or_bypass_gate() {
        let app = isolated_app("repeat-save-gate");
        let day = "2026-12-27";
        let plan_id = "PLAN-EXT-REPEAT-SAVE";
        seed_plan(&app, day, plan_id, json!([]));
        let minted = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x",
            "mode":"external",
            "source_kind":"x_raw",
            "source_ref":"https://x.com/example/status/1234567890123456789",
        })).await.unwrap().0;
        let key = minted["key"].as_str().unwrap().to_owned();
        connection(&app.db).unwrap().execute(
            "INSERT INTO local_media(day,fact,id,mime,bytes) VALUES(?1,?2,'img-a','image/png',?3)",
            params![day, key, vec![1u8]],
        ).unwrap();
        let payload = |expected: i64| json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "title":"重复保存硬闸标题",
            "body":"同一标题正文与附件重复保存不得空涨版本。",
            "attachment_ids":["img-a"],
            "expected_revision":expected,
        });
        let save = |expected: i64| {
            save_draft(
                State(app.clone()),
                Route((day.to_owned(), key.clone(), "x".to_owned())),
                json_headers(),
                Bytes::from(serde_json::to_vec(&payload(expected)).unwrap()),
            )
        };

        let first = save(0).await.unwrap().0;
        assert_eq!(first["revision"], json!(1));
        let repeated = save(1).await.unwrap().0;
        assert_eq!(repeated["revision"], json!(1), "完全相同的标题/正文/附件不得空涨 rev");
        let db = connection(&app.db).unwrap();
        let versions: i64 = db.query_row(
            "SELECT COUNT(*) FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x'",
            params![day, key],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(versions, 1);
        let review_key = (day.to_owned(), key, "x".to_owned());
        let err = crate::review::perform_approve_http_for_test(&db, &review_key, 1, "重复保存后原样通过", "哈基米").unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(err.1.contains("x_short_rev1_approve_forbidden"), "unexpected err: {}", err.1);
    }

    #[tokio::test]
    async fn external_mint_rejects_plan_that_already_lists_materials() {
        let app = isolated_app("materials");
        let day = "2026-12-27";
        let plan_id = "PLAN-EXT-MATERIALS";
        seed_plan(&app, day, plan_id, json!(["P-20261227-01"]));
        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x",
            "mode":"external",
            "source_kind":"hn",
            "source_ref":"https://news.ycombinator.com/item?id=123",
        }))
        .await;
        let error = match out {
            Err(error) => error,
            Ok(_) => panic!("有卡选题不得走外部直出铸槽"),
        };
        assert_eq!(error.0, StatusCode::CONFLICT);
        assert!(error.1.contains("external_slot_materials_present"));
    }

    #[tokio::test]
    async fn external_mint_requires_source_kind_and_original_reference() {
        let app = isolated_app("missing-ref");
        let out = mint(&app, "2026-12-27", json!({
            "plan_item_id":"PLAN-EXT-MISSING",
            "plan_item_version":1,
            "channel":"x",
            "mode":"external",
            "source_kind":"x_raw"
        }))
        .await;
        let error = match out {
            Err(error) => error,
            Ok(_) => panic!("缺原始引用不得铸槽"),
        };
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        assert!(error.1.contains("external_slot_source_required"));
    }

    #[tokio::test]
    async fn external_key_cannot_be_minted_through_card_mode() {
        let app = isolated_app("external-key-card-mode");
        let out = mint(&app, "2026-12-27", json!({
            "plan_item_id":"PLAN-EXT-MISSING",
            "plan_item_version":1,
            "channel":"x",
            "source_day":"2026-12-27",
            "source_key":"E-20261227-134fe269b233ae2b"
        }))
        .await;
        let error = match out {
            Err(error) => error,
            Ok(_) => panic!("E- 直出来源不得走素材卡模式"),
        };
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        assert!(error.1.contains("mode:\"external\""));
    }

    #[tokio::test]
    async fn card_watch_gate_remains_a_hard_conflict() {
        let app = isolated_app("watch-gate");
        let day = "2026-12-27";
        let candidate = "C-20261227-01";
        let plan_id = "PLAN-CARD-WATCH";
        seed_watch_candidate(&app, day, candidate);
        seed_plan(&app, day, plan_id, json!([candidate]));
        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x",
            "source_day":day,
            "source_key":candidate,
        }))
        .await;
        let error = match out {
            Err(error) => error,
            Ok(_) => panic!("watch 候选必须继续被硬闸拦截"),
        };
        assert_eq!(error.0, StatusCode::CONFLICT);
        assert!(error.1.contains("当前未就绪"), "原 P-/C- watch 拦截语义不得改变：{}", error.1);
    }

    fn seed_longread_plan(app: &Arc<App>, day: &str, plan_id: &str, materials: Value) {
        let c = connection(&app.db).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        let snapshot = json!({
            "request_key":plan_id,
            "priority":"P1",
            "format":"长文",
            "section":"X",
            "title":"长文入台隔离选题",
            "direction":"按清单素材写 X 长文",
            "materials":materials,
            "carrier":"X",
            "gate":null,
            "withdrawn":false,
            "superseded_by":null,
        });
        c.execute(
            "INSERT INTO plan_items VALUES (?1,?2,?3,?4,?5,1)",
            params![plan_id, day, plan_id, &at, "隔离测试"],
        )
        .unwrap();
        c.execute(
            "INSERT INTO plan_item_versions VALUES (?1,1,'create',?2,'隔离测试','隔离试验',?3)",
            params![plan_id, snapshot.to_string(), &at],
        )
        .unwrap();
    }

    fn seed_snapshot(app: &Arc<App>, day: &str, facts: Value, candidates: Value) {
        let c = connection(&app.db).unwrap();
        let snapshot = json!({"date":day,"facts":facts,"candidates":candidates,"inbox":[]});
        c.execute(
            "INSERT INTO snapshots VALUES (?1,?2,1)",
            params![day, snapshot.to_string()],
        )
        .unwrap();
    }

    fn fact_card(id: &str, title: &str) -> Value {
        json!({"id":id,"title":title,"body":format!("{title}的事实正文。"),
            "evidence":null,"links":[]})
    }

    // 池文件写 `### P-20261228-02 ｜ 标题` 时，入台快照的历史卡号会带尾随空格。
    // 清单与脚本引用的一直是无空格编号，按该编号铸槽必须照样认出这张卡，
    // 且落库的 source_key、冻结来源与稿号绑定都是规范形态。
    #[tokio::test]
    async fn card_mint_accepts_clean_key_against_trailing_space_fact_id() {
        let app = isolated_app("padded-fact");
        let day = "2026-12-28";
        let plan_id = "PLAN-LONGREAD-PADDED";
        seed_snapshot(&app, day, json!([fact_card("P-20261228-02 ", "尾随空格事实卡")]), json!([]));
        seed_longread_plan(&app, day, plan_id, json!(["P-20261228-02"]));

        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x_article",
            "mode":"card",
            "source_day":day,
            "source_key":"P-20261228-02",
        }))
        .await;
        assert!(out.is_ok(), "无空格清单编号必须能铸槽：{}", finish_entry_tests::err_text(&out));
        let v = out.unwrap().0;
        let key = v["key"].as_str().unwrap().to_owned();
        assert!(key.starts_with("D-20261228-"), "铸槽返回独立稿号，得到 {key}");
        assert_eq!(v["slot_source"]["source_key"], json!("P-20261228-02"));
        assert_eq!(v["source"]["id"], json!("P-20261228-02"), "冻结来源的卡号必须归一成规范编号");

        let db = connection(&app.db).unwrap();
        let stored: String = db
            .query_row(
                "SELECT source_key FROM drafts WHERE day=?1 AND fact=?2",
                params![day, &key],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "P-20261228-02");
        let frozen: String = db
            .query_row(
                "SELECT fact_snapshot FROM drafts WHERE day=?1 AND fact=?2",
                params![day, &key],
                |r| r.get(0),
            )
            .unwrap();
        let frozen: Value = serde_json::from_str(&frozen).unwrap();
        assert_eq!(frozen["id"], json!("P-20261228-02"));
        let linked: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM plan_item_links
                 WHERE business_day=?1 AND fact=?2 AND plan_item_id=?3",
                params![day, &key, plan_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(linked, 1, "铸槽必须绑定清单行");
    }

    // 两张不同的卡去掉空白后撞成同一编号时，不能挑一张顶上：整单拒绝，不留稿位。
    #[tokio::test]
    async fn card_mint_refuses_trim_colliding_fact_ids() {
        let app = isolated_app("trim-collision");
        let day = "2026-12-28";
        let plan_id = "PLAN-LONGREAD-COLLIDE";
        seed_snapshot(
            &app,
            day,
            json!([fact_card("P-20261228-02", "甲卡"), fact_card("P-20261228-02 ", "乙卡")]),
            json!([]),
        );
        seed_longread_plan(&app, day, plan_id, json!(["P-20261228-02"]));

        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x_article",
            "source_day":day,
            "source_key":"P-20261228-02",
        }))
        .await;
        let error = match out {
            Err(error) => error,
            Ok(_) => panic!("去空白后撞号的卡不得择一铸槽"),
        };
        assert_eq!(error.0, StatusCode::NOT_FOUND);
        let db = connection(&app.db).unwrap();
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM drafts WHERE day=?1", [day], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0, "撞号时不得留下任何稿位");
    }

    // 调用方贴进来的卡号两端带空白，与无空白请求同一口径：归一后铸槽，落库是规范编号。
    #[tokio::test]
    async fn card_mint_trims_padded_source_key_request() {
        let app = isolated_app("padded-request");
        let day = "2026-12-28";
        let plan_id = "PLAN-LONGREAD-PADDED-REQUEST";
        seed_snapshot(&app, day, json!([fact_card("P-20261228-02 ", "尾随空格事实卡")]), json!([]));
        seed_longread_plan(&app, day, plan_id, json!(["P-20261228-02"]));

        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x_article",
            "source_day":format!(" {day} "),
            "source_key":"  P-20261228-02  ",
        }))
        .await;
        assert!(out.is_ok(), "两头带空白的卡号必须归一后铸槽：{}", finish_entry_tests::err_text(&out));
        let v = out.unwrap().0;
        assert_eq!(v["slot_source"]["source_key"], json!("P-20261228-02"));
        let db = connection(&app.db).unwrap();
        let stored: String = db
            .query_row(
                "SELECT source_key FROM drafts WHERE day=?1 AND fact=?2",
                params![day, v["key"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "P-20261228-02");
    }

    // 候选卡号同型：快照里带尾随空白的 C- 卡也要能按规范编号铸槽。
    #[tokio::test]
    async fn candidate_mint_accepts_clean_key_against_trailing_space_candidate_id() {
        let app = isolated_app("padded-candidate");
        let day = "2026-12-28";
        let plan_id = "PLAN-CARD-PADDED-CANDIDATE";
        seed_snapshot(
            &app,
            day,
            json!([]),
            json!([{
                "id":"C-20261228-01 ",
                "title":"尾随空格候选",
                "summary":"候选摘要",
                "status":"ready",
                "evidence":null,
                "links":[],
                "pool":"隔离池"
            }]),
        );
        seed_plan(&app, day, plan_id, json!(["C-20261228-01"]));

        let out = mint(&app, day, json!({
            "plan_item_id":plan_id,
            "plan_item_version":1,
            "channel":"x",
            "mode":"card",
            "source_day":day,
            "source_key":"C-20261228-01",
        }))
        .await;
        assert!(out.is_ok(), "无空格候选编号必须能铸槽：{}", finish_entry_tests::err_text(&out));
        let v = out.unwrap().0;
        assert_eq!(v["slot_source"]["source_key"], json!("C-20261228-01"));
    }
}

#[cfg(test)]
mod snapshot_id_tests {
    use super::*;

    // 落库前的卡号归一是幂等的：同一份快照第二次规范化不再改动任何字节，
    // put_snapshot 的 excluded.body<>snapshots.body 判重语义因此不受影响。
    #[test]
    fn normalize_snapshot_ids_trims_once_and_is_idempotent() {
        let mut source = json!({
            "facts":[{"id":"P-20261228-02 ","title":"事实卡"}],
            "candidates":[{"id":" C-20261228-01 ","title":"候选"}],
        });
        normalize_snapshot_ids(&mut source).unwrap();
        assert_eq!(source["facts"][0]["id"], json!("P-20261228-02"));
        assert_eq!(source["candidates"][0]["id"], json!("C-20261228-01"));
        let once = source.to_string();
        normalize_snapshot_ids(&mut source).unwrap();
        assert_eq!(source.to_string(), once, "规范化必须幂等");
    }

    // 去空白后同一编号出现两次就是两张卡撞号，整份快照拒写，绝不静默择一。
    #[test]
    fn normalize_snapshot_ids_refuses_trim_collision() {
        let mut source = json!({
            "facts":[{"id":"P-20261228-02"},{"id":"P-20261228-02 "}],
            "candidates":[],
        });
        let error = normalize_snapshot_ids(&mut source).unwrap_err();
        assert!(error.to_string().contains("P-20261228-02"), "撞号必须点名卡号：{error}");
    }
}

// ===== 环境臂第四发部署证明闸定向测试(msg_bffda397c10b 方案)=====
// 与 finish_entry_tests 同一纪律:走真实 intake_apply 入口、临时独立库,
// 绝不碰生产。种子的环境臂形态=state failed + file_name NULL + 已领已结 +
// document_changed 回执 + 已登记两条 prior_attempts(下一发即第四发)。
#[cfg(test)]
mod fixproof_tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::sync::Mutex;

    static DB_LOCK: Mutex<()> = Mutex::new(());
    const BUILD: &str = "r81-fixproof-test-build";
    const LIST: &str = "2082851520417255750";

    fn sha(raw: &str) -> String { format!("{:x}", Sha256::digest(raw.as_bytes())) }

    struct Fixture { app: Arc<App>, receipt: String, finished: String }

    // prior=已登记补缺次数(下一发=prior+1);heartbeat_age=None 不落心跳行,
    // Some(秒) 表示 last_seen_at=now-秒(负数为未来时刻)。
    fn fixture(name: &str, prior: i64, heartbeat_age: Option<i64>) -> Fixture {
        let mut fixture = (*finish_entry_tests::test_app()).clone();
        fixture.db = fixture.db.with_file_name(format!("fixproof-{name}.sqlite3"));
        let app = Arc::new(fixture);
        let c = connection(&app.db).unwrap();
        let now = chrono::Utc::now();
        let day = morning_round::x_lists::business_day(&now);
        c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_list_intake',1,'00:00:00',NULL,1,'2026-01-01T00:00:00Z')", []).unwrap();
        let receipt = json!({"outcome":"failed","reason":"x_list_collect_failed:list_intake_document_changed",
            "detail":null,"stop_scope":"job"}).to_string();
        let granted = (now - chrono::Duration::minutes(40)).to_rfc3339();
        let claimed = (now - chrono::Duration::minutes(30)).to_rfc3339();
        let finished = (now - chrono::Duration::minutes(20)).to_rfc3339();
        let due = (now - chrono::Duration::minutes(10)).to_rfc3339();
        let deadline = (now + chrono::Duration::hours(2)).to_rfc3339();
        c.execute("INSERT INTO x_list_intake_jobs(id,day,list_id,actor,package,state,granted_at,due_at,deadline,claimed_at,finished_at,file_name,receipt)
            VALUES(43,?1,?2,'workbench','{}','failed',?3,?4,?5,?6,?7,NULL,?8)",
            rusqlite::params![day, LIST, granted, due, deadline, claimed, finished, receipt]).unwrap();
        for attempt in 1..=prior {
            c.execute("INSERT INTO x_list_intake_prior_attempts(job_id,attempt,due_at,claimed_at,finished_at,file_name,receipt,requeued_at,actor,reason)
                VALUES(43,?1,?2,?3,?4,'',?5,?6,'workbench','环境臂补缺')",
                rusqlite::params![attempt, due, claimed, finished, receipt, finished]).unwrap();
        }
        if let Some(age) = heartbeat_age {
            let seen = (now - chrono::Duration::seconds(age)).to_rfc3339();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,first_seen_at,last_seen_at,seen_count)
                VALUES(?1,?2,'0.3.150','chrome-extension://fixproof-test',?2,?3,1)",
                rusqlite::params![BUILD, claimed, seen]).unwrap();
        }
        Fixture { app, receipt, finished }
    }

    async fn continue_apply(app: &Arc<App>, proof: Option<&str>, receipt: &str, finished: &str) -> ApiResult<Json<Value>> {
        let mut v = json!({"action":"continue","id":43,"actor":"站长","reason":"r81 扩展修复后第四发补缺",
            "expected_finished_at":finished,"expected_receipt_sha256":sha(receipt)});
        if let Some(p) = proof { v["fix_deployment_proof"] = json!(p); }
        morning_round::x_lists::intake_apply(State(app.clone()), finish_entry_tests::host_headers(), Json(v)).await
    }

    fn state_and_prior(db: &Path) -> (String, i64) {
        let c = connection(db).unwrap();
        (c.query_row("SELECT state FROM x_list_intake_jobs WHERE id=43", [], |r| r.get(0)).unwrap(),
         c.query_row("SELECT count(*) FROM x_list_intake_prior_attempts WHERE job_id=43", [], |r| r.get(0)).unwrap())
    }

    // 第四发缺 proof 字段:拒授,文案如实点名缺的字段。
    #[tokio::test]
    async fn attempt3_without_proof_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("noproof", 2, Some(5));
        let out = continue_apply(&f.app, None, &f.receipt, &f.finished).await;
        let err = finish_entry_tests::err_text(&out);
        assert!(err.contains("fix_deployment_proof"), "缺证明字段必须如实点名,得到={err}");
        assert_eq!(state_and_prior(&f.app.db), ("failed".into(), 2), "拒授不得登记任何补缺");
    }

    // 第四发 proof 精确匹配但心跳陈旧(>120s):拒授。
    #[tokio::test]
    async fn attempt3_stale_heartbeat_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("stale", 2, Some(300));
        let out = continue_apply(&f.app, Some(BUILD), &f.receipt, &f.finished).await;
        let err = finish_entry_tests::err_text(&out);
        assert!(err.contains("120"), "陈旧心跳必须如实拒绝,得到={err}");
        assert_eq!(state_and_prior(&f.app.db).0, "failed");
    }

    // 第四发 proof 精确匹配+心跳新鲜:放行,单回 queued、登记第三条补缺。
    #[tokio::test]
    async fn attempt3_matching_proof_queued() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("pass", 2, Some(10));
        let out = continue_apply(&f.app, Some(BUILD), &f.receipt, &f.finished).await;
        assert!(out.is_ok(), "合法第四发必须放行,错={}", finish_entry_tests::err_text(&out));
        let v = out.unwrap().0;
        assert_eq!(v["state"], json!("queued"));
        assert_eq!(state_and_prior(&f.app.db), ("queued".into(), 3));
    }

    // 第五发登记请求(attempt==4):带正确 proof 也一律拒授,无第五发。
    #[tokio::test]
    async fn attempt4_with_valid_proof_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("fifth", 3, Some(10));
        let out = continue_apply(&f.app, Some(BUILD), &f.receipt, &f.finished).await;
        let err = finish_entry_tests::err_text(&out);
        assert!(err.contains("第五发"), "第五发必须无条件拒,得到={err}");
        assert_eq!(state_and_prior(&f.app.db), ("failed".into(), 3));
    }

    // build_id 差一个字符:拒授。
    #[tokio::test]
    async fn attempt3_off_by_one_build_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("offbyone", 2, Some(10));
        let mut wrong = BUILD.to_string();
        wrong.replace_range(0..1, "X");
        let out = continue_apply(&f.app, Some(&wrong), &f.receipt, &f.finished).await;
        let err = finish_entry_tests::err_text(&out);
        assert!(err.contains("不符"), "差一个字符必须拒,得到={err}");
        assert_eq!(state_and_prior(&f.app.db).0, "failed");
    }

    // proof 为空串:与缺字段同罪,拒授。
    #[tokio::test]
    async fn attempt3_empty_proof_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let f = fixture("empty", 2, Some(10));
        let out = continue_apply(&f.app, Some(""), &f.receipt, &f.finished).await;
        let err = finish_entry_tests::err_text(&out);
        assert!(err.contains("fix_deployment_proof"), "空串按缺字段拒,得到={err}");
        assert_eq!(state_and_prior(&f.app.db).0, "failed");
    }
}

#[cfg(test)]
mod writeprop_soak_tests;

#[cfg(test)]
mod write_lane_tests {
    use super::*;
    use axum::http::Method;

    // POST /api/article-shell 零 DB 写，必须走读泳道；其余写方法保持写泳道。
    #[test]
    fn article_shell_post_takes_read_lane() {
        assert!(!write_lane(Method::POST, "/api/article-shell"));
        assert!(!write_lane(Method::GET, "/api/article-shell"));
        assert!(write_lane(Method::POST, "/api/article-transport"));
        assert!(write_lane(Method::POST, "/api/article-shell/extra"));
        assert!(write_lane(Method::PUT, "/api/days/2026-12-19/topics/x"));
        assert!(write_lane(Method::DELETE, "/api/article-shell"));
    }

    #[test]
    fn write_pool_overload_is_explicit_503() {
        let error = anyhow::Error::new(crate::pool::WritePoolOverload {
            operation: "POST /api/x-list-intake".into(),
            waited_ms: 30000,
        });
        let api: ApiError = error.into();
        assert_eq!(api.0, StatusCode::SERVICE_UNAVAILABLE);
        assert!(api.1.contains("workbench-overload"));
        assert!(api.1.contains("POST /api/x-list-intake"));
        assert!(api.1.contains("fallback=0"));
    }
}
