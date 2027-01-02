use rusqlite::{params, Connection};
use serde_json::Value;

// publish 单的统一收口口径：只有发布链已经拿到公开链接的终态确认才调用。
// 重复触发只命中 state='claimed' 守卫；role_work_events 的 (task_id,action)
// 主键再兜住重复事件，不会让存量补扫制造第二份 receive。
pub(crate) fn close_role_work(
    c: &Connection,
    task: i64,
    artifact: &str,
    at: &str,
) -> rusqlite::Result<bool> {
    let artifact = artifact.trim();
    if artifact.is_empty() {
        return Ok(false);
    }
    let changed = c.execute(
        "UPDATE role_work SET state='received',result='已发布',artifact=?2
         WHERE id=?1 AND kind='publish' AND state='claimed'",
        params![task, artifact],
    )?;
    if changed == 1 {
        c.execute(
            "INSERT OR IGNORE INTO role_work_events(task_id,action,actor,at)
             VALUES(?1,'receive','workbench',?2)",
            params![task, at],
        )?;
    }
    Ok(changed == 1)
}

fn delivery_complete_false(data: &Value) -> bool {
    match data.pointer("/delivery/complete") {
        Some(Value::Bool(complete)) => !complete,
        Some(Value::Number(complete)) => complete.as_i64() == Some(0),
        _ => false,
    }
}

pub(crate) fn article_closeout_url(state: &str, post: Option<&str>, data: &Value) -> Option<String> {
    if state != "published" || delivery_complete_false(data) {
        return None;
    }
    let post = post.map(str::trim).filter(|post| !post.is_empty())?;
    crate::website_blog::canonical_x_status_url(
        Some(post),
        data.get("url").and_then(Value::as_str),
    )
}

pub(crate) fn canonical_status_url(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("https://x.com/ymtuanlive/status/")?;
    let id = rest.split(['/', '?', '#']).next()?;
    (id.len() >= 6 && id.len() <= 25 && id.bytes().all(|b| b.is_ascii_digit()))
        .then(|| format!("https://x.com/ymtuanlive/status/{id}"))
}

// publish 单可凭短帖证据收口的前提（SQL 片段，别名 w 指向 role_work）：
// 该单未关联未终局的 x_article/x_thread 渠道。x_article 终局口径与长文补扫
// 一致——published、post 在、delivery 非 incomplete；其余状态（含 missed/
// blocked 等待重投/对账态）都说明长文 publish 工作未完，短帖证据不得越界
// 把它写成「已发布」。x_thread 以当前放行下至少一段已提交且全部已提交分段
// 都有 permalink 为终局；尚未提交或存在未确认分段均为未终局。
const LONG_FORM_UNFINISHED_EXCLUSION: &str = "
   AND NOT EXISTS(SELECT 1 FROM x_local_dispatch d
     WHERE d.task=w.id AND d.channel IN ('x_article','x_thread')
       AND NOT (d.state='published' AND d.post IS NOT NULL AND d.post<>''
         AND COALESCE(CASE WHEN json_valid(d.outcome)
              THEN json_extract(d.outcome,'$.delivery.complete') END,1)<>0))
   AND NOT EXISTS(SELECT 1 FROM x_thread_releases r
     WHERE r.task=w.id AND r.superseded_at IS NULL
       AND (NOT EXISTS(SELECT 1 FROM x_thread_segments s WHERE s.release_id=r.id)
         OR EXISTS(SELECT 1 FROM x_thread_segments s WHERE s.release_id=r.id AND s.permalink IS NULL)))";

fn closeable_short_publish_tasks(
    c: &Connection,
    day: &str,
    fact: &str,
) -> rusqlite::Result<Vec<i64>> {
    let sql = format!(
        "SELECT w.id FROM role_work w
         WHERE w.day=?1 AND w.fact=?2 AND w.kind='publish' AND w.state='claimed'
         {LONG_FORM_UNFINISHED_EXCLUSION}
         ORDER BY w.id"
    );
    let mut q = c.prepare(&sql)?;
    let rows = q
        .query_map(params![day, fact], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// 人工授权/证据回填把 short_schedule_authorizations 置 confirmed 时的实时收口：
// platform_evidence 必须是有效 canonical X 永久链接才收口——排期证据的自由
// 文本（如「排期列表已显示本帖」）不是公开发帖证明，绝不误收口。同一
// (day, fact) 下所有未关联未终局长文/串帖渠道的 claimed publish 单一并闭环；
// 老 rev 链遗留的 publish 单（实盘 task=13039 形状）靠这个 (day, fact) 口径覆盖。
pub(crate) fn close_confirmed_short_authorization(
    c: &Connection,
    day: &str,
    fact: &str,
    platform_evidence: &str,
    at: &str,
) -> rusqlite::Result<usize> {
    let Some(url) = canonical_status_url(platform_evidence) else {
        return Ok(0);
    };
    let mut closed = 0;
    for task in closeable_short_publish_tasks(c, day, fact)? {
        if close_role_work(c, task, &url, at)? {
            closed += 1;
        }
    }
    Ok(closed)
}

// 授权段补扫候选：state='confirmed'、证据形为永久链接前缀、同 (day, fact)
// 存在未关联未终局长文/串帖渠道的 claimed publish 单。SQL 只做廉价预筛，
// 证据是否有效 canonical 永久链接由 Rust 逐行判定——写侧不校验自由文本，
// 若把前缀当充分条件，一条畸形证据就会让 tick 每秒空进写事务。
fn authorization_backlog_candidates(
    c: &Connection,
    limit: i64,
) -> rusqlite::Result<Vec<(String, String, String)>> {
    let sql = format!(
        "SELECT a.day,a.fact,a.platform_evidence FROM short_schedule_authorizations a
         WHERE a.state='confirmed'
           AND a.platform_evidence LIKE 'https://x.com/ymtuanlive/status/%'
           AND EXISTS(SELECT 1 FROM role_work w
             WHERE w.day=a.day AND w.fact=a.fact AND w.kind='publish' AND w.state='claimed'
             {LONG_FORM_UNFINISHED_EXCLUSION})
         ORDER BY a.day,a.fact,a.rev LIMIT ?1"
    );
    let mut q = c.prepare(&sql)?;
    let rows = q
        .query_map([limit], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn confirmed_authorization_backlog_exists(c: &Connection) -> rusqlite::Result<bool> {
    // 无候选时是一个廉价的空查询（健康期全部轮次）；有候选才逐行 canonical 化。
    if authorization_backlog_candidates(c, 1)?.is_empty() {
        return Ok(false);
    }
    let canonically_closeable = authorization_backlog_candidates(c, 200)?
        .iter()
        .any(|(_, _, evidence)| canonical_status_url(evidence).is_some());
    Ok(canonically_closeable)
}

pub(crate) fn short_closeout_url(receipt: &Value) -> Option<String> {
    receipt
        .get("permalink")
        .and_then(Value::as_str)
        .and_then(canonical_status_url)
}

pub(crate) fn close_confirmed_short_job(
    c: &Connection,
    task: i64,
    receipt: &Value,
    at: &str,
) -> rusqlite::Result<bool> {
    let Some(url) = short_closeout_url(receipt) else {
        return Ok(false);
    };
    close_role_work(c, task, &url, at)
}

pub(crate) fn confirmed_short_backlog_needed(c: &Connection) -> rusqlite::Result<bool> {
    let extension_backlog: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_extension_jobs j
         JOIN role_work w ON w.id=j.task
         WHERE j.purpose='publish' AND j.state='confirmed'
           AND w.kind='publish' AND w.state='claimed' AND j.receipt IS NOT NULL)",
        [],
        |r| r.get(0),
    )?;
    if extension_backlog {
        return Ok(true);
    }
    confirmed_authorization_backlog_exists(c)
}

pub(crate) fn close_confirmed_short_backlog(
    c: &Connection,
    at: &str,
    limit: i64,
) -> rusqlite::Result<usize> {
    let rows = {
        let mut q = c.prepare(
            "SELECT j.task,j.receipt FROM browser_extension_jobs j
             JOIN role_work w ON w.id=j.task
             WHERE j.purpose='publish' AND j.state='confirmed'
               AND w.kind='publish' AND w.state='claimed' AND j.receipt IS NOT NULL
             ORDER BY j.id LIMIT ?1",
        )?;
        let rows = q.query_map([limit], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut closed = 0;
    for (task, raw) in rows {
        let Ok(receipt) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if close_confirmed_short_job(c, task, &receipt, at)? {
            closed += 1;
        }
    }
    closed += close_confirmed_short_authorization_backlog(c, at, limit)?;
    Ok(closed)
}

// 存量补扫的人工授权段：short_schedule_authorizations 已 confirmed 且
// platform_evidence 形为 canonical X 永久链接、同 (day, fact) 仍有可收口
// claimed publish 单的记录。逐条复用实时收口的同一函数——证据 canonical 化、
// 未终局长文/串帖边界与幂等口径完全共享，不存在两份漂移的判定。
fn close_confirmed_short_authorization_backlog(
    c: &Connection,
    at: &str,
    limit: i64,
) -> rusqlite::Result<usize> {
    let mut closed = 0;
    for (day, fact, evidence) in authorization_backlog_candidates(c, limit)? {
        closed += close_confirmed_short_authorization(c, &day, &fact, &evidence, at)?;
    }
    Ok(closed)
}

pub(crate) fn article_backlog_needed(c: &Connection) -> rusqlite::Result<bool> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_local_dispatch d
         JOIN role_work w ON w.id=d.task
         WHERE d.channel='x_article' AND d.state='published'
           AND d.post IS NOT NULL AND d.post<>''
           AND COALESCE(CASE WHEN json_valid(d.outcome)
                THEN json_extract(d.outcome,'$.delivery.complete') END,1)<>0
           AND w.kind='publish' AND w.state='claimed')",
        [],
        |r| r.get(0),
    )
}

pub(crate) fn close_published_article_backlog(
    c: &Connection,
    at: &str,
    limit: i64,
) -> rusqlite::Result<usize> {
    let rows = {
        let mut q = c.prepare(
            "SELECT d.task,d.post,d.outcome FROM x_local_dispatch d
             JOIN role_work w ON w.id=d.task
             WHERE d.channel='x_article' AND d.state='published'
               AND d.post IS NOT NULL AND d.post<>''
               AND COALESCE(CASE WHEN json_valid(d.outcome)
                    THEN json_extract(d.outcome,'$.delivery.complete') END,1)<>0
               AND w.kind='publish' AND w.state='claimed'
             ORDER BY d.task LIMIT ?1",
        )?;
        let rows = q.query_map([limit], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut closed = 0;
    for (task, post, outcome) in rows {
        let data = outcome
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .filter(|value| value.is_object())
            .unwrap_or_else(|| serde_json::json!({}));
        if let Some(url) = article_closeout_url("published", post.as_deref(), &data) {
            if close_role_work(c, task, &url, at)? {
                closed += 1;
            }
        }
    }
    Ok(closed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE role_work(
               id INTEGER PRIMARY KEY,day TEXT,fact TEXT,kind TEXT,state TEXT,result TEXT,artifact TEXT
             );
             CREATE TABLE role_work_events(
               task_id INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,
               PRIMARY KEY(task_id,action)
             );
             CREATE TABLE browser_extension_jobs(
               id INTEGER PRIMARY KEY,task INTEGER,purpose TEXT,state TEXT,receipt TEXT
             );
             CREATE TABLE x_local_dispatch(
               task INTEGER PRIMARY KEY,channel TEXT,state TEXT,post TEXT,outcome TEXT
             );
             CREATE TABLE short_schedule_authorizations(
               day TEXT NOT NULL,fact TEXT NOT NULL,rev INTEGER NOT NULL,digest TEXT NOT NULL,
               role_task INTEGER NOT NULL,target_at TEXT NOT NULL,actor TEXT NOT NULL,
               authorized_at TEXT NOT NULL,authorization TEXT NOT NULL,
               state TEXT NOT NULL,platform_evidence TEXT,
               PRIMARY KEY(day,fact,rev)
             );
             CREATE TABLE x_thread_releases(
               id INTEGER PRIMARY KEY,day TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL,
               rev INTEGER NOT NULL,task INTEGER NOT NULL,source_task INTEGER NOT NULL,source_seq INTEGER NOT NULL,
               publisher TEXT NOT NULL,released_by TEXT NOT NULL,approved_sha TEXT NOT NULL,note TEXT NOT NULL,
               opened TEXT NOT NULL,closes TEXT NOT NULL,released_at TEXT NOT NULL,superseded_at TEXT
             );
             CREATE TABLE x_thread_segments(
               release_id INTEGER NOT NULL,segment INTEGER NOT NULL,attempt TEXT NOT NULL,
               body_sha TEXT NOT NULL,parent_url TEXT,media TEXT NOT NULL,intent_at TEXT NOT NULL,
               permalink TEXT,published_at TEXT,observed_at TEXT,receipt TEXT,
               PRIMARY KEY(release_id,segment)
             );",
        )
        .unwrap();
        c
    }

    fn insert_role(c: &Connection, task: i64, state: &str) {
        c.execute(
            "INSERT INTO role_work(id,kind,state) VALUES(?1,'publish',?2)",
            params![task, state],
        )
        .unwrap();
    }

    fn role(c: &Connection, task: i64) -> (String, String, String) {
        c.query_row(
            "SELECT state,COALESCE(result,''),COALESCE(artifact,'') FROM role_work WHERE id=?1",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    fn receive_events(c: &Connection, task: i64) -> i64 {
        c.query_row(
            "SELECT COUNT(*) FROM role_work_events WHERE task_id=?1 AND action='receive' AND actor='workbench'",
            [task],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn short_confirmed_backlog_closes_once_with_canonical_permalink() {
        let c = db();
        insert_role(&c, 77, "claimed");
        let receipt = json!({
            "permalink": "https://x.com/ymtuanlive/status/1999999999999999999?s=20",
            "state": "confirmed"
        });
        c.execute(
            "INSERT INTO browser_extension_jobs(id,task,purpose,state,receipt) VALUES(1,77,'publish','confirmed',?1)",
            [receipt.to_string()],
        )
        .unwrap();

        assert!(confirmed_short_backlog_needed(&c).unwrap());
        assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:00:00Z", 100).unwrap(), 1);
        assert_eq!(
            role(&c, 77),
            (
                "received".to_owned(),
                "已发布".to_owned(),
                "https://x.com/ymtuanlive/status/1999999999999999999".to_owned()
            )
        );
        assert_eq!(receive_events(&c, 77), 1);

        assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:01:00Z", 100).unwrap(), 0);
        assert_eq!(receive_events(&c, 77), 1);
        assert!(!confirmed_short_backlog_needed(&c).unwrap());
    }

    #[test]
    fn article_published_backlog_closes_once_and_incomplete_delivery_stays_open() {
        let c = db();
        insert_role(&c, 88, "claimed");
        insert_role(&c, 89, "claimed");
        let complete = json!({
            "url": "https://x.com/ymtuanlive/status/2004567890123456789",
            "delivery": {"article": "published", "complete": true}
        });
        let incomplete = json!({
            "url": "https://x.com/ymtuanlive/status/2004567890123456790",
            "delivery": {"article": "published", "complete": false, "incident": "quote_hook_missing"}
        });
        c.execute(
            "INSERT INTO x_local_dispatch(task,channel,state,post,outcome) VALUES(88,'x_article','published','2004567890123456789',?1)",
            [complete.to_string()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch(task,channel,state,post,outcome) VALUES(89,'x_article','published','2004567890123456790',?1)",
            [incomplete.to_string()],
        )
        .unwrap();

        assert_eq!(close_published_article_backlog(&c, "2027-01-02T10:00:00Z", 100).unwrap(), 1);
        assert_eq!(
            role(&c, 88),
            (
                "received".to_owned(),
                "已发布".to_owned(),
                "https://x.com/ymtuanlive/status/2004567890123456789".to_owned()
            )
        );
        assert_eq!(receive_events(&c, 88), 1);
        assert_eq!(role(&c, 89).0, "claimed");
        assert_eq!(receive_events(&c, 89), 0);
        assert!(!article_backlog_needed(&c).unwrap(), "delivery.complete=false 的存量不得让每轮补扫空转");

        assert_eq!(close_published_article_backlog(&c, "2027-01-02T10:01:00Z", 100).unwrap(), 0);
        assert_eq!(receive_events(&c, 88), 1);
    }

    #[test]
    fn article_closeout_url_honours_terminal_boundary() {
        let data = json!({"url":"https://x.com/ymtuanlive/status/2004567890123456789","delivery":{"complete":true}});
        for state in ["awaiting_quote_closure", "quote_redelivering", "awaiting_reconciliation"] {
            assert_eq!(article_closeout_url(state, Some("2004567890123456789"), &data), None);
        }
        assert_eq!(
            article_closeout_url("published", Some("2004567890123456789"), &data).as_deref(),
            Some("https://x.com/ymtuanlive/status/2004567890123456789")
        );
        let incomplete = json!({"url":"https://x.com/ymtuanlive/status/2004567890123456789","delivery":{"complete":false}});
        assert_eq!(article_closeout_url("published", Some("2004567890123456789"), &incomplete), None);
    }

    const DAY: &str = "2026-12-30";
    const FACT: &str = "D-20261230-0035";
    const PERMALINK: &str = "https://x.com/ymtuanlive/status/2138292599165448387";

    fn insert_fact_role(c: &Connection, task: i64, state: &str) {
        c.execute(
            "INSERT INTO role_work(id,day,fact,kind,state) VALUES(?1,?2,?3,'publish',?4)",
            params![task, DAY, FACT, state],
        )
        .unwrap();
    }

    fn insert_authorization(c: &Connection, state: &str, evidence: Option<&str>) {
        c.execute(
            "INSERT INTO short_schedule_authorizations
               (day,fact,rev,digest,role_task,target_at,actor,authorized_at,authorization,state,platform_evidence)
             VALUES(?1,?2,4,'fp',13178,'2026-12-30T23:10:00+08:00','CEO','2026-12-30T01:00:00Z','排期证据',?3,?4)",
            params![DAY, FACT, state, evidence],
        )
        .unwrap();
    }

    // 人工确认写 platform_evidence 的即时收口（manual_x Action::Schedule 在
    // 同一事务里调用的正是这个函数）：同 (day, fact) 多条 claimed publish 单
    // ——含老 rev 链遗留单（实盘 task=13039 形状）——一并闭环，已 received
    // 的不重写；证据带查询串时落 canonical 形。
    #[test]
    fn manual_authorization_confirm_closes_fact_publish_tasks_immediately() {
        let c = db();
        insert_fact_role(&c, 13039, "claimed");
        insert_fact_role(&c, 13179, "received");
        insert_fact_role(&c, 13180, "claimed");
        let closed = close_confirmed_short_authorization(
            &c,
            DAY,
            FACT,
            &format!("{PERMALINK}?s=20"),
            "2027-01-02T10:00:00Z",
        )
        .unwrap();
        assert_eq!(closed, 2);
        for task in [13039, 13180] {
            assert_eq!(
                role(&c, task),
                (
                    "received".to_owned(),
                    "已发布".to_owned(),
                    PERMALINK.to_owned()
                )
            );
            assert_eq!(receive_events(&c, task), 1);
        }
        assert_eq!(role(&c, 13179).0, "received");
        assert_eq!(receive_events(&c, 13179), 0);

        // 幂等：重复触发不再增 receive 事件，也不重写 artifact。
        let again = close_confirmed_short_authorization(&c, DAY, FACT, PERMALINK, "2027-01-02T10:01:00Z").unwrap();
        assert_eq!(again, 0);
        assert_eq!(receive_events(&c, 13039), 1);
        assert_eq!(receive_events(&c, 13180), 1);
    }

    // 非有效 canonical X 永久链接的证据绝不误收口：自由文本排期证据、
    // 非数字帖号、他账号链接、空串都返回 0。
    #[test]
    fn manual_authorization_confirm_rejects_invalid_evidence() {
        for evidence in [
            "排期列表已显示本帖",
            "https://x.com/ymtuanlive/status/abc",
            "https://x.com/ymtuanlive/status/123",
            "https://x.com/someoneelse/status/2138292599165448387",
            "https://x.com/ymtuanlive/status/",
            "",
        ] {
            let c = db();
            insert_fact_role(&c, 13039, "claimed");
            let closed = close_confirmed_short_authorization(&c, DAY, FACT, evidence, "2027-01-02T10:00:00Z").unwrap();
            assert_eq!(closed, 0, "证据 {evidence:?} 不得收口");
            assert_eq!(role(&c, 13039).0, "claimed");
            assert_eq!(receive_events(&c, 13039), 0);
        }
    }

    // 存量 confirmed backlog 补扫：授权行 confirmed + 有效永久链接 + 同
    // (day, fact) 有 claimed publish 单时，补扫闭环且幂等；backlog_needed
    // 在闭环后归零，每轮 tick 不空转。
    #[test]
    fn authorization_confirmed_backlog_closes_once_with_canonical_permalink() {
        let c = db();
        insert_fact_role(&c, 13039, "claimed");
        insert_authorization(&c, "confirmed", Some(PERMALINK));

        assert!(confirmed_short_backlog_needed(&c).unwrap());
        assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:00:00Z", 100).unwrap(), 1);
        assert_eq!(
            role(&c, 13039),
            (
                "received".to_owned(),
                "已发布".to_owned(),
                PERMALINK.to_owned()
            )
        );
        assert_eq!(receive_events(&c, 13039), 1);

        assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:01:00Z", 100).unwrap(), 0);
        assert_eq!(receive_events(&c, 13039), 1);
        assert!(!confirmed_short_backlog_needed(&c).unwrap());
    }

    // 非 confirmed 状态或空/非法 platform_evidence 的授权行既不触发收口，
    // 也不得让 backlog_needed 空转。
    #[test]
    fn authorization_backlog_ignores_unconfirmed_or_invalid_evidence() {
        for (state, evidence, label) in [
            ("authorized", Some(PERMALINK), "authorized 态"),
            ("extension_dispatch", Some(PERMALINK), "extension_dispatch 态"),
            ("outcome_unknown", Some(PERMALINK), "outcome_unknown 态"),
            ("submitting", Some(PERMALINK), "submitting 态"),
            ("withdrawn", Some(PERMALINK), "withdrawn 态"),
            ("confirmed", None, "confirmed 但无证据"),
            ("confirmed", Some("排期列表已显示本帖"), "自由文本证据"),
            ("confirmed", Some("https://x.com/ymtuanlive/status/abc"), "非数字帖号"),
            ("confirmed", Some("https://x.com/other/status/2138292599165448387"), "他账号链接"),
        ] {
            let c = db();
            insert_fact_role(&c, 13039, "claimed");
            insert_authorization(&c, state, evidence);
            assert!(!confirmed_short_backlog_needed(&c).unwrap(), "{label} 不得触发补扫空转");
            assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:00:00Z", 100).unwrap(), 0, "{label}");
            assert_eq!(role(&c, 13039).0, "claimed", "{label}");
            assert_eq!(receive_events(&c, 13039), 0, "{label}");
        }
    }

    // 未终局 x_article/x_thread 渠道边界：publish 单关联的长文派单未终局
    // （awaiting_reconciliation、published 但 delivery incomplete、in-flight）
    // 或串帖放行存在未确认/未提交分段时，短帖证据不得误收口；长文终局
    // （published + 交付完整）或串帖全部已提交分段都有 permalink 时才放行。
    #[test]
    fn authorization_closeout_respects_unfinished_long_form_boundary() {
        let c = db();
        // 每个用例一张独立 publish 单，同一 (day, fact) 共享一条 confirmed 授权。
        insert_fact_role(&c, 201, "claimed"); // awaiting_reconciliation → 不收
        insert_fact_role(&c, 202, "claimed"); // published 但 delivery incomplete → 不收
        insert_fact_role(&c, 203, "claimed"); // published + 交付完整 → 收
        insert_fact_role(&c, 204, "claimed"); // 串帖分段未确认 → 不收
        insert_fact_role(&c, 205, "claimed"); // 串帖分段全部确认 → 收
        insert_fact_role(&c, 206, "claimed"); // 串帖尚未提交分段 → 不收
        insert_fact_role(&c, 207, "claimed"); // 无长文/串帖关联 → 收
        insert_authorization(&c, "confirmed", Some(PERMALINK));

        let incomplete = json!({"url":PERMALINK,"delivery":{"complete":false,"incident":"quote_hook_missing"}});
        let complete = json!({"url":PERMALINK,"delivery":{"complete":true}});
        c.execute(
            "INSERT INTO x_local_dispatch(task,channel,state,post,outcome) VALUES(201,'x_article','awaiting_reconciliation','2138292599165448387',?1)",
            [incomplete.to_string()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch(task,channel,state,post,outcome) VALUES(202,'x_article','published','2138292599165448387',?1)",
            [incomplete.to_string()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch(task,channel,state,post,outcome) VALUES(203,'x_article','published','2138292599165448387',?1)",
            [complete.to_string()],
        )
        .unwrap();
        for (release, task) in [(1, 204), (2, 205), (3, 206)] {
            c.execute(
                "INSERT INTO x_thread_releases(id,day,fact,channel,rev,task,source_task,source_seq,publisher,released_by,approved_sha,note,opened,closes,released_at)
                 VALUES(?1,?2,?3,'x_thread',1,?4,1,1,'CEO','哈基米','sha','note','2026-12-30T00:00:00Z','2026-12-31T00:00:00Z','2026-12-30T00:00:00Z')",
                params![release, DAY, FACT, task],
            )
            .unwrap();
        }
        // 204：第一段已确认、第二段已提交但无 permalink → 未终局。
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,media,intent_at,permalink)
             VALUES(1,1,'a1','sha','','2026-12-30T01:00:00Z','https://x.com/ymtuanlive/status/2138292599165448388')",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,media,intent_at,permalink)
             VALUES(1,2,'a2','sha','','2026-12-30T01:05:00Z',NULL)",
            [],
        )
        .unwrap();
        // 205：两段都已确认 → 终局。
        for segment in 1..=2 {
            c.execute(
                "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,media,intent_at,permalink)
                 VALUES(2,?1,?2,'sha','','2026-12-30T01:00:00Z',?3)",
                params![
                    segment,
                    format!("b{segment}"),
                    format!("https://x.com/ymtuanlive/status/2138292599165448{segment:02}")
                ],
            )
            .unwrap();
        }
        // 206：放行在但没有任何已提交分段 → 未终局。

        assert!(confirmed_short_backlog_needed(&c).unwrap());
        let closed = close_confirmed_short_backlog(&c, "2027-01-02T10:00:00Z", 100).unwrap();
        assert_eq!(closed, 3, "只有 203/205/207 可收口");
        for task in [201, 202, 204, 206] {
            assert_eq!(role(&c, task).0, "claimed", "task {task} 关联未终局渠道不得收口");
            assert_eq!(receive_events(&c, task), 0);
        }
        for task in [203, 205, 207] {
            assert_eq!(
                role(&c, task),
                (
                    "received".to_owned(),
                    "已发布".to_owned(),
                    PERMALINK.to_owned()
                ),
                "task {task} 应收口"
            );
            assert_eq!(receive_events(&c, task), 1);
        }
        // 未终局关联的 201/202/204/206 仍 claimed：EXISTS 谓词对它们不成立,
        // 但 207 等已闭环后该 fact 已无可收口单,backlog_needed 归零不空转。
        assert!(!confirmed_short_backlog_needed(&c).unwrap());
        assert_eq!(close_confirmed_short_backlog(&c, "2027-01-02T10:01:00Z", 100).unwrap(), 0);
    }
}
