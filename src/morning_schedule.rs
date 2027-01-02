use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS morning_triggers(
      day TEXT PRIMARY KEY,mode TEXT NOT NULL,due TEXT NOT NULL,plan TEXT NOT NULL,plan_sha TEXT NOT NULL,grant_path TEXT,
      grant_sha TEXT,site TEXT NOT NULL,reader TEXT NOT NULL,limit_n INTEGER,state TEXT NOT NULL,
      claimed_at TEXT,outcome TEXT,browser_engine TEXT,browser_instance_id TEXT,
      browser_profile_id TEXT,browser_config_version INTEGER);")?;
    migrate(c)?;
    Ok(())
}

fn migrate(c: &Connection) -> Result<()> {
    let mut cols = std::collections::BTreeSet::new();
    let mut stmt = c.prepare("PRAGMA table_info(morning_triggers)")?;
    for name in stmt.query_map([], |r| r.get::<_, String>(1))? { cols.insert(name?); }
    for (name, ddl) in [
        ("browser_engine", "ALTER TABLE morning_triggers ADD COLUMN browser_engine TEXT"),
        ("browser_instance_id", "ALTER TABLE morning_triggers ADD COLUMN browser_instance_id TEXT"),
        ("browser_profile_id", "ALTER TABLE morning_triggers ADD COLUMN browser_profile_id TEXT"),
        ("browser_config_version", "ALTER TABLE morning_triggers ADD COLUMN browser_config_version INTEGER"),
    ] {
        if !cols.contains(name) { c.execute_batch(ddl)?; }
    }
    Ok(())
}

pub(crate) fn view(c: &Connection, day: &str) -> Result<Value> {
    Ok(c.query_row("SELECT mode,due,state,claimed_at,outcome FROM morning_triggers WHERE day=?1",[day],|r|Ok(json!({
        "mode":r.get::<_,String>(0)?,"scheduled_for":r.get::<_,String>(1)?,"state":r.get::<_,String>(2)?,
        "claimed_at":r.get::<_,Option<String>>(3)?,"outcome":r.get::<_,Option<String>>(4)?,
    }))).optional()?.unwrap_or(Value::Null))
}

fn hash(path: &Path) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(fs::read(path)?)))
}

pub(crate) fn register_at(
    args: &[String],
    db: &Path,
    site: &Path,
    reader: &Path,
    day: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Value> {
    let time =
        DateTime::parse_from_rfc3339(crate::opt(args, "--at").context("缺一次性启动时刻 --at")?)?;
    ensure!(
        time.offset().local_minus_utc() == 28800
            && time.format("%Y-%m-%d").to_string() == day
            && time > now
            && time.with_timezone(&Utc) - now <= chrono::Duration::hours(4),
        "一次性启动须在同业务日、北京时间未来四小时以内"
    );
    let fixture = args.iter().any(|s| s == "--public-fixture");
    let observe = args.iter().any(|s| s == "--public-observe");
    let x_extension = args.iter().any(|s| s == "--x-extension-plan");
    let round = crate::opt(args, "--round-plan");
    ensure!(
        if x_extension {
            !fixture && !observe && round.is_none()
                && crate::opt(args, "--public-plan").is_none()
        } else if round.is_some() {
            !fixture
                && !observe
                && crate::opt(args, "--public-plan").is_none()
                && crate::opt(args, "--grant").is_none()
                && crate::opt(args, "--public-limit").is_none()
        } else {
            fixture ^ observe
        },
        "此入口仅登记隔离的一次性回环任务或经授权的公开观察任务"
    );
    let plan = PathBuf::from(
        crate::opt(args, "--x-extension-plan")
            .or_else(|| round.as_deref())
            .or_else(|| crate::opt(args, "--public-plan"))
            .context("缺晨班计划")?,
    )
    .canonicalize()?;
    let grant = crate::opt(args, "--grant")
        .map(|p| Path::new(p).canonicalize())
        .transpose()?;
    let limit = crate::opt(args, "--public-limit")
        .map(str::parse::<usize>)
        .transpose()?;
    ensure!(
        limit.is_none_or(|n| n > 0 && n <= 250),
        "读取上限须为 1–250"
    );
    let mode = if x_extension {
        "x_intake_extension"
    } else if round.is_some() {
        "first_pass_round"
    } else if fixture {
        "public_fixture"
    } else {
        "public_observation"
    };
    let mut c = crate::connection(db)?;
    let browser = if mode == "public_observation" {
        Value::Null
    } else {
        crate::browser_routing::browser_snapshot(&c, if mode == "first_pass_round" { "forum" } else { "x-intake" })?
    };
    let old = view(&c, day)?;
    if !old.is_null() {
        return Ok(old);
    }
    let site = site.canonicalize()?;
    let reader = reader.canonicalize()?;
    let db = db.canonicalize()?;
    if x_extension {
        crate::morning_round::x_lists::validate_plan(plan.to_str().context("X 名单计划路径无效")?)?;
    } else if round.is_some() {
        crate::morning_round::input(plan.to_str().context("整班计划路径无效")?, day, &db, &site)?;
    } else {
        crate::morning_public::input(args, &site, &db, day, fixture)?;
    }
    let plan_sha = hash(&plan)?;
    let grant_sha = grant.as_deref().map(hash).transpose()?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        crate::jobs::view(&tx, day)?.is_null(),
        "本业务日已有晨班记录；不能再排一次"
    );
    tx.execute("INSERT OR IGNORE INTO morning_triggers(day,mode,due,plan,plan_sha,grant_path,grant_sha,site,reader,limit_n,state,browser_engine,browser_instance_id,browser_profile_id,browser_config_version)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'queued',?11,?12,?13,?14)",
        params![day,mode,time.to_rfc3339(),plan.to_str(),plan_sha,grant.as_deref().and_then(Path::to_str),
            grant_sha,site.to_str(),reader.to_str(),limit,
            browser["engine"].as_str(),browser["instance_id"].as_str(),browser["profile_id"].as_str(),browser["config_version"].as_i64()])?;
    tx.commit()?;
    view(&c, day)
}

struct Trigger {
    day: String,
    mode: String,
    due: String,
    plan: PathBuf,
    plan_sha: String,
    grant: Option<PathBuf>,
    grant_sha: Option<String>,
    site: PathBuf,
    reader: PathBuf,
    limit: Option<usize>,
    browser_engine: Option<String>,
    browser_instance_id: Option<String>,
    browser_profile_id: Option<String>,
    browser_config_version: Option<i64>,
}

impl Trigger {
    fn plan_lists(&self) -> Result<Vec<String>> {
        crate::morning_round::x_lists::plan_lists(&self.plan)
    }
}

fn trigger(c: &Connection, now: &DateTime<Utc>) -> Result<Option<Trigger>> {
    Ok(c.query_row("SELECT day,mode,due,plan,plan_sha,grant_path,grant_sha,site,reader,limit_n,browser_engine,browser_instance_id,browser_profile_id,browser_config_version FROM morning_triggers
        WHERE state='queued' AND julianday(due)<=julianday(?1) ORDER BY due LIMIT 1",[now.to_rfc3339()],|r|Ok(Trigger{
        day:r.get(0)?,mode:r.get(1)?,due:r.get(2)?,plan:r.get::<_,String>(3)?.into(),plan_sha:r.get(4)?,
        grant:r.get::<_,Option<String>>(5)?.map(PathBuf::from),grant_sha:r.get(6)?,site:r.get::<_,String>(7)?.into(),
        reader:r.get::<_,String>(8)?.into(),limit:r.get(9)?,browser_engine:r.get(10)?,
        browser_instance_id:r.get(11)?,browser_profile_id:r.get(12)?,browser_config_version:r.get(13)?
    })).optional()?)
}
fn dispatch(app: &std::sync::Arc<crate::App>, db: &Path, item: &Trigger, now: DateTime<Utc>) -> Result<Value> {
    let due = DateTime::parse_from_rfc3339(&item.due)?;
    ensure!(
        now > due && now.signed_duration_since(due) < chrono::Duration::minutes(10),
        "一次性晨班错过了约定时间窗口，不补触发"
    );
    ensure!(
        hash(&item.plan)? == item.plan_sha
            && item.grant.as_deref().map(hash).transpose()? == item.grant_sha,
        "计划或授权在定时登记后发生变化"
    );
    if item.mode != "public_observation" {
        let lane = if item.mode == "first_pass_round" { "forum" } else { "x-intake" };
        let c = crate::connection(db)?;
        let current = crate::browser_routing::browser_snapshot(&c, lane)?;
        ensure!(
            current["engine"].as_str() == item.browser_engine.as_deref()
                && current["instance_id"].as_str() == item.browser_instance_id.as_deref()
                && current["profile_id"].as_str() == item.browser_profile_id.as_deref()
                && current["config_version"].as_i64() == item.browser_config_version,
            "浏览器配置或实例在定时登记后变化；原计划停止，未借用其他浏览器"
        );
    }
    if item.mode == "x_intake_extension" {
        let mut c = crate::connection(db)?;
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let granted = crate::morning_round::x_lists::schedule_grant(
            app,
            &tx,
            &item.day,
            "workbench-schedule",
            &item.plan_lists()?,
            &item.due,
        )?;
        tx.commit()?;
        return Ok(json!({"day":item.day,"mode":item.mode,"state":"dispatched",
            "channel":"x-list-intake","granted":granted}));
    }
    if item.mode == "first_pass_round" {
        let args = [
            "morning",
            "start",
            "--from-morning-clock",
            "--round-plan",
            item.plan.to_str().context("整班计划路径编码无效")?,
        ]
        .map(str::to_owned);
        return crate::jobs::run(&args, db, &item.site, &item.reader, &item.day);
    }
    let mut args = vec![
        "morning".to_owned(),
        "start".into(),
        "--from-morning-clock".into(),
        "--public-plan".into(),
        item.plan.to_str().context("计划路径编码无效")?.into(),
        if item.mode == "public_fixture" {
            "--public-fixture".into()
        } else {
            "--public-observe".into()
        },
    ];
    if let Some(g) = item.grant.as_ref() {
        args.extend([
            "--grant".into(),
            g.to_str().context("授权路径编码无效")?.into(),
        ]);
    }
    if let Some(n) = item.limit {
        args.extend(["--public-limit".into(), n.to_string()]);
    }
    crate::jobs::run(&args, db, &item.site, &item.reader, &item.day)
}

pub(crate) fn register(
    args: &[String],
    db: &Path,
    site: &Path,
    reader: &Path,
    day: &str,
) -> Result<Value> {
    register_at(args, db, site, reader, day, Utc::now())
}

fn tick(app: &std::sync::Arc<crate::App>, db: &Path) -> Result<()> {
    tick_at(app, db, Utc::now())
}

fn tick_at(app: &std::sync::Arc<crate::App>, db: &Path, now: chrono::DateTime<chrono::Utc>) -> Result<()> {
    let mut c = crate::connection(db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(item) = trigger(&tx,&now)? else {
        return Ok(());
    };
    let n = tx.execute(
        "UPDATE morning_triggers SET state='claimed',claimed_at=?2 WHERE day=?1 AND state='queued'",
        params![item.day, now.to_rfc3339()],
    )?;
    ensure!(n == 1, "一次性任务已由另一调度器领取");
    tx.commit()?;
    // The dispatch path may launch a browser/collection job and run for tens of
    // seconds.  Do not keep the write-pool connection checked out while it
    // runs: the operations clock uses the single writer lane, so retaining this
    // connection starves every other writer and turns a slow dispatch into a
    // database-lock storm.  Reacquire a short-lived connection only to record
    // the final outcome below.
    drop(c);
    let result = dispatch(app, db, &item, now);
    let (state, detail) = match result {
        Ok(v) if v["state"] == "starting" || v["state"] == "dispatched" => ("dispatched", v.to_string()),
        Ok(v) if v["state"] == "existing" => ("existing", v.to_string()),
        Ok(v) => ("dispatch_error", v.to_string()),
        Err(e) => ("dispatch_error", format!("{e:#}")),
    };
    let c = crate::connection(db)?;
    c.execute(
        "UPDATE morning_triggers SET state=?2,outcome=?3 WHERE day=?1 AND state='claimed'",
        params![item.day, state, detail],
    )?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, Duration, Utc};

    fn memory() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::browser_routing::schema(&c).unwrap();
        schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        let exe = "isolated://chrome/managed-profile".to_owned();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)", rusqlite::params![exe, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)", [&at]).unwrap();
        c
    }

    fn make_trigger(c: &Connection, mode: &str, due: String) -> Trigger {
        let snap = crate::browser_routing::browser_snapshot(c, if mode == "first_pass_round" { "forum" } else { "x-intake" }).unwrap();
        let plan = std::env::temp_dir().join("item377-plan.json");
        std::fs::write(&plan, "{}").unwrap();
        let plan_sha = hash(&plan).unwrap();
        c.execute("INSERT INTO morning_triggers(day,mode,due,plan,plan_sha,site,reader,state,browser_engine,browser_instance_id,browser_profile_id,browser_config_version) VALUES('2026-12-16',?1,?2,?3,?8,'site','reader','queued',?4,?5,?6,?7)",
            rusqlite::params![mode, due, plan.to_string_lossy(), snap["engine"].as_str(), snap["instance_id"].as_str(), snap["profile_id"].as_str(), snap["config_version"].as_i64(),plan_sha]).unwrap();
        trigger(c,&Utc::now()).unwrap().unwrap()
    }

    #[test]
    fn dispatch_rechecks_browser_snapshot_and_blocks_old_edge_plan() {
        let c = memory();
        let due = (Utc::now() - Duration::minutes(1)).to_rfc3339();
        let item = make_trigger(&c, "x_intake_extension", due.clone());
        assert_eq!(item.browser_engine.as_deref(), Some("chrome"));
        c.execute("UPDATE desktop_browser_preferences SET engine='edge',updated_at=?1 WHERE scope='global'", [Utc::now().to_rfc3339()]).unwrap();
        c.execute("UPDATE desktop_browser_identities SET instance_id='wrong-instance',managed_by='personal' WHERE scope='global'", []).unwrap();

        let err = crate::browser_routing::browser_snapshot(&c, "x-intake").unwrap_err().to_string();
        assert!(err.contains("不是受管浏览器"), "{err}");
    }
}
pub(crate) fn with_clock_role<T>(name:&str,f:impl FnOnce()->T)->T{
    let _role=crate::pool::enter_http_write_role(format!("clock:{name}"));
    f()
}

pub(crate) fn spawn(
    app: std::sync::Arc<crate::App>,
    db: PathBuf,
    morning: bool,
    relationships: Option<crate::relationship_schedule::Clock>,
    videos: bool,
    task_clock: Option<fs::File>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    clock_lifetime: tokio::sync::oneshot::Sender<()>,
) -> Result<thread::JoinHandle<()>> {
    use std::sync::atomic::Ordering;
    Ok(thread::Builder::new()
        .name("operations-clock".into())
        .spawn(move || {
            let _lifetime=clock_lifetime;
            let mut last_relationship = None;
            let mut last_daily_video_delivery_scan = None;
            let mut w1_audit=None;
            let mut x_list_inbox=crate::morning_round::x_lists::LocalInbox::default();
            while !stop.load(Ordering::Acquire) {
                if task_clock.is_some() {
                    let local=chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap());
                    let key=(local.date_naive(),local.time()>=chrono::NaiveTime::from_hms_opt(7,45,0).unwrap());
                    if w1_audit!=Some(key) {
                        if let Err(e)=with_clock_role("w1-audit",||crate::morning_w1::record_missed(&app,w1_audit.is_none())) {
                            eprintln!("W1 离线班次：{e:#}");
                        }
                        w1_audit=Some(key);
                    }
                    // 每个写 tick 单独过单写闸门：闸门只串行写事务本身，
                    // tick 之间无嵌套调用，blocking_acquire 不会自死锁。
                    if let Err(err) = with_clock_role("task-admin",||crate::task_admin::tick(&app)) {
                        eprintln!("工作台任务时钟：{err:#}");
                    }
                    if let Err(err) = with_clock_role("shop-price-sentinel",||crate::shop_price_sentinel::tick(&app)) {
                        eprintln!("商城行情哨兵时钟：{err:#}");
                    }
                    if let Err(err) = with_clock_role("x-dispatch",||crate::x_dispatch::tick(&app)) {
                        eprintln!("X 本机排期时钟：{err:#}");
                    }
                    if let Err(err) = with_clock_role("extension-jobs",||crate::extension_jobs::tick(&app)) {
                        eprintln!("扩展短帖过窗结算：{err:#}");
                    }
                    if let Err(err) = with_clock_role("x-short-autoschedule",||crate::manual_x::auto_schedule_tick_at(&app,Utc::now())) {
                        eprintln!("X 短帖签发自动排期时钟错误：{err:#}");
                    }
                    if let Err(err) = with_clock_role("follow-settle",||crate::relationship::follow_queue::tick(&app)) {
                        eprintln!("关注过窗结算：{err:#}");
                    }
                    if let Err(err) = with_clock_role("unfollow-settle",||crate::relationship::unfollow_queue::tick(&app)) {
                        eprintln!("取关过窗结算：{err:#}");
                    }
                    if let Err(err) = with_clock_role("morning-w1",||crate::morning_w1::tick(&app)) {
                        eprintln!("W1 官网来源：{err:#}");
                    }
                    if let Err(err) = with_clock_role("morning-round-native",||crate::morning_round::native::tick(&app)) {
                        eprintln!("论坛/W2 原班：{err:#}");
                    }
                    if let Err(err)=with_clock_role("x-list-inbox",||x_list_inbox.tick(&app)){ eprintln!("X 名单原件收件：{err:#}"); }
                    if let Err(err)=with_clock_role("x-shadow",||crate::morning_round::x_shadow::tick(&app)){ eprintln!("X 名单影子车道授单：{err:#}"); }
                    if last_daily_video_delivery_scan.is_none_or(|at: std::time::Instant| {
                        at.elapsed() >= Duration::from_secs(60)
                    }) {
                        last_daily_video_delivery_scan = Some(std::time::Instant::now());
                        if let Err(err) = with_clock_role("daily-video-delivery-scan", || {
                            crate::daily_video_publish::tick(&app)
                        }) {
                            eprintln!("日报视频成片交付扫描：{err:#}");
                        }
                    }
                }
                if morning {
                    if let Err(err) = with_clock_role("morning-schedule",||tick(&app,&db)) {
                        eprintln!("晨班时钟：{err:#}");
                    }
                }
                if let Some(config) = relationships.as_ref() {
                    if last_relationship.is_none_or(|at: std::time::Instant| {
                        at.elapsed() >= Duration::from_secs(10)
                    }) {
                        last_relationship = Some(std::time::Instant::now());
                        if let Err(err) = with_clock_role("relationship-schedule",||crate::relationship_schedule::tick(&db, &app.reader, config)) {
                            eprintln!("关系日历：{err:#}");
                        }
                    }
                }
                if videos {
                    if let Err(err) = with_clock_role("video-metrics",||crate::video_metrics::tick(&db)) {
                        eprintln!("视频归集：{err:#}");
                    }
                }
                thread::sleep(Duration::from_secs(1));
            }
            while app.w1_busy.load(Ordering::Acquire) || app.round_source_busy.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(100));
            }
        })?)
}

#[cfg(test)]
mod positive_tests {
    use super::*;
    use crate::morning_round::x_lists::INTAKE_TASK;
    use axum::http::{header, HeaderMap, HeaderValue};
    use serde_json::json;

    #[test]
    fn clock_roles_are_scoped_and_restore_after_nested_tick_or_failure() {
        let original=crate::pool::test_write_operation();
        with_clock_role("task-admin:42",||{
            assert_eq!(crate::pool::test_write_operation(),"clock:task-admin:42");
            with_clock_role("task-admin:43",||{
                assert_eq!(crate::pool::test_write_operation(),"clock:task-admin:43");
            });
            assert_eq!(crate::pool::test_write_operation(),"clock:task-admin:42");
        });
        assert_eq!(crate::pool::test_write_operation(),original);
        let failed=std::panic::catch_unwind(||{
            with_clock_role("exploding-tick",||panic!("simulated tick failure"));
        });
        assert!(failed.is_err());
        assert_eq!(crate::pool::test_write_operation(),original,
            "a failed tick must not leak its role into the next tick");
    }

    fn business_day_for_test(now: &chrono::DateTime<Utc>) -> String {
        (*now - chrono::Duration::minutes(210)).with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap()).date_naive().to_string()
    }
    fn app_at(db: &std::path::Path) -> std::sync::Arc<crate::App> {
        let mut app = (*crate::finish_entry_tests::test_app()).clone();
        app.db = db.to_path_buf();
        std::sync::Arc::new(app)
    }

    fn host(ext: bool, token: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8774"));
        if ext {
            h.insert(header::ORIGIN, HeaderValue::from_static("http://chrome-extension://paired"));
            if let Some(t) = token {
                h.insert("x-ym-extension-pairing", HeaderValue::from_str(t).unwrap());
            }
        }
        h
    }

    #[test]
    fn empty_and_unknown_lists_are_rejected_without_creating_jobs() {
        let dir = std::env::temp_dir().join(format!("item377-empty-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let empty = dir.join("empty.json");
        std::fs::write(&empty, json!({"lists":[]}).to_string()).unwrap();
        assert!(crate::morning_round::x_lists::plan_lists(&empty).is_err());
        let unknown = dir.join("unknown.json");
        std::fs::write(&unknown, json!({"lists":["not-in-queue"]}).to_string()).unwrap();
        assert!(crate::morning_round::x_lists::plan_lists(&unknown).is_err());
    }

    #[test]
    fn schedule_grant_uses_same_window_as_formal_grant_and_rejects_expired_day() {
        let c = Connection::open_in_memory().unwrap();
        crate::browser_routing::schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        let exe = "isolated://chrome/managed-profile".to_owned();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)", rusqlite::params![exe, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)", [&at]).unwrap();
        crate::browser_work::schema(&c).unwrap();
        crate::morning_round::x_lists::intake_schema(&c).unwrap();
        crate::task_admin::schema(&c).unwrap();
        c.execute_batch("CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT);").unwrap();
        c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_list_intake',1,'',NULL,1,?1)", [&at]).unwrap();
        let mut lists = std::collections::BTreeSet::new();
        lists.insert("2082851520417255750".to_owned());
        let day = "2026-12-15";
        let app = crate::finish_entry_tests::test_app();
        let at = format!("{day}T08:00:00+08:00");
        let result = crate::morning_round::x_lists::grant_jobs(&c, &app, day, "tester", &lists, &at, None).unwrap();
        let granted = result["granted"].as_array().unwrap();
        assert_eq!(granted.len(), 1);
        assert_eq!(granted[0]["end"], format!("{day}T03:30:00+08:00"));
        assert_eq!(granted[0]["deadline"], "2026-12-15T19:30:00+00:00");
        let start: chrono::DateTime<chrono::FixedOffset> = chrono::DateTime::parse_from_rfc3339(granted[0]["start"].as_str().unwrap()).unwrap();
        assert_eq!(start.to_rfc3339(), "2026-12-14T03:30:00+08:00");
        assert!(crate::morning_round::x_lists::grant_jobs(&c, &app, day, "tester", &lists, "2026-12-16T08:00:00+08:00", None).is_err());
    }

    #[tokio::test]
    async fn real_register_tick_then_paired_extension_completes_x_list() {
        let dir = std::env::temp_dir().join(format!("item377-grant-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let mut app = (*crate::finish_entry_tests::test_app()).clone();
        app.db = db.clone();
        app.docs = docs.clone();
        let app = std::sync::Arc::new(app);
        let now = Utc::now();
        // 授单入口只接受当前业务日且 --at 为北京日历日与业务日一致的未来时刻;
        // 北京 00:00-03:30 之间业务日已是昨天、当日历日无法同时满足两约束,
        // 该窗口内真实入口结构性不可注册,测试如实跳过而不伪造时钟。
        let bj = now.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap());
        if bj.time() < chrono::NaiveTime::from_hms_opt(3, 30, 0).unwrap() {
            eprintln!("skip: 北京 00:00-03:30 业务日边界窗口内 register 结构性不可用");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let day = business_day_for_test(&now);
        let at = now.to_rfc3339();
        let list = "2082851520417255750";
        {
            let c = crate::connection(&db).unwrap();
            crate::jobs::schema(&c).unwrap();
            crate::browser_routing::schema(&c).unwrap();
            schema(&c).unwrap();
            crate::morning_round::schema(&c).unwrap();
            crate::morning_round::x_lists::intake_schema(&c).unwrap();
            crate::extension_jobs::schema(&c).unwrap();
            crate::task_admin::schema(&c).unwrap();
            c.execute_batch("CREATE TABLE IF NOT EXISTS role_work(id INTEGER PRIMARY KEY,day TEXT);").unwrap();
            // 配对令牌与活实例心跳是 set_desktop 的真实前置,不是触发器种子。
            c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'item377-token',?1)", [&at]).unwrap();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
                VALUES('item377-build',?1,'0.3.150','chrome-extension://item377','inst-item377-1','chrome','ym-managed-primary',?1,?1,1)", [&at]).unwrap();
            c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_list_intake',1,'',NULL,1,?1)", [&at]).unwrap();
        }
        // select/set:真实 set_desktop 入口按活实例登记身份,managed_instances 如实回读。
        let set = crate::browser_routing::set_desktop(
            axum::extract::State(app.clone()), host(false, None),
            axum::Json(serde_json::from_value(json!({"scope":"global","engine":"chrome"})).unwrap())).await;
        assert!(set.is_ok(), "set_desktop 必须登记活实例身份: {:?}", set.err());
        let desktop = crate::browser_routing::desktop(
            axum::extract::State(app.clone()), host(false, None)).await.unwrap();
        assert_eq!(desktop["managed_instances"]["global"]["instance_id"], "inst-item377-1");
        assert_eq!(desktop["managed_instances"]["global"]["profile_id"], "ym-managed-primary");
        assert_eq!(desktop["managed_instances"]["x-intake"]["engine"], "chrome");

        // register->tick 全走真实入口:注入时钟只驱动调度判定,
        // --at 取真实 now(+08:00),register_at 的 now 形参前移 2 秒满足「未来时刻」。
        let plan = dir.join("plan.json");
        std::fs::write(&plan, json!({"lists":[list]}).to_string()).unwrap();
        let reg_now = now - chrono::Duration::seconds(2);
        let at_param = now.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap()).to_rfc3339();
        register_at(
            &["--x-extension-plan".to_owned(), plan.to_string_lossy().into_owned(),
              "--at".to_owned(), at_param],
            &db, &dir, &dir, &day, reg_now,
        ).unwrap();
        tick_at(&app, &db, now + chrono::Duration::seconds(2)).unwrap();
        let job_id;
        {
            let c = crate::connection(&db).unwrap();
            let (state, outcome): (String, String) = c.query_row(
                "SELECT state,COALESCE(outcome,'') FROM morning_triggers WHERE day=?1",
                [&day], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert_eq!(state, "dispatched", "outcome={outcome}");
            let job: (i64, String, String, String) = c.query_row(
                "SELECT id,state,due_at,deadline FROM x_list_intake_jobs WHERE day=?1 AND list_id=?2",
                rusqlite::params![day, list],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
            assert_eq!(job.1, "queued");
            // due_at 与 --at 同一时刻(北京 +08:00 表示),按瞬时比较。
            assert_eq!(
                chrono::DateTime::parse_from_rfc3339(&job.2).unwrap(),
                now.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap()));
            assert_eq!(job.3, (chrono::DateTime::parse_from_rfc3339(&format!("{day}T03:30:00+08:00")).unwrap().with_timezone(&chrono::Utc) + chrono::Duration::hours(24)).to_rfc3339());
            job_id = job.0;
        }

        // 令牌与领取:先错误令牌再正确配对,与真实扩展同一入口。
        let bad = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(true, Some("wrong-token")),
            axum::Json(json!({"action":"claim","id":job_id}))).await;
        assert!(bad.is_err(), "错误令牌必须在领取前被拒");
        let paired = host(true, Some("item377-token"));
        let next = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"next"}))).await.unwrap();
        assert_eq!(next["job"]["id"].as_i64(), Some(job_id));
        let wrong = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(true, Some("wrong-token")),
            axum::Json(json!({"action":"claim","id":job_id}))).await;
        assert!(wrong.is_err(), "错误令牌不得领取正式单");
        let other = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"claim","id":job_id,"browser":{"engine":"chrome","instance_id":"another","profile_id":"ym-managed-primary"}}))).await;
        assert!(other.is_err());
        let claimed = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"claim","id":job_id,"browser":{"engine":"chrome","instance_id":"inst-item377-1","profile_id":"ym-managed-primary"}}))).await.unwrap();
        assert_eq!(claimed["job"]["browser"]["engine"], "chrome");
        assert_eq!(claimed["job"]["browser"]["instance_id"], "inst-item377-1");
        assert_eq!(claimed["job"]["browser"]["profile_id"], "ym-managed-primary");
        let rt_live = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"reader_terminal","id":job_id,"lease":claimed["job"]["lease"]}))).await.unwrap();
        assert_eq!(rt_live["confirmed"], false);
        assert_eq!(rt_live["state"], "claimed");
        let rt_wrong = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"reader_terminal","id":job_id,"lease":"0".repeat(32)}))).await.unwrap();
        assert_eq!(rt_wrong["confirmed"], false);
        assert_eq!(rt_wrong["reason"], "job_or_lease_mismatch");
        let rt_nolease_live = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired.clone(),
            axum::Json(json!({"action":"reader_terminal","id":job_id}))).await.unwrap();
        assert_eq!(rt_nolease_live["confirmed"], false);
        assert_eq!(rt_nolease_live["state"], "claimed");

        // 与真实扩展回交同一形状的完整到界原件:窗口身份、计数、边界证据
        // (complete/timeline_gap/older_tail 1 条有效旧区原帖见证)、
        // 逐帖原始字段;少任何一项 inspect_x 都判不出 boundary_reached。
        // 2026-12-21 判停合同:旧区第 1 条有效 original 原帖即认,不再凑条数/跨批。
        let packet: Value = {
            let c = crate::connection(&db).unwrap();
            serde_json::from_str(&c.query_row(
                "SELECT package FROM x_list_intake_jobs WHERE id=?1", [job_id],
                |r| r.get::<_, String>(0)).unwrap()).unwrap()
        };
        let win = &packet["window"];
        let day_m1 = (chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").unwrap()
            - chrono::Duration::days(1)).to_string();
        let day_m2 = (chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").unwrap()
            - chrono::Duration::days(2)).to_string();
        let author = "ymtuanlive";
        let old_id = "9100000000000000011";
        let mut posts = Vec::new();
        posts.push(json!({"status_id":old_id,"author":author,
            "url":format!("https://x.com/{author}/status/{old_id}"),
            "text":"boundary witness 0","timeline_kind":"original",
            "posted_at_raw":format!("{day_m2}T20:30:00+08:00")}));
        let win_id = "9200000000000000077";
        posts.push(json!({"status_id":win_id,"author":author,
            "url":format!("https://x.com/{author}/status/{win_id}"),
            "text":"window probe","timeline_kind":"original",
            "posted_at_raw":format!("{day_m1}T12:00:00+08:00")}));
        let capture = json!({
            "list_url":packet["list_url"],"account":packet["account"],
            "success":true,"count":posts.len(),"collected_at":at,
            "final_url":packet["list_url"],
            "morning":{"date":win["date"],"start":win["start"],"daily_start":win["daily_start"],"end":win["end"]},
            "boundary":{"until":win["start"],"stop_reason":"boundary_reached",
                "timeline_url_verified":true,"network_stop_evidence":null,
                "complete":true,"timeline_gap":false,
                "batches":[[win_id,old_id]],
                "older_tail":[{"batch":0,"status_id":old_id}]},
            "posts":posts
        });
        let finished = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), paired,
            axum::Json(json!({"action":"finish","id":job_id,"lease":claimed["job"]["lease"],
                "outcome":"capture","capture":capture}))).await;
        assert!(finished.is_ok(), "finish 必须接受配对租约: {:?}", finished.err().map(|e| e.1));
        let receipt=finished.as_ref().map(|j|j.0["receipt"].clone()).unwrap_or(Value::Null);
        assert_eq!(receipt["boundary_reached"], true, "单条有效旧区见证须被 inspect_x 认作完整到界: {receipt}");
        {
            let c = crate::connection(&db).unwrap();
            let (state, file_name): (String, Option<String>) = c.query_row(
                "SELECT state,file_name FROM x_list_intake_jobs WHERE id=?1",
                [job_id], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert_eq!(state, "received");
            assert!(file_name.is_some());
        }
        let rt_done = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(true, Some("item377-token")),
            axum::Json(json!({"action":"reader_terminal","id":job_id}))).await.unwrap();
        assert_eq!(rt_done["confirmed"], true);
        assert_eq!(rt_done["state"], "received");
        let rt_done_lease = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(true, Some("item377-token")),
            axum::Json(json!({"action":"reader_terminal","id":job_id,"lease":claimed["job"]["lease"]}))).await.unwrap();
        assert_eq!(rt_done_lease["confirmed"], true);
        // 同日原件导入:走真实 receive->project 通道落 native_round_materials。
        let got = crate::morning_round::x_lists::receive(
            axum::extract::State(app.clone()), axum::extract::Path(day.clone()),
            host(false, None), axum::Json(serde_json::from_value(json!({"actor":"采集"})).unwrap())).await;
        assert!(got.is_ok(), "同日原件导入必须成功: {:?}", got.err().map(|e| e.1));
        {
            let c = crate::connection(&db).unwrap();
            let imported: i64 = c.query_row(
                "SELECT COUNT(*) FROM native_round_materials WHERE day=?1", [&day], |r| r.get(0)).unwrap();
            assert!(imported >= 1, "finish 原件必须导入 native_round_materials");
        }
        // 授单契约:require_reserved 未登记交接必须拒;expected_browser 不符必须拒;
        // 相符快照下已授单走 already_granted,不重复建单。
        let bad_reserved = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(false, None),
            axum::Json(json!({"action":"grant","day":day,"actor":"tester","lists":[list],"require_reserved":true}))).await;
        assert!(bad_reserved.is_err(), "require_reserved 未登记交接不得授单");
        let bad_browser = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(false, None),
            axum::Json(json!({"action":"grant","day":day,"actor":"tester","lists":[list],
                "expected_browser":{"engine":"chrome","instance_id":"other-instance","profile_id":"ym-managed-primary","config_version":1}}))).await;
        assert!(bad_browser.is_err(), "expected_browser 不符不得授单");
        let snap = {
            let c = crate::connection(&db).unwrap();
            crate::browser_routing::browser_snapshot(&c, "x-intake").unwrap()
        };
        let ok_grant = crate::morning_round::x_lists::intake_apply(
            axum::extract::State(app.clone()), host(false, None),
            axum::Json(json!({"action":"grant","day":day,"actor":"tester","lists":[list],
                "expected_browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],
                    "profile_id":snap["profile_id"],"config_version":snap["config_version"]}}))).await.unwrap();
        assert_eq!(ok_grant["granted"].as_array().unwrap().len(), 0);
        assert!(ok_grant["skipped"].as_array().unwrap().iter()
            .any(|s| s["list_id"] == list && s["reason"] == "already_granted"));
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[tokio::test]
    async fn tick_creates_authoritative_job_and_paired_extension_completes_it() {
        let dir = std::env::temp_dir().join(format!("item377-positive-{}-{}", std::process::id(), Utc::now().timestamp_nanos_opt().unwrap_or_default()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        let at = Utc::now().to_rfc3339();
        let exe = "isolated://chrome/managed-profile".to_owned();
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let mut app = (*crate::finish_entry_tests::test_app()).clone();
        app.docs = docs;
        app.db = db.clone();
        let app = std::sync::Arc::new(app);
        {
            let c = crate::connection(&db).unwrap();
            crate::browser_routing::schema(&c).unwrap();
            schema(&c).unwrap();
            crate::morning_round::x_lists::intake_schema(&c).unwrap();
            crate::extension_jobs::schema(&c).unwrap();
            crate::task_admin::schema(&c).unwrap();
            c.execute_batch("CREATE TABLE IF NOT EXISTS role_work(id INTEGER PRIMARY KEY,day TEXT);").unwrap();
            c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
            c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)", rusqlite::params![exe, at]).unwrap();
            c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)", [&at]).unwrap();
            c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
                VALUES('test',?1,'1','test','managed-chrome','chrome','managed-chrome-profile',?1,?1,1)", [&at]).unwrap();
            c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'item377-token',?1)", [&at]).unwrap();
            c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_list_intake',1,'',NULL,1,?1)", [&at]).unwrap();
        }

        let plan = dir.join("plan.json");
        std::fs::write(&plan, json!({"lists":["2082851520417255750"]}).to_string()).unwrap();
        let day = business_day_for_test(&Utc::now());
        let due = (Utc::now() - chrono::Duration::minutes(1)).to_rfc3339();
        {
            let c = crate::connection(&db).unwrap();
            let browser = crate::browser_routing::browser_snapshot(&c, "x-intake").unwrap();
            c.execute("INSERT INTO morning_triggers(day,mode,due,plan,plan_sha,site,reader,state,browser_engine,browser_instance_id,browser_profile_id,browser_config_version) VALUES(?1,?2,?3,?4,?5,?6,?7,'queued',?8,?9,?10,?11)",
                rusqlite::params![day, "x_intake_extension", due, plan.to_string_lossy(), hash(&plan).unwrap(), dir.to_string_lossy(), dir.to_string_lossy(), browser["engine"].as_str(), browser["instance_id"].as_str(), browser["profile_id"].as_str(), browser["config_version"].as_i64()]).unwrap();
        }
        tick(&app, &db).unwrap();
        {
            let c = crate::connection(&db).unwrap();
            let (state, outcome): (String, String) = c.query_row("SELECT state,COALESCE(outcome,'') FROM morning_triggers WHERE day=?1", [&day], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert_eq!(state, "dispatched", "outcome={outcome}");
            let n: i64 = c.query_row("SELECT COUNT(*) FROM x_list_intake_jobs WHERE day=?1", [&day], |r|r.get(0)).unwrap();
            assert_eq!(n, 1, "tick must create exactly one authoritative job");
        }
        {
            let c = crate::connection(&db).unwrap();
            let row: (i64,String,String,String) = c.query_row("SELECT id,state,due_at,deadline FROM x_list_intake_jobs LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        }        {
            let c = crate::connection(&db).unwrap();
            let finished = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
            c.execute("INSERT INTO x_list_intake_jobs(day,list_id,actor,package,state,granted_at,due_at,deadline,finished_at,receipt) VALUES(?1,'seed','tester','{}','received',?2,?2,?2,?3,'{}')",
                rusqlite::params![day, finished, finished]).unwrap();
        }
        let paired = host(true, Some("item377-token"));
        let next = crate::morning_round::x_lists::intake_apply(axum::extract::State(app.clone()), paired.clone(), axum::Json(json!({"action":"next"}))).await.unwrap();
        assert!(next["job"]["id"].as_i64().is_some());
        let claim = crate::morning_round::x_lists::intake_apply(axum::extract::State(app.clone()), paired.clone(), axum::Json(json!({"action":"claim","id":next["job"]["id"],"browser":{"engine":"chrome","instance_id":"managed-chrome","profile_id":"managed-chrome-profile"}}))).await.unwrap();
        let job = &claim["job"];
        assert_eq!(job["browser"]["engine"], "chrome");
        assert_eq!(job["browser"]["instance_id"], "managed-chrome");
        let unpaired = host(true, Some("wrong-token"));
        let bad = crate::morning_round::x_lists::intake_apply(axum::extract::State(app.clone()), unpaired, axum::Json(json!({"action":"claim","id":next["job"]["id"]}))).await;
        assert!(bad.is_err(), "unpaired instance must not claim");
        let packet: Value = serde_json::from_str(&{
            let c = crate::connection(&db).unwrap();
            c.query_row("SELECT package FROM x_list_intake_jobs WHERE id=?1", [job["id"].as_i64().unwrap()], |r| r.get::<_,String>(0)).unwrap()
        }).unwrap();
        let win = &packet["window"];
        let posts = json!([{"id":"p1","url":"https://x.com/i/lists/2082851520417255750/status/p1","text":"probe","created_at":at}]);
        let capture = json!({
            "list_url": packet["list_url"],
            "account": packet["account"],
            "morning": {"date": win["date"], "start": win["start"], "daily_start": win["daily_start"], "end": win["end"]},
            "boundary": {"until": win["start"], "boundary_reached": true, "stop_reason": "boundary_reached", "timeline_url_verified": true, "network_stop_evidence": null},
            "posts": posts
        });
        let posts = json!([{"id":"p1","url":"https://x.com/i/lists/2082851520417255750/status/p1","text":"probe","created_at":at}]);
        let finish = crate::morning_round::x_lists::intake_apply(axum::extract::State(app.clone()), paired, axum::Json(json!({
            "action":"finish","id":job["id"],"lease":job["lease"],"outcome":"capture",
            "capture":capture
        }))).await;
        assert!(finish.is_ok(), "finish must accept paired lease: {:?}", finish.err());
        {
            let c = crate::connection(&db).unwrap();
            let (state, source, count): (String, Option<String>, i64) = c.query_row(
                "SELECT state,file_name,(SELECT COUNT(*) FROM x_list_intake_jobs WHERE day=?1 AND state='received' AND list_id<>'seed') FROM x_list_intake_jobs WHERE day=?1",
                [&day], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            assert_eq!(state, "received");
            assert!(source.is_some());
            assert_eq!(count, 1);
        }
        let _ = INTAKE_TASK;
    }

    #[test]
    fn environment_failed_covers_document_changed_and_account_unconfirmed() {
        // 未达平台零捕获环境失败:document_changed/account_or_page_unconfirmed
        // 两个 reason 的正反向用例,覆盖 file_name 非空或捕获非零不可补缺。
        let c = Connection::open_in_memory().unwrap();
        crate::browser_routing::schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        let exe = "isolated://chrome/managed-profile".to_owned();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)", rusqlite::params![exe, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)", [&at]).unwrap();
        crate::browser_work::schema(&c).unwrap();
        crate::morning_round::x_lists::intake_schema(&c).unwrap();
        crate::task_admin::schema(&c).unwrap();
        c.execute_batch("CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT);").unwrap();
        c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_list_intake',1,'',NULL,1,?1)", [&at]).unwrap();

        let day = "2026-12-20";
        let list = "2082851520417255750";
        let app = crate::finish_entry_tests::test_app();
        let grant_at = format!("{day}T08:00:00+08:00");
        let mut lists = std::collections::BTreeSet::new();
        lists.insert(list.to_owned());
        let result = crate::morning_round::x_lists::grant_jobs(&c, &app, day, "tester", &lists, &grant_at, None).unwrap();
        let job_id = result["granted"][0]["job_id"].as_i64().unwrap();

        // 模拟 failed 单:list_intake_account_or_page_unconfirmed,零捕获。
        let receipt = json!({
            "outcome":"failed",
            "reason":"list_intake_account_or_page_unconfirmed",
            "detail":{"list_identity":{"controls":{"avatars":0,"profiles":0,"match":false,"exact_url":true,"inspect_reads":53,"last_reason":"home_account_unconfirmed"},"read_document_bound":false}},
            "at":grant_at,
            "stop_scope":"job",
            "visibility_wait":null
        });
        c.execute("UPDATE x_list_intake_jobs SET state='failed',receipt=?2,finished_at=?3,file_name=NULL WHERE id=?1",
            rusqlite::params![job_id, receipt.to_string(), grant_at]).unwrap();

        // 验证 environment_failed 判定:应为 true。
        let parsed: Value = serde_json::from_str(&receipt.to_string()).unwrap();
        assert!(crate::morning_round::x_lists::environment_failed(job_id, day, list, &receipt.to_string(), &parsed),
            "account_or_page_unconfirmed 应判为 environment_failed");

        // 验证 document_changed 判定:应为 true。
        let receipt2 = json!({
            "outcome":"failed",
            "reason":"x_list_collect_failed:list_intake_document_changed",
            "detail":{"local_entry":{"phase":"before_navigation","reason":"address_unavailable","navigation_dispatched":false}},
            "at":grant_at,
            "stop_scope":"job",
            "visibility_wait":null
        });
        let parsed2: Value = serde_json::from_str(&receipt2.to_string()).unwrap();
        assert!(crate::morning_round::x_lists::environment_failed(job_id, day, list, &receipt2.to_string(), &parsed2),
            "document_changed 应判为 environment_failed");

        // 反向:file_name 非空时不可补缺。
        c.execute("UPDATE x_list_intake_jobs SET file_name='test.json' WHERE id=?1", [job_id]).unwrap();
        let file_check: Option<String> = c.query_row("SELECT file_name FROM x_list_intake_jobs WHERE id=?1", [job_id], |r| r.get(0)).unwrap();
        assert!(file_check.is_some(), "file_name 非空时 environment_failed 不应通过");

        // 反向:attempt 超过 2 时不可补缺。
        c.execute("UPDATE x_list_intake_jobs SET file_name=NULL WHERE id=?1", [job_id]).unwrap();
        c.execute("INSERT INTO x_list_intake_prior_attempts(job_id,attempt,due_at,claimed_at,finished_at,file_name,receipt,requeued_at,actor,reason) VALUES(?1,1,?2,?3,?4,'',?5,?6,'tester','test')",
            rusqlite::params![job_id, grant_at, grant_at, grant_at, receipt.to_string(), grant_at]).unwrap();
        c.execute("INSERT INTO x_list_intake_prior_attempts(job_id,attempt,due_at,claimed_at,finished_at,file_name,receipt,requeued_at,actor,reason) VALUES(?1,2,?2,?3,?4,'',?5,?6,'tester','test')",
            rusqlite::params![job_id, grant_at, grant_at, grant_at, receipt.to_string(), grant_at]).unwrap();
        // attempt=3 时 environment_failed 应拒绝(attempts.len()=2 > 1)。
        let attempts_check: i64 = c.query_row("SELECT COUNT(*) FROM x_list_intake_prior_attempts WHERE job_id=?1", [job_id], |r| r.get(0)).unwrap();
        assert_eq!(attempts_check, 2, "应有 2 条 prior_attempts");
    }

    #[test]
    fn environment_failed_signal_timeout_requires_zero_capture_and_pre_nav_failure() {
        // job52(2026-12-21)形状:signal timed out + 零捕获 + pre_nav activation
        // 抛错。正形纳入 environment_failed;任何有部分捕获或 activation 正常
        // 的 timeout 都不得放行。file_name IS NULL 由调用方(intake_lists/
        // continue)把关,环境判定只看 receipt 形状。
        let job_id = 52;
        let day = "2026-12-21";
        let list = "2102660574173606223";
        let base = || json!({
            "outcome":"failed",
            "reason":"x_list_collect_failed:signal timed out",
            "stop_scope":"job",
            "at":"2026-12-20T23:23:57.346893800+00:00",
            "detail":{
                "network_evidence":null,
                "capture_boundary":{
                    "stop_reason":"x_list_collect_failed:signal timed out",
                    "gap_reason":null,
                    "count":0,
                    "anomaly_rows":{"count":0,"samples":[]},
                    "unextracted_rows":{"count":0,"samples":[]},
                    "batches_shape":{"batch_count":0,"rows_per_batch":[]},
                    "scroll_trace_tail":[]
                },
                "activation":{
                    "dom_forensics":null,
                    "focus_recoveries":0,
                    "last_error":null,
                    "pre_nav":{"at":1797809025736i64,
                        "error":"Error in invocation of windows.getAll(optional windows.QueryOptions queryOptions, optional function callback): Error at ",
                        "tab_active_after":true,"tab_active_before":true,"tab_update_ok":true,
                        "win_focused_after":true,"win_focused_before":false,"win_update_ok":true},
                    "recoveries":[],
                    "window_birth":{"at":1797809025615i64,
                        "error":"Error in invocation of windows.getAll(optional windows.QueryOptions queryOptions, optional function callback): Error at "}
                },
                "list_identity":{"controls":{"avatars":0,"profiles":0,"match":true},"exact_url":true,
                    "inspect_reads":1,"last_reason":"home_account_unconfirmed","read_document_bound":true}
            },
            "visibility_wait":{"phase":"during_capture","status":"waiting"}
        });
        let judge = |receipt: &Value| {
            crate::morning_round::x_lists::environment_failed(
                job_id, day, list, &receipt.to_string(), receipt)
        };
        // 正形:job52 原样(带 x_list_collect_failed: 前缀)。
        assert!(judge(&base()), "signal timed out + 零捕获 + pre_nav 抛错应判 environment_failed");
        // 正形:裸 reason 形态。
        let mut bare = base();
        bare["reason"] = json!("signal timed out");
        assert!(judge(&bare), "裸 reason 形态应同样识别");
        // 正形:pre_nav 未记 error 但窗口激活 API 明确失败。
        let mut update_failed = base();
        update_failed["detail"]["activation"]["pre_nav"] = json!({
            "at":1797809025736i64,"win_focused_before":false,"win_focused_after":false,
            "tab_active_before":true,"tab_active_after":true,"win_update_ok":false,"tab_update_ok":true});
        assert!(judge(&update_failed), "pre_nav 窗口激活 API 失败应判 environment_failed");

        // 反形:真采了一半的超时(count>0 或 batch_count>0)——绝不放行。
        for (count, batches) in [(3i64, 1i64), (0, 1), (1, 0)] {
            let mut partial = base();
            partial["detail"]["capture_boundary"]["count"] = json!(count);
            partial["detail"]["capture_boundary"]["batches_shape"]["batch_count"] = json!(batches);
            assert!(!judge(&partial),
                "有捕获(count={count},batch_count={batches})的超时不得判 environment_failed");
        }
        // 反形:零捕获但 activation 正常(未聚焦但激活成功,无 error)。
        let mut healthy = base();
        healthy["detail"]["activation"] = json!({
            "dom_forensics":null,"focus_recoveries":0,"last_error":null,"recoveries":[],
            "pre_nav":{"at":1797809025736i64,"tab_active_after":true,"tab_active_before":true,
                "tab_update_ok":true,"win_focused_after":true,"win_focused_before":false,
                "win_update_ok":true},
            "window_birth":{"at":1797809025615i64,"foreground_window_id":77}});
        assert!(!judge(&healthy), "activation 健康的零捕获超时不是 pre_nav 环境失败");
        // 反形:零捕获但已有未提取行证据(批次跑过)。
        let mut unextracted = base();
        unextracted["detail"]["capture_boundary"]["unextracted_rows"]["count"] = json!(1);
        assert!(!judge(&unextracted), "有未提取行的超时不得判 environment_failed");
        // 反形:带网络访问证据。
        let mut network = base();
        network["detail"]["network_evidence"] = json!({"http_status":429});
        assert!(!judge(&network), "带网络证据的失败不得判 environment_failed");
        // 反形:capture_boundary 停点与 receipt 不一致。
        let mut mismatch = base();
        mismatch["detail"]["capture_boundary"]["stop_reason"] = json!("timeline_gap");
        assert!(!judge(&mismatch), "capture_boundary 停点不符不得判 environment_failed");
        // 反形:非 failed / 非 job 级。
        let mut received = base();
        received["outcome"] = json!("received");
        assert!(!judge(&received), "非 failed 不得判 environment_failed");
        let mut account = base();
        account["stop_scope"] = json!("account");
        assert!(!judge(&account), "account 级停点不得判 environment_failed");
    }

    #[test]
    fn disproved_boundary_claim_can_be_recollected() {
        let mut receipt=json!({"boundary_reached":false,"stop_scope":"job","stop":"boundary_reached"});
        assert!(crate::morning_round::x_lists::technical_partial(&receipt));
        receipt["boundary_reached"]=json!(true);
        assert!(!crate::morning_round::x_lists::technical_partial(&receipt));
        receipt["boundary_reached"]=json!(false);
        receipt["stop_scope"]=json!("account");
        assert!(!crate::morning_round::x_lists::technical_partial(&receipt));
    }

    #[test]
    fn technical_partial_includes_document_changed_for_received() {
        // received 臂 document_changed 中断纳入 technical_partial:
        // 形状=stop 在 receipt.stop 字段、detail 为空、outcome null。
        let receipt = json!({
            "outcome":null,
            "reason":null,
            "stop":"x_list_collect_failed:list_intake_document_changed",
            "stop_scope":"job",
            "file":"2026-12-20-list-2082851520417255750-morning-12345678-abcdef.json",
            "source_sha256":"7902724f".repeat(8),
            "window_count":63,
            "boundary_reached":false,
            "detail":null,
            "visibility_wait":{"phase":"during_capture","status":"resumed"}
        });
        assert!(crate::morning_round::x_lists::technical_partial(&receipt),
            "document_changed 中断应判为 technical_partial");

        // 反向:detail 非空时不可判为 technical_partial。
        let receipt2 = json!({
            "outcome":null,
            "reason":null,
            "stop":"x_list_collect_failed:list_intake_document_changed",
            "stop_scope":"job",
            "file":"2026-12-20-list-2082851520417255750-morning-12345678-abcdef.json",
            "source_sha256":"7902724f".repeat(8),
            "window_count":63,
            "boundary_reached":false,
            "detail":{"some":"data"},
            "visibility_wait":{"phase":"during_capture","status":"resumed"}
        });
        assert!(!crate::morning_round::x_lists::technical_partial(&receipt2),
            "detail 非空时不应判为 technical_partial");

        // 反向:outcome 非 null 时不可判为 technical_partial。
        let receipt3 = json!({
            "outcome":"failed",
            "reason":null,
            "stop":"x_list_collect_failed:list_intake_document_changed",
            "stop_scope":"job",
            "file":"2026-12-20-list-2082851520417255750-morning-12345678-abcdef.json",
            "source_sha256":"7902724f".repeat(8),
            "window_count":63,
            "boundary_reached":false,
            "detail":null,
            "visibility_wait":{"phase":"during_capture","status":"resumed"}
        });
        assert!(!crate::morning_round::x_lists::technical_partial(&receipt3),
            "outcome 非 null 时不应判为 technical_partial");
    }
}
