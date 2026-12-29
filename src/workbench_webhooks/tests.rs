use super::*;
use axum::extract::Path as AxPath;
use rusqlite::Connection;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;

fn temp_db(name: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "ym-workbench-webhooks-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    fs::create_dir_all(&dir).unwrap();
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
        url: url.into(),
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
            url: "https://hooks.example.test/orca/secret-key".into(),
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
            url: None,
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
