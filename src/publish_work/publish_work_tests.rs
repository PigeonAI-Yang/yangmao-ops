// item 309 B 阶段：发布单真实业务规则推导的定向回归。
// 夹具全部建在内存库里，不指向生产 state/ops.sqlite3，不写任何真实数据。
// 观测时刻由测试显式给出，复现 2026-12-15 北京时间 11:32 / 11:39 / 11:40
// 等真实节点，并检查未来信息不泄露到早于它的观测点。
use super::*;

fn db() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(
        "CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT,request_key TEXT,kind TEXT,title TEXT,
            brief TEXT,fact TEXT,dispatcher TEXT,assignee TEXT,recipient TEXT,state TEXT,
            created_at TEXT,result TEXT,artifact TEXT);
         CREATE TABLE role_work_events(task_id INTEGER,action TEXT,actor TEXT,at TEXT);
         CREATE TABLE role_work_packages(task_id INTEGER,seq INTEGER,day TEXT,fact TEXT,channel TEXT,
            rev INTEGER,result TEXT,artifact TEXT,delivered_at TEXT,received_by TEXT,received_at TEXT);
         CREATE TABLE drafts(day TEXT,fact TEXT,channel TEXT,owner TEXT,fact_snapshot TEXT);
         CREATE TABLE draft_versions(day TEXT,fact TEXT,channel TEXT,rev INTEGER,title TEXT,body TEXT,saved_at TEXT);
         CREATE TABLE draft_reviews(day TEXT,fact TEXT,channel TEXT,rev INTEGER,decision TEXT,note TEXT,reviewed_at TEXT);
         CREATE TABLE browser_extension_jobs(id INTEGER PRIMARY KEY,day TEXT,task INTEGER,actor TEXT,rev INTEGER,
            purpose TEXT,engine TEXT,package TEXT,state TEXT,granted_at TEXT,deadline TEXT,claimed_at TEXT,
            intent_at TEXT,lease TEXT,receipt TEXT,due_at TEXT);
         CREATE TABLE browser_extension_regrants(id INTEGER PRIMARY KEY,job INTEGER,actor TEXT,granted_at TEXT,
            prior_deadline TEXT,deadline TEXT,prior_state TEXT,prior_receipt TEXT);
         CREATE TABLE browser_extension_preparation_events(id INTEGER PRIMARY KEY,job INTEGER,kind TEXT,
            claimed_at TEXT,at TEXT,body TEXT);
         CREATE TABLE short_schedule_authorizations(day TEXT,fact TEXT,rev INTEGER,digest TEXT,role_task INTEGER,
            target_at TEXT,actor TEXT,authorized_at TEXT,authorization TEXT,state TEXT,platform_evidence TEXT);
         CREATE TABLE manual_x_handoffs(day TEXT,fact TEXT,channel TEXT,rev INTEGER,digest TEXT,prepared_at TEXT,
            planned_at TEXT,post_id TEXT,url TEXT,reported_at TEXT,observed_at TEXT,published_at TEXT,
            readback_sha TEXT,receipt TEXT);
         CREATE TABLE plan_items(plan_item_id TEXT PRIMARY KEY,business_day TEXT,request_key TEXT,created_at TEXT,
            created_by TEXT,current_version INTEGER);
         CREATE TABLE plan_item_versions(plan_item_id TEXT,version INTEGER,event TEXT,snapshot TEXT,actor TEXT,
            reason TEXT,changed_at TEXT);
         CREATE TABLE plan_item_links(plan_item_id TEXT,plan_item_version INTEGER,business_day TEXT,fact TEXT,
            channel TEXT,revision INTEGER,linked_at TEXT);
         CREATE TABLE website_publications(id INTEGER PRIMARY KEY,source_kind TEXT,source_day TEXT,source_fact TEXT,
            source_channel TEXT,title TEXT,x_post_url TEXT,slug TEXT,zh_url TEXT,en_url TEXT,zh_published_at TEXT,
            en_published_at TEXT,verified_at TEXT,verification_mode TEXT,role_work_id INTEGER,actor TEXT,note TEXT,
            status TEXT,created_at TEXT,updated_at TEXT);",
    )
    .unwrap();
    c
}

fn seed_draft(c: &Connection, day: &str, fact: &str, channel: &str, rev: i64, approved: bool) {
    c.execute(
        "INSERT OR REPLACE INTO drafts VALUES (?1,?2,?3,'写手','{}')",
        rusqlite::params![day, fact, channel],
    )
    .unwrap();
    c.execute(
        "INSERT OR REPLACE INTO draft_versions VALUES (?1,?2,?3,?4,'标题','正文',?5)",
        rusqlite::params![day, fact, channel, rev, format!("{day}T03:00:00+00:00")],
    )
    .unwrap();
    c.execute(
        "INSERT OR REPLACE INTO draft_reviews VALUES (?1,?2,?3,?4,?5,'无硬错',?6)",
        rusqlite::params![
            day,
            fact,
            channel,
            rev,
            if approved { "approved" } else { "changes_requested" },
            format!("{day}T03:10:00+00:00")
        ],
    )
    .unwrap();
}

fn seed_publish(
    c: &Connection,
    day: &str,
    fact: &str,
    rev: i64,
    job_id: i64,
    job_state: &str,
    granted: &str,
    due: &str,
    deadline: &str,
    claimed: Option<&str>,
    intent: Option<&str>,
    receipt: Option<&str>,
    auth_state: &str,
    source_received: bool,
) {
    let publish_task = job_id + 1000;
    let source_task = publish_task + 500;
    let digest = format!("digest-{fact}-r{rev}");
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,?3,'publish',?4,'交付',?5,'CEO','CEO','采集','claimed',?6,NULL,NULL)",
        rusqlite::params![
            publish_task,
            day,
            format!("publish:{fact}:schedule"),
            format!("X 短帖发布 {fact}"),
            fact,
            format!("{day}T03:20:00+00:00")
        ],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,?3,'short',?4,'交付',?5,'写手','写手','CEO','received',?6,NULL,NULL)",
        rusqlite::params![
            source_task,
            day,
            format!("short:{fact}"),
            format!("X 短帖 {fact}"),
            fact,
            format!("{day}T03:10:00+00:00")
        ],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work_events VALUES (?1,'assign','CEO',?2)",
        rusqlite::params![publish_task, format!("{day}T03:20:00+00:00")],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work_packages VALUES (?1,1,?2,?3,'x',?4,'正文','稿',?5,'CEO',?6)",
        rusqlite::params![
            source_task,
            day,
            fact,
            rev,
            format!("{day}T03:15:00+00:00"),
            if source_received {
                Some(format!("{day}T03:18:00+00:00"))
            } else {
                None
            }
        ],
    )
    .unwrap();
    seed_draft(&c, day, fact, "x", rev, true);
    let package = json!({
        "fact": fact,
        "revision": rev,
        "source_task": source_task,
        "package": 1,
        "fingerprint": digest,
        "body": "正文",
    })
    .to_string();
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (?1,?2,?3,'CEO',?4,'publish','chrome',?5,?6,?7,?8,?9,?10,NULL,?11,?12)",
        rusqlite::params![
            job_id,
            day,
            publish_task,
            rev,
            package,
            job_state,
            granted,
            deadline,
            claimed,
            intent,
            receipt,
            due
        ],
    )
    .unwrap();
    c.execute(
        "INSERT INTO short_schedule_authorizations VALUES (?1,?2,?3,?4,?5,?6,'CEO',?7,'放行',?8,NULL)",
        rusqlite::params![
            day,
            fact,
            rev,
            digest,
            source_task,
            due,
            format!("{day}T03:19:00+00:00"),
            auth_state
        ],
    )
    .unwrap();
}

fn open_rows(c: &Connection) -> Vec<Value> {
    let mut stmt = c
        .prepare(
            "SELECT id,day,kind,title,assignee,recipient,state,fact
             FROM role_work WHERE kind IN ('publish','website_publish','website_sync') AND state IN ('assigned','claimed','delivered') ORDER BY day,id",
        )
        .unwrap();
    stmt.query_map([], |r| {
        Ok(json!({
            "id": r.get::<_, i64>(0)?,
            "day": r.get::<_, String>(1)?,
            "kind": r.get::<_, String>(2)?,
            "title": r.get::<_, String>(3)?,
            "assignee": r.get::<_, String>(4)?,
            "recipient": r.get::<_, String>(5)?,
            "state": r.get::<_, String>(6)?,
            "fact": r.get::<_, Option<String>>(7)?,
        }))
    })
    .unwrap()
    .map(|r| r.unwrap())
    .collect()
}

fn publication_at(c: &Connection, at: &str) -> Value {
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339(at)
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(c);
    attach_publication(c, &mut rows, obs, None).unwrap();
    rows.into_iter()
        .next()
        .expect("publish row")
        .get("publication")
        .cloned()
        .expect("publication")
}

fn bj(at: &str) -> DateTime<FixedOffset> {
    DateTime::parse_from_rfc3339(at)
        .unwrap()
        .with_timezone(&FixedOffset::east_opt(8 * 3600).unwrap())
}

#[test]
fn website_publish_tasks_use_publication_ledger() {
    let c = db();
    c.execute(
        "INSERT INTO role_work VALUES (910,'2026-12-20','website:web','website_publish','官网发布','发布','P-WEB-PUB','CEO','写手','CEO','assigned','2026-12-20T01:00:00Z',NULL,NULL)",
        [],
    ).unwrap();
    c.execute(
        "INSERT INTO website_publications(id,source_kind,source_day,source_fact,source_channel,title,slug,zh_url,en_url,role_work_id,status,created_at,updated_at)
         VALUES (1,'web_original','2026-12-20','P-WEB-PUB','web','官网稿',NULL,NULL,NULL,910,'pending_sync','2026-12-20T01:00:00Z','2026-12-20T01:00:00Z')",
        [],
    ).unwrap();
    let at = "2026-12-20T04:00:00+00:00";
    let first = publication_at(&c, at);
    assert_eq!(first["status"], "not_submitted");
    assert_eq!(first["group"], "actionable");
    assert_eq!(first["owner"], "写手");
    assert_eq!(first["website"]["status"], "pending_sync");
    assert!(first["detail"].as_str().unwrap().contains("待同步"));

    c.execute(
        "UPDATE website_publications SET slug='site-post',zh_url='https://ymtuan.live/blog/site-post',zh_published_at='2026-12-20T02:00:00Z',status='zh_published',updated_at='2026-12-20T02:00:00Z' WHERE id=1",
        [],
    ).unwrap();
    let zh = publication_at(&c, at);
    assert_eq!(zh["status"], "in_flight");
    assert_eq!(zh["permalink"], "https://ymtuan.live/blog/site-post");
    assert!(zh["detail"].as_str().unwrap().contains("英文"));

    c.execute(
        "UPDATE website_publications SET en_url='https://ymtuan.live/en/blog/site-post',en_published_at='2026-12-20T03:00:00Z',status='published',updated_at='2026-12-20T03:00:00Z' WHERE id=1",
        [],
    ).unwrap();
    let done = publication_at(&c, at);
    assert_eq!(done["status"], "confirmed");
    assert_eq!(done["group"], "no_action");
    assert_eq!(done["permalink"], "https://ymtuan.live/blog/site-post");
    assert_eq!(done["website"]["en_url"], "https://ymtuan.live/en/blog/site-post");
}

#[test]
fn job296_replays_real_timeline_without_future_leak() {
    // 2026-12-15 task 5439 / job 296 的真实时刻链：
    // due 11:40:00、领取 11:40:09.885、意图 11:40:24.578、
    // 平台发布 11:40:31、确认回执 11:41:42.398。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-15T03:41:42.398907700+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
        "account": "@ymtuanlive",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31.420994300+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09.885438600+00:00"),
        Some("2026-12-15T03:40:24.578899900+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );

    // 11:32 与 11:39：未到期。
    for at in ["2026-12-15T03:32:00+00:00", "2026-12-15T03:39:00+00:00"] {
        let view = publication_at(&c, at);
        assert_eq!(view["status"], json!("not_due"), "{at} 应为未到期");
        assert_eq!(view["group"], json!("waiting_external"), "{at} 应属等待外部");
        assert_eq!(view["group_label"], json!("等待外部"));
        assert!(view["permalink"].is_null(), "{at} 不得泄露原帖链接");
        assert!(view["times"]["claimed_at"].is_null(), "{at} 不得泄露领取时刻");
        assert!(view["times"]["intent_at"].is_null(), "{at} 不得泄露提交意图");
        assert!(view["times"]["published_at"].is_null(), "{at} 不得泄露发布时刻");
        assert!(view["times"]["confirmed_at"].is_null(), "{at} 不得泄露确认时刻");
        assert_eq!(view["times_beijing"]["due_at"], json!("2026-12-15T11:40:00+08:00"));
    }

    // 11:40:00 到点：到期但尚未领取，正常等待领取，不报警。
    let view = publication_at(&c, "2026-12-15T03:40:00+00:00");
    assert_eq!(view["status"], json!("waiting_claim"));
    assert_eq!(view["group"], json!("waiting_external"));
    assert!(view["times"]["claimed_at"].is_null());

    // 11:40:09 已领取、尚未产生提交意图：在途。
    let view = publication_at(&c, "2026-12-15T03:40:09.885438600+00:00");
    assert_eq!(view["status"], json!("in_flight"));
    assert_eq!(view["times"]["claimed_at"], json!("2026-12-15T03:40:09.885438600+00:00"));
    assert!(view["times"]["intent_at"].is_null());

    // 11:40:24 已有提交意图但未确认：待核对，严禁重发。
    let view = publication_at(&c, "2026-12-15T03:40:24.578899900+00:00");
    assert_eq!(view["status"], json!("intent_pending"));
    assert_eq!(view["group"], json!("needs_review"));
    assert_eq!(view["group_label"], json!("需核对"));
    assert!(view["permalink"].is_null());
    assert!(view["next_step"].as_str().unwrap().contains("不得重排重发"));

    // 11:40:31 平台已发布，但确认回执还没落（11:41:42）：仍是待核。
    let view = publication_at(&c, "2026-12-15T03:40:31.000Z");
    assert_eq!(view["status"], json!("intent_pending"));
    assert!(view["times"]["published_at"].is_null(), "发布时刻尚未随回执落账");

    // 11:41:42 确认回执落账：已确认发布，有原帖链接，不再建议发布。
    let view = publication_at(&c, "2026-12-15T03:41:42.398907700+00:00");
    assert_eq!(view["status"], json!("confirmed"));
    assert_eq!(view["group"], json!("no_action"));
    assert_eq!(view["group_label"], json!("无需动作"));
    assert_eq!(
        view["permalink"],
        json!("https://x.com/ymtuanlive/status/2132682188189782515")
    );
    assert_eq!(view["times"]["confirmed_at"], json!("2026-12-15T03:41:42.398907700+00:00"));
    assert_eq!(
        view["times_beijing"]["confirmed_at"],
        json!("2026-12-15T11:41:42.398907700+08:00")
    );
    assert_eq!(view["times_beijing"]["published_at"], json!("2026-12-15T11:40:31+08:00"));
    assert!(
        !view["next_step"].as_str().unwrap().contains("重发"),
        "已确认单不得再建议发布：{}",
        view["next_step"]
    );
    assert_eq!(view["work_order"]["state"], json!("claimed"), "原工单状态必须保留");
    assert_eq!(view["work_order"]["preserved_legacy_state"], json!(true));
    assert_eq!(view["execution_count"], json!(1));
}

#[test]
fn publish_order_without_source_package_is_not_a_handoff_todo() {
    // 没有任何可核对的来源交付包时，只能说缺证据，不能按 claimed 判欠交付。
    // 生产实测：291 张 publish 单只有 2 张真做过交付，claimed 是被派的常态。
    let c = db();
    c.execute(
        "INSERT INTO role_work VALUES (77,'2026-12-08','publish:X','publish','X 短帖发布 X','交付','X',
            'CEO','CEO','采集','claimed','2026-12-08T03:17:58+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    seed_draft(&c, "2026-12-08", "X", "x", 1, true);
    let view = publication_at(&c, "2026-12-15T03:00:00+00:00");
    assert_eq!(view["pending_handoff"], json!(false), "缺证据不算待办");
    assert_eq!(
        view["work_order"]["handoff"],
        json!("no_source_package"),
        "应如实说明没有可核对的来源交付包"
    );
    assert!(
        view["pending_handoff_owner"].is_null(),
        "证据不足不得指派交接负责人"
    );
    assert_eq!(view["group"], json!("needs_review"));
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("未核实前不推定已发"), "{next} 必须拒绝推定已发");
}

#[test]
fn confirmed_job_with_received_source_package_is_not_turned_into_a_ceo_todo() {
    // 4909 / 5439 的真实形态：发布单 claimed（发布单在生产里从不做交付，
    // claimed 是被派的常态），但它冻结包指向的来源交付包早已签收。
    // 判据必须落在来源包上，不能把已发布单普遍转成 CEO 待办。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-15T03:41:42.398907700+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09+00:00"),
        Some("2026-12-15T03:40:24+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    let view = publication_at(&c, "2026-12-15T03:41:42.398907700+00:00");
    assert_eq!(view["status"], json!("confirmed"));
    assert_eq!(view["group"], json!("no_action"), "来源包已签收，不该转成待办");
    assert_eq!(view["pending_handoff"], json!(false), "没有真实待交接");
    assert!(view["owner"].is_null(), "交接已完成，不该指派负责人");
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("不再建议发布"), "{next} 必须说明不再建议发布");
    assert!(!next.contains("待交接"), "{next} 不得凭空造出待交接");
    assert!(!next.contains("CEO"), "{next} 不得把已发布单派给 CEO");
    // 原工单字段保留不变。
    assert_eq!(view["work_order"]["state"], json!("claimed"));
    assert_eq!(view["work_order"]["preserved_legacy_state"], json!(true));
    // 来源包作为证据出现在详情里。
    let src = view["work_order"]["source_package"].as_object().expect("source package");
    assert_eq!(src["task_id"], json!(1796), "来源包指向真实来源任务");
    assert_eq!(src["revision"], json!(2));
    assert!(src["received_at"].is_string(), "已签收的来源包必须带签收时刻");
}

#[test]
fn confirmed_job_with_unreceived_source_package_keeps_only_the_handoff_todo() {
    // 真实「已交未收」形态：来源交付包已交但接收人还没签收。
    // 这时发布事实仍然成立，唯一剩余动作是交接，责任在来源单的接收人。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-03T09:40:00+00:00",
        "published_at": "2026-12-03T09:30:00.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2128000000000000001",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-03",
        "P-20261203-17",
        1,
        47,
        "confirmed",
        "2026-12-03T07:30:00+00:00",
        "2026-12-03T10:30:00+00:00",
        "2026-12-03T11:30:00+00:00",
        Some("2026-12-03T10:30:05+00:00"),
        Some("2026-12-03T10:30:20+00:00"),
        Some(&receipt),
        "confirmed",
        false,
    );
    let view = publication_at(&c, "2026-12-03T12:00:00+00:00");
    assert_eq!(
        view["conflicts"].as_array().map(|c| c.len()).unwrap_or(0),
        0,
        "先确认无冲突：{:?}",
        view["conflicts"]
    );
    assert_eq!(view["status"], json!("confirmed"), "发布事实成立");
    assert_eq!(view["pending_handoff"], json!(true), "来源包确实待签收");
    assert_eq!(view["group"], json!("actionable"), "交接未完成归可办理");
    assert_eq!(view["owner"], json!("CEO"), "责任在来源单接收人");
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("不再建议发布"), "{next} 必须说明发布已成立");
    assert!(next.contains("交接"), "{next} 必须点明只剩交接");
    assert!(next.contains("已交未收"), "{next} 必须说清缺什么");
    assert!(!next.contains("重发"), "{next} 不得建议重发");
    let src = view["work_order"]["source_package"].as_object().expect("source package");
    assert!(src["received_at"].is_null(), "未签收的来源包不得带签收时刻");
}

#[test]
fn stale_source_package_revision_does_not_create_handoff_todo() {
    // 来源单后来又交了新版（seq2 未签收），但发布单冻结包指向的仍是
    // 已签收的 seq1。旧版本状态漂移不构成这张发布单的待交接。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-03T07:40:00+00:00",
        "published_at": "2026-12-03T07:30:00.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2128000000000000002",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-03",
        "P-20261203-51",
        1,
        48,
        "confirmed",
        "2026-12-03T07:20:00+00:00",
        "2026-12-03T11:45:00+00:00",
        "2026-12-03T12:45:00+00:00",
        Some("2026-12-03T11:45:05+00:00"),
        Some("2026-12-03T11:45:20+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    // 来源单后来又交了一版未签收的包（seq2）。
    let source_task = 48 + 1000 + 500;
    c.execute(
        "INSERT INTO role_work_packages VALUES (?1,2,'2026-12-03','P-20261203-51','x',2,'正文','稿',
            '2026-12-03T10:20:04+00:00',NULL,NULL)",
        rusqlite::params![source_task],
    )
    .unwrap();
    let view = publication_at(&c, "2026-12-03T13:00:00+00:00");
    assert_eq!(view["status"], json!("confirmed"));
    assert_eq!(
        view["pending_handoff"],
        json!(false),
        "发布单冻结包指向的来源包已签收，来源单的后续版本不构成待交接"
    );
    assert_eq!(view["group"], json!("no_action"));
}

#[test]
fn summary_reports_due_unclaimed_window_overdue_and_missing_record() {
    // summary 必须在同一次读里区分：未到期、到期未领且在窗口内、超期未领、
    // 缺到期记录；且不与已确认发布、已提交待核、已收尾失败混算。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_at": "2026-12-15T03:41:42+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
    })
    .to_string();
    // 已确认发布（不计到期未领）。
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09+00:00"),
        Some("2026-12-15T03:40:24+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    // 已过截止仍未领取 → 超期未领。
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-17",
        2,
        297,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:45:00+00:00",
        "2026-12-15T03:55:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    // 到期未领但仍在窗口内。
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-18",
        2,
        298,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:50:00+00:00",
        "2026-12-15T05:00:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    // 未到期。
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-19",
        2,
        299,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T04:30:00+00:00",
        "2026-12-15T05:30:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T04:00:00+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let s = summary(&rows, obs);
    assert_eq!(s["due_unclaimed"]["total"], json!(2), "到期未领合计");
    assert_eq!(s["due_unclaimed"]["waiting_in_window"], json!(1), "窗口内等待领取");
    assert_eq!(s["due_unclaimed"]["overdue"], json!(1), "超期未领");
    assert_eq!(s["due_unclaimed"]["not_yet_due"], json!(1), "未到期不计入到期未领");
    assert_eq!(s["due_unclaimed"]["without_due_record"], json!(0));
    assert_eq!(
        s["publication_statuses"]["confirmed"],
        json!(1),
        "已确认发布单单独计数"
    );
    // 已确认发布不得混进到期未领。
    assert_eq!(s["schedule_readiness"]["due_unclaimed_now"], json!(1));
    assert_eq!(s["schedule_readiness"]["due_unclaimed_overdue"], json!(1));
}

#[test]
fn summary_does_not_count_claimed_expired_attempts_as_unclaimed() {
    // 真实混合样本（2026-12-15 快照）：
    //  - job 32/33/212/216/217/219：expired_after_claim，claimed_at 有值，
    //    是「已领取过、过窗未提交」，绝不能算未领。
    //  - job 2：expired_before_claim，claimed_at 为空，是历史未领过期。
    //  - 今天 queued 未到期的一批：正常未到期。
    // 结论：当前未领 = 0；未到期 = 2；历史已终结不与当前业务混算。
    let c = db();
    // 一张已领取后过窗的单（expired_after_claim）
    seed_publish(
        &c,
        "2026-12-12",
        "D-20261212-0010",
        2,
        212,
        "not_submitted",
        "2026-12-12T12:45:00+00:00",
        "2026-12-12T12:45:00+00:00",
        "2026-12-12T13:45:00+00:00",
        Some("2026-12-12T12:45:13+00:00"),
        None,
        Some(&json!({"reason":"expired_after_claim"}).to_string()),
        "authorized",
        true,
    );
    // 一张从未领取就过窗的单（expired_before_claim，历史已终结）
    seed_publish(
        &c,
        "2026-11-29",
        "C-20261129-1014",
        1,
        2,
        "not_submitted",
        "2026-11-29T21:18:00+00:00",
        "2026-11-29T21:18:00+00:00",
        "2026-11-29T22:18:00+00:00",
        None,
        None,
        Some(&json!({"reason":"expired_before_claim"}).to_string()),
        "authorized",
        true,
    );
    // 今天 queued 未到期的两张
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-20",
        2,
        300,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T05:20:00+00:00",
        "2026-12-15T06:20:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-21",
        2,
        301,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T05:45:00+00:00",
        "2026-12-15T06:45:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T03:41:42.398907700+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let s = summary(&rows, obs);
    // 已领取过的过期单不算未领。
    assert_eq!(
        s["due_unclaimed"]["total"],
        json!(0),
        "已领取过窗的单不是未领，当前未领应为 0：{}",
        serde_json::to_string(&s["due_unclaimed"]).unwrap()
    );
    assert_eq!(s["due_unclaimed"]["overdue"], json!(0));
    assert_eq!(s["due_unclaimed"]["waiting_in_window"], json!(0));
    // 未到期的两张单列。
    assert_eq!(s["due_unclaimed"]["not_yet_due"], json!(2));
    // 历史已终结的单在状态分布里单独可见，并单列，不混进当前计数。
    assert_eq!(s["publication_statuses"]["not_submitted"], json!(2));
    assert_eq!(
        s["due_unclaimed"]["historical_expired_unclaimed"],
        json!(1),
        "11 月那张从未领取就过期的历史单要单列"
    );
    assert_eq!(
        s["due_unclaimed"]["historical_expired_unclaimed_task_ids"]
            .as_array()
            .map(|v| v.len()),
        Some(1)
    );
}

#[test]
fn summary_reports_current_overdue_unclaimed_with_evidence() {
    // 真正的当前逾期未领：这次尝试没被领过、已过截止、没有后续版本接替。
    let c = db();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-99",
        2,
        398,
        "queued",
        "2026-12-15T03:00:00+00:00",
        "2026-12-15T03:10:00+00:00",
        "2026-12-15T03:30:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T03:41:42+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let s = summary(&rows, obs);
    assert_eq!(s["due_unclaimed"]["total"], json!(1), "当前逾期未领要报出来");
    assert_eq!(s["due_unclaimed"]["overdue"], json!(1));
    assert_eq!(s["due_unclaimed"]["waiting_in_window"], json!(0));
    assert_eq!(
        s["due_unclaimed"]["overdue_task_ids"].as_array().map(|v| v.len()),
        Some(1),
        "要能直接定位到具体工单号"
    );
}

#[test]
fn no_action_publications_have_no_pending_owner() {
    // 无需动作的单不该有「待处理人」：owner 留空，
    // 原工单经办人另列在 work_order.assignee / recipient。
    let c = db();
    // 已确认发布：来源包已签收，交接完成。
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-15T03:41:42+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09+00:00"),
        Some("2026-12-15T03:40:24+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    // 已取消且无后继的单。
    seed_publish(
        &c,
        "2026-12-09",
        "D-20261209-0003",
        1,
        123,
        "not_submitted",
        "2026-12-09T16:02:14+00:00",
        "2026-12-09T16:20:00+00:00",
        "2026-12-09T17:20:00+00:00",
        None,
        None,
        Some(&json!({"reason":"schedule_withdrawn"}).to_string()),
        "withdrawn",
        true,
    );
    let mut rows = open_rows(&c);
    attach_publication(
        &c,
        &mut rows,
        Observation::fixed(
            DateTime::parse_from_rfc3339("2026-12-15T03:41:42+00:00")
                .unwrap()
                .with_timezone(&Utc),
        ),
        None,
    )
    .unwrap();
    for row in &rows {
        let p = &row["publication"];
        assert_eq!(p["group"], json!("no_action"));
        assert!(
            p["owner"].is_null(),
            "无需动作的单不该有待处理人：{}",
            p["next_step"]
        );
        assert!(
            p["owner_role"].is_null(),
            "无需动作的单不该有待处理人角色：{}",
            p["next_step"]
        );
        // 原工单经办人仍可查，只是不作为待处理人。
        assert_eq!(p["work_order"]["assignee"], json!("CEO"));
        assert!(p["work_order"]["preserved_legacy_state"] == json!(true));
    }
}

#[test]
fn superseded_old_revision_does_not_hide_new_revision_overdue_unclaimed() {
    // 旧版被新版替代，不该把当前这次真实到期未领的超期一起排除：
    // 旧版 r2 未提交作废，新版 r3 到点未领且已过截止 —— r3 是当前逾期未领。
    let c = db();
    let day = "2026-12-15";
    let fact = "P-20261215-77";
    let publish_task = 4770;
    let source_task = 4771;
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,'publish:77','publish','X 短帖发布 77','交付',?3,'CEO','CEO','采集','claimed',?4,NULL,NULL)",
        rusqlite::params![publish_task, day, fact, format!("{day}T02:00:00+00:00")],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,'short:77','short','X 短帖 77','交付',?3,'写手','写手','CEO','received',?4,NULL,NULL)",
        rusqlite::params![source_task, day, fact, format!("{day}T01:00:00+00:00")],
    )
    .unwrap();
    for (seq, rev) in [(1i64, 2i64), (2, 3)] {
        c.execute(
            "INSERT INTO role_work_packages VALUES (?1,?2,?3,?4,'x',?5,'正文','稿',?6,'CEO',?7)",
            rusqlite::params![
                source_task,
                seq,
                day,
                fact,
                rev,
                format!("{day}T01:30:00+00:00"),
                format!("{day}T01:40:00+00:00")
            ],
        )
        .unwrap();
        seed_draft(&c, day, fact, "x", rev, true);
    }
    // 旧版 r2：未提交（被新版接替）。
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (477,?1,?2,'CEO',2,'publish','chrome',?3,'not_submitted',
            ?4,?5,NULL,NULL,NULL,?6,?7)",
        rusqlite::params![
            day,
            publish_task,
            json!({"fact":fact,"revision":2,"source_task":source_task,"package":1,"fingerprint":"d2"}).to_string(),
            format!("{day}T02:00:00+00:00"),
            format!("{day}T04:00:00+00:00"),
            // 撤销回执带收尾时刻（真实数据里 schedule_withdrawn 回执都带 at），
            // 才能证明旧版在观测时刻之前就已经收尾。
            json!({"reason":"schedule_withdrawn","at":format!("{day}T02:10:00+00:00")}).to_string(),
            format!("{day}T03:00:00+00:00")
        ],
    )
    .unwrap();
    // 新版 r3：到点未领、已过截止、仍未被结算（执行单仍是 queued 形态）。
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (478,?1,?2,'CEO',3,'publish','chrome',?3,'queued',
            ?4,?5,NULL,NULL,NULL,NULL,?6)",
        rusqlite::params![
            day,
            publish_task,
            json!({"fact":fact,"revision":3,"source_task":source_task,"package":2,"fingerprint":"d3"}).to_string(),
            format!("{day}T02:30:00+00:00"),
            format!("{day}T03:30:00+00:00"),
            format!("{day}T03:00:00+00:00")
        ],
    )
    .unwrap();
    // 两个版本各自的排期授权齐备，避免把校验失败误当业务冲突。
    for rev in [2i64, 3] {
        c.execute(
            "INSERT INTO short_schedule_authorizations VALUES (?1,?2,?3,?4,?5,?6,'CEO',?7,'放行',?8,NULL)",
            rusqlite::params![
                day,
                fact,
                rev,
                format!("d{rev}"),
                source_task,
                format!("{day}T03:00:00+00:00"),
                format!("{day}T02:00:00+00:00"),
                if rev == 2 { "withdrawn" } else { "extension_dispatch" }
            ],
        )
        .unwrap();
    }
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T03:41:42+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let p = rows[0]["publication"].clone();
    let attempts = p["attempts"].as_array().unwrap();
    let old = attempts
        .iter()
        .find(|a| a["revision"] == json!(2))
        .expect("rev2 attempt");
    assert_eq!(old["status"], json!("superseded"), "旧版仍标为已被替代");
    let s = summary(&rows, obs);
    assert_eq!(
        s["due_unclaimed"]["total"],
        json!(1),
        "旧版被替代不能把新版真实到期未领的超期一起排除：{}",
        serde_json::to_string(&s["due_unclaimed"]).unwrap()
    );
    assert_eq!(s["due_unclaimed"]["overdue"], json!(1));
    assert_eq!(s["due_unclaimed"]["historical_expired_unclaimed"], json!(0));
}

#[test]
fn non_expired_terminal_failure_is_not_counted_as_historical_expired_unclaimed() {
    // 因其他原因失败的终态单（撤销、销账等），即便过了截止也不是「未领过期」。
    let c = db();
    seed_publish(
        &c,
        "2026-11-29",
        "C-20261129-1015",
        1,
        3,
        "not_submitted",
        "2026-11-29T21:18:00+00:00",
        "2026-11-29T21:18:00+00:00",
        "2026-11-29T22:18:00+00:00",
        None,
        None,
        Some(&json!({"reason":"schedule_withdrawn"}).to_string()),
        "withdrawn",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T03:41:42+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let s = summary(&rows, obs);
    assert_eq!(
        s["due_unclaimed"]["historical_expired_unclaimed"],
        json!(0),
        "撤销类终态不是未领过期"
    );
    assert_eq!(s["due_unclaimed"]["total"], json!(0));
    // 撤销类终态归在 cancelled，不在 not_submitted。
    assert_eq!(s["publication_statuses"]["cancelled"], json!(1));
    assert!(s["publication_statuses"]["not_submitted"].is_null());
}

#[test]
fn terminal_state_without_visible_settlement_is_not_reported_before_due() {
    // 真实形态（任务 5443 / job 298）：执行行状态已是 not_submitted，
    // 但到期、截止与领取时刻都晚于观测时刻，回执里只有原因码、没有收尾时间戳。
    // 观测时刻这单还没到点、也还没被领取，「已过截止」是提前报出来的未来结果：
    // 不能判成明确未提交，也不能算进历史未领过期，只能算未到期。
    let c = db();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-18",
        2,
        298,
        "not_submitted",
        "2026-12-15T03:27:03+00:00",
        "2026-12-15T04:30:00+00:00",
        "2026-12-15T05:30:00+00:00",
        Some("2026-12-15T04:30:09+00:00"),
        None,
        Some(&json!({"reason":"expired_after_claim"}).to_string()),
        "extension_dispatch",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-15T03:41:42+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let p = &rows[0]["publication"];
    assert_eq!(
        p["status"],
        json!("not_due"),
        "观测时刻还没到点，不能提前报成明确未提交：{}",
        serde_json::to_string(&p["times_beijing"]).unwrap()
    );
    assert_eq!(p["group"], json!("waiting_external"));
    let s = summary(&rows, obs);
    assert_eq!(s["due_unclaimed"]["total"], json!(0));
    assert_eq!(s["due_unclaimed"]["overdue"], json!(0));
    assert_eq!(
        s["due_unclaimed"]["not_yet_due"],
        json!(1),
        "观测时刻未到点的单计入未到期：{}",
        serde_json::to_string(&s["due_unclaimed"]).unwrap()
    );
    assert_eq!(
        s["due_unclaimed"]["historical_expired_unclaimed"],
        json!(0),
        "尚未到点就不是历史未领过期"
    );
}

#[test]
fn confirmed_job_never_shows_waiting_publish() {
    // 4909 的真实形态：job 289 已 confirmed 且有 permalink，工单仍停 claimed。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-14T10:02:01.305713700+00:00",
        "published_at": "2026-12-14T10:00:51.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132415513964015821",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-14",
        "D-20261214-0039",
        2,
        289,
        "confirmed",
        "2026-12-14T03:10:14.253279100+00:00",
        "2026-12-14T10:00:00+00:00",
        "2026-12-14T11:00:00+00:00",
        Some("2026-12-14T10:00:28.699800100+00:00"),
        Some("2026-12-14T10:00:44.764732200+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    let view = publication_at(&c, "2026-12-14T12:00:00+00:00");
    assert_eq!(view["status"], json!("confirmed"));
    assert_eq!(view["actual_result"], json!("已确认发布"));
    assert_eq!(view["group"], json!("no_action"));
    assert!(
        !view["next_step"].as_str().unwrap().contains("重发"),
        "已发单不得建议再发"
    );
    assert_eq!(view["work_order"]["state"], json!("claimed"));
}

#[test]
fn newer_revision_supersedes_older_not_submitted_attempt() {
    // 4843 / 4874 的真实形态：rev2 未提交作废、rev3 确认发布。
    let c = db();
    let day = "2026-12-14";
    let fact = "P-20261214-04";
    let publish_task = 4843;
    let source_task = 4842;
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,'publish:P:schedule','publish','X 短帖发布 P','交付',?3,'CEO','CEO','采集','claimed',?4,NULL,NULL)",
        rusqlite::params![publish_task, day, fact, format!("{day}T00:00:00+00:00")],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work VALUES (?1,?2,'short:P','short','X 短帖 P','交付',?3,'写手','写手','CEO','received',?4,NULL,NULL)",
        rusqlite::params![source_task, day, fact, format!("{day}T00:00:00+00:00")],
    )
    .unwrap();
    for (seq, rev) in [(1i64, 2i64), (2, 3)] {
        c.execute(
            "INSERT INTO role_work_packages VALUES (?1,?2,?3,?4,'x',?5,'正文','稿',?6,'CEO',?7)",
            rusqlite::params![
                source_task,
                seq,
                day,
                fact,
                rev,
                format!("{day}T02:00:00+00:00"),
                format!("{day}T02:05:00+00:00")
            ],
        )
        .unwrap();
        seed_draft(&c, day, fact, "x", rev, true);
    }
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (266,?1,?2,'CEO',2,'publish','chrome',?3,'not_submitted',
            ?4,?5,NULL,NULL,NULL,?6,?7)",
        rusqlite::params![
            day,
            publish_task,
            json!({"fact":fact,"revision":2,"source_task":source_task,"package":1,"fingerprint":"digest-r2"}).to_string(),
            format!("{day}T02:00:00+00:00"),
            format!("{day}T04:30:00+00:00"),
            json!({"reason":"schedule_withdrawn"}).to_string(),
            format!("{day}T03:30:00+00:00")
        ],
    )
    .unwrap();
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (283,?1,?2,'CEO',3,'publish','chrome',?3,'confirmed',
            ?4,?5,?6,?7,NULL,?8,?9)",
        rusqlite::params![
            day,
            publish_task,
            json!({"fact":fact,"revision":3,"source_task":source_task,"package":2,"fingerprint":"digest-r3"}).to_string(),
            format!("{day}T02:06:34.256485400+00:00"),
            format!("{day}T04:30:00+00:00"),
            format!("{day}T03:30:15.099909400+00:00"),
            format!("{day}T03:30:27.553175+00:00"),
            json!({
                "state":"confirmed",
                "settled_by":"read_scan_verify",
                "settled_at":"2026-12-14T03:31:48.388069200+00:00",
                "published_at":"2026-12-14T03:30:32.000Z",
                "permalink":"https://x.com/ymtuanlive/status/2132317288229638148",
            })
            .to_string(),
            format!("{day}T03:30:00+00:00")
        ],
    )
    .unwrap();
    for rev in [2i64, 3] {
        c.execute(
            "INSERT INTO short_schedule_authorizations VALUES (?1,?2,?3,?4,?5,?6,'CEO',?7,'放行',?8,NULL)",
            rusqlite::params![
                day,
                fact,
                rev,
                format!("digest-r{rev}"),
                source_task,
                format!("{day}T03:30:00+00:00"),
                format!("{day}T02:00:00+00:00"),
                if rev == 2 { "withdrawn" } else { "confirmed" }
            ],
        )
        .unwrap();
    }
    let view = publication_at(&c, "2026-12-14T06:00:00+00:00");
    assert_eq!(view["status"], json!("confirmed"), "整单以最新 rev 为准");
    assert_eq!(view["group"], json!("no_action"));
    assert_eq!(view["execution_count"], json!(2), "两次尝试都要保留");
    let attempts = view["attempts"].as_array().unwrap();
    let old = attempts
        .iter()
        .find(|a| a["revision"] == json!(2))
        .expect("rev2 attempt");
    assert_eq!(old["status"], json!("superseded"), "旧失败只展示历史");
    assert_eq!(old["superseded_by_revision"], json!(3));
    assert_eq!(old["actual_result"], json!("已被新版替代"), "旧版要说明是替代关系");
    assert_eq!(view["permalink"], json!("https://x.com/ymtuanlive/status/2132317288229638148"));
}

#[test]
fn unknown_intent_requires_reconciliation_without_resend() {
    // 4910 的真实形态：state=unknown、intent 已写、回执 profile_post_not_verified。
    let c = db();
    let receipt = json!({"reason":"profile_post_not_verified","stage":"published_profile"}).to_string();
    seed_publish(
        &c,
        "2026-12-14",
        "D-20261214-0040",
        2,
        290,
        "unknown",
        "2026-12-14T03:10:16.516670+00:00",
        "2026-12-14T10:25:00+00:00",
        "2026-12-14T11:25:00+00:00",
        Some("2026-12-14T10:25:28.749061300+00:00"),
        Some("2026-12-14T10:25:45.006016800+00:00"),
        Some(&receipt),
        "extension_dispatch",
        true,
    );
    let view = publication_at(&c, "2026-12-14T12:00:00+00:00");
    assert_eq!(view["status"], json!("intent_pending"));
    assert_eq!(view["group"], json!("needs_review"));
    assert_eq!(view["actual_result"], json!("已有提交意图，结果待核实"));
    assert!(view["permalink"].is_null());
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("核对"), "{next} 必须要求核对");
    assert!(next.contains("不得重排重发"), "{next} 必须禁止重发");
    assert!(view["blocked_reason"].as_str().unwrap().contains("平台主页未核实"));
}

#[test]
fn queued_job_inside_window_is_waiting_external() {
    // 4915 在 12-14 22:17 的真实形态：queued、意图未写、due 22:30、deadline 23:30。
    let c = db();
    seed_publish(
        &c,
        "2026-12-14",
        "D-20261214-0034",
        2,
        295,
        "queued",
        "2026-12-14T03:10:26.822490800+00:00",
        "2026-12-14T14:30:00+00:00",
        "2026-12-14T15:30:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    let view = publication_at(&c, "2026-12-14T14:17:00+00:00");
    assert_eq!(view["status"], json!("not_due"));
    assert_eq!(view["group"], json!("waiting_external"));
    assert_eq!(view["owner"], json!("扩展自动"));
    assert!(view["next_step"].as_str().unwrap().contains("无需人工动作"));
    // 过了 due 还没领取：正常等待领取，不是异常。
    let view = publication_at(&c, "2026-12-14T14:30:30+00:00");
    assert_eq!(view["status"], json!("waiting_claim"));
    assert_eq!(view["group"], json!("waiting_external"));
    // 过了 deadline 还没领取：按既有 settle_expired 规则收成明确未提交。
    let view = publication_at(&c, "2026-12-14T15:31:00+00:00");
    assert_eq!(view["status"], json!("not_submitted"));
    assert_eq!(view["group"], json!("actionable"));
    assert_eq!(view["reason"], json!("expired_before_claim"));
    assert!(view["next_step"].as_str().unwrap().contains("不自动重投"));
}

#[test]
fn authorized_but_unqueued_is_actionable_not_silence() {
    // 2026-11-28 task 12 的真实形态：授权 authorized、目标已过、全库无 publish job。
    let c = db();
    c.execute(
        "INSERT INTO role_work VALUES (12,'2026-11-28','coo-kimi-short-rev2-prefill-20261128','publish','X 短帖发布 P-20261128-02',
            '交付','P-20261128-02','统筹','统筹','采集','claimed','2026-11-28T17:49:02+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work VALUES (10,'2026-11-28','short:P-20261128-02','short','X 短帖','交付','P-20261128-02',
            '写手','写手','统筹','received','2026-11-28T17:40:00+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work_packages VALUES (10,2,'2026-11-28','P-20261128-02','x',2,'正文','稿',
            '2026-11-28T15:08:28+00:00','统筹','2026-11-28T15:09:38+00:00')",
        [],
    )
    .unwrap();
    seed_draft(&c, "2026-11-28", "P-20261128-02", "x", 2, true);
    c.execute(
        "INSERT INTO short_schedule_authorizations VALUES ('2026-11-28','P-20261128-02',2,'digest-x',10,
            '2026-11-29T19:00:00+08:00','统筹','2026-11-29T10:45:16+00:00','放行','authorized',NULL)",
        [],
    )
    .unwrap();
    let view = publication_at(&c, "2026-12-15T03:00:00+00:00");
    assert_eq!(view["status"], json!("authorized_unqueued"));
    assert_eq!(view["group"], json!("actionable"));
    assert_eq!(view["group_label"], json!("可办理"));
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("不自动重投"), "{next} 必须禁止自动重投");
    assert!(next.contains("已放行"), "{next} 必须说明是已放行未入队");
}

#[test]
fn withdrawn_schedule_without_successor_is_cancelled_not_pending() {
    // 2026-12-09 task 2297 的真实形态：job 123 not_submitted（schedule_withdrawn）、
    // 授权 withdrawn、无更高版本、无后继 job。
    let c = db();
    seed_publish(
        &c,
        "2026-12-09",
        "D-20261209-0003",
        1,
        123,
        "not_submitted",
        "2026-12-09T16:02:14.751578900+00:00",
        "2026-12-09T16:20:00+00:00",
        "2026-12-09T17:20:00+00:00",
        None,
        None,
        Some(&json!({"reason":"schedule_withdrawn"}).to_string()),
        "withdrawn",
        true,
    );
    let view = publication_at(&c, "2026-12-15T03:00:00+00:00");
    assert_eq!(view["status"], json!("cancelled"));
    assert_eq!(view["group"], json!("no_action"));
    assert_eq!(view["actual_result"], json!("已取消"));
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("不自动重投"), "{next} 必须禁止自动重投");
}

#[test]
fn missing_execution_link_is_flagged_not_silently_published() {
    // 无执行关联：既无 job 也无授权，只能显示待核对，不能推定已发。
    let c = db();
    c.execute(
        "INSERT INTO role_work VALUES (77,'2026-12-08','publish:X','publish','X 短帖发布 X','交付','X',
            'CEO','CEO','采集','claimed','2026-12-08T03:17:58+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    seed_draft(&c, "2026-12-08", "X", "x", 1, true);
    let view = publication_at(&c, "2026-12-15T03:00:00+00:00");
    assert_eq!(view["status"], json!("not_scheduled"));
    assert_eq!(view["group"], json!("needs_review"));
    assert!(view["permalink"].is_null());
    assert_eq!(view["owner_role"], json!("原接收人"));
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("未核实前不推定已发"), "{next} 必须拒绝推定已发");
}

#[test]
fn evidence_never_carries_draft_or_receipt_body() {
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_by": "read_scan_verify",
        "settled_at": "2026-12-15T03:41:42.398907700+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
        "body": "这段正文绝不能出现在证据里",
        "mutation_evidence": {"secret": "也不该出现"},
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09+00:00"),
        Some("2026-12-15T03:40:24+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    let view = publication_at(&c, "2026-12-15T04:00:00+00:00");
    let dumped = serde_json::to_string(&view).unwrap();
    assert!(
        !dumped.contains("这段正文绝不能出现在证据里"),
        "回执正文不得进入推导输出"
    );
    assert!(!dumped.contains("也不该出现"), "回执内部证据不得进入推导输出");
}

#[test]
fn conflicting_evidence_is_reported_and_blocks_resend() {
    // 真正冲突的形态：执行单冻结包的审定指纹与排期授权对不上。
    // 来源包已交未收不算冲突（那是明确的交接待办）。
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_at": "2026-12-15T03:41:42+00:00",
        "published_at": "2026-12-15T03:40:31.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132682188189782515",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "confirmed",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        Some("2026-12-15T03:40:09+00:00"),
        Some("2026-12-15T03:40:24+00:00"),
        Some(&receipt),
        "confirmed",
        false,
    );
    // 改写授权指纹，制造与冻结包不一致的证据冲突。
    c.execute(
        "UPDATE short_schedule_authorizations SET digest='tampered-digest' WHERE fact='P-20261215-16'",
        [],
    )
    .unwrap();
    let view = publication_at(&c, "2026-12-15T04:00:00+00:00");
    assert_eq!(view["status"], json!("conflict"));
    assert_eq!(view["group"], json!("needs_review"));
    assert!(!view["conflicts"].as_array().unwrap().is_empty());
    assert!(view["next_step"].as_str().unwrap().contains("不得重排重发"));
}

#[test]
fn beijing_conversion_keeps_both_source_and_display_time() {
    let c = db();
    seed_publish(
        &c,
        "2026-12-15",
        "P-20261215-16",
        2,
        296,
        "queued",
        "2026-12-15T03:25:31+00:00",
        "2026-12-15T03:40:00+00:00",
        "2026-12-15T04:40:00+00:00",
        None,
        None,
        None,
        "extension_dispatch",
        true,
    );
    let view = publication_at(&c, "2026-12-15T03:30:00+00:00");
    assert_eq!(view["times"]["due_at"], json!("2026-12-15T03:40:00+00:00"));
    assert_eq!(view["times_beijing"]["due_at"], json!("2026-12-15T11:40:00+08:00"));
    assert_eq!(view["observed_at_beijing"], json!("2026-12-15T11:30:00+08:00"));
    // 北京时间与 UTC 必须指向同一时刻。
    assert_eq!(
        bj(view["times_beijing"]["due_at"].as_str().unwrap()),
        bj(view["times"]["due_at"].as_str().unwrap())
    );
}

#[test]
fn summary_counts_tasks_and_attempts_separately() {
    let c = db();
    let receipt = json!({
        "state": "confirmed",
        "settled_at": "2026-12-14T10:02:01+00:00",
        "published_at": "2026-12-14T10:00:51.000Z",
        "permalink": "https://x.com/ymtuanlive/status/2132415513964015821",
    })
    .to_string();
    seed_publish(
        &c,
        "2026-12-14",
        "D-20261214-0039",
        2,
        289,
        "confirmed",
        "2026-12-14T03:10:14+00:00",
        "2026-12-14T10:00:00+00:00",
        "2026-12-14T11:00:00+00:00",
        Some("2026-12-14T10:00:28+00:00"),
        Some("2026-12-14T10:00:44+00:00"),
        Some(&receipt),
        "confirmed",
        true,
    );
    let obs = Observation::fixed(
        DateTime::parse_from_rfc3339("2026-12-14T12:00:00+00:00")
            .unwrap()
            .with_timezone(&Utc),
    );
    let mut rows = open_rows(&c);
    attach_publication(&c, &mut rows, obs, None).unwrap();
    let s = summary(&rows, obs);
    assert_eq!(s["publish_tasks"], json!(1));
    assert_eq!(s["publish_execution_attempts"], json!(1));
    assert_eq!(s["publication_groups"]["no_action"], json!(1));
    assert_eq!(s["publication_groups"]["actionable"], json!(0));
}

#[test]
fn missing_due_record_never_becomes_timeout_alarm() {
    // 无到期记录：只显示缺记录待核，不按上次领取时间报警。
    let c = db();
    c.execute(
        "INSERT INTO role_work VALUES (91,'2026-12-10','publish:Z','publish','X 短帖发布 Z','交付','Z',
            'CEO','CEO','采集','claimed','2026-12-10T03:00:00+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work VALUES (92,'2026-12-10','short:Z','short','X 短帖 Z','交付','Z',
            '写手','写手','CEO','received','2026-12-10T02:00:00+00:00',NULL,NULL)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO role_work_packages VALUES (92,1,'2026-12-10','Z','x',1,'正文','稿',
            '2026-12-10T01:00:00+00:00','CEO','2026-12-10T01:30:00+00:00')",
        [],
    )
    .unwrap();
    seed_draft(&c, "2026-12-10", "Z", "x", 1, true);
    c.execute(
        "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,
            claimed_at,intent_at,lease,receipt,due_at) VALUES (93,'2026-12-10',91,'CEO',1,'publish','chrome',?1,'queued',
            '2026-12-10T02:00:00+00:00','2026-12-10T04:00:00+00:00',NULL,NULL,NULL,NULL,NULL)",
        rusqlite::params![json!({"fact":"Z","revision":1,"source_task":92,"package":1,"fingerprint":"f"}).to_string()],
    )
    .unwrap();
    // 授权在案但队列行没有 due 记录：只有到期字段缺失这一项异常。
    c.execute(
        "INSERT INTO short_schedule_authorizations VALUES ('2026-12-10','Z',1,'f',92,
            '2026-12-10T03:00:00+00:00','CEO','2026-12-10T01:00:00+00:00','放行','extension_dispatch',NULL)",
        [],
    )
    .unwrap();
    // 窗口内：缺到期记录，只显示缺记录待核，不按领取时间臆造超时。
    let view = publication_at(&c, "2026-12-10T03:00:00+00:00");
    assert_eq!(view["status"], json!("no_due"));
    assert_eq!(view["group"], json!("needs_review"));
    let next = view["next_step"].as_str().unwrap();
    assert!(next.contains("不得按上次领取时间判超时"), "{next} 必须拒绝按领取时间报警");
    // 过窗后：按既有 settle_expired 规则（只看 deadline、无提交意图）收成明确未提交，
    // 不引入任何臆造阈值。
    let view = publication_at(&c, "2026-12-15T03:00:00+00:00");
    assert_eq!(view["status"], json!("not_submitted"));
    assert_eq!(view["reason"], json!("expired_before_claim"));
    assert_eq!(view["group"], json!("actionable"));
    assert!(view["next_step"].as_str().unwrap().contains("不自动重投"));
}
