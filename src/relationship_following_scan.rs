use super::{conflict, sql, ACCOUNT};
use crate::{invalid, ApiResult, App};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{Duration, FixedOffset, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

const HANDLE: &str = "ymtuanlive";
const FIRST_BATCH_LIMIT: i64 = 20;
const LATER_BATCH_LIMIT: i64 = 100;
const MAX_PAGES: i64 = 500;
const MAX_PAGE_USERS: usize = 100;

#[path = "relationship_following_scan_cleanup.rs"]
pub(crate) mod cleanup;

pub(crate) fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS relationship_following_scan_runs(
          id INTEGER PRIMARY KEY,
          account TEXT NOT NULL,
          handle TEXT NOT NULL,
          state TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          lease TEXT,
          leased_until TEXT,
          cursor TEXT,
          page_index INTEGER NOT NULL DEFAULT 0,
          scanned_count INTEGER NOT NULL DEFAULT 0,
          unique_count INTEGER NOT NULL DEFAULT 0,
          duplicate_count INTEGER NOT NULL DEFAULT 0,
          malformed_count INTEGER NOT NULL DEFAULT 0,
          expected_count INTEGER,
          account_uid TEXT,
          finish_requested TEXT,
          finished_at TEXT,
          reason TEXT,
          diagnostics TEXT
        );
        CREATE INDEX IF NOT EXISTS relationship_following_scan_active
          ON relationship_following_scan_runs(state,id);
        CREATE TABLE IF NOT EXISTS relationship_following_scan_entries(
          id INTEGER PRIMARY KEY,
          run_id INTEGER NOT NULL REFERENCES relationship_following_scan_runs(id),
          position INTEGER NOT NULL,
          uid TEXT NOT NULL,
          screen_name TEXT NOT NULL,
          followback TEXT NOT NULL,
          scanned_at TEXT NOT NULL,
          page_index INTEGER NOT NULL,
          evidence TEXT NOT NULL,
          UNIQUE(run_id,uid)
        );
        CREATE INDEX IF NOT EXISTS relationship_following_scan_entries_list
          ON relationship_following_scan_entries(run_id,followback,position);
        CREATE TABLE IF NOT EXISTS relationship_following_scan_pages(
          run_id INTEGER NOT NULL REFERENCES relationship_following_scan_runs(id),
          page_index INTEGER NOT NULL,
          cursor_before TEXT,
          bottom_cursor TEXT,
          user_count INTEGER NOT NULL,
          payload_sha256 TEXT NOT NULL,
          diagnostics TEXT NOT NULL,
          received_at TEXT NOT NULL,
          PRIMARY KEY(run_id,page_index)
        );
        CREATE TABLE IF NOT EXISTS relationship_following_scan_batches(
          id INTEGER PRIMARY KEY,
          run_id INTEGER NOT NULL REFERENCES relationship_following_scan_runs(id),
          actor TEXT NOT NULL,
          created_at TEXT NOT NULL,
          requested_limit INTEGER NOT NULL,
          status TEXT NOT NULL,
          verified_at TEXT,
          verified_by TEXT,
          verification_note TEXT
        );
        CREATE TABLE IF NOT EXISTS relationship_following_scan_batch_items(
          batch_id INTEGER NOT NULL REFERENCES relationship_following_scan_batches(id),
          run_id INTEGER NOT NULL,
          entry_id INTEGER NOT NULL REFERENCES relationship_following_scan_entries(id),
          task INTEGER NOT NULL REFERENCES role_work(id),
          uid TEXT NOT NULL,
          target TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(batch_id,entry_id),
          UNIQUE(entry_id)
        );
        CREATE INDEX IF NOT EXISTS relationship_following_scan_batch_tasks
          ON relationship_following_scan_batch_items(task);",
    )?;
    cleanup::schema(c)?;
    Ok(())
}

fn valid_uid(uid: &str) -> bool {
    !uid.starts_with('0')
        && (1..=24).contains(&uid.len())
        && uid.bytes().all(|b| b.is_ascii_digit())
}

fn valid_handle(handle: &str) -> bool {
    (1..=15).contains(&handle.len())
        && handle
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn valid_cursor(cursor: &str) -> bool {
    !cursor.is_empty()
        && cursor.len() <= 512
        && cursor
            .bytes()
            .all(|b| (0x20..=0x7e).contains(&b))
}

fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    key.contains("authorization")
        || key.contains("cookie")
        || key.contains("csrf")
        || key == "ct0"
        || key.contains("bearer")
        || key.contains("token")
}

fn clean_json(value: &Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::Null;
    }
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, value) in map.iter().take(80) {
                if sensitive_key(key) {
                    continue;
                }
                out.insert(key.clone(), clean_json(value, depth + 1));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(40)
                .map(|item| clean_json(item, depth + 1))
                .collect(),
        ),
        Value::String(text) => Value::String(text.chars().take(500).collect()),
        _ => value.clone(),
    }
}

fn malformed_count(diagnostics: &Value) -> i64 {
    diagnostics
        .get("malformed_user_entries")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 0 && *v <= 1000)
        .unwrap_or(0)
}

#[derive(Clone)]
struct ScanUserInput {
    uid: String,
    screen_name: String,
    followback: String,
    evidence: Value,
}

fn scan_user(value: &Value) -> ApiResult<ScanUserInput> {
    let object = value
        .as_object()
        .ok_or_else(|| conflict("扫描用户行必须是对象"))?;
    if !object
        .keys()
        .all(|k| matches!(k.as_str(), "uid" | "screen_name" | "followback" | "evidence"))
    {
        return Err(conflict("扫描用户行字段不受支持"));
    }
    let uid = object["uid"].as_str().unwrap_or_default();
    if !valid_uid(uid) {
        return Err(conflict("扫描用户行缺有效 UID"));
    }
    let screen_name = object["screen_name"]
        .as_str()
        .unwrap_or_default()
        .trim_start_matches('@')
        .to_ascii_lowercase();
    if !screen_name.is_empty() && !valid_handle(&screen_name) {
        return Err(conflict("扫描用户行账号名格式不受支持"));
    }
    let followback = object["followback"].as_str().unwrap_or_default();
    if !matches!(followback, "yes" | "no" | "unknown") {
        return Err(conflict("扫描用户行回关状态不受支持"));
    }
    let evidence = clean_json(&object["evidence"], 0);
    if !evidence.is_object()
        || evidence["source"] != "following_graphql"
        || evidence["operation"] != "Following"
        || evidence["entry_id"].as_str().unwrap_or_default().is_empty()
    {
        return Err(conflict("扫描用户行缺可审计的 Following 条目证据"));
    }
    let rp = evidence["relationship_perspectives_followed_by"].as_bool();
    let legacy = evidence["legacy_followed_by"].as_bool();
    let expected = match (rp, legacy) {
        (Some(a), Some(b)) if a != b => "unknown",
        (Some(v), _) | (_, Some(v)) => {
            if v {
                "yes"
            } else {
                "no"
            }
        }
        _ => "unknown",
    };
    if expected != followback {
        return Err(conflict("扫描用户行回关结论与原生关系证据不一致"));
    }
    Ok(ScanUserInput {
        uid: uid.to_owned(),
        screen_name,
        followback: followback.to_owned(),
        evidence,
    })
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum DispatchCommand {
    Next,
    Heartbeat {
        run_id: i64,
        lease: String,
    },
    Page {
        run_id: i64,
        lease: String,
        cursor_before: Option<String>,
        page_index: i64,
        users: Vec<Value>,
        bottom_cursor: Option<String>,
        #[serde(default)]
        expected_count: Option<i64>,
        #[serde(default)]
        account_uid: Option<String>,
        #[serde(default)]
        diagnostics: Value,
    },
    Finish {
        run_id: i64,
        lease: String,
        outcome: String,
        reason: String,
        #[serde(default)]
        expected_count: Option<i64>,
        scanned_count: i64,
        unique_count: i64,
        #[serde(default)]
        diagnostics: Value,
    },
}

#[derive(Clone)]
struct RunRow {
    id: i64,
    state: String,
    lease: Option<String>,
    cursor: Option<String>,
    page_index: i64,
    scanned_count: i64,
    unique_count: i64,
    duplicate_count: i64,
    malformed_count: i64,
    expected_count: Option<i64>,
    account_uid: Option<String>,
}

fn run_row(c: &Connection, id: i64) -> rusqlite::Result<Option<RunRow>> {
    c.query_row(
        "SELECT id,state,lease,cursor,page_index,scanned_count,unique_count,duplicate_count,
            malformed_count,expected_count,account_uid
         FROM relationship_following_scan_runs WHERE id=?1",
        [id],
        |r| {
            Ok(RunRow {
                id: r.get(0)?,
                state: r.get(1)?,
                lease: r.get(2)?,
                cursor: r.get(3)?,
                page_index: r.get(4)?,
                scanned_count: r.get(5)?,
                unique_count: r.get(6)?,
                duplicate_count: r.get(7)?,
                malformed_count: r.get(8)?,
                expected_count: r.get(9)?,
                account_uid: r.get(10)?,
            })
        },
    )
    .optional()
}

fn settle_scan_leases(c: &Connection) -> rusqlite::Result<()> {
    c.execute(
        "UPDATE relationship_following_scan_runs SET state='pending',lease=NULL,leased_until=NULL,
            updated_at=?1
         WHERE state='leased' AND julianday(leased_until)<=julianday(?1)",
        [Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

fn leased_run(c: &Connection, run_id: i64, lease: &str) -> ApiResult<RunRow> {
    let run = run_row(c, run_id)
        .map_err(sql)?
        .ok_or_else(|| conflict("没有这轮 following 扫描"))?;
    if run.state != "leased" || run.lease.as_deref() != Some(lease) {
        return Err(conflict("本轮 following 扫描没有有效租约"));
    }
    let still_valid: bool = c
        .query_row(
            "SELECT julianday(leased_until)>julianday('now') FROM relationship_following_scan_runs WHERE id=?1",
            [run_id],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if !still_valid {
        return Err(conflict("本轮 following 扫描租约已过期"));
    }
    Ok(run)
}

fn job_json(run: &RunRow) -> Value {
    json!({
        "run_id":run.id,
        "account":ACCOUNT,
        "handle":HANDLE,
        "url":format!("https://x.com/{HANDLE}/following"),
        "cursor":run.cursor,
        "page_index":run.page_index+1,
        "scanned_count":run.scanned_count,
        "unique_count":run.unique_count,
        "expected_count":run.expected_count,
        "account_uid":run.account_uid,
        "max_pages":MAX_PAGES,
        "page_gap_ms":{"minimum":1600,"maximum":3400}
    })
}

fn serve_next(c: &mut Connection) -> ApiResult<Value> {
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    settle_scan_leases(&tx).map_err(sql)?;
    let id: Option<i64> = tx
        .query_row(
            "SELECT id FROM relationship_following_scan_runs
             WHERE account=?1 AND state='pending' ORDER BY id LIMIT 1",
            [ACCOUNT],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    let Some(id) = id else {
        tx.commit().map_err(sql)?;
        return Ok(json!({"job":null}));
    };
    let lease: String = tx
        .query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))
        .map_err(sql)?;
    let now = Utc::now();
    let until = now + Duration::minutes(12);
    let changed = tx
        .execute(
            "UPDATE relationship_following_scan_runs SET state='leased',lease=?2,leased_until=?3,updated_at=?4
             WHERE id=?1 AND state='pending'",
            params![id, lease, until.to_rfc3339(), now.to_rfc3339()],
        )
        .map_err(sql)?;
    if changed != 1 {
        tx.commit().map_err(sql)?;
        return Ok(json!({"job":null}));
    }
    let run = run_row(&tx, id).map_err(sql)?.expect("leased scan run");
    let job = job_json(&run);
    tx.commit().map_err(sql)?;
    Ok(json!({"job":job,"lease":lease,"lease_expires_at":until.to_rfc3339()}))
}

fn heartbeat(c: &mut Connection, run_id: i64, lease: &str) -> ApiResult<Value> {
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    settle_scan_leases(&tx).map_err(sql)?;
    leased_run(&tx, run_id, lease)?;
    let until = Utc::now() + Duration::minutes(12);
    tx.execute(
        "UPDATE relationship_following_scan_runs SET leased_until=?2,updated_at=?3 WHERE id=?1",
        params![run_id, until.to_rfc3339(), Utc::now().to_rfc3339()],
    )
    .map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"leased","lease_expires_at":until.to_rfc3339()}))
}

fn page_hash(
    cursor_before: Option<&str>,
    bottom_cursor: Option<&str>,
    page_index: i64,
    users: &[ScanUserInput],
    expected_count: Option<i64>,
    account_uid: Option<&str>,
    malformed: i64,
) -> String {
    let users: Vec<Value> = users
        .iter()
        .map(|u| {
            json!({"uid":u.uid,"screen_name":u.screen_name,"followback":u.followback,"evidence":u.evidence})
        })
        .collect();
    let canonical = json!({
        "v":1,"cursor_before":cursor_before,"bottom_cursor":bottom_cursor,"page_index":page_index,
        "users":users,"expected_count":expected_count,"account_uid":account_uid,
        "malformed_user_entries":malformed
    })
    .to_string();
    format!("{:x}", Sha256::digest(canonical.as_bytes()))
}

fn receive_page(
    c: &mut Connection,
    run_id: i64,
    lease: &str,
    cursor_before: Option<String>,
    page_index: i64,
    raw_users: Vec<Value>,
    bottom_cursor: Option<String>,
    expected_count: Option<i64>,
    account_uid: Option<String>,
    diagnostics: Value,
) -> ApiResult<Value> {
    if raw_users.len() > MAX_PAGE_USERS {
        return Err(conflict("单页扫描结果超过上限"));
    }
    if !(1..=MAX_PAGES).contains(&page_index) {
        return Err(conflict("扫描页序超出安全上限"));
    }
    for cursor in [&cursor_before, &bottom_cursor].into_iter().flatten() {
        if !valid_cursor(cursor) {
            return Err(conflict("扫描游标格式不受支持"));
        }
    }
    if let Some(count) = expected_count {
        if !(0..=1_000_000).contains(&count) {
            return Err(conflict("X 页面 following 计数超出可信范围"));
        }
    }
    if let Some(uid) = account_uid.as_deref() {
        if !valid_uid(uid) {
            return Err(conflict("扫描账号 UID 格式不受支持"));
        }
    }
    let diagnostics = clean_json(&diagnostics, 0);
    if !diagnostics.is_object() {
        return Err(conflict("扫描页诊断必须是对象"));
    }
    let malformed = malformed_count(&diagnostics);
    let users = raw_users
        .iter()
        .map(scan_user)
        .collect::<ApiResult<Vec<_>>>()?;
    let hash = page_hash(
        cursor_before.as_deref(),
        bottom_cursor.as_deref(),
        page_index,
        &users,
        expected_count,
        account_uid.as_deref(),
        malformed,
    );
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    settle_scan_leases(&tx).map_err(sql)?;
    let run = leased_run(&tx, run_id, lease)?;
    if run.page_index + 1 != page_index || run.cursor != cursor_before {
        return Err(conflict("扫描游标或页序已变化，停止本轮以防漏页"));
    }
    if page_index == 1 && (expected_count.is_none() || account_uid.is_none()) {
        return Err(conflict("第一页必须带 X 账号 UID 与 following 总数，否则不能证明全量"));
    }
    if let Some(existing) = tx
        .query_row(
            "SELECT payload_sha256 FROM relationship_following_scan_pages WHERE run_id=?1 AND page_index=?2",
            params![run_id, page_index],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(sql)?
    {
        if existing != hash {
            return Err(conflict("同一扫描页收到了不同内容，按证据冲突停止"));
        }
    } else {
        let now = Utc::now().to_rfc3339();
        tx.execute(
            "INSERT INTO relationship_following_scan_pages
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                run_id,
                page_index,
                cursor_before,
                bottom_cursor,
                users.len() as i64,
                hash,
                diagnostics.to_string(),
                now
            ],
        )
        .map_err(sql)?;
        let mut scanned = run.scanned_count;
        for user in &users {
            scanned += 1;
            let inserted = tx
                .execute(
                    "INSERT OR IGNORE INTO relationship_following_scan_entries
                     (run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![
                        run_id,
                        scanned,
                        user.uid,
                        user.screen_name,
                        user.followback,
                        now,
                        page_index,
                        user.evidence.to_string()
                    ],
                )
                .map_err(sql)?;
            let _ = inserted;
        }
        let unique: i64 = tx
            .query_row(
                "SELECT count(*) FROM relationship_following_scan_entries WHERE run_id=?1",
                [run_id],
                |r| r.get(0),
            )
            .map_err(sql)?;
        let until = Utc::now() + Duration::minutes(12);
        tx.execute(
            "UPDATE relationship_following_scan_runs SET cursor=?2,page_index=?3,scanned_count=?4,
                unique_count=?5,duplicate_count=?4-?5,malformed_count=malformed_count+?6,
                expected_count=coalesce(?7,expected_count),account_uid=coalesce(?8,account_uid),
                leased_until=?9,updated_at=?10
             WHERE id=?1",
            params![
                run_id,
                bottom_cursor,
                page_index,
                scanned,
                unique,
                malformed,
                expected_count,
                account_uid,
                until.to_rfc3339(),
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(sql)?;
    }
    let run = run_row(&tx, run_id).map_err(sql)?.expect("scan run after page");
    let job = job_json(&run);
    let until: Option<String> = tx
        .query_row(
            "SELECT leased_until FROM relationship_following_scan_runs WHERE id=?1",
            [run_id],
            |r| r.get(0),
        )
        .map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"accepted","job":job,"lease_expires_at":until}))
}

fn finish_scan(
    c: &mut Connection,
    run_id: i64,
    lease: &str,
    outcome: &str,
    reason: &str,
    expected_count: Option<i64>,
    scanned_count: i64,
    unique_count: i64,
    diagnostics: Value,
) -> ApiResult<Value> {
    if !matches!(outcome, "complete" | "incomplete")
        || reason.is_empty()
        || reason.len() > 80
        || !reason
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(conflict("扫描结束结论或原因不受支持"));
    }
    let diagnostics = clean_json(&diagnostics, 0);
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    settle_scan_leases(&tx).map_err(sql)?;
    let run = leased_run(&tx, run_id, lease)?;
    let protocol_match = scanned_count == run.scanned_count && unique_count == run.unique_count;
    let expected = expected_count.or(run.expected_count);
    let count_match = expected.is_some_and(|count| count == run.unique_count);
    let malformed_clean = run.malformed_count == 0;
    let complete = outcome == "complete" && protocol_match && count_match && malformed_clean;
    let state = if complete { "complete" } else { "incomplete" };
    let close_reason = if complete {
        reason.to_owned()
    } else if !protocol_match {
        "protocol_count_mismatch".to_owned()
    } else if expected.is_none() {
        "count_unconfirmed".to_owned()
    } else if !malformed_clean {
        "malformed_entries".to_owned()
    } else if !count_match {
        "count_mismatch".to_owned()
    } else {
        reason.to_owned()
    };
    let now = Utc::now().to_rfc3339();
    let server_diagnostic = json!({
        "client":diagnostics,
        "server":{"protocol_match":protocol_match,"count_match":count_match,
            "malformed_clean":malformed_clean,"stored_scanned_count":run.scanned_count,
            "stored_unique_count":run.unique_count,"expected_count":expected}
    });
    tx.execute(
        "UPDATE relationship_following_scan_runs SET state=?2,lease=NULL,leased_until=NULL,
            finish_requested=?3,finished_at=?4,reason=?5,diagnostics=?6,updated_at=?4,
            expected_count=coalesce(?7,expected_count)
         WHERE id=?1",
        params![run_id, state, outcome, now, close_reason, server_diagnostic.to_string(), expected],
    )
    .map_err(sql)?;
    let summary = run_summary(&tx, run_id).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":state,"reason":close_reason,"run":summary}))
}

pub(crate) async fn serve(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(command): Json<DispatchCommand>,
) -> ApiResult<Json<Value>> {
    crate::extension_jobs::require_paired(&app, &headers)?;
    if !app.daily {
        return Err(invalid(
            StatusCode::FORBIDDEN,
            "following 扫描派发仅在原日常工作台办理",
        ));
    }
    let value = crate::pool::spawn_blocking(move || {
        let action = match &command {
            DispatchCommand::Next => "next",
            DispatchCommand::Heartbeat { .. } => "heartbeat",
            DispatchCommand::Page { .. } => "page",
            DispatchCommand::Finish { .. } => "finish",
        };
        let _write_role = crate::pool::enter_http_write_role(format!(
            "POST /api/relationship-following-scan-dispatch/{action}"
        ));
        let mut c = crate::connection(&app.db)?;
        match command {
            DispatchCommand::Next => serve_next(&mut c),
            DispatchCommand::Heartbeat { run_id, lease } => heartbeat(&mut c, run_id, &lease),
            DispatchCommand::Page {
                run_id,
                lease,
                cursor_before,
                page_index,
                users,
                bottom_cursor,
                expected_count,
                account_uid,
                diagnostics,
            } => receive_page(
                &mut c,
                run_id,
                &lease,
                cursor_before,
                page_index,
                users,
                bottom_cursor,
                expected_count,
                account_uid,
                diagnostics,
            ),
            DispatchCommand::Finish {
                run_id,
                lease,
                outcome,
                reason,
                expected_count,
                scanned_count,
                unique_count,
                diagnostics,
            } => finish_scan(
                &mut c,
                run_id,
                &lease,
                &outcome,
                &reason,
                expected_count,
                scanned_count,
                unique_count,
                diagnostics,
            ),
        }
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(value))
}

pub(crate) fn scan_origin_still_valid(
    c: &Connection,
    scan_run: i64,
    scan_entry: i64,
    target: &str,
    uid: &str,
    _self_task: i64,
) -> rusqlite::Result<bool> {
    let run_ok: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_following_scan_runs
          WHERE id=?1 AND account=?2 AND state='complete' AND expected_count IS NOT NULL
            AND expected_count=unique_count AND malformed_count=0)",
        params![scan_run, ACCOUNT],
        |r| r.get(0),
    )?;
    if !run_ok {
        return Ok(false);
    }
    let entry_ok: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_following_scan_entries
          WHERE run_id=?1 AND id=?2 AND uid=?3 AND screen_name=?4 AND followback='no')",
        params![scan_run, scan_entry, uid, target],
        |r| r.get(0),
    )?;
    if !entry_ok {
        return Ok(false);
    }
    let newer_runs = {
        let mut q = c.prepare(
            "SELECT id FROM relationship_following_scan_runs
             WHERE account=?1 AND state='complete' AND id>?2 ORDER BY id",
        )?;
        let rows=q.query_map(params![ACCOUNT, scan_run], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for newer in newer_runs {
        let newer_ok: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM relationship_following_scan_entries
              WHERE run_id=?1 AND uid=?2 AND screen_name=?3 AND followback='no')",
            params![newer, uid, target],
            |r| r.get(0),
        )?;
        if !newer_ok {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum ControlCommand {
    Start { actor: String },
    Cancel { run_id: i64, actor: String },
    EnqueueBatch {
        run_id: i64,
        actor: String,
        #[serde(default)]
        limit: Option<i64>,
    },
    VerifyBatch {
        batch_id: i64,
        actor: String,
        #[serde(default)]
        note: Option<String>,
    },
}

fn valid_actor(actor: &str) -> bool {
    !actor.trim().is_empty() && actor.chars().count() <= 40 && !actor.chars().any(char::is_control)
}

fn start_scan(c: &mut Connection, actor: &str) -> ApiResult<Value> {
    if !valid_actor(actor) {
        return Err(conflict("缺有效操作者"));
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    settle_scan_leases(&tx).map_err(sql)?;
    if let Some(id) = tx
        .query_row(
            "SELECT id FROM relationship_following_scan_runs
             WHERE account=?1 AND state IN ('pending','leased') ORDER BY id DESC LIMIT 1",
            [ACCOUNT],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql)?
    {
        let run = run_summary(&tx, id).map_err(sql)?;
        tx.commit().map_err(sql)?;
        return Ok(json!({"status":"already_active","run":run}));
    }
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO relationship_following_scan_runs(account,handle,state,created_at,updated_at)
         VALUES(?1,?2,'pending',?3,?3)",
        params![ACCOUNT, HANDLE, now],
    )
    .map_err(sql)?;
    let id = tx.last_insert_rowid();
    let run = run_summary(&tx, id).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"started","run":run,"requested_by":actor}))
}

fn cancel_scan(c: &mut Connection, run_id: i64, actor: &str) -> ApiResult<Value> {
    if !valid_actor(actor) {
        return Err(conflict("缺有效操作者"));
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let changed = tx
        .execute(
            "UPDATE relationship_following_scan_runs SET state='canceled',lease=NULL,leased_until=NULL,
                finished_at=?2,updated_at=?2,reason='operator_canceled'
             WHERE id=?1 AND state IN ('pending','leased')",
            params![run_id, Utc::now().to_rfc3339()],
        )
        .map_err(sql)?;
    if changed != 1 {
        return Err(conflict("该扫描不在进行中，不能取消"));
    }
    let run = run_summary(&tx, run_id).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"canceled","run":run}))
}

fn run_summary(c: &Connection, id: i64) -> rusqlite::Result<Value> {
    c.query_row(
        "SELECT id,account,handle,state,created_at,updated_at,finished_at,expected_count,scanned_count,
            unique_count,duplicate_count,malformed_count,page_index,reason,account_uid,diagnostics
         FROM relationship_following_scan_runs WHERE id=?1",
        [id],
        |r| {
            let diagnostics: Option<String> = r.get(15)?;
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"account":r.get::<_,String>(1)?,"handle":r.get::<_,String>(2)?,
                "state":r.get::<_,String>(3)?,"created_at":r.get::<_,String>(4)?,
                "updated_at":r.get::<_,String>(5)?,"finished_at":r.get::<_,Option<String>>(6)?,
                "expected_count":r.get::<_,Option<i64>>(7)?,"scanned_count":r.get::<_,i64>(8)?,
                "unique_count":r.get::<_,i64>(9)?,"duplicate_count":r.get::<_,i64>(10)?,
                "malformed_count":r.get::<_,i64>(11)?,"page_index":r.get::<_,i64>(12)?,
                "reason":r.get::<_,Option<String>>(13)?,"account_uid":r.get::<_,Option<String>>(14)?,
                "count_match":r.get::<_,Option<i64>>(7)? == Some(r.get::<_,i64>(9)?) && r.get::<_,i64>(11)?==0,
                "diagnostics":diagnostics.and_then(|v|serde_json::from_str::<Value>(&v).ok())
            }))
        },
    )
}

fn complete_run(c: &Connection, run_id: i64) -> rusqlite::Result<bool> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_following_scan_runs
          WHERE id=?1 AND state='complete' AND expected_count IS NOT NULL
            AND expected_count=unique_count AND malformed_count=0)",
        [run_id],
        |r| r.get(0),
    )
}

fn batch_stats(c: &Connection, batch_id: i64) -> rusqlite::Result<Value> {
    let mut q = c.prepare(
        "SELECT coalesce(q.state,'missing'),count(*) FROM relationship_following_scan_batch_items i
         LEFT JOIN relationship_unfollow_queue q ON q.task=i.task
         WHERE i.batch_id=?1 GROUP BY 1",
    )?;
    let counts = q
        .query_map([batch_id], |r| {
            Ok((r.get::<_, String>(0)?, json!(r.get::<_, i64>(1)?)))
        })?
        .collect::<rusqlite::Result<Map<String, Value>>>()?;
    Ok(Value::Object(counts))
}

fn enqueue_batch(
    c: &mut Connection,
    reader: &std::path::Path,
    run_id: i64,
    actor: &str,
    requested_limit: Option<i64>,
    selected_entries: Option<Vec<i64>>,
) -> ApiResult<Value> {
    if !valid_actor(actor) {
        return Err(conflict("缺有效操作者"));
    }
    if !super::unfollow_queue::enabled(c).map_err(sql)? {
        return Err(conflict("取关车道已关闭；先开启车道再排批"));
    }
    if !complete_run(c, run_id).map_err(sql)? {
        return Err(conflict("只有计数完全对上的完成扫描才能产生取关批"));
    }
    let protections = crate::relationship_parity::current_unfollow_protections(reader, Utc::now())
        .map_err(|_| conflict("原夜审白名单/宽限不可核，按保护失败拒绝排批"))?;
    let limit = requested_limit.unwrap_or_else(|| {
        selected_entries
            .as_ref()
            .map(|ids| ids.len() as i64)
            .unwrap_or(FIRST_BATCH_LIMIT)
    });
    if !(1..=LATER_BATCH_LIMIT).contains(&limit) {
        return Err(conflict("取关批量超出安全上限"));
    }
    let first_batch: Option<(i64, Option<String>)> = c
        .query_row(
            "SELECT id,verified_at FROM relationship_following_scan_batches WHERE run_id=?1 ORDER BY id LIMIT 1",
            [run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    match first_batch {
        None if limit > FIRST_BATCH_LIMIT => {
            return Err(conflict("第一批最多 20 个，链路实证后才能放量"));
        }
        Some((_, None)) => {
            return Err(conflict("首批尚未人工核验销记，不能继续放量"));
        }
        _ => {}
    }
    let now = Utc::now();
    let day = now
        .with_timezone(&FixedOffset::east_opt(28_800).unwrap())
        .date_naive()
        .to_string();
    let stamp = now.to_rfc3339();
    struct Candidate {
        entry_id: i64,
        position: i64,
        uid: String,
        target: String,
        evidence: String,
        pre_skip: Option<&'static str>,
    }
    let mut pre_skipped = Vec::new();
    let mut candidates = Vec::new();
    if let Some(ids) = selected_entries.as_ref() {
        for id in ids {
            let row = c.query_row(
                "SELECT id,position,uid,screen_name,followback,evidence,
                    EXISTS(SELECT 1 FROM relationship_following_scan_batch_items i WHERE i.entry_id=e.id)
                 FROM relationship_following_scan_entries e WHERE e.run_id=?1 AND e.id=?2",
                params![run_id, id],
                |r| Ok((
                    r.get::<_, i64>(0)?,r.get::<_, i64>(1)?,r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,r.get::<_, String>(4)?,r.get::<_, String>(5)?,
                    r.get::<_, bool>(6)?,
                )),
            ).optional().map_err(sql)?;
            let Some((entry_id, position, uid, target, followback, evidence, batched)) = row else {
                pre_skipped.push(json!({"entry_id":id,"reason":"unknown_entry"}));
                continue;
            };
            let pre_skip = if followback != "no" {
                Some("followback_not_no_fail_closed")
            } else if target.is_empty() {
                Some("screen_name_unconfirmed")
            } else if batched {
                Some("already_batched")
            } else {
                None
            };
            candidates.push(Candidate{entry_id,position,uid,target,evidence,pre_skip});
        }
        candidates.sort_by_key(|candidate| candidate.position);
    } else {
        let mut q = c
            .prepare(
                "SELECT id,position,uid,screen_name,evidence FROM relationship_following_scan_entries e
                 WHERE e.run_id=?1 AND e.followback='no' AND e.screen_name<>''
                   AND NOT EXISTS(SELECT 1 FROM relationship_following_scan_batch_items i WHERE i.entry_id=e.id)
                 ORDER BY e.position",
            )
            .map_err(sql)?;
        candidates = q.query_map(params![run_id], |r| {
            Ok(Candidate{
                entry_id:r.get::<_, i64>(0)?,
                position:r.get::<_, i64>(1)?,
                uid:r.get::<_, String>(2)?,
                target:r.get::<_, String>(3)?,
                evidence:r.get::<_, String>(4)?,
                pre_skip:None,
            })
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    tx.execute(
        "INSERT INTO relationship_following_scan_batches(run_id,actor,created_at,requested_limit,status)
         VALUES(?1,?2,?3,?4,'open')",
        params![run_id, actor, stamp, limit],
    )
    .map_err(sql)?;
    let batch_id = tx.last_insert_rowid();
    let mut items = Vec::new();
    let mut skipped = pre_skipped;
    for candidate in candidates {
        if items.len() as i64 >= limit {
            break;
        }
        let Candidate{entry_id,uid,target,evidence,pre_skip,..} = candidate;
        if let Some(reason) = pre_skip {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":reason}));
            continue;
        }
        if let Some(protection) = crate::relationship_parity::permanent_unfollow_protection(&target)
            .or_else(|| protections.get(&target).copied())
        {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,
                "reason":"protected","protection":{"code":protection.code(),"explanation":protection.explanation()}}));
            continue;
        }
        let manual = tx.query_row(
            "SELECT review_state,cleanup_decision,whitelist FROM relationship_cleanup_marks
             WHERE account=?1 AND uid=?2",
            params![ACCOUNT, uid],
            |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?!=0)),
        ).optional().map_err(sql)?;
        let Some((review_state, cleanup_decision, whitelist)) = manual else {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"not_human_reviewed"}));
            continue;
        };
        if whitelist {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"manual_whitelist"}));
            continue;
        }
        if cleanup_decision == "excluded" {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"cleanup_excluded"}));
            continue;
        }
        if !matches!(review_state.as_str(), "confirmed" | "corrected") {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"not_human_reviewed"}));
            continue;
        }
        if cleanup_decision != "approved" {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"not_human_approved"}));
            continue;
        }
        let queue_exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM relationship_unfollow_queue WHERE uid=?1 OR target=?2)",
                params![uid, target],
                |r| r.get(0),
            )
            .map_err(sql)?;
        if queue_exists {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"existing_unfollow_episode"}));
            continue;
        }
        let draft = super::Draft {
            intent: "unfollow_review".into(),
            target: target.clone(),
            source: format!("https://x.com/{target}"),
            rationale: json!({
                "kind":"following_scan_non_followback","scan_run":run_id,"scan_entry":entry_id,
                "batch_candidate":true,"human_reviewed":true
            })
            .to_string(),
        };
        if super::has_conflict(&tx, &day, &draft).map_err(sql)? {
            skipped.push(json!({"entry_id":entry_id,"target":target,"uid":uid,"reason":"relationship_conflict"}));
            continue;
        }
        let brief = format!(
            "全量 following 扫描 #{run_id} 判定未回关；条目 #{entry_id} 已经人工批准。执行前仍需扩展现场复核。"
        );
        let task = crate::work_handoffs::assign_relationship(&tx, &day, &stamp, &draft, None, &brief)?;
        let origin = super::unfollow_queue::scan_origin(run_id, entry_id, &uid, &target);
        super::unfollow_queue::enqueue_scan(&tx, task, &origin, now, now)
            .map_err(|e| conflict(&format!("扫描取关入队失败：{e:#}")))?;
        tx.execute(
            "INSERT INTO relationship_following_scan_batch_items(batch_id,run_id,entry_id,task,uid,target,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![batch_id, run_id, entry_id, task, uid, target, stamp],
        )
        .map_err(sql)?;
        let parsed_evidence = serde_json::from_str::<Value>(&evidence).unwrap_or(Value::Null);
        cleanup::audit(
            &tx,
            Some(entry_id),
            Some(run_id),
            Some(batch_id),
            Some(&uid),
            Some(&target),
            "batch_item_enqueued",
            actor,
            json!({"task":task,"scan_evidence":parsed_evidence,"selected":selected_entries.is_some()}),
        ).map_err(sql)?;
        items.push(json!({"entry_id":entry_id,"task":task,"uid":uid,"target":target,
            "scan_evidence":parsed_evidence}));
    }
    if items.is_empty() {
        return Err(conflict("没有符合取关条件且已人工批准的扫描条目"));
    }
    cleanup::audit(
        &tx,
        None,
        Some(run_id),
        Some(batch_id),
        None,
        None,
        "batch_created",
        actor,
        json!({"created_count":items.len(),"skipped_count":skipped.len(),"selected":selected_entries.is_some()}),
    ).map_err(sql)?;
    let stats = batch_stats(&tx, batch_id).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"enqueued","batch_id":batch_id,"run_id":run_id,"limit":limit,
        "created_count":items.len(),"items":items,"skipped":skipped,"queue_states":stats,
        "protection":"permanent_legacy_review_holds_and_manual_cleanup_marks_enforced"}))
}

fn verify_batch(
    c: &mut Connection,
    batch_id: i64,
    actor: &str,
    note: Option<String>,
) -> ApiResult<Value> {
    if !valid_actor(actor) {
        return Err(conflict("缺有效操作者"));
    }
    let note = note.unwrap_or_default();
    if note.chars().count() > 300 || note.chars().any(char::is_control) {
        return Err(conflict("核验备注格式不受支持"));
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT verified_at,verified_by FROM relationship_following_scan_batches WHERE id=?1 AND verified_at IS NOT NULL",
            [batch_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    if let Some((verified_at, verified_by)) = existing {
        let stats = batch_stats(&tx, batch_id).map_err(sql)?;
        tx.commit().map_err(sql)?;
        return Ok(json!({"status":"already_verified","batch_id":batch_id,"verified_at":verified_at,
            "verified_by":verified_by,"queue_states":stats}));
    }
    let stats = batch_stats(&tx, batch_id).map_err(sql)?;
    let active = stats["queued"].as_i64().unwrap_or(0)
        + stats["leased"].as_i64().unwrap_or(0)
        + stats["unknown"].as_i64().unwrap_or(0);
    let confirmed = stats["confirmed"].as_i64().unwrap_or(0);
    let total: i64 = stats.as_object().map(|m| m.values().filter_map(Value::as_i64).sum()).unwrap_or(0);
    if total == 0 {
        return Err(conflict("该批次没有取关明细"));
    }
    if active > 0 || confirmed < 1 {
        return Err(conflict("首批仍有在办/结果未知单，或没有任何 confirmed 实证；不能销记放量"));
    }
    let now = Utc::now().to_rfc3339();
    let changed = tx
        .execute(
            "UPDATE relationship_following_scan_batches SET status='verified',verified_at=?2,verified_by=?3,
                verification_note=?4
             WHERE id=?1 AND verified_at IS NULL",
            params![batch_id, now, actor, note],
        )
        .map_err(sql)?;
    if changed != 1 {
        return Err(conflict("批次核验状态已变化"));
    }
    cleanup::audit(
        &tx,
        None,
        None,
        Some(batch_id),
        None,
        None,
        "batch_verified",
        actor,
        json!({"note":note,"queue_states":stats.clone()}),
    ).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"verified","batch_id":batch_id,"verified_at":now,"verified_by":actor,
        "queue_states":stats}))
}

pub(crate) async fn control(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(command): Json<ControlCommand>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    if !app.daily {
        return Err(invalid(
            StatusCode::FORBIDDEN,
            "following 扫描仅在原日常工作台办理",
        ));
    }
    let value = crate::pool::spawn_blocking(move || {
        let _write_role = crate::pool::enter_http_write_role("POST /api/relationship-following-scan/control");
        let mut c = crate::connection(&app.db)?;
        match command {
            ControlCommand::Start { actor } => start_scan(&mut c, &actor),
            ControlCommand::Cancel { run_id, actor } => cancel_scan(&mut c, run_id, &actor),
            ControlCommand::EnqueueBatch {
                run_id,
                actor,
                limit,
            } => enqueue_batch(&mut c, &app.reader, run_id, &actor, limit, None),
            ControlCommand::VerifyBatch {
                batch_id,
                actor,
                note,
            } => verify_batch(&mut c, batch_id, &actor, note),
        }
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(value))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadQuery {
    #[serde(default)]
    run_id: Option<i64>,
    #[serde(default = "default_filter")]
    filter: String,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

fn default_filter() -> String {
    "all".into()
}

pub(crate) async fn read(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<ReadQuery>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    let c = crate::connection_read(&app.db)?;
    let latest_id: Option<i64> = c
        .query_row(
            "SELECT id FROM relationship_following_scan_runs WHERE account=?1 ORDER BY id DESC LIMIT 1",
            [ACCOUNT],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    let run_id = query.run_id.or(latest_id);
    let Some(run_id) = run_id else {
        return Ok(Json(json!({"account":ACCOUNT,"handle":HANDLE,"latest_run":null,"runs":[],
            "entries":[],"counts":{},"batches":[],"pagination":{"total":0,"offset":0,"limit":0}})));
    };
    let run = run_summary(&c, run_id).map_err(sql)?;
    let runs = {
        let mut q = c
            .prepare(
                "SELECT id FROM relationship_following_scan_runs WHERE account=?1 ORDER BY id DESC LIMIT 10",
            )
            .map_err(sql)?;
        let ids=q.query_map([ACCOUNT], |r| r.get::<_, i64>(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        ids.into_iter()
            .map(|id| run_summary(&c, id))
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?
    };
    let filter = match query.filter.as_str() {
        "yes" | "no" | "unknown" => query.filter.as_str(),
        _ => "all",
    };
    let where_filter = if filter == "all" {
        String::new()
    } else {
        format!("AND e.followback='{filter}'")
    };
    let total: i64 = c
        .query_row(
            &format!(
                "SELECT count(*) FROM relationship_following_scan_entries e WHERE e.run_id=?1 {where_filter}"
            ),
            [run_id],
            |r| r.get(0),
        )
        .map_err(sql)?;
    let limit = query.limit.unwrap_or(100).clamp(1, 200);
    let offset = query.offset.unwrap_or(0).max(0);
    let entries = {
        let mut q = c
            .prepare(
                &format!(
                    "SELECT e.id,e.position,e.uid,e.screen_name,e.followback,e.scanned_at,e.evidence,
                        q.task,q.state,q.reason,q.finished_at,coalesce(q.origin_kind,'manual_follow'),b.batch_id,
                        m.review_state,m.cleanup_decision,m.whitelist
                     FROM relationship_following_scan_entries e
                     LEFT JOIN relationship_unfollow_queue q ON q.uid=e.uid AND q.task=(
                        SELECT max(x.task) FROM relationship_unfollow_queue x WHERE x.uid=e.uid)
                     LEFT JOIN relationship_following_scan_batch_items b ON b.entry_id=e.id
                     LEFT JOIN relationship_cleanup_marks m ON m.account=?4 AND m.uid=e.uid
                     WHERE e.run_id=?1 {where_filter}
                     ORDER BY e.position LIMIT ?2 OFFSET ?3"
                ),
            )
            .map_err(sql)?;
        let rows=q.query_map(params![run_id, limit, offset, ACCOUNT], |r| {
            let evidence: String = r.get(6)?;
            let whitelist = r.get::<_,Option<i64>>(15)?.unwrap_or(0) != 0;
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"position":r.get::<_,i64>(1)?,"uid":r.get::<_,String>(2)?,
                "screen_name":r.get::<_,String>(3)?,"followback":r.get::<_,String>(4)?,
                "scanned_at":r.get::<_,String>(5)?,
                "evidence":serde_json::from_str::<Value>(&evidence).unwrap_or(Value::Null),
                "unfollow":r.get::<_,Option<i64>>(7)?.map(|task|json!({"task":task,
                    "state":r.get::<_,Option<String>>(8).ok().flatten(),
                    "reason":r.get::<_,Option<String>>(9).ok().flatten(),
                    "finished_at":r.get::<_,Option<String>>(10).ok().flatten(),
                    "origin_kind":r.get::<_,Option<String>>(11).ok().flatten()})),
                "batch_id":r.get::<_,Option<i64>>(12)?,
                "cleanup_review":{
                    "review_state":r.get::<_,Option<String>>(13)?.unwrap_or_else(||"unreviewed".into()),
                    "cleanup_decision":r.get::<_,Option<String>>(14)?.unwrap_or_else(||"undecided".into()),
                    "whitelist":whitelist,
                }
            }))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
        rows
    };
    let counts = {
        let mut q = c
            .prepare(
                "SELECT followback,count(*) FROM relationship_following_scan_entries WHERE run_id=?1 GROUP BY 1",
            )
            .map_err(sql)?;
        let rows=q.query_map([run_id], |r| {
            Ok((r.get::<_, String>(0)?, json!(r.get::<_, i64>(1)?)))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Map<String, Value>>>()
        .map_err(sql)?;
        rows
    };
    let batches = {
        let mut q = c
            .prepare(
                "SELECT id,actor,created_at,requested_limit,status,verified_at,verified_by,verification_note
                 FROM relationship_following_scan_batches WHERE run_id=?1 ORDER BY id DESC",
            )
            .map_err(sql)?;
        let rows=q.query_map([run_id], |r| {
            Ok(json!({"id":r.get::<_,i64>(0)?,"actor":r.get::<_,String>(1)?,
                "created_at":r.get::<_,String>(2)?,"requested_limit":r.get::<_,i64>(3)?,
                "status":r.get::<_,String>(4)?,"verified_at":r.get::<_,Option<String>>(5)?,
                "verified_by":r.get::<_,Option<String>>(6)?,"verification_note":r.get::<_,Option<String>>(7)?}))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
        rows
    };
    let batches = batches
        .into_iter()
        .map(|mut batch| {
            if let Some(id) = batch["id"].as_i64() {
                batch["queue_states"] = batch_stats(&c, id).unwrap_or(Value::Null);
            }
            batch
        })
        .collect::<Vec<_>>();
    let protections = crate::relationship_parity::current_unfollow_protections(&app.reader, Utc::now()).ok();
    let entries = entries
        .into_iter()
        .map(|mut entry| {
            let target = entry["screen_name"].as_str().unwrap_or_default();
            let protection = crate::relationship_parity::permanent_unfollow_protection(target).or_else(|| {
                protections
                    .as_ref()
                    .and_then(|protections| protections.get(target).copied())
            });
            entry["protection"] = protection
                .map(|p| {
                    json!({"code":p.code(),"explanation":p.explanation(),
                        "until":p.until().map(|v|v.to_rfc3339())})
                })
                .unwrap_or(Value::Null);
            let cleanup = entry["cleanup_review"].clone();
            let human_approved = matches!(cleanup["review_state"].as_str(), Some("confirmed" | "corrected"))
                && cleanup["cleanup_decision"] == "approved"
                && cleanup["whitelist"] != true;
            entry["eligible"] = json!(
                entry["followback"] == "no"
                    && protections.is_some()
                    && entry["protection"].is_null()
                    && human_approved
                    && entry["batch_id"].is_null()
                    && entry["unfollow"].is_null()
                    && run["state"] == "complete"
                    && run["count_match"] == true
            );
            entry
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({
        "account":ACCOUNT,"handle":HANDLE,"latest_run":run,"runs":runs,"entries":entries,
        "counts":counts,"batches":batches,
        "protection_check":if protections.is_some(){"available"}else{"unavailable_fail_closed"},
        "pagination":{"total":total,"offset":offset,"limit":limit,"filter":filter}
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn scan_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        c
    }

    fn evidence(entry: &str, followed_by: Option<bool>) -> Value {
        json!({"source":"following_graphql","operation":"Following","entry_id":entry,
            "relationship_perspectives_followed_by":followed_by,"legacy_followed_by":null,
            "template_source":"captured_hydration"})
    }

    fn user(uid: &str, screen: &str, followback: &str, entry: &str, followed_by: Option<bool>) -> Value {
        json!({"uid":uid,"screen_name":screen,"followback":followback,"evidence":evidence(entry,followed_by)})
    }

    #[test]
    fn scan_pages_are_count_reconciled_before_completion() {
        let mut c = scan_db();
        let started = start_scan(&mut c, "CEO").unwrap();
        let run_id = started["run"]["id"].as_i64().unwrap();
        let next = serve_next(&mut c).unwrap();
        let lease = next["lease"].as_str().unwrap().to_owned();
        let users = vec![
            user("101", "alice", "no", "user-101", Some(false)),
            user("102", "bob", "yes", "user-102", Some(true)),
        ];
        let page = receive_page(&mut c, run_id, &lease, None, 1, users, None,
            Some(2), Some("900".into()), json!({"malformed_user_entries":0})).unwrap();
        assert_eq!(page["job"]["unique_count"], 2);
        let finished = finish_scan(&mut c, run_id, &lease, "complete", "cursor_exhausted",
            Some(2), 2, 2, json!({})).unwrap();
        assert_eq!(finished["status"], "complete");
        assert_eq!(finished["run"]["count_match"], true);
        let entry_id: i64 = c.query_row("SELECT id FROM relationship_following_scan_entries WHERE uid='101'", [], |r| r.get(0)).unwrap();
        assert!(scan_origin_still_valid(&c, run_id, entry_id, "alice", "101", 77).unwrap());
        assert!(!scan_origin_still_valid(&c, run_id, entry_id, "alice", "102", 77).unwrap());
    }

    #[test]
    fn count_mismatch_and_contradictory_evidence_fail_closed() {
        let mut c = scan_db();
        let run_id = start_scan(&mut c, "CEO").unwrap()["run"]["id"].as_i64().unwrap();
        let lease = serve_next(&mut c).unwrap()["lease"].as_str().unwrap().to_owned();
        let bad = user("101", "alice", "yes", "user-101", Some(false));
        assert!(receive_page(&mut c, run_id, &lease, None, 1, vec![bad], None,
            Some(1), Some("900".into()), json!({})).is_err());
        let users = vec![user("101", "alice", "no", "user-101", Some(false))];
        receive_page(&mut c, run_id, &lease, None, 1, users, None,
            Some(2), Some("900".into()), json!({"malformed_user_entries":0})).unwrap();
        let finished = finish_scan(&mut c, run_id, &lease, "complete", "cursor_exhausted",
            Some(2), 1, 1, json!({})).unwrap();
        assert_eq!(finished["status"], "incomplete");
        assert_eq!(finished["reason"], "count_mismatch");
    }

    fn batch_db() -> (Connection, std::path::PathBuf) {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE role_work (
              id INTEGER PRIMARY KEY, day TEXT NOT NULL, request_key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
              brief TEXT NOT NULL, fact TEXT, dispatcher TEXT NOT NULL, assignee TEXT NOT NULL, recipient TEXT NOT NULL,
              state TEXT NOT NULL, created_at TEXT NOT NULL, result TEXT, artifact TEXT,
              UNIQUE(day,request_key));
            CREATE TABLE role_work_events(task_id INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,
              PRIMARY KEY(task_id,action));
            CREATE TABLE task_configs(task TEXT PRIMARY KEY,enabled INTEGER NOT NULL,at TEXT,weekday TEXT,version INTEGER,effective_at TEXT);
            INSERT INTO task_configs VALUES('relationship_review',1,'00:00',NULL,1,'2026-01-01T00:00:00Z');").unwrap();
        super::super::schema(&c).unwrap();
        let root = std::env::temp_dir().join(format!("yma-scan-batch-{}-{}", std::process::id(), Utc::now().timestamp_nanos_opt().unwrap_or_default()));
        std::fs::create_dir_all(root.join(".scratch")).unwrap();
        let legacy = Connection::open(root.join(".scratch/firefox_nightly_review.sqlite3")).unwrap();
        legacy.execute_batch("CREATE TABLE review_grace(handle TEXT NOT NULL,until_at TEXT NOT NULL)").unwrap();
        (c, root)
    }

    fn seed_complete_scan(c: &Connection) -> (i64, i64, i64) {
        let now = Utc::now().to_rfc3339();
        c.execute("INSERT INTO relationship_following_scan_runs(id,account,handle,state,created_at,updated_at,
            expected_count,unique_count,scanned_count,malformed_count,finished_at)
            VALUES(9,?1,'ymtuanlive','complete',?2,?2,2,2,2,0,?2)", params![ACCOUNT, now]).unwrap();
        let ev_no = evidence("user-101", Some(false)).to_string();
        let ev_keep = evidence("user-102", Some(false)).to_string();
        c.execute("INSERT INTO relationship_following_scan_entries(id,run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
            VALUES(91,9,1,'101','alice','no',?1,1,?2)", params![now, ev_no]).unwrap();
        c.execute("INSERT INTO relationship_following_scan_entries(id,run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
            VALUES(92,9,2,'102','markbaii','no',?1,1,?2)", params![now, ev_keep]).unwrap();
        (9, 91, 92)
    }

    fn approve_entry(c: &Connection, run_id: i64, entry_id: i64, uid: &str, target: &str) {
        let now = Utc::now().to_rfc3339();
        c.execute("INSERT INTO relationship_cleanup_marks(account,uid,target,entry_id,run_id,review_state,human_group,
            cleanup_decision,whitelist,note,updated_at,updated_by)
            VALUES(?1,?2,?3,?4,?5,'confirmed','normal','approved',0,'test approval',?6,'CEO')",
            params![ACCOUNT, uid, target, entry_id, run_id, now]).unwrap();
    }

    #[test]
    fn first_batch_is_capped_and_whitelist_never_enqueued() {
        let (mut c, root) = batch_db();
        let (run_id, entry_id, protected_entry) = seed_complete_scan(&c);
        approve_entry(&c, run_id, entry_id, "101", "alice");
        assert!(enqueue_batch(&mut c, &root, run_id, "CEO", Some(21), None).is_err());
        let batch = enqueue_batch(&mut c, &root, run_id, "CEO", Some(20), None).unwrap();
        assert_eq!(batch["created_count"], 1);
        assert_eq!(batch["items"][0]["target"], "alice");
        assert!(batch["skipped"].as_array().unwrap().iter().any(|v| v["reason"] == "protected" && v["target"] == "markbaii"));
        let task = batch["items"][0]["task"].as_i64().unwrap();
        let row: (String, i64, i64) = c.query_row("SELECT origin_kind,original_task,original_observation FROM relationship_unfollow_queue WHERE task=?1",
            [task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!(row, ("following_scan".to_owned(), run_id, entry_id));
        let protected_rows: i64 = c.query_row("SELECT count(*) FROM relationship_following_scan_batch_items WHERE entry_id=?1",
            [protected_entry], |r| r.get(0)).unwrap();
        assert_eq!(protected_rows, 0);
        let audit_rows: i64 = c.query_row("SELECT count(*) FROM relationship_cleanup_audit WHERE entry_id=?1 AND action='batch_item_enqueued'",
            [entry_id], |r| r.get(0)).unwrap();
        assert_eq!(audit_rows, 1);
        assert!(enqueue_batch(&mut c, &root, run_id, "CEO", Some(20), None).is_err(), "首批未销记不得继续放量");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn manual_cleanup_marks_gate_batch_creation() {
        let (mut c, root) = batch_db();
        let (run_id, entry_id, _) = seed_complete_scan(&c);
        assert!(enqueue_batch(&mut c, &root, run_id, "CEO", Some(1), Some(vec![entry_id])).is_err(),
            "未人工复核的条目不得入批");
        let now = Utc::now().to_rfc3339();
        c.execute("INSERT INTO relationship_cleanup_marks(account,uid,target,entry_id,run_id,review_state,human_group,
            cleanup_decision,whitelist,note,updated_at,updated_by)
            VALUES(?1,'101','alice',?2,?3,'confirmed','normal','undecided',1,'manual keep',?4,'CEO')",
            params![ACCOUNT, entry_id, run_id, now]).unwrap();
        assert!(enqueue_batch(&mut c, &root, run_id, "CEO", Some(1), Some(vec![entry_id])).is_err(),
            "白名单条目不得入批");
        c.execute("UPDATE relationship_cleanup_marks SET whitelist=0,cleanup_decision='excluded' WHERE uid='101'",[]).unwrap();
        assert!(enqueue_batch(&mut c, &root, run_id, "CEO", Some(1), Some(vec![entry_id])).is_err(),
            "排除条目不得入批");
        c.execute("UPDATE relationship_cleanup_marks SET cleanup_decision='approved' WHERE uid='101'",[]).unwrap();
        let batch = enqueue_batch(&mut c, &root, run_id, "CEO", None, Some(vec![entry_id])).unwrap();
        assert_eq!(batch["created_count"], 1);
        assert_eq!(batch["items"][0]["entry_id"], entry_id);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn newer_complete_scan_without_target_invalidates_scan_origin() {
        let c = scan_db();
        let now = Utc::now().to_rfc3339();
        c.execute("INSERT INTO relationship_following_scan_runs(id,account,handle,state,created_at,updated_at,
            expected_count,unique_count,scanned_count,malformed_count,finished_at)
            VALUES(1,?1,'ymtuanlive','complete',?2,?2,1,1,1,0,?2)", params![ACCOUNT, now]).unwrap();
        c.execute("INSERT INTO relationship_following_scan_entries(id,run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
            VALUES(11,1,1,'101','alice','no',?1,1,?2)", params![now, evidence("user-101", Some(false)).to_string()]).unwrap();
        assert!(scan_origin_still_valid(&c, 1, 11, "alice", "101", 55).unwrap());
        c.execute("INSERT INTO relationship_following_scan_runs(id,account,handle,state,created_at,updated_at,
            expected_count,unique_count,scanned_count,malformed_count,finished_at)
            VALUES(2,?1,'ymtuanlive','complete',?2,?2,0,0,0,0,?2)", params![ACCOUNT, now]).unwrap();
        assert!(!scan_origin_still_valid(&c, 1, 11, "alice", "101", 55).unwrap());
    }
}
