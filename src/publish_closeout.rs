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

fn canonical_status_url(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("https://x.com/ymtuanlive/status/")?;
    let id = rest.split(['/', '?', '#']).next()?;
    (id.len() >= 6 && id.len() <= 25 && id.bytes().all(|b| b.is_ascii_digit()))
        .then(|| format!("https://x.com/ymtuanlive/status/{id}"))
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
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_extension_jobs j
         JOIN role_work w ON w.id=j.task
         WHERE j.purpose='publish' AND j.state='confirmed'
           AND w.kind='publish' AND w.state='claimed' AND j.receipt IS NOT NULL)",
        [],
        |r| r.get(0),
    )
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
               id INTEGER PRIMARY KEY,kind TEXT,state TEXT,result TEXT,artifact TEXT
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
}
