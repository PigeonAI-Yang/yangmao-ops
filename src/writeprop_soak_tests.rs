use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn app_for_soak() -> Arc<App> {
    crate::pool::enter_write_role();
    let suffix = format!("{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
    let dir = std::env::temp_dir().join(format!("ym-writeprop-soak-{suffix}"));
    let reader = dir.join("reader");
    std::fs::create_dir_all(reader.join(".scratch")).unwrap();
    let db = dir.join("ops.sqlite3");
    drop(connection(&db).unwrap());
    let seed = rusqlite::Connection::open(&db).unwrap();
    let day = chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
        .date_naive().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    seed.execute_batch("CREATE TABLE soak_probe(id INTEGER PRIMARY KEY,v INTEGER NOT NULL);
        INSERT INTO soak_probe VALUES(1,0);").unwrap();
    seed.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'test-pairing-token',?1)",
        [&now]).unwrap();
    seed.execute("INSERT INTO task_configs(task,enabled,at,version,effective_at)
        VALUES('relationship_follow',1,?1,1,?1)", [&now]).unwrap();
    seed.execute("INSERT INTO task_runs(id,task,slot_day,business_day,due,version,enabled,status,started,finished,reason,body)
        VALUES(7901,'relationship_follow',?1,?1,?1,1,1,'success',?2,?2,'soak','{\"strategy_version\":1}')",
        rusqlite::params![day, now]).unwrap();
    seed.execute_batch(&format!("
        INSERT INTO desktop_browser_preferences VALUES('x-follow','chrome','{now}');
        INSERT INTO desktop_browser_identities VALUES('x-follow','soak-instance','soak-profile',
          'isolated://chrome/managed-profile','yangmao-ops','{now}');
        INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
          VALUES('{day}',7901,1,'authorized',NULL,'{now}','{{}}');")).unwrap();
    drop(seed);
    Arc::new(App {
        db, assets: PathBuf::from("assets"), docs: PathBuf::from("docs"), reader,
        port: 8774, daily: true, host_control: None, task_clock: false, video_clock: false,
        video_bili_chrome: false, video_x_live: false, video_creator_live: false,
        growth_observer: false, relationship_legacy_baseline: false,
        x_dispatch_fixture: false, x_short_live: false, w1: morning_w1::Execution::Disabled,
        w1_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)), forum_w2_native: false,
        round_source_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        firefox_observer: None,
        observed_firefox: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        shared_metrics: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        observation_clock: None, plugin_root: PathBuf::from("plugins"),
        plugin_runtime: Default::default(), isolated_api: false, installed: None,
        reader_bundle: None, updater: None,
    })
}

async fn through_write_middleware<F, Fut>(work: F) -> Result<Value, String>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ApiResult<axum::Json<Value>>> + Send + 'static,
{
    let handle = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let _role = pool::enter_http_write_role("outer write request");
        handle.block_on(work()).map(|axum::Json(v)| v).map_err(|e| format!("{e:?}"))
    }).await.map_err(|e| format!("join: {e}"))?
}

#[derive(Default)]
struct Stats {
    calls: std::collections::BTreeMap<&'static str, usize>,
    latency_ms: Vec<u64>,
    errors: Vec<String>,
}

#[test]
#[ignore = "10 minute mixed-load soak; run explicitly with --ignored"]
fn mixed_growth_follow_clock_soak_never_uses_read_pool_for_writes() {
    let seconds = std::env::var("YMA_WRITEPROP_SOAK_SECS").ok()
        .and_then(|s| s.parse::<u64>().ok()).unwrap_or(600);
    assert!(seconds >= 10);
    let app = app_for_soak();
    let day = chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
        .date_naive().to_string();
    let headers = finish_entry_tests::host_headers();
    let stats = Arc::new(Mutex::new(Stats::default()));
    let stop = Arc::new(AtomicBool::new(false));
    let before_health = pool::health();
    let before_slow = pool::test_slow_write_checkouts();
    let clock_errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let clock_stop = Arc::new(AtomicBool::new(false));
    let app_clock = app.clone();
    let db_clock = app.db.clone();
    let clock_errors_task = clock_errors.clone();
    let clock_stop_task = clock_stop.clone();
    let clock = std::thread::spawn(move || {
        pool::enter_write_role();
        while !clock_stop_task.load(Ordering::Relaxed) {
            let tick = (|| -> Result<()> {
                let mut c = connection(&db_clock)?;
                for _ in 0..4 {
                    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    tx.execute("UPDATE soak_probe SET v=v+1 WHERE id=1", [])?;
                    std::thread::sleep(Duration::from_millis(3));
                    tx.commit()?;
                }
                drop(c);
                relationship::follow_queue::tick(&app_clock)?;
                relationship::unfollow_queue::tick(&app_clock)?;
                Ok(())
            })();
            if let Err(error) = tick {
                let mut e = clock_errors_task.lock().unwrap();
                if e.len() < 30 { e.push(error.to_string()); }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    });
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    runtime.block_on(async {
        let mut workers = Vec::new();
        for kind in ["growth", "growth", "growth", "follow", "follow", "next_readback", "unfollow", "unfollow"] {
            let app = app.clone();
            let day = day.clone();
            let headers = headers.clone();
            let stats = stats.clone();
            let stop = stop.clone();
            workers.push(tokio::spawn(async move {
                while !stop.load(Ordering::Relaxed) {
                    let started = Instant::now();
                    let call_app = app.clone();
                    let call_day = day.clone();
                    let call_headers = headers.clone();
                    let result = match kind {
                        "growth" => {
                            let batch = serde_json::from_value(serde_json::json!({
                                "actor":"采集","chrome":{"action":"next","home_refill":false}
                            })).unwrap();
                            through_write_middleware(move || growth_observation::run_next(
                                axum::extract::State(call_app), axum::extract::Path(call_day),
                                call_headers, axum::Json(batch))).await
                        }
                        "follow" => through_write_middleware(move || relationship::follow_queue::serve(
                            axum::extract::State(call_app), call_headers,
                            axum::Json(relationship::follow_queue::Command::Next { policy_auto:false }))).await,
                        "next_readback" => through_write_middleware(move || relationship::follow_queue::serve(
                            axum::extract::State(call_app), call_headers,
                            axum::Json(relationship::follow_queue::Command::NextReadback))).await,
                        _ => through_write_middleware(move || relationship::unfollow_queue::serve(
                            axum::extract::State(call_app), call_headers,
                            axum::Json(relationship::unfollow_queue::Command::Next))).await,
                    };
                    {
                        let mut s = stats.lock().unwrap();
                        *s.calls.entry(kind).or_default() += 1;
                        s.latency_ms.push(started.elapsed().as_millis() as u64);
                        if let Err(error) = result {
                            if s.errors.len() < 30 { s.errors.push(format!("{kind}: {error}")); }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }));
        }
        tokio::time::sleep(Duration::from_secs(seconds)).await;
        stop.store(true, Ordering::Relaxed);
        for worker in workers { worker.await.unwrap(); }
    });
    clock_stop.store(true, Ordering::Relaxed);
    clock.join().unwrap();
    let after_health = pool::health();
    let after_slow = pool::test_slow_write_checkouts();
    let s = stats.lock().unwrap();
    let mut lat = s.latency_ms.clone(); lat.sort_unstable();
    let p = |q: f64| lat[((lat.len().saturating_sub(1)) as f64 * q).round() as usize];
    let clock_errors = clock_errors.lock().unwrap();
    eprintln!("writeprop soak seconds={seconds} calls={:?} total={} p50={}ms p95={}ms max={}ms errors={} clock_errors={:?} slow_checkout_delta={} overload_delta={} fallback_delta={}",
        s.calls, lat.len(), p(0.50), p(0.95), lat[lat.len()-1], s.errors.len(), *clock_errors,
        after_slow-before_slow,
        after_health["write_overloads"].as_u64().unwrap()-before_health["write_overloads"].as_u64().unwrap(),
        after_health["read_fallbacks"].as_u64().unwrap()-before_health["read_fallbacks"].as_u64().unwrap());
    assert!(s.errors.is_empty(), "{:?}", s.errors);
    assert!(clock_errors.is_empty(), "{:?}", *clock_errors);
    assert_eq!(after_slow, before_slow, "write pool checkout >=1s occurred");
    assert_eq!(after_health["write_overloads"], before_health["write_overloads"]);
    assert_eq!(after_health["write_fallbacks"], 0);
}
