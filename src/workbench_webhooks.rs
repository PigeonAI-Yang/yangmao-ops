use crate::{connection, connection_read, invalid, same_host, ApiResult, App};
use anyhow::{ensure, Result};
use axum::{
    extract::{Path as Route, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

const MAX_ERROR_CHARS: usize = 500;
const MAX_NAME_CHARS: usize = 80;
const MAX_FILTER_CHARS: usize = 80;
const DEFAULT_DEBOUNCE_SECONDS: i64 = 20;
const MAX_DEBOUNCE_SECONDS: i64 = 300;
const ENTITY_LIMIT: usize = 20;
const MAX_ORCA_TARGET_CHARS: usize = 80;
const ORCA_CLI_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ORCA_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

pub(crate) const EVENTS: [(&str, &str, &str); 12] = [
    ("intake.closed", "采集收口确认", "/api/days/{day}/morning-overview"),
    ("plan.updated", "创作清单新增或变更", "/api/days/{day}/creative-plan"),
    ("writing.submitted_for_review", "草稿送校", "/api/role-work/open"),
    ("writing.proofed", "校对完成", "/api/role-work/open"),
    ("writing.approved", "终审签发", "/api/role-work/open"),
    ("writing.assignment_overdue", "已分配未领取超时", "/api/role-work/open"),
    ("ops.incident", "采集或发布可行动异常", "/api/role-work/open"),
    ("video.delivery_ready", "日报视频成片交付就绪", "/api/publisher/overview"),
    ("website.sync_required", "官网双语同步待办", "/api/website-blog"),
    ("website.published", "官网双语发布闭环", "/api/website-blog"),
    ("shop.price_changed", "商城价格或库存变动", "/api/shop-price-sentinel/daily-brief"),
    ("webhook.ping", "Webhook 连通性测试", "/api/webhooks/deliveries"),
];

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn business_day_now() -> String {
    (chrono::Utc::now() + chrono::Duration::hours(8))
        .format("%Y-%m-%d")
        .to_string()
}

fn plus_seconds(seconds: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(seconds)).to_rfc3339()
}

fn new_id(prefix: &str) -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default();
    format!("{prefix}-{nanos:x}-{}-{n:x}", std::process::id())
}

pub(crate) fn catalog() -> Value {
    Value::Array(
        EVENTS
            .iter()
            .map(|(event, label, pull_hint)| {
                json!({"event":event,"label":label,"pull_hint":pull_hint})
            })
            .collect(),
    )
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS workbench_events(
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          day TEXT NOT NULL,
          entity_id TEXT,
          entity_title TEXT,
          channel TEXT,
          recipient TEXT,
          body TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS workbench_events_type_day
          ON workbench_events(event_type,day,created_at);
        CREATE TABLE IF NOT EXISTS workbench_webhook_subscriptions(
          subscription_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          delivery_type TEXT NOT NULL DEFAULT 'http',
          orca_target TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          events TEXT NOT NULL,
          debounce_seconds INTEGER NOT NULL DEFAULT 20,
          channel TEXT,
          recipient TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workbench_webhook_deliveries(
          delivery_id TEXT PRIMARY KEY,
          subscription_id TEXT NOT NULL REFERENCES workbench_webhook_subscriptions(subscription_id) ON DELETE CASCADE,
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
          orca_request_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(subscription_id,dedupe_key)
        );
        CREATE INDEX IF NOT EXISTS workbench_webhook_due
          ON workbench_webhook_deliveries(status,next_attempt_at,created_at);
        CREATE INDEX IF NOT EXISTS workbench_webhook_open_batch
          ON workbench_webhook_deliveries(subscription_id,event_type,day,status,created_at);
        CREATE TABLE IF NOT EXISTS workbench_webhook_delivery_events(
          delivery_id TEXT NOT NULL REFERENCES workbench_webhook_deliveries(delivery_id) ON DELETE CASCADE,
          event_id TEXT NOT NULL REFERENCES workbench_events(event_id) ON DELETE CASCADE,
          PRIMARY KEY(delivery_id,event_id)
        );
        CREATE TABLE IF NOT EXISTS workbench_webhook_meta(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );",
    )?;
    ensure_column(
        c,
        "workbench_webhook_subscriptions",
        "delivery_type",
        "ALTER TABLE workbench_webhook_subscriptions ADD COLUMN delivery_type TEXT NOT NULL DEFAULT 'http'",
    )?;
    ensure_column(
        c,
        "workbench_webhook_subscriptions",
        "orca_target",
        "ALTER TABLE workbench_webhook_subscriptions ADD COLUMN orca_target TEXT",
    )?;
    ensure_column(
        c,
        "workbench_webhook_deliveries",
        "orca_request_id",
        "ALTER TABLE workbench_webhook_deliveries ADD COLUMN orca_request_id TEXT",
    )?;
    Ok(())
}

fn ensure_column(c: &Connection, table: &str, name: &str, ddl: &str) -> Result<()> {
    let mut q = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = q
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|column| column == name);
    if !exists {
        c.execute(ddl, [])?;
    }
    Ok(())
}

fn has_table(c: &Connection, table: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |r| r.get(0),
    )?)
}

fn valid_event_list(events: &[String]) -> bool {
    !events.is_empty()
        && events.len() <= 16
        && events.iter().all(|event| {
            event == "*" || EVENTS.iter().any(|(known, _, _)| known == event)
        })
}

fn clean_optional(value: Option<String>, label: &str) -> ApiResult<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    let value = value.trim().to_owned();
    if value.is_empty() {
        return Ok(None);
    }
    if value.chars().count() > MAX_FILTER_CHARS || value.chars().any(|ch| ch.is_control()) {
        return Err(invalid(StatusCode::BAD_REQUEST, &format!("{label}无效")));
    }
    Ok(Some(value))
}

fn validate_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS || name.chars().any(|ch| ch.is_control()) {
        return Err(invalid(StatusCode::BAD_REQUEST, "订阅名称不能为空、不能超过 80 字符或包含控制字符"));
    }
    Ok(name.to_owned())
}

fn validate_url(url: &str) -> ApiResult<String> {
    let url = url.trim();
    crate::handoff_notifications::endpoint(url).map_err(|e| {
        invalid(StatusCode::BAD_REQUEST, &format!("Webhook 网址无效：{e:#}"))
    })?;
    Ok(url.to_owned())
}

fn valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn valid_orca_session(value: &str) -> bool {
    value.strip_prefix("orca_session_id:").map_or_else(
        || valid_uuid(value),
        valid_uuid,
    )
}

fn validate_orca_target(target: &str) -> ApiResult<String> {
    let target = target.trim();
    if target.is_empty()
        || target.chars().count() > MAX_ORCA_TARGET_CHARS
        || target.chars().any(|ch| ch.is_control())
    {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "Orca 目标不能为空、不能超过 80 字符或包含控制字符",
        ));
    }
    let valid = if let Some(name) = target.strip_prefix("bot:") {
        !name.trim().is_empty()
    } else if let Some(id) = target.strip_prefix("automation:") {
        valid_uuid(id)
    } else if let Some(id) = target.strip_prefix("session:") {
        valid_orca_session(id)
    } else {
        false
    };
    if !valid {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "Orca 目标必须是 bot:<name>、automation:<uuid> 或 session:<orca_session_id|uuid>",
        ));
    }
    Ok(target.to_owned())
}

fn normalize_delivery_type(value: Option<String>) -> ApiResult<String> {
    let value = value.unwrap_or_else(|| "http".to_owned());
    let value = value.trim().to_ascii_lowercase();
    if value != "http" && value != "orca_cli" {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "delivery_type 必须是 http 或 orca_cli",
        ));
    }
    Ok(value)
}

fn validate_delivery_config(
    delivery_type: &str,
    url: Option<&str>,
    orca_target: Option<&str>,
) -> ApiResult<(String, Option<String>)> {
    match delivery_type {
        "http" => {
            if orca_target.is_some_and(|target| !target.trim().is_empty()) {
                return Err(invalid(StatusCode::BAD_REQUEST, "http 订阅不能携带 orca_target"));
            }
            let url = validate_url(url.unwrap_or_default())?;
            Ok((url, None))
        }
        "orca_cli" => {
            if url.is_some_and(|value| !value.trim().is_empty()) {
                return Err(invalid(StatusCode::BAD_REQUEST, "orca_cli 订阅不能携带 url"));
            }
            let target = validate_orca_target(orca_target.unwrap_or_default())?;
            Ok(("".to_owned(), Some(target)))
        }
        _ => Err(invalid(StatusCode::BAD_REQUEST, "delivery_type 必须是 http 或 orca_cli")),
    }
}

fn validate_events(events: &[String]) -> ApiResult<Vec<String>> {
    let mut out = Vec::new();
    for event in events {
        let event = event.trim().to_owned();
        if !out.contains(&event) {
            out.push(event);
        }
    }
    if !valid_event_list(&out) {
        return Err(invalid(StatusCode::BAD_REQUEST, "events 必须从事件目录多选，或使用 [\"*\"]"));
    }
    Ok(out)
}

fn validate_debounce(value: i64) -> ApiResult<i64> {
    if !(0..=MAX_DEBOUNCE_SECONDS).contains(&value) {
        return Err(invalid(StatusCode::BAD_REQUEST, "debounce_seconds 必须在 0–300 秒之间"));
    }
    Ok(value)
}

fn event_matches(subscription_events: &str, event_type: &str) -> bool {
    serde_json::from_str::<Vec<String>>(subscription_events)
        .map(|events| events.iter().any(|event| event == "*" || event == event_type))
        .unwrap_or(false)
}

fn filter_matches(filter: &Option<String>, actual: &str) -> bool {
    filter.as_deref().map(str::trim).filter(|v| !v.is_empty()).is_none_or(|want| want == actual)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_tx(
    c: &Connection,
    event_type: &str,
    day: &str,
    entity_id: &str,
    entity_title: &str,
    channel: &str,
    recipient: &str,
    body: Value,
) -> Result<bool> {
    emit_tx_keyed(c, event_type, day, entity_id, entity_title, channel, recipient, body, None)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_tx_keyed(
    c: &Connection,
    event_type: &str,
    day: &str,
    entity_id: &str,
    entity_title: &str,
    channel: &str,
    recipient: &str,
    body: Value,
    stable_key: Option<&str>,
) -> Result<bool> {
    if !has_table(c, "workbench_events")? || !has_table(c, "workbench_webhook_subscriptions")? {
        return Ok(false);
    }
    ensure!(EVENTS.iter().any(|(known, _, _)| known == &event_type), "未知工作台事件类型：{event_type}");
    ensure!(!day.trim().is_empty() && day.chars().count() <= 20, "事件业务日无效");
    let event_id = stable_key
        .map(str::to_owned)
        .unwrap_or_else(|| new_id(&format!("evt-{}", event_type.replace('.', "-"))));
    let at = now();
    let inserted = c.execute(
        "INSERT OR IGNORE INTO workbench_events(event_id,event_type,day,entity_id,entity_title,channel,recipient,body,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![event_id, event_type, day, entity_id, entity_title, channel, recipient, body.to_string(), at],
    )?;
    if inserted == 0 {
        return Ok(false);
    }

    let enabled_clause = if event_type == "webhook.ping" { "" } else { "AND enabled=1" };
    let sql = format!(
        "SELECT subscription_id,events,debounce_seconds,channel,recipient
         FROM workbench_webhook_subscriptions WHERE 1=1 {enabled_clause}"
    );
    let mut q = c.prepare(&sql)?;
    let subscriptions = q.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (subscription_id, events, debounce, want_channel, want_recipient) in subscriptions {
        let ping_target = event_type == "webhook.ping" && subscription_id == entity_id;
        if !ping_target
            && (!event_matches(&events, event_type)
                || !filter_matches(&want_channel, channel)
                || !filter_matches(&want_recipient, recipient))
        {
            continue;
        }
        let immediate = debounce == 0 || event_type == "webhook.ping";
        let (delivery_id, dedupe_key, merge) = if immediate {
            (new_id("whd"), format!("{event_type}:{day}:{event_id}"), false)
        } else {
            let open_batch: Option<String> = c.query_row(
                "SELECT delivery_id FROM workbench_webhook_deliveries
                 WHERE subscription_id=?1 AND event_type=?2 AND day=?3 AND status='pending'
                 ORDER BY created_at DESC LIMIT 1",
                params![subscription_id, event_type, day],
                |r| r.get(0),
            ).optional()?;
            if let Some(open_batch) = open_batch {
                (open_batch, String::new(), true)
            } else {
                let delivery_id = new_id("whd");
                let dedupe_key = format!("{event_type}:{day}:{delivery_id}");
                (delivery_id, dedupe_key, false)
            }
        };
        if merge {
            c.execute(
                "INSERT OR IGNORE INTO workbench_webhook_delivery_events(delivery_id,event_id) VALUES(?1,?2)",
                params![delivery_id, event_id],
            )?;
            c.execute(
                "UPDATE workbench_webhook_deliveries SET latest_at=?2,updated_at=?2 WHERE delivery_id=?1",
                params![delivery_id, at],
            )?;
        } else {
            let next = if debounce == 0 || event_type == "webhook.ping" { None } else { Some(plus_seconds(debounce)) };
            c.execute(
                "INSERT INTO workbench_webhook_deliveries(
                  delivery_id,subscription_id,dedupe_key,event_type,day,status,attempts,
                  first_at,latest_at,next_attempt_at,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,'pending',0,?6,?6,?7,?6,?6)",
                params![delivery_id, subscription_id, dedupe_key, event_type, day, at, next],
            )?;
            c.execute(
                "INSERT OR IGNORE INTO workbench_webhook_delivery_events(delivery_id,event_id) VALUES(?1,?2)",
                params![delivery_id, event_id],
            )?;
        }
    }
    Ok(true)
}

fn legacy_file(db: &Path) -> Option<Value> {
    let path = crate::handoff_notifications::config_path(db);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn legacy_timeout_minutes(db: &Path) -> i64 {
    legacy_file(db)
        .and_then(|v| v["assigned_timeout_minutes"].as_i64())
        .unwrap_or(30)
        .clamp(1, 480)
}

fn legacy_webhooks(db: &Path) -> BTreeMap<String, String> {
    let Some(value) = legacy_file(db) else { return BTreeMap::new() };
    value["webhooks"]
        .as_object()
        .map(|rows| {
            rows.iter()
                .filter_map(|(role, url)| url.as_str().map(|url| (role.clone(), url.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

fn legacy_events(role: &str) -> Vec<String> {
    match role {
        "校对" => vec!["writing.submitted_for_review".to_owned()],
        "哈基米" => vec!["writing.proofed".to_owned()],
        "CEO" | "写手" => vec!["writing.approved".to_owned()],
        _ => vec![
            "writing.submitted_for_review".to_owned(),
            "writing.proofed".to_owned(),
            "writing.approved".to_owned(),
        ],
    }
}

fn upsert_legacy_subscription(c: &Connection, role: &str, url: &str) -> Result<bool> {
    if crate::handoff_notifications::endpoint(url).is_err() {
        return Ok(false);
    }
    let id = format!("legacy-writing-handoff-{role}");
    let at = now();
    let events = serde_json::to_string(&legacy_events(role))?;
    let changed = c.execute(
        "INSERT INTO workbench_webhook_subscriptions(
          subscription_id,name,url,enabled,events,debounce_seconds,channel,recipient,created_at,updated_at)
         VALUES(?1,?2,?3,0,?4,20,NULL,NULL,?5,?5)
         ON CONFLICT(subscription_id) DO UPDATE SET
           url=excluded.url,events=excluded.events,updated_at=excluded.updated_at",
        params![id, format!("旧写作交接 webhook · {role}"), url, events, at],
    )?;
    Ok(changed > 0)
}

pub(crate) fn sync_legacy_config(db: &Path) -> Result<usize> {
    let hooks = legacy_webhooks(db);
    let c = connection(db)?;
    schema(&c)?;
    let tx = c.unchecked_transaction()?;
    let mut changed = 0;
    for (role, url) in &hooks {
        if upsert_legacy_subscription(&tx, role, url)? {
            changed += 1;
        }
    }
    // 旧兼容配置里被清除的角色不能继续把密钥留在迁移副本里；但用户已经在
    // 新订阅中心显式启用过的副本视为已接管，不因旧配置保存而被暗中删除。
    for role in ["校对", "哈基米", "CEO", "写手"] {
        if !hooks.contains_key(role) {
            tx.execute(
                "DELETE FROM workbench_webhook_subscriptions WHERE subscription_id=?1 AND enabled=0",
                [format!("legacy-writing-handoff-{role}")],
            )?;
        }
    }
    tx.execute(
        "INSERT INTO workbench_webhook_meta(key,value) VALUES('legacy-writing-handoff-migrated',?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [now()],
    )?;
    tx.commit()?;
    Ok(changed)
}

pub(crate) fn migrate_legacy_once(db: &Path) -> Result<usize> {
    let migrated = {
        let c = connection(db)?;
        schema(&c)?;
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workbench_webhook_meta WHERE key='legacy-writing-handoff-migrated')",
            [],
            |r| r.get::<_, bool>(0),
        )?
    };
    if migrated {
        return Ok(0);
    }
    sync_legacy_config(db)
}

pub(crate) fn scan_ops_incidents(db: &Path) -> Result<usize> {
    let c = connection(db)?;
    schema(&c)?;
    let tx = c.unchecked_transaction()?;
    let mut emitted = 0;
    if has_table(&tx, "x_local_dispatch")? {
        let mut q = tx.prepare(
            "SELECT task,day,fact,channel,state,updated FROM x_local_dispatch
             WHERE state IN ('awaiting_reconciliation','failed') ORDER BY updated LIMIT 100",
        )?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (task, day, fact, channel, state, updated) in rows {
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("x-dispatch-{task}"),
                &format!("长文/发布异常：{fact}"),
                &channel,
                "哈基米",
                json!({"source":"x_local_dispatch","task":task,"fact":fact,"channel":channel,"incident_state":state,"updated_at":updated}),
                Some(&format!("ops.incident:x-dispatch:{task}:{state}")),
            )? {
                emitted += 1;
            }
        }
    }
    if has_table(&tx, "daily_video_publish_jobs")? {
        let mut q = tx.prepare(
            "SELECT id,day,platform,state,error,updated_at,payload_json FROM daily_video_publish_jobs
             WHERE state IN ('awaiting_reconciliation','failed') ORDER BY updated_at LIMIT 100",
        )?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?,
            r.get::<_, String>(5)?, r.get::<_, String>(6)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (id, day, platform, state, error, updated, payload) in rows {
            let parsed = serde_json::from_str::<Value>(&payload).unwrap_or(Value::Null);
            let title = parsed["title"].as_str().or_else(|| parsed["name"].as_str()).unwrap_or("视频发布任务");
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("video-publish-{id}"),
                &format!("{}：{}", platform, title),
                &platform,
                "哈基米",
                json!({"source":"daily_video_publish_jobs","job_id":id,"platform":platform,"title":title,"incident_state":state,"error":error,"updated_at":updated}),
                Some(&format!("ops.incident:video-publish:{id}:{state}")),
            )? {
                emitted += 1;
            }
        }
    }
    if has_table(&tx, "wechat_mp_dispatches")? {
        let mut q = tx.prepare(
            "SELECT id,day,fact,state,error,updated_at,appmsgid FROM wechat_mp_dispatches
             WHERE state IN ('login_required','failed') ORDER BY updated_at LIMIT 100",
        )?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?,
            r.get::<_, String>(5)?, r.get::<_, Option<String>>(6)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (id, day, fact, state, error, updated, appmsgid) in rows {
            let dedupe = format!("ops.incident:wechat-mp:{id}:{state}:{updated}");
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("wechat-mp-{id}"),
                &format!("微信公众号草稿异常：{fact}"),
                "wechat-mp",
                "哈基米",
                json!({"source":"wechat_mp_dispatches","dispatch_id":id,"fact":fact,"incident_state":state,"error":error,"appmsgid":appmsgid,"updated_at":updated}),
                Some(&dedupe),
            )? {
                emitted += 1;
            }
        }
    }
    if has_table(&tx, "browser_extension_jobs")? {
        let mut q = tx.prepare(
            "SELECT id,day,task,actor,purpose,state,receipt FROM browser_extension_jobs
             WHERE state IN ('failed','published_unverified_delete_failed') ORDER BY id DESC LIMIT 100",
        )?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?,
            r.get::<_, Option<String>>(6)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (id, day, task, actor, purpose, state, receipt) in rows {
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("extension-job-{id}"),
                &format!("发布任务失败：{purpose}"),
                "",
                &actor,
                json!({"source":"browser_extension_jobs","job_id":id,"task":task,"actor":actor,"purpose":purpose,"incident_state":state,"receipt":receipt}),
                Some(&format!("ops.incident:extension-job:{id}:{state}")),
            )? {
                emitted += 1;
            }
        }
    }
    if has_table(&tx, "x_list_intake_lane")? {
        let at = now();
        let mut q = tx.prepare(
            "SELECT day,hold_until,reason,job_id,set_at FROM x_list_intake_lane
             WHERE cleared IS NULL AND julianday(hold_until)>julianday(?1)
             ORDER BY set_at DESC LIMIT 20",
        )?;
        let rows = q.query_map([at], |r| Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<i64>>(3)?,
            r.get::<_, String>(4)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (day, hold_until, reason, job_id, set_at) in rows {
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("x-list-lane-{day}"),
                &format!("采集车道停点：{reason}"),
                "x-list",
                "哈基米",
                json!({"source":"x_list_intake_lane","reason":reason,"job_id":job_id,"hold_until":hold_until,"set_at":set_at}),
                Some(&format!("ops.incident:x-list-lane:{day}")),
            )? {
                emitted += 1;
            }
        }
    }
    if has_table(&tx, "x_list_intake_jobs")? {
        let mut q = tx.prepare(
            "SELECT id,day,list_id,actor,finished_at,receipt FROM x_list_intake_jobs
             WHERE state='undelivered' ORDER BY finished_at DESC,id DESC LIMIT 100",
        )?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for (id, day, list_id, actor, finished_at, receipt) in rows {
            if emit_tx_keyed(
                &tx,
                "ops.incident",
                &day,
                &format!("x-list-intake-{id}"),
                &format!("采集租约失效未交回：{list_id}"),
                "x-list",
                &actor,
                json!({"source":"x_list_intake_jobs","job_id":id,"list_id":list_id,"incident_state":"undelivered","finished_at":finished_at,"receipt":receipt}),
                Some(&format!("ops.incident:x-list-intake:{id}:undelivered")),
            )? {
                emitted += 1;
            }
        }
    }
    tx.commit()?;
    Ok(emitted)
}

pub(crate) fn scan_assignment_overdue(db: &Path) -> Result<usize> {
    let c = connection(db)?;
    schema(&c)?;
    if !has_table(&c, "role_work")? {
        return Ok(0);
    }
    let minutes = legacy_timeout_minutes(db);
    let cutoff = (chrono::Utc::now() - chrono::Duration::minutes(minutes)).to_rfc3339();
    let tx = c.unchecked_transaction()?;
    let mut q = tx.prepare(
        "SELECT id,day,title,assignee,created_at FROM role_work
         WHERE state='assigned' AND julianday(created_at)<=julianday(?1)
         ORDER BY day,id LIMIT 100",
    )?;
    let rows = q.query_map([cutoff], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
        ))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    let mut emitted = 0;
    for (id, day, title, assignee, created_at) in rows {
        let key = format!("writing.assignment_overdue:{day}:role-work-{id}");
        if emit_tx_keyed(
            &tx,
            "writing.assignment_overdue",
            &day,
            &format!("role-work-{id}"),
            &title,
            "",
            &assignee,
            json!({
                "task_id": id,
                "title": title,
                "assignee": assignee,
                "assigned_at": created_at,
                "assigned_timeout_minutes": minutes,
            }),
            Some(&key),
        )? {
            emitted += 1;
        }
    }
    tx.commit()?;
    Ok(emitted)
}

#[derive(Debug)]
struct DueDelivery {
    delivery_id: String,
    subscription_id: String,
    event_type: String,
    day: String,
    attempts: i64,
    first_at: String,
    latest_at: String,
    url: String,
    delivery_type: String,
    orca_target: Option<String>,
    orca_request_id: Option<String>,
    subscription_enabled: bool,
}

fn due_deliveries(c: &Connection, limit: i64) -> Result<Vec<DueDelivery>> {
    let at = now();
    let mut q = c.prepare(
        "SELECT d.delivery_id,d.subscription_id,d.event_type,d.day,d.attempts,d.first_at,d.latest_at,s.url,s.enabled,s.delivery_type,s.orca_target,d.orca_request_id
         FROM workbench_webhook_deliveries d
         JOIN workbench_webhook_subscriptions s ON s.subscription_id=d.subscription_id
         WHERE d.status IN ('pending','retry')
           AND (d.next_attempt_at IS NULL OR julianday(d.next_attempt_at)<=julianday(?1))
         ORDER BY d.created_at,d.delivery_id LIMIT ?2",
    )?;
    let rows = q.query_map(params![at, limit], |r| {
        Ok(DueDelivery {
            delivery_id: r.get(0)?,
            subscription_id: r.get(1)?,
            event_type: r.get(2)?,
            day: r.get(3)?,
            attempts: r.get(4)?,
            first_at: r.get(5)?,
            latest_at: r.get(6)?,
            url: r.get(7)?,
            subscription_enabled: r.get::<_, i64>(8)? != 0,
            delivery_type: r.get::<_, Option<String>>(9)?.unwrap_or_else(|| "http".to_owned()),
            orca_target: r.get(10)?,
            orca_request_id: r.get(11)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn event_label(event_type: &str) -> &'static str {
    EVENTS
        .iter()
        .find(|(known, _, _)| known == &event_type)
        .map(|(_, label, _)| *label)
        .unwrap_or("工作台事件")
}

fn pull_hint(event_type: &str, day: &str) -> String {
    EVENTS
        .iter()
        .find(|(known, _, _)| known == &event_type)
        .map(|(_, _, hint)| hint.replace("{day}", day))
        .unwrap_or_else(|| "/api/role-work/open".to_owned())
}

fn payload_for(c: &Connection, row: &DueDelivery) -> Result<Value> {
    let total: i64 = c.query_row(
        "SELECT COUNT(*) FROM workbench_webhook_delivery_events WHERE delivery_id=?1",
        [&row.delivery_id],
        |r| r.get(0),
    )?;
    let mut q = c.prepare(
        "SELECT e.entity_id,e.entity_title,e.created_at,e.body
         FROM workbench_webhook_delivery_events de
         JOIN workbench_events e ON e.event_id=de.event_id
         WHERE de.delivery_id=?1 ORDER BY e.created_at,e.event_id LIMIT ?2",
    )?;
    let rows = q.query_map(params![row.delivery_id, ENTITY_LIMIT as i64], |r| {
        let body: String = r.get(3)?;
        Ok(json!({
            "id": r.get::<_, Option<String>>(0)?,
            "title": r.get::<_, Option<String>>(1)?,
            "at": r.get::<_, String>(2)?,
            "body": serde_json::from_str::<Value>(&body).unwrap_or(Value::Null),
        }))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let subject = format!("{}:{}", row.event_type, row.day);
    let label = event_label(&row.event_type);
    let text = if row.event_type == "webhook.ping" {
        format!("工作台 Webhook 测试：订阅 {} 的连通性 Ping。", row.subscription_id)
    } else if total == 1 {
        let first = rows.first().and_then(|v| v["title"].as_str()).unwrap_or("1 个对象");
        format!("{label}：{first}（{}）。", row.day)
    } else {
        format!("{label}：{} 合并 {} 条事件。", row.day, total)
    };
    Ok(json!({
        "type":"yangmao.workbench.event",
        "version":1,
        "delivery_id":row.delivery_id,
        "event":row.event_type,
        "day":row.day,
        "subject":subject,
        "count":total,
        "first_at":row.first_at,
        "latest_at":row.latest_at,
        "entities":rows,
        "truncated": total as usize > ENTITY_LIMIT,
        "pull_hint":pull_hint(&row.event_type,&row.day),
        "text":text,
    }))
}

#[derive(Debug)]
struct OrcaRun {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OrcaRequestUpdate {
    Keep,
    Set(String),
    Clear,
}

#[derive(Debug)]
struct OrcaOutcome {
    success: bool,
    status: Option<u32>,
    error: Option<String>,
    request_update: OrcaRequestUpdate,
}

fn orca_bin() -> String {
    std::env::var("YANGMAO_ORCA_CLI")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "orca".to_owned())
}

fn read_pipe_capped(pipe: &mut impl Read) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match pipe.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let remaining = MAX_ORCA_OUTPUT_BYTES.saturating_sub(bytes.len());
                if remaining > 0 {
                    bytes.extend_from_slice(&buf[..n.min(remaining)]);
                }
            }
        }
    }
    bytes
}

fn process_text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).into_owned()
}

fn run_orca_cli(args: &[&str], stdin: Option<&str>) -> Result<OrcaRun> {
    let program = orca_bin();
    let mut command = Command::new(&program);
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    #[cfg(windows)]
    crate::process::hidden(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| anyhow::anyhow!("无法启动 Orca CLI（{program}）：{error}"))?;

    let mut stdout_pipe = child.stdout.take().expect("stdout pipe");
    let stdout_thread = thread::spawn(move || read_pipe_capped(&mut stdout_pipe));
    let mut stderr_pipe = child.stderr.take().expect("stderr pipe");
    let stderr_thread = thread::spawn(move || read_pipe_capped(&mut stderr_pipe));
    if let Some(input) = stdin {
        if let Some(mut pipe) = child.stdin.take() {
            let _ = pipe.write_all(input.as_bytes());
        }
    }

    let deadline = Instant::now() + ORCA_CLI_TIMEOUT;
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            child.kill()?;
            break child.wait()?;
        }
        thread::sleep(Duration::from_millis(40));
    };
    let stdout = process_text(stdout_thread.join().unwrap_or_default());
    let stderr = process_text(stderr_thread.join().unwrap_or_default());
    Ok(OrcaRun {
        code: status.code(),
        stdout,
        stderr,
        timed_out,
    })
}

fn exit_status(run: &OrcaRun) -> Option<u32> {
    run.code.and_then(|code| u32::try_from(code).ok())
}

fn compact_output(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
        .chars()
        .take(180)
        .collect()
}

fn cli_error(run: &OrcaRun, action: &str) -> Option<String> {
    if run.timed_out {
        return Some(format!(
            "{action}超时（{} 秒）已强杀",
            ORCA_CLI_TIMEOUT.as_secs()
        ));
    }
    if run.code == Some(0) {
        return None;
    }
    let mut error = format!("{action}退出码 {}", run.code.unwrap_or(-1));
    let stderr = compact_output(&run.stderr);
    if !stderr.is_empty() {
        error.push_str(&format!("；stderr: {stderr}"));
    }
    let stdout = compact_output(&run.stdout);
    if !stdout.is_empty() {
        error.push_str(&format!("；stdout: {stdout}"));
    }
    Some(error.chars().take(MAX_ERROR_CHARS).collect())
}

fn outcome_from_run(run: OrcaRun, action: &str) -> OrcaOutcome {
    let error = cli_error(&run, action);
    OrcaOutcome {
        success: error.is_none(),
        status: exit_status(&run),
        error,
        request_update: OrcaRequestUpdate::Keep,
    }
}

fn execute_orca(
    args: &[&str],
    stdin: Option<&str>,
    action: &str,
) -> std::result::Result<OrcaRun, OrcaOutcome> {
    match run_orca_cli(args, stdin) {
        Ok(run) if cli_error(&run, action).is_none() => Ok(run),
        Ok(run) => Err(outcome_from_run(run, action)),
        Err(error) => Err(OrcaOutcome {
            success: false,
            status: None,
            error: Some(bounded_error(&error)),
            request_update: OrcaRequestUpdate::Keep,
        }),
    }
}

fn semantic_orca_failure(message: impl Into<String>, status: Option<u32>) -> OrcaOutcome {
    OrcaOutcome {
        success: false,
        status,
        error: Some(message.into().chars().take(MAX_ERROR_CHARS).collect()),
        request_update: OrcaRequestUpdate::Keep,
    }
}

fn json_error_brief(value: &Value) -> Option<String> {
    let error = value.get("error").filter(|error| error.is_object())?;
    let code = error["code"].as_str().unwrap_or("unknown_error");
    let message = error["message"].as_str().unwrap_or("");
    if message.is_empty() {
        Some(code.to_owned())
    } else {
        Some(format!("{code}: {message}"))
    }
}

fn parse_bot_home_chat(stdout: &str, name: &str) -> std::result::Result<String, String> {
    let parsed = serde_json::from_str::<Value>(stdout)
        .map_err(|error| format!("无法解析 orca bot chats --json 输出：{error}"))?;
    if parsed["ok"].as_bool() == Some(false) {
        return Err(json_error_brief(&parsed)
            .unwrap_or_else(|| "orca bot chats 返回 ok:false".to_owned()));
    }
    if parsed.pointer("/result/bot").and_then(Value::as_str) != Some(name) {
        return Err(format!("orca bot chats 未确认目标 Bot：bot:{name}"));
    }
    let chats = parsed
        .pointer("/result/chats")
        .and_then(Value::as_array)
        .ok_or_else(|| "orca bot chats 输出缺少 result.chats".to_owned())?;
    let homes = chats
        .iter()
        .filter(|chat| chat["home"].as_bool() == Some(true))
        .collect::<Vec<_>>();
    if homes.len() != 1 {
        return Err(format!(
            "orca bot chats 未找到唯一 Home Chat：bot:{name}（{} 条 home=true）",
            homes.len()
        ));
    }
    let id = homes[0]["id"]
        .as_str()
        .filter(|id| valid_uuid(id))
        .ok_or_else(|| format!("orca bot chats 的 Home Chat id 无效：bot:{name}"))?;
    Ok(id.to_owned())
}

fn spawn_orca_failure(error: anyhow::Error) -> OrcaOutcome {
    OrcaOutcome {
        success: false,
        status: None,
        error: Some(bounded_error(&error)),
        request_update: OrcaRequestUpdate::Keep,
    }
}

fn interpret_agent_send(run: OrcaRun, action: &str) -> OrcaOutcome {
    let status = exit_status(&run);
    let parsed = serde_json::from_str::<Value>(&run.stdout).ok();
    let request_id = parsed
        .as_ref()
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .filter(|id| valid_uuid(id))
        .map(str::to_owned);
    let ok = parsed
        .as_ref()
        .and_then(|value| value.get("ok"))
        .and_then(Value::as_bool);
    let effects_applied = parsed
        .as_ref()
        .and_then(|value| value.pointer("/error/data/effectsApplied"))
        .and_then(Value::as_bool);
    let process_error = cli_error(&run, action);
    let success = process_error.is_none() && ok == Some(true);
    let error = if success {
        None
    } else {
        let detail = if run.timed_out {
            process_error.unwrap_or_else(|| format!("{action}超时，未能确认 Orca 回执"))
        } else if ok == Some(false) {
            parsed
                .as_ref()
                .and_then(|value| json_error_brief(value))
                .unwrap_or_else(|| format!("{action}返回 ok:false"))
        } else if parsed.is_none() {
            let mut detail = process_error
                .unwrap_or_else(|| format!("{action}未返回可解析 JSON，投递结果不明"));
            if !detail.contains("stdout:") {
                let stdout = compact_output(&run.stdout);
                if !stdout.is_empty() {
                    detail.push_str(&format!("；stdout: {stdout}"));
                }
            }
            detail
        } else if let Some(process_error) = process_error {
            process_error
        } else {
            format!("{action}未确认 accepted")
        };
        Some(detail.chars().take(MAX_ERROR_CHARS).collect())
    };
    let request_update = if success || effects_applied == Some(false) {
        OrcaRequestUpdate::Clear
    } else if let Some(id) = request_id {
        OrcaRequestUpdate::Set(id)
    } else {
        OrcaRequestUpdate::Keep
    };
    OrcaOutcome {
        success,
        status,
        error,
        request_update,
    }
}

fn send_agent_message(
    session: &str,
    text: &str,
    retry_request: Option<&str>,
    action: &str,
) -> OrcaOutcome {
    let mut owned = vec![
        "agent".to_owned(),
        "send".to_owned(),
        session.to_owned(),
        text.to_owned(),
    ];
    if let Some(id) = retry_request {
        owned.push("--retry-request".to_owned());
        owned.push(id.to_owned());
    }
    owned.push("--json".to_owned());
    let args = owned.iter().map(String::as_str).collect::<Vec<_>>();
    match run_orca_cli(&args, None) {
        Ok(run) => interpret_agent_send(run, action),
        Err(error) => spawn_orca_failure(error),
    }
}

enum OrcaTarget<'a> {
    Bot(&'a str),
    Automation(&'a str),
    Session(&'a str),
}

fn parse_orca_target(target: &str) -> Option<OrcaTarget<'_>> {
    if let Some(name) = target.strip_prefix("bot:") {
        Some(OrcaTarget::Bot(name))
    } else if let Some(id) = target.strip_prefix("automation:") {
        Some(OrcaTarget::Automation(id))
    } else {
        target.strip_prefix("session:").map(OrcaTarget::Session)
    }
}

fn orca_session_arg(value: &str) -> String {
    if value.starts_with("orca_session_id:") {
        value.to_owned()
    } else {
        format!("orca_session_id:{value}")
    }
}

fn readonly_orca_ping(target: &str) -> OrcaOutcome {
    let action = "Orca 只读连通校验";
    let status_run = match execute_orca(&["status", "--json"], None, action) {
        Ok(run) => run,
        Err(outcome) => return outcome,
    };
    let parsed = serde_json::from_str::<Value>(&status_run.stdout).ok();
    let ready = parsed
        .as_ref()
        .and_then(|value| value.pointer("/result/runtime/state"))
        .and_then(Value::as_str)
        == Some("ready")
        || parsed
            .as_ref()
            .and_then(|value| value.pointer("/result/runtime/reachable"))
            .and_then(Value::as_bool)
            == Some(true);
    if !ready {
        return semantic_orca_failure(
            "orca status 未确认本机 runtime ready/reachable",
            exit_status(&status_run),
        );
    }

    let Some(kind) = parse_orca_target(target) else {
        return semantic_orca_failure("Orca 目标格式无效", None);
    };
    match kind {
        OrcaTarget::Bot(name) => {
            let run = match execute_orca(&["bot", "chats", "--bot", name, "--json"], None, action) {
                Ok(run) => run,
                Err(outcome) => return outcome,
            };
            match parse_bot_home_chat(&run.stdout, name) {
                Ok(_) => OrcaOutcome {
                    success: true,
                    status: exit_status(&run),
                    error: None,
                    request_update: OrcaRequestUpdate::Keep,
                },
                Err(error) => semantic_orca_failure(error, exit_status(&run)),
            }
        }
        OrcaTarget::Automation(id) => {
            match execute_orca(&["automations", "show", id, "--json"], None, action) {
                Ok(run) => outcome_from_run(run, action),
                Err(outcome) => outcome,
            }
        }
        OrcaTarget::Session(id) => {
            let session = orca_session_arg(id);
            match execute_orca(&["agent", "show", &session, "--json"], None, action) {
                Ok(run) => outcome_from_run(run, action),
                Err(outcome) => outcome,
            }
        }
    }
}

fn bounded_text(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn doorbell_text(payload: &Value) -> String {
    let mut lines = vec![
        "工作台事件门铃：请按 pull_hint 回读权威 API；本消息只负责唤醒，不要把本文当作完整事实。".to_owned(),
        format!("event: {}", payload["event"].as_str().unwrap_or("")),
        format!("day: {}", payload["day"].as_str().unwrap_or("")),
        format!("count: {}", payload["count"].as_i64().unwrap_or(0)),
        format!("delivery_id: {}", payload["delivery_id"].as_str().unwrap_or("")),
        format!("pull_hint: {}", payload["pull_hint"].as_str().unwrap_or("")),
        format!("摘要: {}", payload["text"].as_str().unwrap_or("")),
    ];
    if let Some(entities) = payload["entities"].as_array() {
        if !entities.is_empty() {
            lines.push("实体摘要:".to_owned());
        }
        for entity in entities.iter().take(5) {
            let title = entity["title"].as_str().unwrap_or("未命名对象");
            let id = entity["id"].as_str().unwrap_or("无 ID");
            lines.push(format!("- {title}（{id}）"));
        }
    }
    bounded_text(&lines.join("\n"), 1800)
}

fn ping_is_live(payload: &Value) -> bool {
    payload["entities"]
        .as_array()
        .is_some_and(|entities| {
            entities.iter().any(|entity| entity["body"]["live"].as_bool() == Some(true))
        })
}

fn deliver_orca(row: &DueDelivery, payload: &Value) -> OrcaOutcome {
    let Some(target) = row.orca_target.as_deref() else {
        return semantic_orca_failure("orca_cli 订阅缺少 orca_target", None);
    };
    if row.event_type == "webhook.ping" && !ping_is_live(payload) {
        return readonly_orca_ping(target);
    }
    let Some(kind) = parse_orca_target(target) else {
        return semantic_orca_failure("Orca 目标格式无效", None);
    };
    let text = doorbell_text(payload);
    let retry_request = row.orca_request_id.as_deref();
    match kind {
        OrcaTarget::Bot(name) => {
            let lookup = match execute_orca(
                &["bot", "chats", "--bot", name, "--json"],
                None,
                "Orca bot Home Chat 查询",
            ) {
                Ok(run) => run,
                Err(outcome) => return outcome,
            };
            let home_chat = match parse_bot_home_chat(&lookup.stdout, name) {
                Ok(id) => id,
                Err(error) => {
                    return semantic_orca_failure(error, exit_status(&lookup));
                }
            };
            let session = orca_session_arg(&home_chat);
            send_agent_message(&session, &text, retry_request, "Orca bot 投递")
        }
        OrcaTarget::Automation(id) => execute_orca(
            &["automations", "run", id, "--json"],
            None,
            "Orca automation 投递",
        )
        .map(|run| outcome_from_run(run, "Orca automation 投递"))
        .unwrap_or_else(|outcome| outcome),
        OrcaTarget::Session(id) => {
            let session = orca_session_arg(id);
            send_agent_message(&session, &text, retry_request, "Orca session 投递")
        }
    }
}

fn bounded_error(error: &anyhow::Error) -> String {
    format!("{error:#}").chars().take(MAX_ERROR_CHARS).collect()
}

fn retry_at(attempts: i64) -> String {
    let seconds = match attempts {
        0 | 1 => 5,
        2 => 15,
        3 => 60,
        _ => 300,
    };
    plus_seconds(seconds)
}

fn record_delivery_result(
    db: &Path,
    row: &DueDelivery,
    delivered: bool,
    disabled: bool,
    status: Option<u32>,
    error: Option<String>,
    request_update: OrcaRequestUpdate,
) -> Result<()> {
    let c = connection(db)?;
    let at = now();
    if delivered {
        c.execute(
            "UPDATE workbench_webhook_deliveries
             SET status='delivered',attempts=attempts+1,attempted_at=?2,last_status=?3,
                 next_attempt_at=NULL,error=NULL,updated_at=?2
             WHERE delivery_id=?1",
            params![row.delivery_id, at, status.map(|v| v as i64)],
        )?;
    } else if disabled {
        c.execute(
            "UPDATE workbench_webhook_deliveries
             SET status='disabled',attempted_at=?2,next_attempt_at=NULL,error=NULL,updated_at=?2
             WHERE delivery_id=?1",
            params![row.delivery_id, at],
        )?;
    } else {
        let attempts = row.attempts + 1;
        c.execute(
            "UPDATE workbench_webhook_deliveries
             SET status='retry',attempts=?2,attempted_at=?3,last_status=?4,next_attempt_at=?5,error=?6,updated_at=?3
             WHERE delivery_id=?1",
            params![row.delivery_id, attempts, at, status.map(|v| v as i64), retry_at(attempts), error],
        )?;
    }
    match request_update {
        OrcaRequestUpdate::Keep => {}
        OrcaRequestUpdate::Set(id) => {
            c.execute(
                "UPDATE workbench_webhook_deliveries SET orca_request_id=?2 WHERE delivery_id=?1",
                params![row.delivery_id, id],
            )?;
        }
        OrcaRequestUpdate::Clear => {
            c.execute(
                "UPDATE workbench_webhook_deliveries SET orca_request_id=NULL WHERE delivery_id=?1",
                params![row.delivery_id],
            )?;
        }
    }
    Ok(())
}

fn recover_interrupted_sends(c: &Connection) -> Result<usize> {
    let cutoff = (chrono::Utc::now() - chrono::Duration::seconds(30)).to_rfc3339();
    let at = now();
    let changed = c.execute(
        "UPDATE workbench_webhook_deliveries
         SET status='retry',next_attempt_at=NULL,error=COALESCE(error,'投递线程中断，已重新排队'),updated_at=?2
         WHERE status='sending' AND julianday(updated_at)<=julianday(?1)",
        params![cutoff, at],
    )?;
    Ok(changed)
}

fn claim_delivery(db: &Path, delivery_id: &str) -> Result<bool> {
    let c = connection(db)?;
    let at = now();
    let changed = c.execute(
        "UPDATE workbench_webhook_deliveries
         SET status='sending',updated_at=?2
         WHERE delivery_id=?1
           AND status IN ('pending','retry')
           AND (next_attempt_at IS NULL OR julianday(next_attempt_at)<=julianday(?2))",
        params![delivery_id, at],
    )?;
    Ok(changed > 0)
}

pub(crate) fn drain_once(db: &Path, limit: i64) -> Result<usize> {
    migrate_legacy_once(db)?;
    {
        let c = connection(db)?;
        recover_interrupted_sends(&c)?;
    }
    let rows = {
        let c = connection_read(db)?;
        due_deliveries(&c, limit)?
    };
    let mut delivered = 0;
    for row in rows {
        if !claim_delivery(db, &row.delivery_id)? {
            continue;
        }
        if !row.subscription_enabled && row.event_type != "webhook.ping" {
            record_delivery_result(db, &row, false, true, None, None, OrcaRequestUpdate::Keep)?;
            continue;
        }
        let payload = {
            let c = connection_read(db)?;
            payload_for(&c, &row)?
        };
        if row.delivery_type == "orca_cli" {
            let outcome = deliver_orca(&row, &payload);
            let request_update = outcome.request_update.clone();
            if outcome.success {
                delivered += 1;
                record_delivery_result(db, &row, true, false, outcome.status, None, request_update)?;
            } else {
                record_delivery_result(db, &row, false, false, outcome.status, outcome.error, request_update)?;
            }
        } else {
            match crate::handoff_notifications::post_webhook_status(&row.url, &payload) {
                Ok(status) if (200..300).contains(&status) => {
                    delivered += 1;
                    record_delivery_result(
                        db,
                        &row,
                        true,
                        false,
                        Some(status),
                        None,
                        OrcaRequestUpdate::Keep,
                    )?;
                }
                Ok(status) => {
                    record_delivery_result(
                        db,
                        &row,
                        false,
                        false,
                        Some(status),
                        Some(format!("Webhook 返回 HTTP {status}，本次事件未被接收")),
                        OrcaRequestUpdate::Keep,
                    )?;
                }
                Err(error) => {
                    record_delivery_result(
                        db,
                        &row,
                        false,
                        false,
                        None,
                        Some(bounded_error(&error)),
                        OrcaRequestUpdate::Keep,
                    )?;
                }
            }
        }
    }
    Ok(delivered)
}

pub(crate) fn spawn(db: std::path::PathBuf, stop: Arc<std::sync::atomic::AtomicBool>) {
    let result = thread::Builder::new()
        .name("workbench-event-webhook".to_owned())
        .spawn(move || {
            crate::pool::enter_write_role();
            let mut tick = 0u32;
            while !stop.load(std::sync::atomic::Ordering::Acquire) {
                if tick % 40 == 0 {
                    if let Err(error) = scan_assignment_overdue(&db) {
                        eprintln!("[workbench-event-webhook] 超时任务扫描失败：{error:#}");
                    }
                    if let Err(error) = scan_ops_incidents(&db) {
                        eprintln!("[workbench-event-webhook] 可行动异常扫描失败：{error:#}");
                    }
                }
                if let Err(error) = drain_once(&db, 8) {
                    eprintln!("[workbench-event-webhook] {error:#}");
                }
                tick = tick.wrapping_add(1);
                thread::sleep(Duration::from_millis(750));
            }
        });
    if let Err(error) = result {
        eprintln!("工作台事件 Webhook 推送线程启动失败：{error:#}");
    }
}

fn public_subscription(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let url: String = row.get(2)?;
    let delivery_type: String = row.get::<_, Option<String>>(10)?.unwrap_or_else(|| "http".to_owned());
    let orca_target: Option<String> = row.get(11)?;
    let target = if delivery_type == "orca_cli" {
        orca_target.clone().unwrap_or_default()
    } else {
        crate::handoff_notifications::endpoint(&url)
            .map(|endpoint| endpoint.target())
            .unwrap_or_default()
    };
    let events: Vec<String> = serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or_default();
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "name": row.get::<_, String>(1)?,
        "configured": true,
        "delivery_type": delivery_type,
        "target": target,
        "orca_target": if delivery_type == "orca_cli" { json!(orca_target) } else { Value::Null },
        "enabled": row.get::<_, i64>(3)? != 0,
        "events": events,
        "debounce_seconds": row.get::<_, i64>(5)?,
        "channel": row.get::<_, Option<String>>(6)?,
        "recipient": row.get::<_, Option<String>>(7)?,
        "created_at": row.get::<_, String>(8)?,
        "updated_at": row.get::<_, String>(9)?,
    }))
}

fn list_subscription_values(c: &Connection) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT subscription_id,name,url,enabled,events,debounce_seconds,channel,recipient,created_at,updated_at,delivery_type,orca_target
         FROM workbench_webhook_subscriptions ORDER BY created_at,subscription_id",
    )?;
    let rows = q.query_map([], |r| public_subscription(r))?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

pub(crate) async fn list_subscriptions(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db)?;
    schema(&c)?;
    Ok(Json(json!({
        "event_catalog": catalog(),
        "debounce_range": [0, MAX_DEBOUNCE_SECONDS],
        "default_debounce_seconds": DEFAULT_DEBOUNCE_SECONDS,
        "subscriptions": list_subscription_values(&c)?,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SubscriptionCreate {
    name: String,
    delivery_type: Option<String>,
    url: Option<String>,
    orca_target: Option<String>,
    enabled: Option<bool>,
    events: Vec<String>,
    debounce_seconds: Option<i64>,
    channel: Option<String>,
    recipient: Option<String>,
}

fn insert_subscription(c: &Connection, input: &SubscriptionCreate) -> ApiResult<String> {
    let name = validate_name(&input.name)?;
    let delivery_type = normalize_delivery_type(input.delivery_type.clone())?;
    let (url, orca_target) = validate_delivery_config(
        &delivery_type,
        input.url.as_deref(),
        input.orca_target.as_deref(),
    )?;
    let events = validate_events(&input.events)?;
    let debounce = validate_debounce(input.debounce_seconds.unwrap_or(DEFAULT_DEBOUNCE_SECONDS))?;
    let channel = clean_optional(input.channel.clone(), "channel 过滤")?;
    let recipient = clean_optional(input.recipient.clone(), "recipient 过滤")?;
    let id = new_id("whsub");
    let at = now();
    c.execute(
        "INSERT INTO workbench_webhook_subscriptions(
          subscription_id,name,url,delivery_type,orca_target,enabled,events,debounce_seconds,channel,recipient,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)",
        params![
            id,
            name,
            url,
            delivery_type,
            orca_target,
            if input.enabled.unwrap_or(true) { 1 } else { 0 },
            serde_json::to_string(&events)?,
            debounce,
            channel,
            recipient,
            at
        ],
    )?;
    Ok(id)
}

fn subscription_json(c: &Connection, id: &str) -> ApiResult<Value> {
    c.query_row(
        "SELECT subscription_id,name,url,enabled,events,debounce_seconds,channel,recipient,created_at,updated_at,delivery_type,orca_target
         FROM workbench_webhook_subscriptions WHERE subscription_id=?1",
        [id],
        |r| public_subscription(r),
    ).optional()?.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "没有这条 Webhook 订阅"))
}

pub(crate) async fn create_subscription(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(input): Json<SubscriptionCreate>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    schema(&c)?;
    let tx = c.unchecked_transaction()?;
    let id = insert_subscription(&tx, &input)?;
    let body = subscription_json(&tx, &id)?;
    tx.commit()?;
    Ok(Json(json!({"subscription":body})))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SubscriptionPatch {
    name: Option<String>,
    delivery_type: Option<String>,
    url: Option<String>,
    orca_target: Option<String>,
    enabled: Option<bool>,
    events: Option<Vec<String>>,
    debounce_seconds: Option<i64>,
    channel: Option<String>,
    recipient: Option<String>,
}

pub(crate) async fn update_subscription(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Route(id): Route<String>,
    Json(patch): Json<SubscriptionPatch>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    schema(&c)?;
    let tx = c.unchecked_transaction()?;
    let current = tx.query_row(
        "SELECT name,url,enabled,events,debounce_seconds,channel,recipient,delivery_type,orca_target
         FROM workbench_webhook_subscriptions WHERE subscription_id=?1",
        [&id],
        |r| Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)? != 0,
            r.get::<_, String>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, Option<String>>(7)?.unwrap_or_else(|| "http".to_owned()),
            r.get::<_, Option<String>>(8)?,
        )),
    ).optional()?;
    let Some((
        mut name,
        mut url,
        mut enabled,
        mut events_json,
        mut debounce,
        mut channel,
        mut recipient,
        mut delivery_type,
        mut orca_target,
    )) = current else {
        return Err(invalid(StatusCode::NOT_FOUND, "没有这条 Webhook 订阅"));
    };

    if let Some(value) = patch.name {
        name = validate_name(&value)?;
    }
    let delivery_type_patched = patch.delivery_type.is_some();
    if let Some(value) = patch.delivery_type {
        delivery_type = normalize_delivery_type(Some(value))?;
    }
    let url_patched = patch.url.is_some();
    if let Some(value) = patch.url {
        url = value;
    }
    if delivery_type_patched && delivery_type == "orca_cli" && !url_patched {
        url.clear();
    }
    let orca_target_patched = patch.orca_target.is_some();
    if let Some(value) = patch.orca_target {
        orca_target = if value.trim().is_empty() { None } else { Some(value) };
    }
    if delivery_type_patched && delivery_type == "http" && !orca_target_patched {
        orca_target = None;
    }
    if let Some(value) = patch.enabled {
        enabled = value;
    }
    if let Some(value) = patch.events {
        events_json = serde_json::to_string(&validate_events(&value)?)?;
    }
    if let Some(value) = patch.debounce_seconds {
        debounce = validate_debounce(value)?;
    }
    if patch.channel.is_some() {
        channel = clean_optional(patch.channel, "channel 过滤")?;
    }
    if patch.recipient.is_some() {
        recipient = clean_optional(patch.recipient, "recipient 过滤")?;
    }
    let (url, orca_target) = validate_delivery_config(
        &delivery_type,
        Some(&url),
        orca_target.as_deref(),
    )?;
    tx.execute(
        "UPDATE workbench_webhook_subscriptions
         SET name=?2,url=?3,delivery_type=?4,orca_target=?5,enabled=?6,events=?7,
             debounce_seconds=?8,channel=?9,recipient=?10,updated_at=?11
         WHERE subscription_id=?1",
        params![
            id,
            name,
            url,
            delivery_type,
            orca_target,
            if enabled { 1 } else { 0 },
            events_json,
            debounce,
            channel,
            recipient,
            now()
        ],
    )?;
    let body = subscription_json(&tx, &id)?;
    tx.commit()?;
    Ok(Json(json!({"subscription":body})))
}

pub(crate) async fn delete_subscription(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Route(id): Route<String>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    schema(&c)?;
    let changed = c.execute(
        "DELETE FROM workbench_webhook_subscriptions WHERE subscription_id=?1",
        [&id],
    )?;
    if changed == 0 {
        return Err(invalid(StatusCode::NOT_FOUND, "没有这条 Webhook 订阅"));
    }
    Ok(Json(json!({"deleted":true,"id":id})))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PingRequest {
    live: Option<bool>,
}

pub(crate) async fn ping_subscription(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Route(id): Route<String>,
    body: Option<Json<PingRequest>>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    schema(&c)?;
    let tx = c.unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM workbench_webhook_subscriptions WHERE subscription_id=?1)",
        [&id],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(invalid(StatusCode::NOT_FOUND, "没有这条 Webhook 订阅"));
    }
    let live = body.and_then(|value| value.live).unwrap_or(false);
    let day = business_day_now();
    emit_tx(
        &tx,
        "webhook.ping",
        &day,
        &id,
        "Webhook 连通性测试",
        "",
        "",
        json!({"subscription_id":id,"ping":true,"live":live}),
    )?;
    tx.commit()?;
    drop(c);
    let _ = drain_once(&app.db, 4)?;
    let read = connection_read(&app.db)?;
    let delivery: Option<Value> = read.query_row(
        "SELECT d.delivery_id,d.status,d.attempts,d.last_status,d.error,d.first_at,d.latest_at
         FROM workbench_webhook_deliveries d
         JOIN workbench_webhook_delivery_events de ON de.delivery_id=d.delivery_id
         JOIN workbench_events e ON e.event_id=de.event_id
         WHERE d.subscription_id=?1 AND e.event_type='webhook.ping'
         ORDER BY d.created_at DESC LIMIT 1",
        [&id],
        |r| Ok(json!({
            "id":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?,
            "attempts":r.get::<_,i64>(2)?,"http_status":r.get::<_,Option<i64>>(3)?,
            "last_status":r.get::<_,Option<i64>>(3)?,
            "error":r.get::<_,Option<String>>(4)?,"first_at":r.get::<_,String>(5)?,
            "latest_at":r.get::<_,String>(6)?
        })),
    ).optional()?;
    Ok(Json(json!({"ok":true,"delivery":delivery})))
}

#[derive(Debug, Deserialize)]
pub(crate) struct DeliveryQuery {
    subscription_id: Option<String>,
    limit: Option<i64>,
}

pub(crate) async fn list_deliveries(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Query(q): Query<DeliveryQuery>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db)?;
    schema(&c)?;
    let limit = q.limit.unwrap_or(30).clamp(1, 200);
    let subscription = q.subscription_id.unwrap_or_default();
    let mut q = c.prepare(
        "SELECT d.delivery_id,d.subscription_id,s.name,d.event_type,d.day,d.status,d.attempts,
                d.first_at,d.latest_at,d.attempted_at,d.last_status,d.error,
                (SELECT COUNT(*) FROM workbench_webhook_delivery_events de WHERE de.delivery_id=d.delivery_id),
                s.delivery_type,s.orca_target
         FROM workbench_webhook_deliveries d
         JOIN workbench_webhook_subscriptions s ON s.subscription_id=d.subscription_id
         WHERE (?1='' OR d.subscription_id=?1)
         ORDER BY d.updated_at DESC,d.delivery_id DESC LIMIT ?2",
    )?;
    let rows = q.query_map(params![subscription, limit], |r| {
        Ok(json!({
            "id":r.get::<_,String>(0)?,
            "subscription_id":r.get::<_,String>(1)?,
            "subscription_name":r.get::<_,String>(2)?,
            "event":r.get::<_,String>(3)?,
            "day":r.get::<_,String>(4)?,
            "status":r.get::<_,String>(5)?,
            "attempts":r.get::<_,i64>(6)?,
            "first_at":r.get::<_,String>(7)?,
            "latest_at":r.get::<_,String>(8)?,
            "attempted_at":r.get::<_,Option<String>>(9)?,
            "http_status":r.get::<_,Option<i64>>(10)?,
            "last_status":r.get::<_,Option<i64>>(10)?,
            "error":r.get::<_,Option<String>>(11)?,
            "count":r.get::<_,i64>(12)?,
            "delivery_type":r.get::<_,Option<String>>(13)?.unwrap_or_else(|| "http".to_owned()),
            "orca_target":r.get::<_,Option<String>>(14)?,
        }))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(json!({"deliveries":rows})))
}

#[cfg(test)]
mod tests;
