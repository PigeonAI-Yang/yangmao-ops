use super::*;
use axum::extract::Path as AxPath;
use rusqlite::Connection;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ym-workbench-webhooks-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn temp_db(name: &str) -> (PathBuf, PathBuf) {
    let dir = temp_dir(name);
    let db = dir.join("ops.sqlite3");
    let _ = crate::connection(&db).unwrap();
    (dir, db)
}

fn test_app(db: &Path) -> Arc<App> {
    let mut fixture = (*crate::finish_entry_tests::test_app()).clone();
    fixture.db = db.to_path_buf();
    Arc::new(fixture)
}

fn event_count(db: &Path, event_type: &str) -> i64 {
    let c = Connection::open(db).unwrap();
    c.query_row(
        "SELECT COUNT(*) FROM workbench_events WHERE event_type=?1",
        [event_type],
        |r| r.get(0),
    ).unwrap()
}

fn add_subscription(c: &Connection, url: &str, events: Vec<String>, debounce: i64) -> String {
    insert_subscription(c, &SubscriptionCreate {
        name: "测试订阅".into(),
        delivery_type: None,
        url: Some(url.into()),
        orca_target: None,
        enabled: Some(true),
        events,
        debounce_seconds: Some(debounce),
        channel: None,
        recipient: None,
    }).unwrap()
}

fn read_request(socket: &mut std::net::TcpStream) -> String {
    let mut request = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = socket.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        request.extend_from_slice(&buf[..n]);
        if request.windows(4).any(|w| w == b"\r\n\r\n") {
            let text = String::from_utf8_lossy(&request);
            if let Some(len) = text
                .lines()
                .find_map(|line| line.strip_prefix("Content-Length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
            {
                let head = text.find("\r\n\r\n").unwrap() + 4;
                if request.len() >= head + len {
                    break;
                }
            }
        }
    }
    String::from_utf8(request).unwrap()
}

fn spawn_http_server(statuses: &[u32]) -> (u16, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let statuses = statuses.to_vec();
    let handle = thread::spawn(move || {
        let mut requests = Vec::new();
        for status in statuses {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_request(&mut socket);
            let (reason, body) = match status {
                204 => ("No Content", ""),
                500 => ("Internal Server Error", "failed"),
                _ => ("OK", "ok"),
            };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).unwrap();
            requests.push(request);
        }
        requests
    });
    (port, handle)
}

fn request_body(request: &str) -> &str {
    request.split("\r\n\r\n").nth(1).unwrap_or("")
}

struct OrcaEnvGuard<'a> {
    _lock: MutexGuard<'a, ()>,
}
impl Drop for OrcaEnvGuard<'_> {
    fn drop(&mut self) {
        std::env::remove_var("YANGMAO_ORCA_CLI");
        std::env::remove_var("MOCK_ORCA_DIR");
    }
}

fn orca_env(mock: &Path, mock_dir: &Path) -> OrcaEnvGuard<'static> {
    static LOCK: Mutex<()> = Mutex::new(());
    let lock = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    std::env::set_var("YANGMAO_ORCA_CLI", mock);
    std::env::set_var("MOCK_ORCA_DIR", mock_dir);
    OrcaEnvGuard { _lock: lock }
}

fn compile_mock_orca(dir: &Path) -> PathBuf {
    let rs = dir.join("mock-orca.rs");
    let exe = dir.join(if cfg!(windows) { "mock-orca.exe" } else { "mock-orca" });
    fs::write(&rs, include_str!("mock_orca_cli.rs")).unwrap();
    let output = std::process::Command::new("rustc")
        .arg(&rs)
        .arg("-O")
        .arg("-o")
        .arg(&exe)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "mock rustc failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    exe
}

fn install_mock_orca(dir: &Path, mode: &str) -> (PathBuf, OrcaEnvGuard<'static>) {
    fs::write(dir.join("mode.txt"), mode).unwrap();
    let exe = compile_mock_orca(dir);
    let guard = orca_env(&exe, dir);
    (exe, guard)
}

fn set_mock_mode(dir: &Path, mode: &str) {
    fs::write(dir.join("mode.txt"), mode).unwrap();
}

fn mock_invocations(dir: &Path) -> Vec<Value> {
    fs::read_to_string(dir.join("invocations.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn invocation_args(invocation: &Value) -> Vec<String> {
    invocation["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap().to_owned())
        .collect()
}

fn agent_send_invocations(dir: &Path) -> Vec<Vec<String>> {
    mock_invocations(dir)
        .iter()
        .filter(|invocation| invocation["args"][0] == "agent" && invocation["args"][1] == "send")
        .map(invocation_args)
        .collect()
}

fn stored_orca_request_id(db: &Path) -> Option<String> {
    let c = Connection::open(db).unwrap();
    c.query_row(
        "SELECT orca_request_id FROM workbench_webhook_deliveries ORDER BY created_at LIMIT 1",
        [],
        |r| r.get(0),
    ).unwrap()
}

fn add_orca_subscription(c: &Connection, target: &str, events: Vec<String>, debounce: i64) -> String {
    insert_subscription(c, &SubscriptionCreate {
        name: "Orca 测试订阅".into(),
        delivery_type: Some("orca_cli".into()),
        url: None,
        orca_target: Some(target.into()),
        enabled: Some(true),
        events,
        debounce_seconds: Some(debounce),
        channel: None,
        recipient: None,
    }).unwrap()
}

fn emit_test_event(c: &Connection, n: i64) {
    let tx = c.unchecked_transaction().unwrap();
    emit_tx(
        &tx,
        "writing.approved",
        "2026-12-29",
        &format!("WH-{n}"),
        &format!("第 {n} 篇"),
        "x",
        "哈基米",
        json!({"n":n}),
    ).unwrap();
    tx.commit().unwrap();
}

fn force_due(db: &Path) {
    let c = Connection::open(db).unwrap();
    c.execute("UPDATE workbench_webhook_deliveries SET next_attempt_at=NULL", []).unwrap();
}

fn delivery_row(db: &Path) -> (String, String, i64, Option<i64>, Option<String>) {
    let c = Connection::open(db).unwrap();
    c.query_row(
        "SELECT delivery_id,status,attempts,last_status,error FROM workbench_webhook_deliveries ORDER BY created_at LIMIT 1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    ).unwrap()
}

#[test]
fn url_validation_matches_secret_and_loopback_policy() {
    assert!(validate_url("https://hooks.example.test/orca/secret").is_ok());
    assert!(validate_url("http://127.0.0.1:18777/hooks/secret").is_ok());
    assert!(validate_url("http://localhost:18777/hooks/secret").is_ok());
    assert!(validate_url("http://192.168.1.10:18777/hooks/secret").is_err());
    assert!(validate_url("https://user:pass@hooks.example.test/x").is_err());
    assert!(validate_url("https://hooks.example.test/x#fragment").is_err());
    assert!(validate_url("ftp://hooks.example.test/x").is_err());
}

#[tokio::test]
async fn subscription_crud_redacts_secret_and_validates_events() {
    let (dir, db) = temp_db("crud");
    let app = test_app(&db);
    let created = create_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Json(SubscriptionCreate {
            name: "外部监控".into(),
            delivery_type: None,
            url: Some("https://hooks.example.test/orca/secret-key".into()),
            orca_target: None,
            enabled: Some(true),
            events: vec!["ops.incident".into(), "writing.approved".into()],
            debounce_seconds: Some(45),
            channel: Some("x".into()),
            recipient: Some("哈基米".into()),
        }),
    ).await.unwrap();
    let subscription = created.0["subscription"].clone();
    let id = subscription["id"].as_str().unwrap().to_owned();
    assert!(!subscription.to_string().contains("secret-key"));
    assert_eq!(subscription["target"], json!("https://hooks.example.test"));

    let updated = update_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Route(id.clone()),
        Json(SubscriptionPatch {
            name: Some("外部监控-改名".into()),
            delivery_type: None,
            url: None,
            orca_target: None,
            enabled: Some(false),
            events: Some(vec!["*".into()]),
            debounce_seconds: Some(0),
            channel: Some("".into()),
            recipient: None,
        }),
    ).await.unwrap();
    assert_eq!(updated.0["subscription"]["enabled"], json!(false));
    assert_eq!(updated.0["subscription"]["events"], json!(["*"]));
    assert!(updated.0["subscription"]["channel"].is_null());

    let listed = list_subscriptions(State(app.clone()), crate::finish_entry_tests::host_headers()).await.unwrap();
    assert_eq!(listed.0["subscriptions"].as_array().unwrap().len(), 1);
    assert!(!listed.0.to_string().contains("secret-key"));
    assert!(listed.0["event_catalog"].as_array().unwrap().iter().any(|x| x["event"] == "webhook.ping"));

    let deleted = delete_subscription(State(app), crate::finish_entry_tests::host_headers(), Route(id)).await.unwrap();
    assert_eq!(deleted.0["deleted"], json!(true));
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn ping_subscription_posts_immediately_and_records_delivery() {
    let (port, server) = spawn_http_server(&[204]);
    let (dir, db) = temp_db("ping");
    let app = test_app(&db);
    let id = {
        let c = crate::connection(&db).unwrap();
        let id = add_subscription(&c, &format!("http://127.0.0.1:{port}/hooks/ping-secret"), vec!["ops.incident".into()], 300);
        c.execute(
            "UPDATE workbench_webhook_subscriptions SET enabled=0 WHERE subscription_id=?1",
            [&id],
        ).unwrap();
        id
    };
    let result = {
        let _write_role = crate::pool::enter_http_write_role("test webhook ping");
        ping_subscription(
            State(app),
            crate::finish_entry_tests::host_headers(),
            Route(id),
            None,
        ).await.unwrap()
    };
    assert_eq!(result.0["delivery"]["status"], json!("delivered"));
    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with("POST /hooks/ping-secret HTTP/1.1"));
    let payload: Value = serde_json::from_str(request_body(&requests[0])).unwrap();
    assert_eq!(payload["type"], json!("yangmao.workbench.event"));
    assert_eq!(payload["version"], json!(1));
    assert_eq!(payload["event"], json!("webhook.ping"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn coalesced_window_posts_once_with_count_and_entities() {
    let (port, server) = spawn_http_server(&[204]);
    let (dir, db) = temp_db("coalesce");
    {
        let c = crate::connection(&db).unwrap();
        add_subscription(&c, &format!("http://127.0.0.1:{port}/hooks/merge"), vec!["writing.submitted_for_review".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        for n in 1..=10 {
            emit_tx(
                &tx,
                "writing.submitted_for_review",
                "2026-12-29",
                &format!("WH-{n}"),
                &format!("第 {n} 篇"),
                "x",
                "校对",
                json!({"n":n}),
            ).unwrap();
        }
        tx.commit().unwrap();
        c.execute("UPDATE workbench_webhook_deliveries SET next_attempt_at=NULL", []).unwrap();
    }
    assert_eq!(drain_once(&db, 4).unwrap(), 1);
    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 1, "同一订阅+事件+业务日合并窗口内只能发出一次 POST");
    let payload: Value = serde_json::from_str(request_body(&requests[0])).unwrap();
    assert_eq!(payload["event"], json!("writing.submitted_for_review"));
    assert_eq!(payload["day"], json!("2026-12-29"));
    assert_eq!(payload["subject"], json!("writing.submitted_for_review:2026-12-29"));
    assert_eq!(payload["count"], json!(10));
    assert_eq!(payload["entities"].as_array().unwrap().len(), 10);
    assert_eq!(payload["pull_hint"], json!("/api/role-work/open"));
    assert!(payload["text"].as_str().unwrap().contains("10 条事件"));
    let c = Connection::open(&db).unwrap();
    let status: String = c.query_row("SELECT status FROM workbench_webhook_deliveries", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "delivered");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn debounced_batches_merge_across_multiple_waves_after_delivery() {
    let (port, server) = spawn_http_server(&[204, 204, 204]);
    let (dir, db) = temp_db("multiwave-merge");
    let day = "2026-12-29";
    {
        let c = crate::connection(&db).unwrap();
        add_subscription(&c, &format!("http://127.0.0.1:{port}/hooks/multiwave"), vec!["writing.approved".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(&tx, "writing.approved", day, "wave-1", "第一波", "x", "哈基米", json!({"wave":1})).unwrap();
        tx.commit().unwrap();
    }
    force_due(&db);
    assert_eq!(drain_once(&db, 4).unwrap(), 1);

    {
        let c = crate::connection(&db).unwrap();
        let tx = c.unchecked_transaction().unwrap();
        for n in 1..=3 {
            let key = format!("wave-2-keyed-{n}");
            emit_tx_keyed(
                &tx,
                "writing.approved",
                day,
                &format!("wave-2-keyed-entity-{n}"),
                &format!("第二波 keyed {n}"),
                "x",
                "哈基米",
                json!({"wave":2,"n":n}),
                Some(&key),
            ).unwrap();
        }
        for n in 4..=5 {
            emit_tx(
                &tx,
                "writing.approved",
                day,
                &format!("wave-2-plain-{n}"),
                &format!("第二波 plain {n}"),
                "x",
                "哈基米",
                json!({"wave":2,"n":n}),
            ).unwrap();
        }
        tx.commit().unwrap();
    }
    let wave2_pending = {
        let c = Connection::open(&db).unwrap();
        let rows = c.prepare(
            "SELECT d.delivery_id,d.status,COUNT(de.event_id)
             FROM workbench_webhook_deliveries d
             LEFT JOIN workbench_webhook_delivery_events de ON de.delivery_id=d.delivery_id
             WHERE d.event_type='writing.approved' AND d.day=?1
             GROUP BY d.delivery_id,d.status",
        ).unwrap()
            .query_map([day], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(rows.len(), 2, "第 1 波 delivered 后第 2 波只能新增一个批次");
        assert!(rows.iter().any(|(_, status, count)| status == "delivered" && *count == 1));
        let pending = rows.iter().find(|(_, status, _)| status == "pending").unwrap().clone();
        assert_eq!(pending.2, 5, "第 2 波 keyed + plain 5 条事件必须合并进同一 pending 批次");
        pending.0
    };
    force_due(&db);
    assert_eq!(drain_once(&db, 4).unwrap(), 1);
    {
        let c = Connection::open(&db).unwrap();
        let status: String = c.query_row(
            "SELECT status FROM workbench_webhook_deliveries WHERE delivery_id=?1",
            [wave2_pending],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(status, "delivered");
    }

    {
        let c = crate::connection(&db).unwrap();
        let tx = c.unchecked_transaction().unwrap();
        for n in 1..=3 {
            emit_tx(
                &tx,
                "writing.approved",
                day,
                &format!("wave-3-{n}"),
                &format!("第三波 {n}"),
                "x",
                "哈基米",
                json!({"wave":3,"n":n}),
            ).unwrap();
        }
        tx.commit().unwrap();
    }
    {
        let c = Connection::open(&db).unwrap();
        let rows = c.prepare(
            "SELECT d.status,COUNT(de.event_id)
             FROM workbench_webhook_deliveries d
             LEFT JOIN workbench_webhook_delivery_events de ON de.delivery_id=d.delivery_id
             WHERE d.event_type='writing.approved' AND d.day=?1
             GROUP BY d.delivery_id,d.status",
        ).unwrap()
            .query_map([day], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(rows.len(), 3, "第 3 波应另起一个批次，而不是并入已 delivered 批次");
        assert_eq!(rows.iter().filter(|(status, _)| status == "delivered").count(), 2);
        assert!(rows.iter().any(|(status, count)| status == "pending" && *count == 3));
    }
    force_due(&db);
    assert_eq!(drain_once(&db, 4).unwrap(), 1);

    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 3, "三波事件只能投递三次");
    let counts = requests.iter()
        .map(|request| serde_json::from_str::<Value>(request_body(request)).unwrap()["count"].as_i64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(counts, vec![1, 5, 3]);
    let c = Connection::open(&db).unwrap();
    let pending: i64 = c.query_row(
        "SELECT COUNT(*) FROM workbench_webhook_deliveries WHERE status='pending'",
        [],
        |r| r.get(0),
    ).unwrap();
    assert_eq!(pending, 0);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn zero_debounce_and_ping_remain_per_event() {
    let (dir, db) = temp_db("immediate-semantics");
    {
        let c = crate::connection(&db).unwrap();
        let zero_sub = add_subscription(&c, "http://127.0.0.1:9/hooks/zero", vec!["ops.incident".into()], 0);
        let ping_sub = add_subscription(&c, "http://127.0.0.1:9/hooks/ping", vec!["writing.approved".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        for n in 1..=2 {
            emit_tx(&tx, "ops.incident", "2026-12-29", &format!("incident-{n}"), "事故", "x", "哈基米", json!({"n":n})).unwrap();
            emit_tx(&tx, "webhook.ping", "2026-12-29", &ping_sub, "Ping", "", "", json!({"n":n})).unwrap();
        }
        tx.commit().unwrap();

        let immediate_rows: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_webhook_deliveries WHERE subscription_id=?1 AND next_attempt_at IS NULL",
            [zero_sub],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(immediate_rows, 2, "debounce=0 必须保持逐条立即投递");
        let ping_rows: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_webhook_deliveries WHERE subscription_id=?1 AND event_type='webhook.ping' AND next_attempt_at IS NULL",
            [ping_sub],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(ping_rows, 2, "webhook.ping 必须保持逐条立即投递");
        let merged_events: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_webhook_deliveries d
             WHERE (SELECT COUNT(*) FROM workbench_webhook_delivery_events de WHERE de.delivery_id=d.delivery_id) != 1",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(merged_events, 0, "立即语义的每条投递必须只挂一条事件");
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn debounced_batches_do_not_cross_subscription_event_type_or_day() {
    let (dir, db) = temp_db("batch-isolation");
    {
        let c = crate::connection(&db).unwrap();
        let sub1 = add_subscription(&c, "http://127.0.0.1:9/hooks/sub1", vec!["writing.approved".into(), "writing.proofed".into()], 300);
        let sub2 = add_subscription(&c, "http://127.0.0.1:9/hooks/sub2", vec!["writing.approved".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        for n in 1..=2 {
            emit_tx(&tx, "writing.approved", "2026-12-29", &format!("approved-{n}"), "签发", "x", "哈基米", json!({"n":n})).unwrap();
            emit_tx(&tx, "writing.proofed", "2026-12-29", &format!("proofed-{n}"), "校对", "x", "哈基米", json!({"n":n})).unwrap();
            emit_tx(&tx, "writing.approved", "2026-12-30", &format!("next-day-{n}"), "次日签发", "x", "哈基米", json!({"n":n})).unwrap();
        }
        tx.commit().unwrap();

        let mut q = c.prepare(
            "SELECT d.subscription_id,d.event_type,d.day,COUNT(de.event_id)
             FROM workbench_webhook_deliveries d
             JOIN workbench_webhook_delivery_events de ON de.delivery_id=d.delivery_id
             GROUP BY d.delivery_id,d.subscription_id,d.event_type,d.day",
        ).unwrap();
        let rows = q.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
        }).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(rows.len(), 5, "不同订阅、事件类型和业务日必须各自成批");
        for (subscription, event_type, day, count) in rows {
            assert_eq!(count, 2, "{subscription}/{event_type}/{day} 被错误串批或拆批");
            if event_type == "writing.proofed" {
                assert_eq!(subscription, sub1, "sub2 未订阅 writing.proofed，不得入批");
            } else {
                assert!(subscription == sub1 || subscription == sub2);
            }
            assert!(day == "2026-12-29" || day == "2026-12-30");
        }
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn retry_delivery_does_not_absorb_new_events() {
    let (dir, db) = temp_db("retry-no-merge");
    {
        let c = crate::connection(&db).unwrap();
        add_subscription(&c, "http://127.0.0.1:9/hooks/retry", vec!["plan.updated".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(&tx, "plan.updated", "2026-12-29", "plan-1", "第一条", "", "哈基米", json!({"n":1})).unwrap();
        tx.commit().unwrap();
        c.execute("UPDATE workbench_webhook_deliveries SET status='retry'", []).unwrap();
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(&tx, "plan.updated", "2026-12-29", "plan-2", "第二条", "", "哈基米", json!({"n":2})).unwrap();
        tx.commit().unwrap();
    }
    let c = Connection::open(&db).unwrap();
    let rows = c.prepare(
        "SELECT d.status,COUNT(de.event_id)
         FROM workbench_webhook_deliveries d
         JOIN workbench_webhook_delivery_events de ON de.delivery_id=d.delivery_id
         GROUP BY d.delivery_id,d.status",
    ).unwrap()
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(rows.len(), 2, "retry 批次不得吞掉新事件；新事件必须另起 pending 批次");
    assert!(rows.iter().any(|(status, count)| status == "retry" && *count == 1));
    assert!(rows.iter().any(|(status, count)| status == "pending" && *count == 1));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn open_batch_lookup_uses_index() {
    let (dir, db) = temp_db("open-batch-index");
    {
        let c = crate::connection(&db).unwrap();
        let mut q = c.prepare(
            "EXPLAIN QUERY PLAN
             SELECT delivery_id FROM workbench_webhook_deliveries
             WHERE subscription_id='sub' AND event_type='writing.approved' AND day='2026-12-29' AND status='pending'
             ORDER BY created_at DESC LIMIT 1",
        ).unwrap();
        let plan = q.query_map([], |r| r.get::<_, String>(3)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("USING INDEX workbench_webhook_open_batch")
                || plan.contains("USING COVERING INDEX workbench_webhook_open_batch"),
            "打开批次查询必须走新索引，实际计划：\n{plan}"
        );
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn sending_delivery_does_not_absorb_new_events() {
    let (dir, db) = temp_db("sending-race");
    {
        let c = crate::connection(&db).unwrap();
        add_subscription(&c, "http://127.0.0.1:9/hooks/unreachable", vec!["plan.updated".into()], 300);
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(&tx, "plan.updated", "2026-12-29", "plan-1", "第一条", "", "哈基米", json!({"n":1})).unwrap();
        tx.commit().unwrap();
    }
    let first_id: String = {
        let c = Connection::open(&db).unwrap();
        c.execute("UPDATE workbench_webhook_deliveries SET next_attempt_at=NULL", []).unwrap();
        c.query_row("SELECT delivery_id FROM workbench_webhook_deliveries", [], |r| r.get(0)).unwrap()
    };
    assert!(claim_delivery(&db, &first_id).unwrap());
    assert!(!claim_delivery(&db, &first_id).unwrap(), "同一投递不能被两个 drainer 同时认领");
    {
        let c = crate::connection(&db).unwrap();
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(&tx, "plan.updated", "2026-12-29", "plan-2", "第二条", "", "哈基米", json!({"n":2})).unwrap();
        tx.commit().unwrap();
    }
    let c = Connection::open(&db).unwrap();
    let deliveries: i64 = c.query_row("SELECT COUNT(*) FROM workbench_webhook_deliveries", [], |r| r.get(0)).unwrap();
    assert_eq!(deliveries, 2, "发送中的投递不得吞掉网络请求期间新落账的事件");
    let first_events: i64 = c.query_row(
        "SELECT COUNT(*) FROM workbench_webhook_delivery_events WHERE delivery_id=?1",
        [first_id],
        |r| r.get(0),
    ).unwrap();
    assert_eq!(first_events, 1);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn failed_delivery_retries_after_backoff_and_recovers() {
    let (port, server) = spawn_http_server(&[500, 204]);
    let (dir, db) = temp_db("retry");
    {
        let c = crate::connection(&db).unwrap();
        add_subscription(&c, &format!("http://127.0.0.1:{port}/hooks/retry"), vec!["ops.incident".into()], 0);
        let tx = c.unchecked_transaction().unwrap();
        emit_tx(
            &tx,
            "ops.incident",
            "2026-12-29",
            "incident-1",
            "发布失败",
            "x",
            "哈基米",
            json!({"source":"test"}),
        ).unwrap();
        tx.commit().unwrap();
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 0);
    {
        let c = Connection::open(&db).unwrap();
        let (status, attempts, error): (String, i64, String) = c.query_row(
            "SELECT status,attempts,error FROM workbench_webhook_deliveries",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((status.as_str(), attempts), ("retry", 1));
        assert!(error.contains("500"));
        c.execute("UPDATE workbench_webhook_deliveries SET next_attempt_at=NULL", []).unwrap();
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let c = Connection::open(&db).unwrap();
    let (status, attempts): (String, i64) = c.query_row(
        "SELECT status,attempts FROM workbench_webhook_deliveries",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).unwrap();
    assert_eq!((status.as_str(), attempts), ("delivered", 2));
    assert_eq!(server.join().unwrap().len(), 2);
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn business_actions_emit_intake_plan_and_writing_events() {
    let (dir, db) = temp_db("business-events");
    let day = "2026-12-15";
    {
        let c = crate::connection(&db).unwrap();
        let first = crate::intake_closeout::confirm_closeout(
            &c,
            day,
            "2026-12-29",
            "哈基米",
            &[crate::intake_closeout::ChannelEntry::Name("x-list".into())],
            &[],
            "收口测试",
        ).unwrap();
        assert_eq!(first["already_confirmed"], json!(false));
        let second = crate::intake_closeout::confirm_closeout(
            &c,
            day,
            "2026-12-29",
            "哈基米",
            &[crate::intake_closeout::ChannelEntry::Name("x-list".into())],
            &[],
            "收口测试",
        ).unwrap();
        assert_eq!(second["already_confirmed"], json!(true));
    }
    assert_eq!(event_count(&db, "intake.closed"), 1, "幂等重读不得重复发 intake.closed");

    let app = test_app(&db);
    let plan_req: crate::creative_plan::Request = serde_json::from_value(json!({
        "actor":"哈基米",
        "items":[{
            "request_key":"plan-event-1",
            "priority":"P1",
            "format":"短帖",
            "section":"网站",
            "title":"事件总线测试选题",
            "direction":"验证清单事件",
            "materials":[],
            "carrier":"网站",
            "withdrawn":false
        }],
        "reason":"测试"
    })).unwrap();
    let plan_saved = crate::creative_plan::save(
        State(app.clone()),
        AxPath(day.to_owned()),
        crate::finish_entry_tests::host_headers(),
        Json(plan_req),
    ).await.unwrap();
    let plan_item_id = plan_saved.0["items"][0]["plan_item_id"].as_str().unwrap().to_owned();
    assert_eq!(event_count(&db, "plan.updated"), 1);

    let fact = "P-EVENT-01";
    let channel = "web";
    {
        let mut c = crate::connection(&db).unwrap();
        {
            let tx = c.transaction().unwrap();
            tx.execute(
                "INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES (?1,?2,?3,'写手','{}')",
                params![day, fact, channel],
            ).unwrap();
            tx.execute(
                "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES (?1,?2,?3,1,'事件测试稿','正文内容','2026-12-15T01:00:00Z')",
                params![day, fact, channel],
            ).unwrap();
            crate::creative_plan::bind_draft(&tx, day, fact, channel, 1, &plan_item_id, 1).unwrap();
            tx.commit().unwrap();
        }
        let key = (day.to_owned(), fact.to_owned(), channel.to_owned());
        crate::review::perform_approve_http_for_test(&c, &key, 1, "测试通过", "哈基米").unwrap();
    }

    let path = || AxPath((day.to_owned(), fact.to_owned(), channel.to_owned()));
    let submitted = crate::writing_handoff::apply(
        State(app.clone()),
        path(),
        crate::finish_entry_tests::host_headers(),
        Json(crate::writing_handoff::Action::SubmitForReview {
            actor: "写手".into(),
            request_key: "event-wh-1".into(),
            revision: 1,
            title: "事件测试稿".into(),
            body: "正文内容".into(),
            source_task: 9101,
            layout: None,
            media_ids: vec![],
            material_refs: vec![fact.into()],
        }),
    ).await.unwrap();
    let handoff_id = submitted.0["handoff"]["handoff_id"].as_str().unwrap().to_owned();
    let _ = crate::writing_handoff::apply(
        State(app.clone()),
        path(),
        crate::finish_entry_tests::host_headers(),
        Json(crate::writing_handoff::Action::RecordProof {
            actor: "校对".into(),
            handoff_id: handoff_id.clone(),
            expected_revision: 1,
            hard_errors: vec![],
            fact_bottom_lines: vec!["事实已核".into()],
            scope: "全文".into(),
            checked_media: vec![],
            evidence_refs: vec!["官方来源".into()],
            actual_result: None,
            reason: None,
            repair_notification_only: false,
        }),
    ).await.unwrap();
    let _ = crate::writing_handoff::apply(
        State(app),
        path(),
        crate::finish_entry_tests::host_headers(),
        Json(crate::writing_handoff::Action::SignOff {
            actor: "哈基米".into(),
            handoff_id,
            expected_revision: 1,
            final_revision: 1,
            title: "事件测试稿".into(),
            body: "正文内容".into(),
            change_category: "wording".into(),
            basis: "校对通过".into(),
            signed_scope: "网站稿".into(),
            audience: None,
            cover_text: None,
        }),
    ).await.unwrap();

    assert_eq!(event_count(&db, "writing.submitted_for_review"), 1);
    assert_eq!(event_count(&db, "writing.proofed"), 1);
    // 终审前的 approve 会按既有 auto_bridge 规则生成一张自动签发单；随后的正式
    // 写作交接 sign_off 又签发一张单。两条链路都必须各发一次 writing.approved。
    assert_eq!(event_count(&db, "writing.approved"), 2);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn overdue_and_ops_scans_emit_once_per_stable_subject() {
    let (dir, db) = temp_db("scans");
    {
        let c = crate::connection(&db).unwrap();
        let old = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        c.execute(
            "INSERT INTO role_work(day,request_key,kind,title,brief,dispatcher,assignee,recipient,fact,state,created_at)
             VALUES('2026-12-29','overdue-test','short','超时稿件','摘要','写手','校对','哈基米','P-OVERDUE','assigned',?1)",
            [old],
        ).unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,updated)
             VALUES(991,'2026-12-29','P-INCIDENT','x_article',1,'digest','写手','acct','article','profile','test','due','granted','awaiting_reconciliation','2026-12-29T01:00:00Z')",
            [],
        ).unwrap();
        let hold_until = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
        c.execute(
            "INSERT INTO x_list_intake_lane(day,hold_until,reason,job_id,set_at,cleared)
             VALUES('2026-12-29',?1,'x_login_required',991,'2026-12-29T01:00:00Z',NULL)",
            [hold_until],
        ).unwrap();
        c.execute(
            "INSERT INTO x_list_intake_jobs(day,list_id,actor,package,state,granted_at,due_at,deadline,finished_at,receipt)
             VALUES('2026-12-29','list-1','资料员','{}','undelivered','2026-12-29T00:00:00Z','2026-12-29T01:00:00Z','2026-12-29T02:00:00Z','2026-12-29T02:00:01Z','{}')",
            [],
        ).unwrap();
    }
    assert_eq!(scan_assignment_overdue(&db).unwrap(), 1);
    assert_eq!(scan_assignment_overdue(&db).unwrap(), 0);
    assert_eq!(scan_ops_incidents(&db).unwrap(), 3);
    assert_eq!(scan_ops_incidents(&db).unwrap(), 0);
    assert_eq!(event_count(&db, "writing.assignment_overdue"), 1);
    assert_eq!(event_count(&db, "ops.incident"), 3);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn legacy_role_webhook_migrates_as_disabled_copy_without_secret_echo() {
    let (dir, db) = temp_db("legacy-migration");
    let config_path = crate::handoff_notifications::config_path(&db);
    fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    fs::write(&config_path, json!({
        "enabled":true,
        "assigned_timeout_minutes":30,
        "webhooks":{"校对":"http://127.0.0.1:18001/hooks/legacy-secret"}
    }).to_string()).unwrap();
    assert!(sync_legacy_config(&db).unwrap() >= 1);
    let c = Connection::open(&db).unwrap();
    let (enabled, events): (i64, String) = c.query_row(
        "SELECT enabled,events FROM workbench_webhook_subscriptions WHERE subscription_id='legacy-writing-handoff-校对'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).unwrap();
    assert_eq!(enabled, 0, "迁移副本默认停用，避免旧推送与统一事件中心双发");
    assert!(events.contains("writing.submitted_for_review"));
    let public = subscription_json(&c, "legacy-writing-handoff-校对").unwrap().to_string();
    assert!(!public.contains("legacy-secret"));
    assert!(public.contains("http://127.0.0.1:18001"));

    fs::write(&config_path, json!({"enabled":true,"assigned_timeout_minutes":30,"webhooks":{}}).to_string()).unwrap();
    sync_legacy_config(&db).unwrap();
    let remaining: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM workbench_webhook_subscriptions WHERE subscription_id='legacy-writing-handoff-校对')",
        [],
        |r| r.get(0),
    ).unwrap();
    assert!(!remaining, "旧配置清除角色后，未接管的停用迁移副本必须随密钥一起删除");
    let _ = fs::remove_dir_all(dir);
}


#[test]
fn orca_target_validation_accepts_controlled_shapes_and_rejects_injection() {
    assert!(validate_orca_target("bot:CEO SWE").is_ok());
    assert!(validate_orca_target("bot:COO 哈基米").is_ok());
    assert!(validate_orca_target("automation:497bafa9-5a97-4f85-9e48-2b211b8f31fa").is_ok());
    assert!(validate_orca_target("session:orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595").is_ok());
    assert!(validate_orca_target("session:3540ecf3-47c3-4876-b825-81bf5d6b3595").is_ok());
    for bad in [
        "",
        "bot:",
        "shell:CEO SWE",
        "automation:not-a-uuid",
        "session:orca_session_id:not-a-uuid",
        "bot:CEO\nSWE",
        "bot:CEO\tSWE",
    ] {
        assert!(validate_orca_target(bad).is_err(), "应拒绝非法目标 {bad:?}");
    }
    let long = format!("bot:{}", "长".repeat(80));
    assert!(validate_orca_target(&long).is_err(), "超过 80 字符必须拒绝");
    assert!(validate_delivery_config("orca_cli", Some("https://hooks.example.test/x"), Some("bot:CEO SWE")).is_err());
    assert!(validate_delivery_config("http", None, Some("bot:CEO SWE")).is_err());
}

#[tokio::test]
async fn orca_subscription_crud_returns_target_and_rejects_bad_api_input() {
    let (dir, db) = temp_db("orca-crud");
    let app = test_app(&db);
    let created = create_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Json(SubscriptionCreate {
            name: "CEO SWE 门铃".into(),
            delivery_type: Some("orca_cli".into()),
            url: None,
            orca_target: Some("bot:CEO SWE".into()),
            enabled: Some(true),
            events: vec!["writing.approved".into()],
            debounce_seconds: Some(20),
            channel: None,
            recipient: None,
        }),
    ).await.unwrap();
    let subscription = created.0["subscription"].clone();
    let id = subscription["id"].as_str().unwrap().to_owned();
    assert_eq!(subscription["delivery_type"], json!("orca_cli"));
    assert_eq!(subscription["configured"], json!(true));
    assert_eq!(subscription["target"], json!("bot:CEO SWE"));
    assert_eq!(subscription["orca_target"], json!("bot:CEO SWE"));
    assert!(subscription.get("url").is_none(), "API 不得凭空暴露或要求 URL 字段");

    for bad_target in [
        "shell:CEO SWE",
        "automation:not-a-uuid",
        "session:not-a-uuid",
        "bot:CEO\nSWE",
    ] {
        let err = update_subscription(
            State(app.clone()),
            crate::finish_entry_tests::host_headers(),
            Route(id.clone()),
            Json(SubscriptionPatch {
                name: None,
                delivery_type: None,
                url: None,
                orca_target: Some(bad_target.into()),
                enabled: None,
                events: None,
                debounce_seconds: None,
                channel: None,
                recipient: None,
            }),
        ).await.err().expect("非法 Orca 目标必须 400");
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
    }
    let err = create_subscription(
        State(app),
        crate::finish_entry_tests::host_headers(),
        Json(SubscriptionCreate {
            name: "坏订阅".into(),
            delivery_type: Some("orca_cli".into()),
            url: None,
            orca_target: Some("automation:not-a-uuid".into()),
            enabled: Some(true),
            events: vec!["writing.approved".into()],
            debounce_seconds: None,
            channel: None,
            recipient: None,
        }),
    ).await.err().expect("非法 automation UUID 必须 400");
    assert_eq!(err.0, StatusCode::BAD_REQUEST);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn old_subscription_table_migrates_without_losing_http_rows() {
    let dir = temp_dir("orca-schema-migration");
    let db = dir.join("ops.sqlite3");
    {
        let c = Connection::open(&db).unwrap();
        c.execute_batch(
            "CREATE TABLE workbench_webhook_subscriptions(
              subscription_id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              url TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1,
              events TEXT NOT NULL,
              debounce_seconds INTEGER NOT NULL DEFAULT 20,
              channel TEXT,
              recipient TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            INSERT INTO workbench_webhook_subscriptions(
              subscription_id,name,url,enabled,events,debounce_seconds,created_at,updated_at)
             VALUES('old-http','旧 HTTP','https://hooks.example.test/secret',1,'[\"writing.approved\"]',20,'2026-12-29T00:00:00Z','2026-12-29T00:00:00Z');",
        ).unwrap();
        schema(&c).unwrap();
        let (delivery_type, orca_target, url): (String, Option<String>, String) = c.query_row(
            "SELECT delivery_type,orca_target,url FROM workbench_webhook_subscriptions WHERE subscription_id='old-http'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(delivery_type, "http");
        assert_eq!(orca_target, None);
        assert_eq!(url, "https://hooks.example.test/secret");
        let public = subscription_json(&c, "old-http").unwrap().to_string();
        assert!(public.contains("https://hooks.example.test"));
        assert!(!public.contains("secret"));
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn old_delivery_table_migrates_with_orca_request_id_column() {
    let dir = temp_dir("orca-delivery-schema-migration");
    let db = dir.join("ops.sqlite3");
    {
        let c = Connection::open(&db).unwrap();
        c.execute_batch(
            "CREATE TABLE workbench_webhook_subscriptions(
              subscription_id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              url TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1,
              events TEXT NOT NULL,
              debounce_seconds INTEGER NOT NULL DEFAULT 20,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE workbench_webhook_deliveries(
              delivery_id TEXT PRIMARY KEY,
              subscription_id TEXT NOT NULL,
              dedupe_key TEXT NOT NULL,
              event_type TEXT NOT NULL,
              day TEXT NOT NULL,
              status TEXT NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0,
              first_at TEXT NOT NULL,
              latest_at TEXT NOT NULL,
              next_attempt_at TEXT,
              attempted_at TEXT,
              last_status INTEGER,
              error TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );",
        ).unwrap();
        schema(&c).unwrap();
        let columns = c
            .prepare("PRAGMA table_info(workbench_webhook_deliveries)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(columns.iter().any(|column| column == "orca_request_id"));
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn orca_bot_delivery_resolves_home_chat_then_agent_sends_without_initial_retry_request() {
    let (dir, db) = temp_db("orca-bot-delivery");
    let (_exe, _guard) = install_mock_orca(&dir, "");
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let invocations = mock_invocations(&dir);
    assert_eq!(invocations.len(), 2);
    assert_eq!(
        invocation_args(&invocations[0]),
        vec!["bot", "chats", "--bot", "CEO SWE", "--json"]
    );
    let bot_chats_size: usize = fs::read_to_string(dir.join("bot-chats-size.txt")).unwrap().parse().unwrap();
    assert!(bot_chats_size > 100_000, "回归必须覆盖 >100KB 的 bot chats JSON，实际 {bot_chats_size}");
    let send = agent_send_invocations(&dir);
    assert_eq!(send.len(), 1);
    let args = &send[0];
    assert_eq!(args[0..3], ["agent", "send", "orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
    assert!(!args.iter().any(|arg| arg == "--retry-request"), "首次 agent send 严禁携带 --retry-request");
    assert_eq!(args.last().map(String::as_str), Some("--json"));
    let text = &args[3];
    let (delivery_id, status, attempts, last_status, error) = delivery_row(&db);
    assert!(text.contains("event: writing.approved"));
    assert!(text.contains("day: 2026-12-29"));
    assert!(text.contains("pull_hint: /api/role-work/open"));
    assert!(text.contains(&format!("delivery_id: {delivery_id}")));
    assert_eq!((status.as_str(), attempts, last_status, error.as_deref()), ("delivered", 1, Some(0), None));
    assert_eq!(stored_orca_request_id(&db), None, "成功后不得保留重试回执");
    let _ = fs::remove_dir_all(dir);
}


#[test]
fn orca_automation_delivery_runs_uuid_without_message_body() {
    let (dir, db) = temp_db("orca-automation-delivery");
    let (_exe, _guard) = install_mock_orca(&dir, "");
    let uuid = "497bafa9-5a97-4f85-9e48-2b211b8f31fa";
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, &format!("automation:{uuid}"), vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let invocations = mock_invocations(&dir);
    assert_eq!(invocations.len(), 1);
    let args = invocations[0]["args"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(args, vec!["automations", "run", uuid, "--json"]);
    assert_eq!(invocations[0]["input"], json!(""));
    assert_eq!(delivery_row(&db).1, "delivered");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn orca_uncertain_failure_retries_with_orca_request_uuid() {
    let (dir, db) = temp_db("orca-retry-uncertain");
    let (_exe, _guard) = install_mock_orca(&dir, "uncertain-fail");
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 0);
    let (_, status, attempts, last_status, error) = delivery_row(&db);
    assert_eq!((status.as_str(), attempts, last_status), ("retry", 1, Some(1)));
    assert!(error.unwrap().contains("send_unconfirmed"));
    let request_id = "22222222-2222-4222-8222-222222222222";
    assert_eq!(stored_orca_request_id(&db).as_deref(), Some(request_id));

    set_mock_mode(&dir, "");
    force_due(&db);
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let sends = agent_send_invocations(&dir);
    assert_eq!(sends.len(), 2);
    assert!(!sends[0].iter().any(|arg| arg == "--retry-request"), "首次失败前没有 Orca UUID，不能带 retry");
    let retry_pos = sends[1].iter().position(|arg| arg == "--retry-request").unwrap();
    assert_eq!(sends[1][retry_pos + 1], request_id, "结果不明但拿到 Orca UUID 后，重试必须复用该 UUID");
    let (_, status, attempts, last_status, _) = delivery_row(&db);
    assert_eq!((status.as_str(), attempts, last_status), ("delivered", 2, Some(0)));
    assert_eq!(stored_orca_request_id(&db), None);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn orca_effects_applied_false_retries_without_receipt_and_error_stays_bounded() {
    let (dir, db) = temp_db("orca-retry-effects-false");
    let (_exe, _guard) = install_mock_orca(&dir, "fail");
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 0);
    let (_, status, attempts, last_status, error) = delivery_row(&db);
    assert_eq!((status.as_str(), attempts, last_status), ("retry", 1, Some(7)));
    let error = error.unwrap();
    assert!(error.contains("mock_send_failed"));
    assert!(error.chars().count() <= MAX_ERROR_CHARS, "deliveries.error 必须受 MAX_ERROR_CHARS 限制");
    assert_eq!(stored_orca_request_id(&db), None, "effectsApplied:false 表示未生效，不能保存重试回执");

    set_mock_mode(&dir, "");
    force_due(&db);
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let sends = agent_send_invocations(&dir);
    assert_eq!(sends.len(), 2);
    for args in sends {
        assert!(!args.iter().any(|arg| arg == "--retry-request"), "effectsApplied:false 后的正常退避重试不得携带旧 retry id");
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn agent_send_ok_false_is_failure_for_exit_zero_and_nonzero() {
    for code in [Some(0), Some(1)] {
        let outcome = interpret_agent_send(
            OrcaRun {
                code,
                stdout: "{\"id\":\"22222222-2222-4222-8222-222222222222\",\"ok\":false,\"error\":{\"code\":\"agent_unknown\",\"message\":\"unknown agent\",\"data\":{\"effectsApplied\":false}}}".to_owned(),
                stderr: String::new(),
                timed_out: false,
            },
            "Orca agent send 测试",
        );
        assert!(!outcome.success, "ok:false 即使 exit {code:?} 也必须失败");
        assert_eq!(outcome.request_update, OrcaRequestUpdate::Clear);
        assert!(outcome.error.unwrap().contains("agent_unknown"));
    }
}


#[test]
fn orca_timeout_is_killed_and_recorded_as_retryable() {
    let (dir, db) = temp_db("orca-timeout");
    let (_exe, _guard) = install_mock_orca(&dir, "hang");
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 0);
    let (_, status, attempts, _, error) = delivery_row(&db);
    assert_eq!((status.as_str(), attempts), ("retry", 1));
    assert!(error.unwrap().contains("超时"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn orca_coalesced_window_invokes_cli_once() {
    let (dir, db) = temp_db("orca-coalesce");
    let (_exe, _guard) = install_mock_orca(&dir, "");
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 300);
        for n in 1..=5 {
            emit_test_event(&c, n);
        }
    }
    force_due(&db);
    assert_eq!(drain_once(&db, 4).unwrap(), 1);
    let sends = agent_send_invocations(&dir);
    assert_eq!(sends.len(), 1, "合并窗口内只能发出一次 agent send");
    assert!(sends[0][3].contains("count: 5"));
    assert_eq!(delivery_row(&db).1, "delivered");
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn orca_ping_defaults_to_readonly_check_and_live_true_sends_doorbell() {
    let (dir, db) = temp_db("orca-ping");
    let (_exe, _guard) = install_mock_orca(&dir, "");
    let app = test_app(&db);
    let id = {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, "bot:CEO SWE", vec!["writing.approved".into()], 300)
    };
    let readonly = {
        let _write_role = crate::pool::enter_http_write_role("test orca readonly ping");
        ping_subscription(
            State(app.clone()),
            crate::finish_entry_tests::host_headers(),
            Route(id.clone()),
            None,
        ).await.unwrap()
    };
    assert_eq!(readonly.0["delivery"]["status"], json!("delivered"));
    assert_eq!(readonly.0["delivery"]["last_status"], json!(0));
    let before = mock_invocations(&dir);
    let kinds = before.iter().map(|row| row["args"].as_array().unwrap().iter().take(2).map(|x| x.as_str().unwrap()).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>();
    assert_eq!(kinds, vec!["status --json", "bot chats"]);
    assert!(!before.iter().any(|row| row["args"][0] == "agent"), "默认 Ping 不得向 Bot 发消息");
    let status_size: usize = fs::read_to_string(dir.join("status-size.txt")).unwrap().parse().unwrap();
    let bot_chats_size: usize = fs::read_to_string(dir.join("bot-chats-size.txt")).unwrap().parse().unwrap();
    assert!(status_size > 25_000, "回归必须覆盖 >25KB 的 status JSON，实际 {status_size}");
    assert!(bot_chats_size > 100_000, "回归必须覆盖 >100KB 的 bot chats JSON，实际 {bot_chats_size}");

    let live = {
        let _write_role = crate::pool::enter_http_write_role("test orca live ping");
        ping_subscription(
            State(app),
            crate::finish_entry_tests::host_headers(),
            Route(id),
            Some(Json(PingRequest { live: Some(true) })),
        ).await.unwrap()
    };
    assert_eq!(live.0["delivery"]["status"], json!("delivered"));
    let after = mock_invocations(&dir);
    assert_eq!(after.len(), before.len() + 2, "live ping 应先查 Home Chat 再 agent send");
    let send = after.last().unwrap();
    let args = invocation_args(send);
    assert_eq!(args[0..2], ["agent", "send"]);
    assert_eq!(args[2], "orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    assert!(!args.iter().any(|arg| arg == "--retry-request"));
    assert!(args[3].contains("event: webhook.ping"));
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn switching_delivery_type_clears_the_inactive_secret_or_target() {
    let (dir, db) = temp_db("delivery-type-switch");
    let app = test_app(&db);
    let created = create_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Json(SubscriptionCreate {
            name: "切换投递方式".into(),
            delivery_type: Some("http".into()),
            url: Some("https://hooks.example.test/orca/switch-secret".into()),
            orca_target: None,
            enabled: Some(true),
            events: vec!["writing.approved".into()],
            debounce_seconds: None,
            channel: None,
            recipient: None,
        }),
    ).await.unwrap();
    let id = created.0["subscription"]["id"].as_str().unwrap().to_owned();

    let switched = update_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Route(id.clone()),
        Json(SubscriptionPatch {
            name: None,
            delivery_type: Some("orca_cli".into()),
            url: None,
            orca_target: Some("bot:CEO SWE".into()),
            enabled: None,
            events: None,
            debounce_seconds: None,
            channel: None,
            recipient: None,
        }),
    ).await.unwrap();
    assert_eq!(switched.0["subscription"]["delivery_type"], json!("orca_cli"));
    assert_eq!(switched.0["subscription"]["orca_target"], json!("bot:CEO SWE"));
    {
        let c = Connection::open(&db).unwrap();
        let stored_url: String = c.query_row(
            "SELECT url FROM workbench_webhook_subscriptions WHERE subscription_id=?1",
            [&id],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(stored_url, "", "切到 Orca 后 HTTP 密钥 URL 必须清除");
    }

    let missing_url = update_subscription(
        State(app.clone()),
        crate::finish_entry_tests::host_headers(),
        Route(id.clone()),
        Json(SubscriptionPatch {
            name: None,
            delivery_type: Some("http".into()),
            url: None,
            orca_target: None,
            enabled: None,
            events: None,
            debounce_seconds: None,
            channel: None,
            recipient: None,
        }),
    ).await.err().expect("切回 HTTP 但不给 URL 必须 400");
    assert_eq!(missing_url.0, StatusCode::BAD_REQUEST);

    let switched_back = update_subscription(
        State(app),
        crate::finish_entry_tests::host_headers(),
        Route(id),
        Json(SubscriptionPatch {
            name: None,
            delivery_type: Some("http".into()),
            url: Some("https://hooks.example.test/orca/new-secret".into()),
            orca_target: None,
            enabled: None,
            events: None,
            debounce_seconds: None,
            channel: None,
            recipient: None,
        }),
    ).await.unwrap();
    assert_eq!(switched_back.0["subscription"]["delivery_type"], json!("http"));
    assert_eq!(switched_back.0["subscription"]["orca_target"], Value::Null);
    assert!(!switched_back.0["subscription"].to_string().contains("new-secret"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn orca_session_delivery_sends_text_as_independent_argument() {
    let (dir, db) = temp_db("orca-session-delivery");
    let (_exe, _guard) = install_mock_orca(&dir, "");
    let uuid = "3540ecf3-47c3-4876-b825-81bf5d6b3595";
    {
        let c = crate::connection(&db).unwrap();
        add_orca_subscription(&c, &format!("session:{uuid}"), vec!["writing.approved".into()], 0);
        emit_test_event(&c, 1);
    }
    assert_eq!(drain_once(&db, 2).unwrap(), 1);
    let invocations = mock_invocations(&dir);
    assert_eq!(invocations.len(), 1);
    let args = invocations[0]["args"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(args[0], "agent");
    assert_eq!(args[1], "send");
    assert_eq!(args[2], format!("orca_session_id:{uuid}"));
    assert!(args[3].contains("pull_hint: /api/role-work/open"));
    assert!(args[3].contains("event: writing.approved"));
    assert!(!args.iter().any(|arg| *arg == "--retry-request"), "首次 session 投递严禁携带 --retry-request");
    assert_eq!(args[4], "--json");
    assert_eq!(invocations[0]["input"], json!(""));
    assert_eq!(delivery_row(&db).1, "delivered");
    let _ = fs::remove_dir_all(dir);
}
